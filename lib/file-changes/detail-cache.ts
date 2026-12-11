/**
 * Browser-side cache and singleflight for a turn's single-file change detail
 * (`GET /api/sessions/[id]/file-changes/detail`). One request per question
 * even when several surfaces ask at once, bounded by both entry count and
 * total JSON characters, and invalidated surgically when specific turn files
 * change or across the whole session on pruning / authorization refusal.
 */
import type { FileChangeIntent } from "../file-viewer-state";
import type { TurnChangeDetail } from "./types";

export interface ChangeDetailAnswer {
  detail: TurnChangeDetail | null;
  /** Why there is no detail: `not-recorded` (nothing captured for this turn and path), or the turn is not on the branch the tab names. */
  missing?: "not-recorded" | "off-branch";
}

export interface ChangeDetailTarget {
  anchorEntryId: string;
  path: string;
  /** When omitted, matches any branch leaf for `(sessionId, anchorEntryId, path)`. */
  leafId?: string | null;
}

/** A timeout answer carries this code; the viewer translates it. */
export const CHANGE_DETAIL_TIMEOUT = "pi-web:change-detail-timeout";
export const CHANGE_DETAIL_INVALID_RESPONSE = "pi-web:change-detail-invalid-response";

interface CacheEntry {
  sessionId: string;
  leafId: string | null;
  anchorEntryId: string;
  path: string;
  sessionGeneration: number;
  keyGeneration: number;
  answer: ChangeDetailAnswer;
  chars: number;
}

interface Flight {
  key: string;
  sessionId: string;
  leafId: string | null;
  anchorEntryId: string;
  path: string;
  sessionGeneration: number;
  keyGeneration: number;
  controller: AbortController;
  /** The session or target refreshed while this request was out: it owns nothing any more. */
  superseded: boolean;
  /** Everything was reset (tests): the request is dropped, never restarted. */
  reset: boolean;
  /** An authorization failure is final for this flight; it must not restart. */
  failure?: Error;
  promise: Promise<ChangeDetailAnswer>;
}

export type ChangeDetailInvalidationReason = "refresh" | "authorization";

interface InvalidationSubscription {
  listener: (reason: ChangeDetailInvalidationReason) => void;
  filter?: ChangeDetailTarget;
}

/** At most this many answers, and at most this much of them: a detail holds whole file contents, so counting entries alone bounds nothing. */
const CACHE_LIMIT = 16;
const CACHE_BUDGET_CHARS = 8 * 1024 * 1024;
/** One answer above this is served to its callers and not kept: a few huge files would spend the whole budget. */
const CACHE_ENTRY_MAX_CHARS = 2 * 1024 * 1024;

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Flight>();
const sessionGenerations = new Map<string, number>();
const keyGenerations = new Map<string, number>();
const invalidationListeners = new Map<string, Set<InvalidationSubscription>>();
const detailObservers = new Set<(intent: FileChangeIntent, detail: TurnChangeDetail) => void>();
let cacheChars = 0;

/** Registers a passive observer invoked when a detail response validates (used by `client.ts` to backfill pending card counts). */
export function subscribeChangeDetailLoaded(observer: (intent: FileChangeIntent, detail: TurnChangeDetail) => void): () => void {
  detailObservers.add(observer);
  return () => {
    detailObservers.delete(observer);
  };
}

/**
 * Mounted viewers subscribe to their session so an invalidation refreshes the
 * open question, not only the next open. Providing `filter` limits surgical
 * target invalidations to the open `(anchorEntryId, path, leafId)` while
 * whole-session / authorization invalidations still notify every subscriber.
 */
export function subscribeChangeDetailInvalidation(
  sessionId: string,
  listener: (reason: ChangeDetailInvalidationReason) => void,
  filter?: ChangeDetailTarget,
): () => void {
  let listeners = invalidationListeners.get(sessionId);
  if (!listeners) {
    listeners = new Set();
    invalidationListeners.set(sessionId, listeners);
  }
  const sub: InvalidationSubscription = { listener, filter };
  listeners.add(sub);
  return () => {
    listeners.delete(sub);
    if (listeners.size === 0) invalidationListeners.delete(sessionId);
  };
}

