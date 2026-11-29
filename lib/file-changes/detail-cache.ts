"use client";

/**
 * The browser's copy of one turn's change of one file (the diff detail the
 * viewer shows), with singleflight and a bounded in-memory cache. The same
 * history detail is asked for again whenever a reader returns to a change —
 * another turn of the same conversation, a tab switch, a mode switch back —
 * and the server answers it in tens of milliseconds warm but seconds cold:
 * a cached answer makes the repeat open instant and the singleflight keeps
 * two surfaces from racing for it. Summaries (the change list) are the
 * client store's business (`client.ts`); the list's refresh invalidates the
 * details of its session, because a run that changed files changed what the
 * turn's records say. Nothing here is written to localStorage: a detail
 * holds file contents.
 *
 * A 404 that names what is missing is an answer ("nothing recorded for this
 * turn and path", or the turn is not on the branch the tab names) and is
 * cached like any other; any other failure — a timeout, a refused path, a
 * session that is gone — is not cached, and the next call asks again.
 *
 * Invalidation owns the requests too: every answer and every request in
 * flight belongs to a generation of its session. A refresh moves the
 * generation, drops the session's answers and supersedes its requests in
 * flight; a superseded request never writes into the cache, a caller that
 * asks after the refresh never joins it, and a caller still waiting on it is
 * answered by a fresh request instead (never by the superseded answer).
 */

import type { TurnChangeDetail } from "./types";
import type { FileChangeIntent } from "@/lib/file-viewer-state";

export interface ChangeDetailAnswer {
  detail: TurnChangeDetail | null;
  /** Why there is no detail: `not-recorded` (nothing captured for this turn and path), or the turn is not on the branch the tab names. */
  missing?: "not-recorded" | "off-branch";
}

/** A timeout answer carries this code; the viewer translates it. */
export const CHANGE_DETAIL_TIMEOUT = "pi-web:change-detail-timeout";
export const CHANGE_DETAIL_INVALID_RESPONSE = "pi-web:change-detail-invalid-response";

interface CacheEntry {
  sessionId: string;
  generation: number;
  answer: ChangeDetailAnswer;
  chars: number;
}

interface Flight {
  key: string;
  sessionId: string;
  generation: number;
  controller: AbortController;
  /** The session's list refreshed while this request was out: it owns nothing any more. */
  superseded: boolean;
  /** Everything was reset (tests): the request is dropped, never restarted. */
  reset: boolean;
  /** An authorization failure is final for this flight; it must not restart. */
  failure?: Error;
  promise: Promise<ChangeDetailAnswer>;
}

/** At most this many answers, and at most this much of them: a detail holds whole file contents, so counting entries alone bounds nothing. */
const CACHE_LIMIT = 16;
const CACHE_BUDGET_CHARS = 8 * 1024 * 1024;
/** One answer above this is served to its callers and not kept: a few huge files would spend the whole budget. */
const CACHE_ENTRY_MAX_CHARS = 2 * 1024 * 1024;

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Flight>();
const generations = new Map<string, number>();
export type ChangeDetailInvalidationReason = "refresh" | "authorization";
const invalidationListeners = new Map<string, Set<(reason: ChangeDetailInvalidationReason) => void>>();
let cacheChars = 0;

/** Mounted viewers subscribe to their session so an invalidation refreshes the open question, not only the next open. */
export function subscribeChangeDetailInvalidation(sessionId: string, listener: (reason: ChangeDetailInvalidationReason) => void): () => void {
  let listeners = invalidationListeners.get(sessionId);
  if (!listeners) {
    listeners = new Set();
    invalidationListeners.set(sessionId, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) invalidationListeners.delete(sessionId);
  };
}

