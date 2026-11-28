"use client";

// Fork-owned: one shared view of a session's file changes for every surface
// that lists them. The list is read once per session and again whenever
// `refreshKey` moves — AppShell bumps it when a run's tools finish and
// names the shown branch leaf, ChatWindow names the loaded context's leaf —
// so a branch navigation re-reads a list that is computed on the active
// branch. Fetches are serialized per session in lib/file-changes/client.ts
// (generation, abort, deadline); a stale list is shown with its error, never
// as current.

import { useEffect, useRef, useSyncExternalStore } from "react";
import { fetchSessionFileChanges, getSessionFileChanges, refreshSessionFileChanges, subscribeSessionFileChanges } from "@/lib/file-changes/client";

const invariantSubscribe = (cb: () => void) => subscribeSessionFileChanges(cb);

export function useSessionFileChanges(sessionId: string | null | undefined, refreshKey: string | number = 0) {
  const entry = useSyncExternalStore(invariantSubscribe, () => getSessionFileChanges(sessionId), () => undefined);
  const seenKeyRef = useRef<unknown>(refreshKey);

  useEffect(() => {
    if (!sessionId) return;
    const current = getSessionFileChanges(sessionId);
    if (!current) {
      refreshSessionFileChanges(sessionId);
      return;
    }
    if (current.fetchedKey < current.refreshKey || current.error) {
      void fetchSessionFileChanges(sessionId);
    }
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId || seenKeyRef.current === refreshKey) return;
    seenKeyRef.current = refreshKey;
    refreshSessionFileChanges(sessionId);
  }, [sessionId, refreshKey]);

  return entry;
}
