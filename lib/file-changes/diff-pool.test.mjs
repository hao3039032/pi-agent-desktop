/**
 * Real worker_threads pool & diff-core parity tests:
 * - Count-only vs full-detail parity across CRLF, EOF, adds/deletes, renames,
 *   reverts, limits, and legacy patches (zero FileDiffMetadata constructed in count path).
 * - Main-thread event loop heartbeat stays responsive under heavy worker load.
 * - Strict priority preemption (DETAIL beats queued STATS), bounded queue with
 *   detail eviction, singleflight deduplication + priority promotion.
 * - AbortSignal cancellation of queued jobs (without wasting worker time) and
 *   reference-counted shared waiters.
 * - Hard wall-clock timeout termination + worker crash recovery + retryability
 *   without poisoning caches.
 * - Content-hash + compare-version caching and automatic invalidation on blob removal.
 */
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createJiti } from "jiti";
import {
  countLegacyPatchLines,
  countNetDiff,
  parseFullNetDiff,
  parseLegacyPatchDetail,
} from "./diff-core.mjs";
import { createStoreWriter } from "./writer.mjs";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const {
  DIFF_PRIORITY_STATS_LATEST,
  DIFF_PRIORITY_STATS_VISIBLE,
  FileChangesPoolError,
  createFileChangesDiffPool,
} = await jiti.import("./diff-pool.ts");
const { computeTurnChangeDetailAsync, computeTurnChangeStats, listSessionChanges } = await jiti.import("./turn-changes.ts");

const hangFixturePath = fileURLToPath(new URL("./diff-pool-hang.fixture.mjs", import.meta.url));

test("countNetDiff matches parseFullNetDiff across EOL, EOF, adds/deletes, multi-hunk edits, and limits", () => {
  const cases = [
    ["", ""],
    ["", "single"],
    ["", "single\n"],
    ["", "a\r\nb\r\n"],
    ["", "a\r\nb"],
    ["", "\n"],
    ["", "\r\n"],
    ["single", ""],
    ["single\n", ""],
    ["a\r\nb\r\n", ""],
    ["one\ntwo\n", "one\r\ntwo\r\n"],
    ["one\n", "one"],
    ["one\r\n", "one"],
    ["one\r\n", "one\n"],
    ["one\rtwo\n", "one\rtwo\r\n"],
    ["a\nb\nc\n", "a\nB\nc\nd\n"],
    ["a\nb\nc", "a\nb\nc\n"],
    ["\n\n", "\n"],
    ["same\n", "same\n"],
    ["a\nb\nc\nd\ne\n", "x\nb\nc\ny\nz\ne\n"],
    ["hello\nworld", "hello\r\nworld"],
    ["hello\nworld", "hello\r\nworld\r\n"],
  ];

  for (const [before, after] of cases) {
    const counted = countNetDiff(before, after);
    const parsed = parseFullNetDiff("sample.txt", before, after);
    assert.equal(counted.ok, parsed.ok, `ok parity for ${JSON.stringify([before, after])}`);
    assert.equal(counted.lineEndingsNormalized, parsed.lineEndingsNormalized);
    assert.equal(counted.added, parsed.added, `added parity for ${JSON.stringify([before, after])}`);
    assert.equal(counted.removed, parsed.removed, `removed parity for ${JSON.stringify([before, after])}`);
    assert.equal("fileDiff" in counted, false, "count-only path never constructs FileDiffMetadata");
  }

  // Exact +/- is not file line-count delta (1 line replaced = +1/-1, delta 0).
  const replaced = countNetDiff("a\nb\nc\n", "a\nX\nc\n");
  assert.deepEqual(replaced, { ok: true, added: 1, removed: 1, lineEndingsNormalized: false });

  // Input limits fail identically in both count and detail paths.
  const hugeLine = "x".repeat(20_000);
  const limitedCount = countNetDiff(hugeLine, "y".repeat(20_000));
  const limitedParse = parseFullNetDiff("huge.txt", hugeLine, "y".repeat(20_000));
  assert.deepEqual([limitedCount.ok, limitedCount.flag], [false, "diff-too-complex"]);
  assert.deepEqual([limitedParse.ok, limitedParse.flag], [false, "diff-too-complex"]);
});

