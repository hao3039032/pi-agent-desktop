/**
 * Component-level rendering checks for lazy file-change stats:
 * - Pending counts never misreport files as "Diff unavailable" or "+0 −0",
 *   and every row stays enabled and clickable immediately.
 * - Legacy turns preserve their source label ("History fragment" / "Written content")
 *   while pending counts stay clean.
 * - Ready counts render exact +N −M on both row and card header.
 * - Unavailable/limited changes render explicit unknown counts (—).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { TurnWrittenFiles } = await jiti.import("./TurnWrittenFiles.tsx");

function renderCard(props) {
  return renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(TurnWrittenFiles, {
        files: [],
        sessionId: "s1",
        turnAnchorEntryId: "u1",
        turnLeafId: "leaf-1",
        onOpenChange() {},
        ...props,
      }),
    ),
  );
}

test("pending captured changes show path and status immediately, never +0/-0 or Diff unavailable, and stay clickable", () => {
  const html = renderCard({
    changes: [
      { path: "/repo/a.ts", status: "modified", statsStatus: "pending", added: null, removed: null, flags: [], source: "captured" },
      { path: "/repo/b.ts", status: "added", statsStatus: "pending", added: null, removed: null, flags: [], source: "captured" },
    ],
  });
  assert.match(html, /a\.ts/);
  assert.match(html, /b\.ts/);
  assert.match(html, /Modified/);
  assert.match(html, /Added/);
  assert.match(html, /2 files/);
  assert.doesNotMatch(html, /Diff unavailable/);
  assert.doesNotMatch(html, /file-change-counts-unknown/);
  assert.doesNotMatch(html, />\+0<|>−0</);
  assert.doesNotMatch(html, /disabled/);
});

test("legacy partial pending preserves History fragment label without fake 0 or unavailable counts", () => {
  const html = renderCard({
    changes: [
      { path: "/repo/legacy.ts", status: "partial", statsStatus: "pending", added: null, removed: null, flags: [], source: "legacy" },
      { path: "/repo/written.ts", status: "post-only", statsStatus: "unavailable", added: null, removed: null, flags: [], source: "legacy" },
    ],
  });
  assert.match(html, /History fragment/);
  assert.match(html, /Written content/);
  assert.doesNotMatch(html, />\+0<|>−0</);
});

test("ready changes display exact +/- on rows and summed totals on the card header", () => {
  const html = renderCard({
    changes: [
      { path: "/repo/a.ts", status: "modified", statsStatus: "ready", added: 4, removed: 1, flags: [], source: "captured" },
      { path: "/repo/b.ts", status: "deleted", statsStatus: "ready", added: 0, removed: 3, flags: [], source: "captured" },
    ],
  });
  assert.match(html, /\+4/);
  assert.match(html, /−1/);
  assert.match(html, /−3/);
  // Header totals: +4 −4
  assert.match(html, /−4/);
});

test("unavailable changes (diff-too-complex / snapshot-expired / binary) render explicit unknown count marker", () => {
  const html = renderCard({
    changes: [
      { path: "/repo/huge.prefab", status: "unavailable", statsStatus: "unavailable", added: null, removed: null, flags: ["diff-too-complex"], source: "captured" },
      { path: "/repo/img.png", status: "binary", statsStatus: "unavailable", added: null, removed: null, flags: [], source: "captured" },
    ],
  });
  assert.equal((html.match(/file-change-counts-unknown/g) ?? []).length, 2);
  assert.doesNotMatch(html, />\+0<|>−0</);
});
