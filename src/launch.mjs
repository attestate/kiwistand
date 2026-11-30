// @format
import { env, exit } from "process";
import cluster from "cluster";
import os from "os";
import { fork } from "child_process";

import { boot as crawl } from "@attestate/crawler";
import blockedAt from "blocked-at";

import { start, subscribe } from "./index.mjs";
import log from "./logger.mjs";

import config from "./config.mjs";
import * as messages from "./topics/messages.mjs";
import * as roots from "./topics/roots.mjs";
import { handlers } from "./index.mjs";
import * as api from "./api.mjs";
// Dynamic import for http module - only loaded when not in reconcile mode
import * as store from "./store.mjs";
import * as cache from "./cache.mjs";
import delegateCrawlPath from "./chainstate/delegate.config.crawler.mjs";
import * as registry from "./chainstate/registry.mjs";
import * as commits from "./commits.mjs";
import * as sequencer from "./sequencer.mjs";
import * as newest from "./views/new.mjs";
import * as best from "./views/best.mjs";
import * as email from "./email.mjs";
import diskcheck from "./diskcheck.mjs";
import { purgeCache, purgeEverything } from "./cloudflarePurge.mjs";
import { generateSitemaps } from "./sitemap.mjs";
import { getLists } from "./views/moderation.mjs";
import * as social from "./social-posting.mjs";
import * as farcasterReach from "./farcaster-reach.mjs";
import { isLinkAlive } from "./linkcheck.mjs";

// Monitor event loop blocking - grep logs for "Event loop blocked" to find offenders
// Using 200ms threshold to reduce noise; 50ms fires too often during normal I/O
// Opt-in via BLOCKED_AT=true: it captures a stack trace for every async
// resource, which cost ~190ms of CPU per hot-feed request in production.
if (env.BLOCKED_AT === "true") {
  blockedAt(
    (time, stack) => {
      log(`Event loop blocked for ${time}ms. Stack:\n${stack.join("\n")}`);
    },
    { threshold: 200 },
  );
}

const reconcileMode = env.NODE_ENV === "reconcile";
const productionMode = env.NODE_ENV === "production";
const numWorkers = Number(env.WORKER_COUNT) || os.cpus().length;

const trie = await store.create();

