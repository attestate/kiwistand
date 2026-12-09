import { join } from "path";
// NOTE: cache-sqlite-lru-ttl is CommonJS and require()s debounce. debounce
// 2+ is ESM-only, and Node 22's require(esm) intermittently aborted the
// process in CI ("FATAL ERROR: v8::Module::IsGraphAsync must be used on an
// instantiated module"), so package.json overrides its debounce with the
// CommonJS 1.2.1 (same behavior for its debounce(fn, 100, {immediate})).
import { SqliteCache } from "cache-sqlite-lru-ttl";
// SQLite-backed LRU cache shared across all cluster workers and persisted to
// disk. Replaces the previous in-memory LRU which caused each cluster worker
// to maintain its own isolated cache, leading to inconsistent metadata display.
const cache = new SqliteCache({
  database: join(process.env.CACHE_DIR, "metadata-cache.db"),
  defaultTtlMs: 1000 * 60 * 60 * 6, // 6 hours
  maxItems: 10000,
  compress: true,
});
export default cache;


import { subYears, formatISO } from "date-fns";
import Database from "better-sqlite3";
import { add } from "date-fns";
import normalizeUrl from "normalize-url";
import { ethers } from "ethers";

import log from "./logger.mjs";
import { toDigest } from "./id.mjs";

const dbPath = join(process.env.CACHE_DIR, "database.db");
const db = new Database(dbPath);
db.pragma("journal_mode = WAL");

export const lifetimeCache = {
  set: (key, value) => {
    const insert = db.prepare(
      `INSERT OR REPLACE INTO ltCache (key, value) VALUES (?, ?)`,
    );
    insert.run(key, JSON.stringify(value));
  },
  get: (key) => {
    const query = db.prepare(`SELECT value FROM ltCache WHERE key = ?`);
    const row = query.get(key);
    return row && row.value ? JSON.parse(row.value) : null;
  },
  del: (key) => {
    const del = db.prepare(`DELETE FROM ltCache WHERE key = ?`);
    del.run(key);
  },
  has: (key) => {
    const query = db.prepare(`SELECT 1 FROM ltCache WHERE key = ?`);
    const row = query.get(key);
    return !!row;
  },
  keys: (prefix) => {
    const query = db.prepare(`SELECT key FROM ltCache WHERE key LIKE ?`);
    return query.all(prefix + "%").map((row) => row.key);
  },
};

export function initializeLtCache() {
  const exists = db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='ltCache'`,
    )
    .get();
  if (exists) {
    log("Aborting cache.initializeLtCache early because table already exists");
    return true;
  }

  log("Creating ltCache table");
  db.exec(`CREATE TABLE IF NOT EXISTS ltCache (
     key TEXT PRIMARY KEY,
     value TEXT)`);
  return false;
}

export function initializeImpressions() {
  const exists = db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='impressions'`,
    )
    .get();
  if (exists) {
    log(
      "Aborting cache.initializeImpressions early because table already exists",
    );
    return true;
  }

  log("Creating impressions table");
  db.exec(`CREATE TABLE IF NOT EXISTS impressions (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     url TEXT NOT NULL,
     hash TEXT NOT NULL,
     timestamp INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_impressions_url ON impressions(url);
  CREATE INDEX IF NOT EXISTS idx_impressions_hash ON impressions(hash);
  CREATE INDEX IF NOT EXISTS idx_impressions_timestamp ON impressions(timestamp);`);
  return false;
}

export function initializeShares() {
  const exists = db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='shares'`,
    )
    .get();
  if (exists) {
    log(
      "Aborting cache.initializeShares early because table already exists",
    );
    return true;
  }

  log("Creating shares table");
  db.exec(`CREATE TABLE IF NOT EXISTS shares (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     url TEXT NOT NULL,
     hash TEXT NOT NULL,
     share_type TEXT NOT NULL,
     timestamp INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_shares_url ON shares(url);
  CREATE INDEX IF NOT EXISTS idx_shares_hash ON shares(hash);
  CREATE INDEX IF NOT EXISTS idx_shares_share_type ON shares(share_type);
  CREATE INDEX IF NOT EXISTS idx_shares_timestamp ON shares(timestamp);`);
  return false;
}

// The order in which a cache is rebuilt from the trie's messages.
// NOTE: Deletions go after the stories and upvotes, so that they find the
// story or upvote they remove, and before the comments. A link that is
// submitted again after its story's deletion is at first inserted as an upvote
// of the old story, and only the deletion makes it the link's story. Comments
// reference their story's row (FOREIGN KEY(submission_id)): inserted before
// the deletions, every comment on the new story was refused and stayed
// missing on the rebuilt node, so anyone could keep a link's later threads off
// such nodes by posting the link first and deleting it.
// A comment or reaction whose deletion is applied before it is skipped on
// insertion (isDeleted), as when the deletion synchronizes in first.
export function rebuildOrder(upvotes, comments, deletions) {
  return [...upvotes, ...deletions, ...comments];
}

export function initialize(messages) {
  let isSetup = true;
  const tables = ["fingerprints", "submissions", "upvotes", "comments"];
  tables.forEach((table) => {
    const exists = db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type='table' AND
 name=?`,
      )
      .get(table);
    if (!exists) {
      isSetup = false;
    }
  });

  if (isSetup) {
    log("Aborting cache.initialize early because all tables already exist");
    return isSetup;
  }

  db.exec(`
     CREATE TABLE submissions (
         id TEXT PRIMARY KEY NOT NULL,
         href TEXT NOT NULL UNIQUE,
         title TEXT NOT NULL,
         timestamp INTEGER NOT NULL,
         signer TEXT NOT NULL,
         identity TEXT NOT NULL
     );
     CREATE INDEX IF NOT EXISTS idx_submission_href ON submissions(href);
     CREATE INDEX IF NOT EXISTS idx_submissions_timestamp ON submissions(timestamp);
     CREATE INDEX IF NOT EXISTS idx_submissions_identity ON submissions(identity);
   `);

  db.exec(`
     CREATE TABLE upvotes (
         id TEXT PRIMARY KEY NOT NULL,
         href TEXT NOT NULL,
         timestamp INTEGER NOT NULL,
         title TEXT NOT NULL,
         signer TEXT NOT NULL,
         identity TEXT NOT NULL,
         FOREIGN KEY(href) REFERENCES submissions(href)
     );
     CREATE INDEX IF NOT EXISTS idx_upvotes_submission_href ON upvotes(href);
     CREATE INDEX IF NOT EXISTS idx_upvotes_timestamp ON upvotes(timestamp);
     CREATE INDEX IF NOT EXISTS idx_upvotes_identity ON upvotes(identity);
   `);

  db.exec(`
     CREATE TABLE comments (
         id TEXT PRIMARY KEY NOT NULL,
         submission_id TEXT NOT NULL,
         timestamp INTEGER NOT NULL,
         title TEXT NOT NULL,
         signer TEXT NOT NULL,
         identity TEXT NOT NULL,
         FOREIGN KEY(submission_id) REFERENCES submissions(id)
     );
     CREATE INDEX IF NOT EXISTS idx_comments_submission_id ON comments(submission_id);
     CREATE INDEX IF NOT EXISTS idx_comments_timestamp ON comments(timestamp);
     CREATE INDEX IF NOT EXISTS idx_comments_identity ON comments(identity);
   `);

  db.exec(`
      CREATE TABLE fingerprints (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        url TEXT NOT NULL,
        hash TEXT NOT NULL,
        timestamp INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_fingerprints_url ON fingerprints(url);
      CREATE INDEX IF NOT EXISTS idx_fingerprints_hash ON fingerprints(hash);
      CREATE INDEX IF NOT EXISTS idx_url_fingerprints_timestamp ON fingerprints(timestamp);
    `);
  messages.forEach(insertMessage);
  log("initialize: Done re-inserting all messages");
}

