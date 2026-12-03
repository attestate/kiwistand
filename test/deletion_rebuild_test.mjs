import test from "ava";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

// NOTE: This file gets a cache directory of its own, so that
// cache.initialize creates the production tables, with their foreign keys.
// The shared test cache has tables without them (see deletion_test.mjs).
process.env.CACHE_DIR = mkdtempSync(join(tmpdir(), "kiwi-rebuild-"));
const cache = await import("../src/cache.mjs");

const first = "0x1111111111111111111111111111111111111111";
const second = "0x2222222222222222222222222222222222222222";
const third = "0x3333333333333333333333333333333333333333";
const hex = (seed) => seed.padEnd(72, "0");
const id = (seed) => `kiwi:0x${hex(seed)}`;
const link = "https://example.com/submitted-again";
const by = (identity) => ({ signer: identity, identity });

// The messages come in the trie's order (by timestamp) per type, like
// store.posts returns them at startup.
test.serial(
  "a rebuilt cache keeps the comments of a link submitted again after its story's deletion",
  (t) => {
    const upvotes = [
      {
        type: "amplify",
        href: link,
        index: hex("a1"),
        title: "Old",
        timestamp: 1000,
        ...by(first),
      },
      {
        type: "amplify",
        href: link,
        index: hex("a2"),
        title: "New",
        timestamp: 1020,
        ...by(second),
      },
    ];
    const comments = [
      // On the first story, deleted with it.
      {
        type: "comment",
        href: id("a1"),
        index: hex("c1"),
        title: "on the old story",
        timestamp: 1005,
        ...by(third),
      },
      // On the second story, with a reaction.
      {
        type: "comment",
        href: id("a2"),
        index: hex("c2"),
        title: "on the new story",
        timestamp: 1030,
        ...by(third),
      },
      {
        type: "comment",
        href: id("c2"),
        index: hex("e2"),
        title: "🥝",
        timestamp: 1040,
        ...by(first),
      },
      // Deleted by its author, with someone's reaction on it.
      {
        type: "comment",
        href: id("a2"),
        index: hex("c3"),
        title: "deleted later",
        timestamp: 1050,
        ...by(third),
      },
      {
        type: "comment",
        href: id("c3"),
        index: hex("e3"),
        title: "🥝",
        timestamp: 1055,
        ...by(first),
      },
      // A reaction its author deleted.
      {
        type: "comment",
        href: id("c2"),
        index: hex("e4"),
        title: "👍",
        timestamp: 1056,
        ...by(second),
      },
    ];
    const deletions = [
      {
        type: cache.DELETE,
        href: id("a1"),
        index: hex("d1"),
        timestamp: 1010,
        ...by(first),
      },
      {
        type: cache.DELETE,
        href: id("c3"),
        index: hex("d3"),
        timestamp: 1060,
        ...by(third),
      },
      {
        type: cache.DELETE,
        href: id("e4"),
        index: hex("d4"),
        timestamp: 1061,
        ...by(second),
      },
      // Signed by someone else: removes nothing.
      {
        type: cache.DELETE,
        href: id("c2"),
        index: hex("d5"),
        timestamp: 1062,
        ...by(first),
      },
    ];

    cache.initializeReactions();
    cache.initialize(cache.rebuildOrder(upvotes, comments, deletions));

    const kind = (seed) => cache.findMessage(id(seed))?.kind || null;
    t.is(kind("a1"), null);
    t.is(kind("a2"), "story");
    t.is(kind("c1"), null);
    t.is(kind("c2"), "comment");
    t.is(cache.findMessage(id("c2")).storyId, id("a2"));
    t.is(kind("e2"), "reaction");
    t.is(kind("c3"), null);
    t.is(kind("e3"), null);
    t.is(kind("e4"), null);
  },
);
