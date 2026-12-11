/**
 * The capture engine against a fake pi lifecycle (no pi binary, no network):
 * every hook is driven the way the asset drives it, over real temp files and
 * a real git checkout, and the store is read back through the same writer the
 * host uses. Pinned here: the preimage is durable before the tool runs, the
 * postimage follows, records name real entries and their run, detected
 * changes are attributed to a window only, scope and sensitive paths are
 * never read, and every failure (crash, abort, budget, store write) leaves an
 * explicit state instead of "no change".
 */
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileChangesCapture } from "./capture.mjs";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const storeModule = await jiti.import("./store.ts");
const { maintainFileChangesStore, pruneSessionChanges, referencedSessionIds, retainFileChangesHistory } = storeModule;
import { createStoreWriter } from "./writer.mjs";
import { captureManifest, diffManifests } from "./manifest.mjs";
import {
  explicitWriteTargets,
  isSensitivePath,
  isInCaptureScope,
  isTurnAnchorEntry,
  looksBinary,
  resolveCaptureScope,
  WALK_HIDDEN_NAMES,
} from "./contract.mjs";

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
}

/** A transcript the way ctx.sessionManager exposes it: a branch of entries. */
function fakeCtx(cwd, sessionId, branch) {
  return { cwd, sessionManager: { getSessionId: () => sessionId, getBranch: () => branch } };
}

const userEntry = (id, text = "go") => ({ id, type: "message", message: { role: "user", content: text, timestamp: 1 } });
const assistantEntry = (id, calls) => ({ id, type: "message", message: { role: "assistant", content: calls.map(([name, args]) => ({ type: "toolCall", id: `call-${id}-${name}`, name, arguments: args })), timestamp: 2 } });

