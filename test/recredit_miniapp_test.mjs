import test from "ava";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import Database from "better-sqlite3";

// NOTE: A cache directory of its own, so that cache.initialize creates the
// production tables.
process.env.CACHE_DIR = mkdtempSync(join(tmpdir(), "kiwi-recredit-"));
const cache = await import("../src/cache.mjs");
const { build, resolve } = await import("../src/delegations.mjs");

const identity = "0x1111111111111111111111111111111111111111";
const signer = "0x2222222222222222222222222222222222222222";
const wallet = "0x3333333333333333333333333333333333333333";
const T = 1_700_000_000;
const at = (timestamp, byte) => `${timestamp.toString(16)}${byte.repeat(32)}`;
const link = "https://example.com/recredit-miniapp";

// A mini app upvote's signer is "miniapp:<fid>", not an address. Resolving it
// threw and ended the pass, so the messages after it kept counting for the
// identity a commit had just decided they don't count for.
test.serial(
  "a mini app upvote in the window doesn't keep late messages credited to the identity",
  async (t) => {
    cache.initializeReactions();
    cache.initialize([]);

    const story = {
      type: "amplify",
      href: link,
      title: "A story",
      timestamp: T + 20,
      index: at(T + 20, "aa"),
      signer: wallet,
      identity: wallet,
    };
    // Signed with the delegated key and not witnessed in time.
    const stolen = {
      type: "amplify",
      href: link,
      title: "A story",
      timestamp: T + 40,
      index: at(T + 40, "cd"),
      signer,
      identity,
    };
    cache.insertMessage(story);
    await cache.storeMiniAppUpvote({
      fid: 5,
      href: link,
      title: "A story",
      timestamp: T + 30,
      walletAddress: identity,
    });
    cache.insertMessage(stolen);

    const rows = [{ index: at(T + 10, "ab"), signer, identity, authorize: 1 }];
    const late = (index) => index === stolen.index;
    const delegations = build({}, rows, late);
    t.notThrows(() =>
      cache.recredit(T, T + 100, (signer, index) =>
        resolve(delegations, signer, index),
      ),
    );

    // The late upvote counts for the key that signed it, the mini app
    // upvote still for the wallet.
    const db = new Database(join(process.env.CACHE_DIR, "database.db"), {
      readonly: true,
    });
    const credited = db
      .prepare(`SELECT signer, identity FROM upvotes WHERE href = ? ORDER BY timestamp`)
      .all(link);
    db.close();
    t.deepEqual(credited, [
      { signer: "miniapp:5", identity },
      { signer, identity: signer },
    ]);
  },
);