export function initializeNotifications() {
  const tableExists = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='notifications'",
    )
    .get();

  if (tableExists) return;

  db.exec(`
     CREATE TABLE notifications (
       identity TEXT NOT NULL PRIMARY KEY,
       timestamp INTEGER NOT NULL
     );
   `);
}

export function initializeReactions() {
  const tableExists = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='reactions'",
    )
    .get();

  if (tableExists) {
    log(
      "Aborting cache.initializeReactions early because table already exists",
    );
    return;
  }

  log("Creating reactions table");
  db.exec(`
    CREATE TABLE reactions (
      id TEXT PRIMARY KEY NOT NULL,
      comment_id TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      title TEXT NOT NULL,
      signer TEXT NOT NULL,
      identity TEXT NOT NULL,
      FOREIGN KEY(comment_id) REFERENCES comments(id)
    );
    CREATE INDEX IF NOT EXISTS idx_reactions_comment_id ON reactions(comment_id);
    CREATE INDEX IF NOT EXISTS idx_reactions_timestamp ON reactions(timestamp);
    CREATE INDEX IF NOT EXISTS idx_reactions_identity ON reactions(identity);
  `);
}

export function isReactionComment(title) {
  const trimmedTitle = title.trim();
  return /^\p{Emoji}+$/u.test(trimmedTitle);
}

// NOTE: A message of type "delete" removes the message at its href (a story,
// an upvote, a comment or an emoji reaction) when it's signed by that
// message's author (or their delegate key, which resolves to the same
// identity). Signed by anyone else, it removes nothing. The deleted message
// stays in the trie; nodes stop showing it.
export const DELETE = "delete";

export function isDeletion(message) {
  return message?.type === DELETE;
}

