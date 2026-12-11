/**
 * Maps a session's displayed turns to their file changes: the captured
 * records of the turn's calls (this session's and, through the fork chain,
 * its sources' records for entries the branch still holds), and — only for
 * turns no capture covers — the transcript's own account. The active branch
 * is taken from the entries and leaf the caller read (the live CLI's when
 * the session runs), never from the file's tail.
 *
 * Three separated read paths:
 * 1. `listSessionChanges`: pure metadata list — zero blob reads, zero diffs,
 *    zero expensive legacy patch parses.
 * 2. `computeTurnChangeStats`: on-demand per-turn line counting executed in the
 *    bounded worker pool (`diff-pool.ts`), without constructing FileDiffMetadata.
 * 3. `computeTurnChangeDetailAsync`: on-demand single-file full diff detail
 *    executed at highest priority in the bounded worker pool.
 */
import path from "path";
import type { SessionEntry } from "../types";
import { getEntryTurnAnchors } from "./turn-anchors.mjs";
import { computeNetChange, summarizeNetChangeMetadata, type DiffBudget } from "./net-change";
import { legacyChangeMetadataForTurn, legacyChangesForTurn, legacyRawChangesForTurn } from "./legacy";
import {
  DIFF_PRIORITY_STATS_LATEST,
  DIFF_PRIORITY_STATS_VISIBLE,
  FileChangesPoolError,
  getFileChangesDiffPool,
  type FileChangesDiffPool,
} from "./diff-pool";
import { resolveChangeStatsStatus } from "./stats-status";
import type {
  FileChangeRecord,
  FileChangeSessionFile,
  SessionChangeList,
  TurnChangeDetail,
  TurnChangeList,
  TurnChangeStatsResponse,
  TurnChangeSummary,
} from "./types";

export interface RecordSource {
  sessionId: string;
  /** null when the file exists but cannot be read (reported, not hidden). */
  file: FileChangeSessionFile | null;
  unreadable?: boolean;
}

export interface SessionChangeSource {
  sessionId: string;
  entries: SessionEntry[];
  leafId: string | null;
  cwd?: string;
  /** Store agent directory: passed to the diff worker so blobs are read off the main thread. */
  agentDir?: string;
  records: RecordSource[];
  readText: (hash: string) => string | null;
  /**
   * The store's revision when the records were read: it moves whenever the
   * collector removed a blob or a session.
   */
  storeRevision?: number;
  /** Whether a snapshot still exists in the store (no bytes read). */
  hasText?: (hash: string) => boolean;
}

interface Turn {
  anchorEntryId: string;
  entries: SessionEntry[];
}

export type BranchState = SessionChangeList["branch"];

export interface Branch { entries: SessionEntry[]; state: BranchState }

const STATUS_ORDER: Record<string, number> = {
  added: 0,
  deleted: 1,
  renamed: 2,
  modified: 3,
  partial: 4,
  "post-only": 5,
};

function sortSummaries(changes: TurnChangeSummary[]): void {
  changes.sort((a, b) => (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9) || a.path.localeCompare(b.path));
}

/**
 * The branch from its root to `leafId`, by parent links. A null leaf is the
 * SDK's empty branch (nothing to show); an explicit leaf that is not an
 * entry is an error, never a silent fall back to the file's tail — the tail
 * may be an abandoned branch, and showing it would be showing the wrong one.
 */
export function resolveBranch(entries: SessionEntry[], leafId: string | null | undefined): Branch {
  if (leafId === null || leafId === undefined) return { entries: [], state: "empty" };
  const byId = new Map(entries.map((entry) => [entry.id, entry] as const));
  if (!byId.has(leafId)) return { entries: [], state: "unknown-leaf" };
  return { entries: branchEntries(entries, leafId), state: "ok" };
}

/** The branch state a source's leaf resolves to, for callers that must refuse an unknown leaf before answering. */
export function branchStateOf(source: Pick<SessionChangeSource, "entries" | "leafId">): BranchState {
  return resolveBranch(source.entries, source.leafId).state;
}

/** The entry chain from the root to `leafId`; empty when the leaf is not an entry. */
export function branchEntries(entries: SessionEntry[], leafId: string | null): SessionEntry[] {
  const byId = new Map(entries.map((entry) => [entry.id, entry] as const));
  const start = leafId && byId.has(leafId) ? leafId : null;
  if (!start) return [];
  const chain: SessionEntry[] = [];
  const seen = new Set<string>();
  for (let current = byId.get(start); current && !seen.has(current.id); current = current.parentId ? byId.get(current.parentId) : undefined) {
    seen.add(current.id);
    chain.push(current);
  }
  return chain.reverse();
}

