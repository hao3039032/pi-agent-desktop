/**
 * The per-session store lock that coordinates the sidecar's writers across
 * processes (the capture in the pi child, the host's collector, fork-link
 * writer and pruner), through proper-lockfile's public API: one holder at a
 * time, a bounded wait that reports "busy" instead of waiting forever, the
 * library's own takeover of a crashed holder's stale lock, release on every
 * path — and a release that never removes a lock another process took over
 * meanwhile. The exclusion itself is proven with real second processes,
 * since that is what the lock exists for; the lease's owner token is pinned
 * here too.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreWriter, SESSION_LOCK_STALE_MS } from "./writer.mjs";

const fixture = new URL("./lock-process.fixture.mjs", import.meta.url).pathname;

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "file-changes-lock-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  const writer = createStoreWriter(agentDir);
  const lockDir = join(agentDir, "pi-web", "file-changes", "locks", "s1.lock");
  return { root, agentDir, writer, lockDir };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * A real other process (lock-process.fixture.mjs `hold`): acquires `s1`'s
 * lock, reports `held`, keeps it for `holdMs` inside the step (so the
 * library's updater cannot refresh it), then reports what its release found.
 * Every line it prints is a JSON event; `exited` settles on close or a spawn
 * error, with stderr kept; the caller's `t.after` kills it if it lingers.
 */