let deletionsReady = false;
let deletedStmt;
let deletedCommentStmt;
function ensureDeletions() {
  if (deletionsReady) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS deletions (
      target_id TEXT NOT NULL,
      identity TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      PRIMARY KEY (target_id, identity)
    );
  `);
  // NOTE: A message's id contains its signature, and one signature can be
  // written in many ways that all recover the same signer (upper case hex, a
  // last byte of 0/1 for 27/28, the short form, the other s). Each spelling
  // is another message with another id. A deletion names one id, so anyone
  // could take a deleted comment from the trie, respell its signature and
  // send it again: it came back under its author's name on every node, with
  // no key needed. Upvotes, stories and reactions can't be sent twice (their
  // markers in src/store.mjs); comments can. So a deleted comment is also
  // remembered by what its author signed, and no spelling of it is shown.
  db.exec(`
    CREATE TABLE IF NOT EXISTS deleted_comments (
      identity TEXT NOT NULL,
      submission_id TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      title TEXT NOT NULL,
      PRIMARY KEY (identity, submission_id, timestamp, title)
    );
  `);
  deletedStmt = db.prepare(
    `SELECT 1 FROM deletions WHERE target_id = ? AND lower(identity) = lower(?)`,
  );
  deletedCommentStmt = db.prepare(
    `SELECT 1 FROM deleted_comments
     WHERE identity = lower(?) AND submission_id = ? AND timestamp = ? AND title = ?`,
  );
  deletionsReady = true;
}

// Whether the author deleted a comment with this signed content, under
// whichever id.
export function isDeletedComment({ identity, href, timestamp, title }) {
  ensureDeletions();
  return !!deletedCommentStmt.get(identity, href, timestamp, title);
}

// Remembers a deleted comment by its signed content and removes the copies
// of it that are already here (with the reactions on them). Returns the ids
// of the removed copies.
function deleteCommentCopies({ identity, href, timestamp, title }) {
  ensureDeletions();
  db.prepare(
    `INSERT OR IGNORE INTO deleted_comments (identity, submission_id, timestamp, title)
     VALUES (lower(?), ?, ?, ?)`,
  ).run(identity, href, timestamp, title);
  const copies = db
    .prepare(
      `SELECT id FROM comments
       WHERE submission_id = ? AND timestamp = ? AND title = ?
         AND lower(identity) = lower(?)`,
    )
    .all(href, timestamp, title, identity)
    .map(({ id }) => id);
  for (const id of copies) {
    db.prepare(`DELETE FROM reactions WHERE comment_id = ?`).run(id);
    db.prepare(`DELETE FROM comments WHERE id = ?`).run(id);
  }
  return copies;
}

// Whether the message's author deleted it. Kept separately so a message that
// syncs in after its deletion doesn't come back.
export function isDeleted(targetId, identity) {
  ensureDeletions();
  return !!deletedStmt.get(targetId, identity);
}

// What a message id is in the cache and which story it belongs to, e.g. to
// refresh the story's page after a deletion. null if it isn't there.
export function findMessage(id) {
  try {
    const submission = db
      .prepare(`SELECT id, href, identity FROM submissions WHERE id = ?`)
      .get(id);
    if (submission) return { kind: "story", storyId: id, ...submission };
    const upvote = db
      .prepare(
        `SELECT u.id, u.href, u.identity, s.id AS storyId
         FROM upvotes u LEFT JOIN submissions s ON s.href = u.href
         WHERE u.id = ?`,
      )
      .get(id);
    if (upvote) return { kind: "upvote", ...upvote };
    const comment = db
      .prepare(
        `SELECT id, submission_id AS storyId, identity FROM comments WHERE id = ?`,
      )
      .get(id);
    if (comment) return { kind: "comment", ...comment };
    const reaction = db
      .prepare(
        `SELECT r.id, r.comment_id, r.identity, c.submission_id AS storyId
         FROM reactions r LEFT JOIN comments c ON c.id = r.comment_id
         WHERE r.id = ?`,
      )
      .get(id);
    if (reaction) return { kind: "reaction", ...reaction };
  } catch (err) {
    log(`findMessage failed for "${id}": ${err}`);
  }
  return null;
}

// Applies a deletion signed by `identity` to the message `targetId`. Returns
// what was removed (see findMessage, plus the upvoters of a removed story) or
// null when nothing was, e.g. because someone else signed it.
function applyDeletion(targetId, identity, timestamp) {
  ensureDeletions();
  db.prepare(
    `INSERT OR IGNORE INTO deletions (target_id, identity, timestamp) VALUES (?, ?, ?)`,
  ).run(targetId, identity, timestamp);

  const target = findMessage(targetId);
  if (!target || target.identity.toLowerCase() !== identity.toLowerCase()) {
    return null;
  }

  // NOTE: Rows go children first: reactions reference comments, comments and
  // upvotes reference the story.
  db.transaction(() => {
    if (target.kind === "reaction") {
      db.prepare(`DELETE FROM reactions WHERE id = ?`).run(targetId);
    } else if (target.kind === "comment") {
      const comment = db
        .prepare(
          `SELECT submission_id AS href, timestamp, title, identity
           FROM comments WHERE id = ?`,
        )
        .get(targetId);
      db.prepare(`DELETE FROM reactions WHERE comment_id = ?`).run(targetId);
      db.prepare(`DELETE FROM comments WHERE id = ?`).run(targetId);
      // The same comment under other ids, see ensureDeletions.
      deleteCommentCopies(comment);
    } else if (target.kind === "upvote") {
      db.prepare(`DELETE FROM upvotes WHERE id = ?`).run(targetId);
    } else if (target.kind === "story") {
      // A deleted story takes its whole thread with it.
      db.prepare(
        `DELETE FROM reactions WHERE comment_id IN
           (SELECT id FROM comments WHERE submission_id = ?)`,
      ).run(targetId);
      db.prepare(`DELETE FROM comments WHERE submission_id = ?`).run(targetId);
      // NOTE: The upvotes of the link stay, and the earliest one is the
      // link's submission from here on: a deletion only ever removes what its
      // signer posted (and, for a story, the thread under it). Which amplify
      // of a link is its story depends on the order a node got them in, not
      // on anything signed: a live node keeps the one that arrived first, a
      // cache rebuilt from the trie the one with the earliest timestamp, and
      // a signer picks the timestamp. When a story's deletion also took the
      // link's other upvotes, anyone could amplify someone else's story with
      // a timestamp before it and delete that upvote: on every node that
      // built its cache afterwards the upvote was the story, and its deletion
      // erased the real submission, all its votes and its thread, and kept
      // older votes from ever coming back.
      // NOTE: Upvotes reference the story's row (FOREIGN KEY(href)), so the
      // row is handed to the heir and not deleted from under it.
      // NOTE: Only a message of the trie can take the story over. A mini app
      // upvote (storeMiniAppUpvote) is a row of this node's cache alone, and
      // its title and timestamp come from the request: as the story it would
      // carry a text and a date its sender chose, on this node only, and no
      // comment or deletion could name it.
      const heir = db
        .prepare(
          `SELECT id, title, timestamp, signer, identity FROM upvotes
           WHERE href = ? AND signer NOT LIKE 'miniapp:%'
           ORDER BY timestamp ASC, id ASC LIMIT 1`,
        )
        .get(target.href);
      if (heir) {
        db.prepare(`DELETE FROM upvotes WHERE id = ?`).run(heir.id);
        db.prepare(
          `UPDATE submissions
           SET id = ?, title = ?, timestamp = ?, signer = ?, identity = ?
           WHERE id = ?`,
        ).run(
          heir.id,
          heir.title,
          heir.timestamp,
          heir.signer,
          heir.identity,
          targetId,
        );
        target.heir = heir.id;
      } else {
        // The link has no other message in the trie: its mini app upvotes
        // go with the story's row, which they reference.
        db.prepare(
          `DELETE FROM upvotes WHERE href = ? AND signer LIKE 'miniapp:%'`,
        ).run(target.href);
        db.prepare(`DELETE FROM submissions WHERE id = ?`).run(targetId);
      }
    }
  })();
  return target;
}

export function getCommentAuthorById(commentId) {
  try {
    const [, commentHex] = commentId.split(":");

    const query = `
      SELECT identity 
      FROM comments 
      WHERE id = ?
    `;

    const row = db.prepare(query).get(`kiwi:${commentHex}`);
    return row ? row.identity : null;
  } catch (error) {
    log(`Error in getCommentAuthorById: ${error}`);
    return null;
  }
}

export async function getRecommendations(candidates, fingerprint, identity) {
  if (identity) {
    const commentedStories = db
      .prepare(
        `
      SELECT DISTINCT submission_id 
      FROM comments 
      WHERE identity = ?
    `,
      )
      .all(identity)
      .map((row) => row.submission_id);

    candidates = candidates.filter((story) => {
      return (
        story.identity !== identity &&
        !story.upvoters.includes(identity) &&
        !commentedStories.includes(`kiwi:0x${story.index}`)
      );
    });
  }

  const clickedUrls = db
    .prepare(
      `
    SELECT DISTINCT url 
    FROM fingerprints 
    WHERE hash = ?
  `,
    )
    .all(fingerprint)
    .map((row) => row.url);

  return candidates.filter(
    (story) =>
      !clickedUrls.includes(normalizeUrl(story.href, { stripWWW: false })),
  );
}

export function getTimestamp(identity) {
  const row = db
    .prepare(`SELECT timestamp FROM notifications WHERE identity = ?`)
    .get(identity);
  return row ? row.timestamp : null;
}

export function setTimestamp(identity, timestamp) {
  // NOTE: For a user without a 'lastValue' in their cookies and no server
  // value this function would throw and return the error to the user, so we
  // have to have a default value, which we set to the current time.
  if (!timestamp) {
    timestamp = Math.floor(new Date().getTime() / 1000);
  }

  db.prepare(
    `
     INSERT INTO notifications (identity, timestamp) VALUES (?, ?)
     ON CONFLICT(identity) DO UPDATE SET timestamp = excluded.timestamp;
   `,
  ).run(identity, timestamp);
}

export function getContributionsData(identity) {
  const endDate = new Date();
  const startDate = new Date(new Date().getFullYear(), 0, 1);
  const startTimestamp = Math.floor(startDate.getTime() / 1000);
  const endTimestamp = Math.floor(endDate.getTime() / 1000);

  const query = `
     SELECT date(timestamp, 'unixepoch') AS date, COUNT(*) AS count
     FROM (
       SELECT timestamp FROM submissions WHERE timestamp BETWEEN ? AND ? AND identity = ?
       UNION ALL
       SELECT timestamp FROM upvotes WHERE timestamp BETWEEN ? AND ? AND identity = ?
     )
     GROUP BY date
     ORDER BY date
   `;
  const params = [
    startTimestamp,
    endTimestamp,
    identity,
    startTimestamp,
    endTimestamp,
    identity,
  ];
  const rawData = db.prepare(query).all(params);

  const contributions = rawData.map(({ date, count }) => ({
    date,
    count,
    color: "#654515",
    intensity: count,
  }));

  let contributionsData = {
    years: [
      {
        year: startDate.getFullYear().toString(),
        total: contributions.reduce((acc, curr) => acc + curr.count, 0),
        range: {
          start: formatISO(startDate, { representation: "date" }),
          end: formatISO(endDate, { representation: "date" }),
        },
      },
    ],
    contributions,
  };

  return contributionsData;
}

export function getHashesPerDateRange(startDate, endDate) {
  const start = new Date(startDate);
  const end = new Date(endDate);
  const dates = [];
  const counts = [];

  for (let day = start; day <= end; day = add(day, { days: 1 })) {
    const dayStartTimestamp = Math.floor(day.getTime() / 1000);
    const nextDay = add(day, { days: 1 });
    const dayEndTimestamp = Math.floor(nextDay.getTime() / 1000) - 1;

    const query = `
        SELECT COUNT(DISTINCT hash) AS count
        FROM fingerprints
        WHERE timestamp >= ? AND timestamp <= ?
      `;
    const params = [dayStartTimestamp, dayEndTimestamp];
    const result = db.prepare(query).get(params);
    dates.push(day);
    counts.push(result.count);
  }

  return { dates, counts };
}

export function countOutbounds(url) {
  const normalizedUrl = normalizeUrl(url, {
    stripWWW: false,
  });

  const query = db.prepare(`
     SELECT COUNT(DISTINCT hash) AS uniqueHashCount
     FROM fingerprints 
     WHERE url = ?
   `);
  const result = query.get(normalizedUrl);
  return result.uniqueHashCount;
}

export function countImpressions(url) {
  const normalizedUrl = normalizeUrl(url, {
    stripWWW: false,
  });

  const query = db.prepare(`
     SELECT COUNT(DISTINCT hash) AS uniqueHashCount
     FROM impressions 
     WHERE url = ?
   `);
  const result = query.get(normalizedUrl);
  return result ? result.uniqueHashCount : 0;
}

export function getImpressionsWithTimestamps(startTimestamp, endTimestamp) {
  const query = db.prepare(`
    SELECT url, hash, timestamp
    FROM impressions
    WHERE timestamp >= ? AND timestamp <= ?
    ORDER BY timestamp
  `);

  return query.all(startTimestamp, endTimestamp);
}

export function getOutboundsWithTimestamps(startTimestamp, endTimestamp) {
  const query = db.prepare(`
    SELECT url, hash, timestamp
    FROM fingerprints
    WHERE timestamp >= ? AND timestamp <= ?
    ORDER BY timestamp
  `);

  return query.all(startTimestamp, endTimestamp);
}

export function trackOutbound(url, hash) {
  const normalizedUrl = normalizeUrl(url, {
    stripWWW: false,
  });
  const timestamp = Math.floor(Date.now() / 1000);
  const insert = db.prepare(
    `INSERT INTO fingerprints(url, hash, timestamp) VALUES (?,?,?)`,
  );
  insert.run(normalizedUrl, hash, timestamp);
}

export function trackImpression(url, hash) {
  const normalizedUrl = normalizeUrl(url, {
    stripWWW: false,
  });
  const timestamp = Math.floor(Date.now() / 1000);
  const insert = db.prepare(
    `INSERT INTO impressions(url, hash, timestamp) VALUES (?,?,?)`,
  );
  insert.run(normalizedUrl, hash, timestamp);
}

export function trackShare(url, hash, shareType) {
  const normalizedUrl = normalizeUrl(url, {
    stripWWW: false,
  });
  const timestamp = Math.floor(Date.now() / 1000);
  const insert = db.prepare(
    `INSERT INTO shares(url, hash, share_type, timestamp) VALUES (?,?,?,?)`,
  );
  insert.run(normalizedUrl, hash, shareType, timestamp);
}

export function countShares(url) {
  const normalizedUrl = normalizeUrl(url, {
    stripWWW: false,
  });

  const query = db.prepare(`
     SELECT COUNT(DISTINCT hash) AS uniqueHashCount
     FROM shares
     WHERE url = ?
   `);
  const result = query.get(normalizedUrl);
  return result ? result.uniqueHashCount : 0;
}

function countUniqueHashesByUrl(table, normalizedUrls) {
  const counts = new Map();
  if (normalizedUrls.length === 0) return counts;
  const rows = db
    .prepare(
      `SELECT url, COUNT(DISTINCT hash) AS uniqueHashCount
       FROM ${table}
       WHERE url IN (SELECT value FROM json_each(?))
       GROUP BY url`,
    )
    .all(JSON.stringify(normalizedUrls));
  for (const row of rows) {
    counts.set(row.url, row.uniqueHashCount);
  }
  return counts;
}

// Batched version of countOutbounds, countImpressions and countShares: runs
// one query per table for all hrefs instead of several queries per href.
// Returns a Map from the original href to { outbounds, impressions, shares },
// or to null when the href can't be normalized (the single-URL functions
// throw in that case).
export function countEngagements(hrefs) {
  const normalized = new Map();
  for (const href of new Set(hrefs)) {
    try {
      normalized.set(href, normalizeUrl(href, { stripWWW: false }));
    } catch (err) {
      normalized.set(href, null);
    }
  }

  const urls = [...new Set(normalized.values())].filter((url) => url !== null);
  const outbounds = countUniqueHashesByUrl("fingerprints", urls);
  const impressions = countUniqueHashesByUrl("impressions", urls);
  const shares = countUniqueHashesByUrl("shares", urls);

  const result = new Map();
  for (const [href, url] of normalized) {
    if (url === null) {
      result.set(href, null);
      continue;
    }
    result.set(href, {
      outbounds: outbounds.get(url) || 0,
      impressions: impressions.get(url) || 0,
      shares: shares.get(url) || 0,
    });
  }
  return result;
}

export function getNumberOfOnlineUsers() {
  const timestamp24HoursAgo = Math.floor(Date.now() / 1000 - 24 * 60 * 60);

  const uniqueIdentities = new Set();

  const tables = ["submissions", "upvotes", "comments"];
  tables.forEach((table) => {
    const stmt = db.prepare(`
       SELECT DISTINCT identity FROM ${table}
       WHERE timestamp > ?
     `);
    const identities = stmt.all(timestamp24HoursAgo);
    identities.forEach((identity) => uniqueIdentities.add(identity.identity));
  });

  return uniqueIdentities.size;
}

// Calculate karma directly from SQLite database
export function calculateKarmaFromDB(identity, endDate) {
  try {
    let dateFilterSubmissions = "";
    let dateFilterUpvotes = "";

    if (endDate) {
      dateFilterSubmissions = "AND s.timestamp <= ?";
      dateFilterUpvotes = "AND u.timestamp <= ?";
    }

    const query = `
      SELECT COUNT(DISTINCT s.href) + COUNT(u.rowid) AS total_karma
      FROM submissions s
      LEFT JOIN upvotes u ON s.href = u.href ${dateFilterUpvotes}
      WHERE s.identity = ? ${dateFilterSubmissions}
    `;

    let fullParams;
    if (endDate) {
      const endTimestamp = Math.floor(endDate.getTime() / 1000);
      fullParams = [endTimestamp, identity, endTimestamp];
    } else {
      fullParams = [identity];
    }

    const result = db.prepare(query).get(fullParams);
    return result.total_karma;
  } catch (err) {
    log(`Error calculating karma from DB: ${err.toString()}`);
    return 0;
  }
}

// Get top karma users directly from database
export function getKarmaRanking() {
  try {
    const query = `
      WITH submission_counts AS (
        SELECT identity, COUNT(*) as submission_count
        FROM submissions
        GROUP BY identity
      ),
      upvote_counts AS (
        SELECT s.identity, COUNT(*) as upvote_count
        FROM submissions s
        JOIN upvotes u ON s.href = u.href
        GROUP BY s.identity
      )
      SELECT 
        sc.identity as identity,
        COALESCE(sc.submission_count, 0) + COALESCE(uc.upvote_count, 0) as karma
      FROM submission_counts sc
      LEFT JOIN upvote_counts uc ON sc.identity = uc.identity
      
      UNION
      
      SELECT 
        uc.identity as identity,
        COALESCE(sc.submission_count, 0) + COALESCE(uc.upvote_count, 0) as karma
      FROM upvote_counts uc
      LEFT JOIN submission_counts sc ON uc.identity = sc.identity
      WHERE sc.identity IS NULL
      
      ORDER BY karma DESC
    `;

    const results = db.prepare(query).all();
    return results.map((row) => ({
      identity: row.identity,
      karma: row.karma,
    }));
  } catch (err) {
    log(`Error in getKarmaRanking: ${err.toString()}`);
    return [];
  }
}

export function getKarmaRankingByDate(startDate, endDate) {
  try {
    const startTimestamp = Math.floor(new Date(startDate).getTime() / 1000);
    const endTimestamp = Math.floor(new Date(endDate).getTime() / 1000);

    const query = `
      SELECT identity, count(*) as karma
      FROM (
        SELECT s.identity
        FROM upvotes u
        JOIN submissions s ON u.href = s.href
        WHERE u.timestamp BETWEEN ? AND ?
        UNION ALL
        SELECT c.identity
        FROM reactions r
        JOIN comments c ON r.comment_id = c.id
        WHERE r.timestamp BETWEEN ? AND ?
      )
      GROUP BY identity
      ORDER BY karma DESC
    `;

    const params = [startTimestamp, endTimestamp, startTimestamp, endTimestamp];
    const results = db.prepare(query).all(params);
    return results.map((row) => ({
      identity: row.identity,
      karma: row.karma,
    }));
  } catch (err) {
    log(`Error in getKarmaRankingByDate: ${err.toString()}`);
    return [];
  }
}

export function getBest(amount, from, orderBy, domain, startDatetime) {
  let orderClause = "upvotesCount DESC";
  if (orderBy === "new") {
    orderClause = "s.timestamp DESC";
  }

  const query = `
     SELECT
       s.*,
       COUNT(u.id) AS upvotesCount,
       GROUP_CONCAT(u.identity) AS upvoters
     FROM
       submissions s
     LEFT JOIN
       upvotes u ON s.href = u.href
     WHERE
       (
         ? = '' OR
         s.href GLOB 'https://*.' || ? || '/*' OR
         s.href GLOB 'https://' || ? || '/*'
       )
       AND (? = 0 OR s.timestamp > ?)
     GROUP BY
       s.href
     ORDER BY
       ${orderClause}
     LIMIT ? OFFSET ?
   `;

  const submissions = db
    .prepare(query)
    .all(domain, domain, domain, startDatetime, startDatetime, amount, from);

  return submissions.map((submission) => {
    const [, index] = submission.id.split("0x");
    const upvotersArray = submission.upvoters
      ? submission.upvoters.split(",")
      : [];
    upvotersArray.unshift(submission.identity);
    delete submission.id;
    return {
      ...submission,
      index,
      upvotes: submission.upvotesCount + 1,
      upvoters: upvotersArray,
    };
  });
}

export function getSubmissionCount(identity) {
  const query = `
    SELECT COUNT(*) as count
    FROM submissions
    WHERE identity = ?
  `;
  
  const result = db.prepare(query).get(identity);
  return result ? result.count : 0;
}

export function getSubmissions(identity, amount, from, orderBy, domains) {
  let orderClause = "upvotesCount DESC";
  if (orderBy === "new") {
    orderClause = "s.timestamp DESC";
  }

  const query = `
     SELECT
       s.*,
       (SELECT COUNT(*) FROM upvotes WHERE href = s.href) AS upvotesCount,
       GROUP_CONCAT(u.identity) AS upvoters
     FROM
       submissions s
     LEFT JOIN
       upvotes u ON s.href = u.href
     WHERE
       s.identity = ?
     GROUP BY
       s.href
     ORDER BY
       ${orderClause}
     LIMIT ? OFFSET ?
   `;

  const submissions = db.prepare(query).all(identity, amount, from);

  return submissions.map((submission) => {
    const [, index] = submission.id.split("0x");
    const upvotersArray = submission.upvoters
      ? submission.upvoters.split(",")
      : [];
    upvotersArray.unshift(submission.identity);
    delete submission.id;
    return {
      ...submission,
      index,
      upvotes: submission.upvotesCount + 1,
      upvoters: upvotersArray,
    };
  });
}

export function getUpvotes(identity) {
  const threeWeeksAgo = Math.floor(Date.now() / 1000) - 1814400;

  const submissions = db
    .prepare(`SELECT * from submissions WHERE identity = ? AND timestamp >= ?`)
    .all(identity, threeWeeksAgo)
    .map((upvote) => ({
      ...upvote,
      index: upvote.id.split("0x")[1],
    }));

  const query = `
     SELECT u.*
     FROM upvotes u
     JOIN submissions s ON u.href = s.href
     WHERE s.identity = ? AND u.timestamp >= ? AND s.timestamp >= ?
   `;
  const upvotes = db
    .prepare(query)
    .all(identity, threeWeeksAgo, threeWeeksAgo)
    .map((upvote) => ({
      ...upvote,
      index: upvote.id.split("0x")[1],
    }));
  return [...submissions, ...upvotes];
}

export function getAllComments() {
  const threeWeeksAgo = Math.floor(Date.now() / 1000) - 1814400;
  return db
    .prepare(
      `
     SELECT
       c.*,
       s.title AS submission_title
     FROM
       comments c
     JOIN
       submissions s ON c.submission_id = s.id
     WHERE
       c.timestamp >= ?
     ORDER BY
      timestamp DESC
     LIMIT 30
   `,
    )
    .all(threeWeeksAgo)
    .map((comment) => {
      const href = comment.submission_id;
      delete comment.submission_id;

      return {
        ...comment,
        href,
        index: comment.id.split("0x")[1],
      };
    });
}

export function getReactionsToComments(identity) {
  const threeWeeksAgo = Math.floor(Date.now() / 1000) - 1814400;

  // Get reactions to the user's comments
  const reactions = db
    .prepare(
      `
      SELECT 
        r.*,
        c.title AS comment_title,
        s.title AS submission_title,
        s.id AS submission_id
      FROM 
        reactions r
      JOIN 
        comments c ON r.comment_id = c.id
      JOIN
        submissions s ON c.submission_id = s.id
      WHERE 
        c.identity = ? AND 
        r.identity != ? AND
        r.timestamp >= ?
      ORDER BY
        r.timestamp DESC
    `,
    )
    .all(identity, identity, threeWeeksAgo)
    .map((reaction) => {
      const commentId = reaction.comment_id;
      const submissionId = reaction.submission_id;
      delete reaction.comment_id;
      delete reaction.submission_id;

      return {
        ...reaction,
        commentId,
        submissionId,
        index: reaction.id.split("0x")[1],
        type: "reaction",
      };
    });

  return reactions;
}

export function getComments(identity) {
  const threeWeeksAgo = Math.floor(Date.now() / 1000) - 1814400;
  const comments = db
    .prepare(
      `
     SELECT
       c.*,
       s.title AS submission_title
     FROM
       comments c
     JOIN
       submissions s ON c.submission_id = s.id
     WHERE
       s.identity = ? AND
       c.identity != ? AND
       c.timestamp >= ?
   `,
    )
    .all(identity, identity, threeWeeksAgo)
    .map((comment) => {
      const href = comment.submission_id;
      delete comment.submission_id;

      return {
        ...comment,
        href,
        index: comment.id.split("0x")[1],
      };
    });

  const involvedComments = db
    .prepare(
      `
     SELECT
      c1.*,
      (SELECT title FROM submissions WHERE id = c1.submission_id) AS submission_title
     FROM
      comments AS c1
     WHERE
        submission_id
          IN (
            SELECT submission_id 
            FROM comments
            WHERE identity = ?
            AND timestamp >= ?
          )
      AND
        identity != ?
      AND c1.timestamp > (
        SELECT MIN(c2.timestamp)
        FROM comments AS c2
        WHERE c2.identity = ?
        AND c2.submission_id = c1.submission_id
      )
   `,
    )
    .all(identity, threeWeeksAgo, identity, identity)
    .map((comment) => {
      const href = comment.submission_id;
      delete comment.submission_id;

      return {
        ...comment,
        href,
        index: comment.id.split("0x")[1],
      };
    });
  const uniqueComments = new Map(
    [...comments, ...involvedComments].map((comment) => [comment.id, comment]),
  );

  return Array.from(uniqueComments.values()).sort(
    (a, b) => a.timestamp - b.timestamp,
  );
}

export function getThreadParticipants(submissionId, lastCommentTimestamp) {
  const participants = db
    .prepare(
      `
      SELECT DISTINCT identity, timestamp 
      FROM comments 
      WHERE submission_id = ? 
        AND timestamp < ? 
      ORDER BY timestamp ASC
    `,
    )
    .all(submissionId, lastCommentTimestamp);

  return participants;
}

export function getLastComment(submissionId, bannedAddresses = []) {
  // Get all comments for the submission, ordered by timestamp descending
  const comments = db
    .prepare(
      `
     SELECT * FROM comments WHERE submission_id = ? ORDER BY timestamp DESC
   `,
    )
    .all(submissionId);

  // Filter out comments from banned addresses and get the first valid one
  const lastComment = comments.find(comment => 
    !bannedAddresses.includes(comment.identity.toLowerCase())
  );

  if (!lastComment) return null;

  const { id, submission_id, ...rest } = lastComment;
  const [, index] = id.split("0x");

  // Get previous participants in the thread
  const previousParticipants = getThreadParticipants(
    submission_id,
    lastComment.timestamp,
  );

  return {
    ...rest,
    submissionId: submission_id,
    index,
    type: "comment",
    previousParticipants,
  };
}

export function getSubmission(index, href, identityFilter, hrefs, bannedAddresses = []) {
  let submission;
  if (index) {
    submission = db
      .prepare(
        `
     SELECT * FROM submissions WHERE id = ?
   `,
      )
      .get(`kiwi:${index}`);
  }

  if (href) {
    // Skip normalization for text posts and kiwi references
    const normalizedHref = (href.startsWith('data:') || href.startsWith('kiwi:'))
      ? href
      : normalizeUrl(href, { stripWWW: false });
    submission = db
      .prepare(
        `
     SELECT * FROM submissions WHERE href = ?
   `,
      )
      .get(normalizedHref);
  }

  if (!submission && href) {
    throw new Error(`Couldn't find submission with href: ${href}`);
  }
  if (!submission && index) {
    throw new Error(`Couldn't find submission with index: ${index}`);
  }


  let upvotesCount =
    db
      .prepare(
        `
     SELECT COUNT(*) AS count FROM upvotes WHERE href = ?
   `,
      )
      .get(submission.href).count + 1;

  let upvoters = db
    .prepare(
      `
       SELECT identity, timestamp FROM upvotes WHERE href = ?
     `,
    )
    .all(submission.href);

  if (
    (identityFilter && !hrefs) ||
    (identityFilter &&
      hrefs &&
      hrefs.length !== 0 &&
      hrefs.includes(submission.href))
  ) {
    let validatedUpvoters = [];
    // NOTE: When I tried using a map and Promise allSettled to parallelize,
    // the ethers component of identityFilter was constantly failing with call
    // exceptions. So when I serialized this call it started working.
    for (const upvoter of upvoters) {
      try {
        const validated = identityFilter(upvoter, submission.identity);
        validatedUpvoters.push(validated);
      } catch (err) {}
    }
    upvotesCount = validatedUpvoters.length + 1;
    upvoters = validatedUpvoters;
  }

  upvoters = [
    { identity: submission.identity, timestamp: submission.timestamp },
    ...upvoters,
  ];

  const comments = db
    .prepare(
      `
     SELECT * FROM comments WHERE submission_id = ? ORDER BY timestamp ASC
   `,
    )
    .all(submission.id)
    .filter((comment) => {
      // Filter out comments from banned addresses
      return !bannedAddresses.includes(comment.identity.toLowerCase());
    })
    .map((comment) => {
      const [, index] = comment.id.split("0x");
      const originalCommentId = comment.id;
      delete comment.id;
      const submissionId = comment.submission_id;
      delete comment.submission_id;

      const reactions = db
        .prepare(
          `
          SELECT title as emoji, COUNT(*) as count, GROUP_CONCAT(identity) as reactors
          FROM reactions 
          WHERE comment_id = ?
          GROUP BY title
          ORDER BY count DESC, timestamp ASC
        `,
        )
        .all(originalCommentId);

      return {
        ...comment,
        submissionId,
        index,
        type: "comment",
        reactions: reactions.map((reaction) => ({
          emoji: reaction.emoji,
          count: reaction.count,
          reactors: reaction.reactors.split(","),
        })),
      };
    });

  const [, indexExtracted] = submission.id.split("0x");
  delete submission.id;

  return {
    ...submission,
    index: indexExtracted,
    upvotes: upvotesCount,
    upvoters,
    comments,
  };
}

