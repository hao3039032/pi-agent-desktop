/**
 * The capture engine: turns pi's public extension lifecycle into durable
 * before/after records of what a run changed on disk. It runs inside the pi
 * child (loaded by lib/pi-rpc/assets/pi-web-file-changes.mjs) and never
 * touches a session file, a git index or a repository hook.
 *
 * What is recorded, and how sure it is:
 * - A call that names its files (write, edit, apply_patch) gets a `tool`
 *   record per path. `tool_call` fires in this process before the tool runs
 *   and is awaited, so the bytes read there are the true preimage and the
 *   record is on disk before anything changes; `tool_result` reads the
 *   postimage. A preimage is never taken from a host-side notification.
 * - Any other call that may write (bash, powershell, codemode, an extension
 *   or MCP tool without a read-only annotation) is bracketed by manifests of
 *   the session's scope. What differs is a `detected` record for that call's
 *   window: the editor, a dev server or a formatter may have made the change,
 *   so the record says "detected during", never "changed by the agent". The
 *   comparison is by size and mtime (`detection-by-stat`).
 * - Preimages come from the run's baseline, a copy of the scope's text files
 *   taken before the run within a budget. Files the budget left out fall
 *   back to the baseline commit's objects (`preimage-from-git`: committed
 *   bytes, which can differ from the disk's). Anything else is `unknown` and
 *   shown as a missing baseline, never filled from today's disk or HEAD.
 * - Scope: the session's cwd (its chat folder for a folder chat), nothing for
 *   a legacy chat or a session without a tool that can write. A path outside
 *   it, or really outside it through a link, is recorded by name only
 *   (`out-of-scope`); so is credential material (`sensitive`).
 * - A crash, Stop or disk-full leaves an explicit state (`pending` →
 *   `unknown`, `store-write-failed`, `blob-budget-exhausted`) and, when the
 *   store cannot be written, a notification without any path or content, so a
 *   failed capture never reads as "no changes".
 * - The sidecar and the lease are written under the session's store lock
 *   (writer.mjs `withSessionLock`, proper-lockfile), which the host's
 *   collector and fork-link writer take too. A run's lease is published in
 *   the same locked step as its read of the sidecar's state, and only while
 *   the lease is that run's do its heartbeat extend it and its end release
 *   it. A run whose lease cannot be published is not captured at all (the
 *   run says `store-busy`, the user is told, nothing is faked). A persist
 *   that finds the lock held keeps the records in memory, flags the run
 *   `store-busy` and writes everything with its next persist (a run's end
 *   waits longer for it); the original tool is never delayed.
 */

import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import {
  FILE_CHANGES_VERSION,
  MAX_SNAPSHOT_BYTES,
  MAX_BASELINE_FILES,
  MAX_BASELINE_BYTES,
  MAX_RUN_BLOB_BYTES,
  MAX_DETECTED_PER_RUN,
  isSensitivePath,
  isInCaptureScope,
  resolveRealTarget,
  resolveCaptureScope,
  isExplicitWriteToolName,
  explicitWriteTargets,
  looksBinary,
  sha256Hex,
} from "./contract.mjs";
import { captureManifest, diffManifests, listDirtyPaths, readGitBlob, isGitIgnored, execGit } from "./manifest.mjs";
import { createStoreWriter, SESSION_LOCK_WAIT_MS } from "./writer.mjs";
import { getEntryTurnAnchors } from "./turn-anchors.mjs";

/**
 * @typedef {import("./contract.mjs").FileChangeRecord} FileChangeRecord
 * @typedef {import("./contract.mjs").FileChangeSnapshot} FileChangeSnapshot
 * @typedef {import("./contract.mjs").FileChangeSessionFile} FileChangeSessionFile
 * @typedef {import("./contract.mjs").CaptureScope} CaptureScope
 * @typedef {import("./manifest.mjs").Manifest} Manifest
 */

const sameSnapshot = (a, b) => a?.state === b?.state && a?.hash === b?.hash && a?.size === b?.size;

