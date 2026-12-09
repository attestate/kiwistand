import test from "ava";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { Wallet, utils } from "ethers";

// NOTE: A cache directory of its own, so that cache.initialize creates the
// production tables with their foreign keys (see deletion_rebuild_test.mjs).
process.env.CACHE_DIR = mkdtempSync(join(tmpdir(), "kiwi-respelled-"));
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "kiwi-respelled-trie-"));
const cache = await import("../src/cache.mjs");
const store = await import("../src/store.mjs");
const id = await import("../src/id.mjs");
const { EIP712_MESSAGE, EIP712_DELETE } = await import("../src/constants.mjs");

// A message's id contains its signature. These are other ways to write one
// signature; every one recovers the same signer and gives another id. None
// needs the signer's key.
function respell(signature) {
  const { r, s, v, _vs } = utils.splitSignature(signature);
  const n = BigInt(
    "0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141",
  );
  const otherS = utils.hexZeroPad(utils.hexlify(n - BigInt(s)), 32);
  return {
    upper: "0x" + signature.slice(2).toUpperCase(),
    lowV: signature.slice(0, -2) + (v - 27).toString(16).padStart(2, "0"),
    short: r + _vs.slice(2),
    highS: r + otherS.slice(2) + (v === 27 ? "1c" : "1b"),
  };
}

const sign = async (signer, title, href, type, timestamp) =>
  await id.sign(signer, id.create(title, href, type, timestamp), EIP712_MESSAGE);
const signDeletion = async (signer, href, timestamp) =>
  await id.sign(signer, { href, type: "delete", timestamp }, EIP712_DELETE);

test.serial("every spelling is the author's message, with its own id", async (t) => {
  const author = Wallet.createRandom();
  const message = await sign(author, "hi", "https://example.com", "amplify", 1700000000);
  const ids = new Set([id.toDigest(message).index]);
  for (const signature of Object.values(respell(message.signature))) {
    const copy = { ...message, signature };
    t.is(id.verify(copy), author.address);
    ids.add(id.toDigest(copy).index);
  }
  t.is(ids.size, 5);
});

test.serial(
  "a deleted comment doesn't come back with its signature respelled",
  async (t) => {
    cache.initializeReactions();
    cache.initialize([]);
    const trie = await store.create();
    const author = Wallet.createRandom();
    const victim = Wallet.createRandom();
    const other = Wallet.createRandom();
    const delegations = {};
    const now = Math.floor(Date.now() / 1000) - 100;
    const add = async (message) =>
      await store.add(trie, message, null, delegations);

    const link = `https://example.com/respelled-${now}`;
    const story = await add(await sign(author, "A story", link, "amplify", now));
    const parent = `kiwi:0x${story}`;
    const regret = await sign(victim, "something I regret", parent, "comment", now + 1);
    const comment = await add(regret);
    const spellings = respell(regret.signature);

    // One copy is already there when the deletion comes, with a reaction.
    const early = await add({ ...regret, signature: spellings.upper });
    await add(await sign(other, "🥝", `kiwi:0x${early}`, "comment", now + 2));
    t.is(cache.getSubmission(`0x${story}`).comments.length, 2);

    await add(await signDeletion(victim, `kiwi:0x${comment}`, now + 3));
    t.is(cache.findMessage(`kiwi:0x${comment}`), null);
    t.is(cache.findMessage(`kiwi:0x${early}`), null);
    t.is(cache.getSubmission(`0x${story}`).comments.length, 0);

    // The others come after it.
    for (const name of ["lowV", "short", "highS"]) {
      const copy = await add({ ...regret, signature: spellings[name] });
      t.not(copy, comment);
      t.is(cache.findMessage(`kiwi:0x${copy}`), null, name);
    }
    t.is(cache.getSubmission(`0x${story}`).comments.length, 0);

    // What isn't the deleted comment stays possible: the same text again at
    // another time, the same text by someone else, and other comments.
    await add(await sign(victim, "something I regret", parent, "comment", now + 4));
    await add(await sign(other, "something I regret", parent, "comment", now + 1));
    await add(await sign(victim, "something else", parent, "comment", now + 1));
    t.is(cache.getSubmission(`0x${story}`).comments.length, 3);
  },
);