export function splitIntoTurns(branch: SessionEntry[]): Turn[] {
  const turns: Turn[] = [];
  let current: Turn | null = null;
  const anchors = getEntryTurnAnchors(branch);
  for (const [index, entry] of branch.entries()) {
    if (anchors[index]) {
      current = { anchorEntryId: entry.id, entries: [entry] };
      turns.push(current);
      continue;
    }
    if (current) current.entries.push(entry);
  }
  return turns;
}

function anchoredRecord(record: FileChangeRecord, files: FileChangeSessionFile[]): string | null {
  if (record.anchorEntryId) return record.anchorEntryId;
  const run = files.find((file) => file.sessionId === record.sessionId)?.runs[record.runId];
  return run?.anchorEntryId ?? null;
}

/**
 * Old captures used only context-free anchors. Their recorded assistant entry
 * identifies the turn under today's display rules, but both original anchor and
 * assistant must still belong to this branch (including a fork's copied entries).
 * Records without an assistant keep their recorded anchor; no snapshot is inferred.
 */
function recordTurnAnchor(record: FileChangeRecord, files: FileChangeSessionFile[], entryTurns: Map<string, string>): string | null {
  const anchor = anchoredRecord(record, files);
  if (!anchor || !entryTurns.has(anchor)) return null;
  return record.assistantEntryId ? entryTurns.get(record.assistantEntryId) ?? null : anchor;
}

function turnMap(turns: Turn[]): Map<string, string> {
  return new Map(turns.flatMap((turn) => turn.entries.map((entry) => [entry.id, turn.anchorEntryId] as const)));
}

function recordFlags(record: FileChangeRecord, files: FileChangeSessionFile[]): string[] {
  const run = files.find((file) => file.sessionId === record.sessionId)?.runs[record.runId];
  return run?.flags ?? [];
}

function summarizeCapturedMetadata(
  records: FileChangeRecord[],
  files: FileChangeSessionFile[],
  flags: string[],
  isSensitive?: (target: string) => boolean,
): TurnChangeSummary {
  const meta = summarizeNetChangeMetadata(records, { isSensitive });
  flags.push(...records.flatMap((record) => recordFlags(record, files)));
  if (!meta) {
    return {
      path: records[0].path,
      status: "unavailable",
      added: null,
      removed: null,
      statsStatus: "unavailable",
      flags: [],
      source: "captured",
      revision: `c:empty:${records[0].path}`,
    };
  }
  return {
    path: meta.path,
    renamedFrom: meta.renamedFrom,
    status: meta.status,
    added: meta.added,
    removed: meta.removed,
    statsStatus: meta.statsStatus,
    revision: meta.revision,
    flags: meta.flags,
    source: "captured",
  };
}

/**
 * Groups a turn's records per final path. A rename's records name the
 * destination; a record on the old path before the move joins that group.
 */
export function groupRecordsByPath(records: FileChangeRecord[]): Map<string, FileChangeRecord[]> {
  const groups = new Map<string, FileChangeRecord[]>();
  for (const record of records) {
    const key = record.path;
    const group = groups.get(key) ?? [];
    group.push(record);
    groups.set(key, group);
  }
  // A file recorded at its old name, then moved: the move's record carries `renamedFrom`.
  for (const [key, group] of groups) {
    const move = group.find((record) => record.renamedFrom && record.renamedFrom !== key);
    if (!move || !move.renamedFrom) continue;
    const old = groups.get(move.renamedFrom);
    if (!old) continue;
    group.unshift(...old);
    groups.delete(move.renamedFrom);
  }
  return groups;
}

/**
 * Cached metadata lists keyed by branch leaf and record files' state.
 * Because metadata lists read no blobs and perform no diffs, misses are cheap
 * too, and hits avoid re-grouping large transcripts across repeated polls.
 */
const listCache = new Map<string, SessionChangeList>();
const LIST_CACHE_LIMIT = 32;

function listCacheKey(source: SessionChangeSource): string {
  const files = source.records.map((item) => {
    const file = item.file;
    if (!file) return `${item.sessionId}:${item.unreadable ? "?" : "-"}`;
    const last = file.records.at(-1)?.id ?? "";
    return `${item.sessionId}:${file.updatedAt}:${Object.keys(file.runs).length}:${file.records.length}:${last}`;
  }).join("|");
  return `${source.sessionId}\n${source.leafId ?? ""}\n${source.cwd ?? ""}\n${source.entries.length}\n${source.storeRevision ?? 0}\n${files}`;
}

