/**
 * The browser's copy of a session's change list and lazy per-turn line stats:
 * one entry per session, shared by every surface that shows it (the chat's
 * cards, the file panel's changed-files navigation).
 *
 * Lifecycle:
 * 1. `fetchSessionFileChanges` loads lightweight metadata only (paths, status,
 *    source, revisions — zero blob reads / zero diffs on the server).
 * 2. After metadata arrives, only the latest pending turn is scheduled
 *    automatically (`priority: "latest"`). Older turns are requested lazily via
 *    `requestTurnFileChangeStats` only when they enter the viewport (or are
 *    explicitly picked in the file panel).
 * 3. Refreshing a session's list preserves cached stats for unchanged
 *    historical turns and surgically invalidates only affected `(anchor, path)`
 *    details instead of flushing the entire session.
 * 4. Switching away from a session cancels its queued and in-flight stats
 *    requests (aborting HTTP fetches so the server drops queued worker jobs)
 *    while retaining already-computed cache entries for quick return.
 */
import type { FileChangeIntent } from "../file-viewer-state";
import type { SessionChangeList, TurnChangeDetail, TurnChangeList, TurnChangeStatsResponse, TurnChangeSummary } from "./types";
import {
  hasChangeDetailActivity,
  invalidateChangeDetailsForSession,
  invalidateChangeDetailsForTargets,
  resetChangeDetailCacheForTests,
  subscribeChangeDetailLoaded,
  type ChangeDetailTarget,
} from "./detail-cache.ts";
import { hasPendingTurnStats, resolveChangeStatsStatus } from "./stats-status.ts";

export type TurnStatsFetchState = "idle" | "loading" | "ready" | "error";

export interface SessionChangeEntry {
  list: SessionChangeList | null;
  /** Bumped on every refresh the caller asks for; a fetch records the key it answered for. */
  refreshKey: number;
  fetchedKey: number;
  loading: boolean;
  error?: string;
  /** Per-turn lazy stats status for the currently displayed `list.leafId`. */
  turnStatsStatus: Record<string, TurnStatsFetchState>;
  /** Last retryable error message for a turn's stats request, if any. */
  turnStatsErrors: Record<string, string>;
}

interface CachedFileStats {
  revision?: string;
  status: TurnChangeSummary["status"];
  added: number | null;
  removed: number | null;
  statsStatus: NonNullable<TurnChangeSummary["statsStatus"]>;
  flags: TurnChangeSummary["flags"];
}

interface StatsFlight {
  key: string;
  sessionId: string;
  leafId: string | null;
  anchorEntryId: string;
  turnRevision?: string;
  priority: "latest" | "visible";
  seq: number;
  controller: AbortController;
  state: "queued" | "running" | "settled";
  cancelled: boolean;
  promise: Promise<void>;
  resolve: () => void;
}

const CACHE_LIMIT = 20;
const FETCH_DEADLINE_MS = 20_000;
const MAX_CONCURRENT_STATS_REQUESTS = 2;

const entries = new Map<string, SessionChangeEntry>();
const listeners = new Set<() => void>();
const inflight = new Map<string, { promise: Promise<void>; generation: number; controller: AbortController }>();

// Per-session, per-leaf, per-turn, per-path stats cache so list refreshes preserve historical stats.
const turnStatsStore = new Map<string, Map<string, Map<string, Map<string, CachedFileStats>>>>();
const statsQueue: StatsFlight[] = [];
const statsInflight = new Map<string, StatsFlight>();
const sessionRetainCounts = new Map<string, number>();
let statsSeq = 1;

/**
 * Returns the newest turn that has any file changes, without skipping ready
 * turns to look for older pending ones.
 */
export function findLatestTurnWithChanges(turns: readonly TurnChangeList[] | undefined): TurnChangeList | undefined {
  if (!turns) return undefined;
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].changes.length > 0) return turns[i];
  }
  return undefined;
}

function leafBucketKey(leafId: string | null | undefined): string {
  return leafId ?? "__null__";
}

function statsFlightKey(sessionId: string, leafId: string | null | undefined, anchorEntryId: string): string {
  return JSON.stringify([sessionId, leafId ?? null, anchorEntryId]);
}

