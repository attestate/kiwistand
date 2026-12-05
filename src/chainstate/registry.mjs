// @format
import { resolve } from "path";
import { createHash } from "crypto";
import canonicalize from "canonicalize"; // Added import
import { readFileSync, existsSync } from "fs";

import { database } from "@attestate/crawler";
import { organize } from "@attestate/delegator2";
import { keccak256 } from "viem";

import log from "../logger.mjs";
import { purgeCache } from "../cloudflarePurge.mjs";
import * as cache from "../cache.mjs";
import { late, beforeGenesis } from "../commits.mjs";
import { build, resolve as attribute } from "../delegations.mjs";

const baseURL = `https://news.kiwistand.com:8443`;
// NOTE: The delegations of OP Mainnet (Delegator2 and Delegator3) as a node
// had them at the cutover to the protocol's delegations (src/delegations.mjs),
// made with scripts/delegations-snapshot.mjs. The genesis commits its hash.
// Until the file is in the repo, the node crawls OP Mainnet as before.
export const SNAPSHOT_PATH = resolve(
  process.cwd(),
  "src/chainstate/delegations.json",
);
// Signers to identities before the protocol's delegations: the snapshot's,
// or those crawled from OP Mainnet.
let base = {};
let cachedDelegations = {};
let version = null;
let commitsVersion = null;
let lastDelegationsChecksum = null; // Added checksum state

// The snapshot ({delegations, hash}), or null without the file.
let loaded;
export function snapshot() {
  if (loaded !== undefined) return loaded;
  loaded = null;
  if (existsSync(SNAPSHOT_PATH)) {
    const content = readFileSync(SNAPSHOT_PATH);
    loaded = { delegations: JSON.parse(content), hash: keccak256(content) };
  }
  return loaded;
}

function rebuild() {
  version = cache.delegationsVersion();
  commitsVersion = cache.commitsVersion();
  cachedDelegations = build(
    base,
    cache.listDelegations(),
    late,
    beforeGenesis,
  );
}

// Simple initialization function
export async function initialize() {
  log(`[PID ${process.pid}] Initializing registry data...`);
  console.time(`[PID ${process.pid}] Registry initialization`);

  await refreshDelegations();

  console.timeEnd(`[PID ${process.pid}] Registry initialization`);
  return true;
}

/**
 * Calculates a SHA-256 checksum for the given data using canonicalization.
 * @param {*} data - The data to checksum (typically an array of objects).
 * @returns {string} - The hex representation of the SHA-256 checksum.
 */
function calculateCanonicalChecksum(data) {
  const canonicalString = canonicalize(data);
  if (canonicalString === undefined) {
    log("Canonicalize returned undefined, using empty string for checksum.");
    // SHA-256 hash of an empty string
    return "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
  }
  const hash = createHash("sha256");
  hash.update(canonicalString);
  return hash.digest("hex");
}

// Credits the messages of `signers` again after their delegations changed.
export async function reattribute(signers) {
  const all = await delegations();
  for (const signer of signers) {
    cache.reattribute(signer, (signer, index) => attribute(all, signer, index));
  }
}

// Puts the trie's delegation messages into the cache at start and credits
// the messages of their signers again.
// NOTE: A cache that is built from the trie (src/launch.mjs) gets its rows
// before the delegations table has the trie's delegation messages, so the
// rows were credited without them: a key revoked by message still counted
// for its identity, and a key delegated by message counted for itself.
export async function loadDelegations(messages) {
  cache.insertDelegations(messages);
  const signers = cache.listDelegations().map(({ signer }) => signer);
  await reattribute([...new Set(signers)]);
}

// Credits the messages dated from `from` to before `to` again, after commits
// decided whether they were witnessed in time (src/commits.mjs).
export async function recredit(from, to) {
  const all = await delegations();
  cache.recredit(from, to, (signer, index) => attribute(all, signer, index));
}

// Credits the messages `indices` (trie keys) again, after commits decided
// that they weren't witnessed in time.
export async function recreditIndices(indices) {
  if (!indices.length) return;
  const all = await delegations();
  cache.recreditIndices(indices, (signer, index) =>
    attribute(all, signer, index),
  );
}

// Credits the messages of the signers again whose delegations commits
// decided weren't witnessed in time since the last call, or are dated up to
// the genesis now that there is one: such a delegation doesn't count
// (delegations.resolve), whenever the messages are dated.
let lateDelegations = new Map();
export async function recreditDelegations() {
  const now = new Map();
  for (const { index, signer } of cache.listDelegations()) {
    if (beforeGenesis(index) || late(index)) now.set(index, signer);
  }
  const signers = new Set();
  for (const [index, signer] of now) {
    if (!lateDelegations.has(index)) signers.add(signer);
  }
  for (const [index, signer] of lateDelegations) {
    if (!now.has(index)) signers.add(signer);
  }
  lateDelegations = now;
  if (signers.size) await reattribute([...signers]);
}

