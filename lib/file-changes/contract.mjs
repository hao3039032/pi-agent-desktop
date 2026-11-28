/**
 * Shared contract of the file-changes sidecar store: the layout, the record
 * schema, the budgets, the capture scope and the sensitive-path rule. Both
 * sides import it — the capture extension writes from inside the pi child
 * (lib/pi-rpc/assets/pi-web-file-changes.mjs) and the host reads
 * (lib/file-changes/store.ts) — so it stays plain JavaScript with no imports
 * beyond node builtins, and nothing here touches the network or a session
 * file. pi sessions are never modified: every byte lives under
 * `<agentDir>/pi-web/file-changes/`.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Bump when the record shape changes in a way a reader must not misread. */
export const FILE_CHANGES_VERSION = 1;

/**
 * A file's content at one moment.
 *
 * `captured` holds the sha256 of the bytes in the blob store. `absent` means
 * the path did not exist. `binary`, `oversize`, `unreadable`, `sensitive` and
 * `out-of-scope` say why text was not kept. `skipped` is a budget miss.
 * `pending` is written before a tool runs and replaced once it finished; a
 * reader that still sees it, or `unknown`, must treat the content as never
 * read (crash, kill, no baseline) — never as the file's current content.
 *
 * @typedef {object} FileChangeSnapshot
 * @property {"captured"|"absent"|"binary"|"oversize"|"unreadable"|"sensitive"|"out-of-scope"|"skipped"|"pending"|"unknown"} state
 * @property {string} [hash]
 * @property {number} [size]
 * @property {string} [error]
 * @property {"disk"|"baseline"|"git-head"} [origin] Where the bytes came from: the file when a call finished, the run's baseline copy, or the baseline commit's object store (which can differ from the disk bytes: line-ending conversion, filters).
 */

/**
 * One tool call's effect on one path. `kind: "tool"` is a call whose argument
 * named the path (write, edit, apply_patch); `kind: "detected"` is a change
 * found by comparing the project manifest around a call that may write
 * anywhere (a shell, a formatter), so it is attributed to that call's time
 * window only (`duringToolCallId`), never claimed as the agent's own doing.
 *
 * @typedef {object} FileChangeRecord
 * @property {number} v
 * @property {string} id
 * @property {string} sessionId
 * @property {string} runId The prompt run (before_agent_start → agent_settled); retries and steers stay in it.
 * @property {string} cwd
 * @property {string} path
 * @property {string|null} anchorEntryId The displayed turn's anchor entry (latest group anchor in the branch when the call started).
 * @property {string|null} assistantEntryId The assistant entry holding the tool call (the parent call's for a nested call).
 * @property {string|null} resultEntryId The toolResult entry (filled at turn_end).
 * @property {string} toolCallId
 * @property {string} [parentToolCallId]
 * @property {string} toolName
 * @property {"tool"|"detected"} kind
 * @property {string|null} [duringToolCallId]
 * @property {string|null} [duringToolName]
 * @property {FileChangeSnapshot} before For a rename, the moved file's content at its old path.
 * @property {FileChangeSnapshot} after
 * @property {FileChangeSnapshot} [targetBefore] For a rename, the destination path's state before the call.
 * @property {string} [renamedFrom] Set when the tool reported a move (apply_patch `Move to`).
 * @property {boolean} [isError]
 * @property {boolean} [interrupted] The call was aborted or the process died before its postimage was read.
 * @property {boolean} [outsideProject]
 * @property {number} time
 */

/**
 * @typedef {object} FileChangeRun
 * @property {string} runId
 * @property {number} startedAt
 * @property {number} [settledAt]
 * @property {string|null} anchorEntryId
 * @property {string} [scope] What the run was allowed to look at: project, chat-folder, none.
 * @property {string[]} flags Why a capture is incomplete or approximate (store-write-failed, manifest-unavailable, baseline-partial, detection-by-stat, …); informational ones are listed in INFORMATIONAL_FLAGS.
 */

/**
 * @typedef {object} FileChangeChangeHolding
 * @property {number} since When the run that needs these blobs started.
 * @property {string[]} hashes Blobs the run wrote that no record cites yet.
 */