export function listSitemapMonths() {
  return db.prepare(`
    SELECT DISTINCT strftime('%Y-%m', timestamp, 'unixepoch') AS month
    FROM submissions
    ORDER BY month DESC
  `).all().map((row) => row.month);
}

export function listSitemapEntries(month) {
  const rows = db.prepare(`
    SELECT id, title, timestamp FROM submissions
    WHERE strftime('%Y-%m', timestamp, 'unixepoch') = ?
    ORDER BY timestamp DESC
  `).all(month);
  return rows.map((row) => {
    const [, index] = row.id.split("0x");
    return { index, title: row.title, timestamp: row.timestamp };
  });
}

// The stories submitted in [start, end) with their upvotes, comments and
// outbound clicks, ranked like the newsletter (src/digest.mjs): upvotes * 3 +
// comments * 2 + clicks. The counts are correlated subqueries on indexed
// columns (upvotes.href, comments.submission_id, fingerprints.url) and the
// range uses idx_submissions_timestamp, so this only touches one week.
export function getWeekStories(start, end, amount) {
  const rows = db
    .prepare(
      `SELECT * FROM (
         SELECT
           s.*,
           (SELECT COUNT(*) FROM upvotes u WHERE u.href = s.href) + 1 AS upvotes,
           (SELECT COUNT(*) FROM comments c WHERE c.submission_id = s.id) AS comments,
           (SELECT COUNT(DISTINCT f.hash) FROM fingerprints f WHERE f.url = s.href) AS clicks
         FROM submissions s
         WHERE s.timestamp >= ? AND s.timestamp < ?
       )
       ORDER BY upvotes * 3 + comments * 2 + clicks DESC, upvotes DESC, timestamp ASC
       LIMIT ?`,
    )
    .all(start, end, amount);
  return rows.map(({ id, ...row }) => ({ ...row, index: id.split("0x")[1] }));
}

