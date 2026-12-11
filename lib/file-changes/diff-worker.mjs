/**
 * Dedicated worker_threads entry for file-changes line counting and full diff
 * parsing. Keeps CPU-intensive jsdiff / @pierre/diffs computation and snapshot
 * blob reads completely off the Next/Node server main event loop.
 *
 * Plain ESM so Node loads it directly in dev, webpack standalone builds,
 * Tauri desktop staging (`prepare-desktop.mjs` copies `lib/file-changes/*.mjs`),
 * Windows, and `node:test`.
 */
import { parentPort } from "node:worker_threads";
import { createStoreWriter } from "./writer.mjs";
import {
  countLegacyPatchLines,
  countNetDiff,
  parseFullNetDiff,
  parseLegacyPatchDetail,
} from "./diff-core.mjs";

const writers = new Map();

function writerFor(agentDir) {
  let writer = writers.get(agentDir);
  if (!writer) {
    writer = createStoreWriter(agentDir);
    writers.set(agentDir, writer);
  }
  return writer;
}

function readSnapshotText(agentDir, hash, inlineText) {
  if (inlineText !== undefined) return inlineText;
  if (!hash || !agentDir) return null;
  const bytes = writerFor(agentDir).readBlob(hash);
  return bytes ? bytes.toString("utf8") : null;
}

function hasOrRestoreSnapshot(agentDir, hash, inlineText) {
  if (inlineText !== undefined) return inlineText !== null;
  if (!hash || !agentDir) return false;
  const writer = writerFor(agentDir);
  if (writer.hasBlob(hash)) return true;
  // A recently tombstoned blob is restored on read; only absent after restore is expired.
  return writer.readBlob(hash) !== null;
}

function handleStatsCaptured(task) {
  const { agentDir, status, beforeHash, afterHash, beforeText, afterText, timeoutMs } = task;

  if (status === "unchanged") {
    if (beforeHash && !hasOrRestoreSnapshot(agentDir, beforeHash, beforeText)) {
      return { status: "unavailable", statsStatus: "unavailable", added: null, removed: null, flags: ["snapshot-expired"] };
    }
    return { status: "unchanged", statsStatus: "ready", added: 0, removed: 0, flags: [] };
  }

  if (status === "renamed" && beforeHash && afterHash && beforeHash === afterHash) {
    if (!hasOrRestoreSnapshot(agentDir, beforeHash, beforeText)) {
      return { status: "unavailable", statsStatus: "unavailable", added: null, removed: null, flags: ["snapshot-expired"] };
    }
    return { status: "renamed", statsStatus: "ready", added: 0, removed: 0, flags: [] };
  }

  const hasBefore = Boolean(beforeHash || beforeText !== undefined);
  const hasAfter = Boolean(afterHash || afterText !== undefined);
  let oldText = "";
  let newText = "";
  if (status === "modified" || status === "renamed") {
    if (!hasBefore || !hasAfter) {
      return { status, statsStatus: "unavailable", added: null, removed: null, flags: [] };
    }
    const beforeLoaded = readSnapshotText(agentDir, beforeHash, beforeText);
    const afterLoaded = readSnapshotText(agentDir, afterHash, afterText);
    if (beforeLoaded === null || afterLoaded === null) {
      return { status: "unavailable", statsStatus: "unavailable", added: null, removed: null, flags: ["snapshot-expired"] };
    }
    oldText = beforeLoaded;
    newText = afterLoaded;
  } else if (status === "added") {
    if (!hasAfter) {
      return { status, statsStatus: "unavailable", added: null, removed: null, flags: [] };
    }
    const afterLoaded = readSnapshotText(agentDir, afterHash, afterText);
    if (afterLoaded === null) {
      return { status: "unavailable", statsStatus: "unavailable", added: null, removed: null, flags: ["snapshot-expired"] };
    }
    newText = afterLoaded;
  } else if (status === "deleted") {
    if (!hasBefore) {
      return { status, statsStatus: "unavailable", added: null, removed: null, flags: [] };
    }
    const beforeLoaded = readSnapshotText(agentDir, beforeHash, beforeText);
    if (beforeLoaded === null) {
      return { status: "unavailable", statsStatus: "unavailable", added: null, removed: null, flags: ["snapshot-expired"] };
    }
    oldText = beforeLoaded;
  } else {
    return { status, statsStatus: "unavailable", added: null, removed: null, flags: [] };
  }

  const counted = countNetDiff(oldText, newText, { timeoutMs });
  const flags = [];
  if (counted.lineEndingsNormalized) flags.push("line-endings-normalized");
  if (!counted.ok) {
    flags.push(counted.flag);
    return { status: "unavailable", statsStatus: "unavailable", added: null, removed: null, flags };
  }
  return {
    status,
    statsStatus: "ready",
    added: counted.added,
    removed: counted.removed,
    flags,
  };
}

