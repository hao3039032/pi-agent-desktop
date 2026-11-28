/**
 * The project manifest behind "detected" changes: which files the session's
 * scope held at one moment, by size and mtime. A shell command, a formatter
 * or a codemode script names no path, so the capture compares the manifest
 * taken around such a call; whatever differs is recorded as detected during
 * that call's window — attributed to the window, never claimed as the
 * agent's own.
 *
 * The listing stays inside the session's scope root (its cwd: a subfolder of
 * a repository lists that subfolder, never the parent git root), never
 * follows a link, and refuses the home directory and a filesystem root
 * outright. Git is asked read-only: `--no-optional-locks` and
 * `core.fsmonitor=false` keep it from writing the index or running a
 * repository-configured hook. Nothing here is a git client: no stash, add,
 * commit or checkout.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { MAX_MANIFEST_ENTRIES, MAX_WALK_DEPTH, GIT_TIMEOUT_MS, isWalkHidden } from "./contract.mjs";

/**
 * @typedef {{ size: number, mtimeMs: number, tracked: boolean }} ManifestEntry
 *
 * @typedef {object} Manifest
 * @property {"git"|"plain"|"unavailable"} kind
 * @property {boolean} available False when a budget, a scope refusal or an error stopped the listing.
 * @property {string} root The scope root that was listed.
 * @property {string|null} toplevel The git work tree root, for object lookups.
 * @property {string|null} headCommit
 * @property {Map<string, ManifestEntry>} files Absolute native paths.
 * @property {string[]} flags
 */

/** Raw stdout bytes; text is decoded where a listing needs it. @typedef {(file: string, args: string[], options: { cwd: string, timeout?: number, maxBuffer?: number }) => Promise<Buffer>} Exec */

const GIT_ARGS = ["--no-optional-locks", "-c", "core.fsmonitor=false"];
const GIT_MAX_BUFFER = 8 * 1024 * 1024;

const text = (bytes) => Buffer.from(bytes).toString("utf8");

/** execFile with the project's read-only git environment; rejects on a non-zero exit. */
export const execGit = (() => {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" };
  return (file, args, options) => new Promise((resolve, reject) => {
    execFile(file, args, {
      cwd: options.cwd,
      timeout: options.timeout ?? GIT_TIMEOUT_MS,
      maxBuffer: options.maxBuffer ?? GIT_MAX_BUFFER,
      env,
      encoding: "buffer",
      windowsHide: true,
    }, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(stdout);
    });
  });
})();

