import React from "react";
import { createRoot } from "react-dom/client";
import { I18nProvider } from "../hooks/useI18n";
import { FileExplorer } from "../components/FileExplorer";
import { ChangedFilesTree } from "../components/ChangedFilesTree";
import type { TurnChangeList } from "../lib/file-changes/types";
import type { ChangedFileItem, OpenChangedFileOptions } from "../components/ChangedFilesTree";

// Isolated fixture for the file panel's changed-files navigation and the
// project tree beside it: the real FileExplorer with scripted list, Git
// status and linked-folder answers. The changed-files section has two scopes
// shown one at a time — the working tree against HEAD, and one displayed
// turn of the conversation — never blended. A second tree instance takes
// Windows-style paths to pin the separator mapping. No session files, model
// calls or user data.

declare global {
  interface Window {
    __opened: Array<{ path: string; options: unknown }>;
    __lists: string[];
  }
}

const CWD = "/repo";
const turnChanges: TurnChangeList = {
  anchorEntryId: "u1",
  flags: [],
  changes: [
    { path: `${CWD}/src/app.ts`, status: "modified", added: 2, removed: 1, flags: [], source: "captured" },
    { path: `${CWD}/notes.md`, status: "added", added: 4, removed: 0, flags: ["detected"], source: "captured" },
    { path: `${CWD}/line\nbreak.txt`, status: "modified", added: 1, removed: 0, flags: [], source: "captured" },
  ],
};
const turnChangesState = { sessionId: "s1", leafId: "leaf-1", turns: [turnChanges] };

const WIN_CWD = "C:\\work\\repo";
const winItems: ChangedFileItem[] = [
  { path: "C:\\work\\repo\\src\\app.ts", status: "modified" },
  { path: "C:\\work\\repo\\readme.md", status: null },
];

const originalFetch = window.fetch.bind(window);
window.__opened = [];
window.__lists = [];
window.fetch = (async (input: RequestInfo | URL, options?: RequestInit) => {
  const url = new URL(String(input), location.origin);
  const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
  if (url.pathname === "/api/git/status") {
    return json({
      isGitRepository: true, repositoryRoot: CWD, additions: 2, deletions: 1,
      files: [
        { filePath: `${CWD}/src/app.ts`, status: "modified", code: "M", indexStatus: " ", worktreeStatus: "M" },
        { filePath: `${CWD}/docs/guide.md`, status: "untracked", code: "U", indexStatus: " ", worktreeStatus: "?" },
        { filePath: `${CWD}/gone.txt`, status: "deleted", code: "D", indexStatus: " ", worktreeStatus: "D" },
      ],
    });
  }
  if (url.pathname === "/api/files/type" && url.searchParams.get("type") === "allow-link") return json({ ok: true });
  if (url.pathname.startsWith("/api/files/")) {
    const dir = `/${decodeURIComponent(url.pathname.slice("/api/files/".length)).replace(/^\/+/, "")}`;
    window.__lists.push(dir);
    const entry = (name: string, isDir: boolean, extra: Record<string, unknown> = {}) => ({ name, isDir, size: isDir ? 0 : 12, modified: "2026-01-01T00:00:00Z", ...extra });
    if (dir === CWD) return json({ entries: [entry("src", true), entry("docs", true), entry("linked", true, { outsideLinkTarget: "/elsewhere/project" }), entry("README.md", false)] });
    if (dir === `${CWD}/src`) return json({ entries: [entry("app.ts", false), entry("deep", true)] });
    if (dir === `${CWD}/src/deep`) return json({ entries: [] });
    if (dir === `${CWD}/docs`) return json({ entries: [entry("guide.md", false)] });
    return json({ error: "not found" }, 404);
  }
  return originalFetch(input, options);
}) as typeof fetch;

const record = (label: string) => (filePath: string, _fileName: string, options?: OpenChangedFileOptions) => { window.__opened.push({ path: filePath, options: { ...(options ?? {}), __from: label } }); };

function Fixture() {
  // AppShell's toolbar toggle: the changes list and the project tree take turns.
  const [changesCollapsed, setChangesCollapsed] = useStateCollapsed();
  return (
    <I18nProvider>
      <div style={{ display: "flex", gap: 24, height: "100vh" }}>
        <div style={{ width: "min(100%, 420px)", height: "100vh", display: "flex", flexDirection: "column" }}>
          <button type="button" className="fixture-toggle-changes" onClick={() => setChangesCollapsed((value) => !value)}>toggle changes</button>
          <FileExplorer
            cwd={CWD}
            changesCollapsed={changesCollapsed}
            refreshKey={0}
            turnChanges={turnChangesState}
            onOpenFile={record("explorer")}
            onAtMention={() => {}}
          />
        </div>
        <div style={{ width: 420, height: 400, display: "flex", flexDirection: "column" }}>
          <span data-testid="win-label">windows paths</span>
          <ChangedFilesTree cwd={WIN_CWD} items={winItems} intent={null} onOpenFile={record("windows")} />
        </div>
      </div>
    </I18nProvider>
  );
}

// Kept outside the component module's hook order on purpose: a tiny local hook.
function useStateCollapsed() {
  const [value, setValue] = React.useState(false);
  return [value, setValue] as const;
}

createRoot(document.getElementById("root")!).render(<Fixture />);
