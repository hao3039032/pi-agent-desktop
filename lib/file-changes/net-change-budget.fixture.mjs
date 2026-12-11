// Run pathological input in a disposable process: a regression must not hang node:test.
import assert from "node:assert/strict";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url, { interopDefault: true });
const { computeNetChange, countNetDiff } = await jiti.import("./net-change.ts");
const mode = process.argv[2];
const lines = Array.from({ length: 62_220 }, (_, i) => `  m_Object_${String(i).padStart(6, "0")}: ${i % 17}`);
const before = lines.join("\n") + "\n";
const changed = [...lines];
changed.splice(31_110, 0, ...Array.from({ length: 185 }, (_, i) => `  m_NewObject_${i}: 1`));
const after = mode === "eol" ? changed.join("\r\n") + "\r\n" : lines.map((_, i) => `other_${i}: replaced`).join("\n") + "\n";
const snapshots = new Map([["before", before], ["after", after]]);
const record = { v: 1, id: "record", sessionId: "s", runId: "r", path: "/project/GameUIView.prefab", cwd: "/project", anchorEntryId: "u", assistantEntryId: "a", toolCallId: "call", toolName: "bash", kind: "detected", time: 1,
  before: { state: "captured", hash: "before", origin: "git-head" }, after: { state: "captured", hash: "after", origin: "disk" } };
if (mode === "list") {
  const { listSessionChanges } = await jiti.import("./turn-changes.ts");
  const records = Array.from({ length: 20 }, (_, i) => ({ ...record, id: `record-${i}`, path: `/project/file-${i}.prefab`,
    before: { ...record.before, hash: `before-${i}` }, after: { ...record.after, hash: `after-${i}` } }));
  const entries = [{ id: "u", type: "message", parentId: null, message: { role: "user", content: "go" } },
    { id: "a", type: "message", parentId: "u", message: { role: "assistant", content: [], stopReason: "stop" } }];
  let reads = 0;
  const start = performance.now();
  const list = listSessionChanges({ sessionId: "s", leafId: "a", cwd: "/project", entries,
    records: [{ sessionId: "s", file: { v: 1, sessionId: "s", cwd: "/project", updatedAt: 1, records, runs: {} } }],
    readText: (hash) => { reads++; return hash.startsWith("before") ? before : after; } });
  const elapsedMs = Math.round(performance.now() - start);
  const changes = list.turns[0].changes;
  assert.equal(changes.length, 20, "metadata list keeps every changed path");
  assert.ok(changes.every((change) => change.status === "modified" && change.statsStatus === "pending" && change.added === null && change.removed === null));
  assert.equal(reads, 0, "metadata list reads zero blobs");
  assert.ok(elapsedMs < 500, `metadata list took ${elapsedMs}ms`);
  console.log(JSON.stringify({ mode, elapsedMs, reads, files: changes.length }));
  process.exit(0);
}
const start = performance.now();
const net = computeNetChange([record], (hash) => snapshots.get(hash), { isSensitive: () => false });
const counted = countNetDiff(before, after);
const elapsedMs = Math.round(performance.now() - start);
if (mode === "eol") {
  assert.equal(net.status, "modified");
  assert.equal(net.added, 185);
  assert.equal(net.removed, 0);
  assert.ok(net.flags.includes("line-endings-normalized"));
  assert.deepEqual(counted, { ok: true, added: 185, removed: 0, lineEndingsNormalized: true });
} else {
  assert.equal(net.status, "unavailable");
  assert.ok(net.flags.includes("diff-too-complex"));
  assert.equal(net.fileDiff, undefined);
  assert.equal(counted.ok, false);
  assert.equal(counted.flag, "diff-too-complex");
}
assert.ok(elapsedMs < 3000, `one diff blocked for ${elapsedMs}ms`);
console.log(JSON.stringify({ mode, elapsedMs, status: net.status, added: net.added, removed: net.removed, flags: net.flags }));
