/**
 * Browser client store lazy-loading & surgical invalidation tests:
 * - Cold session opens with metadata only and auto-requests ONLY the latest
 *   pending turn (never sweeps older history).
 * - Historical turns load stats independently on demand and cache per turn.
 * - Clicking a file requests detail immediately without waiting for stats and
 *   backfills exact counts into the shared summary.
 * - Switching sessions cancels queued and in-flight stats requests while
 *   keeping already-computed results cached for quick return.
 * - Refreshing after a new change preserves untouched historical turn stats
 *   and details, invalidating ONLY the affected turn/file.
 * - Stale stats responses whose file revision moved are discarded.
 * - Retryable 503 stats errors keep rows clickable and recover on retry.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  cancelSessionTurnStats,
  findLatestTurnWithChanges,
  getSessionFileChanges,
  refreshSessionFileChanges,
  requestTurnFileChangeStats,
  resetSessionFileChangesForTests,
  retainSessionFileChanges,
} from "./client.ts";
import { hasPendingTurnStats } from "./stats-status.ts";
import {
  fetchChangeDetail,
  getCachedChangeDetail,
  subscribeChangeDetailInvalidation,
} from "./detail-cache.ts";

const realFetch = globalThis.fetch;
test.afterEach(() => {
  globalThis.fetch = realFetch;
  resetSessionFileChangesForTests();
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 15));

function makeSummary(path, { status = "modified", statsStatus = "pending", added = null, removed = null, revision = "rev-1", flags = [], source = "captured" } = {}) {
  return { path, status, statsStatus, added, removed, revision, flags, source };
}

function makeList(turns, leafId = "leaf-1", store = {}) {
  return { version: 1, branch: "ok", leafId, source: "captured", turns, store };
}

function makeDetailBody(anchorEntryId, path, added, removed) {
  const name = path.split("/").pop();
  return {
    path,
    anchorEntryId,
    status: "modified",
    added,
    removed,
    flags: [],
    steps: [],
    turnFlags: [],
    source: "captured",
    fileDiff: { name, hunks: [] },
    before: { name, contents: "old\n" },
    after: { name },
    afterText: "new\n",
  };
}

test("cold multi-turn session requests metadata once and auto-requests ONLY the latest pending turn", async () => {
  const calls = [];
  const turns = Array.from({ length: 10 }, (_, idx) => ({
    anchorEntryId: `u${idx + 1}`,
    flags: [],
    revision: `turn-${idx + 1}`,
    changes: [makeSummary(`/repo/f${idx + 1}.ts`, { revision: `r-${idx + 1}` })],
  }));

  globalThis.fetch = async (url) => {
    const parsed = new URL(String(url), "http://local");
    calls.push({ path: parsed.pathname, params: Object.fromEntries(parsed.searchParams) });
    if (parsed.pathname.endsWith("/file-changes")) {
      return new Response(JSON.stringify(makeList(turns)), { status: 200 });
    }
    if (parsed.pathname.endsWith("/file-changes/stats")) {
      const anchor = parsed.searchParams.get("anchor");
      const n = Number(anchor.slice(1));
      return new Response(JSON.stringify({
        version: 1,
        anchorEntryId: anchor,
        leafId: "leaf-1",
        changes: [makeSummary(`/repo/f${n}.ts`, { statsStatus: "ready", added: n, removed: 1, revision: `r-${n}` })],
      }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${parsed.pathname}`);
  };

  refreshSessionFileChanges("s1");
  await flush();

  assert.equal(calls.length, 2, "only 1 metadata list + 1 latest-turn stats request");
  assert.equal(calls[0].path, "/api/sessions/s1/file-changes");
  assert.equal(calls[1].path, "/api/sessions/s1/file-changes/stats");
  assert.equal(calls[1].params.anchor, "u10");
  assert.equal(calls[1].params.priority, "latest");

  const entry = getSessionFileChanges("s1");
  assert.equal(entry.list.turns[9].changes[0].statsStatus, "ready");
  assert.equal(entry.list.turns[9].changes[0].added, 10);
  // Historical turns 1..9 remain pending (not unavailable, not 0).
  for (let i = 0; i < 9; i++) {
    assert.equal(entry.list.turns[i].changes[0].status, "modified");
    assert.equal(entry.list.turns[i].changes[0].statsStatus, "pending");
    assert.equal(entry.list.turns[i].changes[0].added, null);
  }

  // Requesting a single historical visible turn fetches ONLY that turn and caches it.
  await requestTurnFileChangeStats("s1", "u3", { leafId: "leaf-1", priority: "visible" });
  assert.equal(calls.length, 3);
  assert.equal(calls[2].params.anchor, "u3");
  assert.equal(calls[2].params.priority, "visible");
  assert.equal(getSessionFileChanges("s1").list.turns[2].changes[0].added, 3);

  // Repeated request for u3 hits cache with zero extra network calls.
  await requestTurnFileChangeStats("s1", "u3", { leafId: "leaf-1", priority: "visible" });
  assert.equal(calls.length, 3);
});

test("switching sessions cancels queued and in-flight stats requests while retaining completed cache", async () => {
  const gated = [];
  globalThis.fetch = (url, options) => new Promise((resolve, reject) => {
    const parsed = new URL(String(url), "http://local");
    const rec = {
      url: parsed.pathname + parsed.search,
      signal: options?.signal,
      aborted: false,
      resolve: (body, status = 200) => resolve(new Response(JSON.stringify(body), { status })),
    };
    options?.signal?.addEventListener("abort", () => {
      rec.aborted = true;
      reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    }, { once: true });
    gated.push(rec);
  });

  const releaseA = retainSessionFileChanges("sA");
  refreshSessionFileChanges("sA");
  await flush();
  assert.equal(gated.length, 1);

  const turns = [1, 2, 3, 4].map((n) => ({
    anchorEntryId: `u${n}`,
    flags: [],
    revision: `t${n}`,
    changes: [makeSummary(`/repo/f${n}.ts`, { revision: `r${n}` })],
  }));
  gated[0].resolve(makeList(turns));
  await flush();
  // Latest turn u4 started automatically (gated[1]).
  assert.equal(gated.length, 2);
  assert.match(gated[1].url, /anchor=u4/);
  // Finish u4 so it is cached.
  gated[1].resolve({
    version: 1,
    anchorEntryId: "u4",
    leafId: "leaf-1",
    changes: [makeSummary("/repo/f4.ts", { statsStatus: "ready", added: 4, removed: 2, revision: "r4" })],
  });
  await flush();

  // Trigger 3 visible historical turns: concurrency limit is 2, so u1 & u2 run, u3 queues.
  const p1 = requestTurnFileChangeStats("sA", "u1", { leafId: "leaf-1", priority: "visible" });
  const p2 = requestTurnFileChangeStats("sA", "u2", { leafId: "leaf-1", priority: "visible" });
  const p3 = requestTurnFileChangeStats("sA", "u3", { leafId: "leaf-1", priority: "visible" });
  await flush();
  assert.equal(gated.length, 4, "u1 and u2 are in flight, u3 is still queued locally");

  // User switches away from sA -> releaseA drops retain count to 0 -> cancels u1, u2, and queued u3.
  releaseA();
  await Promise.all([p1, p2, p3]);
  assert.equal(gated[2].aborted, true, "in-flight stats u1 aborted on session switch");
  assert.equal(gated[3].aborted, true, "in-flight stats u2 aborted on session switch");
  assert.equal(gated.length, 4, "queued stats u3 was dropped before ever sending a fetch");
  // Cached u4 remains intact!
  assert.equal(getSessionFileChanges("sA").list.turns[3].changes[0].statsStatus, "ready");
  assert.equal(getSessionFileChanges("sA").list.turns[3].changes[0].added, 4);
});

test("clicking a file fetches detail immediately without waiting for pending stats and backfills exact counts", async () => {
  const statsPending = [];
  globalThis.fetch = (url, options) => {
    const parsed = new URL(String(url), "http://local");
    if (parsed.pathname.endsWith("/file-changes")) {
      return Promise.resolve(new Response(JSON.stringify(makeList([
        { anchorEntryId: "u1", flags: [], revision: "t1", changes: [makeSummary("/repo/a.ts", { revision: "ra" })] },
        { anchorEntryId: "u2", flags: [], revision: "t2", changes: [makeSummary("/repo/b.ts", { revision: "rb" })] },
      ])), { status: 200 }));
    }
    if (parsed.pathname.endsWith("/file-changes/stats")) {
      // Hold stats forever until aborted/released to prove detail never waits on it.
      return new Promise((resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
        statsPending.push(resolve);
      });
    }
    if (parsed.pathname.endsWith("/file-changes/detail")) {
      return Promise.resolve(new Response(JSON.stringify(makeDetailBody("u1", "/repo/a.ts", 7, 3)), { status: 200 }));
    }
    throw new Error(`unexpected ${parsed.pathname}`);
  };

  refreshSessionFileChanges("s1");
  await flush();
  // u2 stats is still hanging, u1 stats was never requested yet.
  assert.equal(getSessionFileChanges("s1").list.turns[0].changes[0].statsStatus, "pending");

  // Click /repo/a.ts in u1 -> detail completes immediately and backfills card counts!
  const answer = await fetchChangeDetail({ sessionId: "s1", anchorEntryId: "u1", leafId: "leaf-1" }, "/repo/a.ts");
  assert.equal(answer.detail.added, 7);
  assert.equal(answer.detail.removed, 3);
  const u1Change = getSessionFileChanges("s1").list.turns[0].changes[0];
  assert.equal(u1Change.statsStatus, "ready");
  assert.equal(u1Change.added, 7);
  assert.equal(u1Change.removed, 3);
  cancelSessionTurnStats("s1");
});

test("refresh invalidates ONLY affected turn/file stats and details, preserving untouched historical turns", async () => {
  let version = 1;
  const statsCalls = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(String(url), "http://local");
    if (parsed.pathname.endsWith("/file-changes")) {
      const turns = version === 1
        ? [
          { anchorEntryId: "u1", flags: [], revision: "t1", changes: [makeSummary("/repo/old.ts", { revision: "old-v1" })] },
          { anchorEntryId: "u2", flags: [], revision: "t2-v1", changes: [makeSummary("/repo/new.ts", { revision: "new-v1" })] },
        ]
        : [
          // u1 is unchanged; u2 changed!
          { anchorEntryId: "u1", flags: [], revision: "t1", changes: [makeSummary("/repo/old.ts", { revision: "old-v1" })] },
          { anchorEntryId: "u2", flags: [], revision: "t2-v2", changes: [makeSummary("/repo/new.ts", { revision: "new-v2" })] },
        ];
      return new Response(JSON.stringify(makeList(turns)), { status: 200 });
    }
    if (parsed.pathname.endsWith("/file-changes/stats")) {
      const anchor = parsed.searchParams.get("anchor");
      statsCalls.push(`${anchor}@v${version}`);
      if (anchor === "u1") {
        return new Response(JSON.stringify({
          version: 1, anchorEntryId: "u1", leafId: "leaf-1",
          changes: [makeSummary("/repo/old.ts", { statsStatus: "ready", added: 5, removed: 2, revision: "old-v1" })],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        version: 1, anchorEntryId: "u2", leafId: "leaf-1",
        changes: [makeSummary("/repo/new.ts", { statsStatus: "ready", added: version === 1 ? 1 : 9, removed: 0, revision: `new-v${version}` })],
      }), { status: 200 });
    }
    if (parsed.pathname.endsWith("/file-changes/detail")) {
      const anchor = parsed.searchParams.get("anchor");
      const filePath = parsed.searchParams.get("path");
      return new Response(JSON.stringify(anchor === "u1" ? makeDetailBody(anchor, filePath, 5, 2) : makeDetailBody(anchor, filePath, version === 1 ? 1 : 9, 0)), { status: 200 });
    }
    throw new Error(`unexpected ${parsed.pathname}`);
  };

  refreshSessionFileChanges("s1");
  await flush();
  await requestTurnFileChangeStats("s1", "u1", { leafId: "leaf-1", priority: "visible" });
  await fetchChangeDetail({ sessionId: "s1", anchorEntryId: "u1", leafId: "leaf-1" }, "/repo/old.ts");
  await fetchChangeDetail({ sessionId: "s1", anchorEntryId: "u2", leafId: "leaf-1" }, "/repo/new.ts");

  const u1Notifications = [];
  const u2Notifications = [];
  const unsub1 = subscribeChangeDetailInvalidation("s1", (r) => u1Notifications.push(r), { anchorEntryId: "u1", path: "/repo/old.ts", leafId: "leaf-1" });
  const unsub2 = subscribeChangeDetailInvalidation("s1", (r) => u2Notifications.push(r), { anchorEntryId: "u2", path: "/repo/new.ts", leafId: "leaf-1" });

  // Now u2 changes while u1 stays untouched.
  version = 2;
  refreshSessionFileChanges("s1");
  await flush();

  // u1 stats stayed cached (never re-requested) and u1 detail stayed cached & un-notified!
  assert.deepEqual(statsCalls, ["u2@v1", "u1@v1", "u2@v2"]);
  assert.equal(getSessionFileChanges("s1").list.turns[0].changes[0].statsStatus, "ready");
  assert.equal(getSessionFileChanges("s1").list.turns[0].changes[0].added, 5);
  assert.ok(getCachedChangeDetail({ sessionId: "s1", anchorEntryId: "u1", leafId: "leaf-1" }, "/repo/old.ts"), "untouched historical detail stayed cached");
  assert.deepEqual(u1Notifications, [], "mounted viewer on untouched historical turn was not needlessly refreshed");

  // u2 stats updated to v2 and u2 detail was surgically invalidated & notified!
  assert.equal(getSessionFileChanges("s1").list.turns[1].changes[0].added, 9);
  assert.equal(getCachedChangeDetail({ sessionId: "s1", anchorEntryId: "u2", leafId: "leaf-1" }, "/repo/new.ts"), undefined);
  assert.deepEqual(u2Notifications, ["refresh"]);

  unsub1();
  unsub2();
});

test("stale stats response with outdated revision is ignored, and transient 503 failure is retryable", async () => {
  let failStats = true;
  let resolveStaleStats;
  let statsAttempt = 0;

  globalThis.fetch = (url) => {
    const parsed = new URL(String(url), "http://local");
    if (parsed.pathname.endsWith("/file-changes")) {
      return Promise.resolve(new Response(JSON.stringify(makeList([
        { anchorEntryId: "u1", flags: [], revision: "t1", changes: [makeSummary("/repo/a.ts", { revision: "rev-current" })] },
      ])), { status: 200 }));
    }
    if (parsed.pathname.endsWith("/file-changes/stats")) {
      statsAttempt += 1;
      if (statsAttempt === 1 && failStats) {
        return Promise.resolve(new Response(JSON.stringify({ error: "busy", retryable: true }), { status: 503 }));
      }
      if (statsAttempt === 2) {
        // Returns a stale revision that no longer matches rev-current.
        return new Promise((resolve) => { resolveStaleStats = resolve; });
      }
      return Promise.resolve(new Response(JSON.stringify({
        version: 1, anchorEntryId: "u1", leafId: "leaf-1",
        changes: [makeSummary("/repo/a.ts", { statsStatus: "ready", added: 11, removed: 4, revision: "rev-current" })],
      }), { status: 200 }));
    }
    throw new Error(`unexpected ${parsed.pathname}`);
  };

  refreshSessionFileChanges("s1");
  await flush();
  // Attempt 1 returned 503: turn marked error, file remains modified/pending (not unavailable, not 0).
  let entry = getSessionFileChanges("s1");
  assert.equal(entry.turnStatsStatus.u1, "error");
  assert.equal(entry.list.turns[0].changes[0].status, "modified");
  assert.equal(entry.list.turns[0].changes[0].statsStatus, "pending");
  assert.equal(entry.list.turns[0].changes[0].added, null);

  // Attempt 2 returns mismatched stale revision -> ignored rather than poisoning current state.
  failStats = false;
  const p2 = requestTurnFileChangeStats("s1", "u1", { leafId: "leaf-1", force: true });
  await flush();
  resolveStaleStats(new Response(JSON.stringify({
    version: 1, anchorEntryId: "u1", leafId: "leaf-1",
    changes: [makeSummary("/repo/a.ts", { statsStatus: "ready", added: 999, removed: 999, revision: "rev-stale" })],
  }), { status: 200 }));
  await p2;
  entry = getSessionFileChanges("s1");
  assert.equal(entry.list.turns[0].changes[0].added, null, "stale revision numbers never overwrite newer metadata");

  // Attempt 3 succeeds with matching revision.
  await requestTurnFileChangeStats("s1", "u1", { leafId: "leaf-1", force: true });
  entry = getSessionFileChanges("s1");
  assert.equal(entry.turnStatsStatus.u1, "ready");
  assert.equal(entry.list.turns[0].changes[0].added, 11);
  assert.equal(entry.list.turns[0].changes[0].removed, 4);
});

test("repeated metadata refreshes and session returns NEVER walk backwards into older pending turns once latest is ready", async () => {
  const statsAnchors = [];
  const turns = [
    { anchorEntryId: "u1", flags: [], revision: "t1", changes: [makeSummary("/repo/f1.ts", { revision: "r1" })] },
    { anchorEntryId: "u2", flags: [], revision: "t2", changes: [makeSummary("/repo/f2.ts", { revision: "r2" })] },
    { anchorEntryId: "u3", flags: [], revision: "t3", changes: [makeSummary("/repo/f3.ts", { revision: "r3" })] },
    // Trailing text-only turn without file changes: latest change turn is still u3.
    { anchorEntryId: "u4", flags: [], revision: "t4", changes: [] },
  ];

  globalThis.fetch = async (url) => {
    const parsed = new URL(String(url), "http://local");
    if (parsed.pathname.endsWith("/file-changes")) {
      return new Response(JSON.stringify(makeList(turns)), { status: 200 });
    }
    if (parsed.pathname.endsWith("/file-changes/stats")) {
      const anchor = parsed.searchParams.get("anchor");
      statsAnchors.push(anchor);
      const n = Number(anchor.slice(1));
      return new Response(JSON.stringify({
        version: 1,
        anchorEntryId: anchor,
        leafId: "leaf-1",
        changes: [makeSummary(`/repo/f${n}.ts`, { statsStatus: "ready", added: n, removed: 0, revision: `r${n}` })],
      }), { status: 200 });
    }
    throw new Error(`unexpected ${parsed.pathname}`);
  };

  let release = retainSessionFileChanges("s1");
  refreshSessionFileChanges("s1");
  await flush();
  assert.deepEqual(statsAnchors, ["u3"], "initial load requests ONLY the latest turn with changes (u3)");

  // Repeated metadata refreshes while u3 is already ready must NEVER trigger u2 or u1!
  for (let i = 0; i < 4; i++) {
    refreshSessionFileChanges("s1");
    await flush();
  }
  assert.deepEqual(statsAnchors, ["u3"], "repeated refreshes do not walk backwards to older pending turns");

  // Switching away and returning to s1 must also NOT trigger u2 or u1!
  release();
  release = retainSessionFileChanges("s1");
  const entry = getSessionFileChanges("s1");
  const latest = findLatestTurnWithChanges(entry.list.turns);
  assert.equal(latest.anchorEntryId, "u3");
  assert.equal(hasPendingTurnStats(latest.changes), false);
  assert.equal(entry.list.turns[0].changes[0].statsStatus, "pending");
  assert.equal(entry.list.turns[1].changes[0].statsStatus, "pending");
  assert.deepEqual(statsAnchors, ["u3"]);
  release();
});

test("when the latest change turn has only unavailable stats (e.g. binary), older pending turns are NOT auto-requested", async () => {
  const statsAnchors = [];
  const turns = [
    { anchorEntryId: "u1", flags: [], revision: "t1", changes: [makeSummary("/repo/old.ts", { revision: "r1" })] },
    { anchorEntryId: "u2", flags: [], revision: "t2", changes: [makeSummary("/repo/logo.png", { status: "binary", statsStatus: "unavailable", revision: "r2" })] },
  ];
  globalThis.fetch = async (url) => {
    const parsed = new URL(String(url), "http://local");
    if (parsed.pathname.endsWith("/file-changes")) {
      return new Response(JSON.stringify(makeList(turns)), { status: 200 });
    }
    if (parsed.pathname.endsWith("/file-changes/stats")) {
      statsAnchors.push(parsed.searchParams.get("anchor"));
      return new Response(JSON.stringify({ version: 1, anchorEntryId: "u1", leafId: "leaf-1", changes: [] }), { status: 200 });
    }
    throw new Error(`unexpected ${parsed.pathname}`);
  };

  refreshSessionFileChanges("s-bin");
  await flush();
  assert.deepEqual(statsAnchors, [], "binary latest turn must not cause fallback stats requests for u1");
});
