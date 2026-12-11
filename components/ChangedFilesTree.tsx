"use client";

// Fork-owned: the file panel's changed-files navigation, a @pierre/trees
// FileTree over ONE scope at a time — the working tree's changes against
// HEAD, or one displayed turn of the selected conversation — so a reader
// jumps to the right diff context and the two scopes never blend: a Git
// row opens the HEAD comparison, a turn's row opens that turn's change.
// Rows carry their Git status (Git scope) or the capture's net +/- (turn
// scope). The library is used through its public surface only: paths in,
// selection out, its documented CSS variables for the app's palette, its
// context-menu slot for the app's own menu. No row is moved or renamed
// here: that is not a file manager. Every action resolves the row's tree
// path back to the absolute path the item was given with; directories the
// library synthesizes are never opened as files.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { FileTree, useFileTree } from "@pierre/trees/react";
import type {
  ContextMenuOpenContext as FileTreeContextMenuOpenContext,
  ContextMenuItem as FileTreeContextMenuItem,
  FileTreeRowDecoration,
  GitStatusEntry,
} from "@pierre/trees";
import { getFileName, joinFilePath } from "@/lib/file-paths";
import type { GitFileStatusKind } from "@/lib/git-types";
import type { FileChangeIntent } from "@/lib/file-viewer-state";
import { resolveChangeStatsStatus } from "@/lib/file-changes/stats-status";
import type { TurnChangeSummary } from "@/lib/file-changes/types";
import { useI18n } from "@/hooks/useI18n";
import { useTheme } from "@/hooks/useTheme";
import { preloadFileChangeDiffHighlighter } from "./FileChangeDiff";
import { preloadFileViewer } from "./LazyFileViewer";

export interface ChangedFileItem {
  /** Absolute path, as the API reported it. */
  path: string;
  /** The working tree's status of this path; null when the scope is a turn. */
  status: GitFileStatusKind | null;
  /** The turn's change when this scope is that turn. */
  change?: TurnChangeSummary;
}

export interface OpenChangedFileOptions {
  modeHint?: "diff" | "source";
  change?: FileChangeIntent;
}

export interface ChangedFilesTreeProps {
  cwd: string;
  items: ChangedFileItem[];
  /** The turn the scope shows; rows open on it. Null for the Git scope. */
  intent: FileChangeIntent | null;
  onOpenFile: (filePath: string, fileName: string, options?: OpenChangedFileOptions) => void;
  onAtMention?: (relativePath: string, isDir: boolean) => void;
}

/** The app's Git status titles, shared with the flat rows. */
export const GIT_STATUS_KEYS: Record<GitFileStatusKind, string> = {
  modified: "files.modified",
  added: "files.added",
  deleted: "files.deleted",
  renamed: "files.renamed",
  untracked: "files.untracked",
  conflict: "files.conflict",
};

const GIT_TO_TREE_STATUS: Record<GitFileStatusKind, GitStatusEntry["status"]> = {
  modified: "modified",
  added: "added",
  deleted: "deleted",
  renamed: "renamed",
  untracked: "untracked",
  conflict: "modified",
};

/** The library's palette, filled from the app's tokens (both themes answer with their own values). */
const HOST_STYLE: CSSProperties = {
  "--trees-bg-override": "var(--bg)",
  "--trees-fg-override": "var(--text)",
  "--trees-fg-muted-override": "var(--text-dim)",
  "--trees-bg-muted-override": "var(--bg-hover)",
  "--trees-selected-bg-override": "var(--bg-selected)",
  "--trees-selected-fg-override": "var(--text)",
  "--trees-selected-focused-border-color-override": "var(--accent)",
  "--trees-accent-override": "var(--accent)",
  "--trees-border-color-override": "var(--border)",
  "--trees-border-radius-override": "var(--radius-xs)",
  "--trees-font-family-override": "var(--font-sans)",
  "--trees-font-size-override": "var(--fs-caption)",
  "--trees-focus-ring-color-override": "var(--accent)",
  "--trees-focus-ring-offset-override": "var(--bg)",
  "--trees-item-height": "24px",
} as CSSProperties;

/**
 * The tree's name for a path: project-relative with `/` separators inside
 * the cwd, the absolute path with `/` separators otherwise (a Windows or
 * UNC path reads the same here and in the set). The item keeps the original
 * absolute path; nothing is derived back from this string.
 */
export function toTreePath(cwd: string, absolute: string): string {
  const base = cwd.replace(/[\\/]+$/, "");
  const normalizedBase = base.replace(/\\/g, "/");
  const normalized = absolute.replace(/\\/g, "/");
  if (normalized === normalizedBase) return ".";
  if (normalized.startsWith(`${normalizedBase}/`)) return normalized.slice(normalizedBase.length + 1);
  return normalized;
}

