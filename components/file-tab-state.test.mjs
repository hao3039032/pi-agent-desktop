import assert from "node:assert/strict";
import test from "node:test";

import { openFileTab, saveFileViewerState } from "./file-tab-state.ts";

const tabA = {
  id: "file:/repo/a.ts",
  label: "a.ts",
  filePath: "/repo/a.ts",
  viewerRevision: 0,
  viewerState: {
    displayMode: "source",
    wrapLines: true,
    scrollTop: 240,
    scrollLeft: 16,
  },
};

const tabB = {
  id: "file:/repo/b.ts",
  label: "b.ts",
  filePath: "/repo/b.ts",
  viewerRevision: 0,
};

const openA = {
  fileName: "a.ts",
  filePath: "/repo/a.ts",
  tabId: "file:/repo/a.ts",
};

test("saving viewer state updates only the matching revision", () => {
  const tabs = [tabA, tabB];
  const nextState = { ...tabA.viewerState, scrollTop: 480 };
  const saved = saveFileViewerState(tabs, tabA.id, 0, nextState);

  assert.notStrictEqual(saved, tabs);
  assert.deepEqual(saved[0].viewerState, nextState);
  assert.strictEqual(saved[1], tabB);

  const stale = saveFileViewerState(saved, tabA.id, 9, tabA.viewerState);
  assert.strictEqual(stale, saved);
});

test("opening an existing tab normally preserves its state and revision", () => {
  const tabs = [tabA, tabB];
  assert.strictEqual(openFileTab(tabs, openA), tabs);
});

test("changing the source session remounts the viewer without losing its state", () => {
  const [next] = openFileTab([tabA], { ...openA, sourceSessionId: "session-2" });
  assert.equal(next.sourceSessionId, "session-2");
  assert.equal(next.viewerRevision, 1);
  assert.strictEqual(next.viewerState, tabA.viewerState);
});

test("opening from the same source session preserves the viewer revision", () => {
  const tab = { ...tabA, sourceSessionId: "session-1" };
  const tabs = [tab];
  assert.strictEqual(
    openFileTab(tabs, { ...openA, sourceSessionId: "session-1" }),
    tabs,
  );
});

test("changing source while forcing diff increments the revision once", () => {
  const [next] = openFileTab([tabA], {
    ...openA,
    sourceSessionId: "session-2",
    modeHint: "diff",
  });
  assert.equal(next.sourceSessionId, "session-2");
  assert.equal(next.viewerRevision, 1);
  assert.equal(next.viewerState.displayMode, "diff");
});

test("every explicit diff activation resets the mode and increments the revision", () => {
  const first = openFileTab([tabA, tabB], { ...openA, modeHint: "diff" });
  assert.equal(first[0].viewerRevision, 1);
  assert.deepEqual(first[0].viewerState, {
    displayMode: "diff",
    wrapLines: true,
    scrollTop: 0,
    scrollLeft: 0,
  });

  const returnedToSource = saveFileViewerState(first, tabA.id, 1, tabA.viewerState);
  const second = openFileTab(returnedToSource, { ...openA, modeHint: "diff" });
  assert.equal(second[0].viewerRevision, 2);
  assert.equal(second[0].viewerState.displayMode, "diff");
});

test("a remounted viewer ignores the previous revision's late cleanup", () => {
  const reopened = openFileTab([tabA], { ...openA, modeHint: "diff" });
  const stale = saveFileViewerState(reopened, tabA.id, 0, tabA.viewerState);
  assert.strictEqual(stale, reopened);
  assert.equal(stale[0].viewerState.displayMode, "diff");
});

test("a PDF page link remounts the viewer so the document jumps", () => {
  const [next] = openFileTab([tabA], { ...openA, page: 12 });
  assert.equal(next.page, 12);
  assert.equal(next.viewerRevision, 1);
  assert.strictEqual(next.viewerState, tabA.viewerState);
});

test("reopening the same PDF page keeps the viewer mounted", () => {
  const tabs = [{ ...tabA, page: 12 }];
  assert.strictEqual(openFileTab(tabs, { ...openA, page: 12 }), tabs);
});

test("opening another page of the same PDF increments the revision", () => {
  const [next] = openFileTab([{ ...tabA, page: 12 }], { ...openA, page: 13 });
  assert.equal(next.page, 13);
  assert.equal(next.viewerRevision, 1);
});

