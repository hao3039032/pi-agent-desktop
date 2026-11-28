/**
 * Session deletion reaches the sidecar through this one seam: the records of
 * the deleted sessions go, then the quota pass collects blobs nothing cites.
 * A failure is logged, never surfaced as a failed delete — the session files
 * are already gone by then. The one exception is the fork link: a surviving
 * fork's history is handed over *before* the source goes, and a hand-over
 * the store cannot take just now is reported to the caller, which then keeps
 * the source (the deletion is retried later) instead of orphaning the fork's
 * history.
 */
import { pruneSessionChanges, retainFileChangesHistory, type HistoryRetention } from "./store";

export async function pruneFileChangesForSessions(sessionIds: readonly string[]): Promise<void> {
  try {
    pruneSessionChanges(sessionIds);
  } catch (error) {
    console.warn(`[pi-web] could not prune the file-change history of deleted sessions: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * A fork that survives its source keeps reaching the source's history: the
 * fork's sidecar names the deleted session as its parent. Called while the
 * deleted file still exists, so the parent's own parent can be linked too.
 * The result is the caller's to act on: `ok` means the source may go.
 */
export function retainFileChangesHistoryForFork(forkSessionId: string, deletedSessionId: string, deletedFilePath?: string | null): HistoryRetention {
  try {
    return retainFileChangesHistory(forkSessionId, deletedSessionId, deletedFilePath);
  } catch (error) {
    console.warn(`[pi-web] could not keep the deleted session's change history for its fork: ${error instanceof Error ? error.message : String(error)}`);
    return { ok: false, reason: "error", sessionId: deletedSessionId, error: error instanceof Error ? error : new Error(String(error)) };
  }
}
