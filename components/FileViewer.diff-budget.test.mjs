import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider, useI18n } = await jiti.import("@/hooks/useI18n");
const { ChangeBody } = await jiti.import("./FileViewer.tsx");
const { MessageView } = await jiti.import("./MessageView.tsx");
const detail = { path: "/project/huge.prefab", anchorEntryId: "u", status: "unavailable", source: "captured", added: 0, removed: 0,
  flags: ["diff-too-complex"], steps: [], turnFlags: [], before: { name: "huge.prefab", contents: "original LF\n" }, afterText: "original CRLF\r\n" };
function Viewer() {
  const { t } = useI18n();
  return React.createElement(ChangeBody, { change: { loading: false, error: null, detail }, filePath: detail.path, diffStyle: "unified", theme: "light", wrap: false, t });
}

test("limited diff explains unknown counts and keeps raw snapshots collapsed, not an empty successful diff", () => {
  const html = renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(Viewer)));
  assert.match(html, /Diff computation limited/);
  assert.match(html, /Line counts are unknown/);
  assert.match(html, /file-change-counts-unknown/);
  assert.match(html, /original LF\n/);
  assert.match(html, /original CRLF\r\n/);
  assert.equal((html.match(/<details class="file-change-snapshot"/g) ?? []).length, 2);
  assert.doesNotMatch(html, /<details[^>]*open/);
  assert.doesNotMatch(html, /file-change-diff|No changes/);
});

test("the real assistant's file card keeps a limited/deferred path with unknown counts", () => {
  for (const flag of ["diff-too-complex", "diff-deferred"]) {
    const html = renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(MessageView, {
      message: { role: "assistant", content: [{ type: "text", text: "Finished" }] }, sessionId: "s", turnAnchorEntryId: "u",
      writtenFiles: [], turnChanges: [{ ...detail, flags: [flag] }], onOpenChange() {},
    })));
    assert.match(html, /huge\.prefab/);
    assert.match(html, /Diff unavailable/);
    assert.match(html, /file-change-counts-unknown/);
    assert.doesNotMatch(html, />\+0<|>−0<|No changes/);
  }
});
