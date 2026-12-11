/**
 * Deleting a session whose entries a surviving fork still shows: the fork
 * keeps reaching the source's change history through a sidecar link written
 * *before* the source's file goes. Both delete paths are driven for real —
 * `DELETE /api/sessions/[id]` (the row's Delete) and `deleteSessions` (the
 * bulk module) — over real session files, a real fork (`forkSessionBranch`)
 * and the real file-changes API that reads the inherited history back. The
 * hand-over is confirmed first: while the history store's lock is another
 * process's, nothing is deleted or rewritten, the request fails with a
 * retryable reason (the module reports the id as deferred), and a retry
 * completes the deletion with the fork's history still readable.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { SessionManager } from "@earendil-works/pi-coding-agent";

// The scratch agent dir is in place before anything that reads it is imported.
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousHome = process.env.HOME;
const previousUserProfile = process.env.USERPROFILE;
const previousRegistry = globalThis.__piSessions;
const previousRootsCache = globalThis.__piAllowedRootsCache;
const previousAdditionalRoots = globalThis.__piAdditionalAllowedRoots;
delete globalThis.__piAllowedRootsCache;
delete globalThis.__piAdditionalAllowedRoots;
globalThis.__piSessions = new Map();
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-delete-history-")));
const agentDir = path.join(base, "agent");
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.HOME = path.join(base, "home");
process.env.USERPROFILE = path.join(base, "home");
fs.mkdirSync(agentDir, { recursive: true });

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { deleteSessions } = await jiti.import("./session-delete.ts");
const { DELETE: deleteSessionRoute } = await jiti.import("../app/api/sessions/[id]/route.ts");
const { GET: listChanges } = await jiti.import("../app/api/sessions/[id]/file-changes/route.ts");
const { GET: statsChanges } = await jiti.import("../app/api/sessions/[id]/file-changes/stats/route.ts");
const { shutdownFileChangesDiffPoolForTests } = await jiti.import("./file-changes/diff-pool.ts");
const { forkSessionBranch } = await jiti.import("./session-fork.ts");
const { cacheSessionPath, invalidateSessionListCache, invalidateSessionPathCache, readSessionHeader } = await jiti.import("./session-reader.ts");
const { createStoreWriter } = await jiti.import("./file-changes/writer.mjs");
const { allowFileRoot } = await jiti.import("./file-access.ts");
const { referencedSessionIds } = await jiti.import("./file-changes/store.ts");
const created = [];
test.after(async () => {
  await shutdownFileChangesDiffPoolForTests();
  globalThis.__piSessions = previousRegistry;
  for (const [key, value] of [["PI_CODING_AGENT_DIR", previousAgentDir], ["HOME", previousHome], ["USERPROFILE", previousUserProfile]]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  globalThis.__piAllowedRootsCache = previousRootsCache;
  globalThis.__piAdditionalAllowedRoots = previousAdditionalRoots;
  for (const id of created) invalidateSessionPathCache(id);
  invalidateSessionListCache();
  await fs.promises.rm(base, { recursive: true, force: true });
});

const writer = createStoreWriter(agentDir);
const lockDirOf = (sessionId) => path.join(agentDir, "pi-web", "file-changes", "locks", `${sessionId}.lock`);
const request = (url, init = {}) => new Request(url, { headers: { host: "localhost" }, ...init });

/** A session with one edit turn on disk (user → edit call → result → reply). */
function session(cwd, text = "Fork me") {
  const manager = SessionManager.create(cwd, path.join(agentDir, "sessions", "project"));
  manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
  manager.appendMessage({ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "edit", arguments: { path: "a.txt" } }], timestamp: Date.now() });
  manager.appendMessage({ role: "toolResult", toolCallId: "c1", toolName: "edit", content: [{ type: "text", text: "ok" }], timestamp: Date.now() });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "done" }], timestamp: Date.now() });
  const [u1, a1, t1] = manager.getEntries();
  const id = manager.getSessionId();
  cacheSessionPath(id, manager.getSessionFile());
  created.push(id);
  return { id, path: manager.getSessionFile(), cwd, u1: u1.id, a1: a1.id, t1: t1.id };
}

