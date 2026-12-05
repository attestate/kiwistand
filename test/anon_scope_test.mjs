// @format
// Which amplify message of a link is "the story's submission" depends on the
// order a node saw the messages in. An anonymous upvote must be valid, and
// count once per member, on every node all the same.
import { env } from "process";
import { rm } from "fs/promises";
import { join } from "path";

import test from "ava";
import { Wallet } from "ethers";
import Database from "better-sqlite3";
import { generateProof } from "@semaphore-protocol/proof";

import * as id from "../src/id.mjs";
import {
  EIP712_MESSAGE,
  EIP712_ANON_JOIN,
  ANON_MIN_KARMA,
} from "../src/constants.mjs";
import * as store from "../src/store.mjs";
import * as anon from "../src/anon.mjs";
import {
  getSubmission,
  countAnonJoins,
  initializeLtCache,
  isSubmission,
  linkOf,
} from "../src/cache.mjs";
import { secretFromKey } from "../src/web/src/semaphore-secret.mjs";
import { identityFromSecret } from "../src/web/src/anon-core.mjs";

const artifactsDir = join(env.CACHE_DIR, "semaphore-artifacts");
const dbFile = join(env.CACHE_DIR, "database.db");

function wipeCache() {
  const db = new Database(dbFile);
  db.exec(`
    CREATE TABLE IF NOT EXISTS submissions (id TEXT PRIMARY KEY NOT NULL, href TEXT NOT NULL UNIQUE, title TEXT NOT NULL, timestamp INTEGER NOT NULL, signer TEXT NOT NULL, identity TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS upvotes (id TEXT PRIMARY KEY NOT NULL, href TEXT NOT NULL, timestamp INTEGER NOT NULL, title TEXT NOT NULL, signer TEXT NOT NULL, identity TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS comments (id TEXT PRIMARY KEY NOT NULL, submission_id TEXT NOT NULL, timestamp INTEGER NOT NULL, title TEXT NOT NULL, signer TEXT NOT NULL, identity TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS reactions (id TEXT PRIMARY KEY NOT NULL, comment_id TEXT NOT NULL, timestamp INTEGER NOT NULL, title TEXT NOT NULL, signer TEXT NOT NULL, identity TEXT NOT NULL);
  `);
  countAnonJoins();
  db.exec(
    `DELETE FROM anon_members; DELETE FROM anon_nullifiers; DELETE FROM upvotes; DELETE FROM submissions;`,
  );
  db.close();
  anon.resetMemo();
  // The in-memory duplicate markers of ordinary upvotes belong to a node too.
  store.upvotes.clear();
}

test.before(() => {
  wipeCache();
  initializeLtCache();
});

test.after.always(async () => {
  await globalThis.curve_bn128?.terminate?.();
});

const identityOf = (wallet) =>
  identityFromSecret(secretFromKey(wallet.privateKey));

async function prove(member, storyId, timestamp) {
  const link = linkOf(storyId);
  const { group } = anon.settledGroup(timestamp);
  const depth = Math.max(1, group.depth);
  const artifacts = await anon.ensureArtifacts(depth, artifactsDir);
  const proof = await generateProof(
    identityOf(member),
    group,
    anon.messageOf(storyId, timestamp),
    anon.scopeOf(link),
    depth,
    artifacts,
  );
  return {
    timestamp,
    type: "anon-upvote",
    href: storyId,
    depth: proof.merkleTreeDepth,
    merkleRoot: proof.merkleTreeRoot,
    nullifier: proof.nullifier,
    proof: proof.points.map(String),
  };
}

// A fresh node gets the leaves in trie order, i.e. by index (timestamp first).
async function freshNode(dir, sent, delegations) {
  wipeCache();
  env.DATA_DIR = dir;
  await rm(dir, { recursive: true, force: true });
  const trie = await store.create();
  const ordered = [...sent].sort((a, b) =>
    id.toDigest(a).index < id.toDigest(b).index ? -1 : 1,
  );
  const refused = [];
  for (const message of ordered) {
    try {
      await store.add(trie, message, null, delegations, true);
    } catch (err) {
      refused.push({ message, error: err.toString() });
    }
  }
  return { trie, refused };
}