test("countLegacyPatchLines matches parseLegacyPatchDetail across unified patch shapes", () => {
  const patches = [
    "diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1,3 +1,4 @@\n a\n-b\n+B\n+C\n c\n",
    "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1,1 +1,1 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n",
    "diff --git a/add.txt b/add.txt\n--- /dev/null\n+++ b/add.txt\n@@ -0,0 +1,2 @@\n+--- not a header\n++++ also content\n",
    "diff --git a/del.txt b/del.txt\n--- a/del.txt\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-one\n-two\n",
    // Multi-hunk + concatenated multi-patch edit turn
    "diff --git a/m.txt b/m.txt\n--- a/m.txt\n+++ b/m.txt\n@@ -1,2 +1,2 @@\n-a\n+A\n b\n@@ -10 +10,3 @@\n c\n+d\n+e\n"
      + "diff --git a/m.txt b/m.txt\n--- a/m.txt\n+++ b/m.txt\n@@ -20,2 +22,1 @@\n-gone\n keep\n",
  ];
  for (const patch of patches) {
    const counted = countLegacyPatchLines(patch);
    const parsed = parseLegacyPatchDetail(patch, false);
    assert.deepEqual(counted, { added: parsed.added, removed: parsed.removed });
  }
});

test("main thread event loop heartbeat stays responsive while worker threads compute heavy 62k-line diffs", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "fc-pool-heartbeat-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  const writer = createStoreWriter(agentDir);

  const lines = Array.from({ length: 62_220 }, (_, i) => `  m_Object_${String(i).padStart(6, "0")}: ${i % 17}`);
  const before = lines.join("\n") + "\n";
  const changed = [...lines];
  changed.splice(31_110, 0, ...Array.from({ length: 185 }, (_, i) => `  m_NewObject_${i}: 1`));
  const afterEol = changed.join("\r\n") + "\r\n";
  const afterRewrite = lines.map((_, i) => `other_${i}: replaced`).join("\n") + "\n";

  const bBefore = writer.writeBlob(Buffer.from(before));
  const bAfterEol = writer.writeBlob(Buffer.from(afterEol));
  const bAfterRewrite = writer.writeBlob(Buffer.from(afterRewrite));

  const pool = createFileChangesDiffPool({ maxWorkers: 2, statsTimeoutMs: 4_000, detailTimeoutMs: 5_000 });
  t.after(() => pool.shutdown());

  // Warm the worker thread first so module load jitter is separate from diff CPU load.
  await pool.computeCapturedStats({
    agentDir,
    status: "modified",
    beforeHash: writer.writeBlob(Buffer.from("warm1\n")).hash,
    afterHash: writer.writeBlob(Buffer.from("warm2\n")).hash,
  });

  // Measure event-loop heartbeat ticks every 10ms while 4 heavy 62k-line jobs run in workers.
  let maxLagMs = 0;
  let ticks = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    const lag = now - last - 10;
    if (lag > maxLagMs) maxLagMs = lag;
    last = now;
    ticks += 1;
  }, 10);

  try {
    const [eolStats, rewriteStats, eolDetail, rewriteDetail] = await Promise.all([
      pool.computeCapturedStats({ agentDir, status: "modified", beforeHash: bBefore.hash, afterHash: bAfterEol.hash }),
      pool.computeCapturedStats({ agentDir, status: "modified", beforeHash: bBefore.hash, afterHash: bAfterRewrite.hash }),
      pool.computeCapturedDetail({ agentDir, name: "GameUIView.prefab", status: "modified", mode: "diff", beforeHash: bBefore.hash, afterHash: bAfterEol.hash }),
      pool.computeCapturedDetail({ agentDir, name: "Rewrite.prefab", status: "modified", mode: "diff", beforeHash: bBefore.hash, afterHash: bAfterRewrite.hash }),
    ]);

    assert.equal(eolStats.status, "modified");
    assert.equal(eolStats.statsStatus, "ready");
    assert.deepEqual([eolStats.added, eolStats.removed], [185, 0]);
    assert.ok(eolStats.flags.includes("line-endings-normalized"));

    assert.equal(eolDetail.status, "modified");
    assert.deepEqual([eolDetail.added, eolDetail.removed], [185, 0]);
    assert.ok(eolDetail.fileDiff);
    assert.equal(eolDetail.beforeText, before, "original LF bytes preserved");
    assert.equal(eolDetail.afterText, afterEol, "original CRLF bytes preserved");

    assert.equal(rewriteStats.status, "unavailable");
    assert.equal(rewriteStats.statsStatus, "unavailable");
    assert.ok(rewriteStats.flags.includes("diff-too-complex"));

    assert.equal(rewriteDetail.status, "unavailable");
    assert.ok(rewriteDetail.flags.includes("diff-too-complex"));
    assert.equal(rewriteDetail.fileDiff, undefined);
    assert.equal(rewriteDetail.beforeText, before);
    assert.equal(rewriteDetail.afterText, afterRewrite);

    assert.ok(ticks >= 5, `event loop continued ticking during heavy worker load (${ticks} ticks)`);
    assert.ok(maxLagMs < 150, `main thread heartbeat stayed responsive (max lag ${maxLagMs.toFixed(1)}ms)`);
  } finally {
    clearInterval(timer);
  }
});

