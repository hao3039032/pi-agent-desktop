"use client";

// The @pierre/diffs mounting itself (loaded through FileChangeDiff). The
// library owns parsing, highlighting, hunk separators, line numbers, split
// and unified layouts, windowed rendering (its CodeView is its own
// virtualizer) and, through the handle it exposes, scrolling to a line or a
// change block; this file only maps the app's theme tokens onto its CSS
// variables, picks the layout, translates the few strings it renders, and
// derives the change blocks to navigate from the parsed hunks. No CSS reaches
// into its shadow root: everything goes through the variables it documents,
// and the fork's stylesheet styles only the host element's surroundings.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { DEFAULT_THEMES, getFiletypeFromFileName, getHighlighterIfLoaded, getThemes, i18n, parsePatchFiles, preloadHighlighter, type DiffsMessages, type FileDiffMetadata } from "@pierre/diffs";
import { CodeView, type CodeViewHandle, type CodeViewItem } from "@pierre/diffs/react";
import { useI18n } from "@/hooks/useI18n";
import type { FileChangeDiffProps } from "./FileChangeDiff";

const MESSAGES: Record<string, Partial<DiffsMessages>> = {
  "zh-CN": {
    unmodifiedLines: "{count, plural, other {# 行未改动}}",
    unknownUnmodifiedLines: "可能还有未改动的上下文",
    expandAll: "全部展开",
    expandLine: "展开",
    noNewlineAtEndOfFile: "文件末尾没有换行符",
  },
  "zh-TW": {
    unmodifiedLines: "{count, plural, other {# 行未變更}}",
    unknownUnmodifiedLines: "可能還有未變更的上下文",
    expandAll: "全部展開",
    expandLine: "展開",
    noNewlineAtEndOfFile: "檔案結尾沒有換行字元",
  },
};

/** The app's tokens as the library's documented variables: one palette in both themes. */
const HOST_VARIABLES: CSSProperties = {
  "--diffs-light-bg": "var(--bg)",
  "--diffs-dark-bg": "var(--bg)",
  "--diffs-light": "var(--text)",
  "--diffs-dark": "var(--text)",
  "--diffs-font-family": "var(--font-mono)",
  "--diffs-font-size": "var(--fs-body)",
  "--diffs-line-height": "1.6em",
  "--diffs-header-font-family": "var(--font-sans, inherit)",
} as CSSProperties;

/**
 * The library's shared syntax highlighter, through its public API. CodeView
 * renders nothing at all until it is loaded (its backend and themes are
 * lazily loaded modules: a few MB the first time, and under HTTP/1.1 with
 * the page's event streams open, each request can wait long for a connection),
 * so this view waits for it explicitly and says so, then mounts CodeView,
 * which finds it ready and renders at once. One attempt at a time per page;
 * a failed attempt is retried by the next call. `langs` are the languages
 * the diffs about to show need: the library's public preload resolves themes
 * and languages in parallel (one `Promise.all` inside `getSharedHighlighter`),
 * so naming them up front keeps the language load from serially following
 * the themes and the first render.
 */
let highlighterLoad: Promise<void> | null = null;
function loadHighlighter(langs: readonly string[]): Promise<void> {
  const themes = getThemes(DEFAULT_THEMES);
  const base = (highlighterLoad ??= preloadHighlighter({ themes, langs: [] }).catch((error: unknown) => {
    highlighterLoad = null;
    throw error;
  }));
  const extra = langs.filter((lang) => lang !== "text");
  if (extra.length === 0) return base;
  // Additional languages: the library's preload attaches them to the shared
  // instance (its theme resolver and attached-language maps deduplicate) while
  // the themes are already resolved and answer at once. A language's own
  // failure is said by the renderer when it asks for it, not here.
  return Promise.all([base, preloadHighlighter({ themes, langs: extra }).then(() => {}, () => {})]).then(() => {});
}

/** The languages of the files a diff will show, through the library's own extension map — the app never grows a second mapping. */
function languagesOf(paths: readonly string[]): string[] {
  return [...new Set(paths.map((path) => getFiletypeFromFileName(path)))];
}

