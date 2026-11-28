/**
 * Changes of sessions the capture never saw (older history, or a capture
 * that could not write): derived from the transcript's own tool calls and
 * reports, and labelled as such. What the transcript holds is never a full
 * before/after: an `edit` reports a unified or numbered patch of its hunks
 * (a partial diff), a `write` holds the content it wrote and nothing about
 * what it replaced, an apply_patch call holds a V4A document without line
 * numbers. So nothing here is presented as an exact diff, and nothing is
 * filled from today's disk or HEAD.
 */
import path from "path";
import { parsePatchFiles, type FileDiffMetadata } from "@pierre/diffs";
import type { AssistantContentBlock, SessionEntry, ToolResultMessage } from "../types";
import { editPatch, rowsToUnifiedPatch } from "./patch-adapters";
import type { LegacyChange } from "./types";
import { diffLineCounts } from "./net-change";
import { isApplyPatchToolName, isEditToolName, isWriteToolName } from "../tool-names";
import { resolveLocalFilePath } from "../file-links";
import {
  applyPatchPreviewToFiles,
  applyPatchResultHasFailures,
  getApplyPatchAppliedFiles,
  getApplyPatchInputText,
  parseApplyPatchInput,
} from "../apply-patch";

function countPatch(patch: string): { added: number; removed: number; fileDiff?: FileDiffMetadata } {
  try {
    const parsed = parsePatchFiles(patch, { throwOnError: false });
    const files = parsed.flatMap((entry) => entry.files);
    let added = 0;
    let removed = 0;
    for (const file of files) {
      const counts = diffLineCounts(file);
      added += counts.added;
      removed += counts.removed;
    }
    return { added, removed, fileDiff: files.length === 1 ? files[0] : undefined };
  } catch {
    return { added: 0, removed: 0 };
  }
}

/** A tool-call block as the app names its fields, whether the entry was normalized or still holds pi's file names. */
function callBlock(block: AssistantContentBlock): { toolName: string; toolCallId: string; input: Record<string, unknown>; rawInput?: string } | null {
  if (block.type !== "toolCall") return null;
  const raw = block as unknown as Record<string, unknown>;
  const toolName = typeof raw.toolName === "string" ? raw.toolName : typeof raw.name === "string" ? raw.name : "";
  const toolCallId = typeof raw.toolCallId === "string" ? raw.toolCallId : typeof raw.id === "string" ? raw.id : "";
  const input = (raw.input && typeof raw.input === "object" && !Array.isArray(raw.input) ? raw.input : raw.arguments) as Record<string, unknown> | undefined;
  return { toolName, toolCallId, input: input ?? {}, rawInput: typeof raw.rawInput === "string" ? raw.rawInput : undefined };
}

/**
 * The changes a turn's tool calls describe, one entry per path. Failed calls
 * count only when their result says nothing was applied (an apply_patch with
 * per-file failures); an errored edit may still have changed the file, and
 * the transcript cannot tell, so it is kept like any other step.
 */
export function legacyChangesForTurn(entries: SessionEntry[], cwd: string | undefined): LegacyChange[] {
  const byPath = new Map<string, LegacyChange & { patches: string[]; texts: string[]; tools: Set<string> }>();
  const results = new Map<string, ToolResultMessage>();
  for (const entry of entries) {
    if (entry.type !== "message" || !entry.message) continue;
    const message = entry.message as ToolResultMessage;
    if (message.role === "toolResult") results.set(message.toolCallId, message);
  }
  for (const entry of entries) {
    if (entry.type !== "message" || !entry.message) continue;
    const message = entry.message;
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const rawBlock of message.content as AssistantContentBlock[]) {
      const block = callBlock(rawBlock);
      if (!block) continue;
      const toolName = block.toolName;
      const isWrite = isWriteToolName(toolName);
      const isEdit = isEditToolName(toolName);
      const isPatch = isApplyPatchToolName(toolName);
      if (!isWrite && !isEdit && !isPatch) continue;
      const result = results.get(block.toolCallId);
      if (isPatch && result && applyPatchResultHasFailures(result.details) && !getApplyPatchAppliedFiles(result.details)?.length) continue;
      const input = block.input ?? {};
      const record = (rawPath: string, update: (change: LegacyChange & { patches: string[]; texts: string[]; tools: Set<string> }) => void) => {
        const filePath = resolveLocalFilePath(rawPath, cwd);
        if (!filePath) return;
        let change = byPath.get(filePath);
        if (!change) {
          change = { path: filePath, kind: "unavailable", toolName, toolCallId: block.toolCallId, added: 0, removed: 0, patches: [], texts: [], tools: new Set() };
          byPath.set(filePath, change);
        }
        change.tools.add(toolName);
        update(change);
      };
      if (isWrite) {
        const content = input.content;
        record(String(input.path ?? input.file_path ?? ""), (change) => {
          if (typeof content === "string") {
            change.kind = "post-only";
            change.texts.push(content);
          }
        });
        continue;
      }
      if (isEdit) {
        record(String(input.path ?? input.file_path ?? ""), (change) => {
          const patch = editPatch(result);
          if (patch) {
            change.kind = "partial";
            change.patches.push(patch);
          }
        });
        continue;
      }
      // apply_patch: the applied preview carries line numbers; the V4A input does not.
      const details = result && !result.isError ? result.details : undefined;
      const fromPreview = details ? applyPatchPreviewToFiles((details as { preview?: unknown }).preview) : null;
      if (fromPreview) {
        for (const file of fromPreview) {
          const target = file.newPath ?? file.oldPath ?? "";
          const patch = rowsToUnifiedPatch(file, target);
          record(target, (change) => {
            if (patch) {
              change.kind = "partial";
              change.patches.push(patch);
            }
          });
        }
        continue;
      }
      const document = getApplyPatchInputText(input, block.rawInput);
      const fromInput = parseApplyPatchInput(document);
      if (fromInput) {
        for (const file of fromInput) {
          record(file.newPath ?? file.oldPath ?? "", (change) => {
            change.kind = "unavailable";
            change.texts.push(document);
          });
        }
      }
    }
  }
  const changes: LegacyChange[] = [];
  for (const change of byPath.values()) {
    const { patches, texts, tools, ...rest } = change;
    let patch: string | undefined;
    let fileDiff: FileDiffMetadata | undefined;
    let added = 0;
    let removed = 0;
    if (change.kind === "partial" && patches.length > 0) {
      patch = patches.join("\n");
      const counts = countPatch(patch);
      ({ added, removed } = counts);
      if (patches.length === 1) fileDiff = counts.fileDiff;
    }
    changes.push({
      ...rest,
      toolName: [...tools].join(", "),
      added,
      removed,
      patch,
      fileDiff,
      afterText: change.kind === "post-only" ? texts.at(-1) : undefined,
      patchText: change.kind === "unavailable" ? texts.at(-1) : undefined,
    });
  }
  return changes;
}

export function relativeDisplayPath(filePath: string, cwd: string | undefined): string {
  if (!cwd) return filePath;
  const relative = path.relative(cwd, filePath);
  return relative && !relative.startsWith("..") ? relative : filePath;
}