test("detail preempts queued stats, queue is bounded with detail eviction, and queued cancellation drops unstarted work", async (t) => {
  const pool = createFileChangesDiffPool({
    maxWorkers: 1,
    maxQueueSize: 2,
    statsTimeoutMs: 2_000,
    detailTimeoutMs: 2_000,
    workerPath: hangFixturePath,
  });
  t.after(() => pool.shutdown());

  const order = [];
  // 1. Occupy the single worker with a slow running stats job.
  const running = pool.computeCapturedStats(
    { status: "modified", beforeText: "__DELAY__:120:running", afterText: "1" },
    { priority: DIFF_PRIORITY_STATS_VISIBLE },
  ).then(() => order.push("running"));

  // 2. Fill the 2-slot queue with visible stats jobs.
  const q1Abort = new AbortController();
  const q1 = pool.computeCapturedStats(
    { status: "modified", beforeText: "__DELAY__:20:q1", afterText: "2" },
    { priority: DIFF_PRIORITY_STATS_VISIBLE, signal: q1Abort.signal },
  );
  const q2 = pool.computeCapturedStats(
    { status: "modified", beforeText: "__DELAY__:20:q2", afterText: "3" },
    { priority: DIFF_PRIORITY_STATS_VISIBLE },
  ).then(() => order.push("q2"));

  // 3. A third stats job is rejected immediately because the bounded queue is full.
  await assert.rejects(
    pool.computeCapturedStats(
      { status: "modified", beforeText: "__DELAY__:20:q3", afterText: "4" },
      { priority: DIFF_PRIORITY_STATS_VISIBLE },
    ),
    (err) => err instanceof FileChangesPoolError && err.code === "queue-full" && err.retryable === true,
  );

  // 4. Cancel q1 while still queued -> removed before touching any worker.
  q1Abort.abort();
  await assert.rejects(q1, { name: "AbortError" });
  assert.equal(pool.getDiagnostics().cancelledQueuedCount, 1);

  // Refill queue to 2 slots (q2 + q4), then submit DETAIL: DETAIL evicts lowest-priority stats (q4) and preempts q2!
  const q4 = pool.computeCapturedStats(
    { status: "modified", beforeText: "__DELAY__:20:q4", afterText: "5" },
    { priority: DIFF_PRIORITY_STATS_VISIBLE },
  );
  const detail = pool.computeCapturedDetail({
    name: "urgent.ts",
    status: "modified",
    mode: "diff",
    beforeText: "__DELAY__:20:urgent",
    afterText: "urgent-after",
  }).then((res) => {
    order.push("detail");
    return res;
  });

  await assert.rejects(q4, (err) => err instanceof FileChangesPoolError && err.code === "queue-full" && err.retryable === true);
  await Promise.all([running, detail, q2]);
  assert.deepEqual(order, ["running", "detail", "q2"], "detail preempted queued stats once worker slot opened");
});