let warmUp: Promise<boolean> | null = null;
/**
 * Starts loading the highlighter for the diffs a page will show — with the
 * languages of the files it was warmed for, in the same parallel load as the
 * themes. One attempt at a time; never rejects. Resolves `false` when the
 * attempt failed and forgets it, so the next call (a retry, or the
 * renderer's own load) asks again instead of inheriting a settled failure.
 */
export function warmUpFileChangeHighlighter(paths: readonly string[] = []): Promise<boolean> {
  return (warmUp ??= loadHighlighter(languagesOf(paths)).then(
    () => true,
    () => {
      warmUp = null;
      return false;
    },
  ));
}

/** Files named after the warm-up began: their languages join the shared highlighter's load; never rejects. */
export function warmUpFileChangeHighlighterLanguages(paths: readonly string[]): Promise<boolean> {
  return loadHighlighter(languagesOf(paths)).then(() => true, () => false);
}

type HighlighterState = { state: "ready" } | { state: "loading" } | { state: "failed"; error: unknown };

/** One place the reader can jump to: the first line a hunk changed on the new side (the old side when it only removed). */
export interface FileChangeBlock {
  /** The CodeView item the block is in. */
  id: string;
  lineNumber: number;
  side: "additions" | "deletions";
}

/** What the viewer needs from the library's public handle: windowed rendering plus navigation. */
export interface FileChangeNavigation {
  blocks: FileChangeBlock[];
  scrollToBlock(index: number): void;
  scrollToLine(lineNumber: number): void;
}

function blocksOf(items: CodeViewItem<undefined>[], diffStyle: "unified" | "split"): FileChangeBlock[] {
  const blocks: FileChangeBlock[] = [];
  for (const item of items) {
    if (item.type !== "diff") continue;
    for (const hunk of item.fileDiff.hunks) {
      const side: "additions" | "deletions" = hunk.additionLines > 0 || hunk.additionCount > 0 ? "additions" : "deletions";
      // In unified layout lines carry one numbering; the library accepts the side either way.
      void diffStyle;
      blocks.push({ id: item.id, lineNumber: side === "additions" ? Math.max(1, hunk.additionStart) : Math.max(1, hunk.deletionStart), side });
    }
  }
  return blocks;
}