// Timestamps of the last submission before `start` and the first one from
// `end` on, to link a week to its non-empty neighbours.
export function getNeighbourTimestamps(start, end) {
  return db
    .prepare(
      `SELECT
         (SELECT MAX(timestamp) FROM submissions WHERE timestamp < ?) AS previous,
         (SELECT MIN(timestamp) FROM submissions WHERE timestamp >= ?) AS next`,
    )
    .get(start, end);
}

// One row per week (Monday to Sunday, UTC) with submissions, newest first.
// The unix epoch was a Thursday, so shifting by 3 days aligns the buckets to
// Mondays. With `activity`, also the latest submission, upvote or comment on
// each week's stories (for the sitemap's lastmod).
const MONDAY_OFFSET = 3 * 24 * 60 * 60;
const WEEK_SECS = 7 * 24 * 60 * 60;
export function listWeeks({ activity = false } = {}) {
  const latest = activity
    ? `MAX(
         s.timestamp,
         COALESCE((SELECT MAX(u.timestamp) FROM upvotes u WHERE u.href = s.href), 0),
         COALESCE((SELECT MAX(c.timestamp) FROM comments c WHERE c.submission_id = s.id), 0)
       )`
    : "s.timestamp";
  return db
    .prepare(
      `SELECT bucket, COUNT(*) AS stories, MAX(latest) AS lastActivity FROM (
         SELECT (s.timestamp + ${MONDAY_OFFSET}) / ${WEEK_SECS} AS bucket, ${latest} AS latest
         FROM submissions s
       )
       GROUP BY bucket
       ORDER BY bucket DESC`,
    )
    .all()
    .map(({ bucket, stories, lastActivity }) => ({
      start: bucket * WEEK_SECS - MONDAY_OFFSET,
      stories,
      lastActivity,
    }));
}