function matchesTarget(
  candidate: { anchorEntryId: string; path: string; leafId: string | null },
  target: ChangeDetailTarget,
): boolean {
  if (candidate.anchorEntryId !== target.anchorEntryId || candidate.path !== target.path) return false;
  if (target.leafId !== undefined && candidate.leafId !== (target.leafId ?? null)) return false;
  return true;
}

function notifyInvalidation(sessionId: string, reason: ChangeDetailInvalidationReason, targets?: readonly ChangeDetailTarget[]): void {
  const subs = [...(invalidationListeners.get(sessionId) ?? [])];
  for (const sub of subs) {
    if (!targets || !sub.filter) {
      sub.listener(reason);
      continue;
    }
    const subCandidate = {
      anchorEntryId: sub.filter.anchorEntryId,
      path: sub.filter.path,
      leafId: sub.filter.leafId ?? null,
    };
    if (targets.some((target) => matchesTarget(subCandidate, target))) {
      sub.listener(reason);
    }
  }
}

/** How long a detail request may take before the reader is told it timed out. Read per request; a test may shorten it through the global. */
function changeDetailDeadlineMs(): number {
  return Number((globalThis as unknown as { __PI_WEB_FILE_CHANGE_DEADLINE_MS__?: number }).__PI_WEB_FILE_CHANGE_DEADLINE_MS__) || 20_000;
}

/** Marks a phase on the browser timeline, for the loading e2e's staged timing; not every runtime has the API (tests run on the server). */
function markPhase(name: string) {
  try { performance.mark(name); } catch { /* ignore */ }
}

export function changeDetailKey(intent: FileChangeIntent, filePath: string): string {
  // The branch leaf names the branch the turn must be on; the anchor the
  // turn; the path the file. A different leaf is a different question.
  return JSON.stringify([intent.sessionId, intent.leafId ?? null, intent.anchorEntryId, filePath]);
}

function sessionGenerationOf(sessionId: string): number {
  return sessionGenerations.get(sessionId) ?? 0;
}

function keyGenerationOf(key: string): number {
  return keyGenerations.get(key) ?? 0;
}

/** The answer's size in the cache's accounting: its JSON, in characters. */
function answerChars(answer: ChangeDetailAnswer): number {
  if (!answer.detail) return 0;
  try { return JSON.stringify(answer.detail).length; } catch { return Number.MAX_SAFE_INTEGER; }
}

function evict(key: string) {
  const entry = cache.get(key);
  if (!entry) return;
  cache.delete(key);
  cacheChars -= entry.chars;
}

/** The cached answer for this question, if any; reading it counts as the most recent use. */
export function getCachedChangeDetail(intent: FileChangeIntent, filePath: string): ChangeDetailAnswer | undefined {
  const key = changeDetailKey(intent, filePath);
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (entry.sessionGeneration !== sessionGenerationOf(intent.sessionId) || entry.keyGeneration !== keyGenerationOf(key)) {
    evict(key);
    return undefined;
  }
  // LRU: re-insert so the entry used longest ago leaves first.
  cache.delete(key);
  cache.set(key, entry);
  return entry.answer;
}

function cacheAnswer(
  intent: FileChangeIntent,
  filePath: string,
  key: string,
  sessionGeneration: number,
  keyGeneration: number,
  answer: ChangeDetailAnswer,
): void {
  const chars = answerChars(answer);
  if (chars > CACHE_ENTRY_MAX_CHARS) return; // too large to keep: served, not cached
  evict(key);
  cache.set(key, {
    sessionId: intent.sessionId,
    leafId: intent.leafId ?? null,
    anchorEntryId: intent.anchorEntryId,
    path: filePath,
    sessionGeneration,
    keyGeneration,
    answer,
    chars,
  });
  cacheChars += chars;
  while (cache.size > CACHE_LIMIT || cacheChars > CACHE_BUDGET_CHARS) {
    const oldest = cache.keys().next().value as string | undefined;
    if (!oldest) break;
    evict(oldest);
  }
}

