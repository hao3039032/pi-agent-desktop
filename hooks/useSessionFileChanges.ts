"use client";

// Fork-owned: one shared view of a session's file changes for every surface
// that lists them. The list is read once per session as lightweight metadata
// and refreshed whenever `refreshKey` moves — AppShell bumps it when a run's
// tools finish and names the shown branch leaf, ChatWindow names the loaded
// context's leaf — so a branch navigation re-reads the list on the active
// branch while preserving cached stats for unchanged historical turns.
// Switching away from a session cancels its queued/in-flight stats requests
// once no surface retains it.

import { useEffect, useRef, useSyncExternalStore } from "react";
import {
  fetchSessionFileChanges,
  findLatestTurnWithChanges,
  getSessionFileChanges,
  refreshSessionFileChanges,
  requestTurnFileChangeStats,
  retainSessionFileChanges,
  subscribeSessionFileChanges,
  type TurnStatsFetchState,
} from "@/lib/file-changes/client";
import { hasPendingTurnStats } from "@/lib/file-changes/stats-status";

const invariantSubscribe = (cb: () => void) => subscribeSessionFileChanges(cb);

export function useSessionFileChanges(sessionId: string | null | undefined, refreshKey: string | number = 0) {
  const entry = useSyncExternalStore(invariantSubscribe, () => getSessionFileChanges(sessionId), () => undefined);
  const seenKeyRef = useRef<{ sessionId: string | null | undefined; key: unknown }>({ sessionId, key: refreshKey });

  useEffect(() => {
    if (!sessionId) return;
    const release = retainSessionFileChanges(sessionId);
    const current = getSessionFileChanges(sessionId);
    if (!current) {
      refreshSessionFileChanges(sessionId);
    } else if (current.fetchedKey < current.refreshKey || current.error) {
      void fetchSessionFileChanges(sessionId);
    } else if (current.list) {
      // Returning to a cached session: resume ONLY the latest turn with changes
      // if it is still pending; never fall back to an earlier pending historical turn.
      const latestTurn = findLatestTurnWithChanges(current.list.turns);
      if (latestTurn && hasPendingTurnStats(latestTurn.changes)) {
        void requestTurnFileChangeStats(sessionId, latestTurn.anchorEntryId, {
          leafId: current.list.leafId,
          priority: "latest",
        });
      }
    }
    return release;
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId) {
      seenKeyRef.current = { sessionId, key: refreshKey };
      return;
    }
    if (seenKeyRef.current.sessionId !== sessionId) {
      seenKeyRef.current = { sessionId, key: refreshKey };
      return;
    }
    if (seenKeyRef.current.key === refreshKey) return;
    seenKeyRef.current = { sessionId, key: refreshKey };
    refreshSessionFileChanges(sessionId);
  }, [sessionId, refreshKey]);

  return entry;
}

/** Subscribes to one turn's lazy line-count fetch state (`idle` / `loading` / `ready` / `error`). */
export function useTurnFileChangeStatsState(
  sessionId: string | null | undefined,
  anchorEntryId: string | null | undefined,
): TurnStatsFetchState {
  return useSyncExternalStore(
    invariantSubscribe,
    () => {
      if (!sessionId || !anchorEntryId) return "idle";
      return getSessionFileChanges(sessionId)?.turnStatsStatus[anchorEntryId] ?? "idle";
    },
    () => "idle",
  );
}