function otherHolder(t, { agentDir, holdMs, staleMs = SESSION_LOCK_STALE_MS }) {
  const child = execFile(process.execPath, [fixture, "hold", agentDir, String(holdMs), String(staleMs)], { cwd: process.cwd() });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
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
    child.once("error", (error) => { spawnError = error; resolve({ code: null, error }); });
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

test("a lock another process holds is busy within the wait, and free once that process released it", async (t) => {
  const { agentDir, writer, lockDir } = setup(t);
  const other = otherHolder(t, { agentDir, holdMs: 600 });
  await other.waitFor((event) => event.event === "held", "held");
  assert.equal(existsSync(lockDir), true, "the library's lock directory is on disk, so another process sees it");
  const busy = writer.withSessionLock("s1", () => "ran", { waitMs: 100 });
  assert.deepEqual(busy, { ok: false, reason: "busy" }, "a bounded wait reports busy; nothing runs");
  assert.equal(existsSync(lockDir), true, "a lock someone else holds is left alone");
  const started = Date.now();
  const waited = writer.withSessionLock("s1", () => "ran", { waitMs: 5000 });
  assert.deepEqual(waited, { ok: true, value: "ran" });
  assert.ok(Date.now() - started >= 300, "it waited for the other process's release");
  const released = await other.waitFor((event) => event.event === "released", "released");
  assert.equal(released.compromised, 0, "the holder released its own lock");
  assert.equal((await other.exited).code, 0, other.describe());
  assert.equal(existsSync(lockDir), false, "released locks leave nothing behind");
  assert.equal(writer.takeCompromisedLocks().length, 0);
});

test("a holder frozen past the stale threshold is taken over by the library, and its later release removes nothing of the new holder's", async (t) => {
  const staleMs = 2000;
  const { agentDir, lockDir } = setup(t);
  const staleWriter = createStoreWriter(agentDir, { lockStaleMs: staleMs });
  // The old holder keeps the lock inside its step for longer than the stale threshold.
  const old = otherHolder(t, { agentDir, holdMs: 4500, staleMs });
  await old.waitFor((event) => event.event === "held", "held");
  // Within the threshold nobody gets it: no second holder while the first is within its right.
  assert.deepEqual(staleWriter.withSessionLock("s1", () => "x", { waitMs: 500 }), { ok: false, reason: "busy" }, "not stale yet: busy, no takeover");
  // Past the threshold the library takes the stale lock over; the new holder
  // keeps it past the old holder's release (the old holder's step ends at
  // 4.5 s; the takeover happens between 2 and 3 s after it began).
  let seenByNewHolder = null;
  const takenAt = Date.now();
  const taken = staleWriter.withSessionLock("s1", () => {
    seenByNewHolder = existsSync(lockDir);
    sleepSync(3000);
    return existsSync(lockDir);
  }, { waitMs: 8000 });
  assert.deepEqual(taken, { ok: true, value: true }, "the new holder's directory is still there when its step ends");
  assert.ok(seenByNewHolder === true);
  assert.ok(Date.now() - takenAt >= 2500, "it waited out the stale threshold rather than preempting a live holder");
  // The old holder resumes while the new one still holds: its release must not touch the new owner's lock.
  const oldReleased = await old.waitFor((event) => event.event === "released", "released");
  assert.equal(oldReleased.compromised, 1, "the old holder saw its lock was taken over");
  assert.equal(oldReleased.dir, true, "the new holder's lock was there when the old holder's step ended");
  assert.equal(taken.value, true, "and survived the old holder's release and exit");
  assert.equal(existsSync(lockDir), false, "released by the new holder at the end of its step");
  assert.equal((await old.exited).code, 0, old.describe());
  assert.equal(staleWriter.takeCompromisedLocks().length, 0, "the new holder was never compromised");
  // And the lock is free again.
  assert.deepEqual(staleWriter.withSessionLock("s1", () => "next", { waitMs: 100 }), { ok: true, value: "next" });
});

test("a crashed holder's lock (old mtime, no process) is taken over by the library without the full wait; a fresh one is not", (t) => {
  const staleMs = 2000;
  const { agentDir, writer, lockDir } = setup(t);
  const staleWriter = createStoreWriter(agentDir, { lockStaleMs: staleMs });
  mkdirSync(lockDir, { recursive: true });
  const started = Date.now();
  assert.deepEqual(staleWriter.withSessionLock("s1", () => "x", { waitMs: 300 }), { ok: false, reason: "busy" }, "a fresh lock without an owner is still someone's");
  assert.ok(Date.now() - started >= 290);
  const past = new Date(Date.now() - staleMs - 5000);
  utimesSync(lockDir, past, past);
  const took = Date.now();
  assert.deepEqual(staleWriter.withSessionLock("s1", () => "took over", { waitMs: 3000 }), { ok: true, value: "took over" });
  assert.ok(Date.now() - took < 1000, "taken over as soon as it is stale");
  assert.equal(existsSync(lockDir), false);
  assert.equal(writer.takeCompromisedLocks().length, 0);
});

test("the lock is released when the step throws, an invalid id is refused, and a nested step is busy", (t) => {
  const { writer, lockDir } = setup(t);
  assert.throws(() => writer.withSessionLock("s1", () => { throw new Error("boom"); }), /boom/);
  assert.equal(existsSync(lockDir), false);
  assert.deepEqual(writer.withSessionLock("../escape", () => "x"), { ok: false, reason: "invalid-id" });
  const outer = writer.withSessionLock("s1", () => {
    assert.deepEqual(writer.withSessionLock("s1", () => "inner", { waitMs: 30 }), { ok: false, reason: "busy" });
    writer.saveSession({ v: 1, sessionId: "s1", cwd: "/p", updatedAt: 1, runs: {}, records: [] });
    return "outer";
  });
  assert.deepEqual(outer, { ok: true, value: "outer" });
  assert.ok(writer.loadSession("s1"));
});

test("the lease carries its run's token: only its run renews or releases it, and a heartbeat never creates one", (t) => {
  const { writer } = setup(t);
  assert.equal(writer.renewLease("s1", "run-1"), false, "no lease, nothing to extend: a heartbeat does not publish");
  assert.equal(writer.readLease("s1"), null);
  writer.touchLease("s1", { token: "run-1" });
  assert.equal(writer.renewLease("s1", "run-1"), true, "the owner extends it");
  assert.deepEqual(writer.readLease("s1").token, "run-1");
  assert.equal(writer.renewLease("s1", "run-2"), false, "another run's renew neither extends nor takes the lease");
  assert.equal(writer.readLease("s1").token, "run-1");
  assert.equal(writer.releaseLease("s1", "run-2"), false, "another run cannot release it");
  assert.ok(writer.readLease("s1"), "the owner's lease stays");
  // The owner's end clears the lease; a stale run's beat must not bring it back.
  assert.equal(writer.releaseLease("s1", "run-1"), true);
  assert.equal(writer.readLease("s1"), null);
  assert.equal(writer.renewLease("s1", "run-1"), false, "a lease its owner released is not re-created by a heartbeat");
  assert.equal(writer.renewLease("s1", "run-2"), false);
  assert.equal(writer.readLease("s1"), null);
  writer.touchLease("s1", { token: "run-2" });
  assert.equal(writer.renewLease("s1", "run-1"), false, "the run that was replaced no longer extends it");
  assert.equal(writer.releaseLease("s1", "run-1"), false, "and cannot release it");
  assert.equal(writer.releaseLease("s1", "run-2"), true, "the owner releases it");
  writer.touchLease("s1");
  assert.equal(writer.releaseLease("s1", "run-9"), false, "a token never releases an anonymous lease");
  assert.equal(writer.releaseLease("s1"), true, "without a token the lease is released as before");
});
