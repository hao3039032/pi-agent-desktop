"use client";

import { useEffect, useState, useRef, useCallback, useMemo, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import {
  createElement as renderSyntaxNode,
  type SyntaxHighlighterProps,
} from "react-syntax-highlighter";
import { SyntaxHighlighter } from "@/lib/syntax-highlighting";
import { usePrismLanguage } from "@/hooks/usePrismLanguages";
import { fileLanguage, prismLanguageName } from "@/lib/prism-languages";
import { calmCodeTheme } from "@/lib/code-theme";
import ReactMarkdown from "react-markdown";
import {
  DOCX_PREVIEW_MAX_BYTES,
  getFileExt,
  isAudioPath,
  isDocumentPreviewPath,
  isImagePath,
  isVideoPath,
} from "@/lib/file-types";
import { encodeFilePathForApi, getFileDirectory, getFileName, getRelativeFilePath } from "@/lib/file-paths";
import { fileVersion, fileVersionChanged } from "@/lib/file-version";
import { injectSandboxedHtmlPolyfill } from "@/lib/html-sandbox-polyfill";
import { HIDDEN_PAGE_GRACE_MS, usePageHiddenFor } from "@/hooks/usePageHidden";
import { DelimitedTable } from "./DelimitedTable";
import { isDelimitedTablePath } from "@/lib/delimited-table";
import { resolveLocalFileHref, resolveLocalFileLink, shouldOpenLocalFileInApp, type FileLineRange, type FileLinkTarget } from "@/lib/file-links";
import { parseFrontmatter } from "@/lib/frontmatter";
import { markdownPreviewRehypePlugins, markdownPreviewRemarkPlugins, markdownUrlTransform, normalizeDisplayMath } from "@/lib/markdown";
import { CodeBlock, MermaidBlock } from "./MermaidBlock";
import { FrontmatterCard } from "./FrontmatterCard";
import type { GitFileDiffResponse } from "@/lib/git-types";
import { getFileIcon } from "./FileIcons";
import { useI18n } from "@/hooks/useI18n";
import { useTheme } from "@/hooks/useTheme";
import { useIsMobile } from "@/hooks/useIsMobile";
import { usePanelDiffStyle } from "@/hooks/useDiffViewMode";
import { getDesktopPlatform } from "@/lib/desktop-window";
import { revealLabelKey } from "@/lib/file-context-menu";
import { appNotify } from "@/lib/notification-store";
import {
  resolveInitialFileDisplayMode,
  resolveInitialWrapLines,
  type FileChangeIntent,
  type FileViewerDisplayMode as DisplayMode,
  type FileViewerState,
} from "@/lib/file-viewer-state";
import type { NetChangeFlag, TurnChangeDetail } from "@/lib/file-changes/types";
import { CHANGE_DETAIL_TIMEOUT, fetchChangeDetail, getCachedChangeDetail, subscribeChangeDetailInvalidation, type ChangeDetailAnswer } from "@/lib/file-changes/detail-cache";
import { FileChangeDiff, type FileChangeDiffInput } from "./FileChangeDiff";
import type { FileChangeNavigation } from "./FileChangeDiffImpl";

export type { FileViewerState } from "@/lib/file-viewer-state";

interface Props {
  filePath: string;
  cwd?: string;
  sourceSessionId?: string | null;
  onOpenFile?: (filePath: string, target?: FileLinkTarget, options?: { modeHint?: "preview" }) => void;
  onMentionLines?: (relativePath: string, startLine: number, endLine: number) => void;
  /** Insert this file's relative path into the chat input (@ mention). */
  onAtMention?: (relativePath: string, isDir: boolean) => void;
  gitRefreshKey?: number;
  initialDisplayMode?: DisplayMode;
  /** PDF page to open on first render (`#page=N` from a markdown link). */
  initialPage?: number;
  /** Source lines to show and mark on first render (`:42`, `:10-20` from a link). */
  initialLines?: FileLineRange;
  initialState?: FileViewerState;
  onStateChange?: (state: FileViewerState) => void;
  watchEnabled?: boolean;
  /** Show this turn's change to the file (snapshots) as the default mode, beside Source and the HEAD diff. */
  changeIntent?: FileChangeIntent;
}

interface FileData {
  content: string;
  size: number;
  nextOffset: number;
  truncated: boolean;
  // The file's first bytes hold a NUL (git's test): no text view, only the download.
  binary?: boolean;
}

const SOURCE_HIGHLIGHT_MAX_LINES = 1_000;
const DISPLAY_MODE_LABEL_KEYS: Record<DisplayMode, string> = {
  source: "files.viewMode.source",
  preview: "files.viewMode.preview",
  diff: "files.viewMode.diff",
  change: "files.viewMode.change",
};

const FILE_CODE_STYLE: CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontSize: "var(--fs-body)",
  lineHeight: 1.6,
};

const FILE_LINE_NUMBER_STYLE: CSSProperties = {
  width: 48,
  minWidth: 48,
  padding: "0 10px",
  textAlign: "right",
  color: "var(--text-dim)",
  background: "var(--bg-panel)",
  borderRight: "var(--hairline) solid var(--border)",
  fontFamily: "var(--font-mono)",
  fontSize: "var(--fs-micro)",
  fontStyle: "normal",
  fontVariantNumeric: "tabular-nums",
  lineHeight: "20.8px",
  userSelect: "none",
  flexShrink: 0,
  verticalAlign: "top",
};

// The gutter stays put while a wide line scrolls sideways: `position: sticky`
// against the viewer's own scroller. Only the highlighted Source view (at most
// SOURCE_HIGHLIGHT_MAX_LINES rows) pins it; the browser repositions every sticky
// number on each scroll, which a long lightweight file cannot afford.
const FILE_PINNED_LINE_NUMBER_STYLE: CSSProperties = {
  ...FILE_LINE_NUMBER_STYLE,
  position: "sticky",
  left: 0,
  zIndex: 1,
};

type SourceCodeRendererProps = Parameters<NonNullable<SyntaxHighlighterProps["renderer"]>>[0] & {
  wrapLines: boolean;
  targetLines?: FileLineRange;
};

/** The class of a source row: a row among the lines a link pointed at is marked. */
function sourceLineClassName(lineNumber: number, targetLines: FileLineRange | undefined): string {
  return targetLines && lineNumber >= targetLines.start && lineNumber <= targetLines.end
    ? "file-source-line is-link-target"
    : "file-source-line";
}

/**
 * Scroll the viewer's own box to a link's lines: a range that fits is centred,
 * a longer one starts a line below the top. Never `scrollIntoView()`, which
 * also scrolls the panel's `overflow: hidden` ancestors. False while the first
 * line is not rendered (not loaded yet, or past the end of the file).
 */
function scrollToSourceLines(content: HTMLElement, lines: FileLineRange): boolean {
  const row = (line: number) => content.querySelector<HTMLElement>(`.file-source-line[data-line-number="${line}"]`);
  const first = row(lines.start);
  if (!first) return false;
  const last = row(lines.end) ?? first;
  const box = content.getBoundingClientRect();
  const top = first.getBoundingClientRect().top - box.top + content.scrollTop;
  const height = last.getBoundingClientRect().bottom - box.top + content.scrollTop - top;
  const room = content.clientHeight;
  content.scrollTop = Math.max(0, height <= room ? top - (room - height) / 2 : top - first.offsetHeight);
  content.scrollLeft = 0;
  return true;
}

interface SelectedLineRange {
  startLine: number;
  endLine: number;
}

function MentionIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="4" />
      <path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" />
    </svg>
  );
}

function closestSourceLine(node: Node): HTMLElement | null {
  const element = node.nodeType === Node.ELEMENT_NODE
    ? node as Element
    : node.parentElement;
  return element?.closest<HTMLElement>(".file-source-line[data-line-number]") ?? null;
}

function getSelectedSourceLineRange(root: HTMLElement, selection: Selection | null): SelectedLineRange | null {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;

  const range = selection.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;

  let startElement = closestSourceLine(range.startContainer);
  let endElement = closestSourceLine(range.endContainer);
  if (!startElement || !endElement || !root.contains(startElement) || !root.contains(endElement)) return null;

  let startLine = Number(startElement.dataset.lineNumber);
  let endLine = Number(endElement.dataset.lineNumber);
  if (!Number.isInteger(startLine) || !Number.isInteger(endLine)) return null;

  if (startLine < endLine) {
    // Browser ranges can start at the end of the preceding line or end at the
    // start of the following line. Exclude either boundary line when none of
    // its source text is actually selected.
    const startContent = startElement.querySelector<HTMLElement>(".file-source-line-content");
    if (startContent?.contains(range.startContainer)) {
      const selectedSuffix = document.createRange();
      selectedSuffix.selectNodeContents(startContent);
      selectedSuffix.setStart(range.startContainer, range.startOffset);
      if (selectedSuffix.toString().length === 0) {
        const nextLine = startElement.nextElementSibling;
        if (nextLine instanceof HTMLElement && nextLine.matches(".file-source-line[data-line-number]")) {
          startElement = nextLine;
          startLine = Number(startElement.dataset.lineNumber);
        }
      }
    }

    const endContent = endElement.querySelector<HTMLElement>(".file-source-line-content");
    if (endContent?.contains(range.endContainer)) {
      const selectedPrefix = document.createRange();
      selectedPrefix.selectNodeContents(endContent);
      selectedPrefix.setEnd(range.endContainer, range.endOffset);
      if (selectedPrefix.toString().length === 0) {
        const previousLine = endElement.previousElementSibling;
        if (previousLine instanceof HTMLElement && previousLine.matches(".file-source-line[data-line-number]")) {
          endElement = previousLine;
          endLine = Number(endElement.dataset.lineNumber);
        }
      }
    }
  }

  if (startLine > endLine) return null;
  return { startLine, endLine };
}

function SourceCodeRenderer({ rows, stylesheet, useInlineStyles, wrapLines, targetLines }: SourceCodeRendererProps) {
  return rows.map((row, lineIndex) => {
    const children = row.children ?? [];
    const firstChildClasses = children[0]?.properties?.className;
    const hasLineNumber = Array.isArray(firstChildClasses)
      && firstChildClasses.includes("react-syntax-highlighter-line-number");
    const lineNumberNode = hasLineNumber ? children[0] : null;
    const contentNodes = hasLineNumber ? children.slice(1) : children;

    return (
      <span
        className={sourceLineClassName(lineIndex + 1, targetLines)}
        data-line-number={lineIndex + 1}
        key={`source-line-${lineIndex}`}
        style={{ display: "flex", minWidth: "100%" }}
      >
        {lineNumberNode && renderSyntaxNode({
          node: lineNumberNode,
          stylesheet,
          useInlineStyles,
          key: `source-line-number-${lineIndex}`,
        })}
        <span
          className="file-source-line-content"
          style={{
            flex: "1 1 auto",
            minWidth: 0,
            overflowWrap: wrapLines ? "anywhere" : "normal",
            whiteSpace: wrapLines ? "pre-wrap" : "pre",
          }}
        >
          {contentNodes.map((node, tokenIndex) => renderSyntaxNode({
            node,
            stylesheet,
            useInlineStyles,
            key: `source-token-${lineIndex}-${tokenIndex}`,
          }))}
        </span>
      </span>
    );
  });
}

/**
 * The files API answers a path that is gone with a bare "Not found". A file
 * can be opened from history (a turn's written-files card, an old link) after
 * a later command removed it, so say that instead of echoing the server text.
 */