function setup(t, { git: withGit = true, limits, env, capture: captureOptions } = {}) {
  const root = mkdtempSync(join(tmpdir(), "file-changes-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent"), cwd = join(root, "project"), home = join(root, "home");
  for (const dir of [agentDir, cwd, home]) mkdirSync(dir, { recursive: true });
  if (withGit) {
    git(cwd, "init", "-q");
    writeFileSync(join(cwd, "tracked.txt"), "committed\n");
    git(cwd, "add", "tracked.txt");
    git(cwd, "commit", "-q", "-m", "init");
  }
  const notices = [];
  const capture = createFileChangesCapture({ agentDir: () => agentDir, home, limits, env, notify: (message, level) => notices.push({ message, level }), ...captureOptions });
  const writer = createStoreWriter(agentDir);
  return { root, agentDir, cwd, home, capture, writer, notices };
}

const runFlags = (file) => Object.values(file.runs).flatMap((run) => run.flags);

test("write then edit: the preimage is durable before the call and the postimage after it, both under the run", async (t) => {
  const { capture, writer, cwd } = setup(t);
  const branch = [userEntry("u1"), assistantEntry("a1", [["write", { path: "a.txt", content: "v1\n" }]])];
  const ctx = fakeCtx(cwd, "s1", branch);
  capture.sessionStart({}, ctx);
  await capture.beginRun({}, ctx);

  await capture.beforeToolCall({ toolName: "write", toolCallId: "call-a1-write", input: { path: "a.txt", content: "v1\n" } }, ctx);
  // The record exists on disk BEFORE the tool ran, with the preimage (absent: new file).
  let file = writer.loadSession("s1");
  assert.equal(file.records.length, 1);
  assert.deepEqual(file.records[0].before, { state: "absent" });
  assert.equal(file.records[0].after.state, "pending");
  assert.equal(file.records[0].anchorEntryId, "u1");
  assert.equal(file.records[0].assistantEntryId, "a1");
  assert.equal(file.records[0].kind, "tool");
  assert.equal(file.records[0].runId, Object.keys(file.runs)[0]);

  writeFileSync(join(cwd, "a.txt"), "v1\n");
  await capture.afterToolCall({ toolName: "write", toolCallId: "call-a1-write", isError: false }, ctx, { mayWrite: false });
  capture.turnEnd({ toolResults: [{ toolCallId: "call-a1-write" }], toolResultEntryIds: ["r1"], messageEntryId: "a1" }, ctx);
  file = writer.loadSession("s1");
  assert.equal(file.records[0].after.state, "captured");
  assert.equal(writer.readBlob(file.records[0].after.hash).toString(), "v1\n");
  assert.equal(file.records[0].resultEntryId, "r1");

  branch.push(assistantEntry("a2", [["edit", { path: "a.txt", edits: [] }]]));
  await capture.beforeToolCall({ toolName: "edit", toolCallId: "call-a2-edit", input: { path: "a.txt" } }, ctx);
  file = writer.loadSession("s1");
  assert.equal(writer.readBlob(file.records[1].before.hash).toString(), "v1\n", "the edit's preimage is the file as the write left it");
  writeFileSync(join(cwd, "a.txt"), "v2\n");
  await capture.afterToolCall({ toolName: "edit", toolCallId: "call-a2-edit" }, ctx, { mayWrite: false });
  await capture.settled({}, ctx);
  file = writer.loadSession("s1");
  assert.equal(file.records.length, 2);
  assert.equal(writer.readBlob(file.records[1].after.hash).toString(), "v2\n");
  assert.equal(file.records[1].assistantEntryId, "a2");
  assert.equal(file.records[1].runId, file.records[0].runId, "both calls belong to the same prompt run");
  // Blobs are content-addressed and private.
  const blobPath = join(writer.root, "blobs", file.records[1].after.hash.slice(0, 2), file.records[1].after.hash);
  assert.equal(statSync(blobPath).mode & 0o777, 0o600);
  assert.equal(statSync(join(writer.root, "sessions")).mode & 0o777, 0o700);
  const runs = Object.values(file.runs);
  assert.equal(runs.length, 1);
  assert.ok(runs[0].settledAt >= runs[0].startedAt);
  assert.equal(runs[0].anchorEntryId, "u1");
  assert.equal(runs[0].scope, "project");
  // No tool wrote outside its arguments; the run-end pass still compares by stat.
  assert.deepEqual(runFlags(file), ["detection-by-stat"]);
});

test("ordinary extension wakeups capture write and shell deletion under the displayed custom-message turn", async (t) => {
  const { capture, writer, cwd } = setup(t);
  const { listSessionChanges, turnChangeDetail } = await jiti.import("./turn-changes.ts");
  writeFileSync(join(cwd, "gone.txt"), "before\n");
  const branch = [userEntry("u1"), { id: "old", type: "message", message: { role: "assistant", stopReason: "stop", content: [] } },
    { id: "wake", type: "custom_message", customType: "watcher", display: true, content: "new run" },
    assistantEntry("a2", [["write", { path: "new.txt", content: "after\n" }], ["bash", { command: "delete" }]])];
  branch.forEach((entry, i) => { entry.parentId = i ? branch[i - 1].id : null; });
  const ctx = fakeCtx(cwd, "wake-capture", branch);
  capture.sessionStart({}, ctx);
  await capture.beginRun({}, ctx);
  await capture.beforeToolCall({ toolName: "write", toolCallId: "call-a2-write", input: { path: "new.txt", content: "after\n" } }, ctx);
  writeFileSync(join(cwd, "new.txt"), "after\n");
  await capture.afterToolCall({ toolName: "write", toolCallId: "call-a2-write" }, ctx, { mayWrite: false });
  await capture.beforeToolCall({ toolName: "bash", toolCallId: "call-a2-bash", input: { command: "delete" } }, ctx);
  rmSync(join(cwd, "gone.txt"));
  await capture.afterToolCall({ toolName: "bash", toolCallId: "call-a2-bash" }, ctx, { mayWrite: true });
  await capture.settled({}, ctx);
  const file = writer.loadSession("wake-capture");
  assert.equal(file.records.length, 2);
  assert.ok(file.records.every((record) => record.anchorEntryId === "wake" && record.assistantEntryId === "a2"));
  const source = { sessionId: "wake-capture", entries: branch, leafId: "a2", cwd, records: [{ sessionId: "wake-capture", file }], readText: (hash) => writer.readBlob(hash)?.toString() ?? null };
  assert.equal(listSessionChanges(source).turns.find((turn) => turn.anchorEntryId === "wake").changes.length, 2);
  const deleted = turnChangeDetail(source, "wake", join(cwd, "gone.txt"));
  assert.equal(deleted.status, "deleted");
  assert.equal(deleted.before.contents, "before\n");
  assert.ok(deleted.flags.includes("detected"));
});

test("a shell change is detected in the call's window with a baseline preimage of the real bytes, never claimed as the agent's own", async (t) => {
  const { capture, writer, cwd } = setup(t);
  // The committed object is LF; the disk holds CRLF (autocrlf=input on add). The
  // baseline copies the disk bytes, so the preimage is what the user had.
  writeFileSync(join(cwd, "crlf.txt"), "one\r\ntwo\r\n");
  git(cwd, "-c", "core.autocrlf=input", "add", "crlf.txt");
  git(cwd, "commit", "-q", "-m", "crlf");
  writeFileSync(join(cwd, "dirty.txt"), "dirty-before\n");
  const branch = [userEntry("u1"), assistantEntry("a1", [["bash", { command: "x" }]])];
  const ctx = fakeCtx(cwd, "s1", branch);
  capture.sessionStart({}, ctx);
  await capture.beginRun({}, ctx);
  await capture.beforeToolCall({ toolName: "bash", toolCallId: "call-a1-bash", input: { command: "x" } }, ctx);
  // The command edits committed files and the dirty one, and adds a file nobody recorded before.
  writeFileSync(join(cwd, "tracked.txt"), "committed\ncommitted\n");
  writeFileSync(join(cwd, "crlf.txt"), "one\r\ntwo\r\nthree\r\n");
  writeFileSync(join(cwd, "dirty.txt"), "dirty-after\n");
  writeFileSync(join(cwd, "brand-new.txt"), "new\n");
  await capture.afterToolCall({ toolName: "bash", toolCallId: "call-a1-bash" }, ctx, { mayWrite: true });
  capture.turnEnd({ toolResults: [{ toolCallId: "call-a1-bash" }], toolResultEntryIds: ["r1"], messageEntryId: "a1" }, ctx);
  await capture.settled({}, ctx);
  const file = writer.loadSession("s1");
  assert.equal(file.records.length, 4);
  for (const record of file.records) {
    assert.equal(record.kind, "detected");
    assert.equal(record.duringToolCallId, "call-a1-bash");
    assert.equal(record.duringToolName, "bash");
    assert.equal(record.anchorEntryId, "u1");
    assert.equal(record.assistantEntryId, "a1");
    assert.equal(record.resultEntryId, "r1");
    assert.equal(record.outsideProject, false);
  }
  const byPath = new Map(file.records.map((record) => [record.path, record]));
  for (const name of ["tracked.txt", "crlf.txt", "dirty.txt"]) {
    assert.equal(byPath.get(join(cwd, name)).before.origin, "baseline", `${name} takes its preimage from the baseline copy of the disk bytes`);
  }
  assert.equal(writer.readBlob(byPath.get(join(cwd, "crlf.txt")).before.hash).toString(), "one\r\ntwo\r\n", "CRLF disk bytes, not the LF object git stored");
  assert.deepEqual(byPath.get(join(cwd, "brand-new.txt")).before, { state: "absent" }, "a complete baseline listing proves the file was absent");
  assert.equal(writer.readBlob(byPath.get(join(cwd, "brand-new.txt")).after.hash).toString(), "new\n");
  assert.ok(runFlags(file).includes("detection-by-stat"), "the comparison's precision is recorded");
});

test("when the baseline budget runs out, a tracked file's preimage comes from git's objects and the record says so", async (t) => {
  const { capture, writer, cwd } = setup(t, { limits: { maxBaselineFiles: 0 } });
  writeFileSync(join(cwd, "dirty.txt"), "d\n");
  const ctx = fakeCtx(cwd, "s1", [userEntry("u1"), assistantEntry("a1", [["bash", {}]])]);
  capture.sessionStart({}, ctx);
  await capture.beginRun({}, ctx);
  await capture.beforeToolCall({ toolName: "bash", toolCallId: "c1", input: {} }, ctx);
  writeFileSync(join(cwd, "tracked.txt"), "changed\n");
  writeFileSync(join(cwd, "dirty.txt"), "d!\n");
  await capture.afterToolCall({ toolName: "bash", toolCallId: "c1" }, ctx, { mayWrite: true });
  await capture.settled({}, ctx);
  const file = writer.loadSession("s1");
  const flags = runFlags(file);
  assert.ok(flags.includes("baseline-partial"));
  assert.ok(flags.includes("preimage-from-git"));
  const byPath = new Map(file.records.map((record) => [record.path, record]));
  const tracked = byPath.get(join(cwd, "tracked.txt"));
  assert.equal(tracked.before.origin, "git-head");
  assert.equal(writer.readBlob(tracked.before.hash).toString(), "committed\n");
  assert.deepEqual(byPath.get(join(cwd, "dirty.txt")).before, { state: "skipped" }, "no git copy and no budget: skipped, not guessed");
});

test("A→B→A through shell calls keeps every step; the reader computes the net", async (t) => {
  const { capture, writer, cwd } = setup(t);
  const ctx = fakeCtx(cwd, "s1", [userEntry("u1"), assistantEntry("a1", [["bash", {}]])]);
  capture.sessionStart({}, ctx);
  await capture.beginRun({}, ctx);
  for (const [content, call] of [["committed\nx\n", "c1"], ["committed\n", "c2"]]) {
    await capture.beforeToolCall({ toolName: "bash", toolCallId: call, input: {} }, ctx);
    writeFileSync(join(cwd, "tracked.txt"), content);
    await capture.afterToolCall({ toolName: "bash", toolCallId: call }, ctx, { mayWrite: true });
  }
  await capture.settled({}, ctx);
  const file = writer.loadSession("s1");
  assert.equal(file.records.length, 2);
  assert.equal(writer.readBlob(file.records[0].before.hash).toString(), "committed\n");
  assert.equal(writer.readBlob(file.records[0].after.hash).toString(), "committed\nx\n");
  assert.equal(writer.readBlob(file.records[1].before.hash).toString(), "committed\nx\n", "the second step chains on the first");
  assert.equal(writer.readBlob(file.records[1].after.hash).toString(), "committed\n");
});

test("the comparison is by size and mtime: a same-size edit with the mtime put back is invisible, and every run says so", async (t) => {
  const { cwd, home } = setup(t);
  const before = await captureManifest({ cwd, home });
  const entry = before.files.get(join(cwd, "tracked.txt"));
  // The same size and mtime after an edit: the listing cannot tell.
  const after = { ...before, files: new Map(before.files) };
  after.files.set(join(cwd, "tracked.txt"), { ...entry });
  assert.deepEqual(diffManifests(before, after), { added: [], modified: [], removed: [] });
  const changed = { ...before, files: new Map(before.files) };
  changed.files.set(join(cwd, "tracked.txt"), { ...entry, mtimeMs: entry.mtimeMs + 1 });
  assert.deepEqual(diffManifests(before, changed).modified, [join(cwd, "tracked.txt")]);
});

test("a crash leaves pending postimages; the next session start turns them into explicit unknowns, never the disk", async (t) => {
  const { capture, cwd, agentDir, home } = setup(t);
  const ctx = fakeCtx(cwd, "s1", [userEntry("u1"), assistantEntry("a1", [["write", {}]])]);
  capture.sessionStart({}, ctx);
  await capture.beginRun({}, ctx);
  await capture.beforeToolCall({ toolName: "write", toolCallId: "call-a1-write", input: { path: "a.txt", content: "x" } }, ctx);
  // The process dies here: no tool_result, no settle. The file now holds something else.
  writeFileSync(join(cwd, "a.txt"), "written by the tool before the crash\n");
  const revived = createFileChangesCapture({ agentDir: () => agentDir, home });
  revived.sessionStart({}, ctx);
  const file = createStoreWriter(agentDir).loadSession("s1");
  assert.equal(file.records[0].after.state, "unknown");
  assert.equal(file.records[0].interrupted, true);
  assert.ok(runFlags(file).includes("run-never-settled"));
  assert.equal(file.records[0].before.state, "absent");
});

test("an aborted call (no tool_result) records the disk at abort time and says it was interrupted", async (t) => {
  const { capture, writer, cwd } = setup(t);
  const ctx = fakeCtx(cwd, "s1", [userEntry("u1"), assistantEntry("a1", [["edit", {}]])]);
  capture.sessionStart({}, ctx);
  await capture.beginRun({}, ctx);
  writeFileSync(join(cwd, "a.txt"), "v1\n");
  await capture.beforeToolCall({ toolName: "edit", toolCallId: "call-a1-edit", input: { path: "a.txt" } }, ctx);
  await capture.toolEnded({ toolName: "edit", toolCallId: "call-a1-edit", isError: true }, ctx);
  const file = writer.loadSession("s1");
  assert.equal(file.records[0].interrupted, true);
  assert.equal(file.records[0].isError, true);
  assert.equal(writer.readBlob(file.records[0].after.hash).toString(), "v1\n");
});

test("a failed tool that changed nothing keeps its record (isError) and the net diff is empty", async (t) => {
  const { capture, writer, cwd } = setup(t);
  const ctx = fakeCtx(cwd, "s1", [userEntry("u1"), assistantEntry("a1", [["edit", {}]])]);
  capture.sessionStart({}, ctx);
  await capture.beginRun({}, ctx);
  await capture.beforeToolCall({ toolName: "edit", toolCallId: "call-a1-edit", input: { path: "tracked.txt" } }, ctx);
  await capture.afterToolCall({ toolName: "edit", toolCallId: "call-a1-edit", isError: true }, ctx, { mayWrite: false });
  const file = writer.loadSession("s1");
  assert.equal(file.records[0].isError, true);
  assert.equal(file.records[0].before.hash, file.records[0].after.hash);
});

test("budgets and file kinds are states, not silence; a file growing past the cap mid-read is oversize", async (t) => {
  const { capture, writer, cwd } = setup(t, { limits: { maxBlobBytes: 12 } });
  const ctx = fakeCtx(cwd, "s1", [userEntry("u1"), assistantEntry("a1", [["write", {}]])]);
  capture.sessionStart({}, ctx);
  await capture.beginRun({}, ctx);
  writeFileSync(join(cwd, "a.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
  writeFileSync(join(cwd, "big.txt"), "x".repeat(2 * 1024 * 1024 + 1));
  await capture.beforeToolCall({ toolName: "write", toolCallId: "c-png", input: { path: "a.png" } }, ctx);
  await capture.beforeToolCall({ toolName: "write", toolCallId: "c-big", input: { path: "big.txt" } }, ctx);
  await capture.beforeToolCall({ toolName: "write", toolCallId: "c-over", input: { path: "over.txt", content: "y".repeat(40) } }, ctx);
  const file = writer.loadSession("s1");
  const byCall = new Map(file.records.map((record) => [record.toolCallId, record]));
  assert.equal(byCall.get("c-png").before.state, "binary");
  assert.equal(byCall.get("c-big").before.state, "oversize");
  assert.equal(byCall.get("c-over").before.state, "absent");
  writeFileSync(join(cwd, "over.txt"), "y".repeat(40));
  await capture.afterToolCall({ toolName: "write", toolCallId: "c-over" }, ctx, { mayWrite: false });
  await capture.settled({}, ctx);
  assert.equal(writer.loadSession("s1").records.find((record) => record.toolCallId === "c-over").after.state, "skipped");
  assert.ok(runFlags(writer.loadSession("s1")).includes("blob-budget-exhausted"));
});

test("scope and sensitive paths: a link to a secret, a sibling outside the project, .env and key files are never read", async (t) => {
  const { capture, writer, cwd, home, root } = setup(t);
  mkdirSync(join(home, ".ssh"));
  writeFileSync(join(home, ".ssh", "id_ed25519"), "PRIVATE KEY MATERIAL");
  symlinkSync(join(home, ".ssh", "id_ed25519"), join(cwd, "link.txt"));
  symlinkSync(join(home, ".ssh"), join(cwd, "linked-dir"));
  writeFileSync(join(cwd, ".env"), "TOKEN=secret\n");
  writeFileSync(join(cwd, ".env.example"), "TOKEN=\n");
  writeFileSync(join(cwd, "auth.json"), "{\"key\":\"secret\"}");
  writeFileSync(join(cwd, "server.pem"), "-----BEGIN");
  writeFileSync(join(cwd, "plain.txt"), "ok\n");
  const outside = join(root, "outside.txt");
  writeFileSync(outside, "outside\n");
  const ctx = fakeCtx(cwd, "s1", [userEntry("u1"), assistantEntry("a1", [["write", {}]])]);
  capture.sessionStart({}, ctx);
  await capture.beginRun({}, ctx);
  const inputs = ["link.txt", "linked-dir/id_ed25519", "../outside.txt", outside, ".env", ".env.example", "auth.json", "server.pem", "plain.txt"];
  for (const [index, input] of inputs.entries()) {
    await capture.beforeToolCall({ toolName: "write", toolCallId: `c${index}`, input: { path: input } }, ctx);
  }
  const file = writer.loadSession("s1");
  const states = new Map(file.records.map((record) => [record.path, record.before.state]));
  assert.equal(states.get(join(cwd, "link.txt")), "sensitive", "a link inside the project leading to a key resolves to the key");
  assert.equal(states.get(join(cwd, "linked-dir", "id_ed25519")), "sensitive");
  assert.equal(states.get(join(root, "outside.txt")), "out-of-scope", "a sibling of the project is outside the session's scope, by relative or absolute name");
  assert.equal(file.records.filter((record) => record.before.state === "out-of-scope").length, 2);
  assert.equal(states.get(join(cwd, ".env")), "sensitive");
  assert.equal(states.get(join(cwd, ".env.example")), "captured", "template forms stay capturable");
  assert.equal(states.get(join(cwd, "auth.json")), "sensitive");
  assert.equal(states.get(join(cwd, "server.pem")), "sensitive");
  assert.equal(states.get(join(cwd, "plain.txt")), "captured");
  const stored = writer.listBlobs().map((blob) => blob.hash).sort();
  const expected = [join(cwd, ".env.example"), join(cwd, "plain.txt"), join(cwd, "tracked.txt")]
    .map((target) => createHash("sha256").update(readFileSync(target)).digest("hex")).sort();
  assert.deepEqual(stored, expected, "only the harmless files' bytes are in the store (tracked.txt through the baseline)");
  for (const hash of stored) assert.ok(!writer.readBlob(hash).toString().includes("secret"));
  assert.equal(file.records.some((record) => record.path.includes(".ssh")), false, "no record names the key through the link");
  assert.equal(isSensitivePath(join(home, ".pi", "agent", "auth.json"), home), true);
  assert.equal(isSensitivePath(join(cwd, ".env"), home), true);
  assert.equal(isSensitivePath(join(cwd, ".env.production.example"), home), false);
  assert.equal(isInCaptureScope(join(cwd, "link.txt"), { kind: "project", root: cwd }), false, "where the link leads is outside");
  assert.equal(isInCaptureScope(join(cwd, "plain.txt"), { kind: "project", root: cwd }), true);
});

test("a legacy chat has no scope and a session without writing tools never lists its folder", async (t) => {
  const legacy = setup(t, { env: { PI_WEB_CHAT_MODE: "legacy" } });
  let ctx = fakeCtx(legacy.cwd, "s1", [userEntry("u1"), assistantEntry("a1", [["write", {}]])]);
  legacy.capture.sessionStart({}, ctx);
  await legacy.capture.beginRun({}, ctx);
  await legacy.capture.beforeToolCall({ toolName: "write", toolCallId: "c1", input: { path: "tracked.txt" } }, ctx);
  await legacy.capture.settled({}, ctx);
  let file = legacy.writer.loadSession("s1");
  assert.deepEqual(file.records[0].before, { state: "out-of-scope" });
  assert.ok(runFlags(file).includes("scope-none"));
  assert.equal(legacy.writer.listBlobs().length, 0);
  assert.equal(resolveCaptureScope({ cwd: "/x", env: { PI_WEB_CHAT_MODE: "folder" } }).kind, "chat-folder");

  const pinned = setup(t);
  ctx = fakeCtx(pinned.cwd, "s2", [userEntry("u1")]);
  pinned.capture.sessionStart({}, ctx);
  await pinned.capture.beginRun({}, ctx, { canWrite: false });
  await pinned.capture.settled({}, ctx);
  file = pinned.writer.loadSession("s2");
  assert.ok(runFlags(file).includes("no-write-tools"));
  assert.equal(pinned.writer.listBlobs().length, 0, "nothing was copied for a session that cannot write");
});

test("the home directory and a filesystem root are never walked", async (t) => {
  const { home } = setup(t);
  const refused = await captureManifest({ cwd: home, home });
  assert.equal(refused.available, false);
  assert.deepEqual(refused.flags, ["scope-refused"]);
  const root = await captureManifest({ cwd: "/", home });
  assert.equal(root.available, false);
  assert.deepEqual(root.flags, ["scope-refused"]);
});

test("a folder that cannot be read makes the manifest unavailable instead of complete", async (t) => {
  const { capture, writer, cwd } = setup(t, { git: false });
  mkdirSync(join(cwd, "locked"));
  writeFileSync(join(cwd, "locked", "x.txt"), "x\n");
  chmodSync(join(cwd, "locked"), 0o000);
  let file;
  try {
    const ctx = fakeCtx(cwd, "s1", [userEntry("u1"), assistantEntry("a1", [["bash", {}]])]);
    capture.sessionStart({}, ctx);
    await capture.beginRun({}, ctx);
    await capture.beforeToolCall({ toolName: "bash", toolCallId: "c1", input: {} }, ctx);
    writeFileSync(join(cwd, "new.txt"), "n\n");
    await capture.afterToolCall({ toolName: "bash", toolCallId: "c1" }, ctx, { mayWrite: true });
    await capture.settled({}, ctx);
    file = writer.loadSession("s1");
  } finally {
    chmodSync(join(cwd, "locked"), 0o700);
  }
  assert.equal(file.records.length, 0, "detection is off when the listing is incomplete");
  const flags = runFlags(file);
  assert.ok(flags.some((flag) => flag.startsWith("manifest-unreadable:")), flags.join(","));
  assert.ok(flags.includes("manifest-unavailable"));
});

test("a new file is proven absent only while the ignore rules it was listed under still hold", async (t) => {
  const plain = setup(t, { git: false });
  let ctx = fakeCtx(plain.cwd, "p1", [userEntry("u1"), assistantEntry("a1", [["bash", {}]])]);
  plain.capture.sessionStart({}, ctx);
  await plain.capture.beginRun({}, ctx);
  await plain.capture.beforeToolCall({ toolName: "bash", toolCallId: "c1", input: {} }, ctx);
  writeFileSync(join(plain.cwd, "new.log"), "n\n");
  await plain.capture.afterToolCall({ toolName: "bash", toolCallId: "c1" }, ctx, { mayWrite: true });
  await plain.capture.settled({}, ctx);
  assert.deepEqual(plain.writer.loadSession("p1").records[0].before, { state: "absent" }, "a complete walk proves absence");

  const stable = setup(t);
  writeFileSync(join(stable.cwd, ".gitignore"), "*.tmp\n");
  writeFileSync(join(stable.cwd, "existed.tmp"), "ignored since before the run\n");
  git(stable.cwd, "add", ".gitignore");
  git(stable.cwd, "commit", "-q", "-m", "ignore");
  ctx = fakeCtx(stable.cwd, "g1", [userEntry("u1"), assistantEntry("a1", [["bash", {}]])]);
  stable.capture.sessionStart({}, ctx);
  await stable.capture.beginRun({}, ctx);
  await stable.capture.beforeToolCall({ toolName: "bash", toolCallId: "c1", input: {} }, ctx);
  writeFileSync(join(stable.cwd, "new.txt"), "n\n");
  await stable.capture.afterToolCall({ toolName: "bash", toolCallId: "c1" }, ctx, { mayWrite: true });
  await stable.capture.settled({}, ctx);
  assert.deepEqual(stable.writer.loadSession("g1").records[0].before, { state: "absent" }, "rules unchanged, not ignored: absent");

  // The command lifts the ignore rule: a file that existed, ignored, now shows up as "added".
  await stable.capture.beginRun({}, ctx);
  await stable.capture.beforeToolCall({ toolName: "bash", toolCallId: "c2", input: {} }, ctx);
  writeFileSync(join(stable.cwd, ".gitignore"), "\n");
  await stable.capture.afterToolCall({ toolName: "bash", toolCallId: "c2" }, ctx, { mayWrite: true });
  await stable.capture.settled({}, ctx);
  const record = stable.writer.loadSession("g1").records.find((entry) => entry.path === join(stable.cwd, "existed.tmp"));
  assert.ok(record, "the no-longer-ignored file is detected as added");
  assert.deepEqual(record.before, { state: "unknown" }, "it existed before, under rules the listing no longer answers for: unknown, never absent");
});

test("a plain walk stays inside the scope, skips the tree's hidden names and never follows links", async (t) => {
  const { cwd, home, root } = setup(t, { git: false });
  mkdirSync(join(cwd, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(cwd, "node_modules", "pkg", "index.js"), "");
  writeFileSync(join(cwd, "src.txt"), "s\n");
  symlinkSync(home, join(cwd, "home-link"));
  const manifest = await captureManifest({ cwd, home });
  assert.equal(manifest.kind, "plain");
  assert.equal(manifest.available, true);
  assert.deepEqual([...manifest.files.keys()].map((entry) => entry.slice(root.length + 1)), ["project/src.txt"]);
  assert.deepEqual(WALK_HIDDEN_NAMES.slice(0, 2), ["node_modules", ".git"]);
});

test("a store that cannot be written flags the run, notifies once without any path, and never blocks the tool call", async (t) => {
  const { writer, cwd, notices } = setup(t);
  const failing = createFileChangesCapture({
    agentDir: () => cwd,
    home: cwd,
    notify: (message, level) => notices.push({ message, level }),
    writer: {
      ...writer,
      saveSession: () => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); },
      writeBlob: () => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); },
    },
  });
  const ctx = fakeCtx(cwd, "s1", [userEntry("u1"), assistantEntry("a1", [["write", {}]])]);
  await failing.beginRun({}, ctx);
  await failing.beforeToolCall({ toolName: "write", toolCallId: "c1", input: { path: "secret-path.txt" } }, ctx);
  writeFileSync(join(cwd, "secret-path.txt"), "x\n");
  await failing.afterToolCall({ toolName: "write", toolCallId: "c1" }, ctx, { mayWrite: false });
  await failing.settled({}, ctx);
  assert.equal(notices.length, 1, "one notice per session");
  assert.equal(notices[0].level, "warning");
  assert.ok(!notices[0].message.includes("secret-path"), "the notice names no path");
  assert.equal(writer.loadSession("s1"), null);
});