function timeoutError(): Error & { code: string } {
  return Object.assign(new Error(`request timed out after ${changeDetailDeadlineMs()}ms`), { code: CHANGE_DETAIL_TIMEOUT });
}

function invalidResponseError(cause?: unknown): Error & { code: string } {
  return Object.assign(new Error("Invalid change detail response", { cause }), { code: CHANGE_DETAIL_INVALID_RESPONSE });
}

function validateChangeDetail(body: unknown, intent: FileChangeIntent, filePath: string): TurnChangeDetail {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw invalidResponseError();
  const detail = body as TurnChangeDetail;
  if (detail.path !== filePath || detail.anchorEntryId !== intent.anchorEntryId) throw invalidResponseError();
  if (!Number.isInteger(detail.added) || detail.added < 0 || !Number.isInteger(detail.removed) || detail.removed < 0) throw invalidResponseError();
  if (!Array.isArray(detail.flags) || !detail.flags.every((flag) => typeof flag === "string")) throw invalidResponseError();
  if (!Array.isArray(detail.steps) || !Array.isArray(detail.turnFlags) || !detail.turnFlags.every((flag) => typeof flag === "string")) throw invalidResponseError();
  if (detail.source !== "captured" && detail.source !== "legacy") throw invalidResponseError();
  const statuses = new Set(["added", "modified", "deleted", "renamed", "unchanged", "binary", "oversize", "unavailable", "partial", "post-only"]);
  if (typeof detail.status !== "string" || !statuses.has(detail.status)) throw invalidResponseError();
  for (const field of ["renamedFrom", "patch", "afterText", "patchText"] as const) {
    if (detail[field] !== undefined && typeof detail[field] !== "string") throw invalidResponseError();
  }
  if (detail.before !== undefined && (!detail.before || typeof detail.before.name !== "string" || typeof detail.before.contents !== "string")) throw invalidResponseError();
  if (detail.after !== undefined && (!detail.after || typeof detail.after.name !== "string")) throw invalidResponseError();
  if (detail.fileDiff !== undefined) {
    if (!detail.fileDiff || typeof detail.fileDiff !== "object" || typeof detail.fileDiff.name !== "string") throw invalidResponseError();
    if (detail.fileDiff.hunks !== undefined && !Array.isArray(detail.fileDiff.hunks)) throw invalidResponseError();
  }
  return detail;
}

function isFlightSuperseded(flight: Flight): boolean {
  return flight.superseded
    || flight.sessionGeneration !== sessionGenerationOf(flight.sessionId)
    || flight.keyGeneration !== keyGenerationOf(flight.key);
}

/**
 * The turn's change of one file: served from cache unless `force` is set
 * (the viewer's explicit retry), singleflighted otherwise, and cached only
 * after the complete JSON body passes shape/identity checks. Every headers
 * and body boundary re-checks flight ownership: an invalidation after the
 * body arrived makes the old caller wait on/join a fresh request, while a
 * reset drops it and an authorization failure rejects without retrying.
 */
