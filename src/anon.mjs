// @format
//
// Anonymous upvotes with Semaphore v4.
//
// 1. An identity with enough karma signs an "anon-join" message that registers
//    a Semaphore identity commitment. Joining is public.
// 2. Every node builds the same group (a Lean incremental Merkle tree) from
//    the accepted joins, ordered by (timestamp, index). An identity has one
//    leaf: its first join. An identity that joins with a second commitment
//    loses its leaf.
// 3. A member upvotes a story with an "anon-upvote" message: no signature, no
//    address, just a Semaphore proof that some member of the group upvoted
//    this story. Its scope is the hash of the story's link, so the proof's
//    nullifier lets nodes reject a second upvote of the same story by the same
//    member without learning who it is.
//
// All rules are a function of messages that are older than the message being
// checked, so nodes that have synced the same messages agree. See the notes
// on ANON_ROOT_SETTLE_SECS in constants.mjs for why recent joins are ignored.
import { promises as fs } from "fs";
import path from "path";

import { keccak256 } from "ethereum-cryptography/keccak.js";
import { utf8ToBytes, toHex } from "ethereum-cryptography/utils.js";
import { Group } from "@semaphore-protocol/group";
import { verifyProof } from "@semaphore-protocol/proof";

import log from "./logger.mjs";
import {
  ANON_TYPES,
  ANON_MIN_KARMA,
  ANON_ROOT_HISTORY,
  ANON_ROOT_SETTLE_SECS,
  ANON_JOIN_MAX_AGE_SECS,
} from "./constants.mjs";
import {
  getAnonJoins,
  countAnonJoins,
  amplifiedLinks,
  hasNullifier,
  getAnonMember,
  getAnonCommitments,
  hasStory,
} from "./cache.mjs";

export function isAnonType(type) {
  return ANON_TYPES.includes(type);
}

// An anonymous upvote names its story by any amplify message of the story's
// link. Which of a link's amplify messages a node holds as "the submission"
// depends on the order they reached it, so nothing here may hang on that.
export function checkStory(link) {
  if (!hasStory(link)) {
    throw new Error(`anon-upvote: no story with the link "${link}"`);
  }
}

// The order of the BN254 scalar field; commitments are elements of it.
export const SNARK_FIELD = BigInt(
  "21888242871839275222246405745257275088548364400416034343698204186575808495617",
);

function keccakBigInt(text) {
  return BigInt(`0x${toHex(keccak256(utf8ToBytes(text)))}`);
}

// The Semaphore scope ("external nullifier") of an upvote: the hash of the
// story's normalized link. One vote per member per story, whichever of the
// link's amplify messages the upvote names.
export function scopeOf(link) {
  return keccakBigInt(link).toString();
}

// The Semaphore message of an upvote. It binds the story and the timestamp,
// so nobody can re-send someone's proof under another timestamp.
export function messageOf(href, timestamp) {
  return keccakBigInt(`${href}|${timestamp}`).toString();
}

// The identities that signed joins with more than one commitment.
export function equivocators(joins) {
  const commitments = new Map();
  const result = new Set();
  for (const join of joins) {
    const commitment = BigInt(join.commitment);
    if (!commitments.has(join.identity)) {
      commitments.set(join.identity, commitment);
    } else if (commitments.get(join.identity) !== commitment) {
      result.add(join.identity);
    }
  }
  return result;
}

// Replays the joins (sorted by timestamp, id) into a group, one per identity. Returns the group
// after the last join and one state per join that changed the root.
export function replay(joins, excluded = equivocators(joins)) {
  const group = new Group();
  const positions = new Map();
  const states = [];
  // NOTE: An identity that signed joins with two different commitments has no
  // leaf at all. Timestamps are chosen by the signer, and a synced join can
  // carry any of them, so "the first join wins" alone would let an identity
  // sign a second, earlier-dated join after voting: its leaf would become the
  // new commitment, and the fresh nullifier another vote on the same story.
  // Dropping the identity doesn't depend on the order or the timestamps of
  // its joins, so nodes agree, and a swap never pays off.
  for (const join of joins) {
    const commitment = BigInt(join.commitment);
    if (excluded.has(join.identity)) continue;
    // NOTE: The first join of an identity wins; a repeated join changes
    // nothing.
    if (positions.has(join.identity)) continue;
    group.addMember(commitment);
    positions.set(join.identity, group.size - 1);
    states.push({
      id: join.id,
      timestamp: join.timestamp,
      root: group.root.toString(),
      size: group.size,
    });
  }
  return { group, states };
}

let memo = { count: -1, joins: [], states: [] };
function current() {
  const count = countAnonJoins();
  if (memo.count !== count) {
    const joins = getAnonJoins();
    const { states } = replay(joins);
    memo = { count, joins, states };
  }
  return memo;
}

