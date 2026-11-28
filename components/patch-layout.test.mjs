import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = async (path) => (await readFile(new URL(path, import.meta.url), "utf8")).replace(/\r\n/g, "\n");

test("a phone reads a patch in one column, whatever the diff view setting says (F7)", async () => {
  const source = await read("./MessageView.tsx");
  assert.match(source, /function usePatchLayout\(\): "split" \| "unified" \{[\s\S]*?return isMobile \? "unified" : mode;/);
  // Both chat patch surfaces render through the shared @pierre/diffs mount, in that layout.
  assert.match(source, /function ToolPatchViewComponent[\s\S]*?const layout = usePatchLayout\(\);/);
  assert.match(source, /<FileChangeDiff\s+input=\{\{ kind: "patch", patch: view\.patch \}\}\s+diffStyle=\{layout\}/);
  assert.doesNotMatch(source, /DiffGapRow|UnifiedDiffLine|SplitDiffCellView/);
});

test("the lines a diff leaves out between hunks are marked by the diff library, localized (F7)", async () => {
  // The library owns the separator rows; the fork only names them in its languages.
  const impl = await read("./FileChangeDiffImpl.tsx");
  assert.match(impl, /hunkSeparators: "line-info-basic" as const/);
  assert.match(impl, /unmodifiedLines: "\{count, plural, other \{# 行未改动\}\}"/);
  assert.match(impl, /unmodifiedLines: "\{count, plural, other \{# 行未變更\}\}"/);
  assert.match(impl, /i18n\.set\(messages \? \{ locale, messages \} : \{ locale: "en" \}\)/);
});

test("a code block's long lines wrap by default and the button turns that off (C10)", async () => {
  const source = await read("./MermaidBlock.tsx");
  assert.match(source, /const \[wrap, setWrap\] = useState\(true\);/);
  assert.match(source, /\{wrap \? t\("chat\.codeNoWrap"\) : t\("chat\.codeWrap"\)\}/);
});
