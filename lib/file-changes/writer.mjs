/**
 * The sidecar store's file layer: content-addressed blobs (sha256, so the
 * same bytes captured by many turns or sessions are stored once) and one
 * record file per session. Every write is a temp file plus a rename, so a
 * crash or a full disk leaves the previous file or the new one, never a
 * truncated one. Directories are 0700 and files 0600: the blobs hold the
 * user's file contents.
 *
 * Removal is two-phase, so a writer in another process can never lose a blob
 * it is about to cite: the collector first renames an unreferenced blob to a
 * tombstone (atomic, same directory) and deletes tombstones only much later,
 * after a last reference check. A tombstone's name carries the moment it was
 * made (`<hash>.<ms>.<id>.tombstone`): the rename is the atomic act, and the
 * content's mtime is not the removal's age. A writer that writes or reads a
 * blob finds its tombstone and restores it; a blob reused by a new write is
 * touched, so the write grace starts again. Tombstones are a separate set
 * from live blobs: the quota counts live blobs, tombstones are reported so
 * the disk they hold for their window is visible, never hidden. A session's
 * lease file is its heartbeat while one of its runs is active: the collector
 * protects a run's holdings only while the lease beats, so a crashed
 * process's holdings expire and a run waiting on the user for hours does not.
 *
 * The session's metadata (its records file) and its lease are shared by
 * processes that read-modify-write them — the capture persists the whole
 * in-memory file and publishes its run's lease, the host writes a fork's
 * parent link into the file, the collector deletes the file under quota after
 * re-checking the lease — so each of those steps runs under the session's
 * lock (`withSessionLock`). The lock is proper-lockfile's (the dependency the
 * app's other cross-process file locks use): a `<id>.lock` directory made
 * with an atomic mkdir, stale by its mtime when its holder neither refreshed
 * nor released it, which the library takes over itself. A sidecar that is
 * being written is not deleted under its writer, a lease is published under
 * the same mutual exclusion the collector deletes under, and a parent link
 * written by the host is not overwritten by a capture that loaded the file
 * before the link existed.
 *
 * Shared by the capture extension (writer) and the host (reader, GC). Plain
 * JavaScript on purpose — see contract.mjs.
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import lockfile from "proper-lockfile";
import {
  FILE_CHANGES_VERSION,
  blobsRoot,
  blobPath,
  fileChangesRoot,
  sessionRecordsPath,
  sha256Hex,
} from "./contract.mjs";

/**
 * proper-lockfile's stale threshold, the library's default. Every process
 * that takes a session lock uses the same value (the library warns that mixed
 * values can produce two holders). A lock is taken over only when its mtime
 * is this old — its holder neither refreshed it (the library's updater, for
 * holds long enough to reach a timer) nor released it, which for the
 * millisecond steps guarded here means a process that crashed or froze
 * mid-step. Nothing here takes a lock over sooner or on its own terms.
 */
export const SESSION_LOCK_STALE_MS = 10_000;
/** How long the collector and the host wait for a session's lock before they skip that session. */
export const SESSION_LOCK_WAIT_MS = 2_000;

