// @format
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
  ANON_ROOT_HISTORY,
  ANON_ROOT_SETTLE_SECS,
  ANON_JOIN_MAX_AGE_SECS,
  ANON_MAX_AHEAD_SECS,
} from "../src/constants.mjs";
import * as store from "../src/store.mjs";
import * as anon from "../src/anon.mjs";
import { anonGroup } from "../src/api.mjs";
import {
  getSubmission,
  countAnonJoins,
  initializeLtCache,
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
  store.upvotes.clear();
}

test.before(() => {
  wipeCache();
  initializeLtCache();
});
test.after.always(async () => {
  await rm("dbtestWindowA", { recursive: true, force: true });
  await rm("dbtestWindowB", { recursive: true, force: true });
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

async function freshNode(dir, sent, delegations, rounds = 3) {
  wipeCache();
  env.DATA_DIR = dir;
  await rm(dir, { recursive: true, force: true });
  const trie = await store.create();
  const ordered = [...sent].sort((a, b) =>
    id.toDigest(a).index < id.toDigest(b).index ? -1 : 1,
  );
  let refused = [];
  for (let r = 0; r < rounds; r++) {
    refused = [];
    for (const message of ordered) {
      try {
        await store.add(trie, message, null, delegations, true);
      } catch (err) {
        if (!/already exists|duplicate/.test(err.toString()))
          refused.push({ type: message.type, error: err.toString() });
      }
    }
  }
  return { trie, refused };
}

// A live upvote may be dated up to a minute ahead, and its roots come from the
// joins dated ANON_ROOT_SETTLE_SECS before it. No such join may still be
// taken live after the upvote.
test.serial(
  "live joins can't be dated before the settle time of an upvote a node already took",
  async (t) => {
    wipeCache();
    env.DATA_DIR = "dbtestWindowA";
    await rm("dbtestWindowA", { recursive: true, force: true });
    const trie = await store.create();
    const delegations = {};
    const start = Math.floor(Date.now() / 1000);
    const base = start - 7200;
    const run = `${start}-${Math.random().toString(16).slice(2)}`;
    const sent = [];
    const amplify = async (signer, title, href, timestamp) => {
      const signed = await id.sign(
        signer,
        id.create(title, href, "amplify", timestamp),
        EIP712_MESSAGE,
      );
      const index = await store.add(trie, signed, null, delegations);
      sent.push(signed);
      return index;
    };
    const joinMsg = async (signer, timestamp) =>
      await id.sign(
        signer,
        {
          commitment: identityOf(signer).commitment.toString(),
          type: "anon-join",
          timestamp,
        },
        EIP712_ANON_JOIN,
      );

    const author = Wallet.createRandom();
    const voter = Wallet.createRandom();
    const sybils = Array.from({ length: ANON_ROOT_HISTORY + 1 }, () =>
      Wallet.createRandom(),
    );
    const storyIndex = await amplify(
      author,
      "A story",
      `https://example.com/window-${run}`,
      base,
    );
    const storyId = `kiwi:0x${storyIndex}`;
    for (const [m, w] of [voter, ...sybils].entries()) {
      for (let i = 0; i < ANON_MIN_KARMA; i++) {
        await amplify(
          w,
          `S ${i}`,
          `https://example.com/window-${run}-${m}-${i}`,
          base + 10 + i,
        );
      }
    }
    const vj = await joinMsg(voter, base + 100);
    await store.add(trie, vj, null, delegations, true);
    sent.push(vj);

    // Live: an upvote dated 50 seconds ahead.
    const now = Math.floor(Date.now() / 1000);
    const voteTime = now + 50;
    const vote = await prove(voter, storyId, voteTime);
    await store.add(trie, vote, null, delegations);
    sent.push(vote);
    t.is(getSubmission(`0x${storyIndex}`).upvotes, 2);

    // Live: 17 joins dated at the upvote's settle time. They'd leave its
    // root out of the last 16.
    for (const w of sybils) {
      await t.throwsAsync(
        async () =>
          store.add(
            trie,
            await joinMsg(w, voteTime - ANON_ROOT_SETTLE_SECS),
            null,
            delegations,
          ),
        { message: /too far in the past/ },
      );
    }
    // As far back as a live join goes, they don't count for this upvote.
    for (const w of sybils) {
      const join = await joinMsg(
        w,
        Math.floor(Date.now() / 1000) - ANON_JOIN_MAX_AGE_SECS + 5,
      );
      await store.add(trie, join, null, delegations);
      sent.push(join);
    }
    t.true(Math.floor(Date.now() / 1000) < voteTime, "everything was live");
    t.true(anon.validRoots(voteTime).includes(vote.merkleRoot));

    // A node that syncs the same messages takes the upvote too.
    const { refused } = await freshNode("dbtestWindowB", sent, delegations);
    t.deepEqual(refused, []);
    t.is(getSubmission(`0x${storyIndex}`).upvotes, 2);

    // Dated far ahead, an anonymous message isn't taken, synced or not.
    const ahead = Math.floor(Date.now() / 1000) + 365 * 24 * 3600;
    const late = Wallet.createRandom();
    for (const synching of [true, false]) {
      await t.throwsAsync(
        async () =>
          store.add(
            trie,
            await prove(voter, storyId, ahead),
            null,
            delegations,
            synching,
          ),
        { message: /in the future/ },
      );
      await t.throwsAsync(
        async () =>
          store.add(trie, await joinMsg(late, ahead), null, delegations, synching),
        { message: /in the future/ },
      );
    }
    t.true(
      ANON_JOIN_MAX_AGE_SECS + ANON_MAX_AHEAD_SECS < ANON_ROOT_SETTLE_SECS,
    );
  },
);

test.serial("the served group is built once per change, not per request", (t) => {
  wipeCache();
  const db = new Database(dbFile);
  const insert = db.prepare(
    `INSERT INTO anon_members (id, identity, commitment, timestamp) VALUES (?, ?, ?, ?)`,
  );
  const add = (i) =>
    insert.run(
      `kiwi:0x${i.toString(16).padStart(72, "0")}`,
      `0x${i.toString(16).padStart(40, "0")}`,
      (BigInt(i) * 7919n + 13n).toString(),
      1700000000 + i,
    );
  for (let i = 0; i < 20; i++) add(i);
  anon.resetMemo();

  // 10 joins have settled, 10 are pending.
  const at = 1700000000 + 9 + ANON_ROOT_SETTLE_SECS;
  const first = anon.settledGroup(at);
  t.is(first.group.size, 10);
  t.is(first.pending, 10);
  t.is(anon.settledGroup(at), first);
  // A join settles.
  const second = anon.settledGroup(at + 1);
  t.not(second, first);
  t.is(second.group.size, 11);
  t.is(second.pending, 9);
  t.is(anon.settledGroup(at + 1), second);
  // A join arrives.
  add(20);
  const third = anon.settledGroup(at + 1);
  t.not(third, second);
  t.is(third.group.size, 11);
  t.is(third.pending, 10);
  // The same roots as before.
  t.is(
    third.group.root.toString(),
    anon.validRoots(at + 1).at(-1),
  );
  db.close();
  wipeCache();
});
