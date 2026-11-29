"use client";

// Fork-owned: the one place @pierre/diffs is mounted. Both diff surfaces —
// the chat's tool-call patches and the side panel's file change — render
// through it, so there is a single diff engine and renderer in the app and
// none of its own. The library (Shiki, its themes and languages) loads on
// first use, never with the first page: the implementation module is
// imported lazily and, once loaded, rendered synchronously like
// LazyTerminalPanel, to avoid next/dynamic's extra fallback throttle.

import { useEffect, useState, type CSSProperties } from "react";
import type { FileDiffMetadata } from "@pierre/diffs";
import { useI18n } from "@/hooks/useI18n";
import { LazyModuleFailure } from "./LazyModuleFailure";
import type { FileChangeNavigation } from "./FileChangeDiffImpl";

export type FileChangeDiffInput =
  /** A parsed diff: full before/after (expands), or hunks only (a patch). */
  | { kind: "diff"; fileDiff: FileDiffMetadata }
  /** A unified patch string, parsed by the library (hunks only). */
  | { kind: "patch"; patch: string };

export interface FileChangeDiffProps {
  input: FileChangeDiffInput;
  /** Unified is the default in the side panel; split is an option on wide layouts. */
  diffStyle: "unified" | "split";
  theme: "light" | "dark";
  wrap: boolean;
  /** Hide the library's file header where the surface names the file itself. */
  disableFileHeader?: boolean;
  /**
   * Fill the host (which must have a height) and scroll inside the library,
   * which renders only the rows near the viewport. Without it the view is a
   * box of at most 560px that scrolls the same way.
   */
  virtualized?: boolean;
  /** The library's handle, once mounted: change blocks and line jumps. */
  onReady?: (navigation: FileChangeNavigation) => void;
  /** The view scrolled (its own scrollTop). */
  onScroll?: (scrollTop: number) => void;
  className?: string;
  style?: CSSProperties;
}

type Impl = (props: FileChangeDiffProps) => React.JSX.Element | null;
type ImplModule = typeof import("./FileChangeDiffImpl");
let loaded: Impl | undefined;
let loadedModule: ImplModule | undefined;
let loading: Promise<ImplModule> | undefined;
/** Files named by intent triggers before the implementation loaded; their languages join the first highlighter load. */
const warmPaths = new Set<string>();
/** Load-chain phases marked once each on the browser timeline, for the loading e2e's staged timing; not every runtime has the API (tests render on the server). */
const markedPhases = new Set<string>();

function markLoadPhase(name: string) {
  if (markedPhases.has(name)) return;
  markedPhases.add(name);
  try { performance.mark(name); } catch { /* ignore */ }
}

/**
 * The library's highlighter (a lazy load of its own that the diff waits
 * for), one attempt at a time through the implementation's warm-up: the
 * library's public preload resolves its themes and the named languages in
 * parallel, so the first render does not wait for the languages one by one.
 * Resolves `true` when the highlighter is ready, `false` when the attempt
 * failed (which the warm-up forgets, so the next call asks again).
 */
function warmHighlighter(module: ImplModule, paths: readonly string[]): Promise<boolean> {
  return module.warmUpFileChangeHighlighter(paths).then((ready) => {
    markLoadPhase(ready ? "pi-web:diff:highlighter-ready" : "pi-web:diff:highlighter-failed");
    return ready;
  });
}

/**
 * Loads the diff library and starts loading its syntax highlighter (a lazy
 * load of its own that the diff waits for); the first diff on a page pays
 * for it, later ones do not. The chunk is fetched with a high priority: a
 * dynamically inserted script without one is scheduled at the browser's
 * lowest priority, which parked each diff/highlighter script for ~15 s while
 * the page's event streams held the connections open (webpack's knob; the
 * library's own inner imports get theirs from `next.config.ts`). Called
 * before a diff is shown — a reader's pointer or focus on a row that opens
 * one warms it up — so the diff renders when opened, not after a blank wait.
 */
export function preloadFileChangeDiff(): Promise<Impl> {
  return loadDiffModule().then((module) => module.FileChangeDiffImpl);
}

/** The implementation module, loaded once per page (the highlighter starts with it); a failed load is forgotten for the next call. */
function loadDiffModule(): Promise<ImplModule> {
  return loading ??= import(/* webpackFetchPriority: "high" */ "./FileChangeDiffImpl").then(
    (module) => {
      loaded = module.FileChangeDiffImpl;
      loadedModule = module;
      markLoadPhase("pi-web:diff:module-loaded");
      void warmHighlighter(module, [...warmPaths]);
      return module;
    },
    (error: unknown) => {
      loading = undefined;
      throw error;
    },
  );
}

/**
 * Resolves once the diff library is loaded and the highlighter's current
 * attempt has settled (both started here if needed); never rejects. `paths`
 * are the files a reader is about to open: their languages join the
 * highlighter's load in the same round — in parallel with the themes, inside
 * the library's public preload — instead of waiting for the first render to
 * ask for them one by one. A call after a failed attempt starts the next
 * attempt; nothing here remembers a failure as success.
 */
export function preloadFileChangeDiffHighlighter(options: { paths?: readonly string[] } = {}): Promise<void> {
  for (const path of options.paths ?? []) warmPaths.add(path);
  if (loadedModule && options.paths?.length) {
    void loadedModule.warmUpFileChangeHighlighterLanguages(options.paths);
  }
  return loadDiffModule().then(
    (module) => warmHighlighter(module, [...warmPaths]).then(() => {}),
    () => {},
  );
}

/** The diff's own host box (what the implementation sizes), so a failed module load says so where the diff will be, never a blank pane and never a thrown error. */
function failedBoxStyle({ virtualized, style }: FileChangeDiffProps): React.CSSProperties {
  return virtualized ? { height: "100%", overflow: "auto", ...style } : { maxHeight: 560, overflowY: "auto", ...style };
}

export function FileChangeDiff(props: FileChangeDiffProps) {
  const { t } = useI18n();
  const [Component, setComponent] = useState<Impl | undefined>(() => loaded);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (Component) return;
    if (loaded) {
      setComponent(() => loaded);
      return;
    }
    let cancelled = false;
    void preloadFileChangeDiff().then(
      (impl) => { if (!cancelled) setComponent(() => impl); },
      () => { if (!cancelled) setFailed(true); },
    );
    return () => { cancelled = true; };
  }, [Component, attempt]);

  if (Component) return <Component {...props} />;
  if (failed) {
    return (
      <LazyModuleFailure
        className={`file-change-highlighter is-failed${props.className ? ` ${props.className}` : ""}`}
        style={failedBoxStyle(props)}
        onRetry={() => { setFailed(false); setAttempt((value) => value + 1); }}
      />
    );
  }
  return (
    <div
      className={`file-change-highlighter is-loading${props.className ? ` ${props.className}` : ""}`}
      style={failedBoxStyle(props)}
      role="status"
      aria-label={t("fileChange.moduleLoading")}
    >
      <span className="file-change-highlighter-note">{t("fileChange.moduleLoading")}</span>
    </div>
  );
}