test("opening a PDF without a page fragment clears a previous jump", () => {
  const [next] = openFileTab([{ ...tabA, page: 12 }], openA);
  assert.equal(next.page, undefined);
  assert.equal(next.viewerRevision, 1);
});

const intent = { sessionId: "s1", anchorEntryId: "u1", leafId: "leaf-1" };
const base = { fileName: "a.txt", filePath: "/repo/a.txt", tabId: "file:/repo/a.txt" };

test("a change intent opens the tab on the change, and asking for the same turn again is still an explicit activation", () => {
  let tabs = openFileTab([], { ...base, change: intent });
  assert.equal(tabs[0].initialDisplayMode, "change");
  assert.equal(tabs[0].viewerState.displayMode, "change");
  assert.deepEqual(tabs[0].changeIntent, intent);
  // The reader switched to the source and scrolled; the state is saved as for any tab.
  tabs = saveFileViewerState(tabs, tabs[0].id, 0, { displayMode: "source", wrapLines: true, scrollTop: 300, scrollLeft: 0 });
  assert.equal(tabs[0].viewerState.displayMode, "source");
  // The same turn's row is clicked again: back to the change, from the top.
  tabs = openFileTab(tabs, { ...base, change: intent });
  assert.equal(tabs[0].viewerState.displayMode, "change", "an explicit activation moves the tab even when the intent is unchanged");
  assert.equal(tabs[0].viewerState.wrapLines, true, "the wrap choice survives");
  assert.equal(tabs[0].viewerState.scrollTop, 0);
  assert.equal(tabs[0].viewerRevision, 1);
  // Another turn of the same file is another change.
  tabs = openFileTab(tabs, { ...base, change: { ...intent, anchorEntryId: "u2" } });
  assert.equal(tabs[0].changeIntent.anchorEntryId, "u2");
  assert.equal(tabs[0].viewerState.displayMode, "change");
  // A plain open (browsing) keeps the current state and the intent.
  const before = tabs;
  assert.equal(openFileTab(tabs, { ...base }), before);
  assert.equal(before[0].changeIntent.anchorEntryId, "u2");
});

test("the menu's explicit source opens the source view while the tab keeps its change; a HEAD diff hint moves to the diff", () => {
  let tabs = openFileTab([], { ...base, change: intent });
  tabs = openFileTab(tabs, { ...base, modeHint: "source" });
  assert.equal(tabs[0].viewerState.displayMode, "source");
  assert.deepEqual(tabs[0].changeIntent, intent, "the change stays one switch away");
  tabs = openFileTab(tabs, { ...base, modeHint: "diff" });
  assert.equal(tabs[0].viewerState.displayMode, "diff");
  tabs = openFileTab(tabs, { ...base, change: intent });
  assert.equal(tabs[0].viewerState.displayMode, "change");
});

test("a line link opens a new tab in the source at its lines", () => {
  const [tab] = openFileTab([], { ...openA, lines: { start: 42, end: 42 } });
  assert.deepEqual(tab.lines, { start: 42, end: 42 });
  assert.deepEqual(tab.viewerState, { displayMode: "source", wrapLines: undefined, scrollTop: 0, scrollLeft: 0 });
});

test("a line link turns an open tab to its source and remounts it, even for the same lines", () => {
  const inDiff = { ...tabA, viewerState: { ...tabA.viewerState, displayMode: "diff" } };
  const [next] = openFileTab([inDiff], { ...openA, lines: { start: 10, end: 20 } });
  assert.deepEqual(next.lines, { start: 10, end: 20 });
  assert.equal(next.viewerRevision, 1);
  // The reader's wrap choice stays; the old scroll gives way to the lines.
  assert.deepEqual(next.viewerState, { displayMode: "source", wrapLines: true, scrollTop: 0, scrollLeft: 0 });

  const [again] = openFileTab([next], { ...openA, lines: { start: 10, end: 20 } });
  assert.equal(again.viewerRevision, 2);
});

test("the viewer's report drops the link's lines, so a remount restores its own scroll", () => {
  const opened = openFileTab([tabA], { ...openA, lines: { start: 42, end: 42 } });
  const reported = { ...opened[0].viewerState, scrollTop: 800 };
  const [saved] = saveFileViewerState(opened, tabA.id, 1, reported);
  assert.equal("lines" in saved, false);
  assert.deepEqual(saved.viewerState, reported);
});
