import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { parseDiffFromFile } from "@pierre/diffs";
import { I18nProvider } from "../hooks/useI18n";
import { FileChangeDiff } from "../components/FileChangeDiff";
import type { FileChangeNavigation } from "../components/FileChangeDiffImpl";

// The diff mount under the real dev server's React: development build inside
// StrictMode (double render, effects set up twice with a detach in between,
// refs attached, detached and attached again), which the production fixtures
// never exercise. The syntax highlighter is not loaded when the page opens:
// the view must say so while it loads, then render the diff, and the
// navigation must arrive once the library is up. A remount (the viewer's
// mode switch does this) then finds the highlighter loaded and renders at once.

declare global {
  interface Window {
    __sawLoading: boolean;
    __ready: FileChangeNavigation | null;
    __scrollError: string | null;
  }
}

const fileDiff = parseDiffFromFile({ name: "a.ts", contents: "one\ntwo\nthree\n" }, { name: "a.ts", contents: "one\nTWO\nthree\nfour\n" });

function Fixture() {
  const [ready, setReady] = useState<FileChangeNavigation | null>(null);
  const [generation, setGeneration] = useState(0);
  return (
    <I18nProvider>
      <main style={{ display: "flex", flexDirection: "column", gap: 12, padding: 12 }}>
        <section data-testid="viewer" key={generation} style={{ height: 420, minHeight: 0, display: "flex", flexDirection: "column", border: "1px solid var(--border)" }}>
          <FileChangeDiff
            input={{ kind: "diff", fileDiff }}
            diffStyle="unified"
            theme="light"
            wrap={false}
            virtualized
            className="file-change-virtualizer file-change-diff"
            onReady={(navigation) => { window.__ready = navigation; setReady(navigation); }}
          />
        </section>
        <button type="button" className="fixture-jump" onClick={() => { try { ready?.scrollToBlock(0); } catch (error) { window.__scrollError = String(error); } }}>jump</button>
        <button type="button" className="fixture-remount" onClick={() => { window.__ready = null; setReady(null); setGeneration((value) => value + 1); }}>remount</button>
        <output data-testid="blocks">{ready?.blocks.length ?? 0}</output>
      </main>
    </I18nProvider>
  );
}

// Whether the explicit loading state was ever on screen since the last reset (it can be brief).
new MutationObserver(() => {
  if (document.querySelector(".file-change-highlighter.is-loading")) window.__sawLoading = true;
}).observe(document.documentElement, { childList: true, subtree: true });

createRoot(document.getElementById("root")!).render(<StrictMode><Fixture /></StrictMode>);
