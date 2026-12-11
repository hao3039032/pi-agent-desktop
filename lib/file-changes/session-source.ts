/**
 * Builds what the change API reads for one session: its active branch (the
 * live CLI's leaf while it runs, else the file's), its own records and those
 * of its fork sources, and the blob reader. The store's maintenance runs
 * here, throttled, so the quota is enforced by ordinary use.
 */
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { getRpcSession } from "../rpc-manager";
import { openSessionManager, readSessionHeader, resolveSessionPath } from "../session-reader";
import { normalizeToolCalls } from "../normalize";
import type { AgentMessage, SessionEntry } from "../types";
import { hasChangeBlob, maintainFileChangesStore, probeSessionRecords, readChangeText, readStoreNotice, readStoreRevision, referencedSessionIds } from "./store";
import type { SessionChangeSource } from "./turn-changes";

export interface ResolvedChangeSource {
  source: SessionChangeSource;
  filePath: string | null;
  live: boolean;
  prunedAt?: number;
}

export interface BuildSessionChangeSourceOptions {
  /**
   * The branch leaf to read the turns on, as the tab that asks for a change
   * recorded it. Without it the active branch is read. A leaf that is not an
   * entry of the session is reported (`branch: "unknown-leaf"`), never
   * replaced by the file's tail.
   */
  leafId?: string | null;
}

export async function buildSessionChangeSource(sessionId: string, options: BuildSessionChangeSourceOptions = {}): Promise<ResolvedChangeSource | null> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return null;
  const rpc = getRpcSession(sessionId);
  const liveRpc = rpc?.isAlive() ? rpc : undefined;
  const filePath = liveRpc?.inner.sessionFile ?? await resolveSessionPath(sessionId) ?? null;
  if (!liveRpc && !filePath) return null;

  let entries: SessionEntry[];
  let leafId: string | null;
  if (liveRpc?.inner.getActiveSnapshot) {
    let snapshot: { entries: unknown[]; leafId: string | null };
    try {
      snapshot = await liveRpc.inner.getActiveSnapshot();
    } catch (error) {
      throw new Error(`the live session's active branch could not be read from the CLI process: ${error instanceof Error ? error.message : String(error)}`);
    }
    entries = snapshot.entries as SessionEntry[];
    leafId = snapshot.leafId;
  } else {
    const manager = openSessionManager(filePath!);
    entries = manager.getEntries() as unknown as SessionEntry[];
    leafId = manager.getLeafId();
  }
  // An explicit leaf names the branch the asking tab was shown on; the live
  // leaf is only the default.
  const leafToRead = options.leafId !== undefined ? options.leafId : leafId;
  // The transcript's tool calls use pi's field names; the legacy account reads the normalized ones.
  const normalized = entries.map((entry) => (
    entry.type === "message" && entry.message ? { ...entry, message: normalizeToolCalls(entry.message as AgentMessage) } as SessionEntry : entry
  ));

  const cwd = (() => {
    try {
      return readSessionHeader(filePath!)?.cwd ?? undefined;
    } catch {
      return undefined;
    }
  })();

  const recordIds = await referencedSessionIds(filePath, sessionId);
  const records = recordIds.map((id) => {
    const probed = probeSessionRecords(id);
    return probed.state === "loaded" ? { sessionId: id, file: probed.file } : probed.state === "unreadable" ? { sessionId: id, file: null, unreadable: true } : { sessionId: id, file: null };
  });

  // The collector runs after the records are read: a blob cited by a file
  // that was loaded here stays cited, and a blob lost between the two is
  // reported as expired by the reader, never as an empty diff.
  maintainFileChangesStore();

  const agentDir = getAgentDir();
  return {
    source: {
      sessionId, entries: normalized, leafId: leafToRead, cwd, records,
      agentDir,
      readText: (hash) => readChangeText(hash, agentDir),
      hasText: (hash) => hasChangeBlob(hash, agentDir),
      storeRevision: readStoreRevision(agentDir),
    },
    filePath,
    live: Boolean(liveRpc),
    prunedAt: readStoreNotice(agentDir)?.prunedAt,
  };
}
