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
import type { FileDiffMetadata } from "@pierre/diffs";
import type { AssistantContentBlock, SessionEntry, ToolResultMessage } from "../types";
import { editPatch, rowsToUnifiedPatch } from "./patch-adapters";
import { parseLegacyPatchDetail } from "./diff-core.mjs";
import type { ChangeStatsStatus, LegacyChange } from "./types";
import { isApplyPatchToolName, isEditToolName, isWriteToolName } from "../tool-names";
import { resolveLocalFilePath } from "../file-links";
import {
  applyPatchPreviewToFiles,
  applyPatchResultHasFailures,
  getApplyPatchAppliedFiles,
  getApplyPatchInputText,
  parseApplyPatchInput,
} from "../apply-patch";

const NUMBERED_DIFF_LINE_RE = /^[+\- ]\s*\d+ /m;

/** A tool-call block as the app names its fields, whether the entry was normalized or still holds pi's file names. */
function callBlock(block: AssistantContentBlock): { toolName: string; toolCallId: string; input: Record<string, unknown>; rawInput?: string } | null {
  if (block.type !== "toolCall") return null;
  const raw = block as unknown as Record<string, unknown>;
  const toolName = typeof raw.toolName === "string" ? raw.toolName : typeof raw.name === "string" ? raw.name : "";
  const toolCallId = typeof raw.toolCallId === "string" ? raw.toolCallId : typeof raw.id === "string" ? raw.id : "";
  const input = (raw.input && typeof raw.input === "object" && !Array.isArray(raw.input) ? raw.input : raw.arguments) as Record<string, unknown> | undefined;
  return { toolName, toolCallId, input: input ?? {}, rawInput: typeof raw.rawInput === "string" ? raw.rawInput : undefined };
}

function hasEditPatchQuick(result: ToolResultMessage | undefined): boolean {
  const details = result?.details;
  if (!details || typeof details !== "object" || Array.isArray(details)) return false;
  const record = details as { patch?: unknown; diff?: unknown };
  if (typeof record.patch === "string" && record.patch.includes("@@")) return true;
  if (typeof record.diff === "string" && NUMBERED_DIFF_LINE_RE.test(record.diff)) return true;
  return false;
}

interface PreviewTargetMeta {
  target: string;
  hasPatch: boolean;
}

function extractPreviewMetadataQuick(preview: unknown): PreviewTargetMeta[] | null {
  if (!preview || typeof preview !== "object" || Array.isArray(preview)) return null;
  const rawFiles = (preview as Record<string, unknown>).files;
  if (!Array.isArray(rawFiles)) return null;
  const out: PreviewTargetMeta[] = [];
  for (const rawFile of rawFiles) {
    if (!rawFile || typeof rawFile !== "object" || Array.isArray(rawFile)) continue;
    const entry = rawFile as { filePath?: unknown; movePath?: unknown; operation?: unknown; diff?: unknown };
    if (typeof entry.filePath !== "string" || typeof entry.diff !== "string") continue;
    if (!NUMBERED_DIFF_LINE_RE.test(entry.diff)) continue;
    const isDelete = entry.operation === "delete";
    const target = isDelete ? entry.filePath : (typeof entry.movePath === "string" && entry.movePath ? entry.movePath : entry.filePath);
    out.push({ target, hasPatch: true });
  }
  return out.length > 0 ? out : null;
}

function extractV4ATargetsQuick(document: string): string[] | null {
  if (!document.includes("*** Begin Patch") && !/\*\*\* (?:Add|Delete|Update) File: /.test(document)) {
    return null;
  }
  const targets: Array<{ target: string; hasBody: boolean; op: "add" | "delete" | "update" }> = [];
  let current: { target: string; hasBody: boolean; op: "add" | "delete" | "update" } | null = null;
  let index = 0;
  const len = document.length;
  while (index < len) {
    let end = document.indexOf("\n", index);
    if (end === -1) end = len;
    let lineEnd = end;
    if (lineEnd > index && document.charCodeAt(lineEnd - 1) === 13) lineEnd -= 1;
    const rawLine = document.slice(index, lineEnd);
    index = end + 1;

    if (rawLine.startsWith("*** ")) {
      const header = /^\*\*\* (Add|Delete|Update) File: (.+)$/.exec(rawLine);
      if (header) {
        const op = header[1].toLowerCase() as "add" | "delete" | "update";
        current = { target: header[2].trim(), hasBody: false, op };
        targets.push(current);
        continue;
      }
      if (rawLine.startsWith("*** Move to: ")) {
        const movePath = rawLine.slice("*** Move to: ".length).trim();
        if (current && current.op === "update" && movePath) current.target = movePath;
      }
      continue;
    }
    if (!current || current.hasBody) continue;
    if (current.op === "update" && rawLine.startsWith("@@")) continue;
    if (rawLine.length > 0) current.hasBody = true;
  }
  const nonEmpty = targets.filter((item) => item.hasBody && item.target).map((item) => item.target);
  return nonEmpty.length > 0 ? nonEmpty : null;
}

export interface LegacyChangeMetadata {
  path: string;
  kind: "partial" | "post-only" | "unavailable";
  statsStatus: ChangeStatsStatus;
  added: number | null;
  removed: number | null;
  revision: string;
}

/**
 * Lightweight legacy metadata for a turn: identifies affected paths and kinds
 * (`partial` / `post-only` / `unavailable`) without running `parsePatchFiles`,
 * `rowsToUnifiedPatch`, or full V4A diff parsing.
 */
