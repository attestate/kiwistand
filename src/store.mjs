// @format
import { env } from "process";
import { resolve } from "path";

import Piscina from "piscina";
import fastq from "fastq";
import normalizeUrl from "normalize-url";
import { utils } from "ethers";
import {
  Trie,
  BranchNode,
  ExtensionNode,
  LeafNode,
  decodeNode,
} from "@ethereumjs/trie";
import rlp from "@ethereumjs/rlp";
import { keccak256 } from "ethereum-cryptography/keccak.js";
import { decode } from "cbor-x";
import canonicalize from "canonicalize";

import log from "./logger.mjs";
import LMDB from "./lmdb.mjs";
import { getSlug } from "./utils.mjs";
import { verify, toDigest, cacheResultAsync } from "./id.mjs";
import { elog } from "./utils.mjs";
import * as messages from "./topics/messages.mjs";
import { newWalk } from "./WalkController.mjs";
import { purgeCache, invalidateActivityCaches } from "./cloudflarePurge.mjs";
import {
  insertMessage,
  isReactionComment,
  communityOpenedAt,
  insertCommunity,
  restoreCommunity,
  insertMembership,
  restoreMembership,
  insertDelegation,
  restoreDelegation,
} from "./cache.mjs";
import { isMembership, TYPES as MEMBERSHIP_TYPES } from "./memberships.mjs";
import {
  verify as verifyDelegation,
  resolve as attribute,
  HISTORY,
} from "./delegations.mjs";
import * as registry from "./chainstate/registry.mjs";
import * as sequencer from "./sequencer.mjs";
import { triggerNotification } from "./subscriptions.mjs";

const maxReaders = 500;

// NOTE: We're running the launching of Piscina workers on the top of the
// module as when this is run in a function, and the function is called
// multiple times then Piscina will continue to spawn more and more workers
// which fills up the memory fast.
const piscina = new Piscina({
  filename: resolve("./src/workers/enhancer.mjs"),
});

export const upvotes = new Set();
export const reactions = new Set();
//
// TODO: This function would benefit from constraining operation only to
// markers of the type "amplify" as to not accidentially store other types of
// markers.
export function passes(marker) {
  const exists = upvotes.has(marker);
  if (!exists) {
    upvotes.add(marker);
  }
  return !exists;
}

export function passesReaction(marker) {
  const exists = reactions.has(marker);
  if (!exists) {
    reactions.add(marker);
  }
  return !exists;
}

