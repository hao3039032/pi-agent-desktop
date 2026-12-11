/**
 * Maps a session's displayed turns to their file changes: the captured
 * records of the turn's calls (this session's and, through the fork chain,
 * its sources' records for entries the branch still holds), and — only for
 * turns no capture covers — the transcript's own account. The active branch
 * is taken from the entries and leaf the caller read (the live CLI's when
 * the session runs), never from the file's tail.
 */
import path from "path";
import type { SessionEntry } from "../types";
import { getEntryTurnAnchors } from "./turn-anchors.mjs";
import { computeNetChange, createDiffBudget, type DiffBudget } from "./net-change";
import { legacyChangesForTurn } from "./legacy";
import type { FileChangeRecord, FileChangeSessionFile, SessionChangeList, TurnChangeDetail, TurnChangeList, TurnChangeSummary } from "./types";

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
  records: RecordSource[];
  readText: (hash: string) => string | null;
  /**
   * The store's revision when the records were read: it moves whenever the
   * collector removed a blob or a session, so a cached list computed before
   * is not served after (its counts describe snapshots that are gone).
   */
  storeRevision?: number;
  /** Whether a snapshot still exists in the store (no bytes read): a cached list is re-checked against it, so a blob lost outside the collector is noticed too. */
  hasText?: (hash: string) => boolean;
}

interface Turn {
  anchorEntryId: string;
  entries: SessionEntry[];
}

export type BranchState = SessionChangeList["branch"];

export interface Branch { entries: SessionEntry[]; state: BranchState }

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