export function legacyChangeMetadataForTurn(entries: SessionEntry[], cwd: string | undefined): LegacyChangeMetadata[] {
  const byPath = new Map<string, { path: string; kind: "partial" | "post-only" | "unavailable"; callIds: string[] }>();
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
      const record = (rawPath: string, update: (change: { path: string; kind: "partial" | "post-only" | "unavailable"; callIds: string[] }) => void) => {
        const filePath = resolveLocalFilePath(rawPath, cwd);
        if (!filePath) return;
        let change = byPath.get(filePath);
        if (!change) {
          change = { path: filePath, kind: "unavailable", callIds: [] };
          byPath.set(filePath, change);
        }
        change.callIds.push(block.toolCallId);
        update(change);
      };
      if (isWrite) {
        const content = input.content;
        record(String(input.path ?? input.file_path ?? ""), (change) => {
          if (typeof content === "string") change.kind = "post-only";
        });
        continue;
      }
      if (isEdit) {
        record(String(input.path ?? input.file_path ?? ""), (change) => {
          if (hasEditPatchQuick(result)) change.kind = "partial";
        });
        continue;
      }
      const details = result && !result.isError ? result.details : undefined;
      const fromPreview = details ? extractPreviewMetadataQuick((details as { preview?: unknown }).preview) : null;
      if (fromPreview) {
        for (const file of fromPreview) {
          record(file.target, (change) => {
            if (file.hasPatch) change.kind = "partial";
          });
        }
        continue;
      }
      const document = getApplyPatchInputText(input, block.rawInput);
      const fromInput = extractV4ATargetsQuick(document);
      if (fromInput) {
        for (const target of fromInput) {
          record(target, (change) => {
            change.kind = "unavailable";
          });
        }
      }
    }
  }
  const out: LegacyChangeMetadata[] = [];
  for (const change of byPath.values()) {
    const statsStatus: ChangeStatsStatus = change.kind === "partial" ? "pending" : "unavailable";
    out.push({
      path: change.path,
      kind: change.kind,
      statsStatus,
      added: null,
      removed: null,
      revision: `l|${change.kind}|${change.callIds.join(",")}`,
    });
  }
  return out;
}

export interface LegacyRawChange {
  path: string;
  kind: "partial" | "post-only" | "unavailable";
  toolName: string;
  toolCallId: string;
  patch?: string;
  singlePatch: boolean;
  afterText?: string;
  patchText?: string;
  revision: string;
}

/**
 * Extracts raw patches and written contents for one legacy turn without
 * invoking `@pierre/diffs`'s `parsePatchFiles`. Used by on-demand worker stats
 * and detail handlers so legacy parsing stays off the server main thread.
 */
export function legacyRawChangesForTurn(entries: SessionEntry[], cwd: string | undefined): LegacyRawChange[] {
  const byPath = new Map<string, {
    path: string;
    kind: "partial" | "post-only" | "unavailable";
    toolName: string;
    toolCallId: string;
    patches: string[];
    texts: string[];
    tools: Set<string>;
    callIds: string[];
  }>();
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
      const record = (rawPath: string, update: (change: {
        path: string;
        kind: "partial" | "post-only" | "unavailable";
        toolName: string;
        toolCallId: string;
        patches: string[];
        texts: string[];
        tools: Set<string>;
        callIds: string[];
      }) => void) => {
        const filePath = resolveLocalFilePath(rawPath, cwd);
        if (!filePath) return;
        let change = byPath.get(filePath);
        if (!change) {
          change = { path: filePath, kind: "unavailable", toolName, toolCallId: block.toolCallId, patches: [], texts: [], tools: new Set(), callIds: [] };
          byPath.set(filePath, change);
        }
        change.tools.add(toolName);
        change.callIds.push(block.toolCallId);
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
  const out: LegacyRawChange[] = [];
  for (const change of byPath.values()) {
    const patch = change.kind === "partial" && change.patches.length > 0 ? change.patches.join("\n") : undefined;
    out.push({
      path: change.path,
      kind: change.kind,
      toolName: [...change.tools].join(", "),
      toolCallId: change.toolCallId,
      patch,
      singlePatch: change.patches.length === 1,
      afterText: change.kind === "post-only" ? change.texts.at(-1) : undefined,
      patchText: change.kind === "unavailable" ? change.texts.at(-1) : undefined,
      revision: `l|${change.kind}|${change.callIds.join(",")}`,
    });
  }
  return out;
}

/**
 * Synchronous legacy changes with parsed patches (retained for unit tests).
 * Production HTTP routes use `legacyChangeMetadataForTurn` for lists and
 * `legacyRawChangesForTurn` + worker pool for stats/details.
 */
export function legacyChangesForTurn(entries: SessionEntry[], cwd: string | undefined): LegacyChange[] {
  return legacyRawChangesForTurn(entries, cwd).map((raw) => {
    let added = 0;
    let removed = 0;
    let fileDiff: FileDiffMetadata | undefined;
    if (raw.kind === "partial" && raw.patch) {
      const parsed = parseLegacyPatchDetail(raw.patch, raw.singlePatch);
      added = parsed.added;
      removed = parsed.removed;
      fileDiff = parsed.fileDiff;
    }
    return {
      path: raw.path,
      kind: raw.kind,
      toolName: raw.toolName,
      toolCallId: raw.toolCallId,
      added,
      removed,
      patch: raw.patch,
      fileDiff,
      afterText: raw.afterText,
      patchText: raw.patchText,
    };
  });
}

export function relativeDisplayPath(filePath: string, cwd: string | undefined): string {
  if (!cwd) return filePath;
  const relative = path.relative(cwd, filePath);
  return relative && !relative.startsWith("..") ? relative : filePath;
}