/** The session's change history: one record (an edit of `file`) over two blobs, anchored at its first user entry. */
function history(session, file = "a.txt") {
  const before = writer.writeBlob(Buffer.from("alpha\nbeta\n"));
  const after = writer.writeBlob(Buffer.from("alpha\nBETA\n"));
  writer.saveSession({
    v: 1, sessionId: session.id, cwd: session.cwd, updatedAt: 1,
    runs: { r1: { runId: "r1", startedAt: 0, settledAt: 1, anchorEntryId: session.u1, flags: [] } },
    records: [{
      v: 1, id: `rec-${session.id}`, sessionId: session.id, runId: "r1", cwd: session.cwd, path: path.join(session.cwd, file),
      anchorEntryId: session.u1, assistantEntryId: session.a1, resultEntryId: session.t1, toolCallId: "c1", toolName: "edit", kind: "tool",
      before: { state: "captured", hash: before.hash, size: before.size }, after: { state: "captured", hash: after.hash, size: after.size }, time: 1,
    }],
  });
}

/** A real fork of `source`: its header names the source as `parentSession`. */
function fork(source) {
  const copy = forkSessionBranch(source.path, undefined, "Fork");
  cacheSessionPath(copy.sessionId, copy.path);
  created.push(copy.sessionId);
  return { ...source, id: copy.sessionId, path: copy.path };
}

async function inheritedChanges(forkId) {
  const response = await listChanges(request(`http://localhost/api/sessions/${forkId}/file-changes`), { params: Promise.resolve({ id: forkId }) });
  assert.equal(response.status, 200, "the fork's change list is served");
  return response.json();
}

function deleteRoute(id) {
  return deleteSessionRoute(request(`http://localhost/api/sessions/${id}`, { method: "DELETE" }), { params: Promise.resolve({ id }) });
}

test.before(() => { invalidateSessionListCache(); });

test("row Delete: a fork's history hand-over the store cannot take just now keeps the source — retryable 409, nothing changed — and the retry completes it with the history still readable", async () => {
  const cwd = fs.mkdtempSync(path.join(base, "project-"));
  allowFileRoot(cwd);
  const source = session(cwd);
  history(source);
  const child = fork(source);
  assert.equal(readSessionHeader(child.path)?.parentSession, source.path, "the fork's header names its source");
  const before = await inheritedChanges(child.id);
  assert.equal(before.turns.length, 1, "the fork shows the inherited turn");
  assert.deepEqual(before.turns[0].changes.map((change) => [change.path, change.status]), [[path.join(cwd, "a.txt"), "modified"]]);

  // The fork's capture in another process holds its session lock: the hand-over cannot be written.
  fs.mkdirSync(lockDirOf(child.id), { recursive: true });
  const refused = await deleteRoute(source.id);
  assert.equal(refused.status, 409, "nothing deleted: a retryable refusal, not a silent success");
  const body = await refused.json();
  assert.equal(body.code, "history-retention-busy");
  assert.equal(body.retryable, true);
  assert.match(body.error, /Retry the deletion/);
  assert.ok(fs.existsSync(source.path), "the source's file stays");
  assert.equal(readSessionHeader(child.path)?.parentSession, source.path, "the fork's header was not rewritten");
  assert.equal(writer.loadSession(child.id), null, "and no half-written link exists");

  // The lock frees: the retry hands the history over and deletes.
  fs.rmSync(lockDirOf(child.id), { recursive: true });
  const done = await deleteRoute(source.id);
  assert.equal(done.status, 200);
  assert.deepEqual(await done.json(), { ok: true, folderTrashed: false });
  assert.equal(fs.existsSync(source.path), false, "the source's file is gone");
  assert.equal(readSessionHeader(child.path)?.parentSession, undefined, "the fork re-attaches to the source's (absent) parent");
  assert.equal(writer.loadSession(child.id)?.parentSessionId, source.id, "the fork's sidecar names the deleted source");
  assert.ok(writer.loadSession(source.id), "the source's history is kept for the fork the prune finds citing it");
  assert.deepEqual(await referencedSessionIds(child.path, child.id, agentDir), [child.id, source.id]);
  const after = await inheritedChanges(child.id);
  assert.equal(after.turns.length, 1, "the inherited turn is still there once the source's file is gone");
  assert.deepEqual(after.turns[0].changes.map((change) => [change.status, change.statsStatus]), [["modified", "pending"]]);
  const statsRes = await statsChanges(
    request(`http://localhost/api/sessions/${child.id}/file-changes/stats?anchor=${encodeURIComponent(after.turns[0].anchorEntryId)}`),
    { params: Promise.resolve({ id: child.id }) },
  );
  assert.equal(statsRes.status, 200, "the fork's inherited turn stats remain readable after source deletion");
  const stats = await statsRes.json();
  assert.deepEqual(stats.changes.map((change) => [change.status, change.added, change.removed]), [["modified", 1, 1]]);
});

