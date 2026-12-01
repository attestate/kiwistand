// @format
// Delegations (protocol 15.0.0).
//
// An identity (the user's wallet, which owns profile and karma) lets a signer
// (a key on a device, which signs stories, upvotes and comments) sign for it
// with one `Delegation` message that the identity signs (EIP712_DELEGATION in
// src/constants.mjs). It holds the signer's signature of
// `Authorization(address identity,bool authorize,uint256 timestamp)` for the
// identity and the delegation's timestamp, so nobody can claim a signer
// without its consent, and an identity can't replay an old authorization to
// claim the signer again after a revocation or a delegation to someone else. No transaction, no ETH. A
// revocation is the same message with `authorize` false and no signature of
// the signer.
//
// Timestamps decide whom a signer's message counts for: the identity of the
// signer's latest delegation dated before it, or the signer itself if that
// was a revocation. A revocation only counts if the signer's identity at that
// point signed it. Messages a signer signed before its first delegation count
// for that delegation's identity. Delegations from OP Mainnet (the snapshot)
// come before every message. On a node that checks the commits on Ethereum
// (src/commits.mjs), a message that wasn't witnessed in time counts for its
// signer.
import { env } from "process";

import { utils } from "ethers";
import { createPublicClient, http } from "viem";
import { resolveIdentity } from "@attestate/delegator2";

import {
  EIP712_DOMAIN,
  EIP712_DELEGATION,
  EIP712_AUTHORIZATION,
} from "./constants.mjs";
import { validate, toDigest } from "./id.mjs";
import { sequenced, genesisTime } from "./commits.mjs";
import { enabled as sequencing } from "./sequencer.mjs";

export function create({
  identity,
  signer,
  authorization,
  authorize,
  timestamp,
}) {
  return {
    type: "delegation",
    identity,
    signer,
    authorization: authorize ? authorization : "0x",
    authorize,
    timestamp,
  };
}

// The signer's half: its signature of the identity's address and the
// delegation's timestamp.
export async function authorization(signer, identity, timestamp) {
  if (!Number.isInteger(timestamp)) {
    throw new Error("authorization: timestamp must be the delegation's");
  }
  const value = {
    identity: utils.getAddress(identity),
    authorize: true,
    timestamp,
  };
  return await signer._signTypedData(
    EIP712_DOMAIN,
    EIP712_AUTHORIZATION,
    value,
  );
}

// Whether this node checks a smart wallet's signature itself: only the
// sequencer does, and only for a delegation dated after the genesis. One
// dated up to it would be in the genesis set on the sequencer alone if the
// next commit didn't list it, and it never counts anyway.
function checks(timestamp) {
  const genesis = genesisTime();
  return sequencing() && genesis !== undefined && timestamp > genesis;
}

