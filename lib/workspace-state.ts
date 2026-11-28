import { getInitialNavigation, type InitialNavigation } from "./initial-navigation.ts";
import type { FileChangeIntent, FileViewerDisplayMode, FileViewerState } from "./file-viewer-state.ts";

export type PersistedFileTab = {
  filePath: string;
  label: string;
  sourceSessionId?: string | null;
  initialDisplayMode?: FileViewerDisplayMode;
  /**
   * The reader's current view of the file (mode, wrap, scroll): restored on a
   * cold start as it was left. Only display state — no file content.
   */
  viewerState?: FileViewerState;
  /** Only references (session, turn anchor): the snapshots are re-read, never stored here. */
  changeIntent?: FileChangeIntent;
};

export type PersistedWorkspace = {
  sessionId: string | null;
  cwd: string | null;
  fileTabs: PersistedFileTab[];
  activeFileTabId: string | null;
  rightPanelOpen: boolean;
};

/**
 * URL params win. Otherwise fall back to the last session the user had open so
 * desktop cold starts reopen the previous chat instead of Get Started / a blank
 * new session.
 */
export function resolveInitialNavigation(
  searchParams: Pick<URLSearchParams, "get">,
  workspace: PersistedWorkspace | null,
): InitialNavigation {
  const fromUrl = getInitialNavigation(searchParams);
  if (fromUrl.sessionId || fromUrl.requestedCwd) return fromUrl;
  if (workspace?.sessionId) {
    return { requestedCwd: null, sessionId: workspace.sessionId, sidebarCollapsed: false };
  }
  return fromUrl;
}

export function workspaceFileTabsMatchContext(
  workspace: PersistedWorkspace | null,
  sessionId: string | null,
  cwd: string | null,
): boolean {
  if (!workspace?.fileTabs?.length) return false;
  if (workspace.sessionId && sessionId && workspace.sessionId === sessionId) return true;
  if (workspace.cwd && cwd && workspace.cwd === cwd) return true;
  return false;
}
