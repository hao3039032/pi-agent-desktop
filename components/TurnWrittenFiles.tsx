"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useFileContextMenu } from "@/hooks/useFileContextMenu";
import { useI18n } from "@/hooks/useI18n";
import { useTurnFileChangeStatsState } from "@/hooks/useSessionFileChanges";
import { encodeFilePathForApi, getFileName } from "@/lib/file-paths";
import type { FileChangeIntent } from "@/lib/file-viewer-state";
import { requestTurnFileChangeStats } from "@/lib/file-changes/client";
import { hasPendingTurnStats, resolveChangeStatsStatus } from "@/lib/file-changes/stats-status";
import type { TurnChangeSummary } from "@/lib/file-changes/types";
import type { WrittenFile } from "@/lib/turn-written-files";
import { getFileIcon } from "./FileIcons";
import { preloadFileChangeDiffHighlighter } from "./FileChangeDiff";
import { preloadFileViewer } from "./LazyFileViewer";

/**
 * Scroll-container context supplied by ChatWindow so historical turn cards only
 * observe viewport intersection after initial scroll restoration completes.
 * Defaults to `{ ready: true }` (window viewport) for standalone surfaces/tests.
 */
export interface TurnFileStatsVisibilityContextValue {
  scrollRootRef?: RefObject<HTMLElement | null>;
  ready: boolean;
}

export const TurnFileStatsVisibilityContext = createContext<TurnFileStatsVisibilityContextValue>({ ready: true });

/** A row's numbers: the capture's net change when the turn has one, else the transcript's own estimate. */
interface CardRow {
  filePath: string;
  added?: number;
  removed?: number;
  /** From the capture (snapshots) or server legacy metadata. */
  change?: TurnChangeSummary;
}

function LineStats({ added, removed }: { added?: number; removed?: number }) {
  if (added === undefined && removed === undefined) return null;
  return (
    <span className="turn-files-stats">
      <span className="turn-files-added">+{added ?? 0}</span>
      <span className="turn-files-removed">−{removed ?? 0}</span>
    </span>
  );
}

function Chevron({ className }: { className?: string }) {
  return (
    <svg className={className} width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="4.5 2.5 8 6 4.5 9.5" />
    </svg>
  );
}

const STATUS_LABEL_KEYS: Record<TurnChangeSummary["status"], string> = {
  added: "fileChange.status.added",
  modified: "fileChange.status.modified",
  deleted: "fileChange.status.deleted",
  renamed: "fileChange.status.renamed",
  unchanged: "fileChange.status.unchanged",
  binary: "fileChange.status.binary",
  oversize: "fileChange.status.oversize",
  unavailable: "fileChange.status.unavailable",
  partial: "fileChange.status.partial",
  "post-only": "fileChange.status.postOnly",
};

/**
 * Paths of `filePaths` the files API reports as gone. A turn's written files
 * are history: a later command (a skill's render step cleaning its draft, a
 * `git checkout`) can remove one, and the row should say so before it is
 * clicked. Only a 404 counts; any other answer leaves the row as it was.
 */
function useMissingFiles(filePaths: string[], sessionId?: string): Set<string> {
  const [missing, setMissing] = useState<Set<string>>(() => new Set());
  const key = filePaths.join("\n");
  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    Promise.all(key.split("\n").map(async (filePath) => {
      const params = new URLSearchParams({ type: "meta" });
      if (sessionId) params.set("sessionId", sessionId);
      try {
        const response = await fetch(`/api/files/${encodeFilePathForApi(filePath)}?${params}`, { signal: controller.signal });
        return response.status === 404 ? filePath : null;
      } catch {
        return null;
      }
    })).then((results) => {
      if (controller.signal.aborted) return;
      setMissing(new Set(results.filter((filePath): filePath is string => filePath !== null)));
    });
    return () => controller.abort();
  }, [key, sessionId]);
  return missing;
}

/**
 * Card under a turn's reply listing the files it changed, each opening the
 * side panel on that turn's change (the before/after the capture holds) or,
 * for history the capture never saw, the transcript's own account. Rows appear
 * immediately from lightweight metadata and remain clickable at once; exact
 * +/- line counts load lazily per turn when the card enters the viewport.
 */
