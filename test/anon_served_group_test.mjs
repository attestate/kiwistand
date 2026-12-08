// @format
import { env } from "process";
import { rm } from "fs/promises";
import { join } from "path";

import test from "ava";
import { Wallet } from "ethers";
import Database from "better-sqlite3";
import { Group } from "@semaphore-protocol/group";
import { Identity } from "@semaphore-protocol/identity";
import { generateProof } from "@semaphore-protocol/proof";

import * as id from "../src/id.mjs";
import {
  EIP712_MESSAGE,
  EIP712_ANON_JOIN,
  ANON_IDENTITY,
  ANON_MIN_KARMA,
  ANON_ROOT_HISTORY,
  ANON_ROOT_SETTLE_SECS,
} from "../src/constants.mjs";
import * as store from "../src/store.mjs";
import * as anon from "../src/anon.mjs";
import * as ens from "../src/ens.mjs";
import { anonGroup, anonStatus } from "../src/api.mjs";
import {
  getSubmission,
  calculateKarmaFromDB,
  countAnonJoins,
  initializeLtCache,
  linkOf,
} from "../src/cache.mjs";
import { secretFromKey } from "../src/web/src/semaphore-secret.mjs";
import { identityFromSecret } from "../src/web/src/anon-core.mjs";

const artifactsDir = join(env.CACHE_DIR, "semaphore-artifacts");

test.before(() => {
  // NOTE: Same tables as cache.initialize; the test cache may not have run it.
  const db = new Database(join(env.CACHE_DIR, "database.db"));
  db.exec(`
    CREATE TABLE IF NOT EXISTS submissions (id TEXT PRIMARY KEY NOT NULL, href TEXT NOT NULL UNIQUE, title TEXT NOT NULL, timestamp INTEGER NOT NULL, signer TEXT NOT NULL, identity TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS upvotes (id TEXT PRIMARY KEY NOT NULL, href TEXT NOT NULL, timestamp INTEGER NOT NULL, title TEXT NOT NULL, signer TEXT NOT NULL, identity TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS comments (id TEXT PRIMARY KEY NOT NULL, submission_id TEXT NOT NULL, timestamp INTEGER NOT NULL, title TEXT NOT NULL, signer TEXT NOT NULL, identity TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS reactions (id TEXT PRIMARY KEY NOT NULL, comment_id TEXT NOT NULL, timestamp INTEGER NOT NULL, title TEXT NOT NULL, signer TEXT NOT NULL, identity TEXT NOT NULL);
  `);
  // The group is built from every join in the cache, so start empty.
  countAnonJoins();
  db.exec(`DELETE FROM anon_members; DELETE FROM anon_nullifiers;`);
  db.close();
  initializeLtCache();
  anon.resetMemo();
});

test.after.always(async () => {
  // NOTE: snarkjs keeps worker threads for the curve around.
  await globalThis.curve_bn128?.terminate?.();
});



// An identity that joined with two commitments has no leaf (see anon.replay).
// The group served to clients left it in until its second join had settled,
// which takes ANON_ROOT_SETTLE_SECS.
test.serial(
  "the served group is one upvotes are accepted against, also after a second join that hasn't settled",
  async (t) => {
    env.DATA_DIR = "dbtestAnonServed";
    await rm("dbtestAnonServed", { recursive: true, force: true });
    const trie = await store.create();
    const delegations = {};
    const now = Math.floor(Date.now() / 1000);
    const base = now - 7200;
    const run = `${now}-${Math.random().toString(16).slice(2)}`;
    const submit = async (signer, title, href, timestamp) => {
      const message = id.create(title, href, "amplify", timestamp);
      const signed = await id.sign(signer, message, EIP712_MESSAGE);
      return await store.add(trie, signed, null, delegations);
    };
    const synching = true;
    const joinGroup = async (signer, commitment, timestamp) => {
      const message = {
        commitment: commitment.toString(),
        type: "anon-join",
        timestamp,
      };
      const signed = await id.sign(signer, message, EIP712_ANON_JOIN);
      return await store.add(trie, signed, null, delegations, synching);
    };
    const identityOf = (wallet) =>
      identityFromSecret(secretFromKey(wallet.privateKey));

    const author = Wallet.createRandom();
    const members = [Wallet.createRandom(), Wallet.createRandom()];
    const twice = Wallet.createRandom();
    const storyIndex = await submit(
      author,
      "A story",
      `https://example.com/served-${run}`,
      base,
    );
    const storyId = `kiwi:0x${storyIndex}`;
    for (const [m, member] of [...members, twice].entries()) {
      for (let i = 0; i < ANON_MIN_KARMA; i++) {
        await submit(
          member,
          `Story ${i}`,
          `https://example.com/served-${run}-${m}-${i}`,
          base + 10 + i,
        );
      }
    }
    for (const [i, member] of [...members, twice].entries()) {
      await joinGroup(member, identityOf(member).commitment, base + 100 + i);
    }
    t.is(anon.settledGroup(now).group.size, 3);

    const other = new Identity(new Uint8Array(32).fill(7)).commitment;
    // NOTE: Years ahead it isn't taken any more (ANON_MAX_AHEAD_SECS); dated
    // now it hasn't settled either.
    await t.throwsAsync(
      () => joinGroup(twice, other, now + 10 * 365 * 86400),
      { message: /in the future/ },
    );
    await joinGroup(twice, other, now);

    const { group } = anon.settledGroup(now);
    t.is(group.size, 2);
    t.is(group.root.toString(), anon.validRoots(now).at(-1));

    // A vote proven against the served group goes through, live.
    const depth = Math.max(1, group.depth);
    const artifacts = await anon.ensureArtifacts(depth, artifactsDir);
    const proof = await generateProof(
      identityOf(members[0]),
      group,
      anon.messageOf(storyId, now),
      anon.scopeOf(linkOf(storyId)),
      depth,
      artifacts,
    );
    await store.add(
      trie,
      {
        timestamp: now,
        type: "anon-upvote",
        href: storyId,
        depth: proof.merkleTreeDepth,
        merkleRoot: proof.merkleTreeRoot,
        nullifier: proof.nullifier,
        proof: proof.points.map(String),
      },
      null,
      delegations,
    );
    t.is(getSubmission(`0x${storyIndex}`).upvotes, 2);
    await rm("dbtestAnonServed", { recursive: true });
  },
);
