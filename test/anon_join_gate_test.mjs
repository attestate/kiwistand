// @format
// Whether an identity may join the anonymous group must not depend on which
// amplify message of a link a node holds as its submission: that differs
// between a node that got the messages live and one that got them in trie
// order (a cache rebuild, a sync), and anyone can sign an amplify with an old
// timestamp.
import { env } from "process";
import { rm } from "fs/promises";
import { join } from "path";

import test from "ava";
import { Wallet } from "ethers";
import Database from "better-sqlite3";

import * as id from "../src/id.mjs";
import {
  EIP712_MESSAGE,
  EIP712_ANON_JOIN,
  ANON_MIN_KARMA,
} from "../src/constants.mjs";
import * as store from "../src/store.mjs";
import * as anon from "../src/anon.mjs";
import {
  countAnonJoins,
  initializeLtCache,
  linkOf,
} from "../src/cache.mjs";
import { secretFromKey } from "../src/web/src/semaphore-secret.mjs";
import { identityFromSecret } from "../src/web/src/anon-core.mjs";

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
  await rm("dbtestJoinGateA", { recursive: true, force: true });
  await rm("dbtestJoinGateB", { recursive: true, force: true });
  await globalThis.curve_bn128?.terminate?.();
});

const identityOf = (wallet) =>
  identityFromSecret(secretFromKey(wallet.privateKey));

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
  "back-dated upvotes of an identity's links don't make later nodes refuse its join",
  async (t) => {
    wipeCache();
    env.DATA_DIR = "dbtestJoinGateA";
    await rm("dbtestJoinGateA", { recursive: true, force: true });
    const trie = await store.create();
    const delegations = {};
    const now = Math.floor(Date.now() / 1000);
    const base = now - 7200;
    const run = `${now}-${Math.random().toString(16).slice(2)}`;
    const sent = [];
    const amplify = async (signer, title, href, timestamp) => {
      const signed = await id.sign(
        signer,
        id.create(title, href, "amplify", timestamp),
        EIP712_MESSAGE,
      );
      const index = await store.add(trie, signed, null, delegations, true);
      sent.push(signed);
      return index;
    };

    const member = Wallet.createRandom();
    const other = Wallet.createRandom();
    const links = [];
    let first;
    for (let i = 0; i < ANON_MIN_KARMA; i++) {
      const link = `https://example.com/gate-${run}-${i}`;
      links.push(link);
      const index = await amplify(member, `Story ${i}`, link, base + 100 + i);
      first = first ?? index;
    }
    // Someone else upvotes every one of the links, dated before the member's
    // submissions. This node holds the member as the submitter.
    for (const [i, link] of links.entries()) {
      await amplify(other, `Story ${i}`, link, base + 1 + i);
    }

    const join = await id.sign(
      member,
      {
        commitment: identityOf(member).commitment.toString(),
        type: "anon-join",
        timestamp: base + 200,
      },
      EIP712_ANON_JOIN,
    );
    await store.add(trie, join, null, delegations, true);
    sent.push(join);
    t.is(countAnonJoins(), 1);

    // An href in upper case finds the same link.
    const id0 = `kiwi:0x${first}`;
    t.is(linkOf(`kiwi:0x${first.toUpperCase()}`), linkOf(id0));
    t.truthy(linkOf(id0));

    // A node that gets the same messages in trie order holds the other key
    // as the submitter of all ten links. It must take the join all the same.
    const { refused } = await freshNode("dbtestJoinGateB", sent, delegations);
    t.deepEqual(refused, []);
    t.is(countAnonJoins(), 1);
    t.is(anon.karmaAt(member.address, base + 200), ANON_MIN_KARMA);
    // Messages after the join's timestamp don't count, and a newcomer is
    // still refused.
    t.is(anon.karmaAt(member.address, base + 99), 0);
    t.is(anon.karmaAt(Wallet.createRandom().address, base + 200), 0);
  },
);
