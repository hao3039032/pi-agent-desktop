"use client";

import { useEffect, useState, type CSSProperties, type ComponentProps } from "react";
import { useI18n } from "@/hooks/useI18n";
import { LazyModuleFailure } from "./LazyModuleFailure";
import type { ChangedFilesTree as ChangedFilesTreeComponent } from "./ChangedFilesTree";

type Tree = typeof ChangedFilesTreeComponent;
let loadedTree: Tree | undefined;
let loadingTree: Promise<Tree> | undefined;

/**
 * Loads the changed-files tree renderer — and with it @pierre/trees — only
 * when the changes view is about to be a folder tree. The ordinary project
 * directory tree never waits for it and its chunk never enters the app's
 * entry graph. Deduplicated (one load per page), retried by the next call
 * after a failure. Preload on pointer or focus intent so the toggle does
 * not pay for the download. The chunk is asked for with a high fetch
 * priority (webpack's; Turbopack has no such knob): a dynamically inserted
 * script without one is scheduled at the browser's lowest priority, which
 * parked the diff chain's scripts for ~15 s while the page's event streams
 * held the connections open.
 */
export function preloadChangedFilesTree(): Promise<Tree> {
  return loadingTree ??= import(/* webpackFetchPriority: "high" */ "./ChangedFilesTree").then(
    (module) => (loadedTree = module.ChangedFilesTree),
    (error: unknown) => {
      loadingTree = undefined;
      throw error;
    },
  );
}

/**
 * The tree, or a skeleton of the tree's own height while its module loads.
 * A saved tree preference makes the first render already be tree mode: the
 * reader sees the tree's rows arriving, never a blank panel. A failed load
 * is said in the panel with a retry, never thrown.
 */
export function LazyChangedFilesTree(props: ComponentProps<Tree>) {
  const { t } = useI18n();
  const [Component, setComponent] = useState<Tree | undefined>(() => loadedTree);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (Component) return;
    if (loadedTree) {
      setComponent(() => loadedTree as Tree);
      return;
    }
    let cancelled = false;
    void preloadChangedFilesTree().then(
      (tree) => { if (!cancelled) setComponent(() => tree); },
      () => { if (!cancelled) setFailed(true); },
    );
    return () => { cancelled = true; };
  }, [Component, attempt]);

  if (Component) return <Component {...props} />;
  if (failed) {
    return <LazyModuleFailure onRetry={() => { setFailed(false); setAttempt((value) => value + 1); }} />;
  }
  // Same size as the tree itself: one row per change plus its scroll
  // allowance, at the row height the tree uses.
  const rows = Math.min(props.items.length + 4, 18);
  return (
    <div
      className="file-tree-loading changed-files-tree-skeleton"
      style={{ height: rows * 24 }}
      role="status"
      aria-label={t("files.loading")}
    >
      {[0, 1, 2, 3, 4].map((item) => (
        <span key={item} style={{ "--skeleton-width": `${58 + ((item * 23) % 34)}%` } as CSSProperties} />
      ))}
    </div>
  );
}