test("a steer starts a new displayed turn: later calls anchor to it; a new prompt starts a new run, a retry does not", async (t) => {
  const { capture, writer, cwd } = setup(t);
  const branch = [userEntry("u1"), assistantEntry("a1", [["write", {}]])];
  const ctx = fakeCtx(cwd, "s1", branch);
  capture.sessionStart({}, ctx);
  await capture.beginRun({}, ctx);
  await capture.beforeToolCall({ toolName: "write", toolCallId: "c1", input: { path: "one.txt" } }, ctx);
  // Steer: a user message arrives mid-run (no before_agent_start), then a call under it.
  branch.push(userEntry("u2", "also do two"), assistantEntry("a2", [["write", {}]]));
  await capture.beforeToolCall({ toolName: "write", toolCallId: "c2", input: { path: "two.txt" } }, ctx);
  await capture.settled({}, ctx);
  let file = writer.loadSession("s1");
  assert.equal(file.records.find((record) => record.toolCallId === "c2").anchorEntryId, "u2");
  assert.equal(file.records.find((record) => record.toolCallId === "c1").anchorEntryId, "u1");
  assert.equal(Object.values(file.runs).length, 1, "a steer continues the same prompt run");
  assert.equal(file.records.find((record) => record.toolCallId === "c2").runId, file.records[0].runId);
  // A queued follow-up prompt is a new run with its own id on its records.
  branch.push(userEntry("u3"), assistantEntry("a3", [["write", {}]]));
  await capture.beginRun({}, ctx);
  await capture.beforeToolCall({ toolName: "write", toolCallId: "c3", input: { path: "three.txt" } }, ctx);
  await capture.settled({}, ctx);
  file = writer.loadSession("s1");
  assert.equal(Object.values(file.runs).length, 2);
  assert.equal(file.records.find((record) => record.toolCallId === "c3").anchorEntryId, "u3");
  assert.notEqual(file.records.find((record) => record.toolCallId === "c3").runId, file.records[0].runId);
});

test("a nested call (a codemode script's write) inherits its parent's anchor and assistant entry", async (t) => {
  const { capture, writer, cwd } = setup(t);
  const branch = [userEntry("u1"), assistantEntry("a1", [["codemode", {}]])];
  const ctx = fakeCtx(cwd, "s1", branch);
  capture.sessionStart({}, ctx);
  await capture.beginRun({}, ctx);
  await capture.beforeToolCall({ toolName: "codemode", toolCallId: "call-a1-codemode", input: {} }, ctx);
  await capture.beforeToolCall({ toolName: "write", toolCallId: "call-a1-codemode/1", parentToolCallId: "call-a1-codemode", input: { path: "nested.txt" } }, ctx);
  await capture.settled({}, ctx);
  const record = writer.loadSession("s1").records[0];
  assert.equal(record.anchorEntryId, "u1");
  assert.equal(record.assistantEntryId, "a1");
  assert.equal(record.parentToolCallId, "call-a1-codemode");
});