function describeFileError(error: string, t: ReturnType<typeof useI18n>["t"]): string {
  return error === "Not found" ? t("files.notFound") : error;
}

function getFileApiUrl(
  filePath: string,
  type: "read" | "download" | "meta" | "preview" | "serve" | "watch",
  sourceSessionId?: string | null,
  params: Record<string, string | number | undefined> = {},
): string {
  const encoded = encodeFilePathForApi(filePath);
  const searchParams = new URLSearchParams({ type });
  if (sourceSessionId) searchParams.set("sessionId", sourceSessionId);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) searchParams.set(key, String(value));
  }
  return `/api/files/${encoded}?${searchParams.toString()}`;
}

function DownloadLink({ filePath, sourceSessionId }: { filePath: string; sourceSessionId?: string | null }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      disabled={busy}
      title={t("i18n.downloadFile")}
      aria-label={t("i18n.downloadFile")}
      className="file-viewer-icon-button"
      onClick={() => {
        void (async () => {
          setBusy(true);
          try {
            const { saveLocalFileAs } = await import("@/lib/desktop-native");
            await saveLocalFileAs(
              filePath,
              getFileName(filePath),
              getFileApiUrl(filePath, "download", sourceSessionId),
            );
          } catch (error) {
            console.error("Failed to save file:", error);
          } finally {
            setBusy(false);
          }
        })();
      }}
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
        <polyline points="7 10 12 15 17 10" />
        <line x1="12" y1="15" x2="12" y2="3" />
      </svg>
    </button>
  );
}

function DesktopPathActions({ filePath }: { filePath: string }) {
  const { t } = useI18n();
  const [desktop, setDesktop] = useState(false);
  useEffect(() => {
    void import("@/lib/desktop-native").then(({ isTauriDesktop }) => {
      setDesktop(isTauriDesktop());
    });
  }, []);
  if (!desktop) return null;

  const openLabel = t("fileViewer.openDefaultApp");
  const revealLabel = t(revealLabelKey(getDesktopPlatform()));
  const run = (action: (nativeApi: typeof import("@/lib/desktop-native")) => Promise<void>) => {
    import("@/lib/desktop-native").then(action).catch((error: unknown) => {
      appNotify.error({
        message: t("fileViewer.actionFailed", { error: error instanceof Error ? error.message : String(error) }),
      });
    });
  };

  return (
    <>
      <button
        type="button"
        title={openLabel}
        aria-label={openLabel}
        className="file-viewer-icon-button"
        onClick={() => run(({ openPathNative }) => openPathNative(filePath))}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
          <polyline points="15 3 21 3 21 9" />
          <line x1="10" y1="14" x2="21" y2="3" />
        </svg>
      </button>
      <button
        type="button"
        title={revealLabel}
        aria-label={revealLabel}
        className="file-viewer-icon-button"
        onClick={() => run(({ revealItemInDirNative }) => revealItemInDirNative(filePath))}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
        </svg>
      </button>
    </>
  );
}