test("deleteSessions: the source is reported deferred while the fork's lock is held, and deleted on the retry", async () => {
  const cwd = fs.mkdtempSync(path.join(base, "project-"));
  allowFileRoot(cwd);
  const source = session(cwd, "Delete me");
  history(source);
  const child = fork(source);
  fs.mkdirSync(lockDirOf(child.id), { recursive: true });
  const deferred = await deleteSessions([source.id], { keepRunning: true });
  assert.deepEqual(deferred, { deleted: [], missing: [], running: [], deferred: [source.id] }, "kept and reported as deferred");
  assert.ok(fs.existsSync(source.path));
  assert.equal(readSessionHeader(child.path)?.parentSession, source.path);
  fs.rmSync(lockDirOf(child.id), { recursive: true });
  const done = await deleteSessions([source.id], { keepRunning: true });
  assert.deepEqual(done, { deleted: [source.id], missing: [], running: [], deferred: [] });
  assert.equal(fs.existsSync(source.path), false);
  assert.equal(writer.loadSession(child.id)?.parentSessionId, source.id);
  assert.equal((await inheritedChanges(child.id)).turns.length, 1);
});

test("a source with no history of its own needs no hand-over: its deletion goes through without touching the fork's sidecar", async () => {
  const cwd = fs.mkdtempSync(path.join(base, "project-"));
  allowFileRoot(cwd);
  const source = session(cwd, "Nothing recorded");
  const child = fork(source);
  // The fork's lock is held, which would block a link; there is none to write.
  fs.mkdirSync(lockDirOf(child.id), { recursive: true });
  const done = await deleteRoute(source.id);
  assert.equal(done.status, 200, "a pure no-history source is a no-op success");
  assert.equal(fs.existsSync(source.path), false);
  assert.equal(writer.loadSession(child.id), null, "nothing was written into the fork's sidecar");
  fs.rmSync(lockDirOf(child.id), { recursive: true });
});

test("the ancestor chain is confirmed too: a fork of a fork reaches the deleted source's own parent through both links", async () => {
  const cwd = fs.mkdtempSync(path.join(base, "project-"));
  allowFileRoot(cwd);
  const grandparent = session(cwd, "Grandparent");
  history(grandparent, "a.txt");
  // The parent is a fork of the grandparent (same copied entries): its own
  // record is a change of another file in the same inherited turn.
  const parent = fork(grandparent);
  history(parent, "b.txt");
  const child = fork(parent);
  assert.equal(writer.loadSession(child.id), null);
  // The parent's own lock is held: its link to the grandparent cannot be confirmed.
  fs.mkdirSync(lockDirOf(parent.id), { recursive: true });
  const refused = await deleteRoute(parent.id);
  assert.equal(refused.status, 409);
  assert.ok(fs.existsSync(parent.path));
  assert.equal(writer.loadSession(child.id), null, "nothing half-done while the chain cannot be confirmed");
  fs.rmSync(lockDirOf(parent.id), { recursive: true });
  const done = await deleteRoute(parent.id);
  assert.equal(done.status, 200);
  assert.equal(fs.existsSync(parent.path), false);
  assert.equal(writer.loadSession(parent.id)?.parentSessionId, grandparent.id, "the deleted parent names its own parent while its file still existed");
  assert.equal(writer.loadSession(child.id)?.parentSessionId, parent.id, "the fork names the deleted parent");
  // The fork's header was re-pointed at the surviving grandparent; its sidecar keeps the deleted parent reachable.
  assert.deepEqual((await referencedSessionIds(child.path, child.id, agentDir)).sort(), [child.id, parent.id, grandparent.id].sort(), "the chain continues through the sidecars");
  const list = await inheritedChanges(child.id);
  assert.equal(list.turns.length, 1);
  assert.deepEqual(list.turns[0].changes.map((change) => path.basename(change.path)).sort(), ["a.txt", "b.txt"], "the grandparent's change is read through the deleted parent's link, the parent's own through the fork's");
});