export function resetSessionChangeListCacheForTests() {
  listCache.clear();
}

export interface ListSessionChangesOptions {
  /** Retained for type compatibility; metadata listing performs zero diff work. */
  diffBudget?: DiffBudget;
  isSensitive?: (target: string) => boolean;
}

/**
 * Pure metadata list of a session's active branch turns and their changed
 * paths/statuses. Reads zero blobs, runs zero diffs, and performs zero
 * expensive legacy patch parses.
 */
export function listSessionChanges(source: SessionChangeSource, options: ListSessionChangesOptions = {}): SessionChangeList {
  const canCache = options.isSensitive === undefined;
  const key = canCache ? listCacheKey(source) : null;
  if (key) {
    const cached = listCache.get(key);
    if (cached) {
      return { ...cached, store: { ...cached.store } };
    }
  }
  const list = computeSessionChangeMetadata(source, options.isSensitive);
  if (key) {
    if (listCache.size >= LIST_CACHE_LIMIT) listCache.delete(listCache.keys().next().value as string);
    listCache.set(key, list);
  }
  return { ...list, store: { ...list.store } };
}

function computeTurnRevision(flags: readonly string[], changes: readonly TurnChangeSummary[]): string {
  const parts = [flags.join(","), ...changes.map((change) => `${change.path}=${change.revision ?? change.status}`)];
  return parts.join(";");
}

function computeSessionChangeMetadata(
  source: SessionChangeSource,
  isSensitive?: (target: string) => boolean,
): SessionChangeList {
  const branch = resolveBranch(source.entries, source.leafId);
  const turns = splitIntoTurns(branch.entries);
  const entryTurns = turnMap(turns);
  const files = source.records.map((item) => item.file).filter((file): file is FileChangeSessionFile => Boolean(file));
  const captured = new Map<string, FileChangeRecord[]>();
  for (const file of files) {
    for (const record of file.records) {
      const anchor = recordTurnAnchor(record, files, entryTurns);
      if (!anchor) continue;
      const list = captured.get(anchor) ?? [];
      list.push(record);
      captured.set(anchor, list);
    }
  }
  const runFlagsAt = (anchorEntryId: string): string[] => files.flatMap((file) =>
    Object.values(file.runs).filter((run) => run.anchorEntryId === anchorEntryId).flatMap((run) => run.flags));
  // Runs whose anchor is not a displayed turn of this branch (no tool ran, or
  // the branch moved) still carry the reason the capture is incomplete; the
  // list keeps it so the UI can say it once instead of dropping it.
  const turnAnchors = new Set(turns.map((turn) => turn.anchorEntryId));
  const captureNotes = [...new Set(files.flatMap((file) =>
    Object.values(file.runs).filter((run) => !run.anchorEntryId || !turnAnchors.has(run.anchorEntryId)).flatMap((run) => run.flags)))];
  let anyCaptured = false;
  const lists: TurnChangeList[] = turns.map((turn) => {
    const records = captured.get(turn.anchorEntryId) ?? [];
    const flags: string[] = [...runFlagsAt(turn.anchorEntryId)];
    const changes: TurnChangeSummary[] = [];
    if (records.length > 0) {
      anyCaptured = true;
      for (const group of groupRecordsByPath(records).values()) {
        changes.push(summarizeCapturedMetadata(group, files, flags, isSensitive));
      }
    } else {
      for (const legacy of legacyChangeMetadataForTurn(turn.entries, source.cwd)) {
        changes.push({
          path: legacy.path,
          status: legacy.kind,
          added: legacy.added,
          removed: legacy.removed,
          statsStatus: legacy.statsStatus,
          revision: legacy.revision,
          flags: [],
          source: "legacy",
        });
      }
    }
    sortSummaries(changes);
    const uniqueFlags = [...new Set(flags)];
    return {
      anchorEntryId: turn.anchorEntryId,
      changes,
      flags: uniqueFlags,
      revision: computeTurnRevision(uniqueFlags, changes),
    };
  });
  const unreadable = source.records.filter((item) => item.unreadable).map((item) => item.sessionId);
  return {
    version: 1,
    branch: branch.state,
    leafId: source.leafId ?? null,
    source: anyCaptured ? "captured" : lists.some((turn) => turn.changes.length > 0) ? "legacy" : "none",
    turns: lists,
    store: {
      ...(unreadable.length > 0 ? { unreadable } : {}),
      ...(captureNotes.length > 0 ? { captureNotes } : {}),
    },
  };
}

