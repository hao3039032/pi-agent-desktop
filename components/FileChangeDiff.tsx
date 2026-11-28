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
let loaded: Impl | undefined;
let loading: Promise<Impl> | undefined;
/** The highlighter's load, started by the library's loader; what `preloadFileChangeDiffHighlighter` waits for. */
let highlighterWarm: Promise<void> | undefined;
let highlighterWarmOverall: Promise<void> | undefined;

/**
 * Loads the diff library and starts loading its syntax highlighter (a lazy
 * load of its own that the diff waits for); the first diff on a page pays
 * for it, later ones do not. Called before a diff is shown — a change card
 * on screen warms both up — so the diff renders when opened, not after a
 * blank wait.
 */
export function preloadFileChangeDiff(): Promise<Impl> {
  return loading ??= import("./FileChangeDiffImpl").then(
    (module) => {
      loaded = module.FileChangeDiffImpl;
      highlighterWarm ??= module.warmUpFileChangeHighlighter();
      return loaded;
    },
    (error: unknown) => {
      loading = undefined;
      throw error;
    },
  );
}

/** Resolves once the diff library and its syntax highlighter are loaded (both started here if needed); never rejects. */
export function preloadFileChangeDiffHighlighter(): Promise<void> {
  return (highlighterWarmOverall ??= preloadFileChangeDiff().then(() => highlighterWarm ?? undefined, () => {}));
}

export function FileChangeDiff(props: FileChangeDiffProps) {
  const [Component, setComponent] = useState<Impl | undefined>(() => loaded);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (Component) return;
    let cancelled = false;
    void preloadFileChangeDiff().then(
      (impl) => { if (!cancelled) setComponent(() => impl); },
      (reason: unknown) => { if (!cancelled) setError(reason); },
    );
    return () => { cancelled = true; };
  }, [Component]);

  if (error) throw error;
  return Component ? <Component {...props} /> : null;
}
