/**
 * Pure, browser-safe helpers for interpreting a change summary's line-count
 * status. Kept separate from server-side diff modules so chat cards and the
 * file explorer never pull Node built-ins or @pierre/diffs into their chunks.
 */
import type { ChangeStatsStatus, NetChangeFlag, TurnChangeSummary } from "./types";

const UNAVAILABLE_STATUSES = new Set<TurnChangeSummary["status"]>([
  "unavailable",
  "binary",
  "oversize",
  "post-only",
]);

const UNAVAILABLE_FLAGS = new Set<NetChangeFlag>([
  "sensitive",
  "snapshot-expired",
  "diff-too-complex",
  "diff-deferred",
  "baseline-missing",
  "out-of-scope",
  "budget-exhausted",
  "interrupted",
]);

/**
 * Resolves whether a summary's line counts are ready, still pending lazy
 * calculation, or permanently unavailable for this change.
 *
 * Explicit `statsStatus` always wins. When absent (legacy fixtures or older
 * callers), numeric counts resolve to `ready` unless the status/flags say no
 * text diff exists; null/undefined counts resolve to `pending`.
 */
export function resolveChangeStatsStatus(
  change: Pick<TurnChangeSummary, "status" | "added" | "removed" | "statsStatus" | "flags">,
): ChangeStatsStatus {
  if (change.statsStatus) return change.statsStatus;
  if (UNAVAILABLE_STATUSES.has(change.status)) return "unavailable";
  if (change.flags.some((flag) => UNAVAILABLE_FLAGS.has(flag))) return "unavailable";
  if (typeof change.added === "number" && typeof change.removed === "number") return "ready";
  return "pending";
}

/** True when at least one change in the turn still needs lazy line-count stats. */
export function hasPendingTurnStats(changes: readonly TurnChangeSummary[] | undefined): boolean {
  if (!changes || changes.length === 0) return false;
  return changes.some((change) => resolveChangeStatsStatus(change) === "pending");
}