function getTurnCache(sessionId: string, leafId: string | null | undefined, anchorEntryId: string, create = false): Map<string, CachedFileStats> | undefined {
  let byLeaf = turnStatsStore.get(sessionId);
  if (!byLeaf) {
    if (!create) return undefined;
    byLeaf = new Map();
    turnStatsStore.set(sessionId, byLeaf);
  }
  const lk = leafBucketKey(leafId);
  let byTurn = byLeaf.get(lk);
  if (!byTurn) {
    if (!create) return undefined;
    byTurn = new Map();
    byLeaf.set(lk, byTurn);
  }
  let byPath = byTurn.get(anchorEntryId);
  if (!byPath) {
    if (!create) return undefined;
    byPath = new Map();
    byTurn.set(anchorEntryId, byPath);
  }
  return byPath;
}

function updateEntry(sessionId: string, patch: Partial<SessionChangeEntry>) {
  const current = entries.get(sessionId);
  if (!current) return null;
  const next = { ...current, ...patch };
  entries.set(sessionId, next);
  return next;
}

export function subscribeSessionFileChanges(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function emit() {
  for (const listener of listeners) listener();
}

export function getSessionFileChanges(sessionId: string | null | undefined): SessionChangeEntry | undefined {
  if (!sessionId) return undefined;
  return entries.get(sessionId);
}

function ensureEntry(sessionId: string): SessionChangeEntry {
  let entry = entries.get(sessionId);
  if (!entry) {
    entry = {
      list: null,
      refreshKey: 0,
      fetchedKey: -1,
      loading: false,
      turnStatsStatus: {},
      turnStatsErrors: {},
    };
    entries.set(sessionId, entry);
    // Bounded: the session used longest ago leaves (its list is re-read when asked for again).
    while (entries.size > CACHE_LIMIT) {
      const oldest = entries.keys().next().value as string | undefined;
      if (!oldest || oldest === sessionId) break;
      cancelSessionWork(oldest, { abortList: true });
      turnStatsStore.delete(oldest);
      entries.delete(oldest);
    }
  }
  return entry;
}

function fileIdentityToken(change: TurnChangeSummary): string {
  if (change.revision) return change.revision;
  return JSON.stringify([change.source, change.status, change.renamedFrom ?? "", change.flags]);
}

function collectChangedTargets(prevList: SessionChangeList, nextList: SessionChangeList): ChangeDetailTarget[] {
  const targets: ChangeDetailTarget[] = [];
  const leafId = nextList.leafId ?? null;
  const prevTurns = new Map(prevList.turns.map((turn) => [turn.anchorEntryId, turn] as const));
  const nextTurns = new Map(nextList.turns.map((turn) => [turn.anchorEntryId, turn] as const));

  for (const [anchorEntryId, nextTurn] of nextTurns) {
    const prevTurn = prevTurns.get(anchorEntryId);
    if (!prevTurn) {
      for (const change of nextTurn.changes) targets.push({ anchorEntryId, path: change.path, leafId });
      continue;
    }
    const turnFlagsChanged = JSON.stringify(prevTurn.flags) !== JSON.stringify(nextTurn.flags);
    const prevByPath = new Map(prevTurn.changes.map((change) => [change.path, change] as const));
    const nextByPath = new Map(nextTurn.changes.map((change) => [change.path, change] as const));
    for (const [filePath, nextChange] of nextByPath) {
      const prevChange = prevByPath.get(filePath);
      if (!prevChange || turnFlagsChanged || fileIdentityToken(prevChange) !== fileIdentityToken(nextChange)) {
        targets.push({ anchorEntryId, path: filePath, leafId });
      }
    }
    for (const filePath of prevByPath.keys()) {
      if (!nextByPath.has(filePath)) {
        targets.push({ anchorEntryId, path: filePath, leafId });
      }
    }
  }

  for (const [anchorEntryId, prevTurn] of prevTurns) {
    if (!nextTurns.has(anchorEntryId)) {
      for (const change of prevTurn.changes) targets.push({ anchorEntryId, path: change.path, leafId });
    }
  }

  return targets;
}

function mergeListWithCachedStats(sessionId: string, list: SessionChangeList): {
  list: SessionChangeList;
  turnStatsStatus: Record<string, TurnStatsFetchState>;
  turnStatsErrors: Record<string, string>;
} {
  const existingEntry = entries.get(sessionId);
  const sameLeaf = existingEntry?.list ? (existingEntry.list.leafId ?? null) === (list.leafId ?? null) : false;
  const nextTurnStatsStatus: Record<string, TurnStatsFetchState> = {};
  const nextTurnStatsErrors: Record<string, string> = {};

  const mergedTurns: TurnChangeList[] = list.turns.map((turn) => {
    const cachedTurn = getTurnCache(sessionId, list.leafId, turn.anchorEntryId, false);
    const mergedChanges = turn.changes.map((change): TurnChangeSummary => {
      const status = resolveChangeStatsStatus(change);
      if (status !== "pending") {
        return change.statsStatus ? change : { ...change, statsStatus: status };
      }
      const cached = cachedTurn?.get(change.path);
      if (cached && cached.revision === change.revision) {
        return {
          ...change,
          status: cached.status,
          added: cached.added,
          removed: cached.removed,
          statsStatus: cached.statsStatus,
          flags: [...cached.flags],
        };
      }
      return { ...change, statsStatus: "pending" };
    });

    const anchor = turn.anchorEntryId;
    const fKey = statsFlightKey(sessionId, list.leafId, anchor);
    const activeFlight = statsInflight.get(fKey);
    const stillPending = hasPendingTurnStats(mergedChanges);
    if (!stillPending) {
      nextTurnStatsStatus[anchor] = "ready";
    } else if (activeFlight && !activeFlight.cancelled) {
      nextTurnStatsStatus[anchor] = "loading";
    } else if (sameLeaf && existingEntry?.turnStatsStatus[anchor] === "error") {
      nextTurnStatsStatus[anchor] = "error";
      if (existingEntry.turnStatsErrors[anchor]) nextTurnStatsErrors[anchor] = existingEntry.turnStatsErrors[anchor];
    } else {
      nextTurnStatsStatus[anchor] = "idle";
    }

    return { ...turn, changes: mergedChanges };
  });

  return {
    list: { ...list, turns: mergedTurns },
    turnStatsStatus: nextTurnStatsStatus,
    turnStatsErrors: nextTurnStatsErrors,
  };
}

function cancelStatsFlight(flight: StatsFlight): void {
  if (flight.state === "settled") return;
  flight.cancelled = true;
  if (flight.state === "queued") {
    const idx = statsQueue.indexOf(flight);
    if (idx !== -1) statsQueue.splice(idx, 1);
  }
  if (statsInflight.get(flight.key) === flight) statsInflight.delete(flight.key);
  flight.state = "settled";
  flight.controller.abort();
  flight.resolve();
}

function cancelSessionWork(sessionId: string, options: { abortList?: boolean; onlyLeafId?: string | null; onlyAnchors?: Set<string> } = {}): void {
  if (options.abortList) {
    const listFlight = inflight.get(sessionId);
    if (listFlight) {
      listFlight.controller.abort();
      inflight.delete(sessionId);
      const current = entries.get(sessionId);
      if (current?.loading) updateEntry(sessionId, { loading: false });
    }
  }
  let changed = false;
  for (const flight of [...statsInflight.values()]) {
    if (flight.sessionId !== sessionId) continue;
    if (options.onlyLeafId !== undefined && flight.leafId !== options.onlyLeafId) continue;
    if (options.onlyAnchors && !options.onlyAnchors.has(flight.anchorEntryId)) continue;
    cancelStatsFlight(flight);
    changed = true;
  }
  if (changed) {
    const current = entries.get(sessionId);
    if (current) {
      const nextStatus = { ...current.turnStatsStatus };
      for (const [anchor, state] of Object.entries(nextStatus)) {
        if (state === "loading" && (!options.onlyAnchors || options.onlyAnchors.has(anchor))) {
          nextStatus[anchor] = "idle";
        }
      }
      updateEntry(sessionId, { turnStatsStatus: nextStatus });
      emit();
    }
    drainStatsQueue();
  }
}

/** Cancels all queued and in-flight per-turn stats requests for a session while retaining cached results. */
export function cancelSessionTurnStats(sessionId: string | null | undefined): void {
  if (!sessionId) return;
  cancelSessionWork(sessionId, { abortList: false });
}

/**
 * Retains an active UI surface's interest in `sessionId`. When the last surface
 * leaves a session (e.g. switching sessions or unmounting), queued and in-flight
 * background stats requests for that session are cancelled immediately.
 */
export function retainSessionFileChanges(sessionId: string | null | undefined): () => void {
  if (!sessionId) return () => {};
  sessionRetainCounts.set(sessionId, (sessionRetainCounts.get(sessionId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (sessionRetainCounts.get(sessionId) ?? 1) - 1;
    if (next <= 0) {
      sessionRetainCounts.delete(sessionId);
      cancelSessionWork(sessionId, { abortList: true });
    } else {
      sessionRetainCounts.set(sessionId, next);
    }
  };
}

function isSessionRetainedOrStandalone(sessionId: string): boolean {
  // If any UI surface is using retain counts, only auto-schedule for retained sessions;
  // when no UI uses retainSessionFileChanges (e.g. direct unit tests), allow auto-scheduling.
  if (sessionRetainCounts.size === 0) return true;
  return (sessionRetainCounts.get(sessionId) ?? 0) > 0;
}

/**
 * Marks the session's list stale (a run ended, the branch moved) and refetches
 * its lightweight metadata. Once the new metadata lands, unchanged historical
 * turns keep their cached line stats and only affected `(anchor, path)` details
 * are invalidated. Passing `{ force: true }` also immediately invalidates all
 * cached details for the session.
 */
export function refreshSessionFileChanges(sessionId: string | null | undefined, options: { force?: boolean } = {}): void {
  if (!sessionId) return;
  const hadBaseline = Boolean(entries.get(sessionId)?.list);
  ensureEntry(sessionId);
  const current = entries.get(sessionId)!;
  updateEntry(sessionId, { refreshKey: current.refreshKey + 1 });
  if (options.force) {
    turnStatsStore.delete(sessionId);
    cancelSessionWork(sessionId, { abortList: false });
    invalidateChangeDetailsForSession(sessionId);
  } else if (!hadBaseline && hasChangeDetailActivity(sessionId)) {
    invalidateChangeDetailsForSession(sessionId);
  } else if (!hadBaseline && hasChangeDetailActivity(sessionId)) {
    // A viewer already holds/requested a detail before any list baseline existed
    // (e.g. cold-restored tab or standalone viewer refresh): without a prior list
    // to diff against, fall back to session invalidation so updates are never missed.
    invalidateChangeDetailsForSession(sessionId);
  }
  emit();
  void fetchSessionFileChanges(sessionId);
}

export async function fetchSessionFileChanges(sessionId: string): Promise<void> {
  const entry = entries.get(sessionId);
  if (!entry) return;
  // Already answering for the newest key: nothing to add. An older flight is
  // aborted and replaced.
  const current = inflight.get(sessionId);
  if (current && current.generation === entry.refreshKey) return current.promise;
  current?.controller.abort();
  const controller = new AbortController();
  const generation = entry.refreshKey;
  updateEntry(sessionId, { loading: true, error: undefined });
  emit();
  let deadline: ReturnType<typeof setTimeout> | undefined = undefined;
  let timedOut = false;
  const promise = (async () => {
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/file-changes`, {
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const body = await response.json().catch(() => ({})) as SessionChangeList & { error?: string };
      if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
      if (controller.signal.aborted) return;
      const latest = entries.get(sessionId);
      if (!latest || latest.refreshKey !== generation) return; // a newer refresh owns the entry now

      const prevList = latest.list;
      if (prevList) {
        const prunedChanged = prevList.store?.prunedAt !== body.store?.prunedAt;
        if (prunedChanged) {
          turnStatsStore.delete(sessionId);
          cancelSessionWork(sessionId, { abortList: false });
          invalidateChangeDetailsForSession(sessionId);
        } else if ((prevList.leafId ?? null) !== (body.leafId ?? null)) {
          // Branch changed: cancel in-flight stats for the previous leaf without
          // wiping its cached stats or cached details (leafId isolates both).
          cancelSessionWork(sessionId, { abortList: false, onlyLeafId: prevList.leafId ?? null });
        } else {
          const changedTargets = collectChangedTargets(prevList, body);
          if (changedTargets.length > 0) {
            const affectedAnchors = new Set<string>();
            for (const target of changedTargets) {
              affectedAnchors.add(target.anchorEntryId);
              getTurnCache(sessionId, body.leafId, target.anchorEntryId, false)?.delete(target.path);
            }
            cancelSessionWork(sessionId, { abortList: false, onlyLeafId: body.leafId ?? null, onlyAnchors: affectedAnchors });
            invalidateChangeDetailsForTargets(sessionId, changedTargets);
          }
        }
      }

      const merged = mergeListWithCachedStats(sessionId, body);
      updateEntry(sessionId, {
        list: merged.list,
        fetchedKey: generation,
        turnStatsStatus: merged.turnStatsStatus,
        turnStatsErrors: merged.turnStatsErrors,
      });

      // Automatically prioritize ONLY the latest turn that has file changes.
      // Never fall back to an earlier pending turn once the latest turn is ready.
      if (isSessionRetainedOrStandalone(sessionId)) {
        const latestTurn = findLatestTurnWithChanges(merged.list.turns);
        if (latestTurn && hasPendingTurnStats(latestTurn.changes)) {
          void requestTurnFileChangeStats(sessionId, latestTurn.anchorEntryId, {
            leafId: merged.list.leafId,
            priority: "latest",
          });
        }
      }
    } catch (error) {
      const latest = entries.get(sessionId);
      // Superseded by a newer refresh or cancelled on session switch: say nothing.
      if (!latest || latest.refreshKey !== generation) return;
      if (controller.signal.aborted && !timedOut) return;
      updateEntry(sessionId, {
        fetchedKey: generation,
        error: timedOut
          ? `request timed out after ${FETCH_DEADLINE_MS}ms`
          : error instanceof Error ? error.message : String(error),
      });
    } finally {
      clearTimeout(deadline);
      const latest = entries.get(sessionId);
      if (latest && inflight.get(sessionId)?.generation === generation) {
        updateEntry(sessionId, { loading: false });
        inflight.delete(sessionId);
      }
      emit();
    }
  })();
  deadline = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, FETCH_DEADLINE_MS);
  const flight = { promise, generation, controller };
  inflight.set(sessionId, flight);
  return promise;
}

function activeRunningStatsCount(): number {
  let count = 0;
  for (const flight of statsInflight.values()) {
    if (flight.state === "running") count += 1;
  }
  return count;
}

function sortStatsQueue(): void {
  const rank = (p: "latest" | "visible") => (p === "latest" ? 0 : 1);
  statsQueue.sort((a, b) => rank(a.priority) - rank(b.priority) || a.seq - b.seq);
}

function drainStatsQueue(): void {
  while (statsQueue.length > 0 && activeRunningStatsCount() < MAX_CONCURRENT_STATS_REQUESTS) {
    const next = statsQueue.shift();
    if (!next || next.cancelled) continue;
    startStatsFlight(next);
  }
}

function startStatsFlight(flight: StatsFlight): void {
  flight.state = "running";
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    flight.controller.abort();
  }, FETCH_DEADLINE_MS);

  const params = new URLSearchParams({
    anchor: flight.anchorEntryId,
    priority: flight.priority,
  });
  if (flight.leafId) params.set("leaf", flight.leafId);

  void (async () => {
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(flight.sessionId)}/file-changes/stats?${params.toString()}`, {
        headers: { Accept: "application/json" },
        signal: flight.controller.signal,
      });
      if (flight.cancelled || flight.controller.signal.aborted) return;
      const body = await response.json().catch(() => ({})) as TurnChangeStatsResponse & { error?: string };
      if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
      if (flight.cancelled || flight.controller.signal.aborted) return;

      const latest = entries.get(flight.sessionId);
      if (!latest?.list || (latest.list.leafId ?? null) !== flight.leafId) return;

      const turnIndex = latest.list.turns.findIndex((turn) => turn.anchorEntryId === flight.anchorEntryId);
      if (turnIndex === -1) return;

      const currentTurn = latest.list.turns[turnIndex];
      const returnedByPath = new Map((body.changes ?? []).map((change) => [change.path, change] as const));
      const turnCache = getTurnCache(flight.sessionId, flight.leafId, flight.anchorEntryId, true)!;

      let appliedAny = false;
      const updatedChanges = currentTurn.changes.map((currentChange): TurnChangeSummary => {
        const incoming = returnedByPath.get(currentChange.path);
        if (!incoming) return currentChange;
        // Isolate stale responses: if the file's metadata revision moved while
        // the stats request was in flight, never overwrite it with old numbers.
        if (currentChange.revision && incoming.revision && currentChange.revision !== incoming.revision) {
          return currentChange;
        }
        const incomingStatus = resolveChangeStatsStatus(incoming);
        if (incomingStatus === "pending") return currentChange;
        appliedAny = true;
        const merged: TurnChangeSummary = {
          ...currentChange,
          status: incoming.status,
          added: incoming.added,
          removed: incoming.removed,
          statsStatus: incomingStatus,
          flags: [...incoming.flags],
        };
        turnCache.set(currentChange.path, {
          revision: currentChange.revision,
          status: merged.status,
          added: merged.added,
          removed: merged.removed,
          statsStatus: incomingStatus,
          flags: [...merged.flags],
        });
        return merged;
      });

      const nextTurns = latest.list.turns.slice();
      nextTurns[turnIndex] = { ...currentTurn, changes: updatedChanges };
      const stillPending = hasPendingTurnStats(updatedChanges);
      const nextTurnStatsStatus = { ...latest.turnStatsStatus };
      const nextTurnStatsErrors = { ...latest.turnStatsErrors };
      if (body.incomplete || stillPending) {
        nextTurnStatsStatus[flight.anchorEntryId] = "error";
        nextTurnStatsErrors[flight.anchorEntryId] = "incomplete";
      } else {
        nextTurnStatsStatus[flight.anchorEntryId] = "ready";
        delete nextTurnStatsErrors[flight.anchorEntryId];
      }
      if (appliedAny || nextTurnStatsStatus[flight.anchorEntryId] !== latest.turnStatsStatus[flight.anchorEntryId]) {
        updateEntry(flight.sessionId, {
          list: { ...latest.list, turns: nextTurns },
          turnStatsStatus: nextTurnStatsStatus,
          turnStatsErrors: nextTurnStatsErrors,
        });
      }
    } catch (error) {
      if (flight.cancelled) return;
      const latest = entries.get(flight.sessionId);
      if (!latest?.list || (latest.list.leafId ?? null) !== flight.leafId) return;
      if (flight.controller.signal.aborted && !timedOut) return;
      const nextTurnStatsStatus = { ...latest.turnStatsStatus, [flight.anchorEntryId]: "error" as const };
      const nextTurnStatsErrors = {
        ...latest.turnStatsErrors,
        [flight.anchorEntryId]: timedOut
          ? `request timed out after ${FETCH_DEADLINE_MS}ms`
          : error instanceof Error ? error.message : String(error),
      };
      updateEntry(flight.sessionId, {
        turnStatsStatus: nextTurnStatsStatus,
        turnStatsErrors: nextTurnStatsErrors,
      });
    } finally {
      clearTimeout(deadline);
      flight.state = "settled";
      if (statsInflight.get(flight.key) === flight) statsInflight.delete(flight.key);
      flight.resolve();
      emit();
      drainStatsQueue();
    }
  })();
}

/**
 * Requests exact +/- line counts for ONE turn on demand. Deduplicates
 * concurrent asks, promotes priority when `latest` joins a queued `visible`
 * request, and bounds concurrent HTTP requests per page.
 */
export function requestTurnFileChangeStats(
  sessionId: string | null | undefined,
  anchorEntryId: string | null | undefined,
  options: { leafId?: string | null; priority?: "latest" | "visible"; force?: boolean } = {},
): Promise<void> {
  if (!sessionId || !anchorEntryId) return Promise.resolve();
  const entry = entries.get(sessionId);
  if (!entry?.list) return Promise.resolve();
  const currentLeafId = entry.list.leafId ?? null;
  if (options.leafId !== undefined && (options.leafId ?? null) !== currentLeafId) return Promise.resolve();

  const turn = entry.list.turns.find((item) => item.anchorEntryId === anchorEntryId);
  if (!turn) return Promise.resolve();
  if (!options.force && !hasPendingTurnStats(turn.changes)) return Promise.resolve();

  const priority = options.priority ?? "visible";
  const key = statsFlightKey(sessionId, currentLeafId, anchorEntryId);
  const existing = statsInflight.get(key);
  if (existing && !existing.cancelled) {
    if (existing.turnRevision === turn.revision) {
      if (existing.state === "queued" && priority === "latest" && existing.priority !== "latest") {
        existing.priority = "latest";
        sortStatsQueue();
      }
      return existing.promise;
    }
    cancelStatsFlight(existing);
  }

  let resolveFlight!: () => void;
  const promise = new Promise<void>((resolve) => { resolveFlight = resolve; });
  const flight: StatsFlight = {
    key,
    sessionId,
    leafId: currentLeafId,
    anchorEntryId,
    turnRevision: turn.revision,
    priority,
    seq: statsSeq++,
    controller: new AbortController(),
    state: "queued",
    cancelled: false,
    promise,
    resolve: resolveFlight,
  };

  statsInflight.set(key, flight);
  statsQueue.push(flight);
  sortStatsQueue();

  const nextStatus = { ...entry.turnStatsStatus, [anchorEntryId]: "loading" as const };
  const nextErrors = { ...entry.turnStatsErrors };
  delete nextErrors[anchorEntryId];
  updateEntry(sessionId, { turnStatsStatus: nextStatus, turnStatsErrors: nextErrors });
  emit();

  drainStatsQueue();
  return promise;
}

/**
 * When a user clicks a file and receives its full detail directly (without
 * waiting for stats), backfill the exact status/counts into the shared turn
 * summary and stats cache so cards and the explorer reflect them immediately.
 */
export function applyDetailToSessionFileChanges(intent: FileChangeIntent, detail: TurnChangeDetail): void {
  const entry = entries.get(intent.sessionId);
  if (!entry?.list) return;
  const currentLeafId = entry.list.leafId ?? null;
  if ((intent.leafId ?? null) !== currentLeafId) return;

  const turnIndex = entry.list.turns.findIndex((turn) => turn.anchorEntryId === intent.anchorEntryId);
  if (turnIndex === -1) return;
  const currentTurn = entry.list.turns[turnIndex];
  const fileIndex = currentTurn.changes.findIndex((change) => change.path === detail.path);
  if (fileIndex === -1) return;

  const currentChange = currentTurn.changes[fileIndex];
  const isUnavailable = detail.status === "unavailable"
    || detail.status === "binary"
    || detail.status === "oversize"
    || detail.status === "post-only"
    || detail.flags.some((flag) =>
      flag === "sensitive"
      || flag === "snapshot-expired"
      || flag === "diff-too-complex"
      || flag === "diff-deferred"
      || flag === "baseline-missing"
      || flag === "out-of-scope"
      || flag === "budget-exhausted"
      || flag === "interrupted"
    );

  const nextStatsStatus = isUnavailable ? "unavailable" as const : "ready" as const;
  const nextChange: TurnChangeSummary = {
    ...currentChange,
    status: detail.status,
    added: isUnavailable ? null : detail.added,
    removed: isUnavailable ? null : detail.removed,
    statsStatus: nextStatsStatus,
    flags: [...detail.flags],
  };

  const turnCache = getTurnCache(intent.sessionId, currentLeafId, intent.anchorEntryId, true)!;
  turnCache.set(detail.path, {
    revision: currentChange.revision,
    status: nextChange.status,
    added: nextChange.added,
    removed: nextChange.removed,
    statsStatus: nextStatsStatus,
    flags: [...nextChange.flags],
  });

  const unchangedSummary = currentChange.status === nextChange.status
    && currentChange.added === nextChange.added
    && currentChange.removed === nextChange.removed
    && resolveChangeStatsStatus(currentChange) === nextStatsStatus
    && JSON.stringify(currentChange.flags) === JSON.stringify(nextChange.flags);
  if (unchangedSummary) return;

  const nextChanges = currentTurn.changes.slice();
  nextChanges[fileIndex] = nextChange;
  const nextTurns = entry.list.turns.slice();
  nextTurns[turnIndex] = { ...currentTurn, changes: nextChanges };

  const nextStatus = { ...entry.turnStatsStatus };
  const nextErrors = { ...entry.turnStatsErrors };
  if (!hasPendingTurnStats(nextChanges)) {
    nextStatus[intent.anchorEntryId] = "ready";
    delete nextErrors[intent.anchorEntryId];
  }

  updateEntry(intent.sessionId, {
    list: { ...entry.list, turns: nextTurns },
    turnStatsStatus: nextStatus,
    turnStatsErrors: nextErrors,
  });
  emit();
}

subscribeChangeDetailLoaded((intent, detail) => {
  applyDetailToSessionFileChanges(intent, detail);
});

export function resetSessionFileChangesForTests() {
  for (const flight of inflight.values()) flight.controller.abort();
  for (const flight of [...statsInflight.values()]) cancelStatsFlight(flight);
  entries.clear();
  listeners.clear();
  inflight.clear();
  turnStatsStore.clear();
  statsQueue.length = 0;
  statsInflight.clear();
  sessionRetainCounts.clear();
  statsSeq = 1;
  resetChangeDetailCacheForTests();
}
