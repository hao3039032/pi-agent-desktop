"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useFileContextMenu } from "@/hooks/useFileContextMenu";
import { useI18n } from "@/hooks/useI18n";
import { encodeFilePathForApi, getFileName } from "@/lib/file-paths";
import type { FileChangeIntent } from "@/lib/file-viewer-state";
import type { TurnChangeSummary } from "@/lib/file-changes/types";
import type { WrittenFile } from "@/lib/turn-written-files";
import { getFileIcon } from "./FileIcons";
import { preloadFileChangeDiffHighlighter } from "./FileChangeDiff";
import { preloadFileViewer } from "./LazyFileViewer";

/** A row's numbers: the capture's net change when the turn has one, else the transcript's own estimate. */
interface CardRow {
  filePath: string;
  added?: number;
  removed?: number;
  /** From the capture (snapshots); absent when only the transcript's estimate exists. */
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
 * for history the capture never saw, the transcript's own account. Rows come
 * from the turn's successful `write`/`edit`/`apply_patch` calls and from the
 * capture's list (which also names files a shell command changed); the
 * numbers are the capture's when it has them and the calls' own reports
 * otherwise, so a card never claims more precision than the history has.
 */
export function TurnWrittenFiles({ files, changes, onOpenFile, onOpenChange, sessionId, turnAnchorEntryId, turnLeafId, historyNote }: {
  files: WrittenFile[];
  /** The capture's list for this turn, when the session has one. */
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

  // Totals sum only changes whose counts were computed; an expired or withheld
  // snapshot contributes nothing and is not presented as zero.
  const counted = rows.filter((row) => row.change?.status !== "unavailable" && row.change?.status !== "binary" && row.change?.status !== "oversize")
    .filter((row) => row.added !== undefined || row.removed !== undefined || row.change);
  const totalAdded = counted.reduce((sum, row) => sum + (row.change?.added ?? row.added ?? 0), 0);
  const totalRemoved = counted.reduce((sum, row) => sum + (row.change?.removed ?? row.removed ?? 0), 0);

  return (
    <div className="turn-files-card" aria-label={t("chat.filesWritten")}>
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
        {counted.length > 0 && <LineStats added={totalAdded} removed={totalRemoved} />}
        <Chevron className="turn-files-chevron" />
      </button>
      {expanded && rows.map(({ filePath, added, removed, change }) => {
        const name = getFileName(filePath);
        const isMissing = missing.has(filePath);
        const statusLabel = change ? t(STATUS_LABEL_KEYS[change.status]) : undefined;
        const flagLabel = change?.flags.includes("detected") ? t("fileChange.flag.detected") : undefined;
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
              ? change.status === "unavailable" || change.status === "binary" || change.status === "oversize"
                ? <span className="turn-files-stats file-change-counts-unknown" title={t("fileChange.countsUnknown")}>—</span>
                : (change.added > 0 || change.removed > 0) && <LineStats added={change.added} removed={change.removed} />
              : <LineStats added={added} removed={removed} />}
            <Chevron className="turn-files-row-chevron" />
          </button>
        );
      })}
      {expanded && historyNote && <div className="turn-files-note">{historyNote}</div>}
    </div>
  );
}
