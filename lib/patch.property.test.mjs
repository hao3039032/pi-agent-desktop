// Property tests for parseUnifiedPatch (#394: in-hunk "--- "/"+++ " lines are content, not headers).
// LW: the single-column projection (unifiedDiffLines) this file also covered
// upstream was removed in 9e356c55 — @pierre/diffs renders the unified layout
// itself (components/FileChangeDiffImpl.tsx, diffStyle: "unified") — so only
// the parser invariants are asserted here.
import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { createJiti } from "jiti";

const { parseUnifiedPatch } = await createJiti(import.meta.url).import("./patch.ts");

// Content deliberately includes text that looks like file headers once prefixed.
const content = fc.oneof(
  fc.constantFrom("", "-- x", "++ y", "-- ", "++ ", "@@ -1 +1 @@", "\\ No newline", "--- a/file", "+++ b/file"),
  fc.string({ unit: fc.constantFrom(..."ab -+@\\ \t"), maxLength: 10 }),
);
const op = fc.record({ kind: fc.constantFrom(" ", "-", "+"), text: content });
const hunkOps = fc.array(op, { minLength: 1, maxLength: 12 }).filter((ops) => ops.some((o) => o.kind !== " "));

function buildHunk(ops, oldStart, newStart) {
  const oldCount = ops.filter((o) => o.kind !== "+").length;
  const newCount = ops.filter((o) => o.kind !== "-").length;
  const header = `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;
  return { text: [header, ...ops.map((o) => o.kind + o.text)].join("\n"), oldCount, newCount };
}

const patchFiles = fc.array(
  fc.record({ name: fc.constantFrom("a.ts", "b/c.md", "d e.txt"), hunks: fc.array(hunkOps, { minLength: 1, maxLength: 3 }) }),
  { minLength: 1, maxLength: 3 },
);

function buildPatch(files) {
  const out = [];
  for (const file of files) {
    out.push(`--- a/${file.name}`, `+++ b/${file.name}`);
    let oldLine = 1;
    let newLine = 1;
    for (const ops of file.hunks) {
      const hunk = buildHunk(ops, oldLine, newLine);
      out.push(hunk.text);
      oldLine += hunk.oldCount + 3;
      newLine += hunk.newCount + 3;
    }
  }
  return out.join("\n");
}

test("one parsed file per file header, whatever the hunk content looks like", () => {
  fc.assert(fc.property(patchFiles, (files) => {
    const parsed = parseUnifiedPatch(buildPatch(files));
    assert.ok(parsed);
    assert.equal(parsed.length, files.length);
    parsed.forEach((file, index) => assert.equal(file.newPath, `b/${files[index].name}`));
  }), { numRuns: 1500 });
});

test("parseUnifiedPatch never throws on arbitrary input", () => {
  fc.assert(fc.property(fc.string({ unit: fc.constantFrom(..."-+@ \n\\,0123ab"), maxLength: 80 }), (text) => {
    const parsed = parseUnifiedPatch(text);
    assert.ok(parsed === null || Array.isArray(parsed));
  }), { numRuns: 3000 });
});