test("apply_patch `Move to` keeps the moved file's content at its old path and the destination's prior state; `@` follows each tool's own rule", async (t) => {
  const { capture, writer, cwd } = setup(t);
  writeFileSync(join(cwd, "old.ts"), "old content\n");
  const ctx = fakeCtx(cwd, "s1", [userEntry("u1"), assistantEntry("a1", [["apply_patch", {}]])]);
  capture.sessionStart({}, ctx);
  await capture.beginRun({}, ctx);
  const document = ["*** Begin Patch", "*** Update File: old.ts", "*** Move to: src/renamed.ts", "@@ ctx", "-a", "+b", "*** Add File: @new.ts", "+line", "*** End Patch"].join("\n");
  await capture.beforeToolCall({ toolName: "apply_patch", toolCallId: "c1", input: { input: document } }, ctx);
  writeFileSync(join(cwd, "at.txt"), "written through @\n");
  await capture.beforeToolCall({ toolName: "write", toolCallId: "c2", input: { path: "@at.txt" } }, ctx);
  const file = writer.loadSession("s1");
  const rename = file.records[0];
  assert.equal(rename.path, join(cwd, "src", "renamed.ts"));
  assert.equal(rename.renamedFrom, join(cwd, "old.ts"));
  assert.equal(writer.readBlob(rename.before.hash).toString(), "old content\n", "the preimage is the moved file's content");
  assert.deepEqual(rename.targetBefore, { state: "absent" });
  const added = file.records[1];
  assert.equal(added.path, join(cwd, "@new.ts"), "apply_patch keeps the name as written");
  assert.deepEqual(added.before, { state: "absent" });
  const written = file.records[2];
  assert.equal(written.path, join(cwd, "at.txt"), "write strips a leading @ exactly as pi's write tool resolves it");
  assert.deepEqual(explicitWriteTargets("codemode", { input: "*** Begin Patch" }, "/repo"), []);
});

test("contract helpers", () => {
  assert.equal(isTurnAnchorEntry(userEntry("u")), true);
  assert.equal(isTurnAnchorEntry({ type: "message", message: { role: "custom", customType: "subagent-notify", display: false } }), true);
  assert.equal(isTurnAnchorEntry({ type: "message", message: { role: "custom", customType: "other", display: true } }), false);
  assert.equal(looksBinary(Buffer.from("plain é text")), false);
  assert.equal(looksBinary(Buffer.from([0xff, 0xfe, 0, 0])), false, "a UTF-16 BOM exempts");
  assert.equal(looksBinary(Buffer.from("a\0b")), true);
  const readFileSyncModule = readFileSync(new URL("../file-tree-visibility.ts", import.meta.url), "utf8");
  const hidden = readFileSyncModule.match(/const HIDDEN_NAMES = new Set\(\[([\s\S]*?)\]\)/)[1]
    .split(",").map((entry) => entry.trim().replace(/^"|"$/g, "")).filter(Boolean);
  assert.deepEqual([...WALK_HIDDEN_NAMES].sort(), hidden.sort(), "the walk's hidden names stay in step with the file tree's");
  const credentialSource = readFileSync(new URL("../credential-paths.ts", import.meta.url), "utf8");
  const list = credentialSource.match(/const CREDENTIAL_PATHS = \[([\s\S]*?)\] as const;/)[1];
  const home = "/home/u";
  for (const entry of [".ssh", ".gnupg", ".aws", ".kube", ".netrc", ".npmrc"]) {
    assert.ok(list.includes(`"${entry}"`), `${entry} is a credential path on the host`);
    assert.ok(isSensitivePath(join(home, entry, "x"), home), `${entry} is sensitive for the capture`);
  }
});

const HOUR = 60 * 60 * 1000;

test("P0: a tracked sensitive file changed, deleted or renamed by a tool never reaches the store through the git fallback", async (t) => {
  const { capture, writer, cwd } = setup(t);
  // Secrets committed to git: the baseline skips them, and so must every later path.
  writeFileSync(join(cwd, ".env"), "PARENT_REVIEW_FAKE_SECRET=before\n");
  writeFileSync(join(cwd, "server.pem"), "-----BEGIN PRIVATE KEY-----\nfake\n");
  git(cwd, "add", ".env", "server.pem");
  git(cwd, "commit", "-q", "-m", "secrets");
  const ctx = fakeCtx(cwd, "s1", [userEntry("u1"), assistantEntry("a1", [["bash", {}]])]);
  capture.sessionStart({}, ctx);
  await capture.beginRun({}, ctx);
  await capture.beforeToolCall({ toolName: "bash", toolCallId: "c1", input: {} }, ctx);
  writeFileSync(join(cwd, ".env"), "PARENT_REVIEW_FAKE_SECRET=before and a much longer line\n");
  rmSync(join(cwd, "server.pem"));
  await capture.afterToolCall({ toolName: "bash", toolCallId: "c1" }, ctx, { mayWrite: true });
  // A rename of a key file through apply_patch names it too.
  writeFileSync(join(cwd, "id_ed25519"), "fake key\n");
  await capture.beforeToolCall({ toolName: "apply_patch", toolCallId: "c2", input: { input: "*** Begin Patch\n*** Update File: id_ed25519\n*** Move to: keys/id_ed25519\n@@\n-fake key\n+fake key 2\n*** End Patch" } }, ctx);
  // The tool moves the key file as it said it would.
  mkdirSync(join(cwd, "keys"));
  rmSync(join(cwd, "id_ed25519"));
  writeFileSync(join(cwd, "keys", "id_ed25519"), "fake key 2\n");
  await capture.afterToolCall({ toolName: "apply_patch", toolCallId: "c2" }, ctx, { mayWrite: false });
  await capture.settled({}, ctx);
  const file = writer.loadSession("s1");
  assert.ok(file.records.length >= 3, "the changes are recorded, by name and state only");
  for (const record of file.records) {
    assert.ok(["sensitive"].includes(record.before.state), `${record.path.slice(cwd.length + 1)} before: ${record.before.state}`);
    if (record.after.state !== "absent") assert.equal(record.after.state, "sensitive");
    assert.equal(record.before.hash, undefined);
    assert.equal(record.after.hash, undefined);
  }
  assert.ok(file.records.some((record) => record.path === join(cwd, ".env")));
  assert.ok(file.records.some((record) => record.path === join(cwd, "server.pem") && record.after.state === "absent"), "a deleted key file: sensitive before, absent after");
  const moved = file.records.find((record) => record.renamedFrom);
  assert.equal(moved.renamedFrom, join(cwd, "id_ed25519"));
  assert.equal(moved.before.state, "sensitive", "a renamed key file's content is never its preimage");
  assert.equal(moved.targetBefore.state, "sensitive");
  for (const blob of writer.listBlobs()) {
    assert.ok(!writer.readBlob(blob.hash).toString().includes("PARENT_REVIEW_FAKE_SECRET"));
    assert.ok(!writer.readBlob(blob.hash).toString().includes("PRIVATE KEY"));
  }
});

test("P0: the baseline a run holds is named in the session file and survives the collector until its records cite it", async (t) => {
  const { capture, writer, cwd, agentDir } = setup(t);
  writeFileSync(join(cwd, "normal.txt"), "baseline bytes\n");
  const ctx = fakeCtx(cwd, "s1", [userEntry("u1"), assistantEntry("a1", [["bash", {}]])]);
  capture.sessionStart({}, ctx);
  await capture.beginRun({}, ctx);
  const afterBegin = writer.loadSession("s1");
  const normalHash = writer.writeBlob(Buffer.from("baseline bytes\n")).hash;
  const held = Object.values(afterBegin.holding ?? {}).flatMap((entry) => entry.hashes);
  assert.ok(held.includes(normalHash), "the run's baseline blob is held by name before any record exists");
  assert.equal(afterBegin.records.length, 0);
  assert.ok(writer.readLease("s1"), "the run beats the session's lease while it lasts");
  // The collector runs at once, from "another process", on a blob old enough
  // to be past the write grace: the lease-protected holding keeps it.
  const normalPath = join(writer.root, "blobs", normalHash.slice(0, 2), normalHash);
  const twoHoursAgo = new Date(Date.now() - 2 * HOUR);
  utimesSync(normalPath, twoHoursAgo, twoHoursAgo);
  maintainFileChangesStore({ force: true, agentDir });
  assert.equal(writer.hasBlob(normalHash), true, "a held blob is never collected while the lease beats");
  await capture.beforeToolCall({ toolName: "bash", toolCallId: "c1", input: {} }, ctx);
  writeFileSync(join(cwd, "normal.txt"), "changed\n");
  await capture.afterToolCall({ toolName: "bash", toolCallId: "c1" }, ctx, { mayWrite: true });
  await capture.settled({}, ctx);
  const settledFile = writer.loadSession("s1");
  assert.equal(Object.keys(settledFile.holding ?? {}).length, 0, "the holding is released once the records cite the blob");
  const normal = settledFile.records.find((record) => record.path === join(cwd, "normal.txt"));
  assert.equal(normal.before.hash, normalHash);
  assert.equal(writer.readLease("s1"), null, "the lease is released when the run settles");
  maintainFileChangesStore({ force: true, agentDir });
  assert.equal(writer.hasBlob(normalHash), true, "cited by a record: kept");
  // Nothing cites it any more: collected (past the grace).
  pruneSessionChanges(["s1"], agentDir);
  maintainFileChangesStore({ force: true, agentDir, now: Date.now() + 2 * HOUR });
  assert.equal(writer.hasBlob(normalHash), false);
});

test("P0: a crashed run's holding is released by the next session start; a young unreferenced blob outlives the write window, an old one is collected", async (t) => {
  const { capture, writer, cwd, agentDir, home } = setup(t);
  writeFileSync(join(cwd, "normal.txt"), "baseline bytes\n");
  const ctx = fakeCtx(cwd, "s1", [userEntry("u1")]);
  capture.sessionStart({}, ctx);
  await capture.beginRun({}, ctx);
  const crashed = writer.loadSession("s1");
  const normalHash = writer.writeBlob(Buffer.from("baseline bytes\n")).hash;
  const held = Object.values(crashed.holding ?? {}).flatMap((entry) => entry.hashes);
  assert.ok(held.includes(normalHash));
  // Still mid-write as far as the store knows: within the grace it stays even unreferenced.
  const revived = createFileChangesCapture({ agentDir: () => agentDir, home });
  revived.sessionStart({}, ctx);
  assert.equal(Object.keys(writer.loadSession("s1").holding ?? {}).length, 0, "a session starting in a new process holds nothing");
  maintainFileChangesStore({ force: true, agentDir });
  assert.equal(writer.hasBlob(normalHash), true, "a blob younger than the write grace is never collected");
  maintainFileChangesStore({ force: true, agentDir, now: Date.now() + 2 * HOUR });
  assert.equal(writer.hasBlob(normalHash), false, "past the grace and unreferenced: collected");
});

