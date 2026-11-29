import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import reactSyntaxHighlighter from "react-syntax-highlighter";

const source = await readFile(new URL("./FileViewer.tsx", import.meta.url), "utf8");
const cssSource = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
const { Prism: SyntaxHighlighter } = reactSyntaxHighlighter;

function functionBlock(name, nextName) {
  const start = source.indexOf(`function ${name}(`);
  const end = nextName ? source.indexOf(`function ${nextName}(`, start) : source.length;
  assert.notEqual(start, -1, `${name} not found`);
  assert.notEqual(end, -1, `${nextName} not found after ${name}`);
  return source.slice(start, end);
}

for (const [name, nextName] of [
  ["ImageViewer", "formatDuration"],
  ["AudioViewer", "VideoViewer"],
  ["VideoViewer", "DocumentViewer"],
  ["DocumentViewer", "FileViewer"],
  ["TextFileViewer", null],
]) {
  test(`${name} pauses its watcher and synchronizes after connecting`, () => {
    const block = functionBlock(name, nextName);
    // The text viewer's watch also follows the view mode: the turn's change
    // is history and does not watch the disk (the request-diet rule).
    const guard = block.search(/if \(!watchEnabled(?: \|\| !diskViewActive)?\) return;/);
    const eventSource = block.indexOf("new EventSource", guard);
    const synchronize = block.indexOf("synchronize();", eventSource);

    assert.ok(guard >= 0, "watchEnabled guard missing");
    assert.ok(eventSource > guard, "EventSource created before watchEnabled guard");
    assert.ok(synchronize > eventSource, "connected synchronization missing");
    assert.match(block, /\}, \[[^\]]*watchEnabled[^\]]*\]\);/);
  });
}

test("the change detail subscribes to invalidation and distinguishes refresh from authorization", () => {
  const block = functionBlock("useTurnChangeDetail", "ChangeNotice");
  assert.match(block, /subscribeChangeDetailInvalidation\(intent\.sessionId/);
  assert.match(block, /if \(reason === "authorization"\)/);
  assert.match(block, /load\(false, true\)/, "an ordinary refresh reloads without unmounting the displayed answer");
  assert.match(block, /fetchChangeDetail\(intent, filePath, \{ force \}\)/, "an explicit retry bypasses a cached failure answer");
});

test("TextFileViewer invalidates queued disk work as soon as history is shown", () => {
  const block = functionBlock("TextFileViewer", null);
  assert.match(block, /diskViewActiveRef\.current = diskViewActive/);
  assert.match(block, /if \(!diskViewActiveRef\.current\) return Promise\.resolve\(null\)/);
  assert.match(block, /if \(!diskViewActiveRef\.current\) return;/);
  assert.match(block, /if \(!active \|\| !diskViewActiveRef\.current\) return/);
  assert.match(block, /return \(\) => \{\s*active = false;\s*es\.close\(\)/, "the old watch is deactivated before its queued callbacks can synchronize");
});

test("FileViewer forwards watcher state to every viewer implementation", () => {
  const block = functionBlock("FileViewer", "TextFileViewer");
  // Image, audio, video, document, and the text viewer twice: once for a tab
  // opened on a turn's change (history first, whatever the file's kind) and
  // once for every other file.
  assert.equal(block.match(/watchEnabled=\{watchEnabled\}/g)?.length, 6);
  // The change intent is honoured before the media kinds branch off — unless
  // the reader asked for the current media preview of that same tab.
  assert.match(block, /if \(changeIntent && !\(initialDisplayMode === "preview" && \(isImagePath\(filePath\) \|\| isAudioPath\(filePath\) \|\| isVideoPath\(filePath\) \|\| isDocumentPreviewPath\(filePath\)\)\)\) \{\s*return <TextFileViewer[^>]*changeIntent=\{changeIntent\}/);
  assert.ok(block.indexOf("if (changeIntent &&") < block.indexOf("if (isImagePath(filePath)) {"));
});

test("TextFileViewer snapshots and restores lightweight tab state", () => {
  const block = functionBlock("TextFileViewer", null);
  assert.match(block, /onStateChangeRef\.current\?\.\(\{ \.\.\.viewerStateRef\.current \}\)/);
  assert.match(block, /displayMode: requestedInitialDisplayMode/);
  assert.match(block, /viewerStateRef\.current\.displayMode = nextDisplayMode/);
  assert.match(block, /viewerStateRef\.current\.wrapLines = next/);
  // The pane itself, or the diff's virtualizer inside it, whichever scrolled.
  assert.match(block, /viewerStateRef\.current\.scrollTop = target\.scrollTop/);
  assert.match(block, /viewerStateRef\.current\.scrollLeft = target\.scrollLeft/);
  // A mode or wrap change is reported at once; scrolling throttled, so a cold start restores it.
  assert.match(block, /const emitScrollState = useCallback\(\(\) => \{/);
  assert.match(block, /onStateChangeRef\.current\?\.\(\{ \.\.\.viewerStateRef\.current \}\);\n    \}, 400\);/);
  assert.match(block, /\/\/ Runs after wrapLines changed: the ref already holds the new choice\./);
});

test("TextFileViewer resolves the preview default before the first content render", () => {
  const block = functionBlock("TextFileViewer", null);
  // The path is part of the initial-mode resolution, so a markdown file's very
  // first render after the fetch is already the preview. Deciding the default
  // after the contents arrived painted the source view for a frame first.
  assert.match(block, /resolveInitialFileDisplayMode\(initialState, initialDisplayMode, filePath\)/);
  assert.match(block, /useState<DisplayMode>\(requestedInitialDisplayMode\)/);
  assert.doesNotMatch(block, /updateDisplayMode\("preview"\)/);
});

test("TextFileViewer falls back to source while the preview is unavailable", () => {
  const block = functionBlock("TextFileViewer", null);
  // A truncated (not fully loaded) file has no preview, so a preview default
  // must not paint a partial document or leave both switch buttons inactive.
  // A CSV/TSV table previews from its first chunk; DelimitedTable marks it incomplete.
  assert.match(block, /const hasPreview = isDelimitedTable \|\| \(!data\?\.truncated && \(isHtml \|\| isMarkdown\)\);/);
  assert.match(block, /displayMode === "preview" && !hasPreview\s*\? "source"/);
});

test("markdown table tokens stay inline despite Tailwind's table utility", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      SyntaxHighlighter,
      { language: "markdown" },
      "| Name | Desc |\n| --- | --- |\n| A | first |",
    ),
  );

  assert.match(html, /class="token table[ "]/);
  assert.match(cssSource, /span\.token\.table\s*\{[^}]*display:\s*inline;/);
});

test("a CSV/TSV preview is its table and a binary file offers only its download (F1, F3)", async () => {
  const source = (await readFile(new URL("./FileViewer.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  assert.match(source, /isDelimitedTable && effectiveDisplayMode === "preview" \? \(\s*<DelimitedTable/);
  assert.match(source, /\) : isBinary \? \([\s\S]*?t\("files\.binaryNoPreview"\)[\s\S]*?getFileApiUrl\(filePath, "download", sourceSessionId\)/);
  // The wrap switch is for text only, and a wide line keeps its number in view.
  assert.match(source, /\(effectiveDisplayMode === "source" \|\| effectiveDisplayMode === "diff" \|\| effectiveDisplayMode === "change"\) && !isBinary && \(/);
  assert.match(source, /lineNumberStyle=\{wrapLines \? FILE_LINE_NUMBER_STYLE : FILE_PINNED_LINE_NUMBER_STYLE\}/);
});