test("singleflight deduplicates concurrent requests, promotes priority, and shares waiters safely across abort", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "fc-pool-sf-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  const writer = createStoreWriter(agentDir);
  const b1 = writer.writeBlob(Buffer.from("a\n"));
  const b2 = writer.writeBlob(Buffer.from("b\n"));

  const pool = createFileChangesDiffPool({
    maxWorkers: 1,
    maxQueueSize: 8,
    workerPath: hangFixturePath,
  });
  t.after(() => pool.shutdown());

  // Block the single worker so following requests stay queued.
  const blocker = pool.computeCapturedStats({
    status: "modified",
    beforeText: "__DELAY__:80:block",
    afterText: "1",
  });

  const order = [];
  const other = pool.computeCapturedStats(
    { status: "modified", beforeText: "__DELAY__:20:other", afterText: "2" },
    { priority: DIFF_PRIORITY_STATS_VISIBLE },
  ).then(() => order.push("other"));

  // Enqueue a keyed job at VISIBLE priority, then join with LATEST priority + another waiter that aborts.
  const abortOne = new AbortController();
  const shared1 = pool.computeCapturedStats(
    { agentDir, status: "modified", beforeHash: b1.hash, afterHash: b2.hash },
    { priority: DIFF_PRIORITY_STATS_VISIBLE, signal: abortOne.signal },
  );
  const shared2 = pool.computeCapturedStats(
    { agentDir, status: "modified", beforeHash: b1.hash, afterHash: b2.hash },
    { priority: DIFF_PRIORITY_STATS_LATEST },
  ).then((res) => {
    order.push("shared");
    return res;
  });

  // Aborting waiter 1 must not cancel waiter 2.
  abortOne.abort();
  await assert.rejects(shared1, { name: "AbortError" });
  const [res] = await Promise.all([shared2, other, blocker]);
  assert.equal(res.statsStatus, "ready");
  assert.deepEqual(order, ["shared", "other"], "LATEST priority promoted the deduplicated queued job ahead of VISIBLE");

  // Repeated request hits hash cache without invoking worker again.
  const completedBefore = pool.getDiagnostics().completedCount;
  const cached = await pool.computeCapturedStats({
    agentDir,
    status: "modified",
    beforeHash: b1.hash,
    afterHash: b2.hash,
  });
  assert.equal(cached.statsStatus, "ready");
  assert.equal(pool.getDiagnostics().completedCount, completedBefore, "hash cache avoided re-running worker");
});

test("hard timeout terminates wedged worker, crash recovers automatically, and transient failures are retryable & uncached", async (t) => {
  const pool = createFileChangesDiffPool({
    maxWorkers: 1,
    statsTimeoutMs: 120,
    detailTimeoutMs: 120,
    workerPath: hangFixturePath,
  });
  t.after(() => pool.shutdown());

  // 1. Wedged worker hits hard timeout, gets terminated, and rejects with retryable error.
  await assert.rejects(
    pool.computeCapturedStats({ status: "modified", beforeText: "__HANG__", afterText: "x" }),
    (err) => err instanceof FileChangesPoolError && err.code === "worker-timeout" && err.retryable === true,
  );
  // Pool spawns a fresh worker for the next request.
  const afterTimeout = await pool.computeCapturedStats({ status: "modified", beforeText: "ok", afterText: "ok2" });
  assert.deepEqual([afterTimeout.statsStatus, afterTimeout.added, afterTimeout.removed], ["ready", 2, 1]);

  // 2. Worker crash rejects with retryable worker-crashed and recovers on retry.
  await assert.rejects(
    pool.computeCapturedStats({ status: "modified", beforeText: "__CRASH__", afterText: "x" }),
    (err) => err instanceof FileChangesPoolError && err.code === "worker-crashed" && err.retryable === true,
  );
  const afterCrash = await pool.computeCapturedStats({ status: "modified", beforeText: "ok", afterText: "ok2" });
  assert.deepEqual([afterCrash.statsStatus, afterCrash.added, afterCrash.removed], ["ready", 2, 1]);
});