test("P0: the quota counts unique blobs, spares sessions with a live holding, and keeps the blobs of a session that would not delete", async (t) => {
  const { writer, root, agentDir } = setup(t);
  const twoHoursAgo = new Date(Date.now() - 2 * HOUR);
  const shared = writer.writeBlob(Buffer.from("shared\n"));
  const record = (id, sessionId, path, hash, size) => ({ v: 1, id, sessionId, runId: "r1", cwd: root, path, anchorEntryId: "u1", assistantEntryId: "a1", resultEntryId: null, toolCallId: id, toolName: "edit", kind: "tool", before: { state: "absent" }, after: { state: "captured", hash, size }, time: 1 });
  // Two records of one session cite the same blob: it weighs once.
  writer.saveSession({ v: 1, sessionId: "s", cwd: root, updatedAt: 1, runs: {}, records: [record("a", "s", join(root, "a"), shared.hash, shared.size), record("b", "s", join(root, "b"), shared.hash, shared.size)] });
  maintainFileChangesStore({ force: true, agentDir, quotaBytes: shared.size, now: Date.now() + 2 * HOUR });
  assert.ok(writer.loadSession("s"), "a session that weighs exactly the quota stays (the shared blob counted once)");
  const own = writer.writeBlob(Buffer.from("own\n"));
  const ownFile = join(writer.root, "blobs", own.hash.slice(0, 2), own.hash);
  utimesSync(ownFile, twoHoursAgo, twoHoursAgo);
  writer.saveSession({ v: 1, sessionId: "s2", cwd: root, updatedAt: 2, runs: {}, records: [record("c", "s2", join(root, "c"), own.hash, own.size)] });
  maintainFileChangesStore({ force: true, agentDir, quotaBytes: shared.size + own.size - 1, now: Date.now() + 2 * HOUR });
  assert.equal(writer.loadSession("s"), null, "the oldest session goes first");
  assert.equal(writer.hasBlob(shared.hash), false, "its blob, which nothing else kept, follows");
  assert.ok(writer.loadSession("s2") && writer.hasBlob(own.hash));
  // A live holding spares a session even when it is the oldest and heaviest.
  const held = writer.writeBlob(Buffer.from("held\n".repeat(50)));
  writer.saveSession({ v: 1, sessionId: "live", cwd: root, updatedAt: 1, runs: {}, records: [], holding: { r9: { since: Date.now(), hashes: [held.hash] } } });
  writer.touchLease("live");
  // Five minutes on: the lease still beats, so the holding protects; the session without one goes.
  const fiveMinutesOn = Date.now() + 5 * 60 * 1000;
  maintainFileChangesStore({ force: true, agentDir, quotaBytes: 1, now: fiveMinutesOn });
  assert.ok(writer.loadSession("live"), "a session with a live holding is not pruned");
  assert.ok(writer.hasBlob(held.hash));
  assert.equal(writer.loadSession("s2"), null, "the other session was pruned instead");
  assert.ok(writer.loadSession("live") && writer.hasBlob(held.hash));
  // A session file that would not delete keeps its blobs: the sessions
  // directory is made read-only for the pass, so nothing can be removed.
  const stubborn = writer.writeBlob(Buffer.from("stubborn\n".repeat(20)));
  writer.saveSession({ v: 1, sessionId: "s3", cwd: root, updatedAt: 1, runs: {}, records: [record("d", "s3", join(root, "d"), stubborn.hash, stubborn.size)] });
  const sessionsDir = join(writer.root, "sessions");
  chmodSync(sessionsDir, 0o500);
  try {
    const result = maintainFileChangesStore({ force: true, agentDir, quotaBytes: 1, now: fiveMinutesOn });
    assert.equal(result.prunedAt, undefined, "nothing could be removed");
  } finally {
    chmodSync(sessionsDir, 0o700);
  }
  assert.ok(writer.loadSession("s3"), "the session file survived");
  assert.ok(writer.hasBlob(stubborn.hash), "and so did the blob it cites");
  assert.ok(writer.hasBlob(held.hash));
});

test("P0: a shared blob does not make the collector doom more sessions than the quota needs, and a session whose removal frees nothing stays", async (t) => {
  const { writer, root, agentDir } = setup(t);
  const shared = writer.writeBlob(Buffer.from("shared\n".repeat(10)));
  const a1 = writer.writeBlob(Buffer.from("a1\n".repeat(10)));
  const b1 = writer.writeBlob(Buffer.from("b1\n".repeat(10)));
  const record = (id, sessionId, hash, size) => ({ v: 1, id, sessionId, runId: "r", cwd: root, path: join(root, id), anchorEntryId: "u1", assistantEntryId: null, resultEntryId: null, toolCallId: id, toolName: "edit", kind: "tool", before: { state: "absent" }, after: { state: "captured", hash, size }, time: 1 });
  writer.saveSession({ v: 1, sessionId: "old", cwd: root, updatedAt: 1, runs: {}, records: [record("a", "old", shared.hash, shared.size), record("a1", "old", a1.hash, a1.size)] });
  writer.saveSession({ v: 1, sessionId: "new", cwd: root, updatedAt: 2, runs: {}, records: [record("b", "new", shared.hash, shared.size), record("b1", "new", b1.hash, b1.size)] });
  // Over the quota by a1's size exactly: removing "old" frees a1 alone (shared stays with "new") and meets it.
  const total = shared.size + a1.size + b1.size;
  maintainFileChangesStore({ force: true, agentDir, quotaBytes: total - a1.size, now: Date.now() + 2 * HOUR });
  assert.equal(writer.loadSession("old"), null, "the oldest session goes");
  assert.ok(writer.loadSession("new"), "the newer one is not doomed for bytes it shares");
  assert.ok(writer.hasBlob(shared.hash), "the shared blob stays with the surviving session");
  assert.ok(writer.hasBlob(b1.hash));
  assert.equal(writer.hasBlob(a1.hash), false, "the removed session's own blob follows it");
});

test("P0: interleavings of a collector and a writer in another process never lose a blob the writer is about to cite", async (t) => {
  const { writer, root, agentDir } = setup(t);
  const twoHoursAgo = new Date(Date.now() - 2 * HOUR);
  const other = createStoreWriter(agentDir); // the collector's view; same root, "another process"
  const bytes = Buffer.from("same bytes as before\n");
  const record = (sessionId, hash, size) => ({ v: 1, id: "x", sessionId, runId: "r", cwd: root, path: join(root, "f"), anchorEntryId: "u1", assistantEntryId: null, resultEntryId: null, toolCallId: "c", toolName: "edit", kind: "tool", before: { state: "absent" }, after: { state: "captured", hash, size }, time: 1 });

  // 1. An old blob nothing cites: the collector tombstones it; a writer that
  //    needs the same bytes finds the tombstone and restores it.
  const old = writer.writeBlob(bytes);
  const oldPath = join(writer.root, "blobs", old.hash.slice(0, 2), old.hash);
  utimesSync(oldPath, new Date(Date.now() - 2 * HOUR), new Date(Date.now() - 2 * HOUR));
  maintainFileChangesStore({ force: true, agentDir, now: Date.now() + 2 * HOUR });
  assert.equal(writer.hasBlob(old.hash), false, "tombstoned: out of the live set");
  assert.ok(writer.readBlob(old.hash) !== null, "a reader still reads a tombstone and restores it");
  assert.equal(writer.hasBlob(old.hash), true);
  maintainFileChangesStore({ force: true, agentDir, now: Date.now() + 2 * HOUR });
  assert.equal(writer.hasBlob(old.hash), false);
  const again = writer.writeBlob(bytes);
  assert.equal(again.hash, old.hash);
  assert.equal(writer.hasBlob(old.hash), true, "a writer that reuses the hash restores the blob");

  // 2. The collector took its reference snapshot; the writer then touches the
  //    old blob (reusing it) before phase one re-stats: it is young again and stays.
  utimesSync(oldPath, new Date(Date.now() - 2 * HOUR), new Date(Date.now() - 2 * HOUR));
  const reused = writer.writeBlob(bytes); // touch
  assert.equal(reused.hash, old.hash);
  maintainFileChangesStore({ force: true, agentDir, now: Date.now() });
  assert.equal(writer.hasBlob(old.hash), true, "a blob a writer just reused is past the grace clock again, not past the grace");

  // 3. A live session whose holding is empty at the snapshot writes a new blob
  //    and publishes it a moment later: the grace covers the window.
  writer.saveSession({ v: 1, sessionId: "live", cwd: root, updatedAt: 1, runs: {}, records: [], holding: { r1: { since: Date.now(), hashes: [] } } });
  writer.touchLease("live");
  const fresh = writer.writeBlob(Buffer.from("fresh\n"));
  maintainFileChangesStore({ force: true, agentDir, now: Date.now() });
  writer.saveSession({ v: 1, sessionId: "live", cwd: root, updatedAt: 2, runs: {}, records: [], holding: { r1: { since: Date.now(), hashes: [fresh.hash] } } });
  writer.ensureBlobs([fresh.hash]);
  assert.equal(writer.hasBlob(fresh.hash), true);
  // Its lease stops beating (the process died): the holding no longer protects, past the grace.
  const later = Date.now() + 2 * HOUR;
  maintainFileChangesStore({ force: true, agentDir, now: later });
  assert.equal(writer.hasBlob(fresh.hash), false, "a holding under an expired lease is collected");

  // 4. The same holding under a beating lease survives, however old its run.
  const kept = writer.writeBlob(Buffer.from("kept\n"));
  const keptPath = join(writer.root, "blobs", kept.hash.slice(0, 2), kept.hash);
  utimesSync(keptPath, twoHoursAgo, twoHoursAgo);
  writer.saveSession({ v: 1, sessionId: "waiting", cwd: root, updatedAt: 1, runs: {}, records: [], holding: { r2: { since: Date.now() - 30 * HOUR, hashes: [kept.hash] } } });
  writer.touchLease("waiting");
  maintainFileChangesStore({ force: true, agentDir });
  assert.equal(writer.hasBlob(kept.hash), true, "a run that started a day ago keeps its baseline while its lease beats");
  // The same session after a crash: the lease stops, and past the TTL the holding no longer protects.
  const crashedOn = Date.now() + 2 * HOUR;
  maintainFileChangesStore({ force: true, agentDir, now: crashedOn });
  assert.equal(writer.hasBlob(kept.hash), false, "a holding under a lease that stopped beating is collected");

  // 5. A record citing a blob the collector tombstoned between the read and
  //    the write of the session file: the persist restores it.
  const cited = writer.writeBlob(Buffer.from("cited\n"));
  const citedPath = join(writer.root, "blobs", cited.hash.slice(0, 2), cited.hash);
  utimesSync(citedPath, new Date(Date.now() - 2 * HOUR), new Date(Date.now() - 2 * HOUR));
  other.tombstoneBlob(cited.hash);
  assert.equal(writer.hasBlob(cited.hash), false);
  writer.saveSession({ v: 1, sessionId: "s-cite", cwd: root, updatedAt: 1, runs: {}, records: [record("s-cite", cited.hash, cited.size)] });
  assert.deepEqual(writer.ensureBlobs([cited.hash]), [], "named in the session file, so it is brought back");
  assert.ok(writer.readBlob(cited.hash) !== null);
});