/** Blocks the thread for `ms` — the lock's wait is synchronous like the file steps it guards. */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function fileSize(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/** @typedef {import("./contract.mjs").FileChangeRecord} FileChangeRecord */
/** @typedef {import("./contract.mjs").FileChangeSessionFile} FileChangeSessionFile */

function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // mkdir keeps an existing directory's mode: narrow one created wider earlier
  // (group/other bits set). A directory the user made read-only is left alone.
  try {
    if ((fs.statSync(dir).mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
  } catch {
    // Unstatable: the write below reports it.
  }
}

function writePrivateFile(target, bytes) {
  ensurePrivateDir(path.dirname(target));
  const temp = path.join(path.dirname(target), `.${path.basename(target)}-${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temp, bytes, { mode: 0o600, flag: "wx", flush: true });
    fs.renameSync(temp, target);
  } catch (error) {
    try {
      fs.unlinkSync(temp);
    } catch {
      // The temp file never existed or is already gone.
    }
    throw error;
  }
}

/**
 * @param {string} agentDir
 * @param {{ clock?: () => number, lockStaleMs?: number, lockLog?: (line: string) => void }} [options]
 *   `lockStaleMs` is proper-lockfile's stale threshold; every process on a store must use the same one.
 */
export function createStoreWriter(agentDir, { clock = () => Date.now(), lockStaleMs = SESSION_LOCK_STALE_MS, lockLog = () => {} } = {}) {
  const root = fileChangesRoot(agentDir);

  function ensureLayout() {
    ensurePrivateDir(root);
    ensurePrivateDir(blobsRoot(root));
    ensurePrivateDir(path.join(root, "sessions"));
  }

  const isHash = (hash) => /^[0-9a-f]{64}$/.test(hash);
  const tombstonePrefix = (hash) => `${hash}.`;

  const TOMBSTONE_PATTERN = /^([0-9a-f]{64})\.(\d{13})\.[0-9a-f-]+\.tombstone$/;

  /** Every tombstone of a blob with the moment it was made, oldest first. */
  function tombstonesOf(hash) {
    const dir = path.dirname(blobPath(root, hash));
    const prefix = tombstonePrefix(hash);
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      return [];
    }
    return names.filter((name) => name.startsWith(prefix) && TOMBSTONE_PATTERN.test(name))
      .map((name) => ({ path: path.join(dir, name), tombstonedAt: Number(TOMBSTONE_PATTERN.exec(name)[2]) }))
      .sort((a, b) => a.tombstonedAt - b.tombstonedAt);
  }

  /** Moves a tombstoned blob back: a writer is about to cite it again. */
  function restoreBlob(hash) {
    if (!isHash(hash)) return false;
    const target = blobPath(root, hash);
    if (fs.existsSync(target)) return true;
    const tomb = tombstonesOf(hash)[0];
    if (!tomb) return false;
    try {
      fs.renameSync(tomb.path, target);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Stores bytes once; returns its address. An existing blob is touched
   * (its write grace starts again); a tombstoned one is restored — the
   * collector may have judged it unreferenced a moment before this write.
   */
  function writeBlob(bytes) {
    const hash = sha256Hex(bytes);
    const target = blobPath(root, hash);
    if (fs.existsSync(target)) {
      const now = new Date();
      try {
        fs.utimesSync(target, now, now);
      } catch {
        // The grace is a courtesy; the reference check is the guard.
      }
      try {
        fs.chmodSync(target, 0o600);
      } catch {
        // Keep the existing mode when it cannot be changed.
      }
      return { hash, size: bytes.length };
    }
    if (restoreBlob(hash)) return { hash, size: bytes.length };
    writePrivateFile(target, bytes);
    return { hash, size: bytes.length };
  }

  /**
   * Makes sure every hash is a live blob again (restoring a tombstone),
   * called right after the hashes were named in a session file.
   * @returns {string[]} hashes that could not be produced.
   */
  function ensureBlobs(hashes) {
    const missing = [];
    for (const hash of hashes) {
      if (!isHash(hash)) continue;
      if (fs.existsSync(blobPath(root, hash)) || restoreBlob(hash)) continue;
      missing.push(hash);
    }
    return missing;
  }

  /** @returns {Buffer|null} null when the blob is gone (collected past its tombstone, or never written). */
  function readBlob(hash) {
    if (!isHash(hash)) return null;
    const target = blobPath(root, hash);
    if (!fs.existsSync(target)) restoreBlob(hash);
    try {
      return fs.readFileSync(target);
    } catch {
      return null;
    }
  }

  function hasBlob(hash) {
    return isHash(hash) && fs.existsSync(blobPath(root, hash));
  }

  /**
   * Phase one of removal: the blob becomes a tombstone nobody cites; a writer
   * that needs it restores it. The name records when this happened — the
   * rename is atomic, the content's mtime says nothing about it.
   */
  function tombstoneBlob(hash, at = Date.now()) {
    if (!isHash(hash)) return null;
    const target = blobPath(root, hash);
    if (!fs.existsSync(target)) return null;
    const tomb = `${target}.${at}.${crypto.randomUUID()}.tombstone`;
    try {
      fs.renameSync(target, tomb);
      return tomb;
    } catch {
      return null;
    }
  }

  /** Every tombstone on disk, with the moment it was made (from its name). */
  function listTombstones() {
    ensureLayout();
    const result = [];
    const walk = (dir) => {
      let names;
      try {
        names = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of names) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(file);
        else {
          const match = TOMBSTONE_PATTERN.exec(entry.name);
          if (!match) continue;
          result.push({ path: file, hash: match[1], tombstonedAt: Number(match[2]), size: fileSize(file) });
        }
      }
    };
    walk(blobsRoot(root));
    return result;
  }

  function deleteTombstone(tombPath) {
    try {
      fs.unlinkSync(tombPath);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * @returns {FileChangeSessionFile | null} null when nothing was captured
   * for the session or the file is unreadable/corrupt (the caller treats
   * that as "no history", never as "no changes").
   */
  function loadSession(sessionId) {
    try {
      const parsed = JSON.parse(fs.readFileSync(sessionRecordsPath(root, sessionId), "utf8"));
      if (parsed?.v !== FILE_CHANGES_VERSION || !Array.isArray(parsed.records)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function saveSession(file) {
    ensureLayout();
    writePrivateFile(sessionRecordsPath(root, file.sessionId), JSON.stringify(file));
  }

  function deleteSession(sessionId) {
    try {
      fs.unlinkSync(sessionRecordsPath(root, sessionId));
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }

  /** The lock's target: the library creates and owns `<target>.lock` beside it. */
  const lockTarget = (sessionId) => path.join(root, "locks", sessionId);

  /** What identifies the lock directory the library made for this process: its inode and the mtime the library gave it. */
  function lockDirectoryIdentity(lockDir) {
    try {
      const stat = fs.statSync(lockDir);
      return stat.isDirectory() ? { ino: stat.ino, mtimeMs: stat.mtimeMs } : null;
    } catch {
      return null;
    }
  }

  /**
   * The library removes locks through its documented `fs` option, including
   * at process exit (signal-exit), and does not check that the directory is
   * still the one it made for this process: after a stale takeover it would
   * remove the new holder's lock. So its `rmdirSync` removes a lock this
   * process acquired only while that directory is still the one it made
   * (`ownedLockDirectories`); a stale lock it is taking over was never this
   * process's, and is removed as the library means to. Acquisition, stale
   * takeover and release stay the library's; this only keeps its cleanup
   * from touching what is not ours.
   */
  const ownedLockDirectories = new Map();
  const lockFs = {
    ...fs,
    rmdirSync(lockDir) {
      const owned = ownedLockDirectories.get(lockDir);
      if (owned) {
        const current = lockDirectoryIdentity(lockDir);
        if (!current || current.ino !== owned.ino || current.mtimeMs !== owned.mtimeMs) return;
      }
      fs.rmdirSync(lockDir);
    },
  };

  /** The library's own compromise reports (its updater found the lock taken away), for the callers that keep a log. */
  const compromisedLocks = [];

  function lockOptions() {
    return {
      realpath: false,
      stale: lockStaleMs,
      fs: lockFs,
      onCompromised: (error) => {
        compromisedLocks.push({ at: Date.now(), error });
        lockLog(`file-changes: store lock compromised: ${error?.code ?? ""} ${error?.message ?? error}`);
      },
    };
  }

  /**
   * Runs `fn` as the session's only metadata writer, under proper-lockfile's
   * lock on `locks/<id>` (the library makes and owns `locks/<id>.lock/`, an
   * atomic mkdir, so across processes exactly one caller holds it). Held for
   * one synchronous step only.
   *
   * Acquisition is the library's, including its stale takeover (see
   * SESSION_LOCK_STALE_MS). The library's synchronous API takes no retries
   * (`ESYNC`), so a bounded wait is kept here by asking it again while the
   * lock is another process's: up to `waitMs`, then `{ ok: false, reason:
   * "busy" }` — never an unbounded wait, and the caller decides explicitly.
   * Any other failure is `{ ok: false, reason: "error", error }`.
   *
   * Release goes through the release function the library returned. A holder
   * that froze past the stale threshold can have had its lock taken over
   * meanwhile; the library's release (and its exit-time cleanup) then must
   * not remove the new holder's directory, which `lockFs` sees to, and the
   * takeover is recorded as a compromise. A step that throws is released all
   * the same.
   *
   * @template T
   * @param {string} sessionId
   * @param {() => T} fn
   * @param {{ waitMs?: number }} [options]
   * @returns {{ ok: true, value: T } | { ok: false, reason: "busy" | "invalid-id" | "error", error?: Error }}
   */
  function withSessionLock(sessionId, fn, { waitMs = SESSION_LOCK_WAIT_MS } = {}) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return { ok: false, reason: "invalid-id" };
    ensurePrivateDir(path.join(root, "locks"));
    const target = lockTarget(sessionId);
    const options = lockOptions();
    const deadline = Date.now() + waitMs;
    let release;
    for (;;) {
      try {
        release = lockfile.lockSync(target, options);
        break;
      } catch (error) {
        if (error?.code !== "ELOCKED") return { ok: false, reason: "error", error };
        if (Date.now() >= deadline) return { ok: false, reason: "busy" };
        sleepSync(10);
      }
    }
    const lockDir = `${path.resolve(target)}.lock`;
    ownedLockDirectories.set(lockDir, lockDirectoryIdentity(lockDir));
    try {
      return { ok: true, value: fn() };
    } finally {
      const owned = ownedLockDirectories.get(lockDir);
      const current = lockDirectoryIdentity(lockDir);
      if (!owned || !current || current.ino !== owned.ino || current.mtimeMs !== owned.mtimeMs) {
        // Taken over while held (only a holder frozen past the stale threshold
        // can be): the release below leaves the new holder's directory alone,
        // and this record says what happened.
        compromisedLocks.push({ at: Date.now(), error: Object.assign(new Error("lock taken over while held"), { code: "ECOMPROMISED" }) });
      }
      try {
        release();
        ownedLockDirectories.delete(lockDir);
      } catch (error) {
        if (error?.code === "ERELEASED" || error?.code === "ENOTACQUIRED") {
          // The library no longer holds an entry for it (its updater released it): nothing to guard.
          ownedLockDirectories.delete(lockDir);
        } else {
          // The entry may still be there for the exit-time cleanup: keep the guard on.
          compromisedLocks.push({ at: Date.now(), error });
        }
      }
    }
  }

  /**
   * Every session record file, parsed; corrupt ones are skipped.
   * @returns {{ file: FileChangeSessionFile, path: string, mtimeMs: number }[]}
   */
  function listSessions() {
    ensureLayout();
    const dir = path.join(root, "sessions");
    const result = [];
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(dir, name);
      try {
        const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
        if (parsed?.v === FILE_CHANGES_VERSION && Array.isArray(parsed.records)) {
          result.push({ file: parsed, path: file, mtimeMs: fs.statSync(file).mtimeMs });
        }
      } catch {
        // A half-written or foreign file is not a session record.
      }
    }
    return result;
  }

  /**
   * Live blobs on disk with their sizes, for the quota and the garbage
   * collector. Only a plain 64-hex name is a blob: tombstones (`…tombstone`)
   * and a write's temp file (`.<name>-<id>.tmp`) are not, so a hash returned
   * here always names a live blob.
   * @returns {{ hash: string, size: number, path: string, mtimeMs: number }[]}
   */
  function listBlobs() {
    ensureLayout();
    const result = [];
    const blobs = blobsRoot(root);
    for (const shard of fs.readdirSync(blobs)) {
      const shardDir = path.join(blobs, shard);
      let stat;
      try {
        stat = fs.statSync(shardDir);
      } catch {
        continue;
      }
      if (!stat.isDirectory()) continue;
      for (const name of fs.readdirSync(shardDir)) {
        if (!isHash(name)) continue;
        const target = path.join(shardDir, name);
        try {
          const blobStat = fs.statSync(target);
          if (blobStat.isFile()) result.push({ hash: name, size: blobStat.size, path: target, mtimeMs: blobStat.mtimeMs });
        } catch {
          // Removed between readdir and stat.
        }
      }
    }
    return result;
  }

  /** Bytes tombstones hold on disk: reported beside the quota, never hidden. */
  function tombstoneBytes() {
    return listTombstones().reduce((sum, tomb) => sum + tomb.size, 0);
  }

  function deleteBlob(hash) {
    try {
      fs.unlinkSync(blobPath(root, hash));
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }

  const leasePath = (sessionId) => path.join(root, "leases", `${sessionId}.json`);

  /**
   * The session's heartbeat while one of its runs is active (see store.ts for
   * the collector's rule). `token` names the run that owns the lease (its
   * id): a publish writes the token, a renew extends the lease only while the
   * stored token is still that run's, and a release removes only that run's
   * lease — a run whose heartbeat outlived it cannot shorten or clear the
   * lease of the run that followed it. Without a token the lease is anonymous
   * (the tests' and the host's use): written and removed unconditionally.
   */
  function writeLease(sessionId, token) {
    ensureLayout();
    ensurePrivateDir(path.join(root, "leases"));
    writePrivateFile(leasePath(sessionId), JSON.stringify({ heartbeat: Date.now(), ...(token ? { token } : {}) }));
  }

  /** Publishes the lease for `token` (replacing whatever lease the session had). */
  function touchLease(sessionId, { token } = {}) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return;
    writeLease(sessionId, token);
  }

  function readLease(sessionId) {
    try {
      return JSON.parse(fs.readFileSync(leasePath(sessionId), "utf8")) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Extends the lease only while it is still `token`'s. False — extending
   * and claiming nothing — when the lease is another run's, or gone (its
   * owner's end removed it, or it never existed): a run's heartbeat never
   * creates or takes a lease, only its start publishes one.
   */
  function renewLease(sessionId, token) {
    const current = readLease(sessionId);
    if (!current || current.token !== token) return false;
    writeLease(sessionId, token);
    return true;
  }

  /** Removes the lease; with `token` only when it is that run's (false when it is not, and the lease stays). */
  function releaseLease(sessionId, token) {
    if (token !== undefined && readLease(sessionId)?.token !== token) return false;
    try {
      fs.unlinkSync(leasePath(sessionId));
    } catch {
      // No lease, or already released.
    }
    return true;
  }

  /** The library's compromise reports since the last call, oldest first. */
  function takeCompromisedLocks() {
    return compromisedLocks.splice(0, compromisedLocks.length);
  }

  /**
   * A marker the UI reads to say captured history was pruned by the quota,
   * with the bytes tombstones currently hold (their removal window).
   * @returns {{ prunedAt?: number; tombstoneBytes?: number; revision?: number } | null}
   */
  function readNotice() {
    try {
      return JSON.parse(fs.readFileSync(path.join(root, "store.json"), "utf8")) ?? null;
    } catch {
      return null;
    }
  }

  /** @param {{ prunedAt?: number; tombstoneBytes?: number; revision?: number }} notice */
  function writeNotice(notice) {
    ensureLayout();
    writePrivateFile(path.join(root, "store.json"), JSON.stringify(notice));
  }

  return {
    root,
    ensureLayout,
    writeBlob,
    readBlob,
    hasBlob,
    ensureBlobs,
    tombstoneBlob,
    listTombstones,
    tombstoneBytes,
    deleteTombstone,
    touchLease,
    readLease,
    renewLease,
    releaseLease,
    takeCompromisedLocks,
    loadSession,
    saveSession,
    deleteSession,
    withSessionLock,
    listSessions,
    listBlobs,
    deleteBlob,
    readNotice,
    writeNotice,
    clock,
  };
}