test("worker stats & detail agree on rename, pure rename, revert (A->B->A), fork inheritance, and blob expiration cache invalidation", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "fc-pool-semantics-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  const writer = createStoreWriter(agentDir);
  const pool = createFileChangesDiffPool({ maxWorkers: 2 });
  t.after(() => pool.shutdown());

  const blob = (content) => ({ state: "captured", ...writer.writeBlob(Buffer.from(content)) });
  const a1 = blob("one\ntwo\nthree\n");
  const a2 = blob("one\nTWO\nthree\n");
  const renamedNew = blob("one\nTWO\nthree\nfour\n");

  const entries = [
    { id: "u1", type: "message", parentId: null, message: { role: "user", content: "turn 1" } },
    { id: "a1", type: "message", parentId: "u1", message: { role: "assistant", content: [], stopReason: "stop" } },
    { id: "u2", type: "message", parentId: "a1", message: { role: "user", content: "turn 2" } },
    { id: "a2", type: "message", parentId: "u2", message: { role: "assistant", content: [], stopReason: "stop" } },
  ];
  const fileRevert = join(root, "revert.txt");
  const fileRenamed = join(root, "new-name.txt");
  const fileOldName = join(root, "old-name.txt");
  const filePureMove = join(root, "moved-only.txt");

  writer.saveSession({
    v: 1, sessionId: "parent", cwd: root, updatedAt: 1, runs: {},
    records: [
      // Turn 1 (inherited by fork): A -> B -> A revert + rename with content edit
      { v: 1, id: "r1", sessionId: "parent", runId: "run1", cwd: root, path: fileRevert, anchorEntryId: "u1", assistantEntryId: "a1", resultEntryId: null, toolCallId: "c1", toolName: "edit", kind: "tool", before: a1, after: a2, time: 1 },
      { v: 1, id: "r2", sessionId: "parent", runId: "run1", cwd: root, path: fileRevert, anchorEntryId: "u1", assistantEntryId: "a1", resultEntryId: null, toolCallId: "c2", toolName: "edit", kind: "tool", before: a2, after: a1, time: 2 },
      { v: 1, id: "r3", sessionId: "parent", runId: "run1", cwd: root, path: fileRenamed, renamedFrom: fileOldName, anchorEntryId: "u1", assistantEntryId: "a1", resultEntryId: null, toolCallId: "c3", toolName: "apply_patch", kind: "tool", before: a1, after: renamedNew, time: 3 },
    ],
  });
  writer.saveSession({
    v: 1, sessionId: "fork", cwd: root, updatedAt: 2, runs: {},
    records: [
      { v: 1, id: "r4", sessionId: "fork", runId: "run2", cwd: root, path: filePureMove, renamedFrom: join(root, "orig.txt"), anchorEntryId: "u2", assistantEntryId: "a2", resultEntryId: null, toolCallId: "c4", toolName: "apply_patch", kind: "tool", before: a1, after: a1, time: 4 },
    ],
  });

  let hostReads = 0;
  const source = {
    sessionId: "fork",
    entries,
    leafId: "a2",
    cwd: root,
    agentDir,
    records: [
      { sessionId: "fork", file: writer.loadSession("fork") },
      { sessionId: "parent", file: writer.loadSession("parent") },
    ],
    readText: () => { hostReads += 1; throw new Error("host readText must not be called when agentDir is set"); },
  };

  // Metadata list: zero blob reads, preserves rename + unchanged + pending.
  const list = listSessionChanges(source);
  assert.equal(hostReads, 0);
  assert.equal(list.turns.length, 2);
  const u1Map = new Map(list.turns[0].changes.map((c) => [c.path, c]));
  assert.equal(u1Map.get(fileRevert).status, "unchanged");
  assert.equal(u1Map.get(fileRenamed).status, "renamed");
  assert.equal(u1Map.get(fileRenamed).renamedFrom, fileOldName);
  assert.equal(u1Map.get(fileRenamed).statsStatus, "pending");

  // Stats & Detail for inherited turn u1 agree exactly.
  const u1Stats = await computeTurnChangeStats(source, "u1", { pool });
  const u1StatsMap = new Map(u1Stats.changes.map((c) => [c.path, c]));
  assert.deepEqual([u1StatsMap.get(fileRevert).status, u1StatsMap.get(fileRevert).statsStatus, u1StatsMap.get(fileRevert).added, u1StatsMap.get(fileRevert).removed], ["unchanged", "ready", 0, 0]);
  assert.deepEqual([u1StatsMap.get(fileRenamed).status, u1StatsMap.get(fileRenamed).statsStatus, u1StatsMap.get(fileRenamed).added, u1StatsMap.get(fileRenamed).removed], ["renamed", "ready", 2, 1]);

  const detailRenamed = await computeTurnChangeDetailAsync(source, "u1", fileRenamed, { pool });
  assert.equal(detailRenamed.status, "renamed");
  assert.equal(detailRenamed.renamedFrom, fileOldName);
  assert.equal(detailRenamed.added, u1StatsMap.get(fileRenamed).added);
  assert.equal(detailRenamed.removed, u1StatsMap.get(fileRenamed).removed);

  // Pure rename (identical hash): ready 0/0 without needing full diff.
  const u2Stats = await computeTurnChangeStats(source, "u2", { pool });
  assert.deepEqual([u2Stats.changes[0].status, u2Stats.changes[0].statsStatus, u2Stats.changes[0].added, u2Stats.changes[0].removed], ["renamed", "ready", 0, 0]);
  assert.equal(hostReads, 0, "all blob reads occurred off the main thread in the worker");

  // External deletion of blob invalidates stats cache and surfaces snapshot-expired.
  writer.deleteBlob(a1.hash);
  const u2Expired = await computeTurnChangeStats(source, "u2", { pool });
  assert.equal(u2Expired.changes[0].status, "unavailable");
  assert.equal(u2Expired.changes[0].statsStatus, "unavailable");
  assert.deepEqual(u2Expired.changes[0].flags, ["snapshot-expired"]);
});