export function FileChangeDiffImpl({ input, diffStyle, theme, wrap, disableFileHeader, virtualized, className, style, onReady, onScroll }: FileChangeDiffProps) {
  const { locale, t } = useI18n();
  const handleRef = useRef<CodeViewHandle<undefined, undefined> | null>(null);
  const onReadyRef = useRef(onReady);
  const onScrollRef = useRef(onScroll);
  onReadyRef.current = onReady;
  onScrollRef.current = onScroll;

  useEffect(() => {
    const messages = MESSAGES[locale];
    i18n.set(messages ? { locale, messages } : { locale: "en" });
  }, [locale]);

  // The items are the library's own model: a parsed snapshot diff is one
  // item; a patch is parsed into one item per file it touches.
  // Keyed on the input's parts, never on the prop object: the parent builds
  // that object inline, and a new identity per render would re-run the
  // publish effect below (and the parent's state update) without end.
  const fileDiff = input.kind === "diff" ? input.fileDiff : undefined;
  const patch = input.kind === "patch" ? input.patch : undefined;
  const items = useMemo<CodeViewItem<undefined>[]>(() => {
    if (fileDiff) return [{ id: "diff", type: "diff", fileDiff }];
    let files: FileDiffMetadata[];
    try {
      files = parsePatchFiles(patch ?? "", { throwOnError: false }).flatMap((parsed) => parsed.files);
    } catch {
      files = [];
    }
    return files.map((fileDiff, index) => ({ id: `patch-${index}`, type: "diff" as const, fileDiff }));
  }, [fileDiff, patch]);
  const itemCount = items.length;

  // CodeView shows nothing until the library's highlighter is loaded: load
  // it first (once per page), say so meanwhile, and mount CodeView only when
  // it will render. A failure is said too, with a retry; never a blank pane.
  // The items' own file names name their languages, so they load in the same
  // parallel round as the themes instead of following the first render.
  const [attempt, setAttempt] = useState(0);
  const [highlighter, setHighlighter] = useState<HighlighterState>(() => (
    getHighlighterIfLoaded({ theme: DEFAULT_THEMES }) ? { state: "ready" } : { state: "loading" }
  ));
  const itemLanguages = useMemo(() => [...new Set(items.flatMap((item) => (item.type === "diff" ? (item.fileDiff.lang ? [item.fileDiff.lang] : [getFiletypeFromFileName(item.fileDiff.name)]) : [])))], [items]);
  useEffect(() => {
    if (getHighlighterIfLoaded({ theme: DEFAULT_THEMES })) {
      setHighlighter({ state: "ready" });
      return;
    }
    let cancelled = false;
    setHighlighter({ state: "loading" });
    loadHighlighter(itemLanguages).then(
      () => { if (!cancelled) setHighlighter({ state: "ready" }); },
      (error: unknown) => { if (!cancelled) setHighlighter({ state: "failed", error }); },
    );
    return () => { cancelled = true; };
  }, [attempt, itemLanguages]);

  const options = useMemo(() => ({
    theme: DEFAULT_THEMES,
    themeType: theme,
    diffStyle,
    overflow: wrap ? "wrap" as const : "scroll" as const,
    diffIndicators: "bars" as const,
    hunkSeparators: "line-info-basic" as const,
    lineDiffType: "word" as const,
    expandUnchanged: false,
    disableFileHeader: disableFileHeader ?? (itemCount === 1),
    disableBackground: false,
  }), [theme, diffStyle, wrap, disableFileHeader, itemCount]);

  // The handle exists once the CodeView mounted — after the highlighter is
  // ready, when the gate above held it back: publish the navigation the
  // viewer offers (change blocks from the hunks, line jumps).
  useLayoutEffect(() => {
    const handle = handleRef.current;
    if (!handle) return;
    const api: FileChangeNavigation = {
      blocks: blocksOf(items, diffStyle),
      scrollToBlock: (index) => {
        const blocks = blocksOf(items, diffStyle);
        const block = blocks[index];
        if (!block) return;
        handle.scrollTo({ type: "line", id: block.id, lineNumber: block.lineNumber, side: block.side, align: "start", offset: 24 });
      },
      scrollToLine: (lineNumber) => {
        handle.scrollTo({ type: "line", id: items[0]?.id ?? "diff", lineNumber: Math.max(1, lineNumber), align: "start", offset: 24 });
      },
    };
    onReadyRef.current?.(api);
  }, [items, diffStyle, highlighter.state]);

  const hostStyle = { ...HOST_VARIABLES, ...style };
  const layoutStyle: CSSProperties = virtualized
    ? { height: "100%", overflow: "auto", ...hostStyle }
    : { maxHeight: 560, overflowY: "auto", ...hostStyle };

  if (items.length === 0) return null;

  if (highlighter.state !== "ready") {
    // Same host box as the diff, so the viewer's layout does not jump: what the reader sees is a state, not an empty pane.
    return (
      <div className={`file-change-highlighter is-${highlighter.state}${className ? ` ${className}` : ""}`} style={layoutStyle} role={highlighter.state === "failed" ? "alert" : "status"}>
        {highlighter.state === "loading"
          ? <span className="file-change-highlighter-note">{t("fileChange.highlighterLoading")}</span>
          : (
            <>
              <span className="file-change-highlighter-note">{t("fileChange.highlighterFailed")}</span>
              <button type="button" className="file-viewer-mode-button" onClick={() => setAttempt((value) => value + 1)}>{t("fileChange.retry")}</button>
            </>
          )}
      </div>
    );
  }

  return (
    <CodeView
      ref={handleRef}
      items={items}
      options={options}
      className={className}
      style={layoutStyle}
      disableWorkerPool
      onScroll={(scrollTop) => onScrollRef.current?.(scrollTop)}
    />
  );
}
