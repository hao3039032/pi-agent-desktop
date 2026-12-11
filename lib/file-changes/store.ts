/**
 * The host's reader of the file-changes sidecar store, plus its maintenance:
 * the quota collection and the pruning that follows a session delete. Reading
 * goes through the same writer module the capture extension uses, so both
 * sides agree on the layout. Nothing here writes records — the child owns
 * them — only deletions, the store notice, and the one link it maintains
 * itself: a fork's `parentSessionId`, set when its source is deleted so the
 * history the fork still shows stays reachable.
 *
 * Retention protocol with the collector (the capture follows it too, see
 * contract.mjs `holding`): a blob is kept while any existing session file
 * cites it in a record or names it in a holding whose run started within
 * HOLDING_TTL_MS, and — the window between a run writing a blob and naming
 * it — while it is younger than BLOB_GRACE_MS. The quota counts unique blobs
 * and removes whole sessions, oldest first, never a session with a live
 * holding; after the removals it re-reads what still exists before deleting
 * a blob, so a session file that would not delete keeps its blobs.
 *
 * Session metadata (a session's records file) and the lease are
 * read-modify-written by more than one process: the capture persists the
 * whole file and publishes its run's lease, this module writes a fork's
 * parent link into it and deletes files under quota or after a session
 * delete. Each of those steps runs under the session's lock (writer.mjs
 * `withSessionLock`, proper-lockfile's): the collector deletes only after
 * re-checking the lease inside the lock, so a run that published its lease
 * — in the lock, after reading the sidecar — is seen before its file is
 * touched, and a run that finds the file gone keeps its in-memory copy. A
 * step that cannot get the lock in time does not pretend: the collector
 * reports the session in `skippedBusy` and tries again on its next pass, the
 * pruner keeps the file, and a fork link that could not be written makes the
 * session deletion that asked for it defer (the source stays, the fork's
 * history stays reachable), to be retried.
 */
import { existsSync, statSync } from "fs";
import path from "path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { createStoreWriter } from "./writer.mjs";
import type { FileChangeSessionFile } from "./types";
import { readSessionHeader } from "../session-reader";

/** Total blob bytes the store may hold; past it the oldest sessions' history goes first. */
export const FILE_CHANGES_QUOTA_BYTES = 256 * 1024 * 1024;
/**
 * A run protects its holdings only while its session's lease beats: the
 * capture touches the lease at least every minute while a run is active, so a
 * run waiting on the user for hours stays protected and a crashed process's
 * holdings expire within this window after its last beat.
 */
export const LEASE_TTL_MS = 10 * 60 * 1000;
/** A blob younger than this may be a live run's write that no session file names yet: never collected. */
export const BLOB_GRACE_MS = 10 * 60 * 1000;
/**
 * A tombstone (a blob the collector removed from the live set) is deleted
 * only after this long, and only when no session that still exists cites it.
 * A writer that cites the hash meanwhile restores it.
 */
export const TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000;
/** Parents followed when a fork's branch holds entries copied from its source. */
export const MAX_PARENT_SESSIONS = 8;
/** How long a host step waits for a session's store lock before it skips that session (tests shorten it). */
const LOCK_WAIT_MS = 2_000;

const writers = new Map<string, ReturnType<typeof createStoreWriter>>();

export function fileChangesStore(agentDir: string = getAgentDir()) {
  let writer = writers.get(agentDir);
  if (!writer) {
    writer = createStoreWriter(agentDir);
    writers.set(agentDir, writer);
  }
  return writer;
}

export function readSessionRecords(sessionId: string, agentDir?: string): FileChangeSessionFile | null {
  if (!isValidId(sessionId)) return null;
  return fileChangesStore(agentDir).loadSession(sessionId);
}

