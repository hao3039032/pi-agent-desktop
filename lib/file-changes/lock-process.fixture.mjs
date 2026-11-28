/**
 * The other process in lib/file-changes/lock.process.test.mjs and
 * writer.lock.test.mjs: a real second `node` that either holds a session's
 * store lock for a while (`hold`) or runs the capture for a session (`run`),
 * reporting what it sees as JSON lines on stdout. Not loaded by the app.
 *
 *   node lock-process.fixture.mjs hold <agentDir> <holdMs> <staleMs> [probeAtMs]
 *   node lock-process.fixture.mjs run  <agentDir> <cwd> <sessionId>        (waits for "settle" on stdin)
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createStoreWriter } from "./writer.mjs";

const [role, agentDir, ...rest] = process.argv.slice(2);
const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const lockDirOf = (dir, sessionId) => join(dir, "pi-web", "file-changes", "locks", `${sessionId}.lock`);

if (role === "hold") {
  const [holdMs, staleMs, probeAtMs] = rest;
  const writer = createStoreWriter(agentDir, { lockStaleMs: Number(staleMs) });
  let probed = false;
  const startedAt = Date.now();
  const outcome = writer.withSessionLock("s1", () => {
    emit({ event: "held", at: Date.now(), dir: existsSync(lockDirOf(agentDir, "s1")) });
    const until = Date.now() + Number(holdMs);
    // A synchronous hold: nothing else in this process runs, so the library's
    // updater cannot refresh the lock's mtime while it is held.
    while (Date.now() < until) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, Math.min(50, until - Date.now())));
      if (!probed && probeAtMs && Date.now() - startedAt >= Number(probeAtMs)) {
        probed = true;
        emit({ event: "probe", at: Date.now(), dir: existsSync(lockDirOf(agentDir, "s1")) });
      }
    }
    return existsSync(lockDirOf(agentDir, "s1"));
  }, { waitMs: 8000 });
  emit({ event: "released", at: Date.now(), ok: outcome.ok, dir: outcome.ok ? outcome.value : null, reason: outcome.ok ? null : outcome.reason, compromised: writer.takeCompromisedLocks().length });
  process.exit(0);
}

if (role === "run") {
  const [cwd, sessionId] = rest;
  const { createFileChangesCapture } = await import("./capture.mjs");
  const capture = createFileChangesCapture({
    agentDir: () => agentDir,
    home: join(agentDir, "..", "home"),
    env: {},
    notify: (message, level) => emit({ event: "notice", at: Date.now(), level, message }),
    log: (line) => emit({ event: "log", at: Date.now(), line }),
  });
  const ctx = { cwd, sessionManager: { getSessionId: () => sessionId, getBranch: () => [] } };
  const writer = createStoreWriter(agentDir);
  const startedAt = Date.now();
  capture.sessionStart({}, ctx);
  await capture.beginRun({}, ctx);
  const state = capture._state();
  emit({
    event: "run",
    at: Date.now(),
    waitedMs: Date.now() - startedAt,
    loaded: Boolean(state.session),
    published: Boolean(state.run?.leasePublished),
    skipped: Boolean(state.run?.skipped),
    runId: state.run?.runId ?? null,
    lease: writer.readLease(sessionId)?.token ?? null,
    parent: state.session?.file.parentSessionId ?? null,
    records: writer.loadSession(sessionId)?.records.length ?? -1,
  });
  // The parent's stdin closing (it exited, or the pipe broke) ends this process too.
  process.stdin.on("end", () => process.exit(0));
  process.stdin.on("error", () => process.exit(0));
  process.stdin.setEncoding("utf8");
  process.stdin.once("data", async (chunk) => {
    if (String(chunk).trim() !== "settle") return;
    await capture.settled({}, ctx);
    emit({ event: "settled", at: Date.now(), lease: writer.readLease(sessionId)?.token ?? null });
    process.exit(0);
  });
}