/** Where a synthesized directory (not an item) lies: the cwd joined with its tree path. */
function directoryPath(cwd: string, treePath: string): string {
  const base = cwd.replace(/[\\/]+$/, "").replace(/\\/g, "/");
  const normalized = treePath.replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized.startsWith(`${base}/`) ? normalized : joinFilePath(base, normalized);
}

/** Project-relative display path for a mention or a menu title. */
function relativePath(cwd: string, absolute: string): string {
  const tree = toTreePath(cwd, absolute);
  return tree === absolute.replace(/\\/g, "/") ? absolute : tree;
}

function decorationFor(item: ChangedFileItem, t: ReturnType<typeof useI18n>["t"]): FileTreeRowDecoration | null {
  if (!item.change) return null;
  const { change } = item;
  const statsStatus = resolveChangeStatsStatus(change);
  const parts: string[] = [];
  if (statsStatus === "ready") {
    if ((change.added ?? 0) > 0) parts.push(`+${change.added}`);
    if ((change.removed ?? 0) > 0) parts.push(`−${change.removed}`);
  }
  const label = change.status === "unchanged" ? t("fileChange.status.unchanged")
    : change.status === "partial" ? t("fileChange.status.partial")
      : change.status === "post-only" ? t("fileChange.status.postOnly")
        : change.status === "unavailable" || change.status === "binary" || change.status === "oversize"
          ? t(`fileChange.status.${change.status}`)
          : statsStatus === "pending"
            ? t(`fileChange.status.${change.status}`)
            : "";
  if (parts.length === 0 && label) parts.push(label);
  const title = [t("changedFiles.turnChange"), ...change.flags.map((flag) => t(`fileChange.flag.${flag}`))].filter(Boolean).join(" · ");
  return parts.length > 0 ? { text: parts.join(" "), title } : { text: "·", title };
}

/** The app's menu in the library's context-menu slot: fixed, clamped to the viewport, Escape and outside click close it. */
function ChangedFileMenu({ absolute, isDirectory, context, inTurn, intent, onOpenFile, onAtMention, cwd, t }: {
  /** The absolute path the row stands for, resolved before the menu opened. */
  absolute: string;
  isDirectory: boolean;
  context: FileTreeContextMenuOpenContext;
  inTurn: boolean;
  intent: FileChangeIntent | null;
  onOpenFile: ChangedFilesTreeProps["onOpenFile"];
  onAtMention?: (relativePath: string, isDir: boolean) => void;
  cwd: string;
  t: ReturnType<typeof useI18n>["t"];
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  const relative = relativePath(cwd, absolute);

  useLayoutEffect(() => {
    const menu = ref.current;
    if (!menu) return;
    const rect = context.anchorRect;
    const width = menu.offsetWidth;
    const height = menu.offsetHeight;
    const margin = 8;
    // Beside the anchor, flipped to its left when it would leave the window, and kept inside on every side.
    const left = Math.max(margin, Math.min(rect.left - width, rect.right - width, window.innerWidth - width - margin));
    const below = rect.bottom + 4;
    const top = below + height > window.innerHeight - margin ? Math.max(margin, rect.top - height - 4) : below;
    setPosition({ top, left });
  }, [context.anchorRect]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        context.close();
      }
    };
    const onPointer = (event: PointerEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) context.close();
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onPointer, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onPointer, true);
    };
  }, [context]);

  const run = (action: () => void) => {
    context.close({ restoreFocus: false });
    action();
  };
  const name = getFileName(absolute);

  return (
    <div
      ref={ref}
      className="app-menu changed-files-menu"
      role="menu"
      aria-label={relative}
      data-menu-path={absolute}
      style={{ position: "fixed", top: position?.top ?? -9999, left: position?.left ?? -9999, zIndex: 1300, minWidth: 180 }}
    >
      {!isDirectory && inTurn && intent && (
        <button type="button" role="menuitem" onClick={() => run(() => onOpenFile(absolute, name, { change: intent }))}>
          {t("changedFiles.openTurnChange")}
        </button>
      )}
      {!isDirectory && (
        <button type="button" role="menuitem" onClick={() => run(() => onOpenFile(absolute, name, { modeHint: "diff" }))}>
          {t("changedFiles.compareHead")}
        </button>
      )}
      {!isDirectory && (
        <button type="button" role="menuitem" onClick={() => run(() => onOpenFile(absolute, name, { modeHint: "source" }))}>
          {t("changedFiles.openSource")}
        </button>
      )}
      {!isDirectory && onAtMention && (
        <button type="button" role="menuitem" onClick={() => run(() => onAtMention(relative, false))}>
          {t("files.mention")}
        </button>
      )}
      <button type="button" role="menuitem" onClick={() => run(() => void navigator.clipboard?.writeText(absolute))}>
        {t("changedFiles.copyPath")}
      </button>
    </div>
  );
}

