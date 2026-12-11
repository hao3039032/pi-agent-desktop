/**
 * The net change of one path over a displayed turn: the first step's preimage
 * to the last step's postimage, so A→B→C reads as A→C and A→B→A as no
 * change, while every step stays listed as provenance. The line counts come
 * from the same @pierre/diffs parse the viewer renders (`fileDiff`), so the
 * card and the side panel can never disagree.
 */
import path from "path";
import os from "node:os";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { parseDiffFromFile, type FileDiffMetadata, type ParseDiffOptions } from "@pierre/diffs";
import { isSensitivePath } from "./contract.mjs";
import type { ChangeProvenanceStep, FileChangeRecord, FileChangeSnapshot, NetChange, NetChangeFlag, NetChangeStatus } from "./types";

const DIFF_CACHE_LIMIT = 200;
// Parsed diffs retain both sets of lines. Bound retained input as well as entry count.
const DIFF_CACHE_CHARS = 8 * 1024 * 1024;
const diffCache = new Map<string, { diff: FileDiffMetadata | null; chars: number }>();
let cachedChars = 0;
export const DIFF_TIMEOUT_MS = 200;
export const DIFF_LIST_BUDGET_MS = 500;
const MAX_DIFF_CHARS = 2 * 1024 * 1024;
const MAX_DIFF_LINES = 100_000;
const MAX_DIFF_LINE_CHARS = 16_384;
const MAX_EDIT_LENGTH = 2048;

/** A cooperative CPU budget, not a timer (a timer cannot interrupt synchronous JS). */
export interface DiffBudget { deadline: number }
export function createDiffBudget(ms = DIFF_LIST_BUDGET_MS): DiffBudget {
  return { deadline: performance.now() + ms };
}

class DiffUnavailableError extends Error {
  constructor(readonly flag: "diff-too-complex" | "diff-deferred") {
    super(flag);
  }
}

function withinDiffInputLimits(text: string): boolean {
  if (text.length > MAX_DIFF_CHARS) return false;
  let lines = 1;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (i - start > MAX_DIFF_LINE_CHARS) return false;
    if (text.charCodeAt(i) === 10) {
      if (++lines > MAX_DIFF_LINES) return false;
      start = i + 1;
    }
  }
  return true;
}

function cacheDiff(key: string | null, diff: FileDiffMetadata | null, chars: number): void {
  if (!key) return;
  const previous = diffCache.get(key);
  if (previous) cachedChars -= previous.chars;
  diffCache.delete(key);
  diffCache.set(key, { diff, chars });
  cachedChars += chars;
  while (diffCache.size > DIFF_CACHE_LIMIT || cachedChars > DIFF_CACHE_CHARS) {
    const first = diffCache.keys().next().value as string;
    cachedChars -= diffCache.get(first)!.chars;
    diffCache.delete(first);
  }
}

/** Bounded @pierre parse. Original snapshot strings are never normalized or rewritten. */
export function parseNetDiff(name: string, beforeText: string, afterText: string, beforeHash?: string, afterHash?: string, budget?: DiffBudget): FileDiffMetadata {
  const key = beforeHash && afterHash ? JSON.stringify([beforeHash, afterHash, name]) : null;
  const cached = key ? diffCache.get(key) : undefined;
  if (cached) {
    if (!cached.diff) throw new DiffUnavailableError("diff-too-complex");
    return cached.diff;
  }
  if (budget && performance.now() >= budget.deadline) throw new DiffUnavailableError("diff-deferred");
  if (!withinDiffInputLimits(beforeText) || !withinDiffInputLimits(afterText)) {
    cacheDiff(key, null, 0);
    throw new DiffUnavailableError("diff-too-complex");
  }
  const timeout = Math.min(DIFF_TIMEOUT_MS, budget ? Math.floor(budget.deadline - performance.now()) : DIFF_TIMEOUT_MS);
  if (timeout <= 0) throw new DiffUnavailableError("diff-deferred");
  // @pierre's common options type omits jsdiff's abortable options. Explicitly select
  // jsdiff (no WASM fallback): it checks timeout/edit distance inside its Myers loop.
  // Do not run the subsequent unbudgeted similarity realignment on large change blocks.
  const options: ParseDiffOptions & { timeout: number; maxEditLength: number } = {
    preferredDiffLib: "jsdiff", stripTrailingCr: true, disableLineMatching: true,
    timeout, maxEditLength: beforeText && afterText ? MAX_EDIT_LENGTH : 2 * MAX_DIFF_LINES,
  };
  let fileDiff: FileDiffMetadata;
  try {
    fileDiff = parseDiffFromFile(
      { name, contents: beforeText, ...(beforeHash ? { cacheKey: beforeHash } : {}) },
      { name, contents: afterText, ...(afterHash ? { cacheKey: afterHash } : {}) },
      options, true,
    );
  } catch {
    // jsdiff returns no patch when its budget is exhausted; @pierre then throws.
    // A parser failure is likewise unavailable, never a successful zero-line change.
    // A shortened request budget must not poison a later detail's full file budget.
    if (timeout === DIFF_TIMEOUT_MS) cacheDiff(key, null, 0);
    throw new DiffUnavailableError(timeout === DIFF_TIMEOUT_MS ? "diff-too-complex" : "diff-deferred");
  }
  cacheDiff(key, fileDiff, beforeText.length + afterText.length);
  return fileDiff;
}