test("P0: a fork keeps reaching a deleted source's history through the sidecar link", async (t) => {
  const { writer, root, agentDir } = setup(t);
  const blob = writer.writeBlob(Buffer.from("history\n"));
  writer.saveSession({ v: 1, sessionId: "source", cwd: root, updatedAt: 1, runs: {}, records: [{ v: 1, id: "x", sessionId: "source", runId: "r", cwd: root, path: join(root, "f"), anchorEntryId: "u1", assistantEntryId: "a1", resultEntryId: null, toolCallId: "c", toolName: "edit", kind: "tool", before: { state: "absent" }, after: { state: "captured", hash: blob.hash, size: blob.size }, time: 1 }] });
  const sourceFile = join(root, "source.jsonl"), forkFile = join(root, "fork.jsonl");
  writeFileSync(sourceFile, JSON.stringify({ type: "session", id: "source", cwd: root, timestamp: "x" }) + "\n");
  writeFileSync(forkFile, JSON.stringify({ type: "session", id: "fork", cwd: root, timestamp: "x", parentSession: sourceFile }) + "\n");
  assert.deepEqual(await referencedSessionIds(forkFile, "fork", agentDir), ["fork", "source"], "while the source file exists its header chain is followed");
  // Deleting the source: session deletion links the fork before the file goes.
  retainFileChangesHistory("fork", "source", sourceFile, agentDir);
  rmSync(sourceFile);
  assert.deepEqual(await referencedSessionIds(forkFile, "fork", agentDir), ["fork", "source"], "after the file is gone the sidecar link keeps the history reachable");
  const pruned = pruneSessionChanges(["source"], agentDir);
  assert.deepEqual(pruned.retained, ["source"], "the source's sidecar is kept while a fork cites it");
  assert.ok(writer.loadSession("source"));
  assert.ok(writer.hasBlob(blob.hash));
  // Once the fork is deleted too, nothing cites the source: it goes.
  pruneSessionChanges(["fork"], agentDir);
  pruneSessionChanges(["source"], agentDir);
  assert.equal(writer.loadSession("source"), null);
  maintainFileChangesStore({ force: true, agentDir, now: Date.now() + 2 * HOUR });
  assert.equal(writer.hasBlob(blob.hash), false);
});

test("P0: a tombstone keeps its content for its whole window (its age is its own, not the content's mtime), then goes", async (t) => {
  const { writer, agentDir } = setup(t);
  const blob = writer.writeBlob(Buffer.from("isolated reviewer fixture\n"));
  const blobFile = join(writer.root, "blobs", blob.hash.slice(0, 2), blob.hash);
  // Old content, nothing citing it: past the write grace by two days.
  utimesSync(blobFile, new Date(Date.now() - 48 * HOUR), new Date(Date.now() - 48 * HOUR));
  const first = maintainFileChangesStore({ force: true, agentDir });
  const tombs = writer.listTombstones();
  assert.equal(tombs.length, 1, "removed from the live set as a tombstone in the same pass");
  assert.ok(Math.abs(tombs[0].tombstonedAt - Date.now()) < 5_000, "the tombstone's age starts now, not at the content's mtime");
  assert.equal(first.tombstoneBytes, Buffer.byteLength("isolated reviewer fixture\n"), "the bytes tombstones hold are reported, not hidden");
  assert.equal(readFileSync(tombs[0].path).toString(), "isolated reviewer fixture\n", "the content is intact through the window");
  assert.equal(writer.hasBlob(blob.hash), false, "out of the live set, so the quota does not count it");
  // A second pass at once: the tombstone is young by its own name and stays.
  maintainFileChangesStore({ force: true, agentDir });
  assert.equal(writer.listTombstones().length, 1);
  // Only past the window, with nothing citing it, is the tombstone deleted.
  maintainFileChangesStore({ force: true, agentDir, now: Date.now() + 25 * HOUR });
  assert.equal(writer.listTombstones().length, 0);
  assert.equal(writer.readBlob(blob.hash), null);
  void blobFile;
});

test("P0: live blobs and tombstones are disjoint sets; a write's temp file is neither; the notice reports tombstone bytes", async (t) => {
  const { writer, agentDir, root } = setup(t);
  const live = writer.writeBlob(Buffer.from("live\n"));
  const gone = writer.writeBlob(Buffer.from("gone\n"));
  const goneFile = join(writer.root, "blobs", gone.hash.slice(0, 2), gone.hash);
  utimesSync(goneFile, new Date(Date.now() - 48 * HOUR), new Date(Date.now() - 48 * HOUR));
  // A temp file a crashed write left behind.
  writeFileSync(join(writer.root, "blobs", gone.hash.slice(0, 2), `.${gone.hash}-crashed.tmp`), "partial");
  maintainFileChangesStore({ force: true, agentDir });
  const blobs = writer.listBlobs();
  assert.deepEqual(blobs.map((blob) => blob.hash), [live.hash], "only a plain 64-hex name is a live blob");
  assert.ok(blobs.every((blob) => /^[0-9a-f]{64}$/.test(blob.hash)));
  const tombs = writer.listTombstones();
  assert.deepEqual(tombs.map((tomb) => tomb.hash), [gone.hash]);
  assert.equal(writer.tombstoneBytes(), Buffer.byteLength("gone\n"));
  assert.equal(storeModule.readStoreNotice(agentDir)?.tombstoneBytes, Buffer.byteLength("gone\n"));
  void root;
});

test("P0: restore, re-tombstone by a stale collector, restore again — the current generation always wins; a delete that lost the race harms nothing", async (t) => {
  const { writer, agentDir, root } = setup(t);
  const blob = writer.writeBlob(Buffer.from("generation\n"));
  const file = join(writer.root, "blobs", blob.hash.slice(0, 2), blob.hash);
  const old = new Date(Date.now() - 48 * HOUR);
  // Collector A: tombstones (generation 1); a writer restores it (its path is gone).
  writer.tombstoneBlob(blob.hash, Date.now());
  assert.equal(writer.writeBlob(Buffer.from("generation\n")).hash, blob.hash);
  assert.equal(writer.hasBlob(blob.hash), true);
  assert.equal(writer.listTombstones().length, 0);
  // Collector B, on a snapshot taken before the writer's reference: tombstones
  // again (generation 2). The writer names the hash and re-checks: the
  // current generation comes back.
  utimesSync(file, old, old);
  const g2 = writer.tombstoneBlob(blob.hash, Date.now());
  assert.ok(g2);
  assert.deepEqual(writer.ensureBlobs([blob.hash]), []);
  assert.equal(writer.readBlob(blob.hash)?.toString(), "generation\n");
  assert.equal(writer.listTombstones().length, 0, "restoring consumed the generation");
  // Collector B's phase two still holds the old path: its delete loses the race
  // (ENOENT) and the live blob is untouched.
  assert.equal(writer.deleteTombstone(g2), false);
  assert.equal(writer.hasBlob(blob.hash), true);
  // Once a record cites the blob, the collector keeps it through both phases.
  writer.saveSession({ v: 1, sessionId: "s", cwd: root, updatedAt: 1, runs: {}, records: [{ v: 1, id: "x", sessionId: "s", runId: "r", cwd: root, path: join(root, "f"), anchorEntryId: "u1", assistantEntryId: null, resultEntryId: null, toolCallId: "c", toolName: "edit", kind: "tool", before: { state: "absent" }, after: { state: "captured", hash: blob.hash, size: blob.size }, time: 1 }] });
  maintainFileChangesStore({ force: true, agentDir });
  assert.equal(writer.hasBlob(blob.hash), true);
  assert.equal(writer.listTombstones().length, 0);
});

test("P0: the host's parent link for a fork survives the fork's own process writing its sidecar", async (t) => {
  const { capture, writer, cwd, agentDir } = setup(t);
  const ctx = fakeCtx(cwd, "fork", [userEntry("u1"), assistantEntry("a1", [["edit", { path: "f" }]]), { id: "t1", type: "message", message: { role: "toolResult", toolCallId: "call-a1-edit", content: [] } }]);
  capture.sessionStart({}, ctx);
  await capture.beginRun({}, ctx);
  // A source without history needs no link: nothing is written into the fork's sidecar.
  assert.deepEqual(retainFileChangesHistory("fork", "no-history", null, agentDir), { ok: true, linked: false });
  assert.equal(writer.loadSession("fork").parentSessionId, undefined);
  // The fork's source (with records of its own) is deleted while the fork runs: the host writes the link.
  const sourceBlob = writer.writeBlob(Buffer.from("history\n"));
  writer.saveSession({ v: 1, sessionId: "source", cwd, updatedAt: 1, runs: {}, records: [{ v: 1, id: "src-1", sessionId: "source", runId: "run-s", cwd, path: join(cwd, "f"), anchorEntryId: "u0", assistantEntryId: "a0", resultEntryId: "t0", toolCallId: "c0", toolName: "write", kind: "tool", before: { state: "absent" }, after: { state: "captured", hash: sourceBlob.hash, size: sourceBlob.size }, time: 0 }] });
  assert.deepEqual(retainFileChangesHistory("fork", "source", null, agentDir), { ok: true, linked: true });
  assert.equal(writer.loadSession("fork").parentSessionId, "source");
  // The fork's child persists its next record from its in-memory copy.
  await capture.beforeToolCall({ toolName: "edit", toolCallId: "call-a1-edit", input: { path: "f" } }, ctx);
  await capture.settled({}, ctx);
  assert.equal(writer.loadSession("fork").parentSessionId, "source", "the child's write keeps the host-owned link");
  assert.deepEqual(await referencedSessionIds(null, "fork", agentDir), ["fork", "source"]);
});

test("P0: a rename out of a sensitive (or out-of-scope) path withholds the destination's content too, through chained renames and the run-end pass", async (t) => {
  const { capture, writer, cwd, root } = setup(t);
  const env = join(cwd, ".env");
  writeFileSync(env, "PARENT_FAKE_SECRET=from-env\n");
  const regular = join(cwd, "regular.txt");
  const chained = join(cwd, "chained.txt");
  const ctx = fakeCtx(cwd, "s1", [userEntry("u1"), assistantEntry("a1", [["apply_patch", {}], ["apply_patch", {}]])]);
  capture.sessionStart({}, ctx);
  await capture.beginRun({}, ctx);
  // .env -> regular.txt (same bytes): the source is withheld, so is the destination.
  await capture.beforeToolCall({ toolName: "apply_patch", toolCallId: "c1", input: { input: "*** Begin Patch\n*** Update File: .env\n*** Move to: regular.txt\n@@\n-PARENT_FAKE_SECRET=from-env\n+PARENT_FAKE_SECRET=from-env\n*** End Patch" } }, ctx);
  renameSync(env, regular);
  await capture.afterToolCall({ toolName: "apply_patch", toolCallId: "c1" }, ctx, { mayWrite: false });
  // regular.txt -> chained.txt in the same run: the provenance follows the chain.
  await capture.beforeToolCall({ toolName: "apply_patch", toolCallId: "c2", input: { input: "*** Begin Patch\n*** Update File: regular.txt\n*** Move to: chained.txt\n@@\n x\n*** End Patch" } }, ctx);
  renameSync(regular, chained);
  await capture.afterToolCall({ toolName: "apply_patch", toolCallId: "c2" }, ctx, { mayWrite: false });
  await capture.settled({}, ctx);
  const file = writer.loadSession("s1");
  const explicit = file.records.filter((record) => record.kind === "tool");
  assert.equal(explicit.length, 2);
  assert.equal(explicit[0].before.state, "sensitive", "the source: sensitive by name");
  assert.equal(explicit[0].after.state, "sensitive", "the destination with the same content: withheld by provenance, not captured");
  assert.equal(explicit[0].renamedFrom, env);
  assert.equal(explicit[1].before.state, "sensitive", "a later rename of the destination in this run: still withheld");
  assert.equal(explicit[1].after.state, "sensitive");
  // The run-end detection sees chained.txt as new but cannot store it either.
  for (const record of file.records) {
    for (const snapshot of [record.before, record.after, record.targetBefore]) {
      assert.ok(!snapshot || snapshot.state !== "captured", `${record.path}: nothing captured`);
    }
  }
  for (const blob of writer.listBlobs()) {
    assert.ok(!writer.readBlob(blob.hash).toString().includes("PARENT_FAKE_SECRET"), "the blob store never holds the secret");
  }
  // A rename from outside the scope is withheld the same way.
  const outside = join(root, "outside.txt");
  writeFileSync(outside, "from outside\n");
  const ctx2 = fakeCtx(cwd, "s2", [userEntry("u1"), assistantEntry("a1", [["apply_patch", {}]])]);
  capture.sessionStart({}, ctx2);
  await capture.beginRun({}, ctx2);
  await capture.beforeToolCall({ toolName: "apply_patch", toolCallId: "c3", input: { input: `*** Begin Patch\n*** Update File: ${outside}\n*** Move to: brought-in.txt\n@@\n x\n*** End Patch` } }, ctx2);
  copyFileSync(outside, join(cwd, "brought-in.txt"));
  await capture.afterToolCall({ toolName: "apply_patch", toolCallId: "c3" }, ctx2, { mayWrite: false });
  await capture.settled({}, ctx2);
  const brought = writer.loadSession("s2").records.find((record) => record.path === join(cwd, "brought-in.txt"));
  assert.equal(brought.before.state, "out-of-scope");
  assert.equal(brought.after.state, "out-of-scope", "content brought in from outside the scope is not captured either");
});