export function listNewest(limit = 30, lookbackUnixTime) {
  const query = `
     SELECT * FROM submissions
     ${lookbackUnixTime ? "WHERE timestamp > ?" : ""}
     ORDER BY timestamp DESC
     LIMIT ?
   `;
  const params = lookbackUnixTime ? [lookbackUnixTime, limit] : [limit];
  const submissions = db.prepare(query).all(params);

  const submissionsWithUpvotes = submissions.map((submission) => {
    const upvotes =
      db
        .prepare(
          `
       SELECT COUNT(*) AS count FROM upvotes
       WHERE href = ?
     `,
        )
        .get(submission.href).count + 1;

    const upvoters = [
      submission.identity,
      ...db
        .prepare(
          `
       SELECT identity FROM upvotes
       WHERE href = ?
     `,
        )
        .all(submission.href)
        .map((upvote) => upvote.identity),
    ];

    const [, index] = submission.id.split("0x");
    delete submission.id;
    return {
      ...submission,
      index,
      upvotes,
      upvoters,
    };
  });

  return submissionsWithUpvotes;
}

export function addCompoundIndexes() {
  log("Creating compound indexes for database optimization");
  try {
    db.exec(`
      -- Comments table indexes
      CREATE INDEX IF NOT EXISTS idx_comments_identity_timestamp ON comments(identity, timestamp);
      CREATE INDEX IF NOT EXISTS idx_comments_submission_id_identity ON comments(submission_id, identity);
      CREATE INDEX IF NOT EXISTS idx_comments_identity_submission_id ON comments(identity, submission_id);
      CREATE INDEX IF NOT EXISTS idx_comments_submission_id_timestamp ON comments(submission_id, timestamp);
      
      -- Reactions table indexes
      CREATE INDEX IF NOT EXISTS idx_reactions_comment_id_identity ON reactions(comment_id, identity);
      CREATE INDEX IF NOT EXISTS idx_reactions_identity_timestamp ON reactions(identity, timestamp);
      
      -- Upvotes table indexes
      CREATE INDEX IF NOT EXISTS idx_upvotes_href_identity ON upvotes(href, identity);
    `);
    log("Successfully created compound indexes");
  } catch (error) {
    log(`Error creating compound indexes: ${error.toString()}`);
  }
}