// NOTE: The markers must be keyed like `_add` keys them: by the signer that
// recovers from the message, not by its identity (see `_add`).
export async function cache(upvotes, comments) {
  log("Caching upvote ids of upvotes, this can take a minute...");
  const keyOf = ({ identity, signer }) => signer ?? identity;

  // Process upvotes with periodic yields
  for (let i = 0; i < upvotes.length; i++) {
    const { href, type } = upvotes[i];
    const marker = upvoteID(keyOf(upvotes[i]), href, type);
    passes(marker);

    // Yield to the event loop every 100 items
    if (i % 100 === 0 && i > 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  // Process comments with periodic yields
  for (let i = 0; i < comments.length; i++) {
    const { href, title } = comments[i];
    if (isReactionComment(title)) {
      const reactionMarker = upvoteID(keyOf(comments[i]), href, "reaction");
      passesReaction(reactionMarker);
    }

    // Yield to the event loop every 100 items
    if (i % 100 === 0 && i > 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
}

export async function create(options) {
  return await Trie.create({
    // TODO: Understand if this should this use "resolve"? The metadata db uses
    // resolve.
    db: new LMDB({ path: env.DATA_DIR, maxReaders }),
    useRootPersistence: true,
    // UPDATE 2023-11-03: Previously we had set "useNodePruning" to "true" as
    // it would delete non-reachable nodes in the db and hence clear up storage
    // space. However, when "useNodePruning" is true and a trie.put(key, value)
    // write happens at the same time as someone retrieving the trie's leaves,
    // then the leaves retrieval will fail if its branch had changes in its
    // pointers to other nodes. Hence, "useNodePruning" must be turned off as
    // it is immediately getting rid of older versions of a trie upon
    // restructuring triggered by trie.put. We now wrote a unit test that also
    // covers this scenario. Setting it to false may increase local database
    // size temporarily, however, it'll also guarantee concurrency and old
    // nodes could still be pruned occasionally (e.g. upon startup of the
    // node).
    useNodePruning: false,
    ...options,
  });
}

// NOTE: https://ethereum.github.io/execution-specs/diffs/frontier_homestead/trie/index.html#ethereum.frontier.trie.encode_internal_node
export function hash(node) {
  if (
    node instanceof BranchNode ||
    node instanceof LeafNode ||
    node instanceof ExtensionNode
  ) {
    const encoded = rlp.encode(node.raw());
    if (encoded.length < 32) return node.serialize();
    return Buffer.from(keccak256(encoded));
  } else {
    throw new Error("Must be BranchNode, LeafNode or ExtensionNode");
  }
}

// NOTE: Function not tested because we took it from the ethereumjs/trie code
// base.
export function nibblesToBuffer(arr) {
  const buf = Buffer.alloc(arr.length / 2);
  for (let i = 0; i < buf.length; i++) {
    let q = i * 2;
    buf[i] = (arr[q] << 4) + arr[++q];
  }
  return buf;
}

export function isEqual(buf1, buf2) {
  // NOTE: Ethereum doesn't hash nodes that are smaller than 32 bytes encoded,
  // so it formats them into an array of buffers. And in this case, it could be
  // that those data structures get compared to hashes. But we want to avoid
  // that at all costs and so we're throwing if we're ever coming across such.
  if (Array.isArray(buf1) || Array.isArray(buf2)) {
    throw new Error("Can only compare buffers");
  }
  if (Buffer.isBuffer(buf1) && Buffer.isBuffer(buf2)) {
    return Buffer.compare(buf1, buf2) === 0;
  }
  return false;
}

// NOTE: Only set to export because this function is imported in tests
export async function lookup(trie, hash, key) {
  const result = {
    node: null,
    type: null,
  };
  // NOTE: We're serializing nodes smaller than 32 bytes as Ethereum does.
  // And so, we have to decode them here to do a proper database lookup.
  try {
    result.node = decodeNode(hash);
    // NOTE: We report every < 32 bytes long hash as "missing" because any node
    // will always be able to decode them straight from the hash.
    result.type = "missing";
    return result;
  } catch (err) {
    // noop, we'll just continue below.
  }

  // NOTE: There are several ways we can look for matches in the database.
  // But most important is that we differentiate between nodes that are
  // missing and nodes that are hash-mismatches. That is because in cases of
  // hash mismatches, we know that the local node has the same subtree
  // available and that we'll have to descend deeper into the tree until we
  // find missing nodes. Whereas for missing nodes, we're well-served by
  // requesting them from the paired node.
  try {
    result.node = await trie.lookupNode(hash);
    result.type = "match";
  } catch (err) {
    if (err.toString().includes("Missing node in DB")) {
      // TODO: The empty buffer as a key is not recognized or leads to results.
      const path = await trie.findPath(key);
      result.node = path.node;
      result.type = "mismatch";
    } else {
      log(`Throwing error for looking up: "${hash.toString()}"`);
      throw err;
    }
  }
  return result;
}

export async function compare(localTrie, remotes) {
  const match = [];
  const missing = [];
  const mismatch = [];
  for (let i = 0; i < remotes.length; i++) {
    const remoteNode = remotes[i];

    // Yield to the event loop periodically
    if (i % 50 === 0 && i > 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }

    // NOTE: In case the level:0 is being compared and we're having to deal
    // with the root node.
    if (remoteNode.level === 0 && isEqual(localTrie.root(), remoteNode.hash)) {
      match.push(remoteNode);
      break;
    }

    const { node, type } = await lookup(
      localTrie,
      remoteNode.hash,
      remoteNode.key,
    );
    if (type === "match" && node) {
      match.push(remoteNode);
    } else if (type === "mismatch" && node) {
      mismatch.push(remoteNode);
    } else {
      missing.push(remoteNode);
    }
  }
  return {
    missing,
    mismatch,
    match,
  };
}

export async function descend(trie, level, exclude = []) {
  await new Promise((resolve) => setImmediate(resolve));
  const emptyRoot = Buffer.from(
    "56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421",
    "hex",
  );
  if (level === 0 && isEqual(emptyRoot, trie.root())) {
    return [
      {
        level: 0,
        key: Buffer.alloc(0),
        hash: trie.root(),
        node: null,
      },
    ];
  }

  // Convert exclude array to a Set for O(1) lookups instead of O(n)
  const excludeSet = new Set(exclude.map((buffer) => buffer.toString("hex")));

  let nodes = [];
  const onFound = (_, node, key, walkController, currentLevel) => {
    const nodeHash = hash(node);

    // Use Set for faster lookups
    const nodeHashHex = nodeHash.toString("hex");
    if (excludeSet.has(nodeHashHex)) return;

    if (currentLevel === 0) {
      if (level !== 0 && node instanceof LeafNode) {
        const fragments = [key, node.key()].map(nibblesToBuffer);
        key = Buffer.concat(fragments);
      } else {
        key = nibblesToBuffer(key);
      }

      nodes.push({
        level,
        key,
        hash: nodeHash,
        node,
      });
    } else if (node instanceof BranchNode || node instanceof ExtensionNode) {
      currentLevel -= 1;
      walkController.allChildren(node, key, currentLevel);
    }
  };
  try {
    await newWalk(onFound, trie, trie.root(), level);
  } catch (err) {
    if (err.toString().includes("Missing node in DB")) {
      elog(err, "descend: Didn't find any nodes");
      return nodes;
    } else {
      throw err;
    }
  }
  return nodes;
}

// NOTE: We use `utils.getAddress` from ethers here to make sure we hash a
// canonical key into the database.
//
// NOTE: Text posts (data:text/plain,) are keyed by their raw href. They must
// not be keyed by the incoming message's index as it includes the timestamp
// and signature, so a re-signed amplify would yield a new marker every time
// and as `cache` has no message, startup and runtime markers would disagree.
export function upvoteID(identity, link, type) {
  // Handle kiwi: references (upvotes of text posts)
  if (link.startsWith('kiwi:0x')) {
    return `${utils.getAddress(identity)}|${link}|${type}`;
  }

  // Regular URLs
  const normalizedLink = link.startsWith('data:') ? link : normalizeUrl(link);
  return `${utils.getAddress(identity)}|${normalizedLink}|${type}`;
}

let messagesAdded = 0;
// NOTE: `key` keys the duplicate checks of upvotes and reactions (see `_add`).
async function atomicPut(trie, message, key, delegations, signer) {
  // NOTE: Only amplifies have a marker; a community has no href.
  const marker =
    message.type === "amplify"
      ? upvoteID(key, message.href, message.type)
      : null;
  const { canonical, index } = toDigest(message);
  log(
    `Attempting to store message with index "${index}" and message: "${JSON.stringify(
      message,
    )}"`,
  );

  if (message.type === "amplify") {
    const legit = await passes(marker);
    if (!legit) {
      const err = `Message with marker "${marker}" doesn't pass legitimacy criteria (duplicate). It was probably submitted and accepted before.`;
      log(err);
      throw new Error(err);
    }
  }

  // NOTE: We used to not have this check and so the reconciliation algorithm
  // would actually allow re-adding comments back to the trie, basically just
  // overwriting what already existed there (as we're anyways storing the
  // comments at a hash as all other messages).
  //
  // However, this creates problems downstream because, for example, triggering
  // push notifications relies on getting information on whether a message is
  // newly added to the database, and so `atomicPut` would report successfully
  // adding comments to the store, when, in reality, it was just overwriting
  // existing comments.
  //
  // To check whether a comment exists and then aborting the routine now
  // prevents the above from happening.
  // NOTE: The same goes for communities, joins and leaves: a message that's
  // already stored must not be processed again (nor notify the owner again).
  if (
    message.type === "comment" ||
    message.type === "community" ||
    message.type === "delegation" ||
    isMembership(message)
  ) {
    const existingLeaf = await trie.get(Buffer.from(index, "hex"));
    if (existingLeaf) {
      const err = `Message with index "${index}" already exists in the trie. Skipping.`;
      log(err);
      throw new Error(err);
    }
  }
  if (message.type === "comment") {
    if (isReactionComment(message.title)) {
      const reactionMarker = upvoteID(key, message.href, "reaction");
      const legit = await passesReaction(reactionMarker);
      if (!legit) {
        const err = `Reaction with marker "${reactionMarker}" doesn't pass legitimacy criteria (duplicate). It was probably submitted and accepted before.`;
        log(err);
        throw new Error(err);
      }
    }
  }

  // NOTE: Posts to a community are judged with the communities table, so a
  // community goes into it before the trie: if that write fails, the message
  // isn't stored and a peer offers it again. If the trie write fails, the row
  // is restored.
  let community;
  if (message.type === "community") {
    community = insertCommunity({ ...message, index, signer });
  }
  // NOTE: Joins and leaves go into the memberships table the same way, so the
  // table only ever lacks a message the trie lacks too.
  let membership;
  if (isMembership(message)) {
    membership = insertMembership({ ...message, index, signer });
  }
  // NOTE: Delegations, too: registry.mjs builds the delegations from the
  // table.
  let delegation;
  if (message.type === "delegation") {
    delegation = insertDelegation({ ...message, index });
  }

  try {
    await trie.put(Buffer.from(index, "hex"), canonical);
    try {
      sequencer.take(`0x${index.slice(-64)}`);
      if (delegation) {
        await registry.reattribute([utils.getAddress(message.signer)]);
        purgeCache(
          "https://news.kiwistand.com:8443/api/v1/delegations?cached=true",
        ).catch((err) => log(`Failed to purge delegations: ${err}`));
      }

      const cacheEnabled = false;
      const enhancer = enhance(delegations, cacheEnabled);
      const enhancedMessage = await enhancer(message);
      insertMessage(enhancedMessage);

      // Only purge cache for regular comments, not for upvotes or emoji reactions
      if (message.type === "comment") {
        const [, commentIndex] = message.href.split(":");

        // Purge the slug-based story page synchronously so users can see their 
        // comment or emoji reaction immediately
        try {
          const story = await leaf(trie, Buffer.from(commentIndex.substring(2), "hex"), JSON.parse);
          // NOTE: We must filter for comments of comments here because their
          // title property is the comment content and not the title of the
          // story.
          if (story && story.title && story.type !== "comment") {
            await purgeCache(
              `https://news.kiwistand.com/stories/${getSlug(
                story.title,
              )}?index=${commentIndex}`,
            );
          }
        } catch (err) {
          log(`Failed to get story title for cache purging: ${err.toString()}`);
        }

        // Also purge legacy format asynchronously for any cached old URLs
        purgeCache(
          `https://news.kiwistand.com/stories?index=${commentIndex}`,
        ).catch((err) => log(`Failed to purge legacy stories cache: ${err}`));

        // API endpoint purge can still be async
        purgeCache(
          `https://news.kiwistand.com/api/v1/stories?index=${commentIndex}`,
        ).catch((err) => log(`Failed to purge Cloudflare cache: ${err}`));

        // NOTE: A reader can refetch between the purge above and the moment
        // every HTTP worker has the comment, and that response would be
        // cached for a day. Purging again a bit later drops such a copy.
        setTimeout(() => {
          purgeCache(
            `https://news.kiwistand.com/api/v1/stories?index=${commentIndex}`,
          ).catch((err) => log(`Failed to purge Cloudflare cache: ${err}`));
        }, 10000);

        // Purge context endpoint so LLM prompts include new comments
        purgeCache(
          `https://news.kiwistand.com/stories/context?index=${commentIndex}`,
        ).catch((err) => log(`Failed to purge context cache: ${err}`));
      }

      // Invalidate activity caches for all affected users in a truly non-blocking way
      // This contains synchronous getSubmission calls that can be slow
      setImmediate(() => {
        try {
          invalidateActivityCaches(message);
        } catch (err) {
          log(`Error in invalidateActivityCaches: ${err.stack}`);
        }
      });

      // Trigger notifications in a truly non-blocking way
      // This also contains potentially slow operations
      setImmediate(() => {
        triggerNotification(enhancedMessage)
          .then(() => {
            // Notification sent successfully
          })
          .catch((err) => log(`Failed to trigger notification: ${err}`));
      });
    } catch (err) {
      // NOTE: insertMessage is just a cache, so if this operation fails, we
      // want the protocol to continue to execute as normally. For a
      // community, it means this node rejects posts to it until the next
      // start puts the trie's communities into the table again (launch.mjs).
      log(
        `Inserting message threw: ${JSON.stringify(
          message,
        )}, and error. If this is an error about inserting the message into the cache, it may be ignored as it is uncritical ${
          err.stack
        }`,
      );
    }
    // No in-memory comment count incrementing; SQLite holds canonical counts
  } catch (err) {
    if (community) restoreCommunity(community);
    if (membership) restoreMembership(membership);
    if (delegation) restoreDelegation(delegation);
    if (message.type !== "amplify") {
      throw new Error(
        `atomicPut: putting to trie failed with error "${err.toString()}" for message "${JSON.stringify(
          message,
        )}"`,
      );
    }

    // NOTE: If trie.put crashes the program and upvotes.delete is hence not
    // rolled back, this is not a problem as "upvotes" is only a memory-stored
    // cached data structure that gets recomputed upon every restart of the
    // application.
    const result = upvotes.delete(marker);
    let reason = `trie.put failed with "${err.stack}". Successfully rolled back constraint`;
    if (!result) {
      reason = `trie.put failed with "${err.stack}". Tried to roll back constraint but failed`;
    }
    log(reason);
    throw new Error(reason);
  }
  log(`Stored message with index "${index}"`);
  log(`New root: "${trie.root().toString("hex")}"`);
  messagesAdded += 1;
  log(`Number of messages added: ${messagesAdded}`);

  return {
    index,
    canonical,
  };
}

// NOTE: The ethereumjs trie library doesn't support more concurrency than one
// write at a time, that is because the trie is shuffled and recomputed with a
// new leaf entering.
//
// `store.add` is the fundamental write operation and we've had cases where a
// write can disrupt a concurrent read, and I'm also speculating that we have
// had writes disrupting parallel writes (I think I have observed this
// recently).
//
// Technically, since it's hard to reason about the process of retrieval and
// writing in the ethereumjs trie, it would be best to wrap all `trie`-touching
// functions with this type of queue sequentialization seen below. But, at this
// stage it is also a potential over-optimization, as reads themselves should
// not disrupts reads, and since reads should now mostly occur through the
// sqlite cache.
//
// So, at the moment, I consider it viable enough to just sequentialize the
// writes so that they don't accidentially disrupt themselves and then to see
// where this change takes us. So this is pretty much a work in progress.
const concurrency = 1;
const queue = fastq.promise(_add, concurrency);
export async function add(
  trie,
  message,
  libp2p,
  delegations,
  synching,
  metadb,
) {
  return await queue.push({
    trie,
    message,
    libp2p,
    delegations,
    synching,
    metadb,
  });
}

export const SYNC_MAX_TIMESTAMP_DELTA_SECS = 60 * 60;

async function _add({
  trie,
  message,
  libp2p,
  delegations,
  synching = false,
  metadb = upvotes,
}) {
  // NOTE: A caller takes the delegations before its message waits in the
  // queue, and sync (src/sync.mjs) takes them once for a whole frame of
  // leaves. A delegation or revocation ahead in the queue has changed them
  // by now: with the caller's object, a key's messages dated after its
  // revocation in the same frame counted for the identity that revoked it,
  // and those after its delegation for the key itself. So the registry's
  // delegations are read again here, inside the queue.
  if (delegations?.[HISTORY]) delegations = await registry.delegations();
  const address =
    message.type === "delegation"
      ? await verifyDelegation(message)
      : verify(message);
  // NOTE: The duplicate checks of upvotes and reactions (atomicPut) are keyed
  // by the signer, not by the identity it signs for. Whether a node takes a
  // message must only depend on messages every node judges the same way, and
  // the identity depends on which delegations a node holds: they're free,
  // synced in any order, can be backdated, and a delegation counts back to the
  // signer's first message. An attacker with an identity I and a key S could
  // sign an upvote of a link by S, one by I and a delegation S to I. A node
  // that got them in this order takes all three, one that got the delegation
  // first rejects I's upvote as a duplicate forever, and the tries never match
  // again. A node that restarted would also judge differently, as `cache`
  // rebuilds the markers with every delegation. The signer recovers from the
  // message alone. So an identity can upvote a link once per key it signs
  // with, and as delegations are free, src/cache.mjs counts an identity's
  // upvotes and reactions once when they're read (COUNTED_UPVOTES).
  const key = address;

  const minTimestampSecs = parseInt(env.MIN_TIMESTAMP_SECS, 10);
  if (message.timestamp < minTimestampSecs) {
    const err = `Message timestamp is from before the year 2023 and so message is dropped: "${message.timestamp}"`;
    log(err);
    throw new Error(err);
  }

  // NOTE: Synced messages get a much larger tolerance than the HTTP API's,
  // as a peer's clock may be skewed. But every honest message entered the
  // network through some node's HTTP API, so one dated further ahead than
  // this was injected directly into p2p, e.g. to pin a story to the top of
  // /new. Rejecting it doesn't stall reconciliation: `put` in sync.mjs skips
  // messages that fail to add.
  const nowSecs = Date.now() / 1000;
  const toleranceSecs = synching
    ? SYNC_MAX_TIMESTAMP_DELTA_SECS
    : parseInt(env.MAX_TIMESTAMP_DELTA_SECS, 10);
  const maxTimestampSecs = nowSecs + toleranceSecs;
  if (message.timestamp >= maxTimestampSecs) {
    const err = `Message timestamp is more than "${toleranceSecs}" seconds in the future and so message is dropped: "${message.timestamp}"`;
    log(err);
    throw new Error(err);
  }

  if (message.type === "amplify" && message.community !== undefined) {
    const created = communityOpenedAt(message.community, delegations);
    if (created === undefined) {
      throw new Error("add: Didn't find the community of the post");
    }
    if (created >= message.timestamp) {
      throw new Error("add: The community must be older than the post");
    }
  }

  // NOTE: Joining or leaving follows the same rule as posting: the community
  // must exist and be older than the message. The signer's earlier joins and
  // leaves don't matter, so whether a node takes a message doesn't depend on
  // the order messages arrive in; the newest one per person wins when they're
  // read (cache.mjs).
  if (isMembership(message)) {
    const created = communityOpenedAt(message.community, delegations);
    if (created === undefined) {
      throw new Error("add: Didn't find the community to join or leave");
    }
    if (created >= message.timestamp) {
      throw new Error(
        "add: The community must be older than the join or leave",
      );
    }
  }

  if (message.type === "comment") {
    let [_, hash] = message.href.split(":");
    if (!hash) {
      throw new Error("add: failed to extract hash from kiwi link");
    }
    hash = hash.substring(2);

    const parser = JSON.parse;

    let root;
    try {
      root = await leaf(trie, Buffer.from(hash, "hex"), parser);
    } catch (err) {
      throw new Error(`add: Didn't find root message of comment`);
    }

    if (root.timestamp >= message.timestamp) {
      throw new Error(
        "add: child timestamp must be greater than parent timestamp",
      );
    }
  }

  const { index, canonical } = await atomicPut(
    trie,
    message,
    key,
    delegations,
    address,
  );

  if (!libp2p) {
    log(
      "Didn't distribute message after ingestion because libp2p instance isn't defined",
    );
    return index;
  }

  log(`Sending message to peers: "${messages.name}" and index: "${index}"`);
  libp2p.pubsub.publish(messages.name, canonical);
  return index;
}

export async function leaf(trie, index, parser) {
  if (!(index instanceof Buffer)) {
    throw new Error("index parameter must be of type Buffer");
  }

  let node;
  const throwIfMissing = true;
  try {
    const path = await trie.findPath(index, throwIfMissing);
    node = path.node;
  } catch (err) {
    throw new Error(
      `Didn't find node for index ${index.toString(
        "hex",
      )}, "${err.toString()}"`,
    );
  }

  if (!node || !(node instanceof LeafNode)) {
    throw new Error(
      `Didn't find a node or found a node but it wasn't of type LeafNode for index "${index}"`,
    );
  }

  let message = decode(node.value());
  if (parser) {
    message = parser(message);
  }
  return message;
}

// TODO: It'd be better to accept a JavaScript Date here and not expect a unix
// timestamp integer value.
export async function posts(
  trie,
  from,
  amount,
  parser,
  startDatetime,
  delegations,
  href,
  type,
) {
  const nodes = await leaves(
    trie,
    from,
    amount,
    parser,
    startDatetime,
    href,
    type,
  );

  const cacheEnabled = true;
  const enhancer = enhance(delegations, cacheEnabled);
  // NOTE: Enhancing all nodes at once blocked the event loop for 10+ seconds
  // at startup: every node's canonicalize() and cache lookup ran in a single
  // synchronous burst and every cache miss was queued on piscina at once. So
  // we only keep a few enhancements per piscina thread in flight and yield to
  // the event loop regularly.
  const results = new Array(nodes.length);
  let next = 0;
  const runner = async () => {
    let processed = 0;
    while (next < nodes.length) {
      const i = next++;
      try {
        results[i] = { value: await enhancer(nodes[i]) };
      } catch (err) {
        results[i] = {};
      }
      if (++processed % ENHANCE_YIELD_INTERVAL === 0) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
  };
  const concurrency = piscina.options.maxThreads * ENHANCE_TASKS_PER_THREAD;
  await Promise.all(Array.from({ length: concurrency }, runner));

  // NOTE: A node whose enhancement failed has no value.
  const posts = results
    .map(({ value }) => value)
    .filter((elem) => elem !== null && elem !== undefined);
  return posts;
}

const ENHANCE_TASKS_PER_THREAD = 4;
const ENHANCE_YIELD_INTERVAL = 10;

// NOTE: If you're wondering why the enhancer is recreated on each call of
// posts( and other calls, the reason for it is that we constantly have to
// re-query delegations as they're subject to change throughout
// the application's lifecycle (e.g. when a new person delegates).
//
// The piscina worker only recovers the signer. Resolving the identity is a
// cheap lookup, so we do it here instead of copying the whole delegations
// object to the worker for every node.
//
// NOTE: The identity isn't cached with the signer: it depends on the
// delegations and the commits (src/delegations.mjs).
function enhance(delegations, cacheEnabled) {
  return async (node) => {
    const computeFunc = async () => await piscina.run({ node });
    const result = cacheEnabled
      ? await cacheResultAsync(canonicalize(node), computeFunc)
      : await computeFunc();
    // NOTE: A delegation names its identity itself (src/delegations.mjs).
    return {
      ...result,
      identity:
        result.type === "delegation"
          ? result.identity
          : attribute(delegations, result.signer, result.index),
    };
  };
}

export async function leaves(
  trie,
  from,
  amount,
  // TODO: Is passing the parser here still necessary?
  parser,
  startDatetime,
  href,
  type = "amplify",
  root = trie.root(),
) {
  // NOTE: `type` may be a list, e.g. ["join", "leave"], to read several types
  // in one walk of the trie.
  const types = Array.isArray(type) ? type : [type];
  const known = [
    "amplify",
    "comment",
    "community",
    "delegation",
    ...MEMBERSHIP_TYPES,
  ];
  if (!types.length || !types.every((name) => known.includes(name))) {
    throw new Error(
      "store leaves: Must be called with type 'amplify', 'comment', 'community', 'join', 'leave' or 'delegation'",
    );
  }
  const nodes = [];

  let pointer = 0;
  log(`leaves: Trie root "${root.toString("hex")}"`);
  for await (const [node] of walkTrieDfs(trie, root, [])) {
    // Yield to the event loop at the beginning of each iteration
    await new Promise((resolve) => setImmediate(resolve));

    if (Number.isInteger(amount) && nodes.length >= amount) {
      break;
    }

    // Yield to the event loop periodically during heavy processing
    if (nodes.length % 100 === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }

    const value = decode(node.value());
    if (parser) {
      const parsed = parser(value);

      if (types.includes(parsed.type)) {
        pointer++;
      }

      if (Number.isInteger(from) && pointer <= from) {
        continue;
      }

      if (parsed.timestamp < startDatetime) {
        continue;
      }
      // NOTE: The type is checked first as communities, joins and leaves
      // have no href. It is always set: the check at the top of the function
      // throws otherwise.
      if (
        !types.includes(parsed.type) ||
        (href && (parsed.href.startsWith('data:') || href.startsWith('data:')
          ? parsed.href !== href
          : normalizeUrl(parsed.href) !== normalizeUrl(href)))
      ) {
        continue;
      }

      nodes.push(parsed);
    } else {
      pointer++;

      if (Number.isInteger(from) && pointer <= from) {
        continue;
      }

      nodes.push(value);
    }
  }

  return nodes;
}

/**
 * @param {Trie} trie
 * @param {Buffer | Buffer[]} nodeRef
 * @param {number[]} key
 */
async function* walkTrieDfs(trie, nodeRef, key) {
  // Yield to the event loop at the beginning of each generator step
  await new Promise((resolve) => setImmediate(resolve));

  if (
    // nodeRefs derived from BranchNode.getChildren can be arrays of buffers, but the root ref is always a single buffer
    Buffer.isBuffer(nodeRef) &&
    nodeRef.equals(trie.EMPTY_TRIE_ROOT)
  ) {
    return;
  }

  const node = await trie.lookupNode(nodeRef); // <<< Async DB lookup (shouldn't block)

  if (node instanceof LeafNode) {
    yield [node, key];
    return;
  }

  if (node instanceof ExtensionNode) {
    const keyExtension = node.key();
    const childKey = key.concat(keyExtension);
    const childRef = node.value();
    yield* walkTrieDfs(trie, childRef, childKey);
  } else if (node instanceof BranchNode) {
    for (let i = 0; i < 16; i++) {
      const childRef = node.getBranch(i);
      if (childRef) {
        const childKey = key.concat([i]);
        yield* walkTrieDfs(trie, childRef, childKey);
      }
    }
  } else {
    throw new TypeError("Unknown node type");
  }
}