test("synchronous worker spawn failure settles cleanly with zero orphaned jobs and retries once worker exists", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "fc-pool-missing-worker-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  const writer = createStoreWriter(agentDir);
  const b1 = writer.writeBlob(Buffer.from("old\n"));
  const b2 = writer.writeBlob(Buffer.from("new\n"));

  const missingWorkerPath = join(root, "late-worker.mjs");
  const pool = createFileChangesDiffPool({
    maxWorkers: 1,
    maxQueueSize: 4,
    workerPath: missingWorkerPath,
  });
  t.after(() => pool.shutdown());

  // First call fails synchronously inside spawnWorker because the file does not exist yet.
  await assert.rejects(
    pool.computeCapturedStats({ agentDir, status: "modified", beforeHash: b1.hash, afterHash: b2.hash }),
    (err) => err instanceof FileChangesPoolError && err.code === "worker-crashed" && err.retryable === true,
  );
  assert.deepEqual(
    {
      activeWorkers: pool.getDiagnostics().activeWorkers,
      queuedCount: pool.getDiagnostics().queuedCount,
      inflightCount: pool.getDiagnostics().inflightCount,
    },
    { activeWorkers: 0, queuedCount: 0, inflightCount: 0 },
    "no orphaned job or inflight key remains after synchronous spawn failure",
  );

  // Also verify synchronous postMessage failure (non-cloneable payload) settles cleanly with no orphan.
  copyFileSync(hangFixturePath, missingWorkerPath);
  await assert.rejects(
    pool.computeCapturedStats({
      status: "modified",
      // Functions cannot be structured-cloned by postMessage -> throws synchronously.
      beforeText: (() => "not-cloneable"),
      afterText: "x",
    }),
    (err) => err instanceof FileChangesPoolError && err.code === "worker-crashed" && err.retryable === true,
  );
  assert.equal(pool.getDiagnostics().inflightCount, 0);
  assert.equal(pool.getDiagnostics().queuedCount, 0);

  // Same content key that failed earlier now retries and succeeds cleanly on the same pool!
  const recovered = await pool.computeCapturedStats({ agentDir, status: "modified", beforeHash: b1.hash, afterHash: b2.hash });
  assert.deepEqual([recovered.statsStatus, recovered.added, recovered.removed], ["ready", 2, 1]);
});