/** Distinguishes "no file" from "file present but unreadable", so a corrupt store is reported rather than shown as a clean history. */
export function probeSessionRecords(sessionId: string, agentDir?: string): { state: "absent" } | { state: "unreadable" } | { state: "loaded"; file: FileChangeSessionFile } {
  if (!isValidId(sessionId)) return { state: "absent" };
  const writer = fileChangesStore(agentDir);
  const target = path.join(writer.root, "sessions", `${sessionId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
  if (!existsSync(target)) return { state: "absent" };
  const file = writer.loadSession(sessionId);
  return file ? { state: "loaded", file } : { state: "unreadable" };
}

export function readChangeText(hash: string | undefined, agentDir?: string): string | null {
  if (!hash) return null;
  const bytes = fileChangesStore(agentDir).readBlob(hash);
  return bytes ? bytes.toString("utf8") : null;
}

/** Checks blob existence on disk without reading any blob bytes. */
export function hasChangeBlob(hash: string | undefined, agentDir?: string): boolean {
  if (!hash) return false;
  return fileChangesStore(agentDir).hasBlob(hash);
}

/** Every hash a session's records cite. */
function recordHashes(file: FileChangeSessionFile, into = new Set<string>()): Set<string> {
  for (const record of file.records) {
    for (const snapshot of [record.before, record.after, record.targetBefore]) {
      if (snapshot?.state === "captured" && snapshot.hash) into.add(snapshot.hash);
    }
  }
  return into;
}

/**
 * The sessions whose records a session's branch may cite: its own, then up
 * the chain — through each session file's `parentSession` header while the
 * file exists (a fork copies its source's entries with their ids), and
 * through a sidecar's `parentSessionId` where the source file is gone but
 * its history was kept for the forks that still show it.
 */
export async function referencedSessionIds(sessionFilePath: string | null | undefined, sessionId: string, agentDir?: string): Promise<string[]> {
  const ids = [sessionId];
  const seen = new Set<string>([sessionId]);
  const writer = fileChangesStore(agentDir);
  type Link = { id: string; file: string | null };
  const queue: Link[] = [{ id: sessionId, file: sessionFilePath ?? null }];
  while (queue.length > 0 && ids.length < MAX_PARENT_SESSIONS + 1) {
    const current = queue.shift()!;
    if (current.file && existsSync(current.file)) {
      let parentPath: string | undefined;
      try {
        parentPath = readSessionHeader(current.file)?.parentSession ?? undefined;
      } catch {
        parentPath = undefined;
      }
      if (parentPath && existsSync(parentPath)) {
        let parentId: string | undefined;
        try {
          parentId = readSessionHeader(parentPath)?.id;
        } catch {
          parentId = undefined;
        }
        if (parentId && !seen.has(parentId)) {
          seen.add(parentId);
          ids.push(parentId);
          queue.push({ id: parentId, file: parentPath });
        }
      }
    }
    const sidecar = writer.loadSession(current.id);
    const sidecarParent = sidecar?.parentSessionId;
    if (typeof sidecarParent === "string" && sidecarParent && !seen.has(sidecarParent)) {
      seen.add(sidecarParent);
      ids.push(sidecarParent);
      queue.push({ id: sidecarParent, file: null });
    }
  }
  return ids;
}

/** Hashes a live run still needs: holdings of a session whose lease beats (its process is alive and mid-run). */
function heldHashes(file: FileChangeSessionFile, now = Date.now(), agentDir?: string, into = new Set<string>()): Set<string> {
  if (!hasLiveLease(file.sessionId, now, agentDir)) return into;
  for (const holding of Object.values(file.holding ?? {})) {
    if (!holding || !Array.isArray(holding.hashes)) continue;
    for (const hash of holding.hashes) {
      if (typeof hash === "string") into.add(hash);
    }
  }
  return into;
}

/** The session's capture process beat its lease within the TTL: one of its runs may be active. */
function hasLiveLease(sessionId: string, now = Date.now(), agentDir?: string): boolean {
  const lease = fileChangesStore(agentDir).readLease(sessionId);
  return Boolean(lease && typeof lease.heartbeat === "number" && now - lease.heartbeat <= LEASE_TTL_MS);
}

function isValidId(sessionId: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/.test(sessionId);
}

interface MaintenanceState { lastRun: number }
const maintenanceKey = Symbol.for("pi-web:file-changes-maintenance");

/**
 * The collector. Two phases, so a writer in another process never loses a
 * blob it is about to cite:
 *
 * 1. Blobs no existing session cites (records, or holdings whose lease
 *    beats) and that are past the write grace become tombstones — an atomic
 *    rename. A writer that writes or reads such a hash restores it.
 * 2. Tombstones older than TOMBSTONE_TTL_MS (by the moment their name
 *    records) that no session still cites are deleted; one that is cited
 *    again is restored, one whose live blob is back is redundant and goes.
 *
 * Deletion only ever removes a tombstone — never a live blob — and only a
 * tombstone old enough that its hash was unreferenced for a day. A writer
 * that needs the hash restores the tombstone (an atomic rename of that very
 * path); if the collector's unlink wins the race the writer reads nothing and
 * the reader reports that snapshot as expired, never a wrong content. A
 * restore followed by a second collector's tombstone makes a new generation;
 * the writer's post-publish check restores the current one again, and the
 * stale generation is deleted in phase two once the live blob is back. What
 * this does not rule out: a tombstone deleted in the moment between a
 * writer's restore check and its read — the reader then reports the snapshot
 * as expired, which is a loss of that snapshot, bounded by a day of the hash
 * being unreferenced first.
 *
 * The quota counts live blobs; tombstones are reported beside it. Unreferenced
 * blobs are collected first; only when that is not enough do whole session
 * files go, oldest first — never a session with a live lease (re-checked
 * under the session's lock, right before the delete), never one whose removal
 * frees nothing (every blob of it is kept by another session), and by the
 * bytes its removal actually frees, so shared blobs do not make it doom more
 * sessions than the quota needs. After the removals the collector re-reads
 * what exists before touching any blob: a session file that would not delete
 * — or whose lock another process holds — keeps its blobs.
 */
export function maintainFileChangesStore(options: { force?: boolean; agentDir?: string; quotaBytes?: number; now?: number; lockWaitMs?: number } = {}): { prunedAt?: number; ran: boolean; tombstoneBytes?: number; skippedBusy?: string[]; lockErrors?: string[] } {
  const state = (globalThis as unknown as Record<symbol, MaintenanceState>)[maintenanceKey] ?? { lastRun: 0 };
  (globalThis as unknown as Record<symbol, MaintenanceState>)[maintenanceKey] = state;
  const now = options.now ?? Date.now();
  if (!options.force && now - state.lastRun < 60 * 60 * 1000) return { ran: false };
  state.lastRun = now;
  const writer = fileChangesStore(options.agentDir);
  const quota = options.quotaBytes ?? FILE_CHANGES_QUOTA_BYTES;
  let sessions;
  try {
    sessions = writer.listSessions();
  } catch {
    return { ran: true };
  }
  // Whether this pass changed what the store holds: only then does the store
  // revision move (and with it every cached list).
  let changed = false;
  const protectedHashes = (files: FileChangeSessionFile[]): Set<string> => {
    const hashes = new Set<string>();
    for (const file of files) {
      recordHashes(file, hashes);
      heldHashes(file, now, options.agentDir, hashes);
    }
    return hashes;
  };

  // Phase one: tombstone what nothing cites, past the grace. The grace is
  // re-read from the file itself: a writer that just reused the blob touched it.
  let protectedSet = protectedHashes(sessions.map((session) => session.file));
  let blobs = writer.listBlobs();
  for (const blob of blobs) {
    if (protectedSet.has(blob.hash)) continue;
    if (now - freshMtime(blob) < BLOB_GRACE_MS) continue;
    if (writer.tombstoneBlob(blob.hash, now)) changed = true;
  }
  blobs = writer.listBlobs();

  // Quota: live blobs are what counts. Sessions go oldest first, each only
  // while its removal actually frees bytes towards the quota — computed
  // against the set already chosen, so a blob every remaining session keeps
  // frees nothing until its last owner goes, and the pass converges instead
  // of skipping every owner forever. Sessions with a live lease are never
  // candidates: their bytes stay counted, as do blobs too young to collect.
  const blobSize = new Map(blobs.map((blob) => [blob.hash, blob.size]));
  const uncollectable = new Set(blobs.filter((blob) => now - freshMtime(blob) < BLOB_GRACE_MS).map((blob) => blob.hash));
  let total = blobs.reduce((sum, blob) => sum + blob.size, 0);
  let prunedAt: number | undefined;
  const doomed = new Set<string>();
  const sessionHashes = new Map<string, Set<string>>();
  for (const session of sessions) {
    const hashes = new Set<string>();
    recordHashes(session.file, hashes);
    heldHashes(session.file, now, options.agentDir, hashes);
    sessionHashes.set(session.file.sessionId, hashes);
  }
  const protectedBytes = () => {
    const kept = new Set<string>(uncollectable);
    for (const session of sessions) {
      if (doomed.has(session.file.sessionId)) continue;
      for (const hash of sessionHashes.get(session.file.sessionId) ?? []) kept.add(hash);
    }
    let bytes = 0;
    for (const hash of kept) bytes += blobSize.get(hash) ?? 0;
    return bytes;
  };
  if (total > quota) {
    // A blob nothing cites is collected first (already tombstoned above); what
    // remains is re-read, so sessions are only removed for bytes that need them.
    total = protectedBytes();
    const candidates = [...sessions]
      .filter((session) => !hasLiveLease(session.file.sessionId, now, options.agentDir))
      .sort((a, b) => a.file.updatedAt - b.file.updatedAt);
    let progress = true;
    while (total > quota && progress) {
      progress = false;
      for (const session of candidates) {
        const id = session.file.sessionId;
        if (doomed.has(id)) continue;
        if (hasLiveLease(id, now, options.agentDir)) continue;
        // What this session's removal frees now: blobs no other surviving session keeps.
        let frees = 0;
        for (const hash of sessionHashes.get(id) ?? []) {
          if (uncollectable.has(hash)) continue;
          const otherOwner = sessions.some((other) => other.file.sessionId !== id && !doomed.has(other.file.sessionId) && (sessionHashes.get(other.file.sessionId) ?? new Set()).has(hash));
          if (!otherOwner) frees += blobSize.get(hash) ?? 0;
        }
        if (frees === 0) continue;
        doomed.add(id);
        total -= frees;
        progress = true;
        if (total <= quota) break;
      }
    }
    if (total > quota) {
      // What is left over is held by blobs that only candidate sessions keep,
      // each shared by several of them: no single owner frees anything, so
      // the group of last owners goes together — and only if that meets the
      // quota; a live lease or a young blob keeps its bytes out of the group.
      const groupHashes = new Set<string>();
      for (const session of candidates) {
        const id = session.file.sessionId;
        if (doomed.has(id)) continue;
        for (const hash of sessionHashes.get(id) ?? []) {
          if (uncollectable.has(hash)) continue;
          const nonCandidateOwner = sessions.some((other) => other.file.sessionId !== id && !candidates.includes(other) && (sessionHashes.get(other.file.sessionId) ?? new Set()).has(hash));
          if (!nonCandidateOwner) groupHashes.add(hash);
        }
      }
      let groupBytes = 0;
      for (const hash of groupHashes) groupBytes += blobSize.get(hash) ?? 0;
      if (groupBytes > 0 && total - groupBytes <= quota) {
        for (const session of candidates) {
          const id = session.file.sessionId;
          if (doomed.has(id)) continue;
          if ([...(sessionHashes.get(id) ?? [])].some((hash) => groupHashes.has(hash))) doomed.add(id);
        }
        total -= groupBytes;
      }
    }
  }
  const skippedBusy: string[] = [];
  const lockErrors: string[] = [];
  {
    const removed: string[] = [];
    for (const sessionId of doomed) {
      // Under the session's lock (the capture persists and publishes its
      // lease under it too): a run that started on this session since the
      // snapshot (its lease beats now) keeps its file, and a lock another
      // process holds means it is being written — not ours to remove this
      // pass. A lock the store cannot give at all (not contention) is
      // reported as such; the file stays either way.
      const outcome = writer.withSessionLock(sessionId, () => {
        if (hasLiveLease(sessionId, now, options.agentDir)) return "live";
        try {
          writer.deleteSession(sessionId);
          return "removed";
        } catch {
          // A file that would not delete keeps its blobs: it still exists below.
          return "kept";
        }
      }, { waitMs: options.lockWaitMs ?? LOCK_WAIT_MS });
      if (!outcome.ok) {
        (outcome.reason === "busy" ? skippedBusy : lockErrors).push(sessionId);
        continue;
      }
      if (outcome.value === "removed") {
        removed.push(sessionId);
        changed = true;
      }
    }
    if (removed.length > 0) {
      prunedAt = now;
      // The removed sessions' blobs that nothing else cites follow (phase one for them).
      let survivors: FileChangeSessionFile[];
      try {
        survivors = writer.listSessions().map((session) => session.file);
      } catch {
        survivors = [];
      }
      protectedSet = protectedHashes(survivors);
      for (const blob of writer.listBlobs()) {
        if (protectedSet.has(blob.hash)) continue;
        if (now - freshMtime(blob) < BLOB_GRACE_MS) continue;
        if (writer.tombstoneBlob(blob.hash, now)) changed = true;
      }
    }
  }

  // Phase two: tombstones old enough that nothing cites are deleted; cited ones return.
  let liveFiles: FileChangeSessionFile[];
  try {
    liveFiles = writer.listSessions().map((session) => session.file);
  } catch {
    return { ran: true, prunedAt };
  }
  protectedSet = protectedHashes(liveFiles);
  const liveHashes = new Set(writer.listBlobs().map((blob) => blob.hash));
  for (const tomb of writer.listTombstones()) {
    if (liveHashes.has(tomb.hash)) {
      // The blob is back (a writer restored it): this generation is redundant.
      if (writer.deleteTombstone(tomb.path)) changed = true;
      continue;
    }
    if (protectedSet.has(tomb.hash)) {
      writer.ensureBlobs([tomb.hash]);
      continue;
    }
    if (now - tomb.tombstonedAt >= TOMBSTONE_TTL_MS && writer.deleteTombstone(tomb.path)) changed = true;
  }
  const heldBytes = writer.tombstoneBytes();
  try {
    const notice = writer.readNotice();
    // The store's revision moves whenever the collector changed what it holds
    // (a blob tombstoned or deleted, a session removed): readers key their
    // computed lists on it, so a list cached before a pruning is not served
    // with counts for snapshots that are gone.
    const revision = changed ? (notice?.revision ?? 0) + 1 : (notice?.revision ?? 0);
    writer.writeNotice({ ...notice, revision, ...(prunedAt !== undefined ? { prunedAt } : {}), tombstoneBytes: heldBytes });
  } catch {
    // The notice is a courtesy; the pruning itself is done.
  }
  return {
    ran: true,
    prunedAt,
    tombstoneBytes: heldBytes,
    ...(skippedBusy.length > 0 ? { skippedBusy } : {}),
    ...(lockErrors.length > 0 ? { lockErrors } : {}),
  };
}

/** The store's revision: changes whenever the collector changed what the store holds; 0 when nothing was collected yet. */
export function readStoreRevision(agentDir?: string): number {
  return readStoreNotice(agentDir)?.revision ?? 0;
}

/** The blob's mtime as it is now (a writer that reused it touched it a moment ago). */
function freshMtime(blob: { path: string; mtimeMs: number }): number {
  try {
    return statSync(blob.path).mtimeMs;
  } catch {
    return blob.mtimeMs;
  }
}

/** What a history retention ended in: done (a link was written, or none was needed), or not done — with the session whose lock was busy or whose file the store refused. */
export type HistoryRetention =
  | { ok: true; linked: boolean }
  | { ok: false; reason: "busy" | "error"; sessionId: string; error?: Error };

/**
 * Makes a deleted session's history reachable from the fork that still shows
 * its entries: the fork's sidecar names the deleted session as its parent,
 * and the deleted session's sidecar — kept for that reason — names its own
 * parent while its file can still be read. Called by session deletion before
 * the source file goes, and the deletion waits for the answer:
 *
 * - a source whose sidecar holds nothing a fork could reach (no records, no
 *   run notes, no parent of its own) needs no link: `{ ok: true, linked:
 *   false }`, and nothing is written;
 * - otherwise each link is written under its session's lock (the capture of
 *   the fork may be persisting that file in another process). A lock another
 *   process holds for longer than the wait, or a write the store refuses, is
 *   `{ ok: false }` naming the session — the caller then keeps the source,
 *   so the fork's history stays reachable exactly as it was, and the
 *   deletion is retried later.
 */
export function retainFileChangesHistory(forSessionId: string, deletedSessionId: string, deletedFilePath?: string | null, agentDir?: string, options: { lockWaitMs?: number } = {}): HistoryRetention {
  if (!isValidId(forSessionId) || !isValidId(deletedSessionId) || forSessionId === deletedSessionId) {
    return { ok: false, reason: "error", sessionId: deletedSessionId, error: new Error("history retention needs two different valid session ids") };
  }
  const writer = fileChangesStore(agentDir);
  const waitMs = options.lockWaitMs ?? LOCK_WAIT_MS;
  const deletedFile = writer.loadSession(deletedSessionId);
  // Nothing a fork could reach — no records, no run notes, no parent of its own: no link needed, nothing written.
  if (!deletedFile || (deletedFile.records.length === 0 && Object.keys(deletedFile.runs).length === 0 && !deletedFile.parentSessionId)) return { ok: true, linked: false };
  // The deleted source's own parent link, while its file can still be read:
  // the chain the fork will follow must not stop at the source.
  const deleted = lockStep(deletedSessionId, () => {
    const file = writer.loadSession(deletedSessionId);
    if (!file || file.parentSessionId || !deletedFilePath || !existsSync(deletedFilePath)) return;
    let grandparentId: string | undefined;
    try {
      const grandparentPath = readSessionHeader(deletedFilePath)?.parentSession;
      grandparentId = grandparentPath && existsSync(grandparentPath) ? readSessionHeader(grandparentPath)?.id : undefined;
    } catch {
      grandparentId = undefined;
    }
    if (grandparentId && grandparentId !== deletedSessionId) {
      file.parentSessionId = grandparentId;
      writer.saveSession(file);
    }
  });
  if (!deleted.ok) return deleted;
  const fork = lockStep(forSessionId, () => {
    const file = writer.loadSession(forSessionId);
    if (file?.parentSessionId) return false;
    const next: FileChangeSessionFile = file ?? { v: 1, sessionId: forSessionId, cwd: "", updatedAt: Date.now(), runs: {}, records: [] };
    next.parentSessionId = deletedSessionId;
    next.updatedAt = Date.now();
    writer.saveSession(next);
    return true;
  });
  return fork.ok ? { ok: true, linked: fork.value } : fork;

  function lockStep<T>(sessionId: string, step: () => T): { ok: true; value: T } | { ok: false; reason: "busy" | "error"; sessionId: string; error?: Error } {
    try {
      const outcome = writer.withSessionLock(sessionId, step, { waitMs });
      if (outcome.ok) return { ok: true, value: outcome.value };
      return { ok: false, reason: outcome.reason === "busy" ? "busy" : "error", sessionId, ...(outcome.error ? { error: outcome.error } : {}) };
    } catch (error) {
      return { ok: false, reason: "error", sessionId, error: error instanceof Error ? error : new Error(String(error)) };
    }
  }
}

/**
 * Removes deleted sessions' records — except a source whose history a
 * surviving fork still cites through `parentSessionId` — then collects the
 * blobs nothing keeps. Each delete runs under the session's lock; one that
 * is held by another process (or that the store cannot lock) keeps its file
 * this time (reported with the retained ones; the quota pass removes it
 * later as an old session without a live lease).
 */
export function pruneSessionChanges(sessionIds: readonly string[], agentDir?: string, options: { lockWaitMs?: number } = {}): { retained: string[] } {
  const writer = fileChangesStore(agentDir);
  const waitMs = options.lockWaitMs ?? LOCK_WAIT_MS;
  const wanted = new Set(sessionIds.filter(isValidId));
  const retained: string[] = [];
  // A deleted session stays while any other sidecar names it as parent (transitively).
  const sidecars = writer.listSessions().map((session) => session.file);
  const cited = new Set<string>();
  const visit = (file: FileChangeSessionFile) => {
    const parent = file.parentSessionId;
    if (!parent || cited.has(parent)) return;
    cited.add(parent);
    const parentFile = sidecars.find((candidate) => candidate.sessionId === parent);
    if (parentFile) visit(parentFile);
  };
  for (const file of sidecars) if (!wanted.has(file.sessionId)) visit(file);
  for (const sessionId of wanted) {
    if (cited.has(sessionId)) {
      retained.push(sessionId);
      continue;
    }
    const outcome = writer.withSessionLock(sessionId, () => {
      try {
        writer.deleteSession(sessionId);
        return true;
      } catch {
        // Never there, or not ours to delete.
        return false;
      }
    }, { waitMs });
    if (!outcome.ok) retained.push(sessionId);
  }
  maintainFileChangesStore({ force: true, agentDir, lockWaitMs: waitMs });
  return { retained };
}

export function readStoreNotice(agentDir?: string): { prunedAt?: number; tombstoneBytes?: number; revision?: number } | null {
  try {
    return fileChangesStore(agentDir).readNotice();
  } catch {
    return null;
  }
}
