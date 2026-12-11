/**
 * Shared diff comparison & line-counting core for file-changes.
 *
 * Plain ESM on purpose so both the host (for unit tests/synchronous helpers)
 * and the dedicated worker_threads worker (`diff-worker.mjs`) run the exact
 * same limits, EOL normalization, and jsdiff options in dev, standalone Next
 * builds, Tauri desktop staging, and Windows without bundling or transpiling.
 *
 * Counting (`countNetDiff` / `countLegacyPatchLines`) never constructs a
 * FileDiffMetadata object or unified patch string; full detail parsing
 * (`parseFullNetDiff` / `parseLegacyPatchDetail`) uses the identical jsdiff
 * comparison options so card counts and viewer hunks always agree.
 */
import { diffLines } from "diff";
import { parseDiffFromFile, parsePatchFiles } from "@pierre/diffs";

/** Bump whenever line-counting or EOL comparison semantics change so hash caches invalidate. */
export const DIFF_COMPARE_VERSION = 1;
export const DIFF_TIMEOUT_MS = 200;
export const DIFF_LIST_BUDGET_MS = 500;
export const MAX_DIFF_CHARS = 2 * 1024 * 1024;
export const MAX_DIFF_LINES = 100_000;
export const MAX_DIFF_LINE_CHARS = 16_384;
export const MAX_EDIT_LENGTH = 2048;

/** Checks character, total-line, and single-line-length guards before diffing. */
export function withinDiffInputLimits(text) {
  if (text.length > MAX_DIFF_CHARS) return false;
  let lines = 1;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (i - start > MAX_DIFF_LINE_CHARS) return false;
    if (text.charCodeAt(i) === 10) {
      if (++lines > MAX_DIFF_LINES) return false;
      start = i + 1;
    }
  }
  return true;
}

/**
 * Exact line count matching jsdiff's `tokenize(value, { stripTrailingCr: true })`
 * without allocating a line array or rewriting the string. Used for pure adds
 * and pure deletes (one side empty).
 */
export function countLinesFast(text) {
  if (!text || text.length === 0) return 0;
  let newlines = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) newlines += 1;
  }
  return text.charCodeAt(text.length - 1) === 10 ? newlines : newlines + 1;
}

/** Lines one side of a parsed FileDiffMetadata gained or lost, by its hunks. */
export function diffLineCounts(fileDiff) {
  let added = 0;
  let removed = 0;
  for (const hunk of fileDiff.hunks) {
    added += hunk.additionLines;
    removed += hunk.deletionLines;
  }
  return { added, removed };
}

/**
 * Lightweight count-only line diff using the exact same input limits,
 * `stripTrailingCr: true` normalization, timeout, and maxEditLength as
 * `parseFullNetDiff`, without creating unified patch text or FileDiffMetadata.
 *
 * @param {string} beforeText
 * @param {string} afterText
 * @param {{ timeoutMs?: number, shortenedBudget?: boolean }} [options]
 * @returns {{ ok: true, added: number, removed: number, lineEndingsNormalized: boolean }
 *   | { ok: false, flag: "diff-too-complex" | "diff-deferred", lineEndingsNormalized: boolean }}
 */
export function countNetDiff(beforeText, afterText, options = {}) {
  const timeoutMs = options.timeoutMs ?? DIFF_TIMEOUT_MS;
  const shortened = Boolean(options.shortenedBudget);
  const lineEndingsNormalized = beforeText.includes("\r\n") || afterText.includes("\r\n");

  if (!withinDiffInputLimits(beforeText) || !withinDiffInputLimits(afterText)) {
    return { ok: false, flag: "diff-too-complex", lineEndingsNormalized };
  }
  if (timeoutMs <= 0) {
    return { ok: false, flag: "diff-deferred", lineEndingsNormalized };
  }
  if (beforeText.length === 0 && afterText.length === 0) {
    return { ok: true, added: 0, removed: 0, lineEndingsNormalized };
  }
  if (beforeText.length === 0) {
    return { ok: true, added: countLinesFast(afterText), removed: 0, lineEndingsNormalized };
  }
  if (afterText.length === 0) {
    return { ok: true, added: 0, removed: countLinesFast(beforeText), lineEndingsNormalized };
  }

  let parts;
  try {
    parts = diffLines(beforeText, afterText, {
      stripTrailingCr: true,
      timeout: timeoutMs,
      maxEditLength: MAX_EDIT_LENGTH,
    });
  } catch {
    return { ok: false, flag: shortened ? "diff-deferred" : "diff-too-complex", lineEndingsNormalized };
  }

  if (!parts) {
    return { ok: false, flag: shortened ? "diff-deferred" : "diff-too-complex", lineEndingsNormalized };
  }

  let added = 0;
  let removed = 0;
  for (const part of parts) {
    if (part.added) added += part.count ?? 0;
    else if (part.removed) removed += part.count ?? 0;
  }
  return { ok: true, added, removed, lineEndingsNormalized };
}

