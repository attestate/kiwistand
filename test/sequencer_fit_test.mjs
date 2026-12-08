import { randomBytes } from "crypto";

import test from "ava";
import { Wallet } from "ethers";
import { toBlobs, bytesToHex } from "viem";

import { sign, toDigest, verify } from "../src/id.mjs";
import * as commits from "../src/commits.mjs";
import * as sequencer from "../src/sequencer.mjs";
import { EIP712_MESSAGE } from "../src/constants.mjs";

const T = 1800000000;

// About 110 comments of the longest title the schema takes, with text that
// doesn't compress, are more than the six blobs of one transaction hold.
// Anyone can sign and send them.
test("a backlog bigger than one transaction's blobs goes out over several commits", async (t) => {
  const key = Wallet.createRandom();
  const story = await sign(
    key,
    { title: "s", href: "https://a.example", type: "amplify", timestamp: T },
    EIP712_MESSAGE,
  );
  const parent = `kiwi:0x${toDigest(story).index}`;
  const messages = [story];
  for (let i = 0; i < 110; i++) {
    const title = randomBytes(7500).toString("base64").slice(0, 10000);
    const comment = await sign(
      key,
      { title, href: parent, type: "comment", timestamp: T + 1 + i },
      EIP712_MESSAGE,
    );
    t.is(verify(comment), key.address);
    messages.push(comment);
  }
  const entries = messages.map((m) => commits.entry(toDigest(m).canonical));
  const held = new Map(entries.map((e) => [e.id, e]));
  const all = commits.pack(entries.map(({ canonical }) => canonical));
  t.true(all.length > sequencer.MAX_BLOB_BYTES);
  t.throws(() => toBlobs({ data: bytesToHex(all) }));

  const chain = [
    { k: 0, sequencer: true, time: T - 10, ids: [`0x${"11".repeat(32)}`] },
  ];
  const listed = [];
  for (;;) {
    const commit = await sequencer.next(held, chain);
    if (!commit) break;
    t.true(commit.ids.length > 0);
    t.true(commit.blob.length <= sequencer.MAX_BLOB_BYTES);
    t.true(toBlobs({ data: bytesToHex(commit.blob) }).length <= 6);
    t.is(commits.unpack(commit.blob).length, commit.ids.length);
    listed.push(...commit.ids);
    t.is(commit.more, entries.length - listed.length);
    chain.push({
      k: chain.length,
      sequencer: true,
      time: T + 3600 * chain.length,
      ids: commit.ids,
      root: commit.root,
    });
    t.true(chain.length < 10);
  }
  t.true(chain.length > 2);
  // Every message once, in the order of their timestamps.
  t.deepEqual(
    listed,
    [...entries]
      .sort((a, b) => a.timestamp - b.timestamp)
      .map(({ id }) => id),
  );
});

test("a commit lists a limited number of IDs", (t) => {
  const batch = Array.from({ length: 25 }, (_, i) => ({
    id: `0x${i.toString(16).padStart(64, "0")}`,
    canonical: Buffer.from(`message ${i}`),
  }));
  const { fitting, blob } = sequencer.fit(batch, 1000, 10);
  t.deepEqual(fitting, batch.slice(0, 10));
  t.is(commits.unpack(blob).length, 10);
  // One message always fits.
  t.is(sequencer.fit(batch, 1, 10).fitting.length, 1);
  t.true(sequencer.MAX_IDS * 1300 < 16_000_000);
});