test("terminating a timed-out worker waits for physical exit before freeing its slot, keeping activeWorkers bounded", async (t) => {
  const pool = createFileChangesDiffPool({
    maxWorkers: 1,
    maxQueueSize: 4,
    statsTimeoutMs: 80,
    workerPath: hangFixturePath,
  });
  t.after(() => pool.shutdown());

  const hang = pool.computeCapturedStats({ status: "modified", beforeText: "__HANG__", afterText: "1" });
  const next = pool.computeCapturedStats({ status: "modified", beforeText: "ok", afterText: "2" });

  await assert.rejects(
    hang,
    (err) => err instanceof FileChangesPoolError && err.code === "worker-timeout" && err.retryable === true,
  );
  // Immediately after timeout rejection, the replacement has NOT exceeded maxWorkers=1.
  assert.ok(pool.getDiagnostics().activeWorkers <= 1, `activeWorkers stayed <= maxWorkers (${pool.getDiagnostics().activeWorkers})`);
  const res = await next;
  assert.equal(res.statsStatus, "ready");
  assert.ok(pool.getDiagnostics().activeWorkers <= 1);
});

test("large turn (>64 changed files) streams through bounded submission without hitting queue-full", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "fc-pool-large-turn-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  const writer = createStoreWriter(agentDir);

  const FILE_COUNT = 80;
  const records = [];
  for (let i = 0; i < FILE_COUNT; i++) {
    const before = { state: "captured", ...writer.writeBlob(Buffer.from(`base ${i}\n`)) };
    const after = { state: "captured", ...writer.writeBlob(Buffer.from(`base ${i}\nadded ${i}\n`)) };
    records.push({
      v: 1, id: `r-${i}`, sessionId: "s-large", runId: "run1", cwd: root,
      path: join(root, `file-${i}.txt`), anchorEntryId: "u1", assistantEntryId: "a1", resultEntryId: null,
      toolCallId: `c-${i}`, toolName: "edit", kind: "tool", before, after, time: i + 1,
    });
  }
  writer.saveSession({ v: 1, sessionId: "s-large", cwd: root, updatedAt: 1, runs: {}, records });
  const entries = [
    { id: "u1", type: "message", parentId: null, message: { role: "user", content: "bulk refactor" } },
    { id: "a1", type: "message", parentId: "u1", message: { role: "assistant", content: [], stopReason: "stop" } },
  ];
  const source = {
    sessionId: "s-large",
    entries,
    leafId: "a1",
    cwd: root,
    agentDir,
    records: [{ sessionId: "s-large", file: writer.loadSession("s-large") }],
    readText: () => { throw new Error("host readText must not run"); },
  };

  // Even with a tight queue (12 slots << 80 files), bounded producer submission completes all 80 cleanly.
  const pool = createFileChangesDiffPool({ maxWorkers: 2, maxQueueSize: 12 });
  t.after(() => pool.shutdown());

  const stats = await computeTurnChangeStats(source, "u1", { pool });
  assert.equal(stats.incomplete, undefined, "large turn must not spill into retryable queue-full");
  assert.equal(stats.changes.length, FILE_COUNT);
  assert.ok(stats.changes.every((c) => c.statsStatus === "ready" && c.added === 1 && c.removed === 0));
});