export function fetchChangeDetail(intent: FileChangeIntent, filePath: string, options: { force?: boolean } = {}): Promise<ChangeDetailAnswer> {
  const key = changeDetailKey(intent, filePath);
  const cached = getCachedChangeDetail(intent, filePath);
  if (cached && !options.force) return Promise.resolve(cached);
  const sessionGeneration = sessionGenerationOf(intent.sessionId);
  const keyGeneration = keyGenerationOf(key);
  const pending = inflight.get(key);
  if (pending && !isFlightSuperseded(pending) && pending.sessionGeneration === sessionGeneration && pending.keyGeneration === keyGeneration) {
    return pending.promise;
  }

  const params = new URLSearchParams({ anchor: intent.anchorEntryId, path: filePath });
  if (intent.leafId) params.set("leaf", intent.leafId);
  const flight: Flight = {
    key,
    sessionId: intent.sessionId,
    leafId: intent.leafId ?? null,
    anchorEntryId: intent.anchorEntryId,
    path: filePath,
    sessionGeneration,
    keyGeneration,
    controller: new AbortController(),
    superseded: false,
    reset: false,
    promise: Promise.resolve({ detail: null }),
  };
  let timedOut = false;
  const deadline = setTimeout(() => { timedOut = true; flight.controller.abort(); }, changeDetailDeadlineMs());
  flight.promise = (async () => {
    markPhase("pi-web:change-detail:request-start");
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(intent.sessionId)}/file-changes/detail?${params.toString()}`, {
        headers: { Accept: "application/json" },
        signal: flight.controller.signal,
      });
      if (flight.reset) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      if (flight.failure) throw flight.failure;
      if (isFlightSuperseded(flight)) return fetchChangeDetail(intent, filePath);
      if (timedOut) throw timeoutError();

      let body: unknown;
      if (response.ok) {
        try {
          body = await response.json();
        } catch (cause) {
          if (flight.reset) throw cause;
          if (flight.failure) throw flight.failure;
          if (isFlightSuperseded(flight)) return fetchChangeDetail(intent, filePath);
          if (timedOut) throw timeoutError();
          throw invalidResponseError(cause);
        }
      } else {
        // Only an error response may fall back to a bare HTTP status. A
        // successful response with broken/truncated/aborted JSON is a failure.
        body = await response.json().catch(() => ({}));
      }

      if (flight.reset) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      if (flight.failure) throw flight.failure;
      if (isFlightSuperseded(flight)) return fetchChangeDetail(intent, filePath);
      if (timedOut) throw timeoutError();

      const errorBody = (body ?? {}) as { error?: unknown; code?: unknown };
      if (!response.ok) {
        if (response.status === 404 && (errorBody.code === "not-recorded" || errorBody.code === "unknown-leaf" || errorBody.code === "branch-empty")) {
          const answer: ChangeDetailAnswer = { detail: null, missing: errorBody.code === "unknown-leaf" || errorBody.code === "branch-empty" ? "off-branch" : "not-recorded" };
          cacheAnswer(intent, filePath, key, flight.sessionGeneration, flight.keyGeneration, answer);
          return answer;
        }
        const failure = new Error(typeof errorBody.error === "string" ? errorBody.error : `HTTP ${response.status}`);
        // A refusal invalidates the whole session: no old body remains on a
        // mounted viewer, and no superseded flight restarts in a 403 loop.
        if (response.status === 401 || response.status === 403) invalidateSessionAfterRefusal(flight.sessionId, key, failure);
        throw failure;
      }
      const validated = validateChangeDetail(body, intent, filePath);
      const answer: ChangeDetailAnswer = { detail: validated };
      cacheAnswer(intent, filePath, key, flight.sessionGeneration, flight.keyGeneration, answer);
      for (const observer of [...detailObservers]) {
        try { observer(intent, validated); } catch { /* ignore observer errors */ }
      }
      markPhase("pi-web:change-detail:response-end");
      return answer;
    } catch (cause) {
      if (flight.reset) throw cause;
      if (flight.failure) throw flight.failure;
      if (isFlightSuperseded(flight)) return fetchChangeDetail(intent, filePath);
      throw timedOut ? timeoutError() : cause instanceof Error ? cause : new Error(String(cause));
    } finally {
      clearTimeout(deadline);
      if (inflight.get(key) === flight) inflight.delete(key);
    }
  })();
  inflight.set(key, flight);
  return flight.promise;
}

/**
 * Surgically invalidates only the affected `(anchorEntryId, path)` details of a
 * session. Untouched historical turns remain cached and mounted viewers showing
 * them are never needlessly reloaded.
 */
export function invalidateChangeDetailsForTargets(sessionId: string, targets: readonly ChangeDetailTarget[]): void {
  if (targets.length === 0) return;
  for (const target of targets) {
    if (target.leafId !== undefined) {
      const exactKey = changeDetailKey({ sessionId, anchorEntryId: target.anchorEntryId, leafId: target.leafId }, target.path);
      keyGenerations.set(exactKey, keyGenerationOf(exactKey) + 1);
    }
  }
  for (const [key, entry] of [...cache.entries()]) {
    if (entry.sessionId !== sessionId) continue;
    if (targets.some((target) => matchesTarget(entry, target))) {
      keyGenerations.set(key, keyGenerationOf(key) + 1);
      evict(key);
    }
  }
  for (const flight of [...inflight.values()]) {
    if (flight.sessionId !== sessionId || flight.superseded) continue;
    if (targets.some((target) => matchesTarget(flight, target))) {
      keyGenerations.set(flight.key, keyGenerationOf(flight.key) + 1);
      flight.superseded = true;
      if (inflight.get(flight.key) === flight) inflight.delete(flight.key);
      flight.controller.abort();
    }
  }
  notifyInvalidation(sessionId, "refresh", targets);
}

/** True when any cached answer, in-flight request, or mounted viewer exists for `sessionId`. */
export function hasChangeDetailActivity(sessionId: string): boolean {
  if ((invalidationListeners.get(sessionId)?.size ?? 0) > 0) return true;
  for (const entry of cache.values()) if (entry.sessionId === sessionId) return true;
  for (const flight of inflight.values()) if (flight.sessionId === sessionId) return true;
  return false;
}

/**
 * Whole-session invalidation: drops every cached detail of the session and
 * supersedes every in-flight detail request for it.
 */
export function invalidateChangeDetailsForSession(sessionId: string): void {
  sessionGenerations.set(sessionId, sessionGenerationOf(sessionId) + 1);
  dropSessionAnswers(sessionId);
  for (const flight of [...inflight.values()]) {
    if (flight.sessionId !== sessionId || flight.superseded) continue;
    flight.superseded = true;
    if (inflight.get(flight.key) === flight) inflight.delete(flight.key);
    flight.controller.abort();
  }
  notifyInvalidation(sessionId, "refresh");
}

function dropSessionAnswers(sessionId: string): void {
  for (const key of [...cache.keys()]) {
    if (cache.get(key)?.sessionId === sessionId) evict(key);
  }
}

/** A refusal invalidates the session's other questions without retrying any refused flight. */
function invalidateSessionAfterRefusal(sessionId: string, refusedKey: string, failure: Error): void {
  sessionGenerations.set(sessionId, sessionGenerationOf(sessionId) + 1);
  dropSessionAnswers(sessionId);
  for (const flight of [...inflight.values()]) {
    if (flight.sessionId !== sessionId || flight.superseded) continue;
    flight.failure = failure;
    if (flight.key === refusedKey) continue;
    flight.superseded = true;
    if (inflight.get(flight.key) === flight) inflight.delete(flight.key);
    flight.controller.abort();
  }
  notifyInvalidation(sessionId, "authorization");
}

/** Reset everything (tests): the requests still out are aborted and dropped, never restarted. */
export function resetChangeDetailCacheForTests(): void {
  for (const flight of [...inflight.values()]) {
    flight.reset = true;
    if (inflight.get(flight.key) === flight) inflight.delete(flight.key);
    flight.controller.abort();
  }
  cache.clear();
  inflight.clear();
  sessionGenerations.clear();
  keyGenerations.clear();
  invalidationListeners.clear();
  cacheChars = 0;
}
