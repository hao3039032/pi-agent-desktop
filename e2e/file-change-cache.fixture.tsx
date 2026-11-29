import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { I18nProvider } from "../hooks/useI18n";
import { FileViewer } from "../components/FileViewer";
import { refreshSessionFileChanges } from "../lib/file-changes/client";
import { parseDiffFromFile } from "@pierre/diffs";

const scenario = new URLSearchParams(location.search).get("scenario") ?? "valid";
let version = 1;
let asks = 0;
let resolveOld: ((body: unknown) => void) | undefined;
let resolveRefresh: ((response: Response) => void) | undefined;
let listAsks = 0;
let setSessionState: (next: string) => void = () => {};
interface CacheTestWindow extends Window {
  __asks: number;
  __listAsks: number;
  __refresh: () => void;
  __resolveRefresh: () => void;
  __resolveStale: () => void;
  __switch: () => void;
  __unmount: () => void;
}
const testWindow = window as unknown as CacheTestWindow;
testWindow.__asks = 0;
testWindow.__listAsks = 0;

const detail = (stale = false) => {
  const rows = scenario.startsWith("refresh-") ? 399 + version : version;
  const text = scenario.startsWith("refresh-")
    ? Array.from({ length: rows }, (_, index) => `const first${index} = ${index};\n`).join("")
    : stale ? "stale-before-invalidation\n" : version === 1 ? "first\n" : "first\nsecond\n";
  return {
    path: "/repo/probe.ts", anchorEntryId: "u1", status: "added", added: stale ? 1 : rows, removed: 0,
    flags: [], turnFlags: [], steps: [], source: "captured", afterText: text,
    fileDiff: parseDiffFromFile({ name: "probe.ts", contents: "" }, { name: "probe.ts", contents: text }),
  };
};
const partial = {
  path: "/repo/probe.ts", anchorEntryId: "u1", status: "partial", added: 1, removed: 1,
  flags: [], turnFlags: [], steps: [], source: "captured",
  patch: "@@ -1 +1 @@\n-first\n+pending\n",
};
const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const original = window.fetch.bind(window);
window.fetch = (async (input: RequestInfo | URL) => {
  const url = String(input);
  if (String(url).includes("/file-changes/detail")) {
    asks += 1;
    testWindow.__asks = asks;
    if (scenario.startsWith("refresh-") && version >= 2) {
      return new Promise<Response>((resolve) => { resolveRefresh = resolve; });
    }
    if (scenario === "not-found" && version === 1) {
      return jsonResponse({ code: "not-recorded", error: "No change recorded" }, 404);
    }
    if (scenario === "authorization" && version >= 2) {
      return jsonResponse({ error: "Access denied" }, 403);
    }
    if (scenario === "pending" && version === 1) return jsonResponse(partial);
    const delayedOld = (scenario === "late" || scenario === "session-switch" || scenario === "unmount") && version === 1 && String(url).includes("parent-probe");
    if (delayedOld) {
      return { ok: true, status: 200, json: () => new Promise((resolve) => { resolveOld = resolve; }) };
    }
    const newSession = scenario === "session-switch" && !String(url).includes("parent-probe");
    if (newSession) {
      const text = "new session body\n";
      return jsonResponse({ ...detail(), added: 2, afterText: text, fileDiff: parseDiffFromFile({ name: "probe.ts", contents: "" }, { name: "probe.ts", contents: text }) });
    }
    return jsonResponse(detail());
  }
  if (url.endsWith("/file-changes")) {
    testWindow.__listAsks = ++listAsks;
    return jsonResponse({ sessionId: "parent-probe", turns: [] });
  }
  return original(input);
}) as typeof fetch;

// Exercise the production list-refresh → detail invalidation wiring, not a
// direct call to the detail cache's invalidation helper.
testWindow.__refresh = () => { version = 2; refreshSessionFileChanges("parent-probe"); };
testWindow.__resolveRefresh = () => {
  resolveRefresh?.(scenario === "refresh-failure"
    ? jsonResponse({ error: "refresh failed" }, 500)
    : scenario === "refresh-off-branch" || scenario === "refresh-not-recorded"
      ? jsonResponse({ code: scenario === "refresh-off-branch" ? "unknown-leaf" : "not-recorded" }, 404)
      : jsonResponse(detail()));
};
testWindow.__resolveStale = () => resolveOld?.({ ...detail(true), afterText: "stale-before-invalidation\n" });
testWindow.__switch = () => setSessionState("new-session");

function App() {
  const [session, setSession] = useState("parent-probe");
  useEffect(() => {
    setSessionState = setSession;
    return () => { if (setSessionState === setSession) setSessionState = () => {}; };
  }, [setSession]);
  const changeIntent = { sessionId: session, anchorEntryId: "u1", leafId: "a1" };
  return (
    <I18nProvider>
      <div style={{ display: "flex", height: 650 }}>
        <div data-testid="viewer-1" style={{ flex: 1 }}>
          <FileViewer filePath="/repo/probe.ts" cwd="/repo" changeIntent={changeIntent} initialDisplayMode="change" watchEnabled={false} />
        </div>
        {scenario === "multi" && (
          <div data-testid="viewer-2" style={{ flex: 1 }}>
            <FileViewer filePath="/repo/probe.ts" cwd="/repo" changeIntent={changeIntent} initialDisplayMode="change" watchEnabled={false} />
          </div>
        )}
      </div>
    </I18nProvider>
  );
}

const root = createRoot(document.getElementById("root")!);
root.render(<App />);
testWindow.__unmount = () => root.unmount();