// The identity that signed a delegation, or throws. EOAs are checked locally.
// A smart wallet's signature (ERC-1271, or ERC-6492 before it's deployed)
// can't be: a contract on another chain decides whether it's valid, and it
// can answer differently every time it's asked. So only the sequencer asks
// it, over an RPC of the chain it lives on (SMART_WALLET_RPC_URL), and every
// other node takes such a delegation once a sequencer commit lists its ID
// (src/commits.mjs). `listed` and `sequencer` are for tests.
export async function verify(
  message,
  rpc = env.SMART_WALLET_RPC_URL,
  { listed = sequenced, sequencer = checks } = {},
) {
  validate(message);
  const identity = utils.getAddress(message.identity);
  const signer = utils.getAddress(message.signer);
  if (identity === signer) {
    throw new Error("A signer can't be its own identity");
  }

  const { type, authorization, authorize, timestamp, signature } = message;
  if (authorize) {
    // NOTE: The authorization covers the delegation's timestamp. Without it,
    // an identity that once held the signer could sign a new delegation with
    // the old authorization, dated after a revocation or after the signer's
    // delegation to another identity, and take the signer's messages back.
    const value = { identity, authorize: true, timestamp };
    const recovered = utils.verifyTypedData(
      EIP712_DOMAIN,
      EIP712_AUTHORIZATION,
      value,
      authorization,
    );
    if (recovered !== signer) {
      throw new Error("The signer didn't sign the identity");
    }
  } else if (authorization !== "0x") {
    throw new Error("A revocation has no authorization");
  }

  const value = { type, signer, authorization, authorize, timestamp };
  let recovered;
  try {
    recovered = utils.verifyTypedData(
      EIP712_DOMAIN,
      EIP712_DELEGATION,
      value,
      signature,
    );
  } catch (err) {
    // NOTE: Not an ECDSA signature, e.g. a smart wallet's.
  }
  if (recovered === identity) return identity;

  // NOTE: Whether a node takes a message must only depend on what every node
  // sees the same way. If each node asked the wallet, its owner could have it
  // say yes to one node and no to the next, or a node without the RPC would
  // never take the delegation, and their tries would never match again; nor
  // would their communities and whom the signer's messages count for. The
  // commits are the same for every node, and a listing never goes away, so a
  // node that rejects the delegation for now takes it once it read the
  // commit, when a peer offers it again. The ID is the hash of the whole
  // message, `identity` and `signature` included, so a listing can't stand
  // for another message.
  const id = `0x${toDigest(message).index.slice(-64)}`;
  if (listed(id)) return identity;
  if (!rpc || !sequencer(timestamp)) {
    throw new Error("The identity didn't sign the delegation");
  }

  // NOTE: A short timeout and no retries: this runs in the queue that takes
  // one message at a time (store.add), and anyone can send a delegation with
  // a signature that isn't the identity's. With viem's defaults (10 seconds,
  // 3 retries) each one would hold up every other message for that long.
  const client = createPublicClient({
    transport: http(rpc, { timeout: 3000, retryCount: 0 }),
  });
  const valid = await client.verifyTypedData({
    address: identity,
    domain: EIP712_DOMAIN,
    types: EIP712_DELEGATION,
    primaryType: "Delegation",
    message: value,
    signature,
  });
  if (!valid) throw new Error("The identity didn't sign the delegation");
  return identity;
}

// Delegations are sorted by [timestamp, index], arrays compared element by
// element.
function compare(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] === b[i]) continue;
    return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

// A trie key's timestamp.
const timestampOf = (index) => parseInt(index.slice(0, -64), 16);

// The identity a signer signs for at `timestamp` among its delegations
// (sorted), or null if it signs for itself.
function attribute(entries, timestamp) {
  let identity;
  for (const entry of entries) {
    if (entry.at[0] >= timestamp) break;
    if (entry.authorize) identity = entry.identity;
    else if (identity === entry.identity) identity = null;
  }
  if (identity === undefined) {
    identity = entries.find(({ authorize }) => authorize)?.identity ?? null;
  }
  return identity;
}

export const HISTORY = Symbol("history");

// The delegations as nodes pass them around: signers to their identities now,
// for resolveIdentity of @attestate/delegator2. Under HISTORY, every signer's
// delegations by timestamp, for `resolve`. `base` are signers to identities
// from before the protocol's delegations, `rows` the delegation messages
// ({index, signer, identity, authorize}), `late` tells whether a message
// (its index) wasn't witnessed in time and `beforeGenesis` whether it's dated
// up to the genesis (src/commits.mjs).
export function build(
  base,
  rows,
  late = () => false,
  beforeGenesis = () => false,
) {
  const signers = new Map();
  for (const [signer, identity] of Object.entries(base)) {
    signers.set(utils.getAddress(signer), [
      {
        identity: utils.getAddress(identity),
        authorize: true,
        at: [-Infinity],
      },
    ]);
  }
  for (const row of rows) {
    const signer = utils.getAddress(row.signer);
    if (!signers.has(signer)) signers.set(signer, []);
    signers.get(signer).push({
      identity: utils.getAddress(row.identity),
      authorize: Boolean(row.authorize),
      at: [timestampOf(row.index), row.index],
    });
  }

  const delegations = {};
  for (const [signer, entries] of signers) {
    entries.sort((a, b) => compare(a.at, b.at));
    const identity = attribute(entries, Infinity);
    if (identity) delegations[signer] = identity;
  }
  delegations[HISTORY] = {
    signers,
    late,
    beforeGenesis,
    lateDelegations: new Map(),
  };
  return delegations;
}

