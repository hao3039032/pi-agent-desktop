import type { FileLineRange } from "@/lib/file-links";
import type { FileChangeIntent, FileViewerState } from "@/lib/file-viewer-state";
import type { Tab } from "./TabBar";

interface OpenFileTabInput {
  fileName: string;
  filePath: string;
  modeHint?: "diff" | "source" | "preview";
  /** Open on a displayed turn's change (snapshots) instead of the file as it is now. */
  change?: FileChangeIntent;
  page?: number;
  lines?: FileLineRange;
  sourceSessionId?: string | null;
  tabId: string;
}

// A link to lines shows them in the source, whatever mode the tab was in.
function lineLinkViewerState(previous?: FileViewerState): FileViewerState {
  return {
    displayMode: "source",
    // An explicit wrap choice carries over; an unmade one stays unmade.
    wrapLines: previous?.wrapLines,
    scrollTop: 0,
    scrollLeft: 0,
  };
}

export function openFileTab(tabs: Tab[], input: OpenFileTabInput): Tab[] {
  const existing = tabs.find((tab) => tab.id === input.tabId);
  // A turn's change is the tab's default when the card asked for it; the
  // HEAD diff hint otherwise. The tab keeps its intent so the mode stays
  // reachable after a later plain open of the same file.
  const initialDisplayMode = input.change ? "change" : input.modeHint;
  if (!existing) {
    return [...tabs, {
      id: input.tabId,
      label: input.fileName,
      filePath: input.filePath,
      sourceSessionId: input.sourceSessionId,
      initialDisplayMode,
      page: input.page,
      changeIntent: input.change,
      lines: input.lines,
      viewerState: input.lines ? lineLinkViewerState() : initialDisplayMode ? {
        displayMode: initialDisplayMode,
        wrapLines: false,
        scrollTop: 0,
        scrollLeft: 0,
      } : undefined,
      viewerRevision: 0,
    }];
  }

  const sourceChanged = Boolean(
    input.sourceSessionId && existing.sourceSessionId !== input.sourceSessionId,
  );
  const sourceUnchanged = !sourceChanged;
  const pageChanged = existing.page !== input.page;
  // An explicit activation — the card's click (its change), or a menu's
  // "source"/"diff" — always moves the tab to that mode, even when the intent
  // is the same one the tab already holds: the reader asked for it now.
  // Every click on a line link goes to its lines again, even the same ones.
  if (sourceUnchanged && !input.modeHint && !input.change && !pageChanged && !input.lines) return tabs;

  return tabs.map((tab) => {
    if (tab.id !== input.tabId) return tab;
    const next: Tab = { ...tab };
    let bumpRevision = false;
    if (sourceChanged) {
      next.sourceSessionId = input.sourceSessionId;
      bumpRevision = true;
    }
    if (pageChanged) {
      next.page = input.page;
      bumpRevision = true;
    }
    if (input.change) {
      // The same file from another turn is another change; the same turn
      // asked for again is still an explicit activation.
      next.changeIntent = input.change;
    }
    if (input.change || input.modeHint) {
      const mode = input.change ? "change" : input.modeHint!;
      next.initialDisplayMode = mode;
      next.viewerState = {
        displayMode: mode,
        wrapLines: tab.viewerState?.wrapLines ?? false,
        scrollTop: 0,
        scrollLeft: 0,
      };
      bumpRevision = true;
    }
    if (input.lines) {
      next.lines = input.lines;
      next.viewerState = lineLinkViewerState(tab.viewerState);
      bumpRevision = true;
    }
    if (bumpRevision) next.viewerRevision = (tab.viewerRevision ?? 0) + 1;
    return next;
  });
}

export function saveFileViewerState(
  tabs: Tab[],
  tabId: string,
  viewerRevision: number,
  viewerState: FileViewerState,
): Tab[] {
  const index = tabs.findIndex((tab) => tab.id === tabId);
  if (index === -1 || (tabs[index].viewerRevision ?? 0) !== viewerRevision) return tabs;

  const next = [...tabs];
  // The viewer went to the link's lines on mount; from here on its own scroll
  // is the place to come back to.
  const tab: Tab = { ...next[index], viewerState };
  delete tab.lines;
  next[index] = tab;
  return next;
}