/**
 * Bounds how many files a single turn's stats call submits concurrently to the
 * diff worker pool so large turns (>64 changed files) stream through cleanly
 * instead of tripping the pool's bounded queue limit.
 */
const TURN_STATS_SUBMIT_CONCURRENCY = 8;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignal | undefined,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (true) {
      if (signal?.aborted) {
        throw Object.assign(new Error("The turn stats request was aborted"), { name: "AbortError" });
      }
      const index = nextIndex;
      if (index >= items.length) return;
      nextIndex += 1;
      results[index] = await mapper(items[index]);
    }
  }));
  return results;
}

export interface ComputeTurnStatsOptions {
  priority?: "latest" | "visible";
  signal?: AbortSignal;
  pool?: FileChangesDiffPool;
  isSensitive?: (target: string) => boolean;
}

/**
 * On-demand line-count stats for ONE displayed turn on the active branch.
 * Offloads all blob reads and count-only diffs to the bounded worker pool,
 * never constructing FileDiffMetadata.
 */
export async function computeTurnChangeStats(
  source: SessionChangeSource,
  anchorEntryId: string,
  options: ComputeTurnStatsOptions = {},
): Promise<TurnChangeStatsResponse | null> {
  const branch = resolveBranch(source.entries, source.leafId);
  if (branch.state !== "ok") return null;
  const turns = splitIntoTurns(branch.entries);
  const turn = turns.find((item) => item.anchorEntryId === anchorEntryId);
  if (!turn) return null;

  const entryTurns = turnMap(turns);
  const files = source.records.map((item) => item.file).filter((file): file is FileChangeSessionFile => Boolean(file));
  const records = files.flatMap((file) => file.records)
    .filter((record) => recordTurnAnchor(record, files, entryTurns) === anchorEntryId);

  const pool = options.pool ?? getFileChangesDiffPool();
  const priority = options.priority === "visible" ? DIFF_PRIORITY_STATS_VISIBLE : DIFF_PRIORITY_STATS_LATEST;
  let incomplete = false;
  const changes: TurnChangeSummary[] = [];

  if (records.length > 0) {
    const groups = [...groupRecordsByPath(records).values()];
    const results = await mapWithConcurrency(groups, TURN_STATS_SUBMIT_CONCURRENCY, options.signal, async (group): Promise<TurnChangeSummary> => {
      const meta = summarizeNetChangeMetadata(group, { isSensitive: options.isSensitive });
      if (!meta) {
        return {
          path: group[0].path,
          status: "unavailable",
          added: null,
          removed: null,
          statsStatus: "unavailable",
          flags: [],
          source: "captured",
        };
      }
      if (!meta.needsStatsWorker) {
        return {
          path: meta.path,
          renamedFrom: meta.renamedFrom,
          status: meta.status,
          added: meta.added,
          removed: meta.removed,
          statsStatus: meta.statsStatus,
          revision: meta.revision,
          flags: meta.flags,
          source: "captured",
        };
      }
      // In production `agentDir` is set so the worker reads blobs off the main thread.
      // Only in-memory unit tests without `agentDir` pass inline text via `readText`.
      const useInline = !source.agentDir;
      const beforeText = useInline && meta.before.hash ? source.readText(meta.before.hash) : undefined;
      const afterText = useInline && meta.after.hash ? source.readText(meta.after.hash) : undefined;
      try {
        const computed = await pool.computeCapturedStats({
          agentDir: source.agentDir,
          status: meta.status,
          beforeHash: meta.before.hash,
          afterHash: meta.after.hash,
          beforeText,
          afterText,
        }, { priority, signal: options.signal });
        return {
          path: meta.path,
          renamedFrom: meta.renamedFrom,
          status: computed.status,
          added: computed.added,
          removed: computed.removed,
          statsStatus: computed.statsStatus,
          revision: meta.revision,
          flags: [...new Set([...meta.flags, ...computed.flags])],
          source: "captured",
        };
      } catch (error) {
        if ((error as { name?: unknown })?.name === "AbortError") throw error;
        if (error instanceof FileChangesPoolError && error.retryable) {
          incomplete = true;
          return {
            path: meta.path,
            renamedFrom: meta.renamedFrom,
            status: meta.status,
            added: null,
            removed: null,
            statsStatus: "pending",
            revision: meta.revision,
            flags: meta.flags,
            source: "captured",
          };
        }
        throw error;
      }
    });
    changes.push(...results);
  } else {
    const raws = legacyRawChangesForTurn(turn.entries, source.cwd);
    const results = await mapWithConcurrency(raws, TURN_STATS_SUBMIT_CONCURRENCY, options.signal, async (raw): Promise<TurnChangeSummary> => {
      if (raw.kind !== "partial" || !raw.patch) {
        return {
          path: raw.path,
          status: raw.kind,
          added: null,
          removed: null,
          statsStatus: "unavailable",
          revision: raw.revision,
          flags: [],
          source: "legacy",
        };
      }
      try {
        const counted = await pool.computeLegacyStats({ patch: raw.patch }, { priority, signal: options.signal });
        return {
          path: raw.path,
          status: raw.kind,
          added: counted.added,
          removed: counted.removed,
          statsStatus: "ready",
          revision: raw.revision,
          flags: [],
          source: "legacy",
        };
      } catch (error) {
        if ((error as { name?: unknown })?.name === "AbortError") throw error;
        if (error instanceof FileChangesPoolError && error.retryable) {
          incomplete = true;
          return {
            path: raw.path,
            status: raw.kind,
            added: null,
            removed: null,
            statsStatus: "pending",
            revision: raw.revision,
            flags: [],
            source: "legacy",
          };
        }
        throw error;
      }
    });
    changes.push(...results);
  }

  sortSummaries(changes);
  return {
    version: 1,
    anchorEntryId,
    leafId: source.leafId ?? null,
    changes,
    ...(incomplete ? { incomplete: true } : {}),
  };
}