function statEntry(target) {
  try {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    return { size: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
}

function parseZList(stdout) {
  return text(stdout).split("\0").filter((entry) => entry.length > 0);
}

function isUnder(candidate, base) {
  const relative = path.relative(base, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * The home directory, a filesystem root, or a folder containing the home
 * directory is never listed: a session started there would copy the user's
 * whole profile into the history store.
 */
function isRefusedRoot(root, home = os.homedir()) {
  if (path.dirname(root) === root) return true;
  if (isUnder(home, root)) return true;
  return false;
}

/**
 * Lists the scope's files. In a git checkout the listing comes from git so
 * ignored and heavy directories stay out exactly as the file tree shows
 * them; elsewhere a bounded walk does, skipping `.git` and links.
 * @param {{ cwd: string, exec?: Exec, maxEntries?: number, home?: string }} options
 * @returns {Promise<Manifest>}
 */
export async function captureManifest({ cwd, exec = execGit, maxEntries = MAX_MANIFEST_ENTRIES, home = os.homedir() }) {
  const root = path.resolve(cwd);
  const flags = [];
  if (isRefusedRoot(root, home)) {
    return { kind: "unavailable", available: false, root, toplevel: null, headCommit: null, files: new Map(), flags: ["scope-refused"] };
  }
  try {
    const toplevel = text(await exec("git", [...GIT_ARGS, "rev-parse", "--show-toplevel"], { cwd: root })).trim();
    if (toplevel && isUnder(root, path.resolve(toplevel))) {
      // From the scope root, ls-files names what is below it — not the whole work tree.
      const [tracked, others] = await Promise.all([
        exec("git", [...GIT_ARGS, "ls-files", "-z", "--cached"], { cwd: root }),
        exec("git", [...GIT_ARGS, "ls-files", "-z", "--others", "--exclude-standard"], { cwd: root }),
      ]);
      const trackedPaths = parseZList(tracked);
      const otherPaths = parseZList(others);
      if (trackedPaths.length + otherPaths.length > maxEntries) {
        return { kind: "git", available: false, root, toplevel: path.resolve(toplevel), headCommit: null, files: new Map(), flags: ["manifest-too-large"] };
      }
      let headCommit = null;
      try {
        headCommit = text(await exec("git", [...GIT_ARGS, "rev-parse", "--verify", "HEAD"], { cwd: root })).trim() || null;
      } catch {
        // A repository without commits has no HEAD preimage to offer.
      }
      const files = new Map();
      for (const [paths, isTracked] of [[trackedPaths, true], [otherPaths, false]]) {
        for (const relative of paths) {
          const absolute = path.resolve(root, relative);
          const stat = statEntry(absolute);
          if (stat) files.set(absolute, { ...stat, tracked: isTracked });
        }
      }
      return { kind: "git", available: true, root, toplevel: path.resolve(toplevel), headCommit, files, flags };
    }
  } catch (error) {
    flags.push(`git-unavailable: ${error?.code ?? error?.message ?? String(error)}`);
  }
  return walkManifest(root, maxEntries, flags);
}

function walkManifest(root, maxEntries, flags) {
  const files = new Map();
  let truncated = false;
  let unreadable = 0;
  const visit = (dir, depth) => {
    if (truncated || depth > MAX_WALK_DEPTH) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      unreadable += 1;
      return;
    }
    for (const entry of entries) {
      if (truncated) return;
      if (isWalkHidden(entry.name)) continue;
      const target = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        visit(target, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (files.size >= maxEntries) {
        truncated = true;
        return;
      }
      const stat = statEntry(target);
      if (stat) files.set(target, { ...stat, tracked: false });
    }
  };
  visit(root, 0);
  if (truncated) flags.push("manifest-too-large");
  // A directory that could not be read hides what changed inside it: claiming
  // completeness would report its files as deleted.
  if (unreadable > 0) flags.push(`manifest-unreadable:${unreadable}`);
  return { kind: "plain", available: !truncated && unreadable === 0, root, toplevel: null, headCommit: null, files, flags };
}

/**
 * Paths that differ between two listings. A file whose size and mtime both
 * stayed the same counts as unchanged: that is the cheap test, and it misses
 * a same-size edit made within the clock's resolution or with the mtime put
 * back — the caller records `detection-by-stat` so nobody reads the result
 * as content-level certainty.
 * @param {Manifest} before
 * @param {Manifest} after
 */
export function diffManifests(before, after) {
  const added = [];
  const modified = [];
  for (const [target, entry] of after.files) {
    const previous = before.files.get(target);
    if (!previous) added.push(target);
    else if (previous.size !== entry.size || previous.mtimeMs !== entry.mtimeMs) modified.push(target);
  }
  const removed = [];
  for (const target of before.files.keys()) {
    if (!after.files.has(target)) removed.push(target);
  }
  return { added, modified, removed };
}

/**
 * Tracked files below the scope root that differ from HEAD plus its untracked
 * ones: the files git holds no preimage for. Read-only: `diff` with
 * `--no-optional-locks` writes nothing.
 * @param {Manifest} manifest
 * @param {Exec} exec
 * @returns {Promise<string[] | null>} null when the answer is unavailable.
 */
export async function listDirtyPaths(manifest, exec = execGit) {
  if (manifest.kind !== "git" || !manifest.available) return null;
  try {
    const modified = parseZList(await exec("git", [...GIT_ARGS, "diff", "--no-renames", "--name-only", "-z", "HEAD", "--", "."], { cwd: manifest.root }));
    const untracked = parseZList(await exec("git", [...GIT_ARGS, "ls-files", "-z", "--others", "--exclude-standard"], { cwd: manifest.root }));
    return [...new Set([...modified, ...untracked].map((relative) => path.resolve(manifest.root, relative)))];
  } catch {
    return null;
  }
}

/**
 * Whether git ignores a path: a file the listing never names may still have
 * existed at the baseline, so its absence from the manifest proves nothing.
 * @returns {Promise<boolean | null>} null when git cannot say.
 */
export async function isGitIgnored(manifest, target, exec = execGit) {
  if (manifest.kind !== "git") return false;
  try {
    await exec("git", [...GIT_ARGS, "check-ignore", "--no-index", "-q", "--", path.relative(manifest.root, target) || "."], { cwd: manifest.root });
    return true;
  } catch (error) {
    if (error?.code === 1 || error?.status === 1) return false;
    return null;
  }
}

/**
 * The content a tracked file had at `commit`, from git's object store. Those
 * are the committed bytes, which can differ from what was on disk
 * (line-ending conversion, filters); the record keeps that provenance.
 * @returns {Promise<Buffer|null>} null when absent.
 */
export async function readGitBlob(manifest, commit, target, exec = execGit, maxBuffer = 8 * 1024 * 1024) {
  if (manifest.kind !== "git" || !commit || !manifest.toplevel) return null;
  const relative = path.relative(manifest.toplevel, target);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
  try {
    return Buffer.from(await exec("git", [...GIT_ARGS, "cat-file", "blob", `${commit}:${relative.split(path.sep).join("/")}`], { cwd: manifest.toplevel, maxBuffer }));
  } catch {
    return null;
  }
}
