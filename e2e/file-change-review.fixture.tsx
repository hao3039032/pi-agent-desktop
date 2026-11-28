import React, { useCallback, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { parseDiffFromFile } from "@pierre/diffs";
import { I18nProvider } from "../hooks/useI18n";
import { MessageView } from "../components/MessageView";
import { FileViewer } from "../components/FileViewer";
import { preloadFileChangeDiffHighlighter } from "../components/FileChangeDiff";
import { TabBar, type Tab } from "../components/TabBar";
import { openFileTab, saveFileViewerState } from "../components/file-tab-state";
import { useDesktopWorkspaceTabs } from "../hooks/useDesktopWorkspaceTabs";
import { useSessionFileChanges } from "../hooks/useSessionFileChanges";
import { refreshSessionFileChanges } from "../lib/file-changes/client";
import { APP_PREF_KEYS, getPrefJson } from "../lib/app-prefs";
import type { FileChangeIntent } from "../lib/file-viewer-state";
import type { PersistedWorkspace } from "../lib/workspace-state";
import type { SessionChangeList, TurnChangeDetail } from "../lib/file-changes/types";

// Isolated review fixture: the real card, tab state, the real workspace
// persistence hook and viewer, with the file-changes API answered from a
// scripted two-turn session that can switch branches, and @pierre/diffs
// parsing the snapshot diff exactly as the server does. No session files,
// model calls or user data. A page reload is the cold start.

declare global {
  interface Window {
    __requests: string[];
    __tabs: () => Tab[];
    __branch: () => string;
    __switchBranch: () => void;
  }
}

const CWD = "/repo";
const A = `${CWD}/a.txt`;
const B = `${CWD}/b.txt`;
const C = `${CWD}/c.txt`;
const D = `${CWD}/d.txt`;
const E = `${CWD}/e.txt`;
const BIG = `${CWD}/big.txt`;
const HUNG = `${CWD}/hung.txt`;
const HANGS = `${CWD}/hangs.txt`;
const LOGO = `${CWD}/logo.svg`;
const MANUAL = `${CWD}/manual.pdf`;
const TWO = `${CWD}/two.txt`;
const GONE = `${CWD}/gone.txt`;

let branch: "leaf-1" | "leaf-2" = "leaf-1";
declare global {
  interface Window {
    __hangAnswered?: boolean;
    /** The diff library and its syntax highlighter are loaded: a diff then mounts its renderer in the same commit as its detail, as in the real app after the cards warmed both up. */
    __diffWarm?: boolean;
  }
}
// The real app's cards warm the diff library and highlighter up (TurnWrittenFiles);
// the tests wait for it so a viewer opened afterwards is in the warmed state.
void preloadFileChangeDiffHighlighter().then(() => { window.__diffWarm = true; });
// The deadline is a module constant read at load: the fixture shortens it before the app code loads.
if (new URLSearchParams(location.search).get("shortDeadline")) {
  (window as unknown as { __PI_WEB_FILE_CHANGE_DEADLINE_MS__: number }).__PI_WEB_FILE_CHANGE_DEADLINE_MS__ = 150;
}
window.__branch = () => branch;
window.__switchBranch = () => { branch = branch === "leaf-1" ? "leaf-2" : "leaf-1"; refreshSessionFileChanges("s1"); };

const turnOne: SessionChangeList["turns"][number] = {
  anchorEntryId: "u1",
  flags: ["detection-by-stat"],
  changes: [
    { path: A, status: "modified", added: 3, removed: 1, flags: [], source: "captured" },
    { path: B, status: "modified", added: 1, removed: 0, flags: ["detected"], source: "captured" },
    { path: C, status: "partial", added: 1, removed: 1, flags: [], source: "legacy" },
    { path: D, status: "unavailable", added: 0, removed: 0, flags: ["interrupted"], source: "captured" },
  ],
};
const turnTwo: SessionChangeList["turns"][number] = {
  anchorEntryId: "u2",
  flags: [],
  changes: [
    { path: A, status: "modified", added: 1, removed: 1, flags: [], source: "captured" },
    { path: E, status: "added", added: 2, removed: 0, flags: [], source: "captured" },
  ],
};
// A delete-only turn: no write/edit call names the file, and the turn ends
// in its shell call without a text answer.
const turnThree: SessionChangeList["turns"][number] = {
  anchorEntryId: "u3",
  flags: [],
  changes: [
    { path: GONE, status: "deleted", added: 0, removed: 2, flags: [], source: "captured" },
  ],
};
const lists: Record<string, SessionChangeList> = {
  "leaf-1": { version: 1, source: "captured", branch: "ok", leafId: "leaf-1", turns: [turnOne, turnTwo, turnThree], store: {} },
  "leaf-2": { version: 1, source: "captured", branch: "ok", leafId: "leaf-2", turns: [turnOne], store: {} },
};

// Every line changes: a rendered diff of thousands of rows, where rendering
// only the rows near the viewport matters (collapsed context would hide it).
const bigBefore = Array.from({ length: 2000 }, (_, index) => `line ${index + 1}`).join("\n");
const bigAfter = Array.from({ length: 2000 }, (_, index) => `line ${index + 1} changed`).join("\n");

function detailFor(anchor: string, path: string): TurnChangeDetail | null {
  const turn = anchor === "u1" ? turnOne : anchor === "u2" ? turnTwo : anchor === "u3" ? turnThree : null;
  if (!turn) return null;
  if (path === A && anchor === "u1") {
    return {
      path, anchorEntryId: anchor, status: "modified", added: 3, removed: 1, flags: [], turnFlags: ["detection-by-stat"], source: "captured",
      steps: [{ toolName: "edit", toolCallId: "c1", kind: "tool", duringToolName: null, assistantEntryId: "a1", resultEntryId: "r1", time: 1 }],
      fileDiff: parseDiffFromFile({ name: "a.txt", contents: "one\ntwo\nthree\nfour\n" }, { name: "a.txt", contents: "one\nTWO\nthree\nfour\nfive\nsix\n" }),
      before: { name: "a.txt", contents: "one\ntwo\nthree\nfour\n" },
      after: { name: "a.txt" },
      afterText: "one\nTWO\nthree\nfour\nfive\nsix\n",
    };
  }
  if (path === A && anchor === "u2") {
    return {
      path, anchorEntryId: anchor, status: "modified", added: 1, removed: 1, flags: [], turnFlags: [], source: "captured",
      steps: [{ toolName: "edit", toolCallId: "c9", kind: "tool", duringToolName: null, assistantEntryId: "a9", resultEntryId: "r9", time: 9 }],
      fileDiff: parseDiffFromFile({ name: "a.txt", contents: "one\nTWO\nthree\nfour\nfive\nsix\n" }, { name: "a.txt", contents: "one\nTWO!\nthree\nfour\nfive\nsix\n" }),
      before: { name: "a.txt", contents: "one\nTWO\nthree\nfour\nfive\nsix\n" },
      after: { name: "a.txt" },
      afterText: "one\nTWO!\nthree\nfour\nfive\nsix\n",
    };
  }
  if (path === B) {
    return {
      path, anchorEntryId: anchor, status: "modified", added: 1, removed: 0, flags: ["detected"], turnFlags: ["detection-by-stat"], source: "captured",
      steps: [{ toolName: "bash", toolCallId: "c2", kind: "detected", duringToolName: "bash", assistantEntryId: "a2", resultEntryId: "r2", time: 2 }],
      fileDiff: parseDiffFromFile({ name: "b.txt", contents: "x\n" }, { name: "b.txt", contents: "x\ny\n" }),
      before: { name: "b.txt", contents: "x\n" }, after: { name: "b.txt" }, afterText: "x\ny\n",
    };
  }
  if (path === C) {
    return { path, anchorEntryId: anchor, status: "partial", added: 1, removed: 1, flags: [], turnFlags: [], source: "legacy", steps: [], patch: "diff --git a/c.txt b/c.txt\n--- a/c.txt\n+++ b/c.txt\n@@ -1,3 +1,3 @@\n alpha\n-beta\n+BETA\n gamma\n" };
  }
  if (path === D) {
    return {
      path, anchorEntryId: anchor, status: "unavailable", added: 0, removed: 0, flags: ["interrupted"], turnFlags: [], source: "captured",
      steps: [{ toolName: "write", toolCallId: "c4", kind: "tool", interrupted: true, duringToolName: null, assistantEntryId: "a4", resultEntryId: null, time: 4 }],
      before: { name: "d.txt", contents: "the file before the interrupted call\n" },
    };
  }
  if (path === E) {
    return {
      path, anchorEntryId: anchor, status: "added", added: 2, removed: 0, flags: [], turnFlags: [], source: "captured",
      steps: [{ toolName: "write", toolCallId: "c8", kind: "tool", duringToolName: null, assistantEntryId: "a8", resultEntryId: "r8", time: 8 }],
      fileDiff: parseDiffFromFile(null, { name: "e.txt", contents: "new file\nsecond line\n" }),
      after: { name: "e.txt" }, afterText: "new file\nsecond line\n",
    };
  }
  if (path === BIG) {
    return {
      path, anchorEntryId: anchor, status: "modified", added: 2000, removed: 2000, flags: [], turnFlags: [], source: "captured",
      steps: [{ toolName: "edit", toolCallId: "c-big", kind: "tool", duringToolName: null, assistantEntryId: "a1", resultEntryId: "r1", time: 1 }],
      fileDiff: parseDiffFromFile({ name: "big.txt", contents: bigBefore }, { name: "big.txt", contents: bigAfter }),
      before: { name: "big.txt", contents: bigBefore }, after: { name: "big.txt" }, afterText: bigAfter,
      // 2000 removed + 2000 added lines.

    };
  }
  if (path === TWO) {
    const before = Array.from({ length: 60 }, (_, index) => `line ${index + 1}`).join("\n");
    const after = before.replace("line 3\n", "line 3 changed\n").replace("line 38\n", "line 38 changed\n");
    return {
      path, anchorEntryId: anchor, status: "modified", added: 2, removed: 2, flags: [], turnFlags: [], source: "captured",
      steps: [{ toolName: "edit", toolCallId: "c-two", kind: "tool", duringToolName: null, assistantEntryId: "a1", resultEntryId: "r1", time: 1 }],
      fileDiff: parseDiffFromFile({ name: "two.txt", contents: before }, { name: "two.txt", contents: after }),
      before: { name: "two.txt", contents: before }, after: { name: "two.txt" }, afterText: after,
    };
  }
  if (path === LOGO || path === MANUAL) {
    return {
      path, anchorEntryId: anchor, status: "modified", added: 1, removed: 1, flags: [], turnFlags: [], source: "captured",
      steps: [{ toolName: "edit", toolCallId: "c-m", kind: "tool", duringToolName: null, assistantEntryId: "a1", resultEntryId: "r1", time: 1 }],
      fileDiff: parseDiffFromFile({ name: path.endsWith(".svg") ? "logo.svg" : "manual.pdf", contents: "<root>\n  <v>1</v>\n</root>\n" }, { name: path.endsWith(".svg") ? "logo.svg" : "manual.pdf", contents: "<root>\n  <v>2</v>\n</root>\n" }),
      before: { name: "x", contents: "<root>\n  <v>1</v>\n</root>\n" }, after: { name: "x" }, afterText: "<root>\n  <v>2</v>\n</root>\n",
    };
  }
  if (path === GONE) {
    return {
      path, anchorEntryId: anchor, status: "deleted", added: 0, removed: 2, flags: [], turnFlags: [], source: "captured",
      steps: [{ toolName: "bash", toolCallId: "c-rm", kind: "detected", duringToolName: "bash", assistantEntryId: "a-rm", resultEntryId: "r-rm", time: 3 }],
      fileDiff: parseDiffFromFile({ name: "gone.txt", contents: "alpha\nbeta\n" }, { name: "gone.txt", contents: "" }),
      before: { name: "gone.txt", contents: "alpha\nbeta\n" }, after: { name: "gone.txt" }, afterText: "",
    };
  }
  if (path === HUNG || path === HANGS) {
    return {
      path, anchorEntryId: anchor, status: "modified", added: 1, removed: 1, flags: [], turnFlags: [], source: "captured",
      steps: [{ toolName: "edit", toolCallId: "c-h", kind: "tool", duringToolName: null, assistantEntryId: "a1", resultEntryId: "r1", time: 1 }],
      fileDiff: parseDiffFromFile({ name: "hung.txt", contents: "a\nb\n" }, { name: "hung.txt", contents: "a\nB\n" }),
      before: { name: "hung.txt", contents: "a\nb\n" }, after: { name: "hung.txt" }, afterText: "a\nB\n",
    };
  }
  return null;
}

const originalFetch = window.fetch.bind(window);
window.__requests = [];
window.fetch = (async (input: RequestInfo | URL, options?: RequestInit) => {
  const url = new URL(String(input), location.origin);
  window.__requests.push(url.pathname + url.search);
  const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
  if (url.pathname === "/api/sessions/s1/file-changes") {
    // The list follows the branch the conversation shows; an explicit leaf names another.
    const leaf = url.searchParams.get("leaf");
    return json(lists[leaf ?? branch] ?? { ...lists[branch], branch: "unknown-leaf", turns: [] });
  }
  if (url.pathname === "/api/sessions/s1/file-changes/detail") {
    const anchor = url.searchParams.get("anchor") ?? "";
    const leaf = url.searchParams.get("leaf");
    // The reviewer's case: the request answers only once its signal is aborted,
    // then rejects — a deadline must still surface as an error, not hang.
    const asked = url.searchParams.get("path") ?? "";
    if (asked.endsWith("/hangs.txt") && !window.__hangAnswered) {
      return new Promise<Response>((_, reject) => {
        options?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
      });
    }
    // A turn that is not on the branch the request names is not shown from another branch.
    if (leaf ? !lists[leaf]?.turns.some((turn) => turn.anchorEntryId === anchor) : !lists[branch].turns.some((turn) => turn.anchorEntryId === anchor)) {
      return json({ error: "No change recorded for this turn and path", code: leaf === "leaf-2" ? "branch-empty" : "not-recorded" }, 404);
    }
    const detail = detailFor(anchor, url.searchParams.get("path") ?? "");
    return detail ? json(detail) : json({ error: "No change recorded", code: "not-recorded" }, 404);
  }
  if (url.pathname === "/api/git/diff") return json({ supported: false });
  if (url.pathname.startsWith("/api/files/")) {
    const type = url.searchParams.get("type");
    const path = `/${decodeURIComponent(url.pathname.slice("/api/files/".length)).replace(/^\/+/, "")}`;
    if (type === "watch") return json({});
    if (path === D || path === GONE) return json({ error: "not found" }, 404);
    // The file as it is now, for the media preview: real bytes, not JSON.
    if (type === "read" && path === LOGO) return new Response('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="currentColor"/></svg>\n', { headers: { "Content-Type": "image/svg+xml" } });
    if (type === "read" && path === MANUAL) return new Response("%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 8 8]>>endobj\nxref\n0 4\n0000000000 65535 f \ntrailer<</Size 4/Root 1 0 R>>\nstartxref\n0\n%%EOF\n", { headers: { "Content-Type": "application/pdf" } });
    if (type === "meta" && (path === LOGO || path === MANUAL)) return json({ size: 64 });
    // The disk read that never answers: the change view must not wait for it.
    if (path === HUNG) return new Promise<Response>(() => {});
    if (type === "read") return json({ content: "current disk content\nline two\n", language: "text", size: 28, nextOffset: 0, truncated: false });
    return json({ size: 28 });
  }
  return originalFetch(input, options);
}) as typeof fetch;
window.EventSource = class { addEventListener() {} close() {} set onmessage(_: unknown) {} } as unknown as typeof EventSource;

function Fixture() {
  // The real persistence hook: tabs, the active tab and the panel are saved
  // to localStorage on every change and restored on a cold start (a reload).
  const [fileTabs, setFileTabs] = useState<Tab[]>([]);
  const [activeFileTabId, setActiveFileTabId] = useState<string | null>(null);
  const [rightPanelOpen, setRightPanelOpen] = useState(false);
  const persistedWorkspace = useMemo(() => getPrefJson<PersistedWorkspace>(APP_PREF_KEYS.workspace), []);
  useDesktopWorkspaceTabs({
    desktopMode: true, initialSessionRestored: true, persistedWorkspace,
    sessionId: "s1", cwd: CWD, showPlaceholder: false,
    fileTabs, activeFileTabId, rightPanelOpen, setFileTabs, setActiveFileTabId, setRightPanelOpen,
  });
  const sessionChanges = useSessionFileChanges("s1", 0);
  window.__tabs = () => fileTabs;

  const open = useCallback((filePath: string, change?: FileChangeIntent, modeHint?: "diff" | "source" | "preview") => {
    const fileName = filePath.split("/").pop() ?? filePath;
    setFileTabs((prev) => openFileTab(prev, { fileName, filePath, change, modeHint, sourceSessionId: "s1", tabId: `file:${filePath}` }));
    setActiveFileTabId(`file:${filePath}`);
    setRightPanelOpen(true);
  }, []);

  const leaf = sessionChanges?.list?.leafId ?? "leaf-1";
  const turnChanges = (anchor: string) => sessionChanges?.list?.turns.find((turn) => turn.anchorEntryId === anchor)?.changes;
  const active = fileTabs.find((tab) => tab.id === activeFileTabId) ?? null;
  return (
    <I18nProvider>
      <main style={{ display: "flex", flexDirection: "column", gap: 12, padding: 12, minHeight: "100vh", boxSizing: "border-box" }}>
        <nav aria-label="Test controls" style={{ display: "flex", gap: 12 }}>
          <button type="button" onClick={() => window.__switchBranch()}>switch branch</button>
          <button type="button" onClick={() => open(E, { sessionId: "s1", anchorEntryId: "u2", leafId: "leaf-2" })}>open stale intent</button>
          <button type="button" onClick={() => open(BIG, { sessionId: "s1", anchorEntryId: "u1", leafId: "leaf-1" })}>open big</button>
          <button type="button" onClick={() => open(HUNG, { sessionId: "s1", anchorEntryId: "u1", leafId: "leaf-1" })}>open hung</button>
          <button type="button" className="fixture-open-hangs" onClick={() => open(HANGS, { sessionId: "s1", anchorEntryId: "u1", leafId: "leaf-1" })}>open hangs</button>
          <button type="button" className="fixture-open-two" onClick={() => open(TWO, { sessionId: "s1", anchorEntryId: "u1", leafId: "leaf-1" })}>open two</button>
          <button type="button" className="fixture-open-svg" onClick={() => open(LOGO, { sessionId: "s1", anchorEntryId: "u1", leafId: "leaf-1" })}>open svg</button>
          <button type="button" className="fixture-open-pdf" onClick={() => open(MANUAL, { sessionId: "s1", anchorEntryId: "u1", leafId: "leaf-1" })}>open pdf</button>
          <span data-testid="branch">{branch}</span>
        </nav>
        {/* The production gate: the real MessageView of each turn's final assistant
            message, which decides whether a card shows at all. Turn one has a
            text answer; turns two and three end in their shell call with no
            text, as ChatWindow renders them (changesOnly). */}
        <section data-testid="chat" style={{ maxWidth: 560, display: "flex", flexDirection: "column", gap: 12 }}>
          <MessageView
            entryId="a-u1"
            message={{ role: "assistant", model: "m", provider: "p", content: [{ type: "text", text: "Updated a.txt and b.txt." }] }}
            writtenFiles={[{ filePath: A, added: 99, removed: 99 }]}
            turnChanges={turnChanges("u1")}
            sessionId="s1"
            turnAnchorEntryId="u1"
            turnLeafId={leaf}
            cwd={CWD}
            onOpenFile={(filePath) => open(filePath)}
            onOpenChange={(filePath, intent) => open(filePath, intent)}
          />
          {turnChanges("u2") && (
            <MessageView
              entryId="a-u2"
              changesOnly
              message={{ role: "assistant", model: "m", provider: "p", content: [{ type: "toolCall", toolCallId: "c9", toolName: "bash", input: { command: "sed -i s/x/y/ a.txt; echo hi > e.txt" } }] }}
              writtenFiles={[]}
              turnChanges={turnChanges("u2")}
              sessionId="s1"
              turnAnchorEntryId="u2"
              turnLeafId={leaf}
              cwd={CWD}
              onOpenFile={(filePath) => open(filePath)}
              onOpenChange={(filePath, intent) => open(filePath, intent)}
            />
          )}
          {turnChanges("u3") && (
            <MessageView
              entryId="a-u3"
              changesOnly
              message={{ role: "assistant", model: "m", provider: "p", content: [{ type: "toolCall", toolCallId: "c-rm", toolName: "bash", input: { command: "rm gone.txt" } }] }}
              writtenFiles={[]}
              turnChanges={turnChanges("u3")}
              sessionId="s1"
              turnAnchorEntryId="u3"
              turnLeafId={leaf}
              cwd={CWD}
              onOpenFile={(filePath) => open(filePath)}
              onOpenChange={(filePath, intent) => open(filePath, intent)}
            />
          )}
        </section>
        <TabBar tabs={fileTabs} activeTabId={activeFileTabId ?? ""} onSelectTab={setActiveFileTabId} onCloseTab={(id) => setFileTabs((prev) => prev.filter((tab) => tab.id !== id))} />
        <section data-testid="panel" style={{ height: 520, minHeight: 0, border: "1px solid var(--border)", display: "flex" }}>
          {active?.filePath && (
            <div style={{ flex: 1, minHeight: 0 }}>
              <FileViewer
                key={`${active.id}:${active.viewerRevision ?? 0}`}
                filePath={active.filePath}
                cwd={CWD}
                sourceSessionId={active.sourceSessionId}
                initialDisplayMode={active.initialDisplayMode}
                initialState={active.viewerState}
                changeIntent={active.changeIntent}
                watchEnabled={false}
                onOpenFile={(filePath, _page, options) => open(filePath, undefined, options?.modeHint)}
                onStateChange={(state) => setFileTabs((prev) => saveFileViewerState(prev, active.id, active.viewerRevision ?? 0, state))}
              />
            </div>
          )}
        </section>
      </main>
    </I18nProvider>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