test.serial(
  "a back-dated ordinary upvote doesn't make later nodes refuse a story's anonymous upvotes",
  async (t) => {
    wipeCache();
    env.DATA_DIR = "dbtestScopeA";
    await rm("dbtestScopeA", { recursive: true, force: true });
    const trie = await store.create();
    const delegations = {};
    const now = Math.floor(Date.now() / 1000);
    const base = now - 7200;
    const run = `${now}-${Math.random().toString(16).slice(2)}`;
    const sent = [];
    const amplify = async (signer, title, href, timestamp, synching) => {
      const signed = await id.sign(
        signer,
        id.create(title, href, "amplify", timestamp),
        EIP712_MESSAGE,
      );
      const index = await store.add(trie, signed, null, delegations, synching);
      sent.push(signed);
      return index;
    };

    const author = Wallet.createRandom();
    const attacker = Wallet.createRandom(); // no karma, not a member
    const members = [Wallet.createRandom(), Wallet.createRandom()];
    const link = `https://example.com/scope-${run}`;

    const storyIndex = await amplify(author, "A story", link, base);
    const storyId = `kiwi:0x${storyIndex}`;
    for (const [m, member] of members.entries()) {
      for (let i = 0; i < ANON_MIN_KARMA; i++) {
        await amplify(
          member,
          `Story ${i}`,
          `https://example.com/scope-${run}-${m}-${i}`,
          base + 10 + i,
        );
      }
    }
    for (const [i, member] of members.entries()) {
      const signed = await id.sign(
        member,
        {
          commitment: identityOf(member).commitment.toString(),
          type: "anon-join",
          timestamp: base + 100 + i,
        },
        EIP712_ANON_JOIN,
      );
      await store.add(trie, signed, null, delegations, true);
      sent.push(signed);
    }

    // An ordinary upvote of the story, sent live, dated before the story.
    const attackIndex = await amplify(
      attacker,
      "A story",
      link,
      base - 50,
      false,
    );
    const attackId = `kiwi:0x${attackIndex}`;
    t.true(isSubmission(storyId));
    t.false(isSubmission(attackId));

    // Node A (saw the story first): the anonymous upvote counts.
    const vote = await prove(members[0], storyId, now);
    await store.add(trie, vote, null, delegations);
    sent.push(vote);
    t.is(getSubmission(`0x${storyIndex}`).upvotes, 3);

    // The same member can't vote again by naming the link's other message.
    const again = await prove(members[0], attackId, now + 1);
    t.is(again.nullifier, vote.nullifier);
    await t.throwsAsync(
      async () => await store.add(trie, again, null, delegations),
      { message: /duplicate/ },
    );
    t.is(getSubmission(`0x${storyIndex}`).upvotes, 3);

    // Node B gets the same messages through sync (or node A rebuilds its
    // cache from its trie): the back-dated upvote is the submission there.
    // The anonymous upvote is accepted and counted all the same.
    const { trie: trieB, refused } = await freshNode(
      "dbtestScopeB",
      sent,
      delegations,
    );
    t.false(isSubmission(storyId));
    t.true(isSubmission(attackId));
    t.deepEqual(refused, []);
    t.is(getSubmission(`0x${attackIndex}`).upvotes, 3);

    // A vote proven on node B, which names the other message, is the same
    // member's vote: node B refuses it as a duplicate too.
    const onB = await prove(members[0], attackId, now + 2);
    t.is(onB.nullifier, vote.nullifier);
    await t.throwsAsync(
      async () => await store.add(trieB, onB, null, delegations),
      { message: /duplicate/ },
    );
    // The other member's vote, proven on node B, is counted there.
    const other = await prove(members[1], attackId, now + 3);
    await store.add(trieB, other, null, delegations);
    t.is(getSubmission(`0x${attackIndex}`).upvotes, 4);

    await rm("dbtestScopeA", { recursive: true, force: true });
    await rm("dbtestScopeB", { recursive: true, force: true });
  },
);