export function ChangedFilesTree({ cwd, items, intent, onOpenFile, onAtMention }: ChangedFilesTreeProps) {
  const { t } = useI18n();
  const { theme } = useTheme();
  const paths = useMemo(() => items.map((item) => toTreePath(cwd, item.path)), [items, cwd]);
  // The key identifies the set without splitting on a character a name may contain.
  const pathsKey = useMemo(() => JSON.stringify(paths), [paths]);
  const byTreePath = useMemo(() => new Map(items.map((item, index) => [paths[index]!, item])), [items, paths]);
  // The model is created once; callbacks reach it through refs so a re-render
  // never hands it a stale closure.
  const selectionRef = useRef<(selected: readonly string[]) => void>(() => {});
  const decorationRef = useRef<(context: { item: FileTreeContextMenuItem }) => FileTreeRowDecoration | null>(() => null);
  const { model } = useFileTree({
    paths,
    flattenEmptyDirectories: false,
    initialExpansion: "open",
    search: false,
    itemHeight: 24,
    onSelectionChange: (selected) => selectionRef.current(selected),
    renderRowDecoration: (context) => decorationRef.current(context),
    // The menu surface is the React wrapper's `renderContextMenu` slot: the
    // options must sit in the model's baseline composition, which the wrapper
    // merges its own onOpen/onClose into. A later setComposition would drop
    // those and the slot would never open.
    composition: {
      contextMenu: { enabled: true, triggerMode: "both", buttonVisibility: "when-needed" },
    },
  });

  useEffect(() => {
    model.setLabels({
      searchPlaceholder: t("sidebar.searchFiles"),
      contextMenuTrigger: t("changedFiles.menuTrigger"),
      renameItem: (name) => name,
      gitStatusTitles: {
        modified: t(GIT_STATUS_KEYS.modified), added: t(GIT_STATUS_KEYS.added), deleted: t(GIT_STATUS_KEYS.deleted),
        renamed: t(GIT_STATUS_KEYS.renamed), untracked: t(GIT_STATUS_KEYS.untracked), ignored: t("files.hiddenIgnored"),
      },
      containsGitStatusTitle: t("files.containsChangedFiles"),
    });
  }, [model, t]);

  // The set is complete on every change: a coarse reset, keeping the focused row.
  useEffect(() => {
    const focused = model.getFocusedPath();
    model.resetPaths(paths);
    if (focused) model.focusNearestPath(focused);
  }, [model, pathsKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const gitStatus = useMemo(() => items.flatMap((item, index): GitStatusEntry[] => (
    item.status ? [{ path: paths[index]!, status: GIT_TO_TREE_STATUS[item.status] }] : []
  )), [items, paths]);

  useEffect(() => {
    model.setGitStatus(gitStatus);
  }, [model, gitStatus]);

  decorationRef.current = ({ item }) => {
    const found = byTreePath.get(item.path);
    return found ? decorationFor(found, t) : null;
  };

  // One click, one open: the last path of the selection, resolved to the
  // absolute path it was given with. Only an item (a file of the scope) opens;
  // a folder the library folded the paths into toggles and nothing else.
  selectionRef.current = (selected) => {
    const last = selected.at(-1);
    if (!last) return;
    const found = byTreePath.get(last);
    if (!found) return;
    if (found.change && intent) onOpenFile(found.path, getFileName(found.path), { change: intent });
    else onOpenFile(found.path, getFileName(found.path), { modeHint: "diff" });
  };

  // A pointer over the tree is the reader about to open one of its rows: the
  // viewer's and the diff renderer's chunks start loading then, with the
  // languages of the files the tree names (a few, for the same round).
  const warmOpen = useCallback(() => {
    void preloadFileViewer().catch(() => {});
    void preloadFileChangeDiffHighlighter({ paths: items.slice(0, 8).map((item) => item.path) });
  }, [items]);

  if (paths.length === 0) return null;

  return (
    <FileTree
      className={`changed-files-tree is-${theme}`}
      model={model}
      style={{ ...HOST_STYLE, height: `${Math.min(items.length + 4, 18) * 24}px`, minHeight: 24 }}
      onPointerEnter={warmOpen}
      onTouchStart={warmOpen}
      renderContextMenu={(item, context) => {
        const found = byTreePath.get(item.path) ?? null;
        const absolute = found?.path ?? (item.kind === "directory" ? directoryPath(cwd, item.path) : item.path);
        return (
          <ChangedFileMenu
            absolute={absolute}
            isDirectory={!found}
            context={context}
            inTurn={Boolean(found?.change)}
            intent={intent}
            onOpenFile={onOpenFile}
            onAtMention={onAtMention}
            cwd={cwd}
            t={t}
          />
        );
      }}
    />
  );
}
