"use client";

import { useEffect, useState, type ComponentProps } from "react";
import { useI18n } from "@/hooks/useI18n";
import { LazyModuleFailure } from "./LazyModuleFailure";
import type { FileViewer as FileViewerComponent } from "./FileViewer";

type Viewer = typeof FileViewerComponent;
let loadedViewer: Viewer | undefined;
let loadingViewer: Promise<Viewer> | undefined;

/**
 * Loads the file viewer (markdown, syntax highlighting, media, the change
 * view) with a high fetch priority: its chunk is what a reader just asked
 * for, and a dynamically inserted script without one is scheduled at the
 * browser's lowest priority, which parked each diff/highlighter script for
 * ~15 s while the page's event streams held the connections open. Dedup
 * (one load per page), prewarm through `preloadFileViewer()` on pointer or
 * focus intent, retried by the next call after a failure. The priority is
 * webpack's (the production build); Turbopack has no such knob.
 */
export function preloadFileViewer(): Promise<Viewer> {
  return loadingViewer ??= import(/* webpackFetchPriority: "high" */ "./FileViewer").then(
    (module) => (loadedViewer = module.FileViewer),
    (error: unknown) => {
      loadingViewer = undefined;
      throw error;
    },
  );
}

// next/dynamic creates its own React.lazy state even if import() was
// prewarmed (LazyTerminalPanel's comment): the first render still suspends
// and can incur React's fallback throttle. Render the cached component
// synchronously, publish it when loading finishes, and say the module is
// loading instead of leaving the panel blank — a file tab just opened. A
// failed load is said in the panel with a retry, never thrown.
export function LazyFileViewer(props: ComponentProps<Viewer>) {
  const { t } = useI18n();
  const [Component, setComponent] = useState<Viewer | undefined>(() => loadedViewer);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    if (Component) return;
    if (loadedViewer) {
      setComponent(() => loadedViewer as Viewer);
      return;
    }
    void preloadFileViewer().then(
      (viewer) => { if (!cancelled) setComponent(() => viewer); },
      () => { if (!cancelled) setFailed(true); },
    );
    return () => { cancelled = true; };
  }, [Component, attempt]);

  if (Component) return <Component {...props} />;
  if (failed) {
    return (
      <div className="file-viewer-module-loading">
        <div className="file-viewer-module-loading-toolbar" />
        <LazyModuleFailure style={{ flex: 1 }} onRetry={() => { setFailed(false); setAttempt((value) => value + 1); }} />
      </div>
    );
  }
  return (
    <div className="file-viewer-module-loading" role="status" aria-label={t("files.loading")}>
      <div className="file-viewer-module-loading-toolbar" />
      <div className="file-viewer-module-loading-note">{t("files.loading")}</div>
    </div>
  );
}
