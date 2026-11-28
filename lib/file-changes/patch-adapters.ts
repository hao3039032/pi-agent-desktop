/**
 * Format adapters between what a tool reported about its change and the
 * unified patch the diff library renders: pi's numbered edit diff
 * (`+12 text` / `-12 text`), apply_patch previews with line numbers, and
 * the V4A documents that carry none (kept as text). Browser-safe on purpose:
 * the chat's tool-call cards import this module, so it pulls in no Node
 * built-in, no SDK and no diff computation — only the shared row types and
 * the apply_patch parser. The server's transcript account (legacy.ts) reuses
 * the same adapters so both surfaces show one format.
 */
import type { ToolResultMessage } from "../types";
import { isApplyPatchToolName, isEditToolName } from "../tool-names";
import {
  applyPatchPreviewToFiles,
  getApplyPatchInputText,
  parseApplyPatchInput,
} from "../apply-patch";
import type { SplitDiffCell, SplitDiffFile, SplitDiffRow } from "../patch";

/**
 * Adapts the rows an apply_patch preview or a numbered edit diff produces
 * into a unified patch. Only rows that carry line numbers adapt: a hunk
 * header cannot be invented.
 */
export function rowsToUnifiedPatch(file: SplitDiffFile, displayPath: string): string | null {
  const oldPath = file.oldPath ?? file.newPath ?? displayPath;
  const newPath = file.newPath ?? file.oldPath ?? displayPath;
  const hunks: Array<{ start: { o: number; n: number }; lines: string[] }> = [];
  let current: (typeof hunks)[number] | null = null;
  for (const row of file.rows) {
    if (row.type === "hunk") continue;
    if (row.type === "gap") {
      current = null;
      continue;
    }
    const { left, right } = row;
    if (left.type !== "empty" && left.lineNo === null) return null;
    if (right.type !== "empty" && right.lineNo === null) return null;
    if (!current) {
      current = {
        start: {
          o: left.type === "empty" ? (right.lineNo ?? 1) : (left.lineNo ?? 1),
          n: right.type === "empty" ? (left.lineNo ?? 1) : (right.lineNo ?? 1),
        },
        lines: [],
      };
      hunks.push(current);
    }
    if (left.type === "context" && right.type === "context") {
      current.lines.push(` ${right.text}`);
      continue;
    }
    if (left.type !== "empty") current.lines.push(`-${left.text}`);
    if (right.type !== "empty") current.lines.push(`+${right.text}`);
  }
  if (hunks.length === 0) return null;
  const out = [`diff --git a/${oldPath} b/${newPath}`, `--- a/${oldPath}`, `+++ b/${newPath}`];
  for (const hunk of hunks) {
    const o = hunk.lines.filter((line) => !line.startsWith("+")).length;
    const n = hunk.lines.filter((line) => !line.startsWith("-")).length;
    // A side with no lines names the line before the hunk, as git writes it.
    out.push(`@@ -${o === 0 ? Math.max(hunk.start.o - 1, 0) : hunk.start.o},${o} +${n === 0 ? Math.max(hunk.start.n - 1, 0) : hunk.start.n},${n} @@`, ...hunk.lines);
  }
  return out.join("\n");
}

function cell(lineNo: number | null, text: string, type: SplitDiffCell["type"]): SplitDiffCell {
  return { lineNo, text, type };
}

/** pi's numbered edit diff (`+12 text` / `-12 text` / ` 7 text`) as split rows, keeping its line numbers. */
export function numberedDiffToRows(diff: string): SplitDiffFile | null {
  const rows: SplitDiffRow[] = [];
  let removed: SplitDiffCell[] = [];
  let added: SplitDiffCell[] = [];
  const flush = () => {
    const count = Math.max(removed.length, added.length);
    for (let index = 0; index < count; index += 1) {
      rows.push({ type: "line", left: removed[index] ?? cell(null, "", "empty"), right: added[index] ?? cell(null, "", "empty") });
    }
    removed = [];
    added = [];
  };
  for (const line of diff.split(/\r?\n/)) {
    const match = line.match(/^([+\- ])\s*(\d+) (.*)$/);
    if (!match) continue;
    const lineNo = Number(match[2]);
    const text = match[3] ?? "";
    if (match[1] === "+") added.push(cell(lineNo, text, "added"));
    else if (match[1] === "-") removed.push(cell(lineNo, text, "removed"));
    else {
      flush();
      rows.push({ type: "line", left: cell(lineNo, text, "context"), right: cell(lineNo, text, "context") });
    }
  }
  flush();
  return rows.length > 0 ? { rows } : null;
}

/** An edit call's unified patch as the tool reported it (its `patch`, or its numbered `diff` adapted). */
export function editPatch(result: ToolResultMessage | undefined): string | null {
  const details = result?.details;
  if (!details || typeof details !== "object" || Array.isArray(details)) return null;
  const record = details as { patch?: unknown; diff?: unknown };
  if (typeof record.patch === "string" && record.patch.includes("@@")) return record.patch;
  if (typeof record.diff === "string") {
    const rows = numberedDiffToRows(record.diff);
    if (rows) return rowsToUnifiedPatch(rows, "file");
  }
  return null;
}

/** The chat's own rendering of a tool call's diff uses the same adapters, so both surfaces show one format. */

export function toolCallDiffPatch(block: { toolName: string; input: Record<string, unknown>; rawInput?: string }, result: ToolResultMessage | undefined): { patch?: string; patchText?: string } | null {
  if (isEditToolName(block.toolName)) {
    const patch = editPatch(result);
    return patch ? { patch } : null;
  }
  if (!isApplyPatchToolName(block.toolName)) return null;
  const details = result && !result.isError ? result.details : undefined;
  const fromPreview = details ? applyPatchPreviewToFiles((details as { preview?: unknown }).preview) : null;
  if (fromPreview) {
    const patches = fromPreview.map((file) => rowsToUnifiedPatch(file, file.newPath ?? file.oldPath ?? "")).filter((patch): patch is string => Boolean(patch));
    if (patches.length === fromPreview.length) return { patch: patches.join("\n") };
  }
  const document = getApplyPatchInputText(block.input, block.rawInput);
  return parseApplyPatchInput(document) ? { patchText: document } : null;
}
