// @format
// Phase "live": a node takes the messages one by one (store.add), as over
// the API or sync. Phase "rebuild": a node starts on the same trie with an
// empty cache directory and fills the cache the way src/launch.mjs does, in
// the same order. Both print the rows of the cache as JSON.
import { join } from "path";
import { readFileSync } from "fs";
import { env } from "process";

import Database from "better-sqlite3";
import { Wallet } from "ethers";

const root = new URL("../../src/", import.meta.url);
const cache = await import(new URL("cache.mjs", root));
const store = await import(new URL("store.mjs", root));
const registry = await import(new URL("chainstate/registry.mjs", root));
const id = await import(new URL("id.mjs", root));
const delegations = await import(new URL("delegations.mjs", root));
const { EIP712_MESSAGE, EIP712_DELEGATION } = await import(
  new URL("constants.mjs", root)
);

const keys = JSON.parse(readFileSync(env.KEYS, "utf8"));
const wallet = (name) => new Wallet(keys[name]);
const T = parseInt(env.T, 10);
const href = "https://example.com/rebuild";

// As in src/launch.mjs, before the node takes messages.
cache.initializeLtCache();
cache.initializeCommunities();
cache.initializeMemberships();
cache.initializeDelegations();
cache.initializeCommits();
await registry.initialize();
const trie = await store.create();

if (env.PHASE === "live") {
  cache.initialize([]);
  cache.initializeReactions();
  // NOTE: With FRAME, every message is added with the delegations as they
  // were before the first one, as src/sync.mjs does for a frame of leaves.
  const before = await registry.delegations();
  const add = async (message) =>
    await store.add(
      trie,
      message,
      undefined,
      env.FRAME ? before : await registry.delegations(),
      true,
    );
  const message = async (by, type, title, link, timestamp) =>
    await id.sign(by, id.create(title, link, type, timestamp), EIP712_MESSAGE);
  const delegation = async (identity, signer, authorize, timestamp) =>
    await id.sign(
      identity,
      delegations.create({
        identity: identity.address,
        signer: signer.address,
        authorization: authorize
          ? await delegations.authorization(signer, identity.address, timestamp)
          : "",
        authorize,
        timestamp,
      }),
      EIP712_DELEGATION,
    );

  const story = await add(await message(wallet("author"), "amplify", "A story", href, T));
  // A: an identity delegates a key with a delegation message, the key upvotes.
  await add(await delegation(wallet("identityA"), wallet("keyA"), true, T + 10));
  await add(await message(wallet("keyA"), "amplify", "A story", href, T + 20));
  // B: an identity delegates two keys, both upvote the story.
  await add(await delegation(wallet("identityB"), wallet("keyB1"), true, T + 10));
  await add(await delegation(wallet("identityB"), wallet("keyB2"), true, T + 11));
  await add(await message(wallet("keyB1"), "amplify", "A story", href, T + 20));
  await add(await message(wallet("keyB2"), "amplify", "A story", href, T + 21));
  // C: a key of the snapshot, revoked with a delegation message, comments
  // after its revocation.
  await add(await delegation(wallet("identityC"), wallet("keyC"), false, T + 30));
  await add(
    await message(wallet("keyC"), "comment", "From a revoked key", `kiwi:0x${story}`, T + 40),
  );
} else {
  // src/launch.mjs from "const delegations = await registry.delegations()".
  const all = await registry.delegations();
  const upvotes = await store.posts(trie, null, null, JSON.parse, null, all, null, "amplify");
  const comments = await store.posts(trie, null, null, JSON.parse, null, all, null, "comment");
  cache.initializeCommunities();
  cache.initializeMemberships();
  cache.initialize([...upvotes, ...comments]);
  cache.initializeReactions();
  const rest = await store.posts(trie, null, null, JSON.parse, null, all, null, [
    "community",
    "join",
    "leave",
    "delegation",
  ]);
  await registry.loadDelegations(
    rest.filter(({ type }) => type === "delegation"),
  );
}

const db = new Database(join(env.CACHE_DIR, "database.db"), { readonly: true });
const rows = (table) =>
  db.prepare(`SELECT signer, identity FROM ${table} ORDER BY timestamp, signer`).all();
const counted = db
  .prepare(`SELECT COUNT(*) AS n FROM ${cache.COUNTED_UPVOTES} WHERE href = ?`)
  .get(href).n;
console.log(
  `RESULT ${JSON.stringify({
    upvotes: rows("upvotes"),
    comments: rows("comments"),
    delegations: db.prepare(`SELECT COUNT(*) AS n FROM delegations`).get().n,
    counted,
  })}`,
);
// NOTE: LMDB commits its writes in the background.
await new Promise((resolve) => setTimeout(resolve, 2000));
process.exit(0);