if (cluster.isPrimary) {
  log(`Primary process ${process.pid} is running`);

  // NOTE: Initializing the lifetime cache as a first order is important as it
  // is widely used throughout the application.
  cache.initializeLtCache();
  cache.initializeImpressions();
  cache.initializeShares();
  // NOTE: Before the node takes messages: posts to communities are judged
  // with the communities table (see store.mjs `_add`), and joins and leaves
  // go into the memberships table.
  cache.initializeCommunities();
  cache.initializeMemberships();
  cache.initializeDelegations();
  cache.initializeCommits();

  // Run cache cleanup in background (non-blocking)
  const cleanupProcess = fork("./scripts/cleanup-cache.mjs", [], {
    stdio: "inherit",
    detached: false,
  });
  cleanupProcess.on("exit", (code) => {
    if (code === 0) {
      log("Cache cleanup completed successfully");
    } else {
      log(`Cache cleanup exited with code ${code}`);
    }
  });

  if (reconcileMode) {
    log(`Running in reconciliation mode`);
    log(
      `In reconciliation mode, syncing with the chain and reconciling with the p2p network are enabled. The product backend/frontends are disabled.`,
    );
  }

  // NOTE: This will crash the program intentionally when disk space is lower
  // than some percentage necessary for it to work well.
  if (productionMode) {
    diskcheck();
  }

  // NOTE: Messages are attributed to identities through the delegations
  // (upvote markers, community owners), so the node only takes messages, over
  // p2p or the API, once the delegations it has on disk are loaded.
  await registry.initialize();

  const node = await start(config);

  await api.launch(trie, node);

  if (!reconcileMode) {
    // Regenerate sitemaps hourly so new stories and comments show up without
    // a restart. generateSitemaps() is synchronous (only fetching the
    // moderation lists before it is async), so two runs can't overlap;
    // errors are logged, not thrown, so a failed run can't crash the
    // primary process. http.mjs serves the sitemap files from disk on each
    // request (not via sirv's startup index), so the files from the previous
    // run keep being served until the first run here. That first run waits
    // a minute: rebuilding every month's sitemap blocks the event loop, and
    // doing it before the HTTP server and workers start made every deploy's
    // 504 window longer.
    const refreshSitemaps = async () => {
      let policy = null;
      try {
        policy = await getLists();
      } catch (err) {
        log(`Sitemap: couldn't get moderation lists: ${err}`);
      }
      try {
        generateSitemaps(policy);
      } catch (err) {
        log(`Sitemap generation failed: ${err.stack || err}`);
      }
    };
    setTimeout(refreshSitemaps, 60 * 1000).unref();
    setInterval(refreshSitemaps, 60 * 60 * 1000).unref();

    const http = await import("./http.mjs");
    await http.launch(trie, node, true); // true indicates primary process

    // NOTE: Daily post of the top story to X, Farcaster and Telegram, and its
    // push notification (Farcaster mini app + OneSignal iOS broadcast, off
    // with DAILY_PUSH=false). Runs in the primary only, so workers never post.
    // Logs which channels are live.
    social.startScheduler({
      getStories: () =>
        best.getStories(0, "day", "", { createStoryLink: true, amount: 10 }),
      isAlive: isLinkAlive,
    });
    // NOTE: Author pings (FC_AUTHOR_PINGS) and rising casts (FC_RISING_CASTS)
    // from the Kiwi Farcaster account. Both off unless set to "true". They
    // read the hot feed as the homepage ranks it (no pagination, so no
    // prediction slots), only when one of them is on.
    farcasterReach.startFarcasterReach({
      getHotStories: async () => {
        const { index } = await import("./views/feed.mjs");
        const { stories } = await index(trie, 0, undefined, undefined, false);
        return stories;
      },
      resolveProfile: async (address) =>
        (await import("./ens.mjs")).resolve(address),
      // NOTE: A tagged writer's row on this month's /writers, if they're on it.
      writerEntryUrl: async (story) => {
        const writers = await import("./writers.mjs");
        const range = writers.monthRange();
        const entries = await writers.getLeaderboard(range);
        return writers.entryUrl(entries, story.href, range.id);
      },
      isAlive: isLinkAlive,
    });
    // Purge homepage cache on server restart in production
    if (productionMode) {
      purgeCache("https://news.kiwistand.com/")
        .then(() => log("Homepage cache purged on startup"))
        .catch((err) =>
          log(`Failed to purge homepage cache on startup: ${err}`),
        );

      // Purge again after 15 seconds to catch feed recomputation
      setTimeout(() => {
        purgeCache("https://news.kiwistand.com/")
          .then(() => log("Homepage cache purged again after 15 seconds"))
          .catch((err) =>
            log(`Failed to purge homepage cache after 15 seconds: ${err}`),
          );
      }, 25000);

      // NOTE: Pages cached before this start reference the previous build's
      // news.css and JS, so drop the whole cache once the server is warm.
      // Not right away: while workers boot, the edge's stale copies are what
      // keeps visitors from seeing 504s.
      setTimeout(
        () =>
          purgeEverything().catch((err) =>
            log(`Failed to purge everything after startup: ${err}`),
          ),
        10 * 60 * 1000,
      ).unref();
    }
  }

  // NOTE: The crawl functions return promises that resolve only when the
  // WebSocket coordinators are stopped (e.g., via SIGINT). We intentionally
  // don't await them so the server can continue starting up while the
  // crawlers run in the background with their persistent WebSocket connections.
  // NOTE: With the delegations snapshot, delegations are protocol messages
  // and OP Mainnet isn't crawled anymore (src/delegations.mjs).
  if (!registry.snapshot()) {
    crawl(delegateCrawlPath).catch((err) =>
      log(`Delegate crawler error: ${err.message}`),
    );
  }

  // NOTE: Reads and checks the commits on Ethereum mainnet and takes the
  // messages of include()s; on the sequencer, also sends the commits
  // (src/commits.mjs, src/sequencer.mjs). It walks the whole trie, so it
  // waits a minute, like the sitemaps.
  if (commits.enabled()) {
    setTimeout(
      () =>
        commits.run(trie, node, registry.snapshot()?.hash, () =>
          sequencer.tick(trie, commits.commits()),
        ),
      60 * 1000,
    ).unref();
  }

  // NOTE: We're passing in the trie here as we don't want to make it globally
  // available to run more than one node in the tests
  messages.handlers.message = messages.handlers.message(trie);
  roots.handlers.message = roots.handlers.message(trie, node);

  await subscribe(
    node,
    handlers.node,
    handlers.connection,
    handlers.protocol,
    [messages, roots],
    trie,
  );

  // Fork workers (skip in reconcile mode - no HTTP workers needed)
  if (!reconcileMode) {
    // NOTE: A worker's port comes from WORKER_INDEX, and the load balancer
    // only knows the ports of the first numWorkers workers. So a restarted
    // worker takes over the index of the one that died; with cluster's ids
    // it would listen on a new port that never gets traffic.
    const indexes = new Map();
    const fork = (index) => {
      const worker = cluster.fork({ WORKER_INDEX: index });
      indexes.set(worker.id, index);
    };
    for (let i = 0; i < numWorkers; i++) {
      fork(i);
    }

    cluster.on("exit", (worker, code, signal) => {
      log(`Worker ${worker.process.pid} died. Restarting...`);
      const index = indexes.get(worker.id);
      indexes.delete(worker.id);
      fork(index);
    });
  }
} else {
  log(`Worker ${process.pid} started`);

  // Initialize lifetime cache in worker too
  cache.initializeLtCache();

  const trie = await store.create();

  if (!reconcileMode) {
    const http = await import("./http.mjs");
    await http.launch(trie, null, false); // false indicates worker process
  }
}