// Exposed for tests.
export function resetMemo() {
  memo = { count: -1, joins: [], states: [] };
}

// The roots an upvote with this timestamp may be proven against: the last
// ANON_ROOT_HISTORY group states among joins at least ANON_ROOT_SETTLE_SECS
// older than the upvote.
export function validRoots(timestamp, states = current().states) {
  const cutoff = timestamp - ANON_ROOT_SETTLE_SECS;
  const settled = states.filter((state) => state.timestamp <= cutoff);
  return settled.slice(-ANON_ROOT_HISTORY).map((state) => state.root);
}

// The group clients should prove against now: all joins that have settled.
// NOTE: The group is kept until a join arrives or settles. It was rebuilt on
// every call, one Poseidon hash chain per member (about 0.7 ms each, 2 to 5
// seconds for 3,000 members), synchronously, in the process that also takes
// messages and syncs. GET /api/v1/anon/group needs no key, so a few requests
// a second kept a node from doing anything else.
let served = { memo: null, settled: -1, result: null };
export function settledGroup(now = Math.floor(Date.now() / 1000)) {
  const state = current();
  const { joins } = state;
  const cutoff = now - ANON_ROOT_SETTLE_SECS;
  const settled = joins.filter((join) => join.timestamp <= cutoff);
  if (served.memo === state && served.settled === settled.length) {
    return served.result;
  }
  const result = buildSettledGroup(joins, settled);
  served = { memo: state, settled: settled.length, result };
  return result;
}

function buildSettledGroup(joins, settled) {
  // NOTE: Who is dropped is decided from all joins, as in validRoots, not
  // from the settled ones. A second join that hasn't settled yet already removes
  // its identity from every root an upvote may be proven against. Served with
  // that identity still in it, this group had a root no node accepted, and
  // one member with two joins kept everybody's anonymous upvotes from going
  // through.
  const { group } = replay(settled, equivocators(joins));
  const pending = joins.length - settled.length;
  return { group, pending };
}

// What an identity's eligibility is measured by: the links it submitted or
// upvoted itself.
// NOTE: This was the identity's karma (calculateKarmaFromDB), which counts
// the links a node holds the identity as the submitter of. Which amplify of
// a link is the submission differs between nodes (the first one to arrive on
// a live node, the earliest-dated one after a cache rebuild), and anyone can
// sign an amplify with an old timestamp. So someone could move all of an
// identity's karma to another key on the nodes that rebuild or sync later:
// they refused the identity's join forever, the others had taken it, and
// from then on the two computed different group roots and refused each
// other's anonymous upvotes.
// NOTE: It was also only the messages dated at or before the join. Timestamps
// are the signer's choice, so that kept no one out, and it made the count
// depend on which of two amplifies of one link a node holds (see
// amplifiedLinks in src/cache.mjs): the same split, started by the joining
// identity itself.
export function karmaAt(identity) {
  return amplifiedLinks(identity);
}

// Eligibility gate against throwaway accounts: the identity needs to have
// submitted or upvoted ANON_MIN_KARMA links, counted only from its own
// messages in the trie. Nodes that synced different amounts of history may
// disagree for a while, but the count only grows as messages arrive, so a
// node that rejected a join accepts it on a later sync round.
export function checkJoin(message, identity, synching = false) {
  if (!identity) throw new Error("anon-join: missing identity");
  const commitment = BigInt(message.commitment);
  if (commitment === 0n || commitment >= SNARK_FIELD) {
    throw new Error("anon-join: commitment isn't in the SNARK field");
  }
  // NOTE: Only an *earlier* join (by timestamp) of the same identity rules a
  // new one out. replay() keeps the first join by (timestamp, id), so a join
  // that is older than what this node has seen must still be accepted: else
  // nodes that saw the joins in a different order would end up with different
  // groups. Later duplicates are ignored by replay().
  // NOTE: A live join can't be back-dated past the settle window. Else an
  // identity could sign a second join with another commitment and a timestamp
  // before its first one: replay() would make that the identity's leaf, and
  // the fresh nullifier would allow another vote on a story it already voted
  // for. Synced joins are old by nature, so only live ones are bounded.
  // NOTE: The bound is shorter than the settle window, see
  // ANON_JOIN_MAX_AGE_SECS in src/constants.mjs.
  if (
    !synching &&
    message.timestamp < Math.floor(Date.now() / 1000) - ANON_JOIN_MAX_AGE_SECS
  ) {
    throw new Error("anon-join: timestamp is too far in the past");
  }
  const existing = getAnonMember(identity);
  // NOTE: A live join is first-seen-wins: the settle window above still lets
  // an identity back-date a second join by up to ANON_ROOT_SETTLE_SECS, enough
  // to displace its first leaf after voting with it.
  if (existing && !synching) {
    throw new Error(`anon-join: identity "${identity}" has already joined`);
  }
  // NOTE: Any peer can hand us leaves, so a synced join isn't more trustworthy
  // than a live one. It is stored if it precedes the identity's first join (so
  // nodes converge on replay()'s order), or if it is the first one to carry
  // another commitment: that is the proof of a swap, which every node must
  // hold to drop the identity from the group (see replay()). Anything else
  // changes nothing and is rejected.
  if (existing && existing.timestamp < message.timestamp) {
    const known = getAnonCommitments(identity);
    const swap = known.length === 1 && BigInt(known[0]) !== commitment;
    if (!swap) {
      throw new Error(`anon-join: identity "${identity}" has already joined`);
    }
  }
  const karma = karmaAt(identity);
  if (karma < ANON_MIN_KARMA) {
    throw new Error(
      `anon-join: identity "${identity}" has submitted or upvoted ${karma} links, needs ${ANON_MIN_KARMA} to join`,
    );
  }
}