/**
 * Bounded @pierre/diffs full parse for detail view. Original snapshot strings
 * are never normalized or rewritten.
 *
 * @param {string} name
 * @param {string} beforeText
 * @param {string} afterText
 * @param {string | undefined} beforeHash
 * @param {string | undefined} afterHash
 * @param {{ timeoutMs?: number, shortenedBudget?: boolean }} [options]
 * @returns {{ ok: true, fileDiff: import("@pierre/diffs").FileDiffMetadata, added: number, removed: number, lineEndingsNormalized: boolean }
 *   | { ok: false, flag: "diff-too-complex" | "diff-deferred", lineEndingsNormalized: boolean }}
 */
export function parseFullNetDiff(name, beforeText, afterText, beforeHash, afterHash, options = {}) {
  const timeoutMs = options.timeoutMs ?? DIFF_TIMEOUT_MS;
  const shortened = Boolean(options.shortenedBudget);
  const lineEndingsNormalized = beforeText.includes("\r\n") || afterText.includes("\r\n");

  if (!withinDiffInputLimits(beforeText) || !withinDiffInputLimits(afterText)) {
    return { ok: false, flag: "diff-too-complex", lineEndingsNormalized };
  }
  if (timeoutMs <= 0) {
    return { ok: false, flag: "diff-deferred", lineEndingsNormalized };
  }

  const parseOptions = {
    preferredDiffLib: "jsdiff",
    stripTrailingCr: true,
    disableLineMatching: true,
    timeout: timeoutMs,
    maxEditLength: beforeText && afterText ? MAX_EDIT_LENGTH : 2 * MAX_DIFF_LINES,
  };
  let fileDiff;
  try {
    fileDiff = parseDiffFromFile(
      { name, contents: beforeText, ...(beforeHash ? { cacheKey: beforeHash } : {}) },
      { name, contents: afterText, ...(afterHash ? { cacheKey: afterHash } : {}) },
      parseOptions,
      true,
    );
  } catch {
    return { ok: false, flag: shortened ? "diff-deferred" : "diff-too-complex", lineEndingsNormalized };
  }

  const { added, removed } = diffLineCounts(fileDiff);
  return { ok: true, fileDiff, added, removed, lineEndingsNormalized };
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Count-only scanner for legacy unified patches: avoids allocating
 * FileDiffMetadata, hunkContent arrays, or line tables during stats requests,
 * while following unified-diff hunk bounds so file headers and metadata lines
 * (`---`, `+++`, `\ No newline at end of file`) are never miscounted.
 *
 * @param {string} patch
 * @returns {{ added: number, removed: number }}
 */
export function countLegacyPatchLines(patch) {
  if (!patch) return { added: 0, removed: 0 };
  let added = 0;
  let removed = 0;
  let inHunk = false;
  let expectedOld = 0;
  let expectedNew = 0;
  let seenOld = 0;
  let seenNew = 0;

  let index = 0;
  const len = patch.length;
  while (index < len) {
    let end = patch.indexOf("\n", index);
    if (end === -1) end = len;
    let lineEnd = end;
    if (lineEnd > index && patch.charCodeAt(lineEnd - 1) === 13) lineEnd -= 1;
    const line = patch.slice(index, lineEnd);
    index = end + 1;

    if (line.startsWith("@@ ")) {
      const match = HUNK_HEADER_RE.exec(line);
      if (match) {
        inHunk = true;
        expectedOld = match[2] !== undefined ? Number(match[2]) : 1;
        expectedNew = match[4] !== undefined ? Number(match[4]) : 1;
        seenOld = 0;
        seenNew = 0;
        continue;
      }
    }

    if (!inHunk) continue;

    const first = line.charCodeAt(0);
    // `\` metadata line (e.g. "\ No newline at end of file") does not count against hunk bounds.
    if (first === 92) continue;

    if (seenOld >= expectedOld && seenNew >= expectedNew) {
      inHunk = false;
      continue;
    }

    if (first === 43) { // '+'
      added += 1;
      seenNew += 1;
    } else if (first === 45) { // '-'
      removed += 1;
      seenOld += 1;
    } else if (first === 32 || line.length === 0) { // ' ' context line (or empty line)
      seenOld += 1;
      seenNew += 1;
    } else {
      inHunk = false;
    }
  }

  return { added, removed };
}

/**
 * Full parse of a legacy unified patch for detail view.
 *
 * @param {string} patch
 * @param {boolean} singlePatch
 * @returns {{ added: number, removed: number, fileDiff?: import("@pierre/diffs").FileDiffMetadata }}
 */
export function parseLegacyPatchDetail(patch, singlePatch = true) {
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
    return { added, removed, fileDiff: singlePatch && files.length === 1 ? files[0] : undefined };
  } catch {
    return { added: 0, removed: 0 };
  }
}