// NOTE: This request queries all messages in the database to enable caching
// when calling ecrecover on messages' signatures.
//
// NOTE: Yes, this does influence the startup duration of a node as it extracts
// and re-validates all messages from the DB. However, the store.cache function
// is necessary to be run as it generates the markers that prevent double
// upvoting from happening.
// Schedule newest.recompute early - before the slow store.posts() call
// The SQLite tables persist between runs, so listNewest() has data
if (!reconcileMode) {
  setImmediate(() => {
    newest
      .recompute(trie)
      .then(() => log("/new computed"))
      .catch((err) => log(`/new recompute failed: ${err.stack || err}`));
    best
      .recompute()
      .then(() => log("/best computed"))
      .catch((err) => log(`/best recompute failed: ${err.stack || err}`));
  });
  // Periodic refresh
  setInterval(async () => {
    await Promise.all([newest.recompute(trie), best.recompute()]);
  }, 1800000);
}

const from = null;
const amount = null;
const startDatetime = null;
const parser = JSON.parse;
const delegations = await registry.delegations();
const href = null;

let upvotes = [],
  comments = [];
// Both primary and workers load posts for cache bootstrapping (SQLite + reaction markers)
await Promise.allSettled([
  store
    .posts(
      trie,
      from,
      amount,
      parser,
      startDatetime,
      delegations,
      href,
      "amplify",
    )
    .then((result) => (upvotes = result))
    .catch((error) => console.error("Amplify posts error:", error)),
  store
    .posts(
      trie,
      from,
      amount,
      parser,
      startDatetime,
      delegations,
      href,
      "comment",
    )
    .then((result) => (comments = result))
    .catch((error) => console.error("Comment posts error:", error)),
]);

cache.initializeCommunities();
cache.initializeMemberships();
cache.initialize([...upvotes, ...comments]);
cache.initializeNotifications();
cache.initializeReactions();
cache.addCompoundIndexes();

// NOTE: Posts to a community are judged with the communities table, and
// members are counted with the memberships table. The primary, which takes
// messages, puts every community, join and leave of the trie into them again
// in the background (one walk of the trie), to fill in any the tables missed
// (e.g. a failed insert).
if (cluster.isPrimary) {
  store
    .posts(
      trie,
      from,
      amount,
      parser,
      startDatetime,
      delegations,
      href,
      ["community", "join", "leave", "delegation"],
    )
    .then(async (result) => {
      const versions = result.filter(({ type }) => type === "community");
      const memberships = result.filter(({ type }) =>
        ["join", "leave"].includes(type),
      );
      cache.insertDelegations(
        result.filter(({ type }) => type === "delegation"),
      );
      await cache.insertCommunities(versions);
      log(`Loaded ${versions.length} community versions`);
      await cache.insertMemberships(memberships);
      log(`Loaded ${memberships.length} joins and leaves`);
    })
    .catch((error) => console.error("Community posts error:", error));
}

// Make upvote/reaction marker caching non-blocking to improve startup time
setImmediate(() => {
  store
    .cache(upvotes, comments)
    .then(() => {
      log("store cached");
      // Clear arrays to free memory after caching is complete
      upvotes = null;
      comments = null;
    })
    .catch((err) => {
      log(
        `launch: An irrecoverable error during cache bootstrap occurred. "${err.stack}`,
      );
      exit(1);
    });
});

// NOTE: newest.recompute() is now scheduled earlier in the file, before store.posts()

// These operations should only run in the primary process
if (cluster.isPrimary && productionMode && env.POSTMARK_API_KEY) {
  email
    .syncSuppressions()
    .then(() => {
      log("Postmark suppressions synced successfully.");
    })
    .catch((error) => {
      log(`Error syncing Postmark suppressions: ${error.toString()}`);
    });
}
