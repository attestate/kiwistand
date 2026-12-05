import test from "ava";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

process.env.CACHE_DIR = mkdtempSync(join(tmpdir(), "kiwi-miniapp-heir-"));
const cache = await import("../src/cache.mjs");

const author = "0x2222222222222222222222222222222222222222";
const farcasterUser = "0x5555555555555555555555555555555555555555";
const hex = (seed) => seed.padEnd(72, "0");
const id = (seed) => `kiwi:0x${hex(seed)}`;
const link = "https://example.com/a-story";

const voter = "0x3333333333333333333333333333333333333333";
const story = (seed, timestamp, identity) => ({
  type: "amplify",
  href: link,
  index: hex(seed),
  title: "The story",
  timestamp,
  signer: identity,
  identity,
});
const deletion = (seed, target, timestamp) => ({
  type: cache.DELETE,
  href: id(target),
  index: hex(seed),
  timestamp,
  signer: author,
  identity: author,
});
// POST /api/v1/miniapp-upvote passes title and timestamp from the request
// body straight to storeMiniAppUpvote (src/http.mjs).
const miniAppUpvote = async (timestamp) =>
  await cache.storeMiniAppUpvote({
    fid: 12345,
    href: link,
    title: "ANY TEXT THE CALLER WANTS",
    timestamp,
    walletAddress: farcasterUser,
  });

test.serial(
  "a mini app upvote doesn't take over a deleted story",
  async (t) => {
    cache.initializeReactions();
    cache.initialize([story("a1", 1700000000, author)]);
    await miniAppUpvote(4102444800); // year 2100

    cache.insertMessage(deletion("d1", "a1", 1700000100));

    // The link has no message left in the trie, so the story is gone, and
    // the mini app upvote with it.
    t.falsy(cache.findMessage(id("a1")));
    t.is(cache.listNewest(25).filter(({ href }) => href === link).length, 0);
  },
);

test.serial(
  "an upvote of the trie takes over a deleted story, also when a mini app upvote is dated before it",
  async (t) => {
    cache.insertMessage(story("b1", 1700001000, author));
    const { id: miniappId } = await miniAppUpvote(1);
    cache.insertMessage(story("b2", 1700001010, voter));

    cache.insertMessage(deletion("d2", "b1", 1700001100));

    const heir = cache.findMessage(id("b2"));
    t.is(heir.kind, "story");
    t.is(cache.findMessage(miniappId).kind, "upvote");
    const row = cache.getSubmission(null, link);
    t.is(`kiwi:0x${row.index}`, id("b2"));
    t.is(row.title, "The story");
    t.is(row.timestamp, 1700001010);
  },
);