export interface ComputeTurnDetailOptions {
  signal?: AbortSignal;
  pool?: FileChangesDiffPool;
  isSensitive?: (target: string) => boolean;
}

/**
 * On-demand full diff detail for ONE file in ONE turn on the active branch,
 * offloaded to the bounded worker pool at highest priority (`DETAIL`).
 */
export async function computeTurnChangeDetailAsync(
  source: SessionChangeSource,
  anchorEntryId: string,
  targetPath: string,
  options: ComputeTurnDetailOptions = {},
): Promise<TurnChangeDetail | null> {
  const branch = resolveBranch(source.entries, source.leafId);
  if (branch.state !== "ok") return null;
  const turns = splitIntoTurns(branch.entries);
  const turn = turns.find((item) => item.anchorEntryId === anchorEntryId);
  if (!turn) return null;

  const entryTurns = turnMap(turns);
  const files = source.records.map((item) => item.file).filter((file): file is FileChangeSessionFile => Boolean(file));
  const records = files.flatMap((file) => file.records)
    .filter((record) => recordTurnAnchor(record, files, entryTurns) === anchorEntryId);
  const group = groupRecordsByPath(records).get(targetPath);

  const pool = options.pool ?? getFileChangesDiffPool();

  if (group && group.length > 0) {
    const turnFlags = [...new Set(group.flatMap((record) => recordFlags(record, files)))];
    const meta = summarizeNetChangeMetadata(group, { isSensitive: options.isSensitive });
    if (!meta) return null;

    // Sensitive files yield zero content and never touch blobs or workers.
    if (meta.flags.includes("sensitive")) {
      return {
        path: meta.path,
        anchorEntryId,
        status: "unavailable",
        added: 0,
        removed: 0,
        flags: ["sensitive"],
        renamedFrom: meta.renamedFrom,
        steps: meta.steps,
        turnFlags,
        source: "captured",
      };
    }

    const beforeHash = meta.before.state === "captured" ? meta.before.hash : undefined;
    const afterHash = meta.after.state === "captured" ? meta.after.hash : undefined;

    if (!meta.canDiff && !beforeHash && !afterHash) {
      return {
        path: meta.path,
        anchorEntryId,
        status: meta.status,
        added: 0,
        removed: 0,
        flags: meta.flags,
        renamedFrom: meta.renamedFrom,
        steps: meta.steps,
        turnFlags,
        source: "captured",
      };
    }

    const useInline = !source.agentDir;
    const beforeText = useInline && beforeHash ? source.readText(beforeHash) : undefined;
    const afterText = useInline && afterHash ? source.readText(afterHash) : undefined;

    const computed = await pool.computeCapturedDetail({
      agentDir: source.agentDir,
      name: path.basename(meta.path),
      status: meta.status,
      mode: meta.canDiff ? "diff" : "snapshot-only",
      beforeHash,
      afterHash,
      beforeText,
      afterText,
    }, { signal: options.signal });

    const flags = [...new Set([...meta.flags, ...computed.flags])];
    const readable = !flags.includes("sensitive") && !flags.includes("snapshot-expired");

    return {
      path: meta.path,
      anchorEntryId,
      status: computed.status,
      added: computed.added,
      removed: computed.removed,
      flags,
      renamedFrom: meta.renamedFrom,
      steps: meta.steps,
      turnFlags,
      source: "captured",
      fileDiff: computed.fileDiff,
      before: readable && computed.beforeText !== undefined
        ? { name: path.basename(meta.renamedFrom ?? meta.path), contents: computed.beforeText }
        : undefined,
      after: readable && computed.afterText !== undefined
        ? { name: path.basename(meta.path) }
        : undefined,
      afterText: readable ? computed.afterText : undefined,
    };
  }

  const raw = legacyRawChangesForTurn(turn.entries, source.cwd).find((change) => change.path === targetPath);
  if (!raw) return null;

  let added = 0;
  let removed = 0;
  let fileDiff = undefined;
  if (raw.kind === "partial" && raw.patch) {
    const parsed = await pool.computeLegacyDetail(
      { patch: raw.patch, singlePatch: raw.singlePatch },
      { signal: options.signal },
    );
    added = parsed.added;
    removed = parsed.removed;
    fileDiff = parsed.fileDiff;
  }

  return {
    path: raw.path,
    anchorEntryId,
    status: raw.kind,
    fileDiff,
    added,
    removed,
    flags: [],
    steps: [],
    turnFlags: [],
    source: "legacy",
    patch: raw.patch,
    afterText: raw.afterText,
    patchText: raw.patchText,
  };
}

