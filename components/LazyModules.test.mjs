import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

// The lazily loaded surfaces (the file viewer, the changed-files tree, the
// diff renderer): their chunk is asked for with a high fetch priority, a
// failed load is said in place with a retry (never thrown — nothing above
// them catches a render error, so a thrown load failure would unmount the
// app), and the loader forgets its failed promise so the retry asks again.

const read = (name) => readFile(new URL(name, import.meta.url), "utf8");

for (const [file, loader] of [
  ["./LazyFileViewer.tsx", "loadingViewer"],
  ["./LazyChangedFilesTree.tsx", "loadingTree"],
  ["./FileChangeDiff.tsx", "loading"],
]) {
  test(`${file}: the chunk load is high priority, a failure is said in place and retryable, the failed promise is forgotten`, async () => {
    const source = await read(file);
    assert.match(source, /import\(\s*\/\* webpackFetchPriority: "high" \*\/\s*"\.\/(?:FileViewer|ChangedFilesTree|FileChangeDiffImpl)"/, "the dynamic import carries webpack's fetch priority");
    assert.doesNotMatch(source, /if \(error\) throw error;/, "a failed load is never thrown out of the surface");
    assert.match(source, /<LazyModuleFailure[\s\S]*?onRetry=\{\(\) => \{ setFailed\(false\); setAttempt\(\(value\) => value \+ 1\); \}\}/, "the failure shows the shared notice, and the retry clears the failure and starts a new attempt");
    assert.match(source, new RegExp(`${loader} = undefined;\\s+throw error;`), "the loader drops its failed promise, so the retry loads again instead of inheriting the failure");
    assert.match(source, /useEffect\([\s\S]*?\}, \[Component, attempt\]\)/, "a retry re-runs the load effect");
  });
}

test("the failure notice names the failure and offers the retry, inside the box it is given", async () => {
  const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
  const React = await jiti.import("react");
  const { renderToStaticMarkup } = await jiti.import("react-dom/server");
  const { LazyModuleFailure } = await jiti.import("./LazyModuleFailure.tsx");
  const { I18nProvider } = await jiti.import("@/hooks/useI18n");
  let retried = 0;
  const html = renderToStaticMarkup(React.createElement(
    I18nProvider,
    null,
    React.createElement(LazyModuleFailure, { className: "file-change-highlighter is-failed", style: { height: "100%" }, onRetry: () => { retried += 1; } }),
  ));
  assert.match(html, /class="lazy-module-failed file-change-highlighter is-failed"/);
  assert.match(html, /style="height:100%"/);
  assert.match(html, /role="alert"/);
  assert.match(html, /could not be loaded/);
  assert.match(html, /<button type="button">Retry<\/button>/);
  assert.equal(retried, 0, "rendering does not retry");
});
