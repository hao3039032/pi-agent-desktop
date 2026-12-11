import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { parseDiffFromFile } from "@pierre/diffs";
import { I18nProvider } from "../hooks/useI18n";
import { TurnFileStatsVisibilityContext, TurnWrittenFiles } from "../components/TurnWrittenFiles";
import { useSessionFileChanges } from "../hooks/useSessionFileChanges";
import { fetchChangeDetail } from "../lib/file-changes/detail-cache";
import type { FileChangeIntent } from "../lib/file-viewer-state";
import type { SessionChangeList, TurnChangeDetail } from "../lib/file-changes/types";

declare global {
  interface Window {
    __statsRequests: Array<{ sessionId: string; anchor: string; priority: string; aborted: boolean }>;
    __detailRequests: Array<{ sessionId: string; anchor: string; path: string }>;
    __openedDetail: TurnChangeDetail | null;
    __switchSession: (id: string) => void;
    __holdStatsForAnchor: string | null;
  }
}

window.__statsRequests = [];
window.__detailRequests = [];
window.__openedDetail = null;
window.__holdStatsForAnchor = null;

function buildSessionList(sessionId: string): SessionChangeList {
  const turns = Array.from({ length: 12 }, (_, idx) => {
    const n = idx + 1;
    return {
      anchorEntryId: `u${n}`,
      flags: [],
      revision: `${sessionId}-t${n}`,
      changes: [
        {
          path: `/repo/${sessionId}-file-${n}.ts`,
          status: "modified" as const,
          statsStatus: "pending" as const,
          added: null,
          removed: null,
          revision: `${sessionId}-rev-${n}`,
          flags: [],
          source: "captured" as const,
        },
      ],
    };
  });
  return { version: 1, branch: "ok", leafId: "leaf-1", source: "captured", turns, store: {} };
}

const originalFetch = window.fetch.bind(window);
window.fetch = ((input: RequestInfo | URL, options?: RequestInit) => {
  const url = new URL(String(input), location.origin);
  if (url.pathname.startsWith("/api/files/")) {
    return Promise.resolve(new Response(JSON.stringify({ exists: true }), { status: 200 }));
  }
  const listMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/file-changes$/);
  if (listMatch) {
    const sessionId = decodeURIComponent(listMatch[1]);
    return Promise.resolve(new Response(JSON.stringify(buildSessionList(sessionId)), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
  }
  const statsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/file-changes\/stats$/);
  if (statsMatch) {
    const sessionId = decodeURIComponent(statsMatch[1]);
    const anchor = url.searchParams.get("anchor") ?? "";
    const priority = url.searchParams.get("priority") ?? "";
    const rec = { sessionId, anchor, priority, aborted: false };
    window.__statsRequests.push(rec);
    const n = Number(anchor.slice(1)) || 1;
    const respond = () => new Response(JSON.stringify({
      version: 1,
      anchorEntryId: anchor,
      leafId: "leaf-1",
      changes: [
        {
          path: `/repo/${sessionId}-file-${n}.ts`,
          status: "modified",
          statsStatus: "ready",
          added: n,
          removed: 1,
          revision: `${sessionId}-rev-${n}`,
          flags: [],
          source: "captured",
        },
      ],
    }), { status: 200, headers: { "Content-Type": "application/json" } });

    return new Promise((resolve, reject) => {
      options?.signal?.addEventListener("abort", () => {
        rec.aborted = true;
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      }, { once: true });
      if (window.__holdStatsForAnchor === anchor) {
        // Hold open until aborted so the test can verify click-to-detail & switch-session cancel.
        return;
      }
      setTimeout(() => {
        if (!rec.aborted) resolve(respond());
      }, 20);
    });
  }
  const detailMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/file-changes\/detail$/);
  if (detailMatch) {
    const sessionId = decodeURIComponent(detailMatch[1]);
    const anchor = url.searchParams.get("anchor") ?? "";
    const filePath = url.searchParams.get("path") ?? "";
    const n = Number(anchor.slice(1)) || 1;
    window.__detailRequests.push({ sessionId, anchor, path: filePath });
    const detail: TurnChangeDetail = {
      path: filePath,
      anchorEntryId: anchor,
      status: "modified",
      added: n,
      removed: 1,
      flags: [],
      steps: [],
      turnFlags: [],
      source: "captured",
      fileDiff: parseDiffFromFile({ name: "f.ts", contents: "a\n" }, { name: "f.ts", contents: "b\n".repeat(n) }),
      before: { name: "f.ts", contents: "a\n" },
      after: { name: "f.ts" },
      afterText: "b\n".repeat(n),
    };
    return Promise.resolve(new Response(JSON.stringify(detail), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
  }
  return originalFetch(input, options);
}) as typeof fetch;

function LazyFixture() {
  const [sessionId, setSessionId] = useState("sA");
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // Simulate ChatWindow's saved scroll restoration: start hidden/not-ready,
  // scroll directly to turn u5, then flip ready=true.
  const [pendingRestore, setPendingRestore] = useState(true);
  const entry = useSessionFileChanges(sessionId, "leaf-1");

  window.__switchSession = (nextId: string) => {
    setSessionId(nextId);
  };

  useLayoutEffect(() => {
    if (!entry?.list || !pendingRestore || !scrollRef.current) return;
    const target = scrollRef.current.querySelector<HTMLElement>('[data-turn-anchor="u5"]');
    if (!target) return;
    scrollRef.current.scrollTop = Math.max(0, target.offsetTop - 40);
    const id = requestAnimationFrame(() => setPendingRestore(false));
    return () => cancelAnimationFrame(id);
  }, [entry?.list, pendingRestore]);

  const visibility = useMemo(
    () => ({ scrollRootRef: scrollRef, ready: !pendingRestore }),
    [pendingRestore],
  );

  const handleOpenChange = (filePath: string, intent: FileChangeIntent) => {
    void fetchChangeDetail(intent, filePath).then((answer) => {
      window.__openedDetail = answer.detail;
    });
  };

  useEffect(() => {
    // Keep attribute in sync for test assertions.
    document.body.dataset.restoreReady = String(!pendingRestore);
  }, [pendingRestore]);

  return (
    <I18nProvider>
      <div
        ref={scrollRef}
        data-testid="scroll-container"
        style={{
          height: 360,
          width: 640,
          overflowY: "scroll",
          position: "relative",
          visibility: pendingRestore ? "hidden" : "visible",
          padding: 16,
        }}
      >
        <TurnFileStatsVisibilityContext.Provider value={visibility}>
          {(entry?.list?.turns ?? []).map((turn) => (
            <div key={turn.anchorEntryId} style={{ height: 520, marginBottom: 40, borderBottom: "1px solid #333" }}>
              <div>Turn {turn.anchorEntryId}</div>
              <TurnWrittenFiles
                files={[]}
                changes={turn.changes}
                sessionId={sessionId}
                turnAnchorEntryId={turn.anchorEntryId}
                turnLeafId={entry?.list?.leafId ?? null}
                onOpenChange={handleOpenChange}
              />
            </div>
          ))}
        </TurnFileStatsVisibilityContext.Provider>
      </div>
    </I18nProvider>
  );
}

createRoot(document.getElementById("root")!).render(<LazyFixture />);