test("P0: the quota converges — a blob every session shares is freed by its last owner, live leases and young blobs stay out of it, and a failed delete is reported honestly", async (t) => {
  const { writer, root, agentDir } = setup(t);
  const EPOCH = new Date(0);
  const age = (hash) => utimesSync(join(writer.root, "blobs", hash.slice(0, 2), hash), EPOCH, EPOCH);
  const record = (id, sessionId, hash, size) => ({ v: 1, id, sessionId, runId: "r", cwd: root, path: join(root, id), anchorEntryId: "u1", assistantEntryId: null, resultEntryId: null, toolCallId: id, toolName: "edit", kind: "tool", before: { state: "absent" }, after: { state: "captured", hash, size }, time: 1 });
  const liveBytes = () => writer.listBlobs().reduce((sum, blob) => sum + blob.size, 0);
  const later = Date.now() + 2 * HOUR;

  // The reviewer's case: one 50-byte blob, two sessions citing only it, no lease, quota 1.
  const shared = writer.writeBlob(Buffer.from("a shared blob that exceeds the tiny fixture quota\n"));
  assert.equal(shared.size, 50);
  age(shared.hash);
  writer.saveSession({ v: 1, sessionId: "s1", cwd: root, updatedAt: 1, runs: {}, records: [record("a", "s1", shared.hash, shared.size)] });
  writer.saveSession({ v: 1, sessionId: "s2", cwd: root, updatedAt: 2, runs: {}, records: [record("b", "s2", shared.hash, shared.size)] });
  const allShared = maintainFileChangesStore({ force: true, agentDir, quotaBytes: 1, now: later });
  assert.equal(liveBytes(), 0, "over quota: both owners go, the shared blob with them");
  assert.equal(writer.loadSession("s1"), null);
  assert.equal(writer.loadSession("s2"), null);
  assert.ok(allShared.prunedAt);
  assert.equal(writer.listTombstones().length, 1, "removed as a tombstone (its window), reported in the notice");
  assert.equal(storeModule.readStoreNotice(agentDir)?.tombstoneBytes, 50, "the bytes a tombstone still holds are visible");
  maintainFileChangesStore({ force: true, agentDir, quotaBytes: 1, now: later + 25 * HOUR });
  assert.equal(writer.listTombstones().length, 0, "and go after the window");

  // Partial sharing: s3 keeps {shared, own3}, s4 keeps {shared}. Over quota by own3's size:
  // removing the oldest (s3) frees own3 alone and meets the quota; s4 survives with the shared blob.
  const shared2 = writer.writeBlob(Buffer.from("shared\n".repeat(4)));
  const own3 = writer.writeBlob(Buffer.from("own3\n".repeat(4)));
  age(shared2.hash); age(own3.hash);
  writer.saveSession({ v: 1, sessionId: "s3", cwd: root, updatedAt: 10, runs: {}, records: [record("c", "s3", shared2.hash, shared2.size), record("c2", "s3", own3.hash, own3.size)] });
  writer.saveSession({ v: 1, sessionId: "s4", cwd: root, updatedAt: 20, runs: {}, records: [record("d", "s4", shared2.hash, shared2.size)] });
  maintainFileChangesStore({ force: true, agentDir, quotaBytes: shared2.size, now: later + 25 * HOUR });
  assert.equal(writer.loadSession("s3"), null, "the oldest goes: its removal frees what only it keeps");
  assert.ok(writer.loadSession("s4"), "the newer owner of the shared blob survives");
  assert.equal(writer.hasBlob(shared2.hash), true);

  // Isolate the lease case: nothing else is left to prune.
  pruneSessionChanges(["s4"], agentDir);
  maintainFileChangesStore({ force: true, agentDir, now: later + 25 * HOUR });
  // An owner with a live lease is never a candidate: the quota stays exceeded rather than deleting a running session's history.
  const live = writer.writeBlob(Buffer.from("live\n".repeat(6)));
  age(live.hash);
  writer.saveSession({ v: 1, sessionId: "running", cwd: root, updatedAt: 1, runs: {}, records: [record("e", "running", live.hash, live.size)] });
  writer.touchLease("running");
  const leased = maintainFileChangesStore({ force: true, agentDir, quotaBytes: 1, now: Date.now() + 5 * 60 * 1000 });
  assert.ok(writer.loadSession("running"));
  assert.equal(writer.hasBlob(live.hash), true);
  assert.equal(leased.prunedAt, undefined, "nothing could be removed: said so, not a silent pass");
  writer.releaseLease("running");

  // A young unreferenced blob cannot be collected yet and must not cost a session its history for nothing.
  const young = writer.writeBlob(Buffer.from("young\n".repeat(8)));
  writer.saveSession({ v: 1, sessionId: "young-owner", cwd: root, updatedAt: 5, runs: {}, records: [record("f", "young-owner", young.hash, young.size)] });
  maintainFileChangesStore({ force: true, agentDir, quotaBytes: 1, now: Date.now() });
  assert.ok(writer.loadSession("young-owner"), "a session whose every blob is inside the write grace is kept: removing it would free nothing now");

  // A delete that fails keeps the session and its blobs; the next pass retries.
  const stubborn = writer.writeBlob(Buffer.from("stubborn\n".repeat(20)));
  age(stubborn.hash);
  writer.saveSession({ v: 1, sessionId: "s-locked", cwd: root, updatedAt: 1, runs: {}, records: [record("g", "s-locked", stubborn.hash, stubborn.size)] });
  const sessionsDir = join(writer.root, "sessions");
  chmodSync(sessionsDir, 0o500);
  try {
    const failed = maintainFileChangesStore({ force: true, agentDir, quotaBytes: 1, now: Date.now() + 2 * HOUR });
    assert.equal(failed.prunedAt, undefined);
    assert.ok(writer.loadSession("s-locked") && writer.hasBlob(stubborn.hash));
  } finally {
    chmodSync(sessionsDir, 0o700);
  }
  maintainFileChangesStore({ force: true, agentDir, quotaBytes: 1, now: Date.now() + 2 * HOUR });
  assert.equal(writer.loadSession("s-locked"), null, "the next pass removes it");
});

// --- the store lock: the sidecar's writers across processes take turns ----------------

const lockDirOf = (agentDir, sessionId) => join(agentDir, "pi-web", "file-changes", "locks", `${sessionId}.lock`);

/** A write run with one record on disk: sessionStart → beginRun → write tool → result → settle. */
async function recordedWriteRun(capture, cwd, sessionId = "s1") {
  const ctx = fakeCtx(cwd, sessionId, [userEntry("u1"), assistantEntry("a1", [["write", { path: "a.txt", content: "v1\n" }]])]);
  capture.sessionStart({}, ctx);
  await capture.beginRun({}, ctx);
  await capture.beforeToolCall({ toolName: "write", toolCallId: "call-a1-write", input: { path: "a.txt", content: "v1\n" } }, ctx);
  writeFileSync(join(cwd, "a.txt"), "v1\n");
  await capture.afterToolCall({ toolName: "write", toolCallId: "call-a1-write" }, ctx, { mayWrite: false });
  capture.turnEnd({ toolResults: [{ toolCallId: "call-a1-write" }], toolResultEntryIds: ["r1"], messageEntryId: "a1" }, ctx);
  await capture.settled({}, ctx);
  return ctx;
}

test("P0: a persist that finds the session's store lock held keeps the records in memory, flags the run, and the next persist writes it all", async (t) => {
  const { capture, writer, cwd, agentDir, notices } = setup(t);
  const ctx = fakeCtx(cwd, "s1", [userEntry("u1"), assistantEntry("a1", [["write", { path: "a.txt", content: "v1\n" }]])]);
  capture.sessionStart({}, ctx);
  await capture.beginRun({}, ctx);
  assert.equal(writer.loadSession("s1").runs && Object.keys(writer.loadSession("s1").runs).length, 1, "written before the lock existed");
  // Another process holds the lock (the host's collector or fork-link writer).
  mkdirSync(lockDirOf(agentDir, "s1"), { recursive: true });
  await capture.beforeToolCall({ toolName: "write", toolCallId: "call-a1-write", input: { path: "a.txt", content: "v1\n" } }, ctx);
  assert.equal(writer.loadSession("s1").records.length, 0, "nothing was written under a lock another process holds");
  assert.ok(capture._state().run.flags.includes("store-busy"), "the run says its records are not on disk");
  assert.equal(notices.length, 0, "a tool-time skip is retried by the next persist: not announced");
  writeFileSync(join(cwd, "a.txt"), "v1\n");
  await capture.afterToolCall({ toolName: "write", toolCallId: "call-a1-write" }, ctx, { mayWrite: false });
  assert.equal(writer.loadSession("s1").records.length, 0, "still held, still unwritten");
  rmSync(lockDirOf(agentDir, "s1"), { recursive: true });
  capture.turnEnd({ toolResults: [{ toolCallId: "call-a1-write" }], toolResultEntryIds: ["r1"], messageEntryId: "a1" }, ctx);
  const file = writer.loadSession("s1");
  assert.equal(file.records.length, 1, "the next persist writes the buffered records");
  assert.equal(file.records[0].resultEntryId, "r1");
  assert.equal(file.records[0].after.hash, writer.loadSession("s1").records[0].after.hash);
  assert.ok(!capture._state().run.flags.includes("store-busy"), "and the flag goes once they are on disk");
});