/**
 * The session's sidecar. `holding` is the retention protocol with the
 * collector: a run names every blob it still needs (its baseline copies) here
 * before any record cites it, and releases the entry once its records are
 * written, so a collector in another process never removes a baseline a live
 * run is about to diff against. `parentSessionId` keeps a deleted source
 * session's history reachable for the forks that still hold its entries.
 *
 * @typedef {object} FileChangeSessionFile
 * @property {number} v
 * @property {string} sessionId
 * @property {string} cwd
 * @property {number} updatedAt
 * @property {Record<string, FileChangeRun>} runs
 * @property {FileChangeRecord[]} records
 * @property {Record<string, FileChangeChangeHolding>} [holding]
 * @property {string} [parentSessionId]
 */

export const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
export const MAX_BASELINE_FILES = 1000;
export const MAX_BASELINE_BYTES = 32 * 1024 * 1024;
export const MAX_RUN_BLOB_BYTES = 64 * 1024 * 1024;
export const MAX_MANIFEST_ENTRIES = 20000;
export const MAX_DETECTED_PER_RUN = 500;
export const MAX_WALK_DEPTH = 32;
export const GIT_TIMEOUT_MS = 5000;

/** Flags that describe precision rather than a failure; a healthy run may carry them. */
export const INFORMATIONAL_FLAGS = ["detection-by-stat", "preimage-from-git"];

/**
 * Credential stores and key material whose content is never copied into the
 * store. The home entries mirror lib/credential-paths.ts, which the host
 * enforces again when serving; the project-level names (`.env*` save the
 * template forms, `auth.json`, key files by extension or name) go further
 * than the file viewer on purpose: a snapshot is a second copy of the secret
 * outside the project, not a view of it.
 */
export const SENSITIVE_HOME_PATHS = [
  ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker/config.json", ".config/gcloud",
  ".config/gh/hosts.yml", ".password-store", ".netrc", ".git-credentials", ".pgpass", ".npmrc",
];
export const SENSITIVE_AGENT_PATHS = ["auth.json", "models.json", "pi-web", "web-push.json"];
export const SENSITIVE_FILE_NAMES = [
  "auth.json", "credentials", "credentials.json", ".netrc", ".npmrc", ".htpasswd",
  "secrets.json", "secrets.yaml", "secrets.yml", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519",
];
const SENSITIVE_EXTENSIONS = [".pem", ".key", ".p12", ".pfx", ".keystore", ".jks"];
const ENV_TEMPLATE_SUFFIXES = ["example", "sample", "template", "defaults"];
const caseInsensitiveFs = process.platform === "darwin" || process.platform === "win32";

function fold(value) {
  const resolved = path.resolve(value);
  return caseInsensitiveFs ? resolved.toLowerCase() : resolved;
}

function isUnder(target, base) {
  return target === base || target.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
}

function isSensitiveName(target) {
  const name = path.basename(target);
  const lower = caseInsensitiveFs ? name.toLowerCase() : name;
  if (SENSITIVE_FILE_NAMES.includes(lower)) return true;
  if (SENSITIVE_EXTENSIONS.includes(path.extname(lower))) return true;
  if (lower === ".env" || lower.startsWith(".env.")) {
    const suffix = lower.slice(".env.".length).toLowerCase();
    return !ENV_TEMPLATE_SUFFIXES.some((ending) => suffix === ending || suffix.endsWith(`.${ending}`));
  }
  return false;
}

/**
 * Whether a path's content must not be captured. Checked on the path as
 * written and on its real location, so a link inside the project cannot
 * lead into a credential store.
 * @param {string} target
 * @param {string} home
 * @param {string} agentDir
 * @param {string} [realTarget]
 */
export function isSensitivePath(target, home = os.homedir(), agentDir = path.join(home, ".pi", "agent"), realTarget) {
  const entries = [
    ...SENSITIVE_HOME_PATHS.map((entry) => path.join(home, entry)),
    ...SENSITIVE_AGENT_PATHS.map((entry) => path.join(agentDir, entry)),
  ].map(fold);
  const candidates = [fold(target)];
  if (realTarget) candidates.push(fold(realTarget));
  return candidates.some((candidate) => isSensitiveName(candidate)
    || entries.some((entry) => isUnder(candidate, entry)));
}