function summarizeCaptured(records: FileChangeRecord[], source: SessionChangeSource, flags: string[], diffBudget: DiffBudget): TurnChangeSummary {
  const net = computeNetChange(records, source.readText, { diffBudget });
  flags.push(...records.flatMap((record) => recordFlags(record, source.records.map((item) => item.file).filter((file): file is FileChangeSessionFile => Boolean(file)))));
  if (!net) {
    return { path: records[0].path, status: "unavailable", added: 0, removed: 0, flags: [], source: "captured" };
  }
  return {
    path: net.path,
    renamedFrom: net.renamedFrom,
    status: net.status,
    added: net.added,
    removed: net.removed,
    flags: net.flags,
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
 * Computed lists, keyed by what they were computed from: the branch leaf and
 * the record files' state (session id, update time, record count). A list
 * request after every tool end re-reads a session's records and blobs and
 * parses every turn's diff; with the key unchanged the same answer is served
 * without touching the disk, so a long session costs one parse per change.
 */
const listCache = new Map<string, { list: SessionChangeList; hashes: Set<string> }>();
const LIST_CACHE_LIMIT = 32;

function listCacheKey(source: SessionChangeSource): string {
  // The record files' identity: update time, run and record counts, and the
  // last record's id — the child only appends, so these pin the content.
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

export function listSessionChanges(source: SessionChangeSource, options: { diffBudget?: DiffBudget } = {}): SessionChangeList {
  const key = listCacheKey(source);
  const cached = listCache.get(key);
  if (cached && snapshotsPresent(cached.hashes, source)) {
    // The store notice is not part of the key: it changes with pruning alone.
    return { ...cached.list, store: { ...cached.list.store } };
  }
  listCache.delete(key);
  const list = computeSessionChanges(source, options.diffBudget ?? createDiffBudget());
  // A request budget is not a property of the snapshots. A later list/detail may
  // finish the remaining files; never cache a partial budget-limited list as final.
  if (!list.turns.some((turn) => turn.changes.some((change) => change.flags.includes("diff-deferred")))) {
    if (listCache.size >= LIST_CACHE_LIMIT) listCache.delete(listCache.keys().next().value as string);
    listCache.set(key, { list, hashes: citedHashes(source) });
  }
  return { ...list, store: { ...list.store } };
}

/** Every snapshot the list's counts depend on; checked by existence only on a cache hit. */
function citedHashes(source: SessionChangeSource): Set<string> {
  const hashes = new Set<string>();
  for (const item of source.records) {
    if (!item.file) continue;
    for (const record of item.file.records) {
      for (const snapshot of [record.before, record.after]) {
        if (snapshot?.state === "captured" && snapshot.hash) hashes.add(snapshot.hash);
      }
    }
  }
  return hashes;
}

function snapshotsPresent(hashes: Set<string>, source: SessionChangeSource): boolean {
  if (!source.hasText || hashes.size === 0) return true;
  for (const hash of hashes) if (!source.hasText(hash)) return false;
  return true;
}

function computeSessionChanges(source: SessionChangeSource, diffBudget: DiffBudget): SessionChangeList {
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
  const filesForRuns = source.records.map((item) => item.file).filter((file): file is FileChangeSessionFile => Boolean(file));
  const runFlagsAt = (anchorEntryId: string): string[] => filesForRuns.flatMap((file) =>
    Object.values(file.runs).filter((run) => run.anchorEntryId === anchorEntryId).flatMap((run) => run.flags));
  // Runs whose anchor is not a displayed turn of this branch (no tool ran, or
  // the branch moved) still carry the reason the capture is incomplete; the
  // list keeps it so the UI can say it once instead of dropping it.
  const turnAnchors = new Set(turns.map((turn) => turn.anchorEntryId));
  const captureNotes = [...new Set(filesForRuns.flatMap((file) =>
    Object.values(file.runs).filter((run) => !run.anchorEntryId || !turnAnchors.has(run.anchorEntryId)).flatMap((run) => run.flags)))];
  let anyCaptured = false;
  const lists: TurnChangeList[] = turns.map((turn) => {
    const records = captured.get(turn.anchorEntryId) ?? [];
    const flags: string[] = [...runFlagsAt(turn.anchorEntryId)];
    const changes: TurnChangeSummary[] = [];
    if (records.length > 0) {
      anyCaptured = true;
      for (const group of groupRecordsByPath(records).values()) changes.push(summarizeCaptured(group, source, flags, diffBudget));
    } else {
      for (const legacy of legacyChangesForTurn(turn.entries, source.cwd)) {
        changes.push({ path: legacy.path, status: legacy.kind, added: legacy.added, removed: legacy.removed, flags: [], source: "legacy" });
      }
    }
    const order: Record<string, number> = { added: 0, deleted: 1, renamed: 2, modified: 3, partial: 4, "post-only": 5 };
    changes.sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || a.path.localeCompare(b.path));
    return { anchorEntryId: turn.anchorEntryId, changes, flags: [...new Set(flags)] };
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

/** One path's change in one turn, with everything the viewer needs; null when the turn or path is unknown. */
export function turnChangeDetail(source: SessionChangeSource, anchorEntryId: string, targetPath: string): TurnChangeDetail | null {
  const turns = splitIntoTurns(resolveBranch(source.entries, source.leafId).entries);
  const turn = turns.find((item) => item.anchorEntryId === anchorEntryId);
  if (!turn) return null;
  const entryTurns = turnMap(turns);
  const files = source.records.map((item) => item.file).filter((file): file is FileChangeSessionFile => Boolean(file));
  const records = files.flatMap((file) => file.records)
    .filter((record) => {
      return recordTurnAnchor(record, files, entryTurns) === anchorEntryId;
    });
  const group = groupRecordsByPath(records).get(targetPath);
  if (group && group.length > 0) {
    const flags = group.flatMap((record) => recordFlags(record, files));
    // One parse per detail, with its own full file budget (not a list's exhausted budget).
    const net = computeNetChange(group, source.readText);
    if (!net) return null;
    // Only a change with both sides readable offers text: a sensitive or
    // expired snapshot never reaches the response, even from a stray record.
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

/** Totals for a card header, from the same numbers the viewer shows. */
export function summarizeTotals(changes: TurnChangeSummary[]): { added: number; removed: number } {
  return changes.reduce((totals, change) => ({ added: totals.added + change.added, removed: totals.removed + change.removed }), { added: 0, removed: 0 });
}
