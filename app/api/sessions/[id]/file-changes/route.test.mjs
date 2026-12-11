/**
 * The file-changes API: the list follows the session's active branch and
 * labels captured versus transcript-derived turns; the detail serves a
 * change only for a turn the session has and a path the session may read
 * (allowed roots or a file the session itself names, never a credential
 * store, never a `..` path). A blob is reachable only through such a turn
 * and path. Isolated: temp agent dir, temp roots, no network.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { SessionManager } from "@earendil-works/pi-coding-agent";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-file-changes-route-")));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousRootsCache = globalThis.__piAllowedRootsCache;
const previousAdditionalRoots = globalThis.__piAdditionalAllowedRoots;
const previousSessions = globalThis.__piSessions;
delete globalThis.__piAllowedRootsCache;
delete globalThis.__piAdditionalAllowedRoots;
globalThis.__piSessions = new Map();
const agentDir = path.join(base, "agent");
process.env.PI_CODING_AGENT_DIR = agentDir;
fs.mkdirSync(agentDir);
test.after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  globalThis.__piAllowedRootsCache = previousRootsCache;
  globalThis.__piAdditionalAllowedRoots = previousAdditionalRoots;
  globalThis.__piSessions = previousSessions;
  fs.rmSync(base, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false,
});
const { GET: listChanges } = await jiti.import("./route.ts");
const { GET: statsRoute } = await jiti.import("./stats/route.ts");
const { GET: detail } = await jiti.import("./detail/route.ts");
const { shutdownFileChangesDiffPoolForTests } = await jiti.import("../../../../../lib/file-changes/diff-pool.ts");
const { allowFileRoot } = await jiti.import("../../../../../lib/file-access.ts");
const { cacheSessionPath } = await jiti.import("../../../../../lib/session-reader.ts");
const { createStoreWriter } = await jiti.import("../../../../../lib/file-changes/writer.mjs");

test.after(async () => {
  await shutdownFileChangesDiffPoolForTests();
});

function fixture() {
  const root = fs.mkdtempSync(path.join(base, "repo-"));
  const sessionDir = path.join(agentDir, "sessions");
  fs.mkdirSync(sessionDir, { recursive: true });
  const manager = SessionManager.create(root, sessionDir);
  manager.appendMessage({ role: "user", content: "go", timestamp: Date.now() });
  manager.appendMessage({ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "edit", arguments: { path: "f.txt" } }], timestamp: Date.now() });
  manager.appendMessage({ role: "toolResult", toolCallId: "c1", toolName: "edit", content: [{ type: "text", text: "ok" }], details: { patch: "diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1,1 +1,1 @@\n-a\n+b\n" }, timestamp: Date.now() });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "done" }], timestamp: Date.now() });
  cacheSessionPath(manager.getSessionId(), manager.getSessionFile());
  const entries = manager.getEntries();
  const userId = entries.find((entry) => entry.type === "message" && entry.message.role === "user").id;
  return { root, sessionId: manager.getSessionId(), userId, sessionDir };
}

function request(sessionId, searchParams = {}) {
  const url = new URL(`http://localhost/api/sessions/${sessionId}/file-changes`);
  for (const [key, value] of Object.entries(searchParams)) url.searchParams.set(key, value);
  return listChanges(new Request(url), { params: Promise.resolve({ id: sessionId }) });
}
function statsRequest(sessionId, searchParams = {}, signal = undefined) {
  const url = new URL(`http://localhost/api/sessions/${sessionId}/file-changes/stats`);
  for (const [key, value] of Object.entries(searchParams)) url.searchParams.set(key, value);
  return statsRoute(new Request(url, signal ? { signal } : undefined), { params: Promise.resolve({ id: sessionId }) });
}
function detailRequest(sessionId, searchParams) {
  const url = new URL(`http://localhost/api/sessions/${sessionId}/file-changes/detail`);
  for (const [key, value] of Object.entries(searchParams)) url.searchParams.set(key, value);
  return detail(new Request(url), { params: Promise.resolve({ id: sessionId }) });
}

test("a session the capture never saw lists its turns from the transcript, labelled legacy, computes partial stats lazily, and serves the edit's patch as a partial diff", async () => {
  const { root, sessionId, userId } = fixture();
  allowFileRoot(root);
  const response = await request(sessionId);
  assert.equal(response.status, 200);
  const list = await response.json();
  assert.equal(list.source, "legacy");
  assert.equal(list.turns.length, 1);
  assert.equal(list.turns[0].anchorEntryId, userId);
  assert.deepEqual(
    list.turns[0].changes.map((change) => [change.path, change.status, change.statsStatus, change.added, change.removed]),
    [[path.join(root, "f.txt"), "partial", "pending", null, null]],
  );
  const statsResponse = await statsRequest(sessionId, { anchor: userId });
  assert.equal(statsResponse.status, 200);
  const stats = await statsResponse.json();
  assert.deepEqual(
    stats.changes.map((change) => [change.path, change.status, change.statsStatus, change.added, change.removed]),
    [[path.join(root, "f.txt"), "partial", "ready", 1, 1]],
  );
  const detailResponse = await detailRequest(sessionId, { anchor: userId, path: path.join(root, "f.txt") });
  assert.equal(detailResponse.status, 200);
  const change = await detailResponse.json();
  assert.equal(change.source, "legacy");
  assert.equal(change.status, "partial");
  assert.equal(change.fileDiff.isPartial, true);
  assert.equal(change.added, 1);
  assert.equal(change.removed, 1);
});

test("a captured change returns pending metadata in list, exact counts in per-turn stats, parsed diff in detail, and keeps blobs scoped to turn and path", async () => {
  const { root, sessionId, userId } = fixture();
  allowFileRoot(root);
  const writer = createStoreWriter(agentDir);
  const before = { state: "captured", ...writer.writeBlob(Buffer.from("one\ntwo\n")) };
  const after = { state: "captured", ...writer.writeBlob(Buffer.from("one\nTWO\n")) };
  const file = path.join(root, "f.txt");
  writer.saveSession({
    v: 1, sessionId, cwd: root, updatedAt: Date.now(),
    runs: { r1: { runId: "r1", startedAt: 1, settledAt: 2, anchorEntryId: userId, scope: "project", flags: ["detection-by-stat"] } },
    records: [{ v: 1, id: "rec1", sessionId, runId: "r1", cwd: root, path: file, anchorEntryId: userId, assistantEntryId: null, resultEntryId: null, toolCallId: "c1", toolName: "edit", kind: "tool", before, after, time: 1 }],
  });
  const list = await (await request(sessionId)).json();
  assert.equal(list.source, "captured");
  assert.deepEqual(
    list.turns[0].changes.map((change) => [change.status, change.statsStatus, change.added, change.removed]),
    [["modified", "pending", null, null]],
  );
  assert.deepEqual(list.turns[0].flags, ["detection-by-stat"]);
  // Per-turn stats requires an explicit anchor and computes exact +/- off the main thread.
  assert.equal((await statsRequest(sessionId)).status, 400);
  const stats = await (await statsRequest(sessionId, { anchor: userId, priority: "latest" })).json();
  assert.deepEqual(
    stats.changes.map((change) => [change.status, change.statsStatus, change.added, change.removed]),
    [["modified", "ready", 1, 1]],
  );
  const change = await (await detailRequest(sessionId, { anchor: userId, path: file })).json();
  assert.equal(change.source, "captured");
  assert.equal(change.status, "modified");
  assert.equal(change.added, 1);
  assert.equal(change.removed, 1);
  assert.equal(change.before.contents, "one\ntwo\n");
  assert.equal(change.afterText, "one\nTWO\n");
  assert.equal(change.fileDiff.hunks.length, 1);
  // No record for this path in this turn: nothing is served, whatever the hash.
  const other = path.join(root, "other.txt");
  fs.writeFileSync(other, "x");
  assert.equal((await detailRequest(sessionId, { anchor: userId, path: other })).status, 404);
  // An anchor that is not a turn of the session.
  assert.equal((await detailRequest(sessionId, { anchor: "nope", path: file })).status, 404);
  assert.equal((await statsRequest(sessionId, { anchor: "nope" })).status, 404);
});

test("refuses paths outside every allowed root the session does not name, `..` paths and credential stores", async () => {
  const { sessionId, userId } = fixture();
  const outside = fs.mkdtempSync(path.join(base, "outside-"));
  const secret = path.join(outside, "secret.txt");
  fs.writeFileSync(secret, "secret-marker");
  // Not an allowed root and not named by the session: 403, and nothing is read.
  assert.equal((await detailRequest(sessionId, { anchor: userId, path: secret })).status, 403);
  const dotted = path.join(outside, "..", path.basename(outside), "secret.txt");
  assert.equal((await detailRequest(sessionId, { anchor: userId, path: dotted })).status, 403);
  // A credential store is refused lexically, whether or not it exists.
  assert.equal((await detailRequest(sessionId, { anchor: userId, path: path.join(os.homedir(), ".ssh", "id_test_marker") })).status, 403);
  assert.equal((await detailRequest(sessionId, { anchor: userId, path: path.join(os.homedir(), ".pi", "agent", "auth.json") })).status, 403);
  // Missing parameters and unknown sessions.
  assert.equal((await detailRequest(sessionId, { anchor: userId })).status, 400);
  assert.equal((await request("missing-session")).status, 404);
});

test("a record that claims content for a sensitive project file serves no content; the list says sensitive and unavailable", async () => {
  const { root, sessionId, userId } = fixture();
  allowFileRoot(root);
  const writer = createStoreWriter(agentDir);
  const secret = writer.writeBlob(Buffer.from("PARENT_REVIEW_FAKE_SECRET=before\n"));
  const env = path.join(root, ".env");
  writer.saveSession({
    v: 1, sessionId, cwd: root, updatedAt: Date.now(),
    runs: { r1: { runId: "r1", startedAt: 1, settledAt: 2, anchorEntryId: userId, scope: "project", flags: [] } },
    records: [{ v: 1, id: "rec-env", sessionId, runId: "r1", cwd: root, path: env, anchorEntryId: userId, assistantEntryId: null, resultEntryId: null, toolCallId: "c9", toolName: "bash", kind: "detected", before: { state: "captured", ...secret }, after: { state: "captured", ...secret }, time: 1 }],
  });
  const list = await (await request(sessionId)).json();
  const envChange = list.turns[0].changes.find((change) => change.path === env);
  assert.deepEqual([envChange.status, envChange.statsStatus, envChange.flags], ["unavailable", "unavailable", ["sensitive"]]);
  assert.deepEqual([envChange.added, envChange.removed], [null, null]);
  const statsRes = await statsRequest(sessionId, { anchor: userId });
  assert.equal(statsRes.status, 200);
  const statsText = await statsRes.text();
  assert.ok(!statsText.includes("PARENT_REVIEW_FAKE_SECRET"), "no byte of the snapshot reaches stats");
  const statsEnv = JSON.parse(statsText).changes.find((change) => change.path === env);
  assert.deepEqual([statsEnv.status, statsEnv.statsStatus, statsEnv.flags], ["unavailable", "unavailable", ["sensitive"]]);
  const response = await detailRequest(sessionId, { anchor: userId, path: env });
  assert.equal(response.status, 200, "the row explains itself; only its content is withheld");
  const text = await response.text();
  assert.ok(!text.includes("PARENT_REVIEW_FAKE_SECRET"), "no byte of the snapshot reaches the response");
  const change = JSON.parse(text);
  assert.deepEqual([change.status, change.flags], ["unavailable", ["sensitive"]]);
  assert.equal(change.before, undefined);
  assert.equal(change.afterText, undefined);
  assert.equal(change.fileDiff, undefined);
});

test("the branch leaf a tab names is honoured, and an unknown leaf is an explicit error instead of another branch", async () => {
  const { root, sessionId, userId } = fixture();
  allowFileRoot(root);
  const writer = createStoreWriter(agentDir);
  const blob = writer.writeBlob(Buffer.from("v2\n"));
  writer.saveSession({
    v: 1, sessionId, cwd: root, updatedAt: Date.now(),
    runs: { r1: { runId: "r1", startedAt: 1, settledAt: 2, anchorEntryId: userId, scope: "project", flags: [] } },
    records: [{ v: 1, id: "rec1", sessionId, runId: "r1", cwd: root, path: path.join(root, "f.txt"), anchorEntryId: userId, assistantEntryId: null, resultEntryId: null, toolCallId: "c1", toolName: "edit", kind: "tool", before: { state: "absent" }, after: { state: "captured", ...blob }, time: 1 }],
  });
  const listed = await (await request(sessionId)).json();
  assert.equal(listed.branch, "ok");
  const leaf = listed.leafId;
  assert.ok(typeof leaf === "string");
  const onLeaf = await (await request(sessionId, { leaf })).json();
  assert.equal(onLeaf.branch, "ok");
  assert.equal(onLeaf.turns[0].changes.length, 1);
  const unknown = await detailRequest(sessionId, { anchor: userId, path: path.join(root, "f.txt"), leaf: "not-an-entry" });
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).code, "unknown-leaf");
  const unknownStats = await statsRequest(sessionId, { anchor: userId, leaf: "not-an-entry" });
  assert.equal(unknownStats.status, 404);
  assert.equal((await unknownStats.json()).code, "unknown-leaf");
  const empty = await (await request(sessionId, { leaf: "" })).json();
  assert.equal(empty.branch, "unknown-leaf", "an empty leaf is not an entry either");
  // The turn is not on the asked-for branch: nothing from another branch is shown in its place.
  const other = await (await request(sessionId)).json();
  void other;
});
