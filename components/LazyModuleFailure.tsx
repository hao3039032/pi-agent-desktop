"use client";

import type { CSSProperties } from "react";
import { useI18n } from "@/hooks/useI18n";

/**
 * A lazily loaded module whose chunk failed to load (offline, a dev server
 * that restarted mid-request), said inside the surface that asked for it,
 * with a retry that asks again. Never thrown: nothing above these surfaces
 * catches a render error, so a thrown load failure would take the whole app
 * down with a panel's chunk.
 */
export function LazyModuleFailure({ className, style, onRetry }: {
  /** The box the module would have rendered in, so the retry sits where the content will be. */
  className?: string;
  style?: CSSProperties;
  /** Asks for the module again (the loader dropped its failed promise first). */
  onRetry: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className={className ? `lazy-module-failed ${className}` : "lazy-module-failed"} style={style} role="alert">
      <span>{t("files.moduleLoadFailed")}</span>
      <button type="button" onClick={onRetry}>{t("fileChange.retry")}</button>
    </div>
  );
}