function isUnder(candidate, base) {
  const relative = path.relative(base, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** Whether every ignore file the baseline listing saw is unchanged, so its ignore rules still answer for a new path. */
function ignoreRulesStable(before, after) {
  for (const [target, entry] of before.files) {
    if (path.basename(target) !== ".gitignore") continue;
    const now = after.files.get(target);
    if (!now || now.size !== entry.size || now.mtimeMs !== entry.mtimeMs) return false;
  }
  for (const target of after.files.keys()) {
    if (path.basename(target) === ".gitignore" && !before.files.has(target)) return false;
  }
  return true;
}

/**
 * @typedef {object} CaptureOptions
 * @property {() => string} agentDir
 * @property {string} [home]
 * @property {typeof execGit} [exec]
 * @property {() => number} [clock]
 * @property {(line: string) => void} [log]
 * @property {(message: string, level: "warning"|"error") => void} [notify] User-visible, content-free notice (ctx.ui.notify in the child).
 * @property {Record<string, string | undefined>} [env]
 * @property {Record<string, number>} [limits]
 * @property {ReturnType<typeof createStoreWriter>} [writer]
 * @property {number} [lockWaitMs] How long a tool-time persist waits for the session's store lock before it keeps the records in memory.
 * @property {number} [settleLockWaitMs] The same for a run's final persist and for the run's start (its lease publish), where no tool is about to run.
 * @property {number} [lockStaleMs] proper-lockfile's stale threshold for the store lock; the same in every process on a store (tests shorten it).
 */

/**
 * @param {CaptureOptions} options
 */
export function createFileChangesCapture(options) {
  const home = options.home ?? os.homedir();
  const clock = options.clock ?? (() => Date.now());
  const log = options.log ?? (() => {});
  const exec = options.exec ?? execGit;
  const env = options.env ?? process.env;
  const notify = options.notify ?? (() => {});
  const limits = {
    maxBlobBytes: MAX_RUN_BLOB_BYTES,
    maxBaselineFiles: MAX_BASELINE_FILES,
    maxBaselineBytes: MAX_BASELINE_BYTES,
    maxDetected: MAX_DETECTED_PER_RUN,
    ...(options.limits ?? {}),
  };
  let writer = options.writer;
  const store = () => (writer ??= createStoreWriter(options.agentDir(), { lockStaleMs: options.lockStaleMs, lockLog: log }));

  /** @type {{ id: string, cwd: string, scope: CaptureScope, file: FileChangeSessionFile, storeFailureReported: boolean, storeBusyReported: boolean } | null} */
  let session = null;
  /** @type {object|null} */
  let run = null;

  const agentDirNow = () => options.agentDir();

  function newRun() {
    return {
      runId: crypto.randomUUID(),
      startedAt: clock(),
      settledAt: null,
      anchorEntryId: null,
      flags: [],
      canWrite: true,
      baseline: /** @type {Manifest|null} */ (null),
      current: /** @type {Manifest|null} */ (null),
      known: new Map(),
      calls: new Map(),
      blobBytes: 0,
      detected: 0,
      detectionStopped: false,
      dirty: new Set(),
      /** Hashes this run wrote that no record cites yet; released when the run settles. */
      holding: new Set(),
      /**
       * Paths whose content must not be stored because a call of this run
       * moved or copied it from a withheld path: path → the withheld state
       * (`sensitive` / `out-of-scope`). Follows chained renames.
       * @type {Map<string, FileChangeSnapshot>}
       */
      contentExcluded: new Map(),
      /** The session's lease heartbeat while this run is active (see writer.mjs). */
      leaseTimer: null,
      /** The lease was published under the session lock: this run's end releases it. */
      leasePublished: false,
      /**
       * The run's lease could not be published (the store lock was another
       * process's): nothing of this run is captured or persisted, and the run
       * says so (`store-busy`), rather than capture a run nothing protects.
       */
      skipped: false,
    };
  }

  const LEASE_BEAT_MS = 60_000;
  /** A lease's own steps (a heartbeat, a release) wait this long for the session's lock: a beat the lock makes it miss is retried by the next, and the TTL outlasts many. */
  const leaseLockWaitMs = 100;

  /**
   * Publishes `run`'s lease — under the session's lock, after reading the
   * sidecar's state (the host-owned parent link) from disk in the same step.
   * The collector re-checks the lease under this very lock before it deletes
   * a sidecar, so a run that published here is seen by it; a run that finds
   * the file gone here keeps its in-memory copy (the quota had decided, and
   * the next persist writes it back). The lease carries the run's id: only
   * this run's heartbeat extends it and only this run's end releases it.
   *
   * Returns false when the lock could not be got: the caller then skips the
   * run's capture and says so, rather than capture a run nothing protects.
   */
  function publishLease(run, { waitMs } = {}) {
    const outcome = store().withSessionLock(session.id, () => {
      const onDisk = store().loadSession(session.id);
      if (typeof onDisk?.parentSessionId === "string" && onDisk.parentSessionId !== session.file.parentSessionId) {
        session.file.parentSessionId = onDisk.parentSessionId;
      }
      store().touchLease(session.id, { token: run.runId });
      return true;
    }, { waitMs });
    if (!outcome.ok) {
      log(`file-changes: lease not published: store lock ${outcome.reason}`);
      return false;
    }
    run.leasePublished = true;
    return true;
  }

  /**
   * One beat of the run's lease — under the session's lock, and only while
   * the lease is still this run's. The collector protects a holding only
   * under a beating lease. A beat the lock makes it miss is retried by the
   * next; a lease another run owns ends this run's beats.
   */
  function beatLease() {
    if (!session?.file || !run) return;
    try {
      const outcome = store().withSessionLock(session.id, () => store().renewLease(session.id, run.runId), { waitMs: leaseLockWaitMs });
      if (!outcome.ok) {
        // The next beat retries; nothing was extended, and nothing is claimed.
        log(`file-changes: lease beat skipped: store lock ${outcome.reason}`);
        return;
      }
      if (!outcome.value) {
        log("file-changes: lease no longer this run's: heartbeat stopped");
        if (run.leaseTimer) clearInterval(run.leaseTimer);
        run.leaseTimer = null;
      }
    } catch (error) {
      log(`file-changes: lease beat failed: ${error?.message ?? error}`);
    }
  }

  /** Beats the run's lease every minute while it lasts. */
  function startLease() {
    if (!run) return;
    if (run.leaseTimer) clearInterval(run.leaseTimer);
    run.leaseTimer = setInterval(beatLease, LEASE_BEAT_MS);
    run.leaseTimer.unref?.();
  }

  /** Ends the run's lease — under the session's lock, and only if it is still this run's. A lease a busy lock keeps is left to expire. */
  function stopLease() {
    if (run?.leaseTimer) clearInterval(run.leaseTimer);
    if (run) run.leaseTimer = null;
    if (!session?.file || !run) return;
    try {
      const outcome = store().withSessionLock(session.id, () => store().releaseLease(session.id, run.runId), { waitMs: leaseLockWaitMs });
      if (!outcome.ok) log(`file-changes: lease release skipped: store lock ${outcome.reason}; it expires on its own`);
      else if (!outcome.value) log("file-changes: lease left in place: another run owns it");
    } catch (error) {
      log(`file-changes: lease release failed: ${error?.message ?? error}`);
    }
  }

  /** Writes a blob for the run and holds it until the run's records cite it or it settles. */
  function writeRunBlob(bytes) {
    const written = store().writeBlob(bytes);
    run.holding.add(written.hash);
    run.blobBytes += written.size;
    return written;
  }

  function note(flag) {
    if (run && !run.flags.includes(flag)) run.flags.push(flag);
  }

  function unnote(flag) {
    if (!run) return;
    const at = run.flags.indexOf(flag);
    if (at >= 0) run.flags.splice(at, 1);
  }

  /** A tool-time persist's bounded wait for the session's store lock; a run's final persist waits longer. */
  const lockWaitMs = options.lockWaitMs ?? 100;
  const settleLockWaitMs = options.settleLockWaitMs ?? SESSION_LOCK_WAIT_MS;

  /**
   * Writes the in-memory sidecar under the session's store lock (see
   * writer.mjs `withSessionLock`), taking the host's parent link from disk
   * first — the host owns that one field and may have written it since this
   * file was loaded. Returns "busy" when another process holds the lock:
   * nothing is written, the caller says so, and the next persist writes it
   * all. A thrown error is the store rejecting the write.
   */
  function writeSessionFile({ waitMs } = {}) {
    const outcome = store().withSessionLock(session.id, () => {
      const onDisk = store().loadSession(session.id);
      if (typeof onDisk?.parentSessionId === "string" && onDisk.parentSessionId !== session.file.parentSessionId) {
        session.file.parentSessionId = onDisk.parentSessionId;
      }
      store().saveSession(session.file);
    }, { waitMs: waitMs ?? lockWaitMs });
    if (outcome.ok) return "saved";
    if (outcome.reason === "busy") return "busy";
    throw outcome.error ?? new Error(`store lock: ${outcome.reason}`);
  }

  /** The store was busy at a moment that matters (the run's end): said once per session, with nothing from the files. */
  function reportStoreBusy(ctx, settling) {
    note("store-busy");
    log(`file-changes: store lock busy, records kept in memory${settling ? " at the run's end" : ""}`);
    if (!settling || session?.storeBusyReported) return;
    if (session) session.storeBusyReported = true;
    try {
      notify("File change history is waiting for another process that is maintaining the history store; this session's changes are written with the next one. / 文件变更历史正在等待另一进程整理存储，本会话的修改将在下一次变更时写入。", "warning");
    } catch {
      // The notice is best effort; the log line and the flag are the record.
    }
    void ctx;
  }

  /** The store could not take the records: say so where the user sees it, once per session, with nothing from the files. */
  function reportStoreFailure(ctx, error) {
    note("store-write-failed");
    log(`file-changes: store write failed: ${error?.code ?? error?.message ?? error}`);
    if (session?.storeFailureReported) return;
    if (session) session.storeFailureReported = true;
    try {
      notify("File change history could not be saved: the history store rejected the write. Changes made in this session will have no before/after snapshot. / 文件变更历史未能保存：存储写入失败，本会话的修改将没有前后快照。", "warning");
    } catch {
      // The notice is best effort; the flag above is the record.
    }
    void ctx;
  }

  /** Blobs a run still needs that no record cites yet (its baseline copies): named in the session file so the store's collector never removes them. */
  function syncHolding() {
    if (!session?.file || !run) return;
    if (run.holding.size === 0) {
      if (session.file.holding?.[run.runId]) delete session.file.holding[run.runId];
      return;
    }
    session.file.holding ??= {};
    session.file.holding[run.runId] = { since: run.startedAt, hashes: [...run.holding] };
  }

  function persist(ctx, { settling = false } = {}) {
    // A lock this process held that was taken over meanwhile (only a holder
    // frozen past the stale threshold can be): said here, once per report.
    for (const report of store().takeCompromisedLocks()) {
      log(`file-changes: a store lock this process held was taken over: ${report.error?.code ?? ""} ${report.error?.message ?? ""}`);
    }
    if (!session?.file || !run || run.skipped) return;
    session.file.runs[run.runId] = {
      runId: run.runId,
      startedAt: run.startedAt,
      settledAt: run.settledAt,
      anchorEntryId: run.anchorEntryId,
      scope: session.scope.label,
      flags: [...run.flags],
    };
    syncHolding();
    session.file.updatedAt = clock();
    // Earlier runs of this process that ended with their records unwritten
    // land with this write, so their note goes with it — and comes back if
    // this write does not land either.
    const unwritten = Object.values(session.file.runs).filter((runState) => runState.flags.includes("store-busy"));
    for (const runState of unwritten) runState.flags.splice(runState.flags.indexOf("store-busy"), 1);
    let outcome;
    try {
      // A run's end waits longer than a tool-time persist: no tool is about
      // to run, and the records should not depend on a later run to land.
      outcome = writeSessionFile({ waitMs: settling ? settleLockWaitMs : lockWaitMs });
    } catch (error) {
      reportStoreFailure(ctx, error);
      return;
    }
    if (outcome === "busy") {
      for (const runState of unwritten) runState.flags.push("store-busy");
      reportStoreBusy(ctx, settling);
      return;
    }
    unnote("store-busy");
    // The hashes are named now. A collector may have tombstoned one a moment
    // before (it saw no reference): bring it back, and say so if it is gone
    // for good — the reader then reports that snapshot as expired.
    if (run.holding.size > 0) {
      const missing = store().ensureBlobs([...run.holding]);
      if (missing.length > 0) note("holding-blob-lost");
    }
  }

  /**
   * The session as this process holds it. Its first read in the process is
   * `loadSessionUnderLock`: the sidecar as it is on disk now, with a previous
   * process's unfinished captures recovered, read and written back under the
   * session's lock — the lock the collector deletes under — so the run that
   * follows never works from a file the collector is removing. A lock that
   * is another process's for longer than `waitMs` returns null: the caller
   * skips this step, and the next one reads.
   */
  function ensureSession(ctx, { waitMs = lockWaitMs } = {}) {
    const sessionId = ctx?.sessionManager?.getSessionId?.() ?? null;
    const cwd = ctx?.cwd ?? process.cwd();
    if (!sessionId) return null;
    if (session && session.id === sessionId && session.cwd === cwd) return session;
    const outcome = store().withSessionLock(sessionId, () => {
      const loaded = store().loadSession(sessionId);
      const file = loaded
        ? { ...loaded, cwd: loaded.cwd || cwd }
        : { v: FILE_CHANGES_VERSION, sessionId, cwd, updatedAt: clock(), runs: {}, records: [] };
      session = { id: sessionId, cwd, scope: resolveCaptureScope({ cwd, env }), file, storeFailureReported: false, storeBusyReported: false };
      run = null;
      const changed = recoverUnfinished();
      if (changed) store().saveSession(session.file);
      return session;
    }, { waitMs });
    if (!outcome.ok) {
      if (outcome.reason === "error") reportStoreFailure(ctx, outcome.error);
      else log(`file-changes: sidecar not read yet: store lock ${outcome.reason}`);
      return null;
    }
    return outcome.value;
  }

  /**
   * A record written before its call ran but never completed gets an explicit
   * "never read" state, in memory; the caller writes it back under the lock.
   * @returns {boolean} whether anything changed
   */
  function recoverUnfinished() {
    if (!session?.file) return false;
    let changed = false;
    for (const record of session.file.records) {
      if (record.after?.state === "pending") {
        record.after = { state: "unknown" };
        record.interrupted = true;
        changed = true;
      }
    }
    for (const runState of Object.values(session.file.runs)) {
      if (runState.settledAt == null) {
        runState.settledAt = runState.startedAt;
        if (!runState.flags.includes("run-never-settled")) runState.flags.push("run-never-settled");
        changed = true;
      }
    }
    // A session starting in this process has no run of its own here, so every
    // holding it still names belongs to a process that is gone: its records
    // are final, and what they do not cite may be collected.
    if (session.file.holding && Object.keys(session.file.holding).length > 0) {
      session.file.holding = {};
      changed = true;
    }
    return changed;
  }

  /**
   * Reads at most MAX_SNAPSHOT_BYTES + 1 of a file through a handle, so a
   * file growing while it is read cannot exceed the cap, and classifies it.
   * @returns {Promise<{ snapshot: FileChangeSnapshot, bytes: Buffer|null }>}
   */
  async function readBytes(target) {
    let handle;
    try {
      handle = await fs.open(target, "r");
    } catch (error) {
      if (error?.code === "ENOENT") return { snapshot: { state: "absent" }, bytes: null };
      return { snapshot: { state: "unreadable", error: error?.code ?? String(error) }, bytes: null };
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) return { snapshot: { state: "absent" }, bytes: null };
      if (stat.size > MAX_SNAPSHOT_BYTES) return { snapshot: { state: "oversize", size: stat.size }, bytes: null };
      const buffer = Buffer.alloc(MAX_SNAPSHOT_BYTES + 1);
      let filled = 0;
      while (filled < buffer.length) {
        const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      if (filled > MAX_SNAPSHOT_BYTES) return { snapshot: { state: "oversize", size: filled }, bytes: null };
      const bytes = buffer.subarray(0, filled);
      if (looksBinary(bytes)) return { snapshot: { state: "binary", size: filled }, bytes: null };
      return { snapshot: { state: "captured", hash: sha256Hex(bytes), size: filled }, bytes };
    } catch (error) {
      return { snapshot: { state: "unreadable", error: error?.code ?? String(error) }, bytes: null };
    } finally {
      await handle.close().catch(() => {});
    }
  }

  /**
   * Reads a file now, inside the scope only. The blob is written before
   * returning so a record never references bytes that are not on disk.
   * @param {string} target
   * @param {{ persistBlob?: boolean }} [opts]
   * @returns {Promise<FileChangeSnapshot>}
   */
  /**
   * The one gate every capture path passes before it reads or stores a
   * byte: a sensitive path (as written or where a link leads) and a path
   * outside the session's scope are recorded by name only. The explicit
   * tools, the baseline copies, the git-object fallback and the deletion
   * preimages all ask here first.
   * @returns {FileChangeSnapshot | null}
   */
  function blockedState(target) {
    const real = resolveRealTarget(target);
    if (isSensitivePath(target, home, agentDirNow(), real ?? undefined)) return { state: "sensitive" };
    if (!session?.scope.root || !isInCaptureScope(target, session.scope)) return { state: "out-of-scope" };
    // A rename (or copy) this run made from a path whose content was withheld:
    // the destination holds that same content, so it is withheld under the
    // source's reason. Kept for the run's length; this is provenance of a
    // known call, not secret detection.
    const derived = run?.contentExcluded?.get(target);
    if (derived) return { ...derived };
    return null;
  }

  async function readSnapshot(target, { persistBlob = true } = {}) {
    const blocked = blockedState(target);
    if (blocked) return blocked;
    const { snapshot, bytes } = await readBytes(target);
    if (!bytes || snapshot.state !== "captured") return snapshot;
    if (!persistBlob) return snapshot;
    if (run && run.blobBytes + bytes.length > limits.maxBlobBytes) {
      note("blob-budget-exhausted");
      return { state: "skipped", size: bytes.length };
    }
    try {
      const { hash, size } = writeRunBlob(bytes);
      return { state: "captured", hash, size, origin: "disk" };
    } catch (error) {
      reportStoreFailure(null, error);
      return { state: "skipped", size: bytes.length, error: error?.code ?? String(error) };
    }
  }

  /**
   * @param {string} toolName
   * @param {string} toolCallId
   * @param {{ anchorEntryId: string|null, assistantEntryId: string|null, parentToolCallId?: string } | null} call
   * @param {{ path: string, kind: "tool"|"detected", before: FileChangeSnapshot, after: FileChangeSnapshot, renamedFrom?: string, targetBefore?: FileChangeSnapshot, duringToolCallId?: string|null, duringToolName?: string|null }} extra
   * @returns {FileChangeRecord}
   */
  function newRecord(toolName, toolCallId, call, extra) {
    const root = session.scope.root;
    return {
      v: FILE_CHANGES_VERSION,
      id: crypto.randomUUID(),
      sessionId: session.id,
      runId: run.runId,
      cwd: session.cwd,
      path: extra.path,
      anchorEntryId: call?.anchorEntryId ?? run.anchorEntryId,
      assistantEntryId: call?.assistantEntryId ?? null,
      resultEntryId: null,
      toolCallId,
      parentToolCallId: call?.parentToolCallId,
      toolName,
      kind: extra.kind,
      duringToolCallId: extra.duringToolCallId ?? null,
      duringToolName: extra.duringToolName ?? null,
      before: extra.before,
      after: extra.after,
      targetBefore: extra.targetBefore,
      renamedFrom: extra.renamedFrom,
      isError: undefined,
      interrupted: undefined,
      outsideProject: root ? !isUnder(extra.path, root) : undefined,
      time: clock(),
    };
  }

  /**
   * Where a call sits in the transcript: the anchor of the displayed turn it
   * belongs to (the latest group anchor in the branch) and the assistant
   * entry holding the call. A nested call (a codemode script's) inherits what
   * its parent call saw: its own id never appears in the transcript.
   */
  function locateCall(ctx, toolCallId, parentToolCallId) {
    const parent = parentToolCallId ? run?.calls.get(parentToolCallId) : undefined;
    if (parent) return { anchorEntryId: parent.anchorEntryId, assistantEntryId: parent.assistantEntryId, parentToolCallId };
    const branch = ctx?.sessionManager?.getBranch?.() ?? [];
    const anchors = getEntryTurnAnchors(branch, { openTail: true });
    let anchorEntryId = null;
    let assistantEntryId = null;
    for (let index = branch.length - 1; index >= 0; index -= 1) {
      const entry = branch[index];
      if (assistantEntryId === null && entry?.type === "message" && entry.message?.role === "assistant") {
        const hit = (entry.message.content ?? []).find((block) => block?.type === "toolCall" && block.id === toolCallId);
        if (hit) assistantEntryId = entry.id;
      }
      if (anchorEntryId === null && anchors[index]) anchorEntryId = entry.id;
      if (anchorEntryId !== null && assistantEntryId !== null) break;
    }
    return { anchorEntryId, assistantEntryId, parentToolCallId };
  }

  /**
   * Copies the scope's text files before the run, within a budget, so a later
   * change by any tool has a preimage of the real bytes. Files git holds no
   * copy of go first (they have no fallback); tracked ones beyond the budget
   * fall back to the baseline commit's objects later, which the record marks.
   */
  async function snapshotBaseline() {
    const manifest = run.baseline;
    if (!manifest.available) return;
    let ordered;
    if (manifest.kind === "git") {
      const dirty = await listDirtyPaths(manifest, exec);
      if (dirty === null) {
        note("dirty-list-unavailable");
        ordered = [...manifest.files.keys()];
      } else {
        run.dirty = new Set(dirty);
        const dirtySet = run.dirty;
        ordered = [...manifest.files.keys()].sort((a, b) => Number(dirtySet.has(b)) - Number(dirtySet.has(a)));
      }
    } else {
      ordered = [...manifest.files.keys()];
    }
    let files = 0;
    let bytes = 0;
    for (const target of ordered) {
      if (files >= limits.maxBaselineFiles || bytes >= limits.maxBaselineBytes) {
        note("baseline-partial");
        break;
      }
      const stat = manifest.files.get(target);
      if (stat.size > MAX_SNAPSHOT_BYTES) continue;
      if (run.blobBytes + stat.size > limits.maxBlobBytes) {
        note("blob-budget-exhausted");
        break;
      }
      const snapshot = await readSnapshot(target);
      if (snapshot.state === "sensitive" || snapshot.state === "out-of-scope") continue;
      if (snapshot.state === "skipped") break;
      if (snapshot.state === "captured") {
        files += 1;
        bytes += snapshot.size;
        run.known.set(target, { ...snapshot, origin: "baseline" });
      } else if (snapshot.state === "absent") {
        run.known.set(target, { state: "absent" });
      }
      // binary, oversize, unreadable: nothing to keep; the record will say so.
    }
  }

  /**
   * The preimage of a detected change: the last state this run knows, else
   * the baseline commit's copy of a tracked file (`preimage-from-git`), else
   * proven absent when the baseline listing was complete, else unknown.
   */
  async function preimageFor(target) {
    const blocked = blockedState(target);
    if (blocked) return blocked;
    const known = run.known.get(target);
    if (known) return known;
    const baseline = run.baseline;
    if (!baseline?.available) return { state: "unknown" };
    const entry = baseline.files.get(target);
    if (entry) {
      if (baseline.kind === "git" && entry.tracked && baseline.headCommit) {
        const bytes = await readGitBlob(baseline, baseline.headCommit, target, exec, MAX_SNAPSHOT_BYTES * 2);
        if (bytes == null) return { state: "unknown" };
        if (bytes.length > MAX_SNAPSHOT_BYTES) return { state: "oversize", size: bytes.length };
        if (looksBinary(bytes)) return { state: "binary", size: bytes.length };
        let snapshot;
        try {
          const { hash, size } = writeRunBlob(bytes);
          snapshot = { state: "captured", hash, size, origin: "git-head" };
        } catch (error) {
          reportStoreFailure(null, error);
          return { state: "skipped", size: bytes.length };
        }
        note("preimage-from-git");
        run.known.set(target, snapshot);
        return snapshot;
      }
      return { state: "skipped" };
    }
    // Not in the baseline listing. That proves absence only when the listing
    // was complete, and for git only while the ignore rules are the ones the
    // baseline was listed under (a file ignored then and listed now existed).
    if (run.flags.includes("manifest-too-large") || run.flags.some((flag) => flag.startsWith("manifest-unreadable"))) return { state: "unknown" };
    if (baseline.kind === "git") {
      if (!ignoreRulesStable(baseline, run.current ?? baseline)) return { state: "unknown" };
      const ignored = await isGitIgnored(baseline, target, exec);
      if (ignored !== false) return { state: "unknown" };
    }
    return { state: "absent" };
  }

  /** A detected record; `during` names the call whose window this was, or null at run end. */
  async function pushDetected(target, before, during) {
    // The call's place in the transcript (anchor, assistant entry, parent) is
    // what tool_call saw for it; a run-end detection has no call.
    const call = during ? (run.calls.get(during.toolCallId) ?? during) : null;
    const record = newRecord(during?.toolName ?? "run", during?.toolCallId ?? "run-end", call, {
      path: target,
      kind: "detected",
      before,
      after: { state: "pending" },
      duringToolCallId: during?.toolCallId ?? null,
      duringToolName: during?.toolName ?? null,
    });
    session.file.records.push(record);
    return record;
  }

  /**
   * Detects what changed since the last look. A path whose current bytes a
   * record of this run already holds as its postimage is not a new change.
   */
  async function detectChanges(during, ctx) {
    if (!run || run.detectionStopped) return;
    if (!run.baseline?.available) return;
    let after;
    try {
      after = await captureManifest({ cwd: session.cwd, exec, home });
    } catch (error) {
      note("detection-failed");
      log(`file-changes: manifest failed: ${error?.message ?? error}`);
      return;
    }
    if (!after.available) {
      run.detectionStopped = true;
      note("detection-stopped");
      for (const flag of after.flags) note(flag);
      return;
    }
    if (!run.flags.includes("detection-by-stat")) note("detection-by-stat");
    const before = run.current ?? run.baseline;
    run.current = after;
    const { added, modified, removed } = diffManifests(before, after);
    let recorded = 0;
    for (const target of [...new Set([...added, ...modified])]) {
      if (run.detected >= limits.maxDetected) {
        run.detectionStopped = true;
        note("detection-stopped");
        break;
      }
      const disk = await readSnapshot(target, { persistBlob: false });
      if (sameSnapshot(run.known.get(target), disk)) continue;
      run.detected += 1;
      const preimage = await preimageFor(target);
      const record = await pushDetected(target, preimage, during);
      record.after = await readSnapshot(target);
      run.known.set(target, record.after);
      recorded += 1;
    }
    for (const target of removed) {
      if (run.detected >= limits.maxDetected) {
        run.detectionStopped = true;
        note("detection-stopped");
        break;
      }
      if (run.known.get(target)?.state === "absent") continue;
      run.detected += 1;
      const preimage = await preimageFor(target);
      const record = await pushDetected(target, preimage, during);
      record.after = { state: "absent" };
      run.known.set(target, record.after);
      recorded += 1;
    }
    if (recorded > 0) persist(ctx);
  }

  function explicitRecordsFor(toolCallId) {
    return session?.file
      ? session.file.records.filter((record) => record.kind === "tool" && record.toolCallId === toolCallId)
      : [];
  }

  async function finalizeRun(ctx) {
    if (!session?.file || !run) {
      // A run skipped before the sidecar could be read has nothing to settle.
      if (run?.skipped) run = null;
      return;
    }
    if (run.settledAt != null) return;
    if (run.skipped) {
      // Nothing was captured; the run's entry, with its note, lands with the
      // next persist that gets the lock.
      run.settledAt = clock();
      session.file.runs[run.runId] = { ...session.file.runs[run.runId], settledAt: run.settledAt, flags: [...run.flags] };
      run = null;
      return;
    }
    await detectChanges(null, ctx);
    for (const record of session.file.records) {
      if (record.after?.state === "pending") {
        record.after = { state: "unknown" };
        record.interrupted = true;
      }
    }
    run.settledAt = clock();
    persist(ctx, { settling: true });
    // The records now cite every hash the run kept; the holding is released
    // only after that write, so a collector running meanwhile finds them named.
    run.holding.clear();
    persist(ctx, { settling: true });
    stopLease();
    run = null;
  }

  const guard = async (label, fn) => {
    try {
      await fn();
    } catch (error) {
      note("capture-failed");
      log(`file-changes: ${label} failed: ${error?.message ?? error}`);
    }
  };

  /**
   * A run whose lease could not be published (the store lock stayed another
   * process's past the start's wait): nothing of it is captured or persisted.
   * Said once per run, content-free, and marked on the run (`store-busy`),
   * whose entry lands on disk with the next persist that gets the lock.
   */
  function skipRun(run) {
    run.skipped = true;
    note("store-busy");
    // Without a session read (the lock was busy before the sidecar could be
    // loaded) there is no file to note it in; the notice and the log are the record.
    if (session?.file) session.file.runs[run.runId] = { ...session.file.runs[run.runId], flags: [...run.flags] };
    log("file-changes: run not captured: the history store's lock stayed another process's; nothing was captured for this run");
    try {
      notify("File change history is not being captured for this run: another process is holding the history store. / 文件变更历史本轮未采集：另一进程正占用历史存储。", "warning");
    } catch {
      // The notice is best effort; the log line and the run's flag are the record.
    }
  }

  return {
    /**
     * session_start: reads the session's sidecar under its lock; a previous
     * process's unfinished captures become explicit "unknown"s. A lock that
     * is another process's for now leaves the read to the run that follows.
     */
    sessionStart(_event, ctx) {
      run = null;
      session = null;
      ensureSession(ctx, { waitMs: settleLockWaitMs });
    },
    /**
     * before_agent_start: a new prompt run. Retries and steers continue it
     * without firing this again. Without a tool that can write there is
     * nothing to capture or to detect, so the scope is never even listed.
     */
    beginRun(event, ctx, { canWrite = true } = {}) {
      return guard("run start", async () => {
        if (!ensureSession(ctx, { waitMs: settleLockWaitMs })) {
          // The sidecar could not be read under the session's lock: nothing
          // of this run is captured, and that is said, not left blank.
          if (!session) {
            run = newRun();
            skipRun(run);
          }
          return;
        }
        await finalizeRun(ctx);
        run = newRun();
        run.canWrite = canWrite;
        session.file.runs[run.runId] = { runId: run.runId, startedAt: run.startedAt, settledAt: null, anchorEntryId: null, scope: session.scope.label, flags: [] };
        session.file.holding ??= {};
        // The lease is published under the session lock, after the sidecar's
        // state is read there; without it the run is not captured at all.
        if (!publishLease(run, { waitMs: settleLockWaitMs })) {
          skipRun(run);
          return;
        }
        startLease();
        if (!canWrite || session.scope.kind === "none") {
          note(canWrite ? "scope-none" : "no-write-tools");
          persist(ctx);
          return;
        }
        try {
          run.baseline = await captureManifest({ cwd: session.cwd, exec, home });
        } catch (error) {
          run.baseline = { kind: "unavailable", available: false, root: session.cwd, toplevel: null, headCommit: null, files: new Map(), flags: [] };
          log(`file-changes: baseline failed: ${error?.message ?? error}`);
        }
        for (const flag of run.baseline.flags ?? []) note(flag);
        if (!run.baseline.available) note("manifest-unavailable");
        else await snapshotBaseline();
        persist(ctx);
      });
    },
    /** tool_call, awaited before the tool runs: the preimage is read and durably recorded here. */
    beforeToolCall(event, ctx) {
      return guard("tool_call", async () => {
        if (!ensureSession(ctx)) return;
        if (run?.skipped) return;
        if (!run) {
          // A tool outside a prompt run (an extension command's call): no baseline, explicit paths only.
          run = newRun();
          run.canWrite = true;
          note("no-baseline");
        }
        const call = { ...locateCall(ctx, event.toolCallId, event.parentToolCallId), toolName: event.toolName };
        run.calls.set(event.toolCallId, call);
        if (call.anchorEntryId) run.anchorEntryId = call.anchorEntryId;
        if (!isExplicitWriteToolName(event.toolName)) return;
        for (const target of explicitWriteTargets(event.toolName, event.input ?? {}, session.cwd)) {
          const before = await readSnapshot(target.renamedFrom ?? target.path);
          const targetBefore = target.renamedFrom ? await readSnapshot(target.path) : undefined;
          // A move out of a withheld path carries that content to its
          // destination: the postimage (and any later rename of it in this
          // run) is withheld for the same reason, by name only.
          if (target.renamedFrom && (before.state === "sensitive" || before.state === "out-of-scope")) {
            run.contentExcluded.set(target.path, { state: before.state });
          }
          session.file.records.push(newRecord(event.toolName, event.toolCallId, call, {
            path: target.path,
            kind: "tool",
            before,
            after: { state: "pending" },
            renamedFrom: target.renamedFrom,
            targetBefore,
          }));
          if (target.renamedFrom) {
            run.known.set(target.renamedFrom, { state: "absent" });
            if (targetBefore) run.known.set(target.path, targetBefore);
          } else {
            run.known.set(target.path, before);
          }
        }
        persist(ctx);
      });
    },
    /**
     * tool_result, after the call finished: the postimage, then a manifest
     * pass for calls that may write elsewhere (`mayWrite`, decided by the
     * caller from the tool's read-only annotation).
     */
    afterToolCall(event, ctx, { mayWrite } = {}) {
      return guard("tool_result", async () => {
        if (!session?.file || !run || run.skipped) return;
        const call = run.calls.get(event.toolCallId) ?? null;
        let changed = false;
        for (const record of explicitRecordsFor(event.toolCallId)) {
          record.after = await readSnapshot(record.path);
          record.isError = Boolean(event.isError);
          run.known.set(record.path, record.after);
          changed = true;
        }
        if (changed) persist(ctx);
        if (mayWrite && run.canWrite && session.scope.kind !== "none") {
          await detectChanges(call ? { toolCallId: event.toolCallId, toolName: event.toolName } : null, ctx);
        }
      });
    },
    /** tool_execution_end: an aborted or blocked call never reaches tool_result; read its postimage now and say so. */
    toolEnded(event, ctx) {
      return guard("tool end", async () => {
        if (!session?.file || !run || run.skipped) return;
        const records = explicitRecordsFor(event.toolCallId).filter((record) => record.after?.state === "pending");
        if (records.length === 0) return;
        for (const record of records) {
          record.after = await readSnapshot(record.path);
          record.isError = Boolean(event.isError);
          record.interrupted = true;
          run.known.set(record.path, record.after);
        }
        persist(ctx);
      });
    },
    /** turn_end: the toolResult entry ids exist only now (message_end precedes persistence). */
    turnEnd(event, ctx) {
      try {
        if (!session?.file || !run || run.skipped) return;
        const byCall = new Map();
        (event.toolResults ?? []).forEach((result, index) => {
          const entryId = event.toolResultEntryIds?.[index];
          if (entryId && result?.toolCallId) byCall.set(result.toolCallId, entryId);
        });
        let changed = false;
        for (const record of session.file.records) {
          const entryId = byCall.get(record.toolCallId);
          if (entryId && record.resultEntryId !== entryId) {
            record.resultEntryId = entryId;
            changed = true;
          }
        }
        if (changed) persist(ctx);
      } catch (error) {
        log(`file-changes: turn_end failed: ${error?.message ?? error}`);
      }
    },
    /** agent_settled / session_shutdown: one last detection pass (changes no call covers) and the run's explicit end. */
    settled(_event, ctx) {
      return guard("settle", () => finalizeRun(ctx));
    },
    /** Test and recovery aid: the in-memory view of what this process recorded, and the lease beat on demand. */
    _state() {
      return { session, run };
    },
    _beatLease() {
      beatLease();
    },
  };
}
