import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

// The diff view's gate on the library's syntax highlighter: CodeView renders
// nothing until it is loaded, so the view says so instead. Server-rendered
// here (no highlighter in Node), which is the state a browser is in on the
// first diff of a page: the loading box, never the library's empty container.

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { FileChangeDiffImpl, warmUpFileChangeHighlighter } = await jiti.import("./FileChangeDiffImpl.tsx");
const { FileChangeDiff } = await jiti.import("./FileChangeDiff.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { parseDiffFromFile } = await jiti.import("@pierre/diffs");

const fileDiff = parseDiffFromFile({ name: "a.ts", contents: "one\n" }, { name: "a.ts", contents: "two\n" });

function render(props) {
  return renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(FileChangeDiffImpl, { input: { kind: "diff", fileDiff }, diffStyle: "unified", theme: "light", virtualized: true, className: "file-change-virtualizer file-change-diff", ...props })));
}

test("before the highlighter is loaded the view shows the loading box in the diff's own host box, not the library's empty container", () => {
  const html = render({});
  assert.match(html, /class="file-change-highlighter is-loading file-change-virtualizer file-change-diff"/, "the host keeps the viewer's classes");
  assert.match(html, /style="height:100%;overflow:auto/, "and its virtualized box");
  assert.match(html, /role="status"/);
  assert.match(html, /Loading syntax highlighting/);
  assert.doesNotMatch(html, /diffs-container|file-change-highlighter is-failed/);
  // Without virtualization the same box as the non-virtualized diff.
  assert.match(render({ virtualized: false }), /max-height:560px;overflow-y:auto/);
});

test("before the diff implementation module loads, its wrapper shows the same local loading box instead of returning null", () => {
  const html = renderToStaticMarkup(React.createElement(
    I18nProvider,
    null,
    React.createElement(FileChangeDiff, { input: { kind: "diff", fileDiff }, diffStyle: "unified", theme: "light", virtualized: true, className: "file-change-virtualizer file-change-diff" }),
  ));
  assert.match(html, /class="file-change-highlighter is-loading file-change-virtualizer file-change-diff"/);
  assert.match(html, /style="height:100%;overflow:auto/);
  assert.match(html, /role="status"/);
  assert.match(html, /Loading the diff view/);
  assert.doesNotMatch(html, /diffs-container|lazy-module-failed/);
});

test("the warm-up is one attempt per module, never rejects, and does not touch the DOM", async () => {
  const first = warmUpFileChangeHighlighter();
  const second = warmUpFileChangeHighlighter();
  assert.equal(first, second, "concurrent callers share one attempt");
  assert.equal(typeof (await first), "boolean", "the attempt says whether the highlighter is ready");
  await second;
  const source = await readFile(new URL("./FileChangeDiffImpl.tsx", import.meta.url), "utf8");
  // A failed attempt is forgotten (`warmUp = null` in the failure handler),
  // so the next call asks again instead of inheriting a settled failure;
  // the renderer's own load resets the same way.
  assert.match(source, /warmUp = null;\s+return false;/);
  assert.match(source, /highlighterLoad = null;\s+throw error;/);
  // The loader's warm-up never rejects: both paths resolve a boolean.
  assert.doesNotMatch(source, /warmUpFileChangeHighlighter\([^)]*\): Promise<void>/);
});
