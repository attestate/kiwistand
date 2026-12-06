// @format
import test from "ava";
import { execFileSync } from "child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  symlinkSync,
  rmSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { fileURLToPath } from "url";

import { env } from "process";

import { Wallet } from "ethers";

const fixture = fileURLToPath(
  new URL("./fixtures/rebuild-node.mjs", import.meta.url),
);

// A node whose cache is built again from its trie (an empty CACHE_DIR, e.g.
// after deleting it or restoring DATA_DIR) must credit every message to the
// same identity as the node that took the messages one by one.
const names = [
  "author",
  "identityA",
  "keyA",
  "identityB",
  "keyB1",
  "keyB2",
  "identityC",
  "keyC",
];
const wallets = Object.fromEntries(
  names.map((name) => [name, Wallet.createRandom()]),
);
const address = (name) => wallets[name].address;

// The node's working directory, with the delegations snapshot: keyC signs
// for identityC since before the protocol's delegations.
const dir = mkdtempSync(join(env.TMPDIR || tmpdir(), "kiwi-rebuild-"));
mkdirSync(join(dir, "src/chainstate"), { recursive: true });
// NOTE: src/store.mjs starts its piscina worker by a path relative to the
// working directory.
symlinkSync(
  fileURLToPath(new URL("../src/workers", import.meta.url)),
  join(dir, "src/workers"),
);
writeFileSync(
  join(dir, "src/chainstate/delegations.json"),
  JSON.stringify({ [address("keyC")]: address("identityC") }),
);
const keys = join(dir, "keys.json");
writeFileSync(
  keys,
  JSON.stringify(
    Object.fromEntries(names.map((name) => [name, wallets[name].privateKey])),
  ),
);
for (const name of [
  "data",
  "cache-live",
  "cache-rebuilt",
  "data-frame",
  "cache-frame",
])
  mkdirSync(join(dir, name));

const run = (PHASE, cache, data = "data", more = {}) => {
  const out = execFileSync(process.execPath, [fixture], {
    cwd: dir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    env: {
      ...process.env,
      PHASE,
      KEYS: keys,
      T: String(Math.floor(Date.now() / 1000) - 1000),
      DATA_DIR: join(dir, data),
      CACHE_DIR: join(dir, cache),
      ETHEREUM_RPC_URL: "",
      INBOX_ADDRESS: "",
      ...more,
    },
  });
  return JSON.parse(out.split("RESULT ")[1]);
};

const live = run("live", "cache-live");
const rebuilt = run("rebuild", "cache-rebuilt");
// A node that takes the same messages as one frame of synced leaves: with
// the delegations as they were before the first message (src/sync.mjs).
const frame = run("live", "cache-frame", "data-frame", { FRAME: "1" });
const sorted = (rows) =>
  [...rows].sort((a, b) => (a.signer < b.signer ? -1 : 1));

test("the live node credits by the delegations", (t) => {
  // keyA's upvote counts for identityA, identityB's two upvotes count once,
  // and the revoked keyC's comment counts for keyC.
  t.deepEqual(
    sorted(live.upvotes),
    sorted([
      { signer: address("keyA"), identity: address("identityA") },
      { signer: address("keyB1"), identity: address("identityB") },
      { signer: address("keyB2"), identity: address("identityB") },
    ]),
  );
  t.is(live.counted, 2);
  t.deepEqual(live.comments, [
    { signer: address("keyC"), identity: address("keyC") },
  ]);
});

test("a cache built again from the trie credits messages like the live node", (t) => {
  t.is(rebuilt.delegations, live.delegations);
  t.deepEqual(rebuilt, live);
});

test("messages synced in one frame with their delegations are credited like the live node", (t) => {
  t.deepEqual(frame, live);
});

test.after.always(() => {
  rmSync(dir, { recursive: true, force: true });
});