/**
 * Synchronous single-file detail (retained for existing pure unit tests).
 * Production HTTP routes call `computeTurnChangeDetailAsync` so parsing never
 * blocks the server main thread.
 */
export function turnChangeDetail(source: SessionChangeSource, anchorEntryId: string, targetPath: string): TurnChangeDetail | null {
  const turns = splitIntoTurns(resolveBranch(source.entries, source.leafId).entries);
  const turn = turns.find((item) => item.anchorEntryId === anchorEntryId);
  if (!turn) return null;
  const entryTurns = turnMap(turns);
  const files = source.records.map((item) => item.file).filter((file): file is FileChangeSessionFile => Boolean(file));
  const records = files.flatMap((file) => file.records)
    .filter((record) => recordTurnAnchor(record, files, entryTurns) === anchorEntryId);
  const group = groupRecordsByPath(records).get(targetPath);
  if (group && group.length > 0) {
    const flags = group.flatMap((record) => recordFlags(record, files));
    const net = computeNetChange(group, source.readText);
    if (!net) return null;
    const readable = !net.flags.includes("sensitive") && !net.flags.includes("snapshot-expired");
    const beforeText = readable && net.before.state === "captured" ? source.readText(net.before.hash!) : null;
    const afterText = readable && net.after.state === "captured" ? source.readText(net.after.hash!) : null;
    return {
      path: net.path,
      anchorEntryId,
      status: net.status,
      added: net.added,
      removed: net.removed,
      flags: net.flags,
      renamedFrom: net.renamedFrom,
      steps: net.steps,
      turnFlags: [...new Set(flags)],
      source: "captured",
      fileDiff: net.fileDiff,
      before: beforeText !== null ? { name: path.basename(net.renamedFrom ?? net.path), contents: beforeText } : undefined,
      after: afterText !== null ? { name: path.basename(net.path) } : undefined,
      afterText: afterText ?? undefined,
    };
  }
  const legacy = legacyChangesForTurn(turn.entries, source.cwd).find((change) => change.path === targetPath);
  if (!legacy) return null;
  return {
    path: legacy.path,
    anchorEntryId,
    status: legacy.kind,
    fileDiff: legacy.fileDiff,
    added: legacy.added,
    removed: legacy.removed,
    flags: [],
    steps: [],
    turnFlags: [],
    source: "legacy",
    patch: legacy.patch,
    afterText: legacy.afterText,
    patchText: legacy.patchText,
  };
}

/** Totals for a card header, summing only ready line counts. */
export function summarizeTotals(changes: TurnChangeSummary[]): { added: number; removed: number } {
  return changes.reduce((totals, change) => {
    if (resolveChangeStatsStatus(change) !== "ready") return totals;
    return {
      added: totals.added + (change.added ?? 0),
      removed: totals.removed + (change.removed ?? 0),
    };
  }, { added: 0, removed: 0 });
}
