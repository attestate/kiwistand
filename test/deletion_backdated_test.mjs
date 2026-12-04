import test from "ava";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

// NOTE: This file gets a cache directory of its own, so that
// cache.initialize creates the production tables, with their foreign keys
// (see deletion_rebuild_test.mjs).
process.env.CACHE_DIR = mkdtempSync(join(tmpdir(), "kiwi-backdated-"));
const cache = await import("../src/cache.mjs");

const attacker = "0x1111111111111111111111111111111111111111";
const author = "0x2222222222222222222222222222222222222222";
const voter = "0x3333333333333333333333333333333333333333";
const hex = (seed) => seed.padEnd(72, "0");
const id = (seed) => `kiwi:0x${hex(seed)}`;
const link = "https://example.com/someone-elses-story";
const by = (identity) => ({ signer: identity, identity });

// The attacker amplifies someone else's story with a timestamp before it and
// deletes that amplify. A live node got the story first: there the amplify is
// an upvote and only it goes. A cache rebuilt from the trie inserts by
// timestamp, so there the amplify is the link's story.
const story = {
  type: "amplify",
  href: link,
  index: hex("a1"),
  title: "The story",
  timestamp: 1000,
  ...by(author),
};
const upvote = {
  type: "amplify",
  href: link,
  index: hex("a2"),
  title: "The story",
  timestamp: 1010,
  ...by(voter),
};
const backdated = {
  type: "amplify",
  href: link,
  index: hex("a0"),
  title: "Not mine",
  timestamp: 900,
  ...by(attacker),
};
const comment = {
  type: "comment",
  href: id("a1"),
  index: hex("c1"),
  title: "a comment",
  timestamp: 1020,
  ...by(voter),
};
const deletion = {
  type: cache.DELETE,
  href: id("a0"),
  index: hex("d0"),
  timestamp: 2000,
  ...by(attacker),
};
// Dated before the deletion, synchronized only after it.
const straggler = {
  type: "amplify",
  href: link,
  index: hex("a3"),
  title: "The story",
  timestamp: 1500,
  ...by(attacker.replace(/1/g, "4")),
};

test.serial(
  "deleting a back-dated upvote of someone else's story doesn't remove the story on a rebuilt node",
  (t) => {
    cache.initializeReactions();
    cache.initialize(
      cache.rebuildOrder([backdated, story, upvote], [comment], [deletion]),
    );
    cache.insertMessage(straggler);

    const found = (seed) => cache.findMessage(id(seed));
    t.is(found("a0"), null);
    t.is(found("a1").kind, "story");
    t.is(found("a1").identity, author);
    t.is(found("a2").kind, "upvote");
    t.is(found("a2").storyId, id("a1"));
    t.is(found("c1").kind, "comment");
    t.is(found("c1").storyId, id("a1"));
    t.is(found("a3").kind, "upvote");
  },
);