/** Lines one side of a diff gained or lost, by its hunks. */
export function diffLineCounts(fileDiff: Pick<FileDiffMetadata, "hunks">): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const hunk of fileDiff.hunks) {
    added += hunk.additionLines;
    removed += hunk.deletionLines;
  }
  return { added, removed };
}

const UNREAD_STATES: FileChangeSnapshot["state"][] = ["pending", "unknown"];

/** The file existed at that moment, as far as the capture can tell. */
function existed(snapshot: FileChangeSnapshot): boolean {
  return snapshot.state === "captured" || snapshot.state === "binary" || snapshot.state === "oversize" || snapshot.state === "unreadable";
}

function statusFromSnapshots(before: FileChangeSnapshot, after: FileChangeSnapshot, renamed: boolean): NetChangeStatus {
  if (UNREAD_STATES.includes(after.state)) return "unavailable";
  if (after.state === "binary") return "binary";
  if (after.state === "oversize") return "oversize";
  if (after.state === "sensitive" || after.state === "out-of-scope" || after.state === "skipped" || after.state === "unreadable") return "unavailable";
  if (before.state === "captured" && after.state === "captured") {
    if (renamed) return "renamed";
    return before.hash === after.hash ? "unchanged" : "modified";
  }
  if (before.state === "absent" && after.state === "captured") return "added";
  if (before.state === "absent" && after.state === "absent") return "unchanged";
  if (existed(before) && after.state === "absent") return "deleted";
  if (after.state === "captured") return renamed ? "renamed" : "modified";
  // Absent now, unknown before: whether anything was deleted cannot be said.
  return "unavailable";
}

function flagsFor(records: FileChangeRecord[], before: FileChangeSnapshot): NetChangeFlag[] {
  const flags = new Set<NetChangeFlag>();
  for (const record of records) {
    if (record.kind === "detected") flags.add("detected");
    if (record.interrupted) flags.add("interrupted");
    if (record.isError) flags.add("failed-tool");
    for (const snapshot of [record.before, record.after, record.targetBefore]) {
      if (!snapshot) continue;
      if (snapshot.state === "out-of-scope") flags.add("out-of-scope");
      if (snapshot.state === "sensitive") flags.add("sensitive");
      if (snapshot.state === "skipped") flags.add("budget-exhausted");
    }
  }
  if (before.origin === "git-head") flags.add("preimage-git");
  if (before.state === "unknown" || before.state === "skipped") flags.add("baseline-missing");
  return [...flags];
}

export interface ComputeNetChangeOptions {
  /** The capture's own rule (a path as written or where a link leads): a record that cites content for such a path is never served, whatever it says. */
  isSensitive?: (target: string) => boolean;
  /** Shared across a list request, so many complex files cannot each spend a full file budget. */
  diffBudget?: DiffBudget;
}

const defaultSensitive = (target: string) => isSensitivePath(target, os.homedir(), getAgentDir());

/**
 * Folds a turn's records for one path into its net change. Records must all
 * name the same final path (a rename's records name the destination).
 * `readText` returns a stored blob's text, or null when it was pruned: a
 * missing side makes the change `unavailable` with `snapshot-expired`, never
 * a clean "modified, 0 lines". A sensitive path yields no content at all.
 */