// The delegations: signers to identities now, and every signer's delegations
// by timestamp for delegations.resolve. Built again when a delegation came
// in, or when new commits may have made one late (delegations.resolve keeps
// whether each one is late until then).
export async function delegations() {
  if (
    cache.delegationsVersion() !== version ||
    cache.commitsVersion() !== commitsVersion
  ) {
    rebuild();
  }
  return cachedDelegations;
}
export async function refreshDelegations() {
  if (snapshot()) {
    base = snapshot().delegations;
    log(`Loaded ${Object.keys(base).length} delegations from the snapshot`);
    rebuild();
    return;
  }

  // DELEGATION SYSTEM ARCHITECTURE (as of Aug 2024):
  // 
  // We use a dual-contract delegation system on Optimism:
  // 1. Delegator2 (0x08b7ecfac2c5754abafb789c84f8fa37c9f088b0): 
  //    - Original contract deployed at block 117149738
  //    - Used until block 140309526
  //    - Emits: Delegate(bytes32[3] data)
  //    - Required complex sender recovery logic
  //
  // 2. Delegator3 (0x418910fef46896eb0bfe38f656e2f7df3eca7198):
  //    - New contract deployed at block 140309527
  //    - Emits: Delegate(bytes32[3] data, address sender)
  //    - Sender is emitted directly in event (supports EIP-7702 & smart accounts)
  //
  // HISTORICAL CONTEXT:
  // - Initially attempted to re-crawl all Delegator2 logs with complex recovery
  // - Realized maintaining backward compatibility was critical for message validation
  // - Messages are signed with the contract address in EIP-712 domain
  // - Old messages require Delegator2 address to validate signatures
  //
  // CURRENT APPROACH:
  // - Historical delegations (Delegator2 era) are loaded from a static JSON file
  // - This JSON was exported from production and contains ~2561 delegations
  // - New delegations (Delegator3) are crawled dynamically
  // - Both sets are merged, with newer delegations overriding older ones
  //
  // This hybrid approach ensures:
  // - Historical message validation continues to work
  // - No complex sender recovery needed for old delegations
  // - New delegations support EIP-7702 and smart contract wallets
  // - System remains simple and maintainable
  
  // Load historical delegations from static JSON (Delegator2 era)
  const historicalDelegationsPath = resolve(process.cwd(), "src/chainstate/historical-delegations.json");
  let historicalDelegations = {};
  try {
    const content = readFileSync(historicalDelegationsPath, 'utf8');
    historicalDelegations = JSON.parse(content);
    log(`Loaded ${Object.keys(historicalDelegations).length} historical delegations`);
  } catch (err) {
    log(`Warning: Could not load historical delegations: ${err.message}`);
  }
  
  const path = resolve(process.env.DATA_DIR, "list-delegations-load-2");
  const maxReaders = 500;
  const db = database.open(path, maxReaders);
  const name = database.order("list-delegations-2");
  const subdb = db.openDB(name);
  const all = await database.all(subdb, "");

  const currentChecksum = calculateCanonicalChecksum(all);
  if (currentChecksum === lastDelegationsChecksum) {
    log(`Didn't find any new delegations to process, skipping refresh`);
    await db.close();
    return;
  }

  // NOTE: Since a revocation alters the set of addresses with permissions to
  // store data on the network, and since the revocation essentially gives a
  // user the option to remove an address from the delegation mapping
  // indefinitely, this can cause a reconciliation bug where when a user
  // revokes an address, the reconciliation algorithm - for synchronizations
  // with new nodes would consider a formerly valid but now revoked signer key
  // not part of the signer set and hence, for the new node, some received
  // older messages would appear as invalid and split the network. A mitigation
  // of this problem could be to delete or tombstone all messages immediately
  // after a delegate key is revoked.
  // Hence, below we are checking if the last bit of data[2] (`bool
  // authorize`) is zero. If so, we're filtering it from the delegation event
  // logs as to not allow revocations to be validated.
  // Delegator3 deployment block - this is when we switched contracts
  const DELEGATOR3_START_BLOCK = 140309527;
  
  // Process only Delegator3 logs from the crawler
  // These are new delegations that happen after the contract upgrade
  const delegator3Logs = [];
  
  for (const { value } of all) {
    if (!value.data) continue;
    
    const blockNumber = parseInt(value.blockNumber, 16);
    
    // Only process Delegator3 logs (from block 140309527 with sender field)
    if (value.data.sender && blockNumber >= DELEGATOR3_START_BLOCK) {
      // Filter out revocations
      if (BigInt(value.data.data[2]) % 2n === 0n) continue;
      
      delegator3Logs.push({
        data: value.data.data,
        sender: value.data.sender
      });
    }
  }
  
  log(`Using ${Object.keys(historicalDelegations).length} historical and ${delegator3Logs.length} new Delegator3 delegations`);
  
  // Process Delegator3 with v0.6.0 validation
  const delegator3Delegations = organize(delegator3Logs);   // Uses v0.6.0 with new contract
  
  // Merge historical with new Delegator3 delegations
  base = {
    ...historicalDelegations,
    ...delegator3Delegations
  };
  rebuild();
  
  lastDelegationsChecksum = currentChecksum;
  await db.close();
  await purgeCache(`${baseURL}/api/v1/delegations?cached=true`);
}