export function TurnWrittenFiles({ files, changes, onOpenFile, onOpenChange, sessionId, turnAnchorEntryId, turnLeafId, historyNote }: {
  files: WrittenFile[];
  /** The server's list for this turn, when the session has one. */
  changes?: TurnChangeSummary[];
  /** Why this turn has no snapshots (history pruned by the store's quota), shown under the rows. */
  historyNote?: string;
  onOpenFile?: (filePath: string) => void;
  /** Open the file on this turn's change; falls back to `onOpenFile` without it. */
  onOpenChange?: (filePath: string, intent: FileChangeIntent) => void;
  sessionId?: string;
  turnAnchorEntryId?: string;
  /** The branch leaf the conversation was shown on; the change stays on that branch after a navigation. */
  turnLeafId?: string | null;
}) {
  const { t } = useI18n();
  const showFileMenu = useFileContextMenu(onOpenFile);
  const visibility = useContext(TurnFileStatsVisibilityContext);
  const statsState = useTurnFileChangeStatsState(sessionId, turnAnchorEntryId);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [expanded, setExpanded] = useState(true);
  const rows = useMemo<CardRow[]>(() => {
    const byPath = new Map<string, CardRow>();
    for (const file of files) {
      byPath.set(file.filePath, { filePath: file.filePath, added: file.added, removed: file.removed });
    }
    for (const change of changes ?? []) {
      const existing = byPath.get(change.path);
      if (existing) {
        byPath.set(change.path, { ...existing, change });
        continue;
      }
      const renamed = change.renamedFrom ? byPath.get(change.renamedFrom) : undefined;
      if (renamed) {
        byPath.delete(change.renamedFrom!);
        byPath.set(change.path, { filePath: change.path, change });
        continue;
      }
      byPath.set(change.path, { filePath: change.path, change });
    }
    return [...byPath.values()];
  }, [files, changes]);

  const hasPending = hasPendingTurnStats(changes);

  // Lazy visibility trigger for historical turns: wait until ChatWindow has
  // restored any saved scroll position, then request stats only when this card
  // intersects the scrollport. Never auto-loops on transient errors.
  useEffect(() => {
    if (!visibility.ready || !sessionId || !turnAnchorEntryId || !hasPending) return;
    if (statsState === "loading" || statsState === "error") return;
    const node = cardRef.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();
        void requestTurnFileChangeStats(sessionId, turnAnchorEntryId, {
          leafId: turnLeafId ?? null,
          priority: "visible",
        });
      },
      {
        root: visibility.scrollRootRef?.current ?? null,
        rootMargin: "120px 0px",
        threshold: 0,
      },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [visibility.ready, visibility.scrollRootRef, sessionId, turnAnchorEntryId, turnLeafId, hasPending, statsState]);

  const missing = useMissingFiles(rows.map((row) => row.filePath), sessionId);
  // A row of this card opens the diff: the reader's pointer, touch or focus on
  // one is the intent — the viewer's and the diff renderer's chunks and the
  // row's language start loading then, through the same lazy imports the diff
  // itself uses, so the diff renders when clicked. One deduplicated load per
  // page no matter how many cards are mounted; a card that is never pointed
  // at downloads nothing.
  const canOpenChange = Boolean(onOpenChange && sessionId && turnAnchorEntryId);
  const warmOpen = useCallback((filePath: string) => {
    void preloadFileViewer().catch(() => {});
    void preloadFileChangeDiffHighlighter({ paths: [filePath] });
  }, []);
  if (rows.length === 0 && files.length === 0) return null;

  // Totals sum only rows whose line counts are ready; pending rows are omitted
  // rather than misreported as +0 −0 or unavailable, and expired/withheld rows
  // contribute nothing.
  const counted = rows.filter((row) => {
    if (row.change) return resolveChangeStatsStatus(row.change) === "ready";
    return row.added !== undefined || row.removed !== undefined;
  });
  const totalAdded = counted.reduce((sum, row) => sum + (row.change ? (row.change.added ?? 0) : (row.added ?? 0)), 0);
  const totalRemoved = counted.reduce((sum, row) => sum + (row.change ? (row.change.removed ?? 0) : (row.removed ?? 0)), 0);
  const showHeaderStats = !hasPending && counted.length > 0;
  const showHeaderPending = hasPending && statsState === "loading";

  return (
    <div
      ref={cardRef}
      className="turn-files-card"
      data-turn-anchor={turnAnchorEntryId}
      data-stats-state={hasPending ? statsState : "ready"}
      aria-label={t("chat.filesWritten")}
    >
      <button
        type="button"
        className="turn-files-header"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        <svg className="turn-files-header-icon" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" aria-hidden="true">
          <rect x="1.5" y="1.5" width="11" height="11" rx="2" />
          <path d="M7 3.8v4M5 5.8h4M5 10h4" />
        </svg>
        <span className="turn-files-title">
          {rows.length === 1 ? t("chat.filesEditedOne") : t("chat.filesEditedMany", { count: rows.length })}
        </span>
        {showHeaderStats && <LineStats added={totalAdded} removed={totalRemoved} />}
        {showHeaderPending && (
          <span className="turn-files-stats file-change-counts-pending" title={t("fileChange.countsPending")} aria-label={t("fileChange.countsPending")}>…</span>
        )}
        <Chevron className="turn-files-chevron" />
      </button>
      {expanded && rows.map(({ filePath, added, removed, change }) => {
        const name = getFileName(filePath);
        const isMissing = missing.has(filePath);
        const statusLabel = change ? t(STATUS_LABEL_KEYS[change.status]) : undefined;
        const flagLabel = change?.flags.includes("detected") ? t("fileChange.flag.detected") : undefined;
        const rowStatsStatus = change ? resolveChangeStatsStatus(change) : undefined;
        const rowAdded = change?.added ?? 0;
        const rowRemoved = change?.removed ?? 0;
        return (
          <button
            key={filePath}
            type="button"
            className={`turn-files-row${isMissing ? " is-missing" : ""}`}
            title={isMissing ? `${filePath}\n${t("files.notFound")}` : filePath}
            aria-label={t("chat.openWrittenFile", { name })}
            onClick={() => {
              if (canOpenChange) onOpenChange?.(filePath, { sessionId: sessionId!, anchorEntryId: turnAnchorEntryId!, leafId: turnLeafId ?? null });
              else onOpenFile?.(filePath);
            }}
            onPointerEnter={() => warmOpen(filePath)}
            onTouchStart={() => warmOpen(filePath)}
            onFocus={() => warmOpen(filePath)}
            onContextMenu={(event) => showFileMenu(event, { filePath })}
          >
            <span className="turn-files-icon">{getFileIcon(name, 14)}</span>
            <span className="turn-files-name">{name}</span>
            {statusLabel && <span className={`turn-files-status is-${change!.status}`}>{statusLabel}</span>}
            {flagLabel && <span className="turn-files-flag">{flagLabel}</span>}
            {isMissing && <span className="turn-files-missing">{t("chat.writtenFileMissing")}</span>}
            {change
              ? rowStatsStatus === "unavailable"
                ? <span className="turn-files-stats file-change-counts-unknown" title={t("fileChange.countsUnknown")}>—</span>
                : rowStatsStatus === "pending"
                  ? statsState === "loading" && (
                    <span className="turn-files-stats file-change-counts-pending" title={t("fileChange.countsPending")} aria-label={t("fileChange.countsPending")}>…</span>
                  )
                  : (rowAdded > 0 || rowRemoved > 0) && <LineStats added={rowAdded} removed={rowRemoved} />
              : <LineStats added={added} removed={removed} />}
            <Chevron className="turn-files-row-chevron" />
          </button>
        );
      })}
      {expanded && hasPending && statsState === "error" && sessionId && turnAnchorEntryId && (
        <div className="turn-files-note turn-files-stats-error" role="status">
          <span>{t("fileChange.statsFailed")}</span>
          <button
            type="button"
            className="turn-files-stats-retry"
            onClick={() => void requestTurnFileChangeStats(sessionId, turnAnchorEntryId, {
              leafId: turnLeafId ?? null,
              priority: "latest",
              force: true,
            })}
          >
            {t("fileChange.retry")}
          </button>
        </div>
      )}
      {expanded && historyNote && <div className="turn-files-note">{historyNote}</div>}
    </div>
  );
}