export function computeNetChange(records: FileChangeRecord[], readText: (hash: string) => string | null, options: ComputeNetChangeOptions = {}): NetChange | null {
  const ordered = [...records].sort((a, a2) => a.time - a2.time);
  const first = ordered[0];
  if (!first) return null;
  const last = ordered[ordered.length - 1];
  const renamedFrom = ordered.find((record) => record.renamedFrom)?.renamedFrom;
  const sensitive = options.isSensitive ?? defaultSensitive;
  if (sensitive(last.path) || (renamedFrom && sensitive(renamedFrom))) {
    const redacted: FileChangeSnapshot = { state: "sensitive" };
    return {
      path: last.path,
      renamedFrom,
      status: "unavailable",
      added: 0,
      removed: 0,
      flags: ["sensitive"],
      before: redacted,
      after: redacted,
      targetBefore: first.targetBefore ? redacted : undefined,
      steps: ordered.map(toStep),
    };
  }
  const before = first.before;
  const after = last.after;
  // A middle step whose postimage was never read breaks the chain: the next
  // step's preimage is then whatever that step saw, which is still the truth
  // of the disk at that moment, so the net stays first→last; the flag says a
  // step is missing.
  let status = statusFromSnapshots(before, after, Boolean(renamedFrom));
  const flags = flagsFor(ordered, before);
  let added = 0;
  let removed = 0;
  let fileDiff: FileDiffMetadata | undefined;
  // Every side the diff needs must still be in the store; one that is not
  // makes the whole change unavailable, with counts unknown rather than zero.
  const needed: Array<string | undefined> = [];
  if (status === "modified" || status === "renamed") needed.push(before.hash, after.hash);
  else if (status === "added") needed.push(after.hash);
  else if (status === "deleted") needed.push(before.hash);
  else if (status === "unchanged" && before.hash) needed.push(before.hash);
  const texts = new Map<string, string | null>();
  const deferred = needed.length > 0 && options.diffBudget !== undefined && performance.now() >= options.diffBudget.deadline;
  if (!deferred) for (const hash of needed) if (hash && !texts.has(hash)) texts.set(hash, readText(hash));
  const missing = [...texts.values()].some((text) => text === null);
  if (deferred) {
    status = "unavailable";
    flags.push("diff-deferred");
  } else if (missing) {
    status = "unavailable";
    flags.push("snapshot-expired");
  } else {
    const oldText = before.hash ? texts.get(before.hash) : undefined;
    const newText = after.hash ? texts.get(after.hash) : undefined;
    if (status !== "unchanged" && (oldText?.includes("\r\n") || newText?.includes("\r\n"))) flags.push("line-endings-normalized");
    try {
      if ((status === "modified" || status === "renamed") && before.hash && after.hash) {
        fileDiff = parseNetDiff(path.basename(last.path), oldText!, newText!, before.hash, after.hash, options.diffBudget);
      } else if (status === "added" && after.hash) {
        fileDiff = parseNetDiff(path.basename(last.path), "", newText!, undefined, after.hash, options.diffBudget);
      } else if (status === "deleted" && before.hash) {
        fileDiff = parseNetDiff(path.basename(last.path), oldText!, "", before.hash, undefined, options.diffBudget);
      }
      if (fileDiff) ({ added, removed } = diffLineCounts(fileDiff));
    } catch (error) {
      if (!(error instanceof DiffUnavailableError)) throw error;
      status = "unavailable";
      flags.push(error.flag);
    }
  }
  if (status === "unavailable" && !missing && !flags.includes("diff-too-complex") && !flags.includes("diff-deferred") && (before.state === "captured" || after.state === "captured")) {
    // One side exists as text: the viewer can still show it, without a diff.
    flags.push("baseline-missing");
  }
  return {
    path: last.path,
    renamedFrom,
    status,
    added,
    removed,
    flags: [...new Set(flags)],
    before,
    after,
    targetBefore: first.targetBefore,
    steps: ordered.map(toStep),
    fileDiff,
  };
}

function toStep(record: FileChangeRecord): ChangeProvenanceStep {
  return {
    toolName: record.toolName,
    toolCallId: record.toolCallId,
    kind: record.kind,
    isError: record.isError,
    interrupted: record.interrupted,
    duringToolName: record.duringToolName ?? null,
    assistantEntryId: record.assistantEntryId,
    resultEntryId: record.resultEntryId,
    time: record.time,
  };
}