// Puts a message into the cache. Returns null if the cache leaves it out:
// a message its author deleted, a copy of a deleted comment, or a comment
// that couldn't be inserted. store.mjs then notifies nobody about it. For a
// deletion, returns what it removed (applyDeletion).
export function insertMessage(message) {
  const { type, href, index, title, timestamp, signature, signer, identity } =
    message;

  if (type === "amplify") {
    // Skip normalization for text posts and kiwi references
    const normalizedHref = (href.startsWith('data:') || href.startsWith('kiwi:'))
      ? href
      : normalizeUrl(href, { stripWWW: false });
    if (isDeleted(`kiwi:0x${index}`, identity)) return null;
    const submissionExists =
      db
        .prepare(`SELECT COUNT(*) AS count FROM submissions WHERE href = ?`)
        .get(normalizedHref).count > 0;
    if (!submissionExists) {
      // Insert as submission if it doesn't exist
      const insertSubmission = db.prepare(
        `INSERT INTO submissions (id, href, title, timestamp, signer, identity) VALUES (?, ?, ?, ?, ?, ?)`,
      );
      insertSubmission.run(
        `kiwi:0x${index}`,
        normalizedHref,
        title,
        timestamp,
        signer,
        identity,
      );
    } else {
      // Insert as upvote
      const insertUpvote = db.prepare(
        `INSERT INTO upvotes (id, href, timestamp, title, signer, identity) VALUES (?, ?, ?, ?, ?, ?)`,
      );
      insertUpvote.run(
        `kiwi:0x${index}`,
        normalizedHref,
        timestamp,
        title,
        signer,
        identity,
      );
    }
  } else if (type === DELETE) {
    return applyDeletion(href, identity, timestamp);
  } else if (type === "comment") {
    // A message its author already deleted (the deletion synced in first).
    if (isDeleted(`kiwi:0x${index}`, identity)) {
      // NOTE: When a cache is rebuilt, the deletions are applied before the
      // comments (rebuildOrder), so the deleted comment's content is only
      // known here. Its other spellings may have been inserted before it.
      if (!isReactionComment(title)) {
        deleteCommentCopies({ identity, href, timestamp, title });
      }
      return null;
    }

    if (isReactionComment(title)) {
      // Insert reaction
      const insertReaction = db.prepare(
        `INSERT INTO reactions (id, comment_id, timestamp, title, signer, identity) VALUES (?, ?, ?, ?, ?, ?)`,
      );
      try {
        insertReaction.run(
          `kiwi:0x${index}`,
          href,
          timestamp,
          title.trim(),
          signer,
          identity,
        );
      } catch (err) {
        log(
          `Failing to insert reaction "${title}", error: "${err.toString()}"`,
        );
      }
      return;
    }

    // A copy of a comment its author deleted, see ensureDeletions.
    if (isDeletedComment({ identity, href, timestamp, title })) return null;

    // Insert comment
    const insertComment = db.prepare(
      `INSERT INTO comments (id, submission_id, timestamp, title, signer, identity) VALUES (?, ?, ?, ?, ?, ?)`,
    );
    try {
      insertComment.run(
        `kiwi:0x${index}`,
        href,
        timestamp,
        title,
        signer,
        identity,
      );
    } catch (err) {
      log(`Failing to insert comment "${title}", error: "${err.toString()}"`);
      return null;
    }
  } else {
    throw new Error("Unsupported message type");
  }
}