function notifyInvalidation(sessionId: string, reason: ChangeDetailInvalidationReason): void {
  for (const listener of [...(invalidationListeners.get(sessionId) ?? [])]) listener(reason);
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

function generationOf(sessionId: string): number {
  return generations.get(sessionId) ?? 0;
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
  if (entry.generation !== generationOf(intent.sessionId)) {
    // Belongs to a superseded generation (cannot happen through the
    // invalidation path, which drops it; kept as the invariant).
    evict(key);
    return undefined;
  }
  // LRU: re-insert so the entry used longest ago leaves first.
  cache.delete(key);
  cache.set(key, entry);
  return entry.answer;
}

function cacheAnswer(sessionId: string, key: string, generation: number, answer: ChangeDetailAnswer): void {
  const chars = answerChars(answer);
  if (chars > CACHE_ENTRY_MAX_CHARS) return; // too large to keep: served, not cached
  evict(key);
  cache.set(key, { sessionId, generation, answer, chars });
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
  const generation = generationOf(intent.sessionId);
  const pending = inflight.get(key);
  if (pending && !pending.superseded && pending.generation === generation) return pending.promise;

  const params = new URLSearchParams({ anchor: intent.anchorEntryId, path: filePath });
  if (intent.leafId) params.set("leaf", intent.leafId);
  const flight: Flight = { key, sessionId: intent.sessionId, generation, controller: new AbortController(), superseded: false, reset: false, promise: Promise.resolve({ detail: null }) };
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
      if (flight.superseded || flight.generation !== generationOf(flight.sessionId)) return fetchChangeDetail(intent, filePath);
      if (timedOut) throw timeoutError();

      let body: unknown;
      if (response.ok) {
        try {
          body = await response.json();
        } catch (cause) {
          if (flight.reset) throw cause;
          if (flight.failure) throw flight.failure;
          if (flight.superseded || flight.generation !== generationOf(flight.sessionId)) return fetchChangeDetail(intent, filePath);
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
      if (flight.superseded || flight.generation !== generationOf(flight.sessionId)) return fetchChangeDetail(intent, filePath);
      if (timedOut) throw timeoutError();

      const errorBody = (body ?? {}) as { error?: unknown; code?: unknown };
      if (!response.ok) {
        if (response.status === 404 && (errorBody.code === "not-recorded" || errorBody.code === "unknown-leaf" || errorBody.code === "branch-empty")) {
          // A 404 that names what is missing is an answer, not an outage: the
          // turn has no record of this path, or is not on the branch the tab
          // names. (A 404 without a code is the session itself being gone:
          // a failure, retried, never cached as "nothing recorded".)
          const answer: ChangeDetailAnswer = { detail: null, missing: errorBody.code === "unknown-leaf" || errorBody.code === "branch-empty" ? "off-branch" : "not-recorded" };
          cacheAnswer(flight.sessionId, key, flight.generation, answer);
          return answer;
        }
        const failure = new Error(typeof errorBody.error === "string" ? errorBody.error : `HTTP ${response.status}`);
        // A refusal invalidates the whole session: no old body remains on a
        // mounted viewer, and no superseded flight restarts in a 403 loop.
        if (response.status === 401 || response.status === 403) invalidateSessionAfterRefusal(flight.sessionId, key, failure);
        throw failure;
      }
      const answer: ChangeDetailAnswer = { detail: validateChangeDetail(body, intent, filePath) };
      cacheAnswer(flight.sessionId, key, flight.generation, answer);
      markPhase("pi-web:change-detail:response-end");
      return answer;
    } catch (cause) {
      if (flight.reset) throw cause;
      if (flight.failure) throw flight.failure;
      if (flight.superseded || flight.generation !== generationOf(flight.sessionId)) return fetchChangeDetail(intent, filePath);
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
 * The session's change list was refreshed (a run ended, the branch moved) or
 * its authorization moved: what its turns' records say may have changed with
 * it, so every cached detail of the session is dropped, and every request of
 * the session still out is superseded — it owns nothing, and a new ask never
 * joins it. The next open asks again.
 */
export function invalidateChangeDetailsForSession(sessionId: string): void {
  generations.set(sessionId, generationOf(sessionId) + 1);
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
  generations.set(sessionId, generationOf(sessionId) + 1);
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
  generations.clear();
  invalidationListeners.clear();
  cacheChars = 0;
}