// NOTE: cache.initialize only fills empty tables, so the rebuild is done the
// way it does it: every message through insertMessage, in rebuildOrder. Each
// order gets a story of its own.
test.serial(
  "a rebuilt cache leaves out a deleted comment's copies, in any order",
  (t) => {
    const first = "0x1111111111111111111111111111111111111111";
    const second = "0x2222222222222222222222222222222222222222";
    const by = (identity) => ({ signer: identity, identity });
    for (const order of [0, 1, 2]) {
      const hex = (seed) => `${order}${seed}`.padEnd(72, "0");
      const ref = (seed) => `kiwi:0x${hex(seed)}`;
      const upvotes = [
        {
          type: "amplify",
          href: `https://example.com/respelled-rebuild-${order}`,
          index: hex("a1"),
          title: "A story",
          timestamp: 1000,
          ...by(first),
        },
      ];
      const comment = (seed, title, timestamp, identity) => ({
        type: "comment",
        href: ref("a1"),
        index: hex(seed),
        title,
        timestamp,
        ...by(identity),
      });
      const deleted = comment("c2", "something I regret", 1010, second);
      const copyBefore = comment("c1", "something I regret", 1010, second);
      const copyAfter = comment("c3", "something I regret", 1010, second);
      const reaction = {
        type: "comment",
        href: ref("c1"),
        index: hex("e1"),
        title: "🥝",
        timestamp: 1011,
        ...by(first),
      };
      const kept = [
        comment("c4", "something I regret", 1012, second),
        comment("c5", "something I regret", 1010, first),
        comment("c6", "something else", 1010, second),
      ];
      const deletions = [
        {
          type: "delete",
          href: ref("c2"),
          index: hex("d1"),
          timestamp: 1020,
          ...by(second),
        },
        // Signed by someone else: removes nothing.
        {
          type: "delete",
          href: ref("c6"),
          index: hex("d2"),
          timestamp: 1021,
          ...by(first),
        },
      ];
      const comments = [
        [copyBefore, reaction, deleted, copyAfter, ...kept],
        [deleted, copyBefore, reaction, copyAfter, ...kept],
        [...kept, copyAfter, copyBefore, reaction, deleted],
      ][order];

      for (const message of cache.rebuildOrder(upvotes, comments, deletions)) {
        cache.insertMessage(message);
      }
      const ids = cache
        .getSubmission(`0x${hex("a1")}`)
        .comments.map(({ index }) => index)
        .sort();
      t.deepEqual(
        ids,
        [hex("c4"), hex("c5"), hex("c6")],
        `order ${order}`,
      );
      t.is(cache.findMessage(ref("e1")), null);
    }
  },
);

// NOTE: store.mjs sends the notifications and emails of a comment unless
// insertMessage returns null for it. So it has to for every message of a
// deleted comment: its copies after the deletion, and the comment itself
// when the deletion was there first.
test.serial(
  "the cache reports a deleted comment and its copies as left out",
  (t) => {
    const first = "0x3333333333333333333333333333333333333333";
    const second = "0x4444444444444444444444444444444444444444";
    const by = (identity) => ({ signer: identity, identity });
    const hex = (seed) => `9${seed}`.padEnd(72, "0");
    const ref = (seed) => `kiwi:0x${hex(seed)}`;
    const comment = (seed, title, timestamp, identity) => ({
      type: "comment",
      href: ref("a1"),
      index: hex(seed),
      title,
      timestamp,
      ...by(identity),
    });
    cache.insertMessage({
      type: "amplify",
      href: "https://example.com/respelled-left-out",
      index: hex("a1"),
      title: "A story",
      timestamp: 1000,
      ...by(first),
    });

    // A comment that's shown isn't reported as left out.
    t.not(
      cache.insertMessage(comment("c1", "something I regret", 1010, second)),
      null,
    );
    cache.insertMessage({
      type: "delete",
      href: ref("c1"),
      index: hex("d1"),
      timestamp: 1020,
      ...by(second),
    });
    // Its copies, after the deletion.
    t.is(
      cache.insertMessage(comment("c2", "something I regret", 1010, second)),
      null,
    );
    // Other comments aren't.
    t.not(
      cache.insertMessage(comment("c3", "something else", 1010, second)),
      null,
    );
    t.not(
      cache.insertMessage(comment("c4", "something I regret", 1010, first)),
      null,
    );

    // The deletion first (synced), then the comment and a copy.
    cache.insertMessage({
      type: "delete",
      href: ref("c5"),
      index: hex("d2"),
      timestamp: 1040,
      ...by(second),
    });
    t.is(cache.insertMessage(comment("c5", "too late", 1030, second)), null);
    t.is(cache.insertMessage(comment("c6", "too late", 1030, second)), null);

    // A comment the cache can't insert (no such story).
    t.is(
      cache.insertMessage({
        ...comment("c7", "nowhere", 1050, second),
        href: ref("ff"),
      }),
      null,
    );
  },
);
