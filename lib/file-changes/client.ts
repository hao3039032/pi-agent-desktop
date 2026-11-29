/**
 * The browser's copy of a session's change list: one entry per session,
 * shared by every surface that shows it (the chat's cards, the file panel's
 * changed-files navigation), refetched when a run ends or the shown branch
 * moves. Holds summaries only — paths, statuses, counts — never file
 * contents; the viewer fetches a change's diff when it opens one.
 *
 * Requests are serialized per session: one in flight at a time, with a
 * generation so a late answer can never overwrite a newer one, an abort when
 * a newer refresh supersedes it, and a deadline so a hung request does not
 * pin the entry as loading forever. The cache is bounded (oldest sessions
 * leave first).
 */
import type { SessionChangeList } from "./types";
import { invalidateChangeDetailsForSession, resetChangeDetailCacheForTests } from "./detail-cache.ts";

export interface SessionChangeEntry {
  list: SessionChangeList | null;
  /** Bumped on every refresh the caller asks for; a fetch records the key it answered for. */
  refreshKey: number;
  fetchedKey: number;
  loading: boolean;
  error?: string;
}

// Entries are replaced, never mutated: useSyncExternalStore re-renders on a
// changed snapshot identity, so a fetch that filled in the same object
// would leave every subscriber showing the previous state.
function updateEntry(sessionId: string, patch: Partial<SessionChangeEntry>) {
  const current = entries.get(sessionId);
  if (!current) return null;
  const next = { ...current, ...patch };
  entries.set(sessionId, next);
  return next;
}

const CACHE_LIMIT = 20;
const FETCH_DEADLINE_MS = 20_000;
const entries = new Map<string, SessionChangeEntry>();
const listeners = new Set<() => void>();
const inflight = new Map<string, { promise: Promise<void>; generation: number; controller: AbortController }>();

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
    entry = { list: null, refreshKey: 0, fetchedKey: -1, loading: false };
    entries.set(sessionId, entry);
    // Bounded: the session used longest ago leaves (its list is re-read when asked for again).
    while (entries.size > CACHE_LIMIT) {
      const oldest = entries.keys().next().value as string | undefined;
      if (!oldest || oldest === sessionId) break;
      if (inflight.has(oldest)) inflight.get(oldest)?.controller.abort();
      inflight.delete(oldest);
      entries.delete(oldest);
    }
  }
  return entry;
}

/**
 * Marks the session's list stale (a run ended, the branch moved) and refetches
 * it. A fetch already under way is superseded — aborted — so its answer cannot
 * land over the newer one; a stale entry is never served as current.
 */
export function refreshSessionFileChanges(sessionId: string | null | undefined, _options: { force?: boolean } = {}): void {
  void _options;
  if (!sessionId) return;
  ensureEntry(sessionId);
  const current = entries.get(sessionId)!;
  updateEntry(sessionId, { refreshKey: current.refreshKey + 1 });
  // A refreshed list means the turns' records may have changed with it: the
  // details cached for this session are history that was just superseded.
  invalidateChangeDetailsForSession(sessionId);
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
      updateEntry(sessionId, { list: body, fetchedKey: generation });
    } catch (error) {
      const latest = entries.get(sessionId);
      // Superseded by a newer refresh: that one owns the entry; say nothing.
      if (!latest || latest.refreshKey !== generation) return;
      // The previous list stays (stale by its key); the error says why it is not fresh.
      updateEntry(sessionId, {
        fetchedKey: generation,
        error: controller.signal.aborted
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
  deadline = setTimeout(() => controller.abort(), FETCH_DEADLINE_MS);
  const flight = { promise, generation, controller };
  inflight.set(sessionId, flight);
  return promise;
}

export function resetSessionFileChangesForTests() {
  for (const flight of inflight.values()) flight.controller.abort();
  entries.clear();
  listeners.clear();
  inflight.clear();
  resetChangeDetailCacheForTests();
}