// Returns the number of comments for a given submission id (e.g. 'kiwi:0x...')
export function countComments(submissionId, bannedAddresses = []) {
  try {
    if (!submissionId) return 0;

    // Fast count first
    let total = db
      .prepare(`SELECT COUNT(*) AS count FROM comments WHERE submission_id = ?`)
      .get(submissionId).count;

    if (!bannedAddresses || bannedAddresses.length === 0) {
      return total;
    }

    // If we need to exclude banned addresses, compute filtered count
    const placeholders = bannedAddresses.map(() => '?').join(',');
    const stmt = db.prepare(`
      SELECT COUNT(*) AS count FROM comments
      WHERE submission_id = ? AND LOWER(identity) NOT IN (${placeholders})
    `);
    const row = stmt.get(submissionId, ...bannedAddresses.map((a) => a.toLowerCase()));
    return row?.count ?? 0;
  } catch (err) {
    log(`countComments error for ${submissionId}: ${err.toString()}`);
    return 0;
  }
}

// Batched version of countComments (without banned addresses): returns a Map
// from submission id to its comment count in a single query.
export function countCommentsBatch(submissionIds) {
  const counts = new Map();
  if (submissionIds.length === 0) return counts;
  try {
    const rows = db
      .prepare(
        `SELECT submission_id, COUNT(*) AS count FROM comments
         WHERE submission_id IN (SELECT value FROM json_each(?))
         GROUP BY submission_id`,
      )
      .all(JSON.stringify([...new Set(submissionIds)]));
    for (const row of rows) {
      counts.set(row.submission_id, row.count);
    }
  } catch (err) {
    log(`countCommentsBatch error: ${err.toString()}`);
  }
  return counts;
}

export async function storeMiniAppUpvote({ fid, href, title, timestamp, walletAddress }) {
  try {
    // Normalize the URL to prevent duplicate upvotes on same story
    // Skip normalization for text posts and kiwi references
    const normalizedHref = (href.startsWith('data:') || href.startsWith('kiwi:'))
      ? href
      : normalizeUrl(href, { stripWWW: false });
    
    // Check if this user has already upvoted this normalized URL
    const existingUpvote = db.prepare(`
      SELECT id FROM upvotes 
      WHERE identity = ? AND href = ? AND signer LIKE 'miniapp:%'
    `).get(walletAddress, normalizedHref);
    
    if (existingUpvote) {
      throw new Error("User has already upvoted this story");
    }
    
    // Create a message object similar to protocol messages for consistent hashing
    const messageForDigest = {
      title,
      href: normalizedHref, // Use normalized URL for consistency
      type: "amplify",
      timestamp,
      fid, // Include FID to make it unique from protocol messages
    };
    
    // Generate proper index using the same digest function as protocol
    const { index } = toDigest(messageForDigest);
    const id = `kiwi:0x${index}`;
    
    // Store in upvotes table with miniapp signature format
    const dummySigner = `miniapp:${fid}`;
    
    const stmt = db.prepare(`
      INSERT OR IGNORE INTO upvotes 
      (id, href, timestamp, title, signer, identity) 
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    
    const result = stmt.run(id, normalizedHref, timestamp, title, dummySigner, walletAddress);
    
    if (result.changes === 0) {
      throw new Error("Duplicate mini app upvote");
    }
    
    log(`Stored mini app upvote: FID ${fid} (${walletAddress}) for ${href}`);
    return { success: true, id };
  } catch (error) {
    log(`Error storing mini app upvote: ${error.message}`);
    throw error;
  }
}

export async function getMiniAppUpvotes() {
  try {
    const stmt = db.prepare(`
      SELECT href, timestamp, title, signer, identity 
      FROM upvotes 
      WHERE signer LIKE 'miniapp:%'
      ORDER BY timestamp DESC
    `);
    
    const upvotes = stmt.all();
    
    return upvotes.map(upvote => ({
      href: upvote.href,
      timestamp: upvote.timestamp,
      title: upvote.title,
      signer: upvote.signer,
      identity: upvote.identity,
      type: "amplify"
    }));
  } catch (error) {
    log(`Error getting mini app upvotes: ${error.message}`);
    return [];
  }
}