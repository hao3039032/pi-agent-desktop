/**
 * The net change of one path over a displayed turn: the first step's preimage
 * to the last step's postimage, so A→B→C reads as A→C and A→B→A as no
 * change, while every step stays listed as provenance.
 *
 * Metadata summarization (`summarizeNetChangeMetadata`) reads no blobs and
 * runs no diffs: it computes status, flags, provenance steps, and revision
 * tokens from capture records alone. Line counting (`countNetDiff`) and full
 * diff parsing (`parseFullNetDiff`) share the exact same comparison rules in
 * `diff-core.mjs`, and production API routes execute both in the dedicated
 * worker pool (`diff-pool.ts`).
 */
import path from "path";
import os from "node:os";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { FileDiffMetadata } from "@pierre/diffs";
import { isSensitivePath } from "./contract.mjs";
import {
  DIFF_LIST_BUDGET_MS,
  DIFF_TIMEOUT_MS,
  countNetDiff,
  diffLineCounts,
  parseFullNetDiff,
} from "./diff-core.mjs";
import type {
  ChangeProvenanceStep,
  ChangeStatsStatus,
  FileChangeRecord,
  FileChangeSnapshot,
  NetChange,
  NetChangeFlag,
  NetChangeStatus,
} from "./types";

export { DIFF_LIST_BUDGET_MS, DIFF_TIMEOUT_MS, countNetDiff, diffLineCounts };

const DIFF_CACHE_LIMIT = 200;
// Parsed diffs retain both sets of lines. Bound retained input as well as entry count.
const DIFF_CACHE_CHARS = 8 * 1024 * 1024;
const diffCache = new Map<string, { diff: FileDiffMetadata | null; chars: number }>();
let cachedChars = 0;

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
  const timeoutMs = Math.min(DIFF_TIMEOUT_MS, budget ? Math.floor(budget.deadline - performance.now()) : DIFF_TIMEOUT_MS);
  if (timeoutMs <= 0) throw new DiffUnavailableError("diff-deferred");
  const parsed = parseFullNetDiff(name, beforeText, afterText, beforeHash, afterHash, {
    timeoutMs,
    shortenedBudget: timeoutMs < DIFF_TIMEOUT_MS,
  });
  if (!parsed.ok) {
    // A shortened request budget must not poison a later detail's full file budget.
    if (parsed.flag === "diff-too-complex") cacheDiff(key, null, 0);
    throw new DiffUnavailableError(parsed.flag);
  }
  cacheDiff(key, parsed.fileDiff, beforeText.length + afterText.length);
  return parsed.fileDiff;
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

export interface CapturedNetMetadata {
  path: string;
  renamedFrom?: string;
  status: NetChangeStatus;
  flags: NetChangeFlag[];
  statsStatus: ChangeStatsStatus;
  added: number | null;
  removed: number | null;
  before: FileChangeSnapshot;
  after: FileChangeSnapshot;
  targetBefore?: FileChangeSnapshot;
  steps: ChangeProvenanceStep[];
  /** True when the stats worker must verify blobs / count lines for this file. */
  needsStatsWorker: boolean;
  /** True when the detail route can compute a text diff (vs snapshot-only / redacted). */
  canDiff: boolean;
  /** Lightweight metadata revision token (no blob content) for surgical cache invalidation. */
  revision: string;
}

/**
 * Pure metadata fold of a turn's records for one path (`first-before -> last-after`).
 * Reads zero blobs and performs zero diffs. Preserves sensitive redaction,
 * rename/unchanged/binary/oversize/interrupted/baseline-missing semantics, and
 * emits an explicit `statsStatus` so pending counts are never mistaken for
 * unavailable files or 0-line changes.
 */