/**
 * The store's root for an agent directory (the same `pi-web` folder the app's
 * settings live in).
 */
export function fileChangesRoot(agentDir) {
  return path.join(agentDir, "pi-web", "file-changes");
}

export function blobsRoot(root) {
  return path.join(root, "blobs");
}

/** @param {string} root @param {string} hash */
export function blobPath(root, hash) {
  return path.join(blobsRoot(root), hash.slice(0, 2), hash);
}

/** @param {string} root @param {string} sessionId */
export function sessionRecordsPath(root, sessionId) {
  return path.join(root, "sessions", `${sessionId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
}

/** @param {Buffer | string} bytes */
export function sha256Hex(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

/**
 * Whether a file's first bytes make it a text file (git's test: a NUL in the
 * first 8000 bytes, a UTF-16 BOM exempt). Invalid UTF-8 alone stays text.
 * @param {Buffer} bytes
 */
export function looksBinary(bytes) {
  const head = bytes.subarray(0, 8000);
  if (head.length >= 2 && head[0] === 0xff && head[1] === 0xfe) return false;
  if (head.length >= 2 && head[0] === 0xfe && head[1] === 0xff) return false;
  return head.includes(0);
}

/** The built-in write/edit resolve paths like pi's resolveToCwd; other tools keep their text verbatim. */
export function resolveToolPath(raw, cwd, { stripAtPrefix }) {
  let value = raw;
  if (stripAtPrefix && value.startsWith("@")) value = value.slice(1);
  if (value === "~") return path.resolve(os.homedir());
  if (value.startsWith("~/") || value.startsWith("~\\")) return path.resolve(path.join(os.homedir(), value.slice(2)));
  return path.resolve(cwd, value);
}

const WRITE_TOOL_NAMES = new Set(["write"]);
const EDIT_TOOL_NAMES = new Set(["edit"]);

/** Whether a tool call names the files it changes (write, edit, apply_patch forms). */
export function isExplicitWriteToolName(toolName) {
  const name = String(toolName ?? "").toLowerCase();
  return WRITE_TOOL_NAMES.has(name) || EDIT_TOOL_NAMES.has(name)
    || name === "apply_patch" || name.startsWith("apply_patch_") || name.endsWith(".apply_patch") || name.endsWith("_apply_patch");
}

/** Built-ins that only read: no manifest pass runs around them. */
export function isReadOnlyBuiltin(toolName) {
  const name = String(toolName ?? "").toLowerCase();
  return name === "read" || name === "grep" || name === "find" || name === "ls";
}

/**
 * The paths an explicit write call addresses, resolved the way the tool
 * resolves them. apply_patch documents are Codex's V4A form (several
 * operations per call) and `*** Move to:` renames the update's target: the
 * record then keeps both sides — the moved file's content at `renamedFrom`
 * and the destination's prior state.
 * @param {string} toolName
 * @param {Record<string, unknown>} input
 * @param {string} cwd
 * @returns {{ path: string, renamedFrom?: string }[]}
 */
export function explicitWriteTargets(toolName, input, cwd) {
  const name = String(toolName ?? "").toLowerCase();
  if (WRITE_TOOL_NAMES.has(name) || EDIT_TOOL_NAMES.has(name)) {
    const raw = input?.path ?? input?.file_path;
    if (typeof raw !== "string" || raw.length === 0) return [];
    return [{ path: resolveToolPath(raw, cwd, { stripAtPrefix: true }) }];
  }
  const text = typeof input?.input === "string" ? input.input
    : typeof input?.patch === "string" ? input.patch : "";
  if (!text) return [];
  const targets = [];
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    const add = line.match(/^\*\*\* Add File: (.+)$/);
    const update = line.match(/^\*\*\* Update File: (.+)$/);
    const remove = line.match(/^\*\*\* Delete File: (.+)$/);
    if (add || update || remove) {
      const raw = (add ?? update ?? remove)[1].trim();
      current = raw ? { path: resolveToolPath(raw, cwd, { stripAtPrefix: false }) } : null;
      if (current) targets.push(current);
      continue;
    }
    const move = line.match(/^\*\*\* Move to: (.+)$/);
    if (move && current) {
      const raw = move[1].trim();
      if (raw) {
        const target = resolveToolPath(raw, cwd, { stripAtPrefix: false });
        targets.pop();
        current = { path: target, renamedFrom: current.path };
        targets.push(current);
      }
    }
  }
  return targets;
}

/**
 * What a session may look at. pi-web tells the child the chat kind through
 * PI_WEB_CHAT_MODE: a legacy chat has no folder and no file tools, so nothing
 * is captured; a folder chat (or an unlocked one) is confined to its folder;
 * every other session is a project scoped to its cwd. The parent git root is
 * deliberately not the scope: a session started in a subfolder lists that
 * subfolder, as its file tree does.
 * @typedef {{ kind: "project"|"chat-folder"|"none", root: string|null, label: "project"|"chat-folder"|"none" }} CaptureScope
 * @param {{ cwd: string, env?: Record<string, string | undefined> }} options
 * @returns {CaptureScope}
 */
export function resolveCaptureScope({ cwd, env = process.env }) {
  const mode = env.PI_WEB_CHAT_MODE;
  if (mode === "legacy") return { kind: "none", root: null, label: "none" };
  if (mode === "folder" || mode === "unlocked") return { kind: "chat-folder", root: path.resolve(cwd), label: "chat-folder" };
  return { kind: "project", root: path.resolve(cwd), label: "project" };
}

/**
 * Where a path really is: its real path when it exists, else its nearest
 * existing ancestor's real path with the rest appended. A new file under a
 * linked directory is judged by where that link leads.
 * @param {string} target
 */
export function resolveRealTarget(target) {
  let candidate = path.resolve(target);
  const trailing = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(candidate), ...trailing);
    } catch (error) {
      if (error?.code !== "ENOENT") return null;
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) return null;
    trailing.unshift(path.basename(candidate));
    candidate = parent;
  }
}

function isUnderPath(candidate, base) {
  const relative = path.relative(base, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Whether the capture may read `target`: written inside the scope, and
 * really inside it too. Outside, nothing is read — the record keeps the path
 * and an `out-of-scope` state, which the host's allow-list would refuse to
 * serve anyway.
 * @param {string} target
 * @param {CaptureScope} scope
 */
export function isInCaptureScope(target, scope) {
  if (!scope.root) return false;
  if (!isUnderPath(path.resolve(target), scope.root)) return false;
  const real = resolveRealTarget(target);
  const realRoot = resolveRealTarget(scope.root);
  return Boolean(real && realRoot && isUnderPath(real, realRoot));
}

/** Names a plain walk leaves out, mirroring the file tree's name list (lib/file-tree-visibility.ts). */
export const WALK_HIDDEN_NAMES = [
  "node_modules", ".git", ".next", "dist", "build", "__pycache__",
  ".turbo", ".cache", "coverage", ".pytest_cache", ".mypy_cache",
  "target", "vendor", ".DS_Store",
];
export const WALK_HIDDEN_SUFFIXES = [".pyc"];

export function isWalkHidden(name) {
  return WALK_HIDDEN_NAMES.includes(name) || WALK_HIDDEN_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

const SUBAGENT_NOTIFICATION_TYPES = new Set(["subagent-notify", "subagent-notification", "pi-web:subagent-notification"]);

/**
 * Whether a message entry starts a displayed turn, the same rule the chat
 * uses (lib/message-display.ts isMessageGroupAnchor): a user message, a
 * subagent notification, or a shown compaction / branch summary.
 * @param {{ type?: string, message?: { role?: string, customType?: string, display?: boolean } }} entry
 */
export function isTurnAnchorEntry(entry) {
  if (entry?.type !== "message") return false;
  const message = entry.message;
  if (!message) return false;
  if (message.role === "user") return true;
  if (message.role !== "custom") return false;
  if (SUBAGENT_NOTIFICATION_TYPES.has(message.customType)) return true;
  if (message.display === false) return false;
  return message.customType === "compaction" || message.customType === "branch_summary";
}
