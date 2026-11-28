import { useState } from "react";
import { createRoot } from "react-dom/client";
import { parseDiffFromFile } from "@pierre/diffs";
import { I18nProvider, useI18n } from "../hooks/useI18n";
import { ChangeBody, type ChangeViewData } from "../components/FileViewer";
import { preloadFileChangeDiffHighlighter } from "../components/FileChangeDiff";
import type { TurnChangeDetail } from "../lib/file-changes/types";

// The viewer's change body with its detail already in hand and the diff
// renderer already loaded: the diff then mounts in the same commit as the
// detail, so its navigation is published from a layout effect of that very
// commit — before the body's own effects run. The body used to clear the
// navigation in an effect keyed on the detail, wiping what the diff had just
// published (found in the real app after its cards had warmed the diff up).

declare global {
  interface Window { __diffWarm?: boolean; }
}

// Two changes far apart: two hunks, two change blocks to navigate.
const before = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join("\n") + "\n";
const after = before.replace("line 2\n", "LINE 2\n").replace("line 30\n", "LINE 30\n");
const fileDiff = parseDiffFromFile({ name: "two.txt", contents: before }, { name: "two.txt", contents: after });
const detail: TurnChangeDetail = {
  path: "/repo/two.txt", anchorEntryId: "u1", status: "modified", added: 2, removed: 2, flags: [], turnFlags: [], source: "captured",
  steps: [], fileDiff, before: { name: "two.txt", contents: before }, after: { name: "two.txt" }, afterText: after,
};

function Fixture() {
  return (
    <I18nProvider>
      <Body />
    </I18nProvider>
  );
}

function Body() {
  const { t } = useI18n();
  const [generation, setGeneration] = useState(0);
  const change: ChangeViewData = { detail, loading: false, error: null };
  return (
    <main style={{ display: "flex", flexDirection: "column", gap: 12, padding: 12, width: 760 }}>
      <section data-testid="viewer" key={generation} style={{ height: 460, minHeight: 0, display: "flex", flexDirection: "column", border: "1px solid var(--border)" }}>
        <ChangeBody change={change} filePath="/repo/two.txt" diffStyle="unified" theme="light" wrap={false} t={t} />
      </section>
      <button type="button" className="fixture-remount" onClick={() => setGeneration((value) => value + 1)}>remount</button>
    </main>
  );
}

void preloadFileChangeDiffHighlighter().then(() => { window.__diffWarm = true; });
createRoot(document.getElementById("root")!).render(<Fixture />);