function handleDetailCaptured(task) {
  const { agentDir, name, status, beforeHash, afterHash, beforeText, afterText, mode, timeoutMs } = task;

  if (mode === "snapshot-only") {
    const beforeLoaded = beforeHash || beforeText !== undefined ? readSnapshotText(agentDir, beforeHash, beforeText) : undefined;
    const afterLoaded = afterHash || afterText !== undefined ? readSnapshotText(agentDir, afterHash, afterText) : undefined;
    if (beforeLoaded === null || afterLoaded === null) {
      return {
        status: "unavailable",
        added: 0,
        removed: 0,
        flags: ["snapshot-expired"],
        fileDiff: undefined,
        beforeText: undefined,
        afterText: undefined,
      };
    }
    return {
      status,
      added: 0,
      removed: 0,
      flags: [],
      fileDiff: undefined,
      beforeText: beforeLoaded,
      afterText: afterLoaded,
    };
  }

  let hasBefore = false;
  let hasAfter = false;
  let oldText = "";
  let newText = "";

  if (status === "modified" || status === "renamed") {
    hasBefore = Boolean(beforeHash || beforeText !== undefined);
    hasAfter = Boolean(afterHash || afterText !== undefined);
    const beforeLoaded = hasBefore ? readSnapshotText(agentDir, beforeHash, beforeText) : null;
    const afterLoaded = hasAfter ? readSnapshotText(agentDir, afterHash, afterText) : null;
    if (beforeLoaded === null || afterLoaded === null) {
      return {
        status: "unavailable",
        added: 0,
        removed: 0,
        flags: ["snapshot-expired"],
        fileDiff: undefined,
        beforeText: undefined,
        afterText: undefined,
      };
    }
    oldText = beforeLoaded;
    newText = afterLoaded;
  } else if (status === "added") {
    hasAfter = Boolean(afterHash || afterText !== undefined);
    const afterLoaded = hasAfter ? readSnapshotText(agentDir, afterHash, afterText) : null;
    if (afterLoaded === null) {
      return {
        status: "unavailable",
        added: 0,
        removed: 0,
        flags: ["snapshot-expired"],
        fileDiff: undefined,
        beforeText: undefined,
        afterText: undefined,
      };
    }
    newText = afterLoaded;
  } else if (status === "deleted") {
    hasBefore = Boolean(beforeHash || beforeText !== undefined);
    const beforeLoaded = hasBefore ? readSnapshotText(agentDir, beforeHash, beforeText) : null;
    if (beforeLoaded === null) {
      return {
        status: "unavailable",
        added: 0,
        removed: 0,
        flags: ["snapshot-expired"],
        fileDiff: undefined,
        beforeText: undefined,
        afterText: undefined,
      };
    }
    oldText = beforeLoaded;
  } else if (status === "unchanged") {
    if (beforeHash || beforeText !== undefined) {
      const beforeLoaded = readSnapshotText(agentDir, beforeHash, beforeText);
      if (beforeLoaded === null) {
        return {
          status: "unavailable",
          added: 0,
          removed: 0,
          flags: ["snapshot-expired"],
          fileDiff: undefined,
          beforeText: undefined,
          afterText: undefined,
        };
      }
      return {
        status: "unchanged",
        added: 0,
        removed: 0,
        flags: [],
        fileDiff: undefined,
        beforeText: beforeLoaded,
        afterText: beforeLoaded,
      };
    }
    return {
      status: "unchanged",
      added: 0,
      removed: 0,
      flags: [],
      fileDiff: undefined,
      beforeText: undefined,
      afterText: undefined,
    };
  }

  const parsed = parseFullNetDiff(name, oldText, newText, beforeHash, afterHash, { timeoutMs });
  const flags = [];
  if (parsed.lineEndingsNormalized) flags.push("line-endings-normalized");
  if (!parsed.ok) {
    flags.push(parsed.flag);
    return {
      status: "unavailable",
      added: 0,
      removed: 0,
      flags,
      fileDiff: undefined,
      beforeText: hasBefore ? oldText : undefined,
      afterText: hasAfter ? newText : undefined,
    };
  }
  return {
    status,
    added: parsed.added,
    removed: parsed.removed,
    flags,
    fileDiff: parsed.fileDiff,
    beforeText: hasBefore ? oldText : undefined,
    afterText: hasAfter ? newText : undefined,
  };
}

function runTask(task) {
  switch (task.type) {
    case "stats-captured":
      return handleStatsCaptured(task);
    case "stats-legacy":
      return countLegacyPatchLines(task.patch);
    case "detail-captured":
      return handleDetailCaptured(task);
    case "detail-legacy":
      return parseLegacyPatchDetail(task.patch, task.singlePatch);
    default:
      throw new Error(`Unknown diff worker task type: ${String(task.type)}`);
  }
}

if (parentPort) {
  parentPort.on("message", (task) => {
    try {
      const result = runTask(task);
      parentPort.postMessage({ id: task.id, ok: true, result });
    } catch (error) {
      parentPort.postMessage({
        id: task.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
}
