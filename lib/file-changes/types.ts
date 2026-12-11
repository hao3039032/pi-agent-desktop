/**
 * Host-side types of the file-changes sidecar. The record and snapshot
 * shapes come from the shared contract (contract.mjs), which the capture
 * extension inside the pi child writes with; everything here is what the
 * read API derives from them.
 */
import type { FileChangeRecord, FileChangeRun, FileChangeSessionFile, FileChangeSnapshot } from "./contract.mjs";
import type { FileDiffMetadata } from "@pierre/diffs";

export type { FileChangeRecord, FileChangeRun, FileChangeSessionFile, FileChangeSnapshot };

/** One path's change over a whole displayed turn, first preimage to last postimage (A→B→C is A→C). */
export type NetChangeStatus =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  /** The turn's steps cancelled out (A→B→A) or touched nothing. */
  | "unchanged"
  /** The postimage exists but cannot be shown as text. */
  | "binary"
  | "oversize"
  /** No diff can be computed: the postimage was never read, or the file is out of scope or sensitive. */
  | "unavailable";

export type NetChangeFlag =
  /** At least one step was found by the manifest comparison around a shell-like call: attributed to its window, not to the agent. */
  | "detected"
  /** A step was aborted or its process died before the postimage was read. */
  | "interrupted"
  /** A preimage came from git's objects, which can differ from the disk bytes. */
  | "preimage-git"
  /** The preimage is unknown: no baseline copy existed (budget, or the file was outside every listing). */
  | "baseline-missing"
  | "out-of-scope"
  | "sensitive"
  /** A step's tool call reported an error (its record is kept because the disk may still have changed). */
  | "failed-tool"
  /** A step's content stayed within a budget the run had exhausted. */
  | "budget-exhausted"
  /** A snapshot the records cite is no longer in the store (pruned, or a write that never landed): no diff can be shown, which is not "no change". */
  | "snapshot-expired"
  /** CRLF is compared as LF; stored bytes and before/after snapshots remain unchanged. */
  | "line-endings-normalized"
  /** The text diff could not be completed within safe input / computation limits. */
  | "diff-too-complex"
  /** The list exhausted its shared budget; opening the detail gets a separate file budget. */
  | "diff-deferred";

export interface ChangeProvenanceStep {
  toolName: string;
  toolCallId: string;
  kind: "tool" | "detected";
  isError?: boolean;
  interrupted?: boolean;
  duringToolName?: string | null;
  assistantEntryId: string | null;
  resultEntryId: string | null;
  time: number;
}

export interface NetChange {
  path: string;
  renamedFrom?: string;
  status: NetChangeStatus;
  added: number;
  removed: number;
  flags: NetChangeFlag[];
  before: FileChangeSnapshot;
  after: FileChangeSnapshot;
  targetBefore?: FileChangeSnapshot;
  steps: ChangeProvenanceStep[];
  /** Set when both sides are text: the same object the viewer renders, so the card's numbers and the viewer's hunks come from one parse. */
  fileDiff?: FileDiffMetadata;
}

/** A change derived from the transcript alone (sessions predating the capture, or a capture that failed). */
export interface LegacyChange {
  path: string;
  /** `partial`: the tool reported a patch (hunks only, no expansion). `post-only`: a write's content is known, its preimage is not. */
  kind: "partial" | "post-only" | "unavailable";
  toolName: string;
  toolCallId: string;
  /** A unified patch for `partial`, adapted from the tool's own report. */
  patch?: string;
  /** The written content for `post-only`. */
  afterText?: string;
  /** The tool's own document when it carries no line numbers (a V4A patch): shown as text, never as a diff. */
  patchText?: string;
  fileDiff?: FileDiffMetadata;
  added: number;
  removed: number;
}

export type ChangeStatsStatus = "pending" | "ready" | "unavailable";

export interface TurnChangeSummary {
  path: string;
  renamedFrom?: string;
  status: NetChangeStatus | "partial" | "post-only";
  /** Exact added/removed lines when stats are ready; null while pending or unavailable. */
  added: number | null;
  removed: number | null;
  /** Explicit stat state so pending counts are never mistaken for unavailable or 0 lines. */
  statsStatus?: ChangeStatsStatus;
  /** Lightweight metadata revision (no content) for surgical per-file cache invalidation. */
  revision?: string;
  flags: NetChangeFlag[];
  source: "captured" | "legacy";
}

export interface TurnChangeList {
  /** The displayed turn's anchor entry (the user message the card hangs under). */
  anchorEntryId: string;
  changes: TurnChangeSummary[];
  /** Capture flags of the runs anchored at this turn and of its records; a turn without records still carries its run's notes. */
  flags: string[];
  /** Lightweight metadata revision of this turn for surgical cache invalidation. */
  revision?: string;
}

export interface TurnChangeStatsResponse {
  version: number;
  anchorEntryId: string;
  leafId: string | null;
  changes: TurnChangeSummary[];
  /** True when at least one file hit a transient worker timeout or overload and may be retried. */
  incomplete?: boolean;
}

export interface SessionChangeList {
  version: number;
  /** `captured`: every listed change has before/after snapshots; `legacy`: derived from the transcript; `none`: nothing to show. */
  source: "captured" | "legacy" | "none";
  turns: TurnChangeList[];
  /** The branch the list was computed on: `empty` when the session's active branch holds nothing, `unknown-leaf` when the asked-for leaf is not an entry. */
  branch: "ok" | "empty" | "unknown-leaf";
  /** The leaf the turns were read from; a turn's change intent names it so the detail stays on this branch. */
  leafId: string | null;
  store: {
    /** When the quota pruned history; the UI says so instead of showing a missing turn as "no changes". */
    prunedAt?: number;
    /** Session files whose records could not be read; their turns fall back to the transcript. */
    unreadable?: string[];
    /** Capture notes of runs that named no turn (scope refused, listing unavailable, no writing tool …): shown once, never dropped. */
    captureNotes?: string[];
  };
}

export interface TurnChangeDetail {
  path: string;
  anchorEntryId: string;
  status: NetChangeStatus | "partial" | "post-only";
  added: number;
  removed: number;
  flags: NetChangeFlag[];
  renamedFrom?: string;
  steps: ChangeProvenanceStep[];
  turnFlags: string[];
  source: "captured" | "legacy";
  /** The diff the viewer renders; absent when no text diff exists. */
  fileDiff?: FileDiffMetadata;
  /** A unified patch when only a patch is known (legacy, or git's HEAD comparison). */
  patch?: string;
  afterText?: string;
  patchText?: string;
  before?: { name: string; contents: string };
  after?: { name: string };
}