test("P0: a run's final persist waits longer for the lock and, if it never comes, says so once — the tool calls were never delayed", async (t) => {
  const { capture, writer, cwd, agentDir, notices } = setup(t, { capture: { lockWaitMs: 5, settleLockWaitMs: 40 } });
  const ctx = fakeCtx(cwd, "s1", [userEntry("u1"), assistantEntry("a1", [["write", { path: "a.txt", content: "v1\n" }]])]);
  capture.sessionStart({}, ctx);
  await capture.beginRun({}, ctx);
  mkdirSync(lockDirOf(agentDir, "s1"), { recursive: true });
  const started = Date.now();
  await capture.beforeToolCall({ toolName: "write", toolCallId: "call-a1-write", input: { path: "a.txt", content: "v1\n" } }, ctx);
  assert.ok(Date.now() - started < 40, "a tool-time persist waits only its short bound");
  assert.equal(notices.length, 0);
  writeFileSync(join(cwd, "a.txt"), "v1\n");
  await capture.afterToolCall({ toolName: "write", toolCallId: "call-a1-write" }, ctx, { mayWrite: false });
  const settling = Date.now();
  await capture.settled({}, ctx);
  assert.ok(Date.now() - settling >= 40, "the run's end waits out the longer bound");
  assert.equal(notices.length, 1, "the records are still not on disk at the run's end: announced once");
  assert.match(notices[0].message, /waiting for another process/);
  assert.equal(notices[0].level, "warning");
  assert.equal(writer.loadSession("s1").records.length, 0);
  // The next run in the same process writes everything with its first persist,
  // and the note about the unwritten end goes with it.
  rmSync(lockDirOf(agentDir, "s1"), { recursive: true });
  await capture.beginRun({}, ctx);
  const landed = writer.loadSession("s1");
  assert.equal(landed.records.length, 1, "the previous run's records land with the next run's first persist");
  assert.equal(landed.records[0].after.state, "captured", "with the postimage the run did read");
  assert.equal(Object.values(landed.runs).some((runState) => runState.flags.includes("store-busy")), false, "on disk now, so the note is gone");
  await capture.settled({}, ctx);
});

test("P0: the collector skips a session whose lock another process holds and reports it; the next pass removes it", async (t) => {
  const { capture, writer, cwd, agentDir } = setup(t);
  await recordedWriteRun(capture, cwd);
  assert.equal(writer.readLease("s1"), null, "the run is over: no live lease");
  mkdirSync(lockDirOf(agentDir, "s1"), { recursive: true });
  const skipped = maintainFileChangesStore({ force: true, agentDir, quotaBytes: 1, now: Date.now() + 2 * HOUR, lockWaitMs: 20 });
  assert.deepEqual(skipped.skippedBusy, ["s1"], "said which session it could not get");
  assert.equal(skipped.prunedAt, undefined, "nothing was pruned this pass");
  assert.ok(writer.loadSession("s1"), "a sidecar another process is writing is not deleted under it");
  rmSync(lockDirOf(agentDir, "s1"), { recursive: true });
  const next = maintainFileChangesStore({ force: true, agentDir, quotaBytes: 1, now: Date.now() + 2 * HOUR, lockWaitMs: 20 });
  assert.equal(next.skippedBusy, undefined);
  assert.equal(writer.loadSession("s1"), null, "the next pass removes it");
  assert.ok(next.prunedAt);
});

test("P0: a session delete keeps a sidecar whose lock is held, and the fork's parent link waits for the fork's lock", async (t) => {
  const { capture, writer, cwd, agentDir } = setup(t);
  await recordedWriteRun(capture, cwd);
  const quick = { lockWaitMs: 20 };
  mkdirSync(lockDirOf(agentDir, "s1"), { recursive: true });
  assert.deepEqual(pruneSessionChanges(["s1"], agentDir, quick).retained, ["s1"], "kept this time: reported with the retained ones");
  assert.ok(writer.loadSession("s1"));
  mkdirSync(lockDirOf(agentDir, "fork"), { recursive: true });
  // Both locks held: the source's own parent link is confirmed first, and its busy lock is a failure.
  assert.deepEqual(retainFileChangesHistory("fork", "s1", null, agentDir, quick), { ok: false, reason: "busy", sessionId: "s1" }, "an explicit, retryable failure naming the session whose lock was held");
  assert.equal(writer.loadSession("fork"), null, "nothing half-done: the fork's link waits for the source's");
  rmSync(lockDirOf(agentDir, "s1"), { recursive: true });
  assert.deepEqual(retainFileChangesHistory("fork", "s1", null, agentDir, quick), { ok: false, reason: "busy", sessionId: "fork" }, "the source's sidecar link is written, then the fork's lock refuses: an explicit failure naming the fork's session, so the caller keeps the source");
  assert.equal(writer.loadSession("fork"), null, "the fork's link is not written over a file another process holds");
  rmSync(lockDirOf(agentDir, "fork"), { recursive: true });
  assert.deepEqual(retainFileChangesHistory("fork", "s1", null, agentDir, quick), { ok: true, linked: true });
  assert.equal(writer.loadSession("fork").parentSessionId, "s1");
  // The capture of the fork, loaded before the link, keeps it: the link is taken from disk under the lock.
  const forkCtx = fakeCtx(cwd, "fork", [userEntry("u1"), assistantEntry("a1", [["write", { path: "f", content: "x\n" }]])]);
  capture.sessionStart({}, forkCtx);
  assert.deepEqual(retainFileChangesHistory("fork", "s1", null, agentDir, quick), { ok: true, linked: false }, "the existing link is left as it is");
  // With the locks free, what keeps the sidecar is the fork's citation, not the lock.
  assert.deepEqual(pruneSessionChanges(["s1"], agentDir, quick).retained, ["s1"]);
  assert.ok(writer.loadSession("s1") && writer.loadSession("fork"), "a source a fork cites stays: the fork's history reaches through it");
});

test("P0: a run whose lease cannot be published under the session lock is not captured: it says so, and the tool calls still run", async (t) => {
  const { capture, writer, cwd, agentDir, notices } = setup(t, { capture: { settleLockWaitMs: 40 } });
  const branch = [userEntry("u1"), assistantEntry("a1", [["write", { path: "a.txt", content: "v1\n" }]])];
  const ctx = fakeCtx(cwd, "s1", branch);
  capture.sessionStart({}, ctx);
  assert.equal(writer.readLease("s1"), null, "no run yet: no lease");
  // Another process holds the session's lock when the run starts.
  mkdirSync(lockDirOf(agentDir, "s1"), { recursive: true });
  await capture.beginRun({}, ctx);
  const skipped = capture._state().run;
  assert.equal(skipped?.skipped, true, "the run exists only to say it was not captured");
  assert.equal(skipped.leasePublished, false);
  assert.ok(skipped.flags.includes("store-busy"));
  assert.equal(notices.length, 1, "said to the user, content-free");
  assert.match(notices[0].message, /not being captured for this run/);
  assert.equal(writer.readLease("s1"), null, "no lease was published: nothing pretends to protect the run");
  // The tool call is not blocked; nothing of it is recorded.
  await capture.beforeToolCall({ toolName: "write", toolCallId: "call-a1-write", input: { path: "a.txt", content: "v1\n" } }, ctx);
  assert.equal(capture._state().session.file.records.length, 0);
  await capture.settled({}, ctx);
  assert.equal(capture._state().run, null, "the skipped run is over");
  assert.equal(writer.loadSession("s1"), null, "nothing of the run reached the disk");
  // The lock frees: the next run publishes under it.
  rmSync(lockDirOf(agentDir, "s1"), { recursive: true });
  await capture.beginRun({}, ctx);
  const next = capture._state().run;
  assert.equal(next.skipped, false);
  assert.equal(writer.readLease("s1").token, next.runId, "the lease names the run");
  assert.equal(Object.values(writer.loadSession("s1").runs).some((runState) => runState.flags.includes("store-busy")), false, "a run skipped before the sidecar was read leaves no entry; the notice was its record");
  await capture.settled({}, ctx);
  assert.equal(writer.readLease("s1"), null);
});

test("P0: the lease is the run's: its beats extend only its own lease and stop when another run owns it; its end releases only its own", async (t) => {
  const logs = [];
  const { capture, writer, cwd, agentDir } = setup(t, { capture: { log: (line) => logs.push(line) } });
  const ctx = fakeCtx(cwd, "s1", [userEntry("u1"), assistantEntry("a1", [["write", { path: "a.txt", content: "v1\n" }]])]);
  capture.sessionStart({}, ctx);
  await capture.beginRun({}, ctx);
  const runId = capture._state().run.runId;
  assert.equal(writer.readLease("s1").token, runId);
  const firstBeat = writer.readLease("s1").heartbeat;
  capture._beatLease();
  assert.equal(writer.readLease("s1").token, runId);
  assert.ok(writer.readLease("s1").heartbeat >= firstBeat, "the owner's beat extends its lease");
  assert.ok(capture._state().run.leaseTimer, "the beat keeps the timer");
  // The lock held at a beat: skipped, nothing extended, nothing claimed; the next beat retries.
  mkdirSync(lockDirOf(agentDir, "s1"), { recursive: true });
  const before = writer.readLease("s1").heartbeat;
  capture._beatLease();
  assert.equal(writer.readLease("s1").heartbeat, before, "a beat the lock makes it miss extends nothing");
  assert.ok(logs.some((line) => /lease beat skipped: store lock busy/.test(line)));
  rmSync(lockDirOf(agentDir, "s1"), { recursive: true });
  // Another run takes the session's lease: this run's beats end and never touch it.
  writer.touchLease("s1", { token: "run-other" });
  const otherBeat = writer.readLease("s1").heartbeat;
  capture._beatLease();
  assert.equal(writer.readLease("s1").token, "run-other");
  assert.equal(writer.readLease("s1").heartbeat, otherBeat, "not extended by the run that no longer owns it");
  assert.equal(capture._state().run.leaseTimer, null, "the heartbeat stopped");
  assert.ok(logs.some((line) => /lease no longer this run's/.test(line)));
  // This run ends: the other run's lease stays.
  await capture.settled({}, ctx);
  assert.equal(writer.readLease("s1")?.token, "run-other", "released only its own");
  assert.ok(logs.some((line) => /lease left in place: another run owns it/.test(line)));
  writer.releaseLease("s1");
});

test("P0: the run's first read of the sidecar and its lease publish share the session lock with the collector's delete", async (t) => {
  const { capture, writer, cwd, agentDir } = setup(t, { capture: { settleLockWaitMs: 40 } });
  const later = Date.now() + 2 * HOUR;
  // A finished run's sidecar: the collector may remove it (no live lease, past the grace).
  await recordedWriteRun(capture, cwd);
  maintainFileChangesStore({ force: true, agentDir, quotaBytes: 1, now: later, lockWaitMs: 20 });
  assert.equal(writer.loadSession("s1"), null, "the quota removed the idle session's sidecar");
  // A new process reads the session: nothing on disk, read under the lock, published under the same lock.
  capture.sessionStart({}, fakeCtx(cwd, "s1", [userEntry("u1")]));
  await capture.beginRun({}, fakeCtx(cwd, "s1", [userEntry("u1")]));
  assert.equal(capture._state().run.leasePublished, true);
  const held = maintainFileChangesStore({ force: true, agentDir, quotaBytes: 1, now: later, lockWaitMs: 20 });
  // The lease beats (its heartbeat is now, `later` only ages blobs): the session is not a candidate.
  assert.equal(held.prunedAt, undefined, "a run that published under the lock is not deleted under it");
  await capture.settled({}, fakeCtx(cwd, "s1", [userEntry("u1")]));
});
