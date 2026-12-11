/**
 * The host's reading of the sidecar: net changes over a turn (A→B→C is A→C,
 * A→B→A is nothing), the turn mapping on a branch (abandoned branches and
 * forks), the transcript fallback and its adapters, the fork chain, and the
 * store's quota and pruning. Pure functions over fixtures written with the
 * same writer the capture uses; no pi binary, no network.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";
import { createStoreWriter } from "./writer.mjs";

// The host modules import their own dependencies without extensions, as the
// app's TypeScript does; jiti resolves them the way Next and the other tests do.
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const { parsePatchFiles } = await jiti.import("@pierre/diffs");
const { computeNetChange, parseNetDiff, diffLineCounts } = await jiti.import("./net-change.ts");
const {
  branchEntries,
  branchStateOf,
  computeTurnChangeDetailAsync,
  computeTurnChangeStats,
  groupRecordsByPath,
  listSessionChanges,
  resetSessionChangeListCacheForTests,
  resolveBranch,
  splitIntoTurns,
  turnChangeDetail,
} = await jiti.import("./turn-changes.ts");
const { shutdownFileChangesDiffPoolForTests } = await jiti.import("./diff-pool.ts");
test.after(async () => {
  await shutdownFileChangesDiffPoolForTests();
});
const { legacyChangesForTurn } = await jiti.import("./legacy.ts");
// The format adapters live in the browser-safe module the chat imports; the
// legacy account reuses them, so their behaviour is pinned where they are.
const { numberedDiffToRows, rowsToUnifiedPatch, toolCallDiffPatch } = await jiti.import("./patch-adapters.ts");
const { maintainFileChangesStore, pruneSessionChanges, readStoreNotice, readStoreRevision, referencedSessionIds } = await jiti.import("./store.ts");

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "file-changes-read-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  const writer = createStoreWriter(agentDir);
  const text = (value) => ({ state: "captured", ...writer.writeBlob(Buffer.from(value)) });
  const readText = (hash) => writer.readBlob(hash)?.toString() ?? null;
  return { root, agentDir, writer, text, readText };
}

const snap = (root, time, path, before, after, extra = {}) => ({
  v: 1, id: `${path}-${time}`, sessionId: "s", runId: "r1", cwd: root, path, anchorEntryId: "u1", assistantEntryId: "a1", resultEntryId: "t1",
  toolCallId: `c${time}`, toolName: "edit", kind: "tool", before, after, time, ...extra,
});

test("net change: A→B→C folds to A→C with counts from one parse; A→B→A is unchanged with both steps kept", (t) => {
  const { root, text, readText } = setup(t);
  const a = text("one\ntwo\nthree\n"), b = text("one\nTWO\nthree\n"), c = text("zero\none\nTWO\nthree\n");
  const forward = computeNetChange([snap(root, 1, "f", a, b), snap(root, 2, "f", b, c)], readText);
  assert.equal(forward.status, "modified");
  assert.equal(forward.before.hash, a.hash);
  assert.equal(forward.after.hash, c.hash);
  // Counts are whatever the one parse says (line matching may realign); the file grew by one line.
  assert.deepEqual({ added: forward.added, removed: forward.removed }, diffLineCounts(forward.fileDiff));
  assert.equal(forward.added - forward.removed, 1);
  assert.equal(forward.steps.length, 2);
  const back = computeNetChange([snap(root, 1, "f", a, b), snap(root, 2, "f", b, a)], readText);
  assert.equal(back.status, "unchanged");
  assert.deepEqual({ added: back.added, removed: back.removed }, { added: 0, removed: 0 });
  assert.equal(back.steps.length, 2, "the steps stay visible as provenance");
  // The same parse the viewer receives.
  const counts = diffLineCounts(parseNetDiff("f", "x\ny\n", "x\nz\n"));
  assert.deepEqual(counts, { added: 1, removed: 1 });
});

test("net change statuses: added, deleted, rename, binary, interrupted, detected, git preimage, missing baseline", (t) => {
  const { root, text, readText } = setup(t);
  const absent = { state: "absent" };
  const file = join(root, "f");
  assert.equal(computeNetChange([snap(root, 1, file, absent, text("x\n"))], readText).status, "added");
  assert.equal(computeNetChange([snap(root, 1, file, text("x\n"), absent)], readText).status, "deleted");
  const moved = computeNetChange([snap(root, 1, join(root, "new"), text("same\n"), text("same\n"), { renamedFrom: join(root, "old") })], readText);
  assert.equal(moved.status, "renamed");
  assert.equal(moved.renamedFrom, join(root, "old"));
  assert.equal(computeNetChange([snap(root, 1, file, text("x\n"), { state: "binary", size: 3 })], readText).status, "binary");
  const interrupted = computeNetChange([snap(root, 1, file, text("x\n"), { state: "unknown" }, { interrupted: true })], readText);
  assert.equal(interrupted.status, "unavailable");
  assert.ok(interrupted.flags.includes("interrupted"));
  const detected = computeNetChange([snap(root, 1, file, { state: "captured", hash: "0".repeat(64), origin: "git-head" }, text("x\n"), { kind: "detected" })], readText);
  assert.ok(detected.flags.includes("detected") && detected.flags.includes("preimage-git"), detected.flags.join(","));
  const missing = computeNetChange([snap(root, 1, file, { state: "unknown" }, text("x\n"))], readText);
  assert.equal(missing.status, "modified");
  assert.ok(missing.flags.includes("baseline-missing"));
  assert.equal(computeNetChange([snap(root, 1, file, text("x\n"), { state: "out-of-scope" })], readText).status, "unavailable");
});

const user = (id) => ({ id, type: "message", parentId: null, message: { role: "user", content: "go" } });
const assistant = (id, calls) => ({ id, type: "message", parentId: null, message: { role: "assistant", content: calls.map(([name, args]) => ({ type: "toolCall", id: `call-${id}-${name}`, name, arguments: args })) } });
const toolResult = (id, toolCallId, details) => ({ id, type: "message", parentId: null, message: { role: "toolResult", toolCallId, toolName: "edit", content: [], details } });
function link(entries) {
  for (let index = 1; index < entries.length; index += 1) entries[index].parentId = entries[index - 1].id;
  return entries;
}

test("turns follow the branch from the leaf: an abandoned branch's records never show, a steer starts a turn", async (t) => {
  const { root, agentDir, text, readText, writer } = setup(t);
  const file = join(root, "f");
  const branch = link([
    user("u1"), assistant("a1", [["edit", { path: "f" }]]), toolResult("t1", "call-a1-edit"),
    user("u2"), assistant("a2", [["edit", { path: "f" }]]), toolResult("t2", "call-a2-edit"),
    // Abandoned: a sibling of u2 under t1, with its own record.
  ]);
  const abandoned = link([{ ...user("u3"), parentId: "t1" }, assistant("a3", [["edit", { path: "g" }]])]);
  const records = [
    snap(root, 1, file, text("a\n"), text("b\n")),
    { ...snap(root, 2, file, text("b\n"), text("c\n")), anchorEntryId: "u2", assistantEntryId: "a2", resultEntryId: "t2" },
    { ...snap(root, 3, join(root, "g"), text("g\n"), text("h\n")), anchorEntryId: "u3", assistantEntryId: "a3" },
  ];
  writer.saveSession({ v: 1, sessionId: "s", cwd: root, updatedAt: 1, runs: { r1: { runId: "r1", startedAt: 0, settledAt: 1, anchorEntryId: "u1", flags: ["detection-by-stat"] } }, records });
  let listReads = 0;
  const source = {
    sessionId: "s", entries: [...branch, ...abandoned], leafId: "t2", cwd: root, agentDir,
    records: [{ sessionId: "s", file: writer.loadSession("s") }],
    readText: (hash) => { listReads += 1; return readText(hash); },
  };
  const list = listSessionChanges(source);
  assert.equal(listReads, 0, "metadata list reads zero blobs");
  assert.equal(list.source, "captured");
  assert.deepEqual(list.turns.map((turn) => turn.anchorEntryId), ["u1", "u2"]);
  assert.deepEqual(list.turns[0].changes.map((change) => [change.status, change.statsStatus, change.added, change.removed]), [["modified", "pending", null, null]]);
  assert.deepEqual(list.turns[0].flags, ["detection-by-stat"]);
  assert.equal(list.turns[1].changes.length, 1);
  // Per-turn stats computes exact counts for the asked turn on demand.
  const u1Stats = await computeTurnChangeStats(source, "u1");
  assert.deepEqual(u1Stats.changes.map((change) => [change.status, change.statsStatus, change.added, change.removed]), [["modified", "ready", 1, 1]]);
  // Navigating to the abandoned leaf shows its turn and hides the other.
  const other = listSessionChanges({ ...source, leafId: "a3" });
  assert.deepEqual(other.turns.map((turn) => turn.anchorEntryId), ["u1", "u3"]);
  assert.equal(await computeTurnChangeStats({ ...source, leafId: "a3" }, "u2"), null, "off-branch turn has no stats");
  assert.deepEqual(branchEntries(source.entries, "t2").map((entry) => entry.id), ["u1", "a1", "t1", "u2", "a2", "t2"]);
  assert.equal(splitIntoTurns(branchEntries(source.entries, "t2")).length, 2);
});

test("extension-started turns agree with the UI and re-map old capture anchors by assistant entry", async (t) => {
  const { root, text, readText } = setup(t);
  const { buildSessionContext } = await jiti.import("../session-reader.ts");
  const { getTurnAnchors } = await jiti.import("../message-display.ts");
  for (const rawCustom of [false, true]) {
    const wake = rawCustom
      ? { id: "wake", type: "custom_message", customType: "watcher", display: true, content: "new work" }
      : { id: "wake", type: "message", message: { role: "custom", customType: "watcher", display: true, content: "new work" } };
    const entries = link([user("u1"), { ...assistant("old", []), message: { role: "assistant", content: [], stopReason: "stop" } },
      // A raw system entry must not break the contextual boundary the UI sees.
      { id: "sys", type: "message", message: { role: "system", content: "not a turn" } }, wake,
      assistant("a2", [["write", { path: "new.txt", content: "new\n" }], ["bash", { command: "rm gone.txt" }]])]);
    const context = buildSessionContext(entries, "a2");
    const anchors = getTurnAnchors(context.messages).flatMap((yes, i) => yes ? [context.entryIds[i]] : []);
    assert.deepEqual(splitIntoTurns(entries).map((turn) => turn.anchorEntryId), anchors);
    assert.deepEqual(anchors, ["u1", "wake"]);
    for (const storedAnchor of ["u1", "wake"]) {
      const records = [
        snap(root, 1, join(root, "new.txt"), { state: "absent" }, text("new\n"), { anchorEntryId: storedAnchor, assistantEntryId: "a2", toolName: "write" }),
        snap(root, 2, join(root, "gone.txt"), text("gone\n"), { state: "absent" }, { anchorEntryId: storedAnchor, assistantEntryId: "a2", kind: "detected", toolName: "bash" }),
        // A copied source/fork record on an abandoned assistant must never become reachable.
        snap(root, 3, join(root, "secret-branch.txt"), text("no\n"), text("nope\n"), { anchorEntryId: "u1", assistantEntryId: "off-branch" }),
        snap(root, 4, join(root, "bad-anchor.txt"), text("no\n"), text("nope\n"), { anchorEntryId: "off-branch", assistantEntryId: "a2" }),
      ];
      const source = { sessionId: `s-${rawCustom}-${storedAnchor}`, entries, leafId: "a2", cwd: root, records: [{ sessionId: "s", file: { runs: {}, records } }], readText };
      const list = listSessionChanges(source);
      assert.equal(list.turns[0].changes.length, 0);
      assert.deepEqual(list.turns[1].changes.map((c) => c.path).sort(), [join(root, "gone.txt"), join(root, "new.txt")]);
      for (const name of ["new.txt", "gone.txt"]) {
        const detail = turnChangeDetail(source, "wake", join(root, name));
        assert.equal(detail.source, "captured");
        assert.equal(detail.anchorEntryId, "wake");
        assert.equal(turnChangeDetail(source, "u1", join(root, name)), null);
      }
      assert.equal(turnChangeDetail(source, "wake", join(root, "secret-branch.txt")), null);
      assert.equal(turnChangeDetail(source, "wake", join(root, "bad-anchor.txt")), null);
    }
  }
});

test("a fork shows its source's records for the entries it copied, and its own for the rest", async (t) => {
  const { root, text, readText, writer } = setup(t);
  const file = join(root, "f");
  const entries = link([user("u1"), assistant("a1", [["edit", { path: "f" }]]), toolResult("t1", "call-a1-edit"), user("u2"), assistant("a2", [["edit", { path: "f" }]]), toolResult("t2", "call-a2-edit")]);
  writer.saveSession({ v: 1, sessionId: "parent", cwd: root, updatedAt: 1, runs: {}, records: [snap(root, 1, file, text("a\n"), text("b\n"))] });
  writer.saveSession({ v: 1, sessionId: "fork", cwd: root, updatedAt: 2, runs: {}, records: [{ ...snap(root, 2, file, text("b\n"), text("c\n")), sessionId: "fork", anchorEntryId: "u2", assistantEntryId: "a2", resultEntryId: "t2" }] });
  const source = {
    sessionId: "fork", entries, leafId: "t2", cwd: root, readText,
    records: [{ sessionId: "fork", file: writer.loadSession("fork") }, { sessionId: "parent", file: writer.loadSession("parent") }],
  };
  const copied = turnChangeDetail(source, "u1", file);
  assert.equal(copied.afterText, "b\n", "the copied turn's change comes from the source session's records");
  assert.equal(turnChangeDetail(source, "u2", file).afterText, "c\n");
  assert.equal(copied.source, "captured");
  assert.ok(copied.fileDiff, "both sides are text, so the diff is parsed once for the viewer");
  assert.equal(copied.before.contents, "a\n");
  // The fork chain is read from the headers.
  const parentFile = join(root, "parent.jsonl"), forkFile = join(root, "fork.jsonl");
  writeFileSync(parentFile, JSON.stringify({ type: "session", id: "parent", cwd: root, timestamp: "x" }) + "\n");
  writeFileSync(forkFile, JSON.stringify({ type: "session", id: "fork", cwd: root, timestamp: "x", parentSession: parentFile }) + "\n");
  assert.deepEqual(await referencedSessionIds(forkFile, "fork"), ["fork", "parent"]);
  assert.deepEqual(await referencedSessionIds(parentFile, "parent"), ["parent"]);
  assert.deepEqual([...groupRecordsByPath([{ path: "b", renamedFrom: "a" }, { path: "a" }]).keys()], ["b"]);
});

test("without records the transcript's account is used and labelled: an edit's patch is partial, a write post-only, a V4A document text only", async (t) => {
  const { root, readText } = setup(t);
  const patch = "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1,1 +1,1 @@\n-a\n+b\n";
  const entries = link([
    user("u1"),
    assistant("a1", [["edit", { path: "f" }], ["write", { path: "g.txt", content: "written\n" }], ["apply_patch", { input: "*** Begin Patch\n*** Add File: h.ts\n+line\n*** End Patch" }]]),
    toolResult("t1", "call-a1-edit", { patch }),
    toolResult("t2", "call-a1-write"),
    toolResult("t3", "call-a1-apply_patch"),
  ]);
  const source = { sessionId: "s", entries, leafId: "t3", cwd: root, records: [{ sessionId: "s", file: null }], readText };
  const list = listSessionChanges(source);
  assert.equal(list.source, "legacy");
  const byPath = new Map(list.turns[0].changes.map((change) => [change.path, change]));
  assert.deepEqual([byPath.get(join(root, "f")).status, byPath.get(join(root, "f")).statsStatus, byPath.get(join(root, "f")).added, byPath.get(join(root, "f")).removed], ["partial", "pending", null, null]);
  assert.deepEqual([byPath.get(join(root, "g.txt")).status, byPath.get(join(root, "g.txt")).statsStatus], ["post-only", "unavailable"]);
  assert.deepEqual([byPath.get(join(root, "h.ts")).status, byPath.get(join(root, "h.ts")).statsStatus], ["unavailable", "unavailable"]);
  const stats = await computeTurnChangeStats(source, "u1");
  const statsByPath = new Map(stats.changes.map((change) => [change.path, change]));
  assert.deepEqual([statsByPath.get(join(root, "f")).status, statsByPath.get(join(root, "f")).statsStatus, statsByPath.get(join(root, "f")).added, statsByPath.get(join(root, "f")).removed], ["partial", "ready", 1, 1]);
  const detail = await computeTurnChangeDetailAsync(source, "u1", join(root, "f"));
  assert.equal(detail.source, "legacy");
  assert.equal(detail.patch, patch);
  assert.ok(detail.fileDiff?.isPartial === true, "a patch never expands to the whole file");
  assert.equal(turnChangeDetail(source, "u1", join(root, "h.ts")).patchText.includes("*** Begin Patch"), true);
  assert.equal(listSessionChanges({ ...source, entries: link([user("u1")]), leafId: "u1" }).source, "none");
  // A corrupt store is reported, not shown as a clean history.
  const unreadable = listSessionChanges({ ...source, records: [{ sessionId: "s", file: null, unreadable: true }] });
  assert.deepEqual(unreadable.store.unreadable, ["s"]);
  assert.equal(legacyChangesForTurn(entries, root).length, 3);
});

test("adapters: pi's numbered diff and apply_patch previews become unified patches; a document without numbers stays text", () => {
  const numbered = numberedDiffToRows("+12 b\n-12 a\n 13 c");
  const patch = rowsToUnifiedPatch(numbered, "f");
  assert.equal(patch, "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -12,2 +12,2 @@\n-a\n+b\n c");
  const parsed = parsePatchFiles(patch, { throwOnError: true })[0].files[0];
  assert.equal(parsed.hunks[0].additionStart, 12);
  assert.equal(rowsToUnifiedPatch({ rows: [{ type: "line", left: { lineNo: null, text: "x", type: "removed" }, right: { lineNo: null, text: "", type: "empty" } }] }, "f"), null);
  const preview = { files: [{ filePath: "f", operation: "update", diff: "+2 b\n-2 a\n 1 c" }] };
  const viaPreview = toolCallDiffPatch({ toolName: "apply_patch", input: {} }, { details: { preview }, content: [] });
  assert.match(viaPreview.patch, /@@ -2,2 \+2,2 @@/);
  const v4a = toolCallDiffPatch({ toolName: "apply_patch", input: { input: "*** Begin Patch\n*** Update File: f\n@@\n-a\n+b\n*** End Patch" } }, undefined);
  assert.equal(v4a.patch, undefined);
  assert.match(v4a.patchText, /\*\*\* Begin Patch/);
  const edit = toolCallDiffPatch({ toolName: "edit", input: {} }, { details: { diff: "+12 b\n-12 a\n 13 c" }, content: [] });
  assert.match(edit.patch, /@@ -12,2 \+12,2 @@/);
});

test("the store keeps a quota: the oldest sessions go first, blobs still referenced stay, and the UI is told", (t) => {
  const { root, agentDir, writer, text } = setup(t);
  const keep = text("keep\n"), drop = text("drop\n");
  writer.saveSession({ v: 1, sessionId: "old", cwd: root, updatedAt: 1, runs: {}, records: [snap(root, 1, join(root, "o"), { state: "absent" }, drop)] });
  writer.saveSession({ v: 1, sessionId: "new", cwd: root, updatedAt: 2, runs: {}, records: [snap(root, 1, join(root, "n"), { state: "absent" }, keep)] });
  const later = Date.now() + 2 * 60 * 60 * 1000;
  const result = maintainFileChangesStore({ force: true, agentDir, quotaBytes: keep.size, now: later });
  assert.ok(result.prunedAt);
  assert.equal(writer.loadSession("old"), null, "the oldest session's records were pruned");
  assert.ok(writer.loadSession("new"));
  assert.equal(writer.hasBlob(drop.hash), false);
  assert.equal(writer.hasBlob(keep.hash), true);
  assert.equal(readStoreNotice(agentDir).prunedAt, result.prunedAt);
  pruneSessionChanges(["new"], agentDir);
  assert.equal(writer.loadSession("new"), null);
  // The blob was written moments ago: the write grace keeps it through this
  // pass (a live run may have written the same bytes and not named it yet),
  // and the next pass past the grace collects it.
  assert.equal(writer.hasBlob(keep.hash), true, "a young blob outlives the write grace even when unreferenced");
  maintainFileChangesStore({ force: true, agentDir, now: later });
  assert.equal(writer.hasBlob(keep.hash), false, "the pruned session's blobs go with it once past the grace");
  assert.equal(maintainFileChangesStore({ agentDir, now: later }).ran, false, "throttled: the second call within the hour does nothing");
});

test("P1: a record whose snapshot the store no longer holds is unavailable with counts unknown, never a clean zero-line change", (t) => {
  const { root, text, readText } = setup(t);
  const file = join(root, "f");
  const gone = { state: "captured", hash: "f".repeat(64), size: 3 };
  const one = computeNetChange([snap(root, 1, file, gone, text("b\n"))], readText);
  assert.equal(one.status, "unavailable");
  assert.ok(one.flags.includes("snapshot-expired"));
  assert.deepEqual({ added: one.added, removed: one.removed }, { added: 0, removed: 0 });
  assert.equal(one.fileDiff, undefined);
  const both = computeNetChange([snap(root, 1, file, gone, gone)], readText);
  assert.equal(both.status, "unavailable");
  assert.ok(both.flags.includes("snapshot-expired"));
  const added = computeNetChange([snap(root, 1, file, { state: "absent" }, gone)], readText);
  assert.equal(added.status, "unavailable", "an added file whose postimage is gone is not 'added, 0 lines'");
  const deleted = computeNetChange([snap(root, 1, file, gone, { state: "absent" })], readText);
  assert.equal(deleted.status, "unavailable");
  // A present blob is still read.
  const real = text("x\n");
  assert.equal(computeNetChange([snap(root, 1, file, { state: "absent" }, real)], readText).status, "added");
});

test("P1: a sensitive path yields no content whatever a stray record claims, on every read path", async (t) => {
  const { root, agentDir, text, readText, writer } = setup(t);
  const env = join(root, ".env");
  const secret = text("TOKEN=secret\n");
  const net = computeNetChange([snap(root, 1, env, secret, secret)], readText);
  assert.equal(net.status, "unavailable");
  assert.deepEqual(net.flags, ["sensitive"]);
  assert.deepEqual(net.before, { state: "sensitive" });
  assert.equal(net.fileDiff, undefined);
  // The server path: a turn holding that record returns no text with the change.
  const entries = link([user("u1"), assistant("a1", [["edit", { path: ".env" }]]), toolResult("t1", "call-a1-edit")]);
  writer.saveSession({ v: 1, sessionId: "s", cwd: root, updatedAt: 1, runs: { r1: { runId: "r1", startedAt: 0, settledAt: 1, anchorEntryId: "u1", flags: [] } }, records: [{ ...snap(root, 1, env, secret, secret), assistantEntryId: "a1", resultEntryId: "t1" }] });
  const source = { sessionId: "s", entries, leafId: "t1", cwd: root, agentDir, records: [{ sessionId: "s", file: writer.loadSession("s") }], readText };
  const list = listSessionChanges(source);
  assert.deepEqual([list.turns[0].changes[0].status, list.turns[0].changes[0].statsStatus, list.turns[0].changes[0].flags], ["unavailable", "unavailable", ["sensitive"]]);
  const detail = await computeTurnChangeDetailAsync(source, "u1", env);
  assert.equal(detail.status, "unavailable");
  assert.equal(detail.before, undefined);
  assert.equal(detail.afterText, undefined);
  assert.equal(detail.fileDiff, undefined);
  // And an expired one (a store that lost the blob) reports snapshot-expired in stats and detail without leaking content.
  const plain = join(root, "g.txt");
  const text1 = text("plain\n");
  writer.saveSession({
    v: 1, sessionId: "s", cwd: root, updatedAt: 2, runs: { r1: { runId: "r1", startedAt: 0, settledAt: 1, anchorEntryId: "u1", flags: [] } },
    records: [...writer.loadSession("s").records, { ...snap(root, 2, plain, text1, text1), assistantEntryId: "a1", resultEntryId: "t1" }],
  });
  writer.deleteBlob(text1.hash);
  const expiredSource = { ...source, records: [{ sessionId: "s", file: writer.loadSession("s") }] };
  const expired = await computeTurnChangeDetailAsync(expiredSource, "u1", plain);
  assert.equal(expired.status, "unavailable");
  assert.ok(expired.flags.includes("snapshot-expired"));
  assert.equal(expired.before, undefined);
  assert.equal(expired.fileDiff, undefined);
  const expiredStats = await computeTurnChangeStats(expiredSource, "u1");
  const expiredRow = expiredStats.changes.find((change) => change.path === plain);
  assert.equal(expiredRow.status, "unavailable");
  assert.equal(expiredRow.statsStatus, "unavailable");
  assert.deepEqual(expiredRow.flags, ["snapshot-expired"]);
});

test("P1: a null leaf is the SDK's empty branch and an unknown explicit leaf is an error; neither falls back to the file tail", (t) => {
  const { root, readText } = setup(t);
  const entries = link([user("u1"), assistant("a1", [["edit", { path: "f" }]]), toolResult("t1", "call-a1-edit")]);
  assert.deepEqual(resolveBranch(entries, null), { entries: [], state: "empty" });
  assert.deepEqual(resolveBranch(entries, undefined), { entries: [], state: "empty" });
  assert.deepEqual(resolveBranch(entries, "nope"), { entries: [], state: "unknown-leaf" });
  assert.equal(resolveBranch(entries, "t1").state, "ok");
  assert.deepEqual(branchEntries(entries, null), []);
  assert.deepEqual(branchEntries(entries, "nope"), []);
  const source = { sessionId: "s", entries, leafId: null, cwd: root, records: [{ sessionId: "s", file: null }], readText };
  const empty = listSessionChanges(source);
  assert.equal(empty.branch, "empty");
  assert.deepEqual(empty.turns, []);
  assert.equal(turnChangeDetail(source, "u1", join(root, "f")), null, "nothing is shown for an empty branch");
  assert.equal(branchStateOf(source), "empty");
  const unknown = listSessionChanges({ ...source, leafId: "nope" });
  assert.equal(unknown.branch, "unknown-leaf");
  assert.equal(turnChangeDetail({ ...source, leafId: "nope" }, "u1", join(root, "f")), null);
  const ok = listSessionChanges({ ...source, leafId: "t1" });
  assert.equal(ok.branch, "ok");
  assert.equal(ok.leafId, "t1");
  assert.equal(ok.source, "legacy");
});

test("P1: a turn without records still carries its run's capture notes, and runs that named no turn are kept as the session's notes", (t) => {
  const { root, readText, writer } = setup(t);
  const entries = link([user("u1"), user("u2")]);
  writer.saveSession({
    v: 1, sessionId: "s", cwd: root, updatedAt: 1,
    runs: {
      r1: { runId: "r1", startedAt: 0, settledAt: 1, anchorEntryId: "u1", flags: ["scope-refused", "manifest-unavailable"] },
      r0: { runId: "r0", startedAt: 0, settledAt: 1, anchorEntryId: null, flags: ["no-write-tools"] },
    },
    records: [],
  });
  const list = listSessionChanges({ sessionId: "s", entries, leafId: "u2", cwd: root, records: [{ sessionId: "s", file: writer.loadSession("s") }], readText });
  assert.deepEqual(list.turns[0].flags, ["scope-refused", "manifest-unavailable"], "the notes reach the turn the run was anchored at, with no record");
  assert.deepEqual(list.store.captureNotes, ["no-write-tools"], "a run that named no turn is the session's note, not dropped");
  assert.equal(list.source, "none");
});

test("P1: a 300-turn session's metadata list reads zero blobs and runs zero diffs; stats run only for requested turns", async (t) => {
  const { root, agentDir, text, writer } = setup(t);
  resetSessionChangeListCacheForTests();
  const TURNS = 300;
  const entries = [];
  const records = [];
  for (let index = 0; index < TURNS; index += 1) {
    entries.push(user(`u${index}`), assistant(`a${index}`, [["edit", { path: `f${index}.txt` }]]), toolResult(`t${index}`, `call-a${index}-edit`));
    records.push({ ...snap(root, index, join(root, `f${index}.txt`), text(`v1 ${index}\n`.repeat(40)), text(`v2 ${index}\n`.repeat(40))), anchorEntryId: `u${index}`, assistantEntryId: `a${index}`, resultEntryId: `t${index}` });
  }
  writer.saveSession({ v: 1, sessionId: "s", cwd: root, updatedAt: 1, runs: {}, records });
  let reads = 0;
  const readText = (hash) => { reads += 1; return writer.readBlob(hash)?.toString() ?? null; };
  const source = { sessionId: "s", entries: link(entries), leafId: `t${TURNS - 1}`, cwd: root, agentDir, records: [{ sessionId: "s", file: writer.loadSession("s") }], readText };
  const first = listSessionChanges(source);
  assert.equal(first.turns.length, TURNS);
  assert.equal(reads, 0, "the metadata list never reads any snapshot blob");
  assert.equal(first.turns[0].changes[0].status, "modified");
  assert.equal(first.turns[0].changes[0].statsStatus, "pending");
  assert.equal(first.turns[0].changes[0].added, null);
  const second = listSessionChanges(source);
  assert.equal(reads, 0);
  assert.deepEqual(second.turns[0].changes[0], first.turns[0].changes[0]);
  // Requesting stats for only the latest turn computes its exact counts off the main thread.
  const latestStats = await computeTurnChangeStats(source, `u${TURNS - 1}`);
  assert.equal(reads, 0, "worker reads blobs via agentDir; host readText is not called");
  assert.deepEqual([latestStats.changes[0].status, latestStats.changes[0].statsStatus, latestStats.changes[0].added, latestStats.changes[0].removed], ["modified", "ready", 40, 40]);
  // A new record changes the metadata key and the affected turn's revision without changing older turns' revisions.
  writer.saveSession({ ...writer.loadSession("s"), updatedAt: 2, records: [...records, { ...snap(root, 99, join(root, "new.txt"), { state: "absent" }, text("n\n")), anchorEntryId: `u${TURNS - 1}`, assistantEntryId: `a${TURNS - 1}`, resultEntryId: `t${TURNS - 1}` }] });
  const grown = listSessionChanges({ ...source, records: [{ sessionId: "s", file: writer.loadSession("s") }] });
  assert.equal(reads, 0);
  assert.equal(grown.turns.at(-1).changes.length, 2);
  assert.equal(grown.turns[0].revision, first.turns[0].revision, "untouched historical turn keeps its revision");
  assert.notEqual(grown.turns.at(-1).revision, first.turns.at(-1).revision, "changed latest turn bumps its revision");
});

test("P1: cached stats and lists stay accurate after quota pruning or external blob deletion", async (t) => {
  const { root, text, readText, writer, agentDir } = setup(t);
  resetSessionChangeListCacheForTests();
  const file = join(root, "f");
  const snapshot = text("v1\n");
  const entries = link([user("u1"), assistant("a1", [["edit", { path: "f" }]]), toolResult("t1", "call-a1-edit")]);
  writer.saveSession({ v: 1, sessionId: "s", cwd: root, updatedAt: 1, runs: { r1: { runId: "r1", startedAt: 0, settledAt: 1, anchorEntryId: "u1", flags: [] } }, records: [{ ...snap(root, 1, file, { state: "absent" }, snapshot), assistantEntryId: "a1", resultEntryId: "t1" }] });
  const revision = readStoreRevision(agentDir);
  const source = { sessionId: "s", entries, leafId: "t1", cwd: root, agentDir, records: [{ sessionId: "s", file: writer.loadSession("s") }], readText, hasText: (hash) => writer.hasBlob(hash), storeRevision: revision };
  const before = listSessionChanges(source);
  assert.deepEqual([before.turns[0].changes[0].status, before.turns[0].changes[0].statsStatus], ["added", "pending"]);
  const beforeStats = await computeTurnChangeStats(source, "u1");
  assert.deepEqual([beforeStats.changes[0].status, beforeStats.changes[0].statsStatus, beforeStats.changes[0].added], ["added", "ready", 1]);
  const blobFile = join(writer.root, "blobs", snapshot.hash.slice(0, 2), snapshot.hash);
  // A cited blob of any age is never removed for its mtime alone: the collector's reference protection holds.
  utimesSync(blobFile, new Date(0), new Date(0));
  const later = Date.now() + 2 * 60 * 60 * 1000;
  maintainFileChangesStore({ force: true, agentDir, now: later });
  assert.equal(writer.hasBlob(snapshot.hash), true, "a blob a record cites is kept whatever its age");
  // The collector removes an uncited blob (past its grace and window): the revision moves with it.
  const lone = text("lone\n");
  utimesSync(join(writer.root, "blobs", lone.hash.slice(0, 2), lone.hash), new Date(0), new Date(0));
  maintainFileChangesStore({ force: true, agentDir, now: later });
  maintainFileChangesStore({ force: true, agentDir, now: later + 25 * 60 * 60 * 1000 });
  assert.equal(writer.hasBlob(lone.hash), false);
  assert.ok(readStoreRevision(agentDir) > revision, "the revision moved with the removal");
  const afterRevision = listSessionChanges({ ...source, storeRevision: readStoreRevision(agentDir) });
  assert.deepEqual(afterRevision.turns[0].changes[0], before.turns[0].changes[0]);
  // A real quota prune: the record file goes (quota below the blob, no lease).
  maintainFileChangesStore({ force: true, agentDir, quotaBytes: 1, now: later + 25 * 60 * 60 * 1000 });
  assert.equal(writer.loadSession("s"), null, "the session's records were pruned by the quota");
  assert.ok(readStoreRevision(agentDir) > revision);
  const recomputed = listSessionChanges({ ...source, storeRevision: readStoreRevision(agentDir), records: [{ sessionId: "s", file: null }] });
  assert.ok(recomputed.turns[0].changes.every((change) => change.source !== "captured"), "with the records gone no captured change is served");
  // A snapshot lost outside the collector: worker stats cache checks blob existence and recomputes to snapshot-expired.
  const kept = text("kept\n");
  writer.saveSession({ v: 1, sessionId: "s2", cwd: root, updatedAt: 2, runs: {}, records: [{ ...snap(root, 1, join(root, "g"), { state: "absent" }, kept) }] });
  const source2 = { sessionId: "s2", entries, leafId: "t1", cwd: root, agentDir, records: [{ sessionId: "s2", file: writer.loadSession("s2") }], readText, hasText: (hash) => writer.hasBlob(hash), storeRevision: readStoreRevision(agentDir) };
  const statsBeforeDelete = await computeTurnChangeStats(source2, "u1");
  assert.deepEqual([statsBeforeDelete.changes[0].status, statsBeforeDelete.changes[0].added], ["added", 1]);
  rmSync(join(writer.root, "blobs", kept.hash.slice(0, 2), kept.hash));
  const statsAfterDelete = await computeTurnChangeStats(source2, "u1");
  assert.equal(statsAfterDelete.changes[0].status, "unavailable");
  assert.equal(statsAfterDelete.changes[0].statsStatus, "unavailable");
  assert.deepEqual(statsAfterDelete.changes[0].flags, ["snapshot-expired"], "stats agrees with detail: expired, not a clean one-line add");
  const detailAfterDelete = await computeTurnChangeDetailAsync(source2, "u1", join(root, "g"));
  assert.equal(detailAfterDelete.status, "unavailable");
  assert.deepEqual(detailAfterDelete.flags, ["snapshot-expired"]);
});