export function summarizeNetChangeMetadata(
  records: FileChangeRecord[],
  options: Pick<ComputeNetChangeOptions, "isSensitive"> = {},
): CapturedNetMetadata | null {
  const ordered = [...records].sort((a, a2) => a.time - a2.time);
  const first = ordered[0];
  if (!first) return null;
  const last = ordered[ordered.length - 1];
  const renamedFrom = ordered.find((record) => record.renamedFrom)?.renamedFrom;
  const steps = ordered.map(toStep);
  const sensitive = options.isSensitive ?? defaultSensitive;
  if (sensitive(last.path) || (renamedFrom && sensitive(renamedFrom))) {
    const redacted: FileChangeSnapshot = { state: "sensitive" };
    return {
      path: last.path,
      renamedFrom,
      status: "unavailable",
      flags: ["sensitive"],
      statsStatus: "unavailable",
      added: null,
      removed: null,
      before: redacted,
      after: redacted,
      targetBefore: first.targetBefore ? redacted : undefined,
      steps,
      needsStatsWorker: false,
      canDiff: false,
      revision: `c:sensitive:${last.path}:${steps.length}`,
    };
  }

  const before = first.before;
  const after = last.after;
  const status = statusFromSnapshots(before, after, Boolean(renamedFrom));
  const flags = flagsFor(ordered, before);
  if (status === "unavailable" && (before.state === "captured" || after.state === "captured")) {
    // One side exists as text: the viewer can still show it, without a diff.
    flags.push("baseline-missing");
  }
  const uniqueFlags = [...new Set(flags)];

  let statsStatus: ChangeStatsStatus = "unavailable";
  let added: number | null = null;
  let removed: number | null = null;
  let needsStatsWorker = false;
  let canDiff = false;

  if ((status === "modified" || status === "renamed") && before.hash && after.hash) {
    statsStatus = "pending";
    needsStatsWorker = true;
    canDiff = true;
  } else if (status === "added" && after.hash) {
    statsStatus = "pending";
    needsStatsWorker = true;
    canDiff = true;
  } else if (status === "deleted" && before.hash) {
    statsStatus = "pending";
    needsStatsWorker = true;
    canDiff = true;
  } else if (status === "unchanged") {
    if (before.hash) {
      // Unchanged with captured hash still verifies blob presence (snapshot-expired) in worker stats.
      statsStatus = "pending";
      needsStatsWorker = true;
      canDiff = true;
    } else {
      statsStatus = "ready";
      added = 0;
      removed = 0;
      needsStatsWorker = false;
      canDiff = false;
    }
  }

  const stepToken = steps.map((step) => `${step.toolCallId}:${step.time}:${step.isError ? 1 : 0}:${step.interrupted ? 1 : 0}`).join(",");
  const revision = [
    "c",
    status,
    renamedFrom ?? "",
    before.state,
    before.hash ?? "",
    after.state,
    after.hash ?? "",
    uniqueFlags.join(","),
    stepToken,
  ].join("|");

  return {
    path: last.path,
    renamedFrom,
    status,
    flags: uniqueFlags,
    statsStatus,
    added,
    removed,
    before,
    after,
    targetBefore: first.targetBefore,
    steps,
    needsStatsWorker,
    canDiff,
    revision,
  };
}

/**
 * Folds a turn's records for one path into its net change synchronously.
 * Used by unit tests and pure helpers; production HTTP routes offload both
 * stats counting and full detail parsing to `diff-pool.ts`.
 */
export function computeNetChange(records: FileChangeRecord[], readText: (hash: string) => string | null, options: ComputeNetChangeOptions = {}): NetChange | null {
  const meta = summarizeNetChangeMetadata(records, { isSensitive: options.isSensitive });
  if (!meta) return null;
  if (meta.flags.includes("sensitive")) {
    return {
      path: meta.path,
      renamedFrom: meta.renamedFrom,
      status: "unavailable",
      added: 0,
      removed: 0,
      flags: ["sensitive"],
      before: meta.before,
      after: meta.after,
      targetBefore: meta.targetBefore,
      steps: meta.steps,
    };
  }
  const before = meta.before;
  const after = meta.after;
  let status = meta.status;
  const flags = [...meta.flags];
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
        fileDiff = parseNetDiff(path.basename(meta.path), oldText!, newText!, before.hash, after.hash, options.diffBudget);
      } else if (status === "added" && after.hash) {
        fileDiff = parseNetDiff(path.basename(meta.path), "", newText!, undefined, after.hash, options.diffBudget);
      } else if (status === "deleted" && before.hash) {
        fileDiff = parseNetDiff(path.basename(meta.path), oldText!, "", before.hash, undefined, options.diffBudget);
      }
      if (fileDiff) ({ added, removed } = diffLineCounts(fileDiff));
    } catch (error) {
      if (!(error instanceof DiffUnavailableError)) throw error;
      status = "unavailable";
      flags.push(error.flag);
    }
  }
  return {
    path: meta.path,
    renamedFrom: meta.renamedFrom,
    status,
    added,
    removed,
    flags: [...new Set(flags)],
    before,
    after,
    targetBefore: meta.targetBefore,
    steps: meta.steps,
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
