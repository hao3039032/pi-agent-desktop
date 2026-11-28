/**
 * The session lock across processes, where the capture and the collector
 * actually meet: a real second `node` runs the capture (lock-process.fixture.mjs)
 * while this process plays the host's collector, or another real process holds
 * the lock the way the collector does. Pinned here, in the order the parent
 * asked for: the collector's lock and a run's lease publish exclude each
 * other (a run that starts while the lock is held publishes only after the
 * release, reading the sidecar under the same lock); a run that published
 * first is seen by the collector and not deleted; a lease carries its run's
 * token and ends with it.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";
import { createStoreWriter } from "./writer.mjs";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const { maintainFileChangesStore } = await jiti.import("./store.ts");

const fixture = new URL("./lock-process.fixture.mjs", import.meta.url).pathname;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "file-changes-process-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const writer = createStoreWriter(agentDir);
  /** A sidecar with one record over one blob, the blob's mtime moved past the write grace so the quota may collect it. */
  const recordedSession = (sessionId, extra = {}) => {
    const blob = writer.writeBlob(Buffer.from("before\nafter\n"));
    const past = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(join(writer.root, "blobs", blob.hash.slice(0, 2), blob.hash), past, past);
    writer.saveSession({
      v: 1, sessionId, cwd, updatedAt: 1, runs: {}, records: [{
        v: 1, id: "r1", sessionId, runId: "run-0", cwd, path: join(cwd, "a.txt"), anchorEntryId: "u1", assistantEntryId: "a1", resultEntryId: "t1",
        toolCallId: "c1", toolName: "edit", kind: "tool", before: { state: "absent" }, after: { state: "captured", hash: blob.hash, size: blob.size }, time: 1,
      }], ...extra,
    });
    return blob;
  };
  return { root, agentDir, cwd, writer, recordedSession };
}

/**
 * Spawns the fixture as a real ChildProcess and returns its stdout events as
 * parsed JSON lines. `exited` settles on exit, a spawn error or the pipes
 * closing (with stderr kept); `waitFor` rejects the moment the process is
 * gone, and at its deadline. The caller registers `t.after(child.kill...)`
 * right after the spawn, so a failing assertion never leaves a fixture
 * waiting on stdin.
 */
function spawn(t, role, ...args) {
  const child = execFile(process.execPath, [fixture, role, ...args.map(String)], { cwd: process.cwd() });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.stdin.end(); } catch { /* already closed */ }
      child.kill();
    }
  });
  const events = [];
  let buffer = "";
  let stderr = "";
  child.stdout?.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line.startsWith("{")) events.push(JSON.parse(line));
    }
  });
  child.stderr?.on("data", (chunk) => { stderr += chunk; });
  let spawnError = null;
  const exited = new Promise((resolve) => {
    child.once("error", (error) => { spawnError = error; resolve({ code: null, signal: null, error }); });
    child.once("close", (code, signal) => resolve({ code, signal, error: spawnError }));
  });
  const describe = () => `exit ${spawnError ? spawnError.message : ""} stderr: ${stderr.trim()} events: ${JSON.stringify(events)}`;
  const waitFor = async (predicate, label) => {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const found = events.find(predicate);
      if (found) return found;
      const state = await Promise.race([exited, sleep(5).then(() => null)]);
      // The last lines and the close arrive together: what was printed before the exit still counts.
      const late = events.find(predicate);
      if (late) return late;
      if (state) throw new Error(`the other process is gone before reporting ${label} (${state.error ? state.error.message : `${state.code ?? state.signal}`}): ${describe()}`);
      if (Date.now() > deadline) throw new Error(`the other process never reported ${label}: ${describe()}`);
    }
  };
  return { child, events, waitFor, exited, describe };
}

