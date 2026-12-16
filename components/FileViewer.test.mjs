import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import React from "react";
import ts from "typescript";

const source = await readFile(new URL("./FileViewer.tsx", import.meta.url), "utf8");
const sourceFile = ts.createSourceFile("FileViewer.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

/** The module's own top-level functions and constants of these names, as source text. */
function declarations(...names) {
  return names.map((name) => {
    const node = sourceFile.statements.find((statement) =>
      (ts.isFunctionDeclaration(statement) && statement.name?.text === name)
      || (ts.isVariableStatement(statement) && statement.declarationList.declarations.some((declaration) =>
        ts.isIdentifier(declaration.name) && declaration.name.text === name,
      )),
    );
    assert.ok(node, `${name} is declared in the module`);
    return node.getText(sourceFile);
  }).join("\n");
}

test("large source previews bypass the per-line syntax highlighter", () => {
  assert.match(source, /const SOURCE_HIGHLIGHT_MAX_LINES = 1_000;/);
  assert.match(source, /const useLightweightSource = sourceLines\.length > SOURCE_HIGHLIGHT_MAX_LINES/);

  // Both source trees are memoized so unrelated re-renders (panel open/close,
  // selection changes) reuse them instead of rebuilding every line element.
  assert.match(source, /const highlightedSource = useMemo\(/);

  const lightweightStart = source.indexOf("const lightweightSourceLines = useMemo(");
  const lightweightEnd = source.indexOf("[sourceLines, targetLines, useLightweightSource, wrapLines]", lightweightStart);
  assert.notEqual(lightweightStart, -1);
  assert.notEqual(lightweightEnd, -1);

  const lightweightSource = source.slice(lightweightStart, lightweightEnd);
  assert.match(lightweightSource, /useLightweightSource \? sourceLines\.map\(\(line, lineIndex\) =>/);
  assert.match(lightweightSource, /className=\{sourceLineClassName\(lineIndex \+ 1, targetLines\)\}/);
  assert.match(lightweightSource, /className="file-source-line-content"/);
  assert.match(lightweightSource, /style=\{FILE_LINE_NUMBER_STYLE\}/);

  // The lightweight branch still wins over the syntax highlighter in the JSX.
  const branchStart = source.indexOf(") : useLightweightSource ? (");
  assert.notEqual(branchStart, -1);
  assert.match(source.slice(branchStart), /className="file-source-view is-lightweight"/);
  assert.notEqual(source.indexOf("highlightedSource", branchStart), -1);
});

test("lightweight source rows are skipped for highlighted, diff, and preview views", () => {
  // Execute the source-view calculations without mounting the file-fetching component.
  const file = ts.createSourceFile("FileViewer.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const viewer = file.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "TextFileViewer");
  const calculations = viewer.body.statements.filter((node) =>
    ts.isVariableStatement(node) && node.declarationList.declarations.some((declaration) =>
      ["viewerContent", "sourceLines", "language", "isBinary", "isDelimitedTable", "isHtml", "isMarkdown", "hasPreview", "effectiveDisplayMode", "useLightweightSource", "lightweightSourceLines"].includes(declaration.name.getText(file)),
    ),
  ).map((node) => node.getText(file)).join("\n");
  const { outputText } = ts.transpileModule(`
    ${declarations("sourceLineClassName")}
    return (data, displayMode, hasGitDiff = false, isDeletedDiff = false, wrapLines = false, changeIntent = null, targetLines = undefined) => {
      const SOURCE_HIGHLIGHT_MAX_LINES = 1_000;
      const FILE_LINE_NUMBER_STYLE = {};
      const filePath = data.path ?? "notes.txt";
      const fileLanguage = (path) => ({ "page.html": "html", "notes.md": "markdown" })[path] ?? "text";
      const isDelimitedTablePath = (path) => /\.(csv|tsv)$/i.test(path);
      ${calculations}
      return lightweightSourceLines;
    };
  `, { compilerOptions: { jsx: ts.JsxEmit.React } });
  const render = new Function("React", "useMemo", outputText)(React, (calculate) => calculate());
  const large = { content: "line\n".repeat(1_000) };

  assert.equal(render({ ...large, content: "line\n".repeat(999) }, "source"), null);
  assert.equal(render(large, "diff", true), null);
  assert.equal(render(large, "source", true, true), null);
  for (const path of ["page.html", "notes.md"]) {
    assert.equal(render({ ...large, path }, "preview"), null);
  }
  for (const mode of ["source", "diff", "preview"]) {
    const rows = render(large, mode);
    assert.equal(rows.length, 1_001, `${mode} must retain its source fallback`);
    assert.equal(rows[0].props["data-line-number"], 1);
    assert.equal(rows[0].props.children[1].props.children, "line");
  }
  assert.equal(render(large, "source", false, false, true)[0].props.children[1].props.style.whiteSpace, "pre-wrap");
  // A turn's change has no source rows of its own either.
  assert.equal(render(large, "change", false, false, false, { sessionId: "s", anchorEntryId: "u" }), null);

  // A link's lines are marked, and only those.
  const marked = render({ ...large, content: "line\n".repeat(1_200) }, "source", false, false, false, null, { start: 10, end: 12 })
    .filter((row) => row.props.className.includes("is-link-target"))
    .map((row) => row.props["data-line-number"]);
  assert.deepEqual(marked, [10, 11, 12]);
});

test("a line range spanning content pages keeps loading through its end before restoring scroll", async () => {
  const viewer = sourceFile.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "TextFileViewer");
  const effectBodies = viewer.body.statements.filter((node) => ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
    && node.expression.expression.getText(sourceFile) === "useEffect").map((node) => node.expression.arguments[0].body.getText(sourceFile));
  const restore = effectBodies.find((body) => body.includes("scrollToSourceLines(content, targetLines)"));
  const load = effectBodies.find((body) => body.includes("targetLineLoaded") && body.includes("fetchContent"));
  const targetLoaded = viewer.body.statements.find((node) => ts.isVariableStatement(node)
    && node.declarationList.declarations.some((d) => d.name.getText(sourceFile) === "targetLineLoaded"));
  assert.ok(restore && load && targetLoaded, "execute the viewer's actual restore and auto-page effects");
  const execute = (body, scope) => new Function(...Object.keys(scope), ts.transpile(body, { target: ts.ScriptTarget.ES2022 }))(...Object.values(scope));
  const ref = { current: true }, calls = [], scrolls = [];
  const scope = {
    data: { content: "line\n".repeat(999) + "partial", truncated: true, nextOffset: 1000 },
    targetLines: { start: 990, end: 1020 }, sourceLines: Array(1000).fill("line"),
    scrollRestorePendingRef: ref, loading: false, loadingMore: false, error: null,
    isDeletedDiff: false, hasChangeView: false, requestedInitialDisplayMode: "source", gitDiffResolved: true,
    hasGitDiff: false, displayMode: "source", effectiveDisplayMode: "source", wantsChange: false, change: {}, isBinary: false, diskViewActive: true,
    contentRef: { current: {} }, filePath: "fixture.txt", setLoadingMore() {},
    fetchContent: async (_path, offset) => { calls.push(offset); },
    scrollToSourceLines: (_content, lines) => { scrolls.push(lines); return true; },
    viewerStateRef: { current: { scrollTop: 0, scrollLeft: 0 } },
  };
  const run = () => {
    delete scope.targetLineLoaded;
    scope.targetLineLoaded = execute(targetLoaded.getText(sourceFile) + "\nreturn targetLineLoaded;", scope);
    execute(restore, scope);
    execute(load, scope);
  };
  run();
  assert.equal(ref.current, true, "having only the first line must not finish the range jump");
  assert.deepEqual(calls, [1000]);
  assert.equal(scrolls.length, 0, "wait for the entire range so the first fragment does not jump twice");
  scope.sourceLines = Array(1021).fill("line"); scope.data.nextOffset = 2000;
  run();
  assert.equal(ref.current, false);
  assert.equal(scrolls.length, 1);
  assert.deepEqual(calls, [1000]);
  run();
  assert.equal(scrolls.length, 1, "later renders preserve the reader's scroll");
  // A target past EOF settles at available content rather than requesting forever.
  ref.current = true; scope.targetLines = { start: 990, end: 9000 }; scope.data.truncated = false;
  run();
  assert.equal(ref.current, false);
  assert.deepEqual(calls, [1000]);
  // Explicit reader interaction cancels the pending jump; an in-flight page may still land,
  // but neither another page nor a scroll restoration is scheduled for it.
  ref.current = true; scope.data.truncated = true; scope.targetLines = { start: 990, end: 9000 };
  const wheel = source.match(/onWheelCapture=\{\(\) => (\{[^\n]+\})\}/)?.[1];
  assert.ok(wheel);
  execute(wheel, scope);
  const priorScrolls = scrolls.length;
  run();
  assert.equal(ref.current, false);
  assert.deepEqual(calls, [1000]);
  assert.equal(scrolls.length, priorScrolls);
});

test("markdown preview links carry PDF pages and line ranges", () => {
  assert.match(source, /resolveLocalFileLink\(href, markdownDirectory, cwd \?\? markdownDirectory\)/);
  assert.match(source, /onOpenFile\(linkedFile\.path, linkedFile\.target\)/);
});