function FileViewerToolbar({
  filePath,
  cwd,
  metadata,
  watching,
  sourceSessionId,
  children,
}: {
  filePath: string;
  cwd?: string;
  metadata?: string | null;
  watching: boolean;
  sourceSessionId?: string | null;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const relativePath = getRelativeFilePath(filePath, cwd);
  const liveLabel = watching ? t("i18n.liveSync") : t("i18n.notWatching");
  return (
    <div className="file-viewer-toolbar">
      <div className="file-viewer-identity">
        <span className="file-viewer-file-icon" aria-hidden="true">
          {getFileIcon(getFileName(filePath), 15)}
        </span>
        <span className="file-viewer-path" title={filePath}>{relativePath}</span>
        {metadata && <span className="file-viewer-meta" title={metadata}>{metadata}</span>}
      </div>
      <span
        title={liveLabel}
        aria-label={liveLabel}
        className={`file-viewer-live-status${watching ? " is-live" : ""}`}
      >
        <span className="file-viewer-live-indicator" />
        <span>{watching ? t("fileViewer.live") : t("fileViewer.static")}</span>
      </span>
      <div className="file-viewer-controls">
        {children}
        <DesktopPathActions filePath={filePath} />
        <DownloadLink filePath={filePath} sourceSessionId={sourceSessionId} />
      </div>
    </div>
  );
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * One path's change over a displayed turn, from the sidecar the capture
 * wrote: the pre/post snapshots parsed by @pierre/diffs, or the explicit
 * reason no diff exists (interrupted, binary, out of scope, never captured).
 * The text shown is history and never follows the disk: the Source mode is
 * the file as it is now, this is the file as the turn left it.
 */
/** What the change view knows about one turn's change of one file. Exported with `ChangeBody` for the fixture that mounts it directly. */
export interface ChangeViewData {
  detail: TurnChangeDetail | null;
  loading: boolean;
  error: string | null;
  /** Why there is no detail: `not-recorded` (nothing captured for this turn and path), or the turn is not on the branch the tab names. */
  missing?: "not-recorded" | "off-branch";
  /** Asks for the change again after a failure. */
  retry?: () => void;
}

function useTurnChangeDetail(intent: FileChangeIntent | undefined, filePath: string): ChangeViewData & { retry?: () => void } {
  const { t } = useI18n();
  // The effect only re-runs for a new question; the translation is read through a ref.
  const tRef = useRef(t);
  tRef.current = t;
  // A reader returning to a change opens on its cached answer in the first
  // commit itself: no loading frame before it (the effect below still runs
  // and finds the same answer).
  const [detail, setDetail] = useState<TurnChangeDetail | null>(() => (intent ? getCachedChangeDetail(intent, filePath)?.detail ?? null : null));
  const [loading, setLoading] = useState(() => (intent ? !getCachedChangeDetail(intent, filePath) : false));
  const [error, setError] = useState<string | null>(null);
  // Why there is no detail: `not-recorded` (nothing captured for this turn and path), or the turn is not on the branch the tab names.
  const [missing, setMissing] = useState<ChangeViewData["missing"]>(() => (intent ? getCachedChangeDetail(intent, filePath)?.missing : undefined));
  // A failed request can be asked again; the token only has to change.
  const [retryToken, setRetryToken] = useState(0);
  useEffect(() => {
    if (!intent) {
      setDetail(null);
      setLoading(false);
      setError(null);
      setMissing(undefined);
      return;
    }
    let cancelled = false;
    const applyAnswer = (answer: ChangeDetailAnswer) => {
      setDetail(answer.detail);
      setMissing(answer.missing);
      setError(null);
      setLoading(false);
    };
    const load = (force: boolean, background = false) => {
      const cached = getCachedChangeDetail(intent, filePath);
      if (cached && !force) {
        applyAnswer(cached);
        return;
      }
      // A list refresh asks the same historical question again. Keep the
      // mounted renderer (and reading position) until its replacement arrives;
      // a new question or explicit retry still starts with a loading state.
      if (!background) {
        setDetail(null);
        setError(null);
        setMissing(undefined);
        setLoading(true);
      }
      fetchChangeDetail(intent, filePath, { force }).then(
        (answer) => { if (!cancelled) applyAnswer(answer); },
        (cause: unknown) => {
          if (cancelled) return;
          // A failed refresh must not keep showing the old body as current.
          setDetail(null);
          setMissing(undefined);
          setError((cause as { code?: unknown }).code === CHANGE_DETAIL_TIMEOUT
            ? tRef.current("fileChange.loadTimeout")
            : String(cause));
          setLoading(false);
        },
      );
    };
    const unsubscribe = subscribeChangeDetailInvalidation(intent.sessionId, (reason) => {
      if (cancelled) return;
      if (reason === "authorization") {
        // A refusal must not leave an old body on any mounted viewer, and
        // must not start an automatic 403 retry loop.
        setDetail(null);
        setMissing(undefined);
        setError(tRef.current("fileChange.loadFailed"));
        setLoading(false);
        return;
      }
      load(false, true);
    }, { anchorEntryId: intent.anchorEntryId, path: filePath, leafId: intent.leafId ?? null });
    load(retryToken > 0);
    return () => { cancelled = true; unsubscribe(); };
  }, [intent, filePath, retryToken]);
  return { detail, loading, error, missing, retry: () => setRetryToken((token) => token + 1) };
}

const CHANGE_STATUS_KEYS: Record<TurnChangeDetail["status"], string> = {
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

const CHANGE_FLAG_KEYS: Record<NetChangeFlag, string> = {
  detected: "fileChange.flag.detected",
  interrupted: "fileChange.flag.interrupted",
  "preimage-git": "fileChange.flag.preimageGit",
  "baseline-missing": "fileChange.flag.baselineMissing",
  "out-of-scope": "fileChange.flag.outOfScope",
  sensitive: "fileChange.flag.sensitive",
  "failed-tool": "fileChange.flag.failedTool",
  "budget-exhausted": "fileChange.flag.budgetExhausted",
  "snapshot-expired": "fileChange.flag.snapshotExpired",
  "line-endings-normalized": "fileChange.flag.line-endings-normalized",
  "diff-too-complex": "fileChange.flag.diff-too-complex",
  "diff-deferred": "fileChange.flag.diff-deferred",
};

/** Why a turn's capture is incomplete; a run flag the reader does not know is shown verbatim. */
const TURN_FLAG_KEYS: Record<string, string> = {
  "store-write-failed": "fileChange.runFlag.storeWriteFailed",
  "manifest-unavailable": "fileChange.runFlag.manifestUnavailable",
  "baseline-partial": "fileChange.runFlag.baselinePartial",
  "detection-stopped": "fileChange.runFlag.detectionStopped",
  "detection-failed": "fileChange.runFlag.detectionFailed",
  "blob-budget-exhausted": "fileChange.runFlag.blobBudgetExhausted",
  "capture-failed": "fileChange.runFlag.captureFailed",
  "no-baseline": "fileChange.runFlag.noBaseline",
  "run-never-settled": "fileChange.runFlag.runNeverSettled",
  "scope-none": "fileChange.runFlag.scopeNone",
  "no-write-tools": "fileChange.runFlag.noWriteTools",
  "scope-refused": "fileChange.runFlag.scopeRefused",
  "dirty-list-unavailable": "fileChange.runFlag.dirtyListUnavailable",
  "detection-by-stat": "fileChange.runFlag.detectionByStat",
  "preimage-from-git": "fileChange.runFlag.preimageFromGit",
  "holding-blob-lost": "fileChange.runFlag.holdingBlobLost",
};

function ChangeNotice({ children, tone = "muted" }: { children: ReactNode; tone?: "muted" | "warning" | "danger" }) {
  return (
    <div
      className={`file-change-notice is-${tone}`}
      role={tone === "danger" ? "alert" : "status"}
    >
      {children}
    </div>
  );
}

/** Notes that describe precision rather than a failure: shown as information, not warnings. */
const INFORMATIONAL_TURN_FLAGS = new Set(["detection-by-stat", "preimage-from-git"]);

/** Why no diff can be shown, in words: the first reason that applies, never a blank pane. */
function changeUnavailableReason(detail: TurnChangeDetail | null, t: Translate): string | null {
  if (!detail) return t("fileChange.notRecorded");
  if (detail.status === "partial") return t("fileChange.partialNote");
  if (detail.status === "post-only") return t("fileChange.postOnlyNote");
  if (detail.flags.includes("sensitive")) return t("fileChange.reason.sensitive");
  if (detail.flags.includes("snapshot-expired")) return t("fileChange.reason.expired");
  if (detail.flags.includes("out-of-scope")) return t("fileChange.reason.outOfScope");
  if (detail.flags.includes("diff-too-complex")) return t("fileChange.reason.diffTooComplex");
  if (detail.flags.includes("diff-deferred")) return t("fileChange.reason.diffDeferred");
  if (detail.flags.includes("interrupted")) return t("fileChange.reason.interrupted");
  if (detail.flags.includes("budget-exhausted")) return t("fileChange.reason.budget");
  if (detail.status === "binary") return t("fileChange.reason.binary");
  if (detail.status === "oversize") return t("fileChange.reason.oversize");
  if (detail.status === "unchanged") return t("fileChange.reason.unchanged");
  if (detail.flags.includes("baseline-missing")) return t("fileChange.reason.baselineMissing");
  if (detail.status === "unavailable") return t("fileChange.reason.unavailable");
  return null;
}

type Translate = ReturnType<typeof useI18n>["t"];

/**
 * The "Changes" mode: what the turn left, with its provenance. The header
 * says what is shown (status, counts, flags, the calls involved); the body
 * is the library's rendering of the one parsed diff the server computed.
 */
/**
 * The turn's change: header, the diff (through FileChangeDiff), snapshots
 * and the change-block navigation over the library's handle. Exported for
 * the fixture that mounts it with a detail already in hand and the renderer
 * already loaded — the state the real app is in once its cards warmed the
 * diff up, where the diff mounts in the same commit as its detail.
 */
export function ChangeBody({ change, filePath, diffStyle, theme, wrap, onOpenCurrent, t }: {
  change: ChangeViewData;
  filePath: string;
  diffStyle: "unified" | "split";
  theme: "light" | "dark";
  wrap: boolean;
  /** Open the file as it is now (its media preview for images, PDFs, audio, video). */
  onOpenCurrent?: (filePath: string) => void;
  t: Translate;
}) {
  // Hooks first: the early returns below must not skip them.
  const [view, setView] = useState<"diff" | "before" | "after">("diff");
  const detailPath = change.detail?.path;
  const detailAnchor = change.detail?.anchorEntryId;
  useEffect(() => { setView("diff"); }, [detailPath, detailAnchor]);
  // The library's input, stable across the reader's own re-renders (blocks, line input).
  const detailFileDiff = change.detail?.fileDiff;
  const detailPatch = change.detail?.patch;
  const diffInput = useMemo<FileChangeDiffInput | null>(() => {
    if (detailFileDiff) return { kind: "diff", fileDiff: detailFileDiff };
    if (detailPatch) return { kind: "patch", patch: detailPatch };
    return null;
  }, [detailFileDiff, detailPatch]);
  // Navigation over the library's handle: the change blocks of the parsed
  // hunks, which block the reader is on, and a line to jump to. The handle
  // belongs to one change (its path and turn): it is kept keyed by that
  // scope and only a handle published for the current scope is used, so a
  // handle from the previous change is never called and none is dropped by
  // the reset below — the diff publishes from a layout effect, which runs
  // before this component's own effects in the same commit, so clearing the
  // navigation here would wipe a handle that had just arrived.
  const detailKey = `${detailPath ?? ""}\n${detailAnchor ?? ""}`;
  const [navigation, setNavigation] = useState<{ key: string; api: FileChangeNavigation } | null>(null);
  const [blockIndex, setBlockIndex] = useState(-1);
  const [lineInput, setLineInput] = useState("");
  useEffect(() => { setBlockIndex(-1); setLineInput(""); }, [detailKey]);
  const current = navigation && navigation.key === detailKey ? navigation.api : null;
  const onReady = useCallback((api: FileChangeNavigation) => setNavigation({ key: detailKey, api }), [detailKey]);
  const blocks = current?.blocks ?? [];
  const goToBlock = (next: number) => {
    if (blocks.length === 0) return;
    const index = ((next % blocks.length) + blocks.length) % blocks.length;
    current?.scrollToBlock(index);
    setBlockIndex(index);
  };
  if (change.loading) {
    return <div className="file-change-loading">{t("i18n.loading")}</div>;
  }
  if (change.error) {
    return (
      <ChangeNotice tone="danger">
        <span>{t("fileChange.loadFailed")} {change.error}</span>
        {change.retry && (
          <button type="button" className="file-viewer-mode-button" onClick={change.retry}>{t("fileChange.retry")}</button>
        )}
      </ChangeNotice>
    );
  }
  const detail = change.detail;
  if (!detail && change.missing === "off-branch") {
    return <ChangeNotice tone="warning">{t("fileChange.reason.offBranch")}</ChangeNotice>;
  }
  const reason = changeUnavailableReason(detail, t);
  const flags = detail?.flags ?? [];
  const steps = detail?.steps ?? [];
  const tools = [...new Set(steps.map((step) => step.duringToolName ? `${step.duringToolName} (${step.toolName})` : step.toolName))];
  // Every note of the turn's capture is shown: precision notes as information
  // (how the comparison was made), the rest as warnings — none dropped.
  const turnNotes = detail?.turnFlags ?? [];
  const turnWarnings = turnNotes.filter((flag) => !INFORMATIONAL_TURN_FLAGS.has(flag));
  const turnInfo = turnNotes.filter((flag) => INFORMATIONAL_TURN_FLAGS.has(flag));
  // The snapshots behind the diff are readable text: the reader can switch
  // between the diff and either side as it was, distinct from the disk now.
  const canShowText = Boolean(detail?.fileDiff) && !detail?.flags.includes("sensitive") && !detail?.flags.includes("snapshot-expired");
  const beforeText = detail?.before?.contents;
  const afterText = detail?.afterText;
  const snapshotText = view === "before" ? beforeText : view === "after" ? afterText : undefined;
  return (
    <div className="file-change-view" data-change-status={detail?.status ?? "none"}>
      <div className="file-change-header">
        <span className="file-change-title">{getFileName(filePath)}</span>
        {detail && (
          <>
            <span className={`file-change-status is-${detail.status}`}>{t(CHANGE_STATUS_KEYS[detail.status])}</span>
            {/* Counts are shown only when they were computed; an expired or withheld snapshot has none — "—" never "0". */}
            {detail.status === "unavailable" || detail.status === "binary" || detail.status === "oversize" ? (
              <span className="turn-files-stats file-change-counts-unknown" title={t("fileChange.countsUnknown")}>—</span>
            ) : (detail.added > 0 || detail.removed > 0) && (
              <span className="turn-files-stats">
                <span className="turn-files-added">+{detail.added}</span>
                <span className="turn-files-removed">−{detail.removed}</span>
              </span>
            )}
            {detail.renamedFrom && (
              <span className="file-change-note" title={detail.renamedFrom}>
                {t("fileChange.renamedFrom", { name: getFileName(detail.renamedFrom) })}
              </span>
            )}
          </>
        )}
        <span className="file-change-note" title={t("fileChange.historyTitle")}>{t("fileChange.history")}</span>
        {flags.map((flag) => (
          <span key={flag} className="file-change-flag" title={t(CHANGE_FLAG_KEYS[flag as NetChangeFlag] ?? `fileChange.flag.${flag}`)}>
            {t(CHANGE_FLAG_KEYS[flag as NetChangeFlag] ?? `fileChange.flag.${flag}`)}
          </span>
        ))}
        {turnWarnings.length > 0 && (
          <span className="file-change-flag is-warning" title={turnWarnings.map((flag) => t(TURN_FLAG_KEYS[flag] ?? flag)).join("; ")}>
            {t("fileChange.turnIncomplete", { count: turnWarnings.length })}
          </span>
        )}
        {turnInfo.map((flag) => (
          <span key={flag} className="file-change-flag" title={t(TURN_FLAG_KEYS[flag] ?? flag)}>
            {t(TURN_FLAG_KEYS[flag] ?? flag)}
          </span>
        ))}
        {steps.length > 0 && (
          <span className="file-change-note" title={steps.map((step) => `${step.toolName}${step.isError ? " ✕" : ""}${step.interrupted ? " ⏹" : ""}`).join(", ")}>
            {t("fileChange.steps", { count: steps.length, tools: tools.join(", ") })}
          </span>
        )}
      </div>
      {reason ? (
        <ChangeNotice tone={detail?.status === "unavailable" || detail?.status === "binary" || detail?.status === "oversize" ? "warning" : "muted"}>{reason}</ChangeNotice>
      ) : null}
      {/* Change blocks and line jumps, through the library's public handle. */}
      {detail?.fileDiff && view === "diff" && blocks.length > 0 && (
        <div className="file-change-nav" role="group" aria-label={t("fileChange.nav")}>
          <button type="button" className="file-viewer-icon-button" onClick={() => goToBlock(blockIndex - 1)} disabled={blocks.length < 2} title={t("fileChange.prevBlock")} aria-label={t("fileChange.prevBlock")}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 15 6-6 6 6" /></svg>
          </button>
          <span className="file-change-nav-position" data-testid="change-block-position">{blockIndex >= 0 ? `${blockIndex + 1}/${blocks.length}` : `${blocks.length}`}</span>
          <button type="button" className="file-viewer-icon-button" onClick={() => goToBlock(blockIndex + 1)} disabled={blocks.length < 2} title={t("fileChange.nextBlock")} aria-label={t("fileChange.nextBlock")}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
          </button>
          <form
            className="file-change-nav-line"
            onSubmit={(event) => { event.preventDefault(); const line = Number(lineInput); if (Number.isInteger(line) && line > 0) { current?.scrollToLine(line); setBlockIndex(-1); } }}
          >
            <input
              value={lineInput}
              onChange={(event) => setLineInput(event.target.value.replace(/[^0-9]/g, "").slice(0, 7))}
              inputMode="numeric"
              placeholder={t("fileChange.jumpToLine")}
              aria-label={t("fileChange.jumpToLine")}
              className="context-panel-file-filter"
            />
          </form>
          {onOpenCurrent && (isImagePath(filePath) || isAudioPath(filePath) || isVideoPath(filePath) || isDocumentPreviewPath(filePath)) && (
            <button type="button" className="file-viewer-mode-button" onClick={() => onOpenCurrent(filePath)} title={t("fileChange.openCurrent")} aria-label={t("fileChange.openCurrent")}>
              {t("fileChange.openCurrent")}
            </button>
          )}
        </div>
      )}
      {canShowText && (
        <div className="file-change-side-switch file-viewer-mode-switch" role="group" aria-label={t("fileChange.side")}>
          {(["diff", "before", "after"] as const).map((side) => (
            <button
              key={side}
              type="button"
              onClick={() => setView(side)}
              aria-pressed={view === side}
              className="file-viewer-mode-button"
            >
              {t(side === "diff" ? "fileChange.side.diff" : side === "before" ? "fileChange.side.before" : "fileChange.side.after")}
            </button>
          ))}
        </div>
      )}
      {view !== "diff" && snapshotText !== undefined ? (
        <pre className="file-change-snapshot-text">{snapshotText}</pre>
      ) : diffInput?.kind === "diff" ? (
        <FileChangeDiff input={diffInput} diffStyle={diffStyle} theme={theme} wrap={wrap} virtualized className="file-change-virtualizer file-change-diff" onReady={onReady} />
      ) : diffInput?.kind === "patch" ? (
        <FileChangeDiff input={diffInput} diffStyle={diffStyle} theme={theme} wrap={wrap} virtualized className="file-change-virtualizer file-change-diff" onReady={onReady} />
      ) : detail?.before && detail.status !== "added" ? (
        <details className="file-change-snapshot" open={!detail.flags.includes("diff-too-complex")}>
          <summary>{t("fileChange.beforeSnapshot")}</summary>
          <pre>{detail.before.contents}</pre>
        </details>
      ) : null}
      {detail?.afterText && !detail.fileDiff ? (
        <details className="file-change-snapshot" open={!detail.flags.includes("diff-too-complex")}>
          <summary>{detail.status === "post-only" ? t("fileChange.writtenContent") : t("fileChange.afterSnapshot")}</summary>
          <pre>{detail.afterText}</pre>
        </details>
      ) : null}
      {detail?.patchText ? (
        <details className="file-change-snapshot" open>
          <summary>{t("fileChange.patchDocument")}</summary>
          <pre>{detail.patchText}</pre>
        </details>
      ) : null}
    </div>
  );
}

function ImageViewer({ filePath, cwd, sourceSessionId, watchEnabled = true }: Props) {
  const { t } = useI18n();
  const [watching, setWatching] = useState(false);
  const [bust, setBust] = useState(0);
  const [size, setSize] = useState<number | null>(null);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const esRef = useRef<EventSource | null>(null);
  const syncRequestRef = useRef(0);
  // The version on screen; a reconnect that finds it unchanged loads nothing.
  const shownVersionRef = useRef<string | null>(null);

  const ext = getFileName(filePath).toLowerCase().split(".").pop() ?? "";

  useEffect(() => {
    setBust(0);
    setSize(null);
    setNaturalSize(null);
    setError(null);
    setWatching(false);
    shownVersionRef.current = null;
  }, [filePath, sourceSessionId]);

  useEffect(() => {
    setWatching(false);

    if (esRef.current) {
      esRef.current.close();
      esRef.current = null;
    }

    if (!watchEnabled) return;

    let active = true;
    const synchronize = () => {
      const requestId = ++syncRequestRef.current;
      fetch(getFileApiUrl(filePath, "meta", sourceSessionId))
        .then((response) => response.json())
        .then((next: { size?: number; mtime?: string; error?: string }) => {
          if (!active || requestId !== syncRequestRef.current) return;
          if (next.error) {
            setError(next.error);
            return;
          }
          if (typeof next.size === "number") setSize(next.size);
          setError(null);
          const version = fileVersion(next);
          if (!fileVersionChanged(shownVersionRef.current, version)) return;
          shownVersionRef.current = version;
          setNaturalSize(null);
          setBust((value) => value + 1);
        })
        .catch((nextError) => {
          if (active && requestId === syncRequestRef.current) setError(String(nextError));
        });
    };

    const es = new EventSource(getFileApiUrl(filePath, "watch", sourceSessionId));
    esRef.current = es;

    es.addEventListener("connected", () => {
      setWatching(true);
      synchronize();
    });
    es.addEventListener("change", (e) => {
      syncRequestRef.current += 1;
      shownVersionRef.current = null;
      try {
        const d = JSON.parse((e as MessageEvent).data) as { size?: number; mtime?: string };
        shownVersionRef.current = fileVersion(d);
        if (typeof d.size === "number") setSize(d.size);
      } catch { /* ignore */ }
      setNaturalSize(null);
      setError(null);
      setBust((b) => b + 1);
    });
    const markDisconnected = () => {
      setWatching(false);
    };
    es.addEventListener("error", markDisconnected);
    es.onerror = markDisconnected;

    return () => {
      active = false;
      es.close();
      if (esRef.current === es) esRef.current = null;
    };
  }, [filePath, sourceSessionId, watchEnabled]);

  const src = getFileApiUrl(filePath, "read", sourceSessionId, bust ? { v: bust } : undefined);

  const formatSizeStr = size != null ? formatSize(size) : null;
  const metadata = [
    ext || "image",
    naturalSize ? `${naturalSize.w} × ${naturalSize.h}` : null,
    formatSizeStr,
  ].filter(Boolean).join(" · ");

  return (
    <div className="file-viewer-shell">
      <FileViewerToolbar
        filePath={filePath}
        cwd={cwd}
        metadata={metadata}
        watching={watching}
        sourceSessionId={sourceSessionId}
      />
      <div
        className="file-viewer-image-stage"
      >
        {error ? (
          <div style={{ color: "var(--danger)", fontSize: "var(--fs-body)" }}>{describeFileError(error, t)}</div>
        ) : (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={src}
            alt={filePath}
            onLoad={(e) => {
              const img = e.currentTarget;
              setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
            }}
            onError={() => setError("Failed to load image")}
            style={{
              maxWidth: "100%",
              maxHeight: "100%",
              objectFit: "contain",
              boxShadow: "var(--shadow-popover)",
            }}
          />
        )}
      </div>
    </div>
  );
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds)) return "";
  const totalSeconds = Math.round(seconds);
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function AudioViewer({ filePath, cwd, sourceSessionId, watchEnabled = true }: Props) {
  const { t } = useI18n();
  const [watching, setWatching] = useState(false);
  const [bust, setBust] = useState(0);
  const [size, setSize] = useState<number | null>(null);
  const [duration, setDuration] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const esRef = useRef<EventSource | null>(null);
  // The version on screen; a reconnect that finds it unchanged keeps playback.
  const shownVersionRef = useRef<string | null>(null);

  const ext = getFileName(filePath).toLowerCase().split(".").pop() ?? "";

  useEffect(() => {
    setBust(0);
    setSize(null);
    setDuration(null);
    setError(null);
    setWatching(false);
    shownVersionRef.current = null;
  }, [filePath, sourceSessionId]);

  useEffect(() => {
    setWatching(false);
    if (esRef.current) {
      esRef.current.close();
      esRef.current = null;
    }
    if (!watchEnabled) return;

    let active = true;
    const synchronize = () => {
      fetch(getFileApiUrl(filePath, "meta", sourceSessionId))
        .then((response) => response.json())
        .then((next: { size?: number; mtime?: string; error?: string }) => {
          if (!active) return;
          if (next.error) {
            setError(next.error);
            return;
          }
          if (typeof next.size === "number") setSize(next.size);
          // The first read records what is on screen; a later one (a reconnect,
          // after the page was hidden) reloads only a file that changed.
          const version = fileVersion(next);
          const shown = shownVersionRef.current;
          shownVersionRef.current = version;
          if (shown !== null && fileVersionChanged(shown, version)) {
            setDuration(null);
            setBust((b) => b + 1);
          }
        })
        .catch((nextError) => { if (active) setError(String(nextError)); });
    };

    const es = new EventSource(getFileApiUrl(filePath, "watch", sourceSessionId));
    esRef.current = es;

    es.addEventListener("connected", () => {
      setWatching(true);
      synchronize();
    });
    es.addEventListener("change", (e) => {
      try {
        const d = JSON.parse((e as MessageEvent).data) as { size?: number; mtime?: string };
        shownVersionRef.current = fileVersion(d);
        if (typeof d.size === "number") setSize(d.size);
      } catch { /* ignore */ }
      setDuration(null);
      setError(null);
      setBust((b) => b + 1);
    });
    es.addEventListener("error", () => setWatching(false));
    es.onerror = () => setWatching(false);

    return () => {
      active = false;
      es.close();
      if (esRef.current === es) esRef.current = null;
    };
  }, [filePath, sourceSessionId, watchEnabled]);

  const src = getFileApiUrl(filePath, "read", sourceSessionId, bust ? { v: bust } : undefined);
  const metadata = [
    ext || "audio",
    duration != null ? formatDuration(duration) : null,
    size != null ? formatSize(size) : null,
  ].filter(Boolean).join(" · ");

  return (
    <div className="file-viewer-shell">
      <FileViewerToolbar
        filePath={filePath}
        cwd={cwd}
        metadata={metadata}
        watching={watching}
        sourceSessionId={sourceSessionId}
      />
      <div
        className="file-viewer-audio-stage"
      >
        <div style={{ width: "min(680px, 100%)" }}>
          {error && (
            <div style={{ color: "var(--danger)", fontSize: "var(--fs-body)", marginBottom: 12, textAlign: "center" }}>
              {describeFileError(error, t)}
            </div>
          )}
          <audio
            key={src}
            controls
            preload="metadata"
            src={src}
            onLoadedMetadata={(e) => setDuration(e.currentTarget.duration)}
            onError={() => setError("Failed to load audio")}
            style={{ width: "100%" }}
          />
        </div>
      </div>
    </div>
  );
}

function VideoViewer({ filePath, cwd, sourceSessionId, watchEnabled = true }: Props) {
  const { t } = useI18n();
  const [watching, setWatching] = useState(false);
  const [bust, setBust] = useState(0);
  const [size, setSize] = useState<number | null>(null);
  const [duration, setDuration] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const esRef = useRef<EventSource | null>(null);
  const syncRequestRef = useRef(0);
  // The version on screen; a reconnect that finds it unchanged loads nothing.
  const shownVersionRef = useRef<string | null>(null);

  const ext = getFileName(filePath).toLowerCase().split(".").pop() ?? "";

  useEffect(() => {
    setBust(0);
    setSize(null);
    setDuration(null);
    setError(null);
    setWatching(false);
    shownVersionRef.current = null;
  }, [filePath, sourceSessionId]);

  useEffect(() => {
    setWatching(false);

    if (esRef.current) {
      esRef.current.close();
      esRef.current = null;
    }

    if (!watchEnabled) return;

    let active = true;
    const synchronize = () => {
      const requestId = ++syncRequestRef.current;
      fetch(getFileApiUrl(filePath, "meta", sourceSessionId))
        .then((response) => response.json())
        .then((next: { size?: number; mtime?: string; error?: string }) => {
          if (!active || requestId !== syncRequestRef.current) return;
          if (next.error) {
            setError(next.error);
            return;
          }
          if (typeof next.size === "number") setSize(next.size);
          setError(null);
          const version = fileVersion(next);
          if (!fileVersionChanged(shownVersionRef.current, version)) return;
          shownVersionRef.current = version;
          setDuration(null);
          setBust((value) => value + 1);
        })
        .catch((nextError) => {
          if (active && requestId === syncRequestRef.current) setError(String(nextError));
        });
    };

    const es = new EventSource(getFileApiUrl(filePath, "watch", sourceSessionId));
    esRef.current = es;

    es.addEventListener("connected", () => {
      setWatching(true);
      synchronize();
    });
    es.addEventListener("change", (e) => {
      syncRequestRef.current += 1;
      shownVersionRef.current = null;
      try {
        const d = JSON.parse((e as MessageEvent).data) as { size?: number; mtime?: string };
        shownVersionRef.current = fileVersion(d);
        if (typeof d.size === "number") setSize(d.size);
      } catch { /* ignore */ }
      setDuration(null);
      setError(null);
      setBust((b) => b + 1);
    });
    const markDisconnected = () => {
      setWatching(false);
    };
    es.addEventListener("error", markDisconnected);
    es.onerror = markDisconnected;

    return () => {
      active = false;
      es.close();
      if (esRef.current === es) esRef.current = null;
    };
  }, [filePath, sourceSessionId, watchEnabled]);

  const src = getFileApiUrl(filePath, "read", sourceSessionId, bust ? { v: bust } : undefined);

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 12,
          padding: "4px 16px",
          borderBottom: "var(--hairline) solid var(--border)",
          fontSize: "var(--fs-micro)",
          color: "var(--text-dim)",
          background: "var(--bg)",
          flexShrink: 0,
        }}
      >
        <span style={{ fontFamily: "var(--font-mono)" }} title={filePath}>
          {getRelativeFilePath(filePath, cwd)}
        </span>
        <span style={{ marginLeft: "auto" }}>{ext || "video"}</span>
        {duration != null && <span>{formatDuration(duration)}</span>}
        {size != null && <span>{formatSize(size)}</span>}
        <span
          title={watching ? t("i18n.liveSync") : t("i18n.notWatching")}
          style={{ display: "flex", alignItems: "center", gap: 4, color: watching ? "var(--success)" : "var(--text-dim)" }}
        >
          <span
            style={{
              width: 7,
              height: 7,
              borderRadius: "50%",
              background: watching ? "var(--success)" : "var(--border)",
              display: "inline-block",
              boxShadow: watching ? "0 0 4px var(--success)" : "none",
            }}
          />
          {watching ? "live" : "static"}
        </span>
        <DownloadLink filePath={filePath} sourceSessionId={sourceSessionId} />
      </div>
      <div
        style={{
          flex: 1,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 24,
          background: "var(--bg-panel)",
          minHeight: 0,
        }}
      >
        <div style={{ width: "min(960px, 100%)", height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", minHeight: 0 }}>
          {error && (
            <div style={{ color: "var(--danger)", fontSize: "var(--fs-body)", marginBottom: 12, textAlign: "center" }}>
              {describeFileError(error, t)}
            </div>
          )}
          <video
            key={src}
            controls
            playsInline
            preload="metadata"
            src={src}
            onLoadedMetadata={(e) => setDuration(e.currentTarget.duration)}
            onError={() => setError("Failed to load video")}
            style={{ maxWidth: "100%", maxHeight: "100%" }}
          />
        </div>
      </div>
    </div>
  );
}

function DocumentViewer({ filePath, cwd, sourceSessionId, initialPage, watchEnabled = true }: Props) {
  const { t } = useI18n();
  const [watching, setWatching] = useState(false);
  const [bust, setBust] = useState(0);
  const [size, setSize] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const esRef = useRef<EventSource | null>(null);
  // The version on screen; a reconnect that finds it unchanged keeps the
  // preview (and a PDF's place) as it is.
  const shownVersionRef = useRef<string | null>(null);

  const ext = getFileExt(filePath);
  const isPdf = ext === "pdf";
  const pageFragment = isPdf && initialPage && initialPage > 0 ? `#page=${initialPage}` : "";
  const previewUrl = isPdf
    ? `${getFileApiUrl(filePath, "read", sourceSessionId, bust ? { v: bust } : undefined)}${pageFragment}`
    : getFileApiUrl(filePath, "preview", sourceSessionId, bust ? { v: bust } : undefined);

  useEffect(() => {
    setBust(0);
    setSize(null);
    setError(null);
    setWatching(false);
    shownVersionRef.current = null;
  }, [filePath, sourceSessionId]);

  useEffect(() => {
    setWatching(false);
    if (esRef.current) {
      esRef.current.close();
      esRef.current = null;
    }
    if (!watchEnabled) return;

    let active = true;
    const synchronize = () => {
      fetch(getFileApiUrl(filePath, "meta", sourceSessionId))
        .then((r) => r.json())
        .then((next: { size?: number; mtime?: string; error?: string }) => {
          if (!active) return;
          if (next.error) setError(next.error);
          if (typeof next.size === "number") {
            setSize(next.size);
            if (!isPdf && next.size > DOCX_PREVIEW_MAX_BYTES) {
              setError("DOCX too large for preview (>10MB)");
            }
          }
          // The first read records what is on screen; a later one (a reconnect,
          // after the page was hidden) reloads only a file that changed.
          const version = fileVersion(next);
          const shown = shownVersionRef.current;
          shownVersionRef.current = version;
          if (shown !== null && fileVersionChanged(shown, version)) setBust((b) => b + 1);
        })
        .catch((e) => { if (active) setError(String(e)); });
    };
    synchronize();

    const es = new EventSource(getFileApiUrl(filePath, "watch", sourceSessionId));
    esRef.current = es;

    es.addEventListener("connected", () => {
      setWatching(true);
      synchronize();
    });
    es.addEventListener("change", (e) => {
      try {
        const d = JSON.parse((e as MessageEvent).data) as { size?: number; mtime?: string };
        shownVersionRef.current = fileVersion(d);
        if (typeof d.size === "number") {
          setSize(d.size);
          if (!isPdf && d.size > DOCX_PREVIEW_MAX_BYTES) {
            setError("DOCX too large for preview (>10MB)");
            return;
          }
        }
      } catch { /* ignore */ }
      setError(null);
      setBust((b) => b + 1);
    });
    es.addEventListener("error", () => setWatching(false));
    es.onerror = () => setWatching(false);

    return () => {
      active = false;
      es.close();
      if (esRef.current === es) esRef.current = null;
    };
  }, [filePath, isPdf, sourceSessionId, watchEnabled]);

  const metadata = [
    ext === "docx" ? "DOCX preview" : "PDF",
    size != null ? formatSize(size) : null,
  ].filter(Boolean).join(" · ");

  return (
    <div className="file-viewer-shell">
      <FileViewerToolbar
        filePath={filePath}
        cwd={cwd}
        metadata={metadata}
        watching={watching}
        sourceSessionId={sourceSessionId}
      />
      <div className="file-viewer-document-stage">
        {error ? (
          <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", padding: 24, color: "var(--danger)", fontSize: "var(--fs-body)", textAlign: "center" }}>
            {describeFileError(error, t)}
          </div>
        ) : (
          <iframe
            key={previewUrl}
            src={previewUrl}
            sandbox={isPdf ? undefined : "allow-same-origin"}
            title={t("i18n.previewFile", { file: getFileName(filePath) })}
            style={{ width: "100%", height: "100%", border: "none", background: isPdf ? "var(--bg)" : "#eef1f5" }}
          />
        )}
      </div>
    </div>
  );
}

export function FileViewer({
  filePath,
  cwd,
  sourceSessionId,
  onOpenFile,
  onMentionLines,
  onAtMention,
  gitRefreshKey,
  initialDisplayMode,
  initialState,
  initialPage,
  initialLines,
  onStateChange,
  watchEnabled: watchRequested = true,
  changeIntent,
}: Props) {
  // A page hidden past the grace lets go of its file watch (#1283: one browser
  // connection each); the watch's `connected` on return re-reads the file only
  // if it changed meanwhile.
  const pageHidden = usePageHiddenFor(HIDDEN_PAGE_GRACE_MS);
  const watchEnabled = watchRequested && !pageHidden;
  // A tab opened on a turn's change shows that change first, whatever the
  // file's kind (an SVG's edit is text history). The file as it is now stays
  // one step away: the change view's "current file" entry opens the media
  // preview for that same tab, and a change row brings the change back.
  if (changeIntent && !(initialDisplayMode === "preview" && (isImagePath(filePath) || isAudioPath(filePath) || isVideoPath(filePath) || isDocumentPreviewPath(filePath)))) {
    return <TextFileViewer filePath={filePath} cwd={cwd} sourceSessionId={sourceSessionId} onOpenFile={onOpenFile} onMentionLines={onMentionLines} onAtMention={onAtMention} gitRefreshKey={gitRefreshKey} initialDisplayMode={initialDisplayMode} initialLines={initialLines} initialState={initialState} onStateChange={onStateChange} watchEnabled={watchEnabled} changeIntent={changeIntent} />;
  }
  if (isImagePath(filePath)) {
    return <ImageViewer filePath={filePath} cwd={cwd} sourceSessionId={sourceSessionId} watchEnabled={watchEnabled} />;
  }
  if (isAudioPath(filePath)) {
    return <AudioViewer filePath={filePath} cwd={cwd} sourceSessionId={sourceSessionId} watchEnabled={watchEnabled} />;
  }
  if (isVideoPath(filePath)) {
    return <VideoViewer filePath={filePath} cwd={cwd} sourceSessionId={sourceSessionId} watchEnabled={watchEnabled} />;
  }
  if (isDocumentPreviewPath(filePath)) {
    return <DocumentViewer filePath={filePath} cwd={cwd} sourceSessionId={sourceSessionId} initialPage={initialPage} watchEnabled={watchEnabled} />;
  }
  return <TextFileViewer filePath={filePath} cwd={cwd} sourceSessionId={sourceSessionId} onOpenFile={onOpenFile} onMentionLines={onMentionLines} onAtMention={onAtMention} gitRefreshKey={gitRefreshKey} initialDisplayMode={initialDisplayMode} initialLines={initialLines} initialState={initialState} onStateChange={onStateChange} watchEnabled={watchEnabled} changeIntent={changeIntent} />;
}

function TextFileViewer({
  filePath,
  cwd,
  sourceSessionId,
  onOpenFile,
  onMentionLines,
  onAtMention,
  gitRefreshKey,
  initialDisplayMode,
  initialLines,
  initialState,
  onStateChange,
  watchEnabled = true,
  changeIntent,
}: Props) {
  const { t } = useI18n();
  const { theme } = useTheme();
  const isMobile = useIsMobile();
  const { style: panelDiffStyle, setStyle: setPanelDiffStyle } = usePanelDiffStyle();
  const diffStyle = isMobile ? "unified" : panelDiffStyle;
  const change = useTurnChangeDetail(changeIntent, filePath);
  const [data, setData] = useState<FileData | null>(null);
  const diskViewActiveRef = useRef(true);
  const [gitDiff, setGitDiff] = useState<GitFileDiffResponse | null>(null);
  const [gitDiffLoading, setGitDiffLoading] = useState(false);
  const [gitDiffResolved, setGitDiffResolved] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The path default is resolved here, before the first fetch, so a markdown or
  // HTML file renders its preview as the first thing painted. Deciding it after
  // the contents load painted the source view for a frame first.
  const requestedInitialDisplayMode = resolveInitialFileDisplayMode(initialState, initialDisplayMode, filePath);
  // Prose (Markdown, plain text) wraps by default; code keeps its columns. A saved choice wins.
  const initialWrapLines = resolveInitialWrapLines(initialState, filePath);
  const initialScrollTop = initialState?.scrollTop ?? 0;
  const initialScrollLeft = initialState?.scrollLeft ?? 0;
  const [displayMode, setDisplayMode] = useState<DisplayMode>(requestedInitialDisplayMode);
  const [wrapLines, setWrapLines] = useState(initialWrapLines);
  const [watching, setWatching] = useState(false);
  // HTML preview: the file is served from the app origin so its relative CSS,
  // images and fonts load, which is only safe with scripts off (sandbox without
  // allow-scripts, plus the route's CSP). Pages that need JS can opt into an
  // isolated srcDoc sandbox instead, where scripts run but local files don't load.
  const [htmlScriptsEnabled, setHtmlScriptsEnabled] = useState(false);
  const [htmlPreviewRevision, setHtmlPreviewRevision] = useState(0);
  const esRef = useRef<EventSource | null>(null);
  const contentRequestRef = useRef(0);
  // The version of the content on screen; a reconnect that finds it unchanged
  // keeps what is loaded (Load more chunks, scroll, highlighting).
  const shownVersionRef = useRef<string | null>(null);
  const gitDiffRequestRef = useRef(0);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const autoDiffAppliedRef = useRef(false);
  const scrollRestorePendingRef = useRef(true);
  // The lines a link opened this viewer at, kept for its life: the tab forgets
  // them once the viewer reports its state, so a later remount restores the
  // reader's own scroll instead of jumping back.
  const [targetLines] = useState(initialLines);
  const viewerStateRef = useRef<FileViewerState>({
    displayMode: requestedInitialDisplayMode,
    wrapLines: initialWrapLines,
    scrollTop: initialScrollTop,
    scrollLeft: initialScrollLeft,
  });
  const onStateChangeRef = useRef(onStateChange);
  const [selectedLineRange, setSelectedLineRange] = useState<SelectedLineRange | null>(null);

  onStateChangeRef.current = onStateChange;

  // Every change of the reader's view is reported at once, so the tab (and
  // through it the persisted workspace) holds the mode and wrap the reader
  // chose, not only the one the tab was opened on. Scrolling is reported
  // throttled: a cold start restores where the reader was.
  const scrollEmitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const emitScrollState = useCallback(() => {
    if (scrollEmitTimerRef.current) return;
    scrollEmitTimerRef.current = setTimeout(() => {
      scrollEmitTimerRef.current = null;
      onStateChangeRef.current?.({ ...viewerStateRef.current });
    }, 400);
  }, []);

  const updateDisplayMode = useCallback((nextDisplayMode: DisplayMode) => {
    viewerStateRef.current.displayMode = nextDisplayMode;
    setDisplayMode(nextDisplayMode);
    onStateChangeRef.current?.({ ...viewerStateRef.current });
  }, []);

  const toggleWrapLines = useCallback(() => {
    setWrapLines((current) => {
      const next = !current;
      viewerStateRef.current.wrapLines = next;
      return next;
    });
  }, []);
  useEffect(() => {
    // Runs after wrapLines changed: the ref already holds the new choice.
    if (viewerStateRef.current.wrapLines !== wrapLines) return;
    onStateChangeRef.current?.({ ...viewerStateRef.current });
  }, [wrapLines]);

  useEffect(() => {
    const nextState: FileViewerState = {
      displayMode: requestedInitialDisplayMode,
      wrapLines: initialWrapLines,
      scrollTop: initialScrollTop,
      scrollLeft: initialScrollLeft,
    };

    viewerStateRef.current = nextState;
    scrollRestorePendingRef.current = true;
    autoDiffAppliedRef.current = false;
    setDisplayMode(requestedInitialDisplayMode);
    setWrapLines(initialWrapLines);

    return () => {
      onStateChangeRef.current?.({ ...viewerStateRef.current });
    };
  }, [
    filePath,
    sourceSessionId,
    requestedInitialDisplayMode,
    initialWrapLines,
    initialScrollTop,
    initialScrollLeft,
  ]);

  const fetchContent = useCallback((filePath: string, offset = 0) => {
    if (!diskViewActiveRef.current) return Promise.resolve(null);
    const requestId = ++contentRequestRef.current;
    return fetch(getFileApiUrl(filePath, "read", sourceSessionId, { offset: offset || undefined }))
      .then((r) => r.json())
      .then((d: FileData & { mtime?: string; error?: string }) => {
        if (requestId !== contentRequestRef.current) return null;
        if (d.error) {
          setError(d.error);
          return null;
        }
        shownVersionRef.current = fileVersion(d);
        setError(null);
        setData((current) => offset && current
          ? { ...d, content: current.content + d.content }
          : d);
        return d;
      })
      .catch((e) => {
        if (requestId !== contentRequestRef.current) return null;
        setError(String(e));
        return null;
      });
  }, [sourceSessionId]);

  const fetchGitDiff = useCallback(async (targetPath: string) => {
    if (!diskViewActiveRef.current) return;
    const requestId = ++gitDiffRequestRef.current;
    setGitDiffLoading(true);
    if (!cwd) {
      setGitDiff(null);
      setGitDiffLoading(false);
      setGitDiffResolved(true);
      return;
    }

    try {
      const params = new URLSearchParams({ cwd, path: targetPath });
      const response = await fetch(`/api/git/diff?${params.toString()}`);
      const next = await response.json() as GitFileDiffResponse & { error?: string };
      if (requestId !== gitDiffRequestRef.current) return;
      setGitDiff(response.ok && next.supported && typeof next.patch === "string" ? next : null);
    } catch {
      if (requestId === gitDiffRequestRef.current) setGitDiff(null);
    } finally {
      if (requestId === gitDiffRequestRef.current) {
        setGitDiffLoading(false);
        setGitDiffResolved(true);
      }
    }
  }, [cwd]);

  // The turn's change is history: it shows even when the file is gone from
  // disk now, so while the reader is looking at it the disk is not asked at
  // all — the current file's contents, its HEAD comparison and the disk
  // watch are all requests for the disk-backed modes, and none of them may
  // block or compete with the turn's detail. Entering a disk view (re)fetches
  // and (re)subscribes: the watch was off while history was shown, so the
  // disk may have moved under it.
  const diskViewActive = !(changeIntent && displayMode === "change");
  // Updated during the render that leaves history, before the old watch's
  // passive cleanup runs: a connected event already queued by that watch
  // must not read the disk after the reader has returned to the change.
  diskViewActiveRef.current = diskViewActive;

  // Reset and load the file itself when its identity changes, or when a disk
  // view becomes the one shown (back from the turn's change: the content is
  // re-read, never assumed). Live watching is managed separately so pausing
  // it never clears the displayed content.
  useEffect(() => {
    let active = true;
    if (!diskViewActive) {
      // History only: no disk request is made for it. The loading state must
      // not stay set either — the change view owns what is shown.
      setLoading(false);
      return () => {
        active = false;
      };
    }
    setLoading(true);
    setError(null);
    setData(null);
    setGitDiff(null);
    setGitDiffResolved(false);
    setWatching(false);
    shownVersionRef.current = null;

    fetchContent(filePath).finally(() => {
      if (active) setLoading(false);
    });

    return () => {
      active = false;
    };
  }, [filePath, fetchContent, sourceSessionId, diskViewActive]);

  useEffect(() => {
    setWatching(false);

    if (esRef.current) {
      esRef.current.close();
      esRef.current = null;
    }

    // The watch keeps the disk-backed views live; the turn's change is
    // history and does not follow the disk. Returning to a disk view opens
    // it again — its `connected` reads the current state at once.
    if (!watchEnabled || !diskViewActive) return;

    let active = true;
    const synchronize = () => {
      if (!active || !diskViewActiveRef.current) return;
      void fetchContent(filePath);
      void fetchGitDiff(filePath);
    };

    const es = new EventSource(getFileApiUrl(filePath, "watch", sourceSessionId));
    esRef.current = es;

    es.addEventListener("connected", () => {
      if (!active) return;
      setWatching(true);
      // The server emits connected only after its watcher exists. Reading now
      // closes the gap between the last snapshot and live events, unless the
      // file on screen is still the one on disk (a reconnect after the page was
      // hidden). The diff is read again either way: a commit made meanwhile
      // changes it, not the file.
      if (shownVersionRef.current === null) {
        synchronize();
        return;
      }
      fetch(getFileApiUrl(filePath, "meta", sourceSessionId))
        .then((response) => response.json())
        .then((meta: { size?: number; mtime?: string }) => {
          if (!active) return;
          if (fileVersionChanged(shownVersionRef.current, fileVersion(meta))) {
            synchronize();
            setHtmlPreviewRevision((revision) => revision + 1);
          } else {
            void fetchGitDiff(filePath);
          }
        })
        .catch(() => {
          if (active) synchronize();
        });
    });

    es.addEventListener("change", () => {
      synchronize();
      // The served preview reads from disk itself; reload it on real changes
      // only (not on "connected", which would wipe what the user typed into it).
      setHtmlPreviewRevision((revision) => revision + 1);
    });

    const markDisconnected = () => {
      setWatching(false);
    };
    es.addEventListener("error", markDisconnected);
    es.onerror = markDisconnected;

    return () => {
      active = false;
      es.close();
      if (esRef.current === es) esRef.current = null;
    };
  }, [filePath, fetchContent, fetchGitDiff, sourceSessionId, watchEnabled, diskViewActive]);

  useEffect(() => {
    // The HEAD comparison belongs to the disk-backed views; a tab opened on
    // the turn's change asks for it only when the reader enters one (the
    // toolbar's Diff entry appears then — entering asks).
    if (!diskViewActive) return;
    void fetchGitDiff(filePath);
  }, [fetchGitDiff, filePath, gitRefreshKey, diskViewActive]);

  const hasGitDiff = gitDiff?.supported === true && typeof gitDiff.patch === "string";
  const isDeletedDiff = hasGitDiff && gitDiff.status === "deleted";
  // The turn's change is history: it shows even when the file is gone from disk
  // now. It is what the reader is looking at only while the mode is Changes;
  // the mode a tab opened on says nothing about where the reader went since.
  const wantsChange = Boolean(changeIntent) && displayMode === "change";
  const hasChangeView = wantsChange && (change.detail !== null || change.loading);
  // The disk read failed (gone, unreadable): the Source mode says so, and a
  // tab with a change keeps its toolbar so the reader can go back to it.
  const sourceFailed = Boolean(error) && !isDeletedDiff && !data;
  const diffInput = useMemo(
    () => (hasGitDiff && gitDiff.patch ? ({ kind: "patch" as const, patch: gitDiff.patch }) : null),
    [hasGitDiff, gitDiff?.patch],
  );

  useEffect(() => {
    if (gitDiffResolved && !hasGitDiff && displayMode === "diff") updateDisplayMode("source");
  }, [displayMode, gitDiffResolved, hasGitDiff, updateDisplayMode]);

  // Wait for the git request before restoring diff mode so the unresolved
  // placeholder cannot immediately demote it back to source.
  useEffect(() => {
    if (requestedInitialDisplayMode === "diff" && hasGitDiff && !autoDiffAppliedRef.current) {
      autoDiffAppliedRef.current = true;
      updateDisplayMode("diff");
    }
  }, [requestedInitialDisplayMode, hasGitDiff, updateDisplayMode]);

  // The file's own path names its language (lib/prism-languages.ts); the files
  // API sends none, so code fences and this view share one table (#307).
  const language = data ? fileLanguage(filePath) : "text";

  const markdownPreview = useMemo(
    () => (data && language === "markdown" ? normalizeDisplayMath(data.content) : ""),
    [data, language],
  );

  const frontmatter = useMemo(
    () => (data && language === "markdown" ? parseFrontmatter(data.content) : null),
    [data, language],
  );

  const viewerContent = data?.content ?? "";
  const sourceLines = useMemo(() => viewerContent.split("\n"), [viewerContent]);
  const isBinary = data?.binary === true;
  // Plain text needs no Prism language; any other file loads its own once.
  const prismReady = usePrismLanguage(language, Boolean(data) && !isBinary && language !== "text");
  const isDelimitedTable = !isBinary && isDelimitedTablePath(filePath);
  const isHtml = !isBinary && language === "html";
  const isMarkdown = !isBinary && language === "markdown";
  const htmlHasScripts = isHtml && /<script\b/i.test(viewerContent);
  // The scripted preview runs at an opaque origin, where localStorage and
  // sessionStorage throw; the shim gives it in-memory ones first (#1494).
  const htmlScriptPreview = useMemo(
    () => htmlScriptsEnabled && htmlHasScripts ? injectSandboxedHtmlPolyfill(viewerContent) : "",
    [htmlHasScripts, htmlScriptsEnabled, viewerContent],
  );
  const htmlPreviewUrl = getFileApiUrl(filePath, "serve", sourceSessionId, { v: htmlPreviewRevision });
  // A CSV/TSV table renders from its first chunk too (DelimitedTable marks it incomplete).
  const hasPreview = isDelimitedTable || (!data?.truncated && (isHtml || isMarkdown));
  // Only the first chunk of a large file is loaded, so preview is unavailable
  // until the rest arrives; a preview default falls back to source instead of
  // rendering a partial document. The mode returns to preview once the whole
  // file is loaded, and the switch keeps showing source as active meanwhile.
  const effectiveDisplayMode: DisplayMode = displayMode === "change" && changeIntent
    ? "change"
    : isDeletedDiff
      ? "diff"
      : displayMode === "preview" && !hasPreview
        ? "source"
        : displayMode;
  // The lightweight rows serve every mode that falls back to the source text
  // (a diff or preview mode whose content is unavailable); a rendered diff,
  // preview or the turn's change has no source rows at all.
  const useLightweightSource = sourceLines.length > SOURCE_HIGHLIGHT_MAX_LINES
    && !(effectiveDisplayMode === "diff" && hasGitDiff)
    && !(effectiveDisplayMode === "preview" && hasPreview)
    && effectiveDisplayMode !== "change";
  // react-syntax-highlighter rebuilds every token element on each render, which
  // costs hundreds of milliseconds on large files. Cache the rendered trees so
  // unrelated re-renders (panel open/close, selection changes) reuse them as-is.
  const highlightedSource = useMemo(
    () => (
      <SyntaxHighlighter
        className={wrapLines ? "file-source-view is-wrapped" : "file-source-view"}
        language={prismLanguageName(language)}
        style={calmCodeTheme}
        showLineNumbers
        lineNumberStyle={wrapLines ? FILE_LINE_NUMBER_STYLE : FILE_PINNED_LINE_NUMBER_STYLE}
        customStyle={{
          margin: 0,
          padding: 0,
          border: 0,
          background: "var(--bg)",
          ...FILE_CODE_STYLE,
          width: wrapLines ? "100%" : "max-content",
          minWidth: "100%",
          minHeight: "100%",
          overflow: "visible",
        }}
        codeTagProps={{
          style: {
            fontFamily: "var(--font-mono)",
            overflowWrap: wrapLines ? "anywhere" : "normal",
          },
        }}
        renderer={(rendererProps) => (
          <SourceCodeRenderer {...rendererProps} wrapLines={wrapLines} targetLines={targetLines} />
        )}
        wrapLongLines={wrapLines}
      >
        {viewerContent}
      </SyntaxHighlighter>
    ),
    // prismReady re-highlights the cached tree once the language has loaded.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [language, prismReady, targetLines, viewerContent, wrapLines],
  );
  const lightweightSourceLines = useMemo(
    () => useLightweightSource ? sourceLines.map((line, lineIndex) => (
      <span
        className={sourceLineClassName(lineIndex + 1, targetLines)}
        data-line-number={lineIndex + 1}
        key={`source-line-${lineIndex}`}
        style={{ display: "flex", minWidth: "100%" }}
      >
        <span aria-hidden="true" style={FILE_LINE_NUMBER_STYLE}>
          {lineIndex + 1}
        </span>
        <span
          className="file-source-line-content"
          style={{
            flex: "1 1 auto",
            minWidth: 0,
            overflowWrap: wrapLines ? "anywhere" : "normal",
            whiteSpace: wrapLines ? "pre-wrap" : "pre",
          }}
        >
          {line}
        </span>
      </span>
    )) : null,
    [sourceLines, targetLines, useLightweightSource, wrapLines],
  );

  useEffect(() => {
    const updateSelectedLineRange = () => {
      const root = contentRef.current;
      setSelectedLineRange((current) => {
        const next = onMentionLines && displayMode === "source" && root
          ? getSelectedSourceLineRange(root, window.getSelection())
          : null;
        // Skip no-op updates: selectionchange fires continuously while dragging,
        // and a fresh-but-equal range object would re-render the whole viewer.
        if (current === null && next === null) return current;
        if (current && next && current.startLine === next.startLine && current.endLine === next.endLine) return current;
        return next;
      });
    };

    updateSelectedLineRange();
    if (!onMentionLines || displayMode !== "source") return;

    document.addEventListener("selectionchange", updateSelectedLineRange);
    return () => document.removeEventListener("selectionchange", updateSelectedLineRange);
  }, [data?.content, displayMode, onMentionLines]);

  const mentionLineRange = useCallback((lineRange: SelectedLineRange | null) => {
    if (!onMentionLines || !lineRange) return;
    onMentionLines(
      getRelativeFilePath(filePath, cwd),
      lineRange.startLine,
      lineRange.endLine,
    );
  }, [cwd, filePath, onMentionLines]);

  useEffect(() => {
    if (!onMentionLines || displayMode !== "source") return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || event.key.toLowerCase() !== "i" || (!event.metaKey && !event.ctrlKey) || event.altKey || event.shiftKey) return;

      const target = event.target;
      if (target instanceof Element && target.closest("input, textarea, [contenteditable='true']")) return;

      const root = contentRef.current;
      const lineRange = root ? getSelectedSourceLineRange(root, window.getSelection()) : null;
      if (!lineRange) return;

      event.preventDefault();
      mentionLineRange(lineRange);
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [displayMode, mentionLineRange, onMentionLines]);

  // A truncated response's final line may be partial. Do not finish a range jump until
  // the complete end line is loaded (or EOF proves no more lines exist).
  const targetLineLoaded = !targetLines || !data?.truncated || sourceLines.length > targetLines.end;

  useEffect(() => {
    if (!scrollRestorePendingRef.current || loading) return;
    if (error && !isDeletedDiff && !hasChangeView) return;
    if (requestedInitialDisplayMode === "diff" && !gitDiffResolved) return;
    if (requestedInitialDisplayMode === "diff" && hasGitDiff && displayMode !== "diff") return;
    if (wantsChange && change.loading) return;

    const content = contentRef.current;
    if (!content) return;

    if (targetLines && effectiveDisplayMode === "source" && !isBinary) {
      if (!targetLineLoaded) return;
      if (scrollToSourceLines(content, targetLines)) {
        scrollRestorePendingRef.current = false;
        return;
      }
      if (data?.truncated) return;
    }

    content.scrollTop = viewerStateRef.current.scrollTop;
    content.scrollLeft = viewerStateRef.current.scrollLeft;
    // The diff scrolls inside the library's virtualizer, a child of the pane
    // that mounts once its chunk loads — possibly after this effect. Restore
    // into it when it appears, keeping the restore pending until then.
    const scroller = content.querySelector<HTMLElement>(".file-change-virtualizer");
    if (scroller) {
      scroller.scrollTop = viewerStateRef.current.scrollTop;
      scrollRestorePendingRef.current = false;
      return;
    }
    if (wantsChange && viewerStateRef.current.scrollTop > 0) {
      // The library lays out the diff's height a few frames after it mounts;
      // a scroll set before that is clamped to nothing. Restore once the
      // travel exists, checking a few times, then give up quietly.
      let attempts = 0;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const restore = (): boolean => {
        const mounted = contentRef.current?.querySelector<HTMLElement>(".file-change-virtualizer");
        if (!mounted) return false;
        const target = viewerStateRef.current.scrollTop;
        if (mounted.scrollHeight - mounted.clientHeight >= target - 1 || attempts >= 40) {
          mounted.scrollTop = target;
          scrollRestorePendingRef.current = false;
          return true;
        }
        attempts += 1;
        timer = setTimeout(restore, 50);
        return false;
      };
      if (restore()) return;
      const observer = new MutationObserver(() => { if (restore()) observer.disconnect(); });
      observer.observe(content, { childList: true, subtree: true });
      return () => {
        observer.disconnect();
        if (timer) clearTimeout(timer);
      };
    }
    scrollRestorePendingRef.current = false;
  }, [
    data?.content,
    data?.truncated,
    displayMode,
    effectiveDisplayMode,
    error,
    gitDiffResolved,
    hasGitDiff,
    isBinary,
    isDeletedDiff,
    loading,
    requestedInitialDisplayMode,
    wantsChange,
    hasChangeView,
    change.loading,
    targetLines,
    targetLineLoaded,
  ]);

  // Keep requesting pages while the range is incomplete, independently of finding its start.
  useEffect(() => {
    if (targetLineLoaded || error || !scrollRestorePendingRef.current || loading || loadingMore
      || !data?.truncated || effectiveDisplayMode !== "source" || isBinary || !diskViewActive) return;
    setLoadingMore(true);
    void fetchContent(filePath, data.nextOffset).finally(() => setLoadingMore(false));
  }, [data, error, fetchContent, filePath, loading, loadingMore, targetLineLoaded, effectiveDisplayMode, isBinary, diskViewActive]);

  // A disk view whose content has not been asked for yet (the reader just
  // left the turn's change, whose disk requests were never made): the pane
  // says it is loading — it never renders a metadata line that assumes a
  // file it has not read.
  const diskContentPending = diskViewActive && !data && !error && !sourceFailed;
  if (diskContentPending || (loading && !hasChangeView) || (requestedInitialDisplayMode === "diff" && gitDiffLoading && !data) || (wantsChange && change.loading && change.detail === null && change.error === null)) {
    return (
      <div className="file-viewer-loading" role="status" style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-muted)", fontSize: "var(--fs-body)" }}>
        {t("i18n.loading")}
      </div>
    );
  }

  if (error && !isDeletedDiff && !hasChangeView && !changeIntent) {
    return (
      <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--danger)", fontSize: "var(--fs-body)" }}>
        {describeFileError(error, t)}
      </div>
    );
  }

  if (!data && !isDeletedDiff && !hasChangeView && !changeIntent) return null;

  const markdownDirectory = getFileDirectory(filePath);
  const lines = sourceLines;
  const displayModes: DisplayMode[] = [
    ...(changeIntent ? ["change" as const] : []),
    ...(isDeletedDiff ? [] : ["source" as const]),
    ...(hasPreview ? ["preview" as const] : []),
    ...(hasGitDiff ? ["diff" as const] : []),
  ];
  if (displayModes.length === 0) displayModes.push(isDeletedDiff ? "diff" : "source");
  const changeLabel = change.detail
    ? `${t(CHANGE_STATUS_KEYS[change.detail.status])} · +${change.detail.added} −${change.detail.removed}`
    : undefined;
  // In the change view the disk is never asked for, so its facts (language,
  // line count, size) are not there to state: the turn's change is what the
  // metadata line is about, and while its answer is missing or refused the
  // line names the history — never a file it has not read.
  const metadata = effectiveDisplayMode === "change" && changeLabel
    ? changeLabel
    : sourceFailed
      ? describeFileError(error!, t)
      : isDeletedDiff
        ? t("files.deleted")
        : isBinary
          ? `${t("files.binary")} · ${formatSize(data!.size)}`
          : data
            ? `${language} · ${lines.length} lines · ${formatSize(data!.size)}`
            : t("fileChange.history");

  return (
    <div className="file-viewer-shell" style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden", position: "relative" }}>
      <div
        className="file-viewer-toolbar"
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "5px 12px",
          borderBottom: "var(--hairline) solid var(--border)",
          fontSize: "var(--fs-micro)",
          color: "var(--text-dim)",
          background: "var(--bg)",
          flexShrink: 0,
        }}
      >
        <span className="file-viewer-path" style={{ fontFamily: "var(--font-mono)" }} title={filePath}>
          {getRelativeFilePath(filePath, cwd)}
        </span>

        <span className="file-viewer-meta" title={metadata}>{metadata}</span>
        {!isDeletedDiff && (
          <span
            title={watching ? t("i18n.liveSync") : t("i18n.notWatching")}
            aria-label={watching ? t("i18n.liveSync") : t("i18n.notWatching")}
            className="file-viewer-live-indicator"
            style={{
              background: watching ? "var(--success)" : "var(--border)",
              boxShadow: watching ? "0 0 4px var(--success)" : "none",
            }}
          />
        )}

        <div className="file-viewer-controls">
          {displayModes.length > 1 && (
            <div className="file-viewer-mode-switch" aria-label={t("i18n.fileViewMode")}>
              {displayModes.map((mode) => {
                const active = effectiveDisplayMode === mode;
                return (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => updateDisplayMode(mode)}
                    title={mode === "diff" ? t("i18n.compareHead") : mode === "change" ? t("fileChange.modeTitle") : undefined}
                    aria-pressed={active}
                    className="file-viewer-mode-button"
                  >
                    {t(DISPLAY_MODE_LABEL_KEYS[mode])}
                  </button>
                );
              })}
            </div>
          )}

          <div className="file-viewer-actions">
            {isHtml && effectiveDisplayMode === "preview" && htmlHasScripts && (
              <button
                type="button"
                onClick={() => setHtmlScriptsEnabled((enabled) => !enabled)}
                title={t(htmlScriptsEnabled ? "files.htmlScriptsOnTitle" : "files.htmlScriptsOffTitle")}
                aria-pressed={htmlScriptsEnabled}
                className="file-viewer-mode-button"
                style={{
                  background: htmlScriptsEnabled ? "var(--bg-selected)" : "transparent",
                  color: htmlScriptsEnabled ? "var(--text)" : "var(--text-muted)",
                }}
              >
                {t("files.htmlRunScripts")}
              </button>
            )}
            {(effectiveDisplayMode === "change" || effectiveDisplayMode === "diff") && !isMobile && (
              <div className="file-viewer-mode-switch" aria-label={t("fileChange.layout")}>
                {(["unified", "split"] as const).map((style) => (
                  <button
                    key={style}
                    type="button"
                    onClick={() => setPanelDiffStyle(style)}
                    title={style === "unified" ? t("fileChange.layoutUnified") : t("fileChange.layoutSplit")}
                    aria-label={style === "unified" ? t("fileChange.layoutUnified") : t("fileChange.layoutSplit")}
                    aria-pressed={diffStyle === style}
                    className="file-viewer-mode-button"
                  >
                    {style === "unified" ? t("fileChange.layoutUnified") : t("fileChange.layoutSplit")}
                  </button>
                ))}
              </div>
            )}
            {(onAtMention || onMentionLines) && (
              <button
                type="button"
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => {
                  // Mention selected lines when a range is active (and line
                  // mention is wired up); otherwise fall back to a whole-file
                  // @mention. Same button, behavior follows the selection.
                  if (selectedLineRange && onMentionLines) {
                    mentionLineRange(selectedLineRange);
                  } else {
                    onAtMention?.(getRelativeFilePath(filePath, cwd), false);
                  }
                }}
                title={
                  selectedLineRange && onMentionLines
                    ? `${t("i18n.mentionSelectedLines")} (L${selectedLineRange.startLine}${selectedLineRange.startLine !== selectedLineRange.endLine ? `-L${selectedLineRange.endLine}` : ""})`
                    : t("files.insertPath")
                }
                aria-label={t("files.mention")}
                disabled={!onAtMention && !onMentionLines}
                className="file-viewer-icon-button"
              >
                <MentionIcon />
              </button>
            )}
            {(effectiveDisplayMode === "source" || effectiveDisplayMode === "diff" || effectiveDisplayMode === "change") && !isBinary && (
              <>
                <button
                  type="button"
                  onClick={toggleWrapLines}
                  title={wrapLines ? t("i18n.disableWrap") : t("i18n.enableWrap")}
                  aria-label={wrapLines ? t("i18n.disableWrap") : t("i18n.enableWrap")}
                  aria-pressed={wrapLines}
                  className="file-viewer-icon-button"
                  style={{
                    background: wrapLines ? "var(--bg-selected)" : "transparent",
                    color: wrapLines ? "var(--text)" : "var(--text-muted)",
                  }}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M3 6h18" />
                    <path d="M3 12h15a3 3 0 1 1 0 6h-4" />
                    <path d="m16 16-2 2 2 2" />
                    <path d="M3 18h7" />
                  </svg>
                </button>
              </>
            )}
          </div>

          {!isDeletedDiff && <DownloadLink filePath={filePath} sourceSessionId={sourceSessionId} />}
        </div>
      </div>

      {data?.truncated && (
        <div
          className="file-viewer-load-more"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 10,
            padding: "5px 8px",
            border: "var(--hairline) solid var(--border)",
            borderRadius: "var(--radius-sm)",
            color: "var(--text-dim)",
            fontSize: "var(--fs-micro)",
          }}
        >
          <span>{formatSize(data.nextOffset)} / {formatSize(data.size)}</span>
          <button
            type="button"
            className="file-viewer-mode-button"
            disabled={loadingMore}
            onClick={() => {
              setLoadingMore(true);
              void fetchContent(filePath, data.nextOffset).finally(() => setLoadingMore(false));
            }}
          >
            {loadingMore ? t("i18n.loading") : t("i18n.loadMore")}
          </button>
        </div>
      )}

      {/* Explicit scrolling/selection while target pages load cancels the line jump;
          programmatic layout/scroll events do not take ownership from it. */}
      <div
        ref={contentRef}
        className="file-viewer-content"
        onWheelCapture={() => { if (targetLines) scrollRestorePendingRef.current = false; }}
        onTouchMoveCapture={() => { if (targetLines) scrollRestorePendingRef.current = false; }}
        onPointerDownCapture={() => { if (targetLines) scrollRestorePendingRef.current = false; }}
        onScrollCapture={(event) => {
          // The pane itself, or the diff's virtualizer inside it, whichever scrolled.
          const target = event.target;
          if (!(target instanceof HTMLElement)) return;
          viewerStateRef.current.scrollTop = target.scrollTop;
          viewerStateRef.current.scrollLeft = target.scrollLeft;
          emitScrollState();
        }}
        style={{ flex: 1, overflow: "auto", background: "var(--bg)", paddingBottom: data?.truncated ? 48 : undefined }}
      >
        {sourceFailed && effectiveDisplayMode === "source" ? (
          <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--danger)", fontSize: "var(--fs-body)" }}>
            {describeFileError(error!, t)}
          </div>
        ) : effectiveDisplayMode === "change" && changeIntent ? (
          <ChangeBody
            change={change}
            filePath={filePath}
            diffStyle={diffStyle}
            theme={theme}
            wrap={wrapLines}
            onOpenCurrent={onOpenFile ? (path) => onOpenFile(path, undefined, { modeHint: "preview" }) : undefined}
            t={t}
          />
        ) : effectiveDisplayMode === "diff" && diffInput ? (
          <FileChangeDiff input={diffInput} diffStyle={diffStyle} theme={theme} wrap={wrapLines} disableFileHeader className="file-diff-view" />
        ) : isHtml && effectiveDisplayMode === "preview" ? (
          htmlScriptsEnabled && htmlHasScripts ? (
            <iframe
              key="html-preview-scripts"
              srcDoc={htmlScriptPreview}
              sandbox="allow-scripts"
              style={{ width: "100%", height: "100%", border: "none", background: "var(--bg)" }}
              title={t("i18n.htmlPreview")}
            />
          ) : (
            <iframe
              key={htmlPreviewUrl}
              src={htmlPreviewUrl}
              sandbox="allow-same-origin"
              style={{ width: "100%", height: "100%", border: "none", background: "var(--bg)" }}
              title={t("i18n.htmlPreview")}
            />
          )
        ) : isMarkdown && effectiveDisplayMode === "preview" ? (
          <div
            className="markdown-body markdown-file-preview"
            style={{ padding: "24px 32px" }}
          >
            {frontmatter?.data && <FrontmatterCard data={frontmatter.data} />}
            <ReactMarkdown
              remarkPlugins={markdownPreviewRemarkPlugins}
              rehypePlugins={markdownPreviewRehypePlugins}
              urlTransform={onOpenFile ? markdownUrlTransform : undefined}
              components={{
                code({ className, children, ...props }) {
                  const lang = className?.replace("language-", "").toLowerCase() ?? "";
                  const raw = String(children);
                  const isBlock = className?.includes("language-") || raw.includes("\n");
                  if (isBlock) {
                    if (lang === "mermaid") {
                      return <MermaidBlock code={raw.replace(/\n$/, "")} defaultPreview />;
                    }
                    return <CodeBlock code={raw.replace(/\n$/, "")} lang={lang} />;
                  }
                  return (
                    <code className={className} {...props}>
                      {children}
                    </code>
                  );
                },
                pre({ children }) {
                  // Render the code block directly — CodeBlock provides its own wrapping.
                  // For non-mermaid blocks, pass through to default pre rendering.
                  return <>{children}</>;
                },
                a({ href, children, ...props }) {
                  delete props.node;
                  const linkedFile = onOpenFile
                    ? resolveLocalFileLink(href, markdownDirectory, cwd ?? markdownDirectory)
                    : null;
                  if (!linkedFile || !onOpenFile) {
                    return <a href={href} {...props}>{children}</a>;
                  }

                  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
                    if (!shouldOpenLocalFileInApp(event)) return;
                    event.preventDefault();
                    onOpenFile(linkedFile.path, linkedFile.target);
                  };

                  return <a href={href} {...props} onClick={handleClick}>{children}</a>;
                },
                img({ src, alt, ...props }) {
                  delete props.node;
                  const imagePath = typeof src === "string"
                    ? resolveLocalFileHref(src, markdownDirectory, cwd ?? markdownDirectory)
                    : null;
                  const imageSrc = imagePath
                    ? getFileApiUrl(imagePath, "read", sourceSessionId)
                    : src;
                  // Dynamic local paths are served directly by the file API.
                  // eslint-disable-next-line @next/next/no-img-element
                  return <img src={imageSrc} alt={alt ?? ""} loading="lazy" {...props} />;
                },
              }}
            >
              {markdownPreview}
            </ReactMarkdown>
          </div>
        ) : isDelimitedTable && effectiveDisplayMode === "preview" ? (
          <DelimitedTable
            content={viewerContent}
            filePath={filePath}
            complete={!data?.truncated}
            scrollRef={contentRef}
          />
        ) : isBinary ? (
          // Decoded bytes are noise; opening a file never downloads it on its own (#1401).
          <div className="file-viewer-binary">
            <span>{t("files.binaryNoPreview")}</span>
            <a
              href={getFileApiUrl(filePath, "download", sourceSessionId)}
              download={getFileName(filePath)}
              className="file-viewer-mode-button file-viewer-binary-download"
            >
              {t("files.download")}
            </a>
          </div>
        ) : useLightweightSource ? (
          <div
            className="file-source-view is-lightweight"
            style={{
              width: wrapLines ? "100%" : "max-content",
              minWidth: "100%",
              minHeight: "100%",
              background: "var(--bg)",
              ...FILE_CODE_STYLE,
            }}
          >
            {lightweightSourceLines}
          </div>
        ) : (
          highlightedSource
        )}
      </div>
    </div>
  );
}