// Checks an anonymous upvote's proof. The caller (store.add) has already
// checked the schema, the timestamp and that the story exists and is older.
export async function checkUpvote(message, link) {
  const { href, timestamp, depth, merkleRoot, nullifier, proof } = message;

  if (hasNullifier(link, nullifier)) {
    throw new Error(
      `anon-upvote: nullifier was already used for "${href}" (duplicate)`,
    );
  }

  const roots = validRoots(timestamp);
  if (!roots.includes(merkleRoot)) {
    throw new Error(
      `anon-upvote: merkle root "${merkleRoot}" isn't one of the last ${ANON_ROOT_HISTORY} settled group roots`,
    );
  }

  let valid = false;
  try {
    valid = await verifyProof({
      merkleTreeDepth: depth,
      merkleTreeRoot: merkleRoot,
      nullifier,
      message: messageOf(href, timestamp),
      scope: scopeOf(link),
      points: proof,
    });
  } catch (err) {
    log(`anon-upvote: verifyProof threw "${err.toString()}"`);
    valid = false;
  }
  if (!valid) {
    throw new Error("anon-upvote: invalid Semaphore proof");
  }
}

// What the website shows in the anonymous upvote sheet.
export function status(identity, now = Math.floor(Date.now() / 1000)) {
  const karma = identity ? karmaAt(identity) : 0;
  const member = identity ? getAnonMember(identity) : null;
  return {
    minKarma: ANON_MIN_KARMA,
    karma,
    eligible: karma >= ANON_MIN_KARMA,
    member: member
      ? {
          commitment: member.commitment,
          timestamp: member.timestamp,
          settled: member.timestamp <= now - ANON_ROOT_SETTLE_SECS,
          settlesAt: member.timestamp + ANON_ROOT_SETTLE_SECS,
        }
      : null,
  };
}

// Semaphore's proving artifacts (circuit wasm and zkey) for each tree depth.
// The verification keys bundled in @semaphore-protocol/proof belong to this
// version. Nodes cache them on disk and serve them to the website, so the
// browser downloads them from Kiwi and not from a third party.
export const ARTIFACTS_VERSION = "4.13.0";
const ARTIFACTS_URL = "https://snark-artifacts.pse.dev/semaphore";
const inflight = new Map();

export function artifactName(depth, kind) {
  return `semaphore-${depth}.${kind}`;
}

export function parseArtifactName(name) {
  const match = /^semaphore-([1-9]|[12][0-9]|3[0-2])\.(wasm|zkey)$/.exec(name);
  if (!match) return null;
  return { depth: parseInt(match[1], 10), kind: match[2] };
}

export async function ensureArtifact(depth, kind, dir) {
  const name = artifactName(depth, kind);
  const target = path.join(dir, ARTIFACTS_VERSION, name);
  try {
    await fs.access(target);
    return target;
  } catch (err) {}

  if (!inflight.has(target)) {
    const download = (async () => {
      await fs.mkdir(path.dirname(target), { recursive: true });
      const url = `${ARTIFACTS_URL}/${ARTIFACTS_VERSION}/${name}`;
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(`Downloading "${url}" failed: ${response.status}`);
      }
      const data = Buffer.from(await response.arrayBuffer());
      const tmp = `${target}.${process.pid}.tmp`;
      await fs.writeFile(tmp, data);
      await fs.rename(tmp, target);
      return target;
    })().finally(() => inflight.delete(target));
    inflight.set(target, download);
  }
  return await inflight.get(target);
}

export async function ensureArtifacts(depth, dir) {
  const [wasm, zkey] = await Promise.all([
    ensureArtifact(depth, "wasm", dir),
    ensureArtifact(depth, "zkey", dir),
  ]);
  return { wasm, zkey };
}