// Whom the message `index` that `signer` signed counts for.
export function resolve(delegations, signer, index) {
  const address = utils.getAddress(signer);
  const history = delegations[HISTORY];
  const entries = history?.signers.get(address);
  if (!entries || index === undefined) {
    return resolveIdentity(delegations, address);
  }
  if (history.late(index)) return address;
  // NOTE: A delegation that wasn't witnessed in time doesn't count either.
  // Its timestamp decides from when on it counts, and a stolen key can sign
  // an authorization for any timestamp: the thief would delegate the key to
  // a fresh identity, dated just after the owner's delegation, and from then
  // on every message the key signed, back to the owner's, and the karma from
  // them would count for the thief. The owner's revocation couldn't undo it,
  // as it only clears the owner's own delegation. Whether a node takes a
  // message must not depend on `late` (see `timeless`), and it doesn't: the
  // signers to identities (`build`) and `keysOf` still hold every
  // delegation. Only whom a message counts for does.
  const counted = entries.filter(({ at }) => !lateDelegation(history, at));
  if (counted.length === 1 && counted[0].authorize) {
    return counted[0].identity;
  }
  return attribute(counted, timestampOf(index)) ?? address;
}

// Whether the delegation at `at` wasn't witnessed in time. `late` asks the
// database, and `resolve` asks it about every delegation of the signer for
// every message, so each answer is kept until the delegations are built
// again (src/chainstate/registry.mjs does so when the commits change).
// NOTE: Otherwise anyone could stall a node: delegations are free, and a key
// with D of them and M messages would cost M * D queries per message read and
// M * D^2 for crediting them as the delegations come in.
function lateDelegation(history, at) {
  if (at.length < 2) return false;
  const [, index] = at;
  const known = history.lateDelegations?.get(index);
  if (known !== undefined) return known;
  // NOTE: A delegation message dated up to the genesis doesn't count either.
  // Such a message is only late once a sequencer commit lists it
  // (commits.late), as nodes can't tell whether it was in the genesis set.
  // Until then, an hour or more, it would count, and for every message its
  // signer ever signed. A stolen or revoked key could sign one delegation
  // after the other to a fresh identity, each dated just after
  // MIN_TIMESTAMP_SECS, and that identity would hold the key's messages and
  // karma nearly all the time. The delegations from before the genesis are
  // the snapshot's (`base` in `build`), which aren't messages and count.
  const late = Boolean(history.beforeGenesis?.(index)) || history.late(index);
  history.lateDelegations?.set(index, late);
  return late;
}

// The same delegations, but blind to the commits: every message counts by
// its timestamp, as if none were late. Whether a node takes a message must not
// depend on `late`. It depends on this node's RPC settings and on how far it
// has read the commits, and a pending message becomes late an hour later. A
// node that judged the message before that would then disagree with one that
// judged it after, and their tries would never match again.
export function timeless(delegations) {
  const history = delegations[HISTORY];
  if (!history) return delegations;
  return {
    ...delegations,
    [HISTORY]: {
      ...history,
      late: () => false,
      beforeGenesis: () => false,
      lateDelegations: new Map(),
    },
  };
}

// The signers that ever signed for `identity`.
export function keysOf(delegations, identity) {
  const target = identity.toLowerCase();
  const signers = [];
  for (const [signer, entries] of delegations[HISTORY]?.signers ?? []) {
    if (entries.some((entry) => entry.identity.toLowerCase() === target)) {
      signers.push(signer);
    }
  }
  return signers;
}