test("the collector's lock and a run's lease publish exclude each other: the run publishes after the release, reading the sidecar under the same lock", async (t) => {
  const { agentDir, cwd, writer, recordedSession } = setup(t);
  // A fork whose source is gone: the sidecar already carries the host's parent link.
  recordedSession("s1", { parentSessionId: "source-1" });
  // Another process holds the session's lock the way the collector does (under it: lease re-check, then unlink).
  const collector = spawn(t, "hold", agentDir, 700);
  await collector.waitFor((event) => event.event === "held", "held");
  // A new run starts while the lock is held.
  const run = spawn(t, "run", agentDir, cwd, "s1");
  const started = await run.waitFor((event) => event.event === "run", "run");
  assert.equal(started.skipped, false, "the run was not skipped: it got the lock within its start's wait");
  assert.equal(started.published, true, "its lease is published");
  assert.ok(started.waitedMs >= 400, `it waited for the collector's lock before reading and publishing (${started.waitedMs} ms)`);
  assert.equal(started.loaded, true);
  assert.equal(started.lease, started.runId, "the lease carries the run's token");
  assert.equal(started.parent, "source-1", "the sidecar's state was read under the same lock: the host's parent link is in memory");
  assert.equal(started.records, 1);
  assert.equal(writer.readLease("s1").token, started.runId);
  const released = await collector.waitFor((event) => event.event === "released", "released");
  assert.equal(released.compromised, 0, "the holder released its own lock, uncompromised");
  // The run settles: its end releases its own lease.
  run.child.stdin.write("settle\n");
  const settled = await run.waitFor((event) => event.event === "settled", "settled");
  assert.equal(settled.lease, null, "the run's lease ended with the run");
  assert.deepEqual(await run.exited.then((state) => [state.code, state.error]), [0, null], run.describe());
  assert.deepEqual(await collector.exited.then((state) => [state.code, state.error]), [0, null], collector.describe());
});

test("a run that published its lease is seen by the collector: its sidecar is kept while the lease beats and goes once the run settled", async (t) => {
  const { agentDir, cwd, writer, recordedSession } = setup(t);
  const blob = recordedSession("s1");
  const run = spawn(t, "run", agentDir, cwd, "s1");
  const started = await run.waitFor((event) => event.event === "run", "run");
  assert.equal(started.published, true);
  // The collector, in this process, under the quota: the session is a candidate (old blob) but its lease beats.
  const whileLive = maintainFileChangesStore({ force: true, agentDir, quotaBytes: 1, lockWaitMs: 50 });
  assert.equal(whileLive.prunedAt, undefined, "nothing pruned while the run's lease beats");
  assert.ok(writer.loadSession("s1"), "the run's sidecar stays");
  assert.equal(writer.hasBlob(blob.hash), true);
  run.child.stdin.write("settle\n");
  await run.waitFor((event) => event.event === "settled", "settled");
  assert.equal((await run.exited).code, 0, run.describe());
  const afterSettle = maintainFileChangesStore({ force: true, agentDir, quotaBytes: 1, lockWaitMs: 50 });
  assert.ok(afterSettle.prunedAt, "the quota pass runs once the lease ended");
  assert.equal(writer.loadSession("s1"), null, "and removes the session it was holding back for the live lease");
});

test("a run that cannot publish its lease is skipped and says so; the next run publishes and lands the skipped run's note", async (t) => {
  const { agentDir, cwd, writer } = setup(t);
  // A lock nobody will release inside the run's start (a fresh lock directory: not stale, so the library waits for it).
  mkdirSync(join(agentDir, "pi-web", "file-changes", "locks", "s1.lock"), { recursive: true });
  const run = spawn(t, "run", agentDir, cwd, "s1");
  const started = await run.waitFor((event) => event.event === "run", "run");
  assert.equal(started.skipped, true, "no lease, no capture for this run");
  assert.equal(started.published, false);
  assert.equal(started.lease, null, "nothing was published");
  const notice = await run.waitFor((event) => event.event === "notice", "notice");
  assert.equal(notice.level, "warning");
  assert.match(notice.message, /not being captured for this run/);
  // The lock frees; the run settles (nothing captured), and a retry publishes.
  run.child.stdin.write("settle\n");
  await run.waitFor((event) => event.event === "settled", "settled");
  assert.equal((await run.exited).code, 0, run.describe());
  rmSync(join(agentDir, "pi-web", "file-changes", "locks", "s1.lock"), { recursive: true });
  const retry = spawn(t, "run", agentDir, cwd, "s1");
  const second = await retry.waitFor((event) => event.event === "run", "run");
  assert.equal(second.published, true, "the next run publishes once the lock is free");
  assert.equal(second.skipped, false);
  // The sidecar was never read for the skipped run, so nothing of it can be
  // on disk; the notice above is its record, and the next run's file is clean.
  const file = writer.loadSession("s1");
  assert.equal(file.records.length, 0, "the skipped run captured nothing");
  assert.equal(Object.values(file.runs).length, 1, "only the second run's entry exists");
  retry.child.stdin.write("settle\n");
  await retry.waitFor((event) => event.event === "settled", "settled");
  assert.equal((await retry.exited).code, 0, retry.describe());
});
