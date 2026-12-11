import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createJiti } from "jiti";

const run = promisify(execFile);
for (const mode of ["eol", "rewrite", "list"]) {
  test(`62k-line prefab ${mode}: bounded production net diff in a killable child`, async () => {
    const env = { ...process.env };
    for (const name of ["NODE_TEST_CONTEXT", "PI_PACKAGE_DIR", "PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT", "JITI_ALIAS"]) delete env[name];
    const result = await run(process.execPath, [fileURLToPath(new URL("./net-change-budget.fixture.mjs", import.meta.url)), mode], { timeout: 8000, killSignal: "SIGKILL", env });
    assert.equal(JSON.parse(result.stdout.trim()).mode, mode);
  });
}

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { computeNetChange } = await jiti.import("./net-change.ts");
const { listSessionChanges, turnChangeDetail, resetSessionChangeListCacheForTests } = await jiti.import("./turn-changes.ts");
const record = (before, after, path = "/project/a.txt") => ({ v: 1, id: path, sessionId: "s", runId: "r", path, cwd: "/project", anchorEntryId: "u", assistantEntryId: "a", toolCallId: "call", toolName: "edit", kind: "tool", time: 1,
  before: { state: "captured", hash: before }, after: { state: "captured", hash: after } });
function source(records, texts) {
  return { sessionId: "s", cwd: "/project", leafId: "a", entries: [
    { id: "u", type: "message", parentId: null, message: { role: "user", content: "go" } },
    { id: "a", type: "message", parentId: "u", message: { role: "assistant", content: [], stopReason: "stop" } },
  ], records: [{ sessionId: "s", file: { v: 1, sessionId: "s", cwd: "/project", updatedAt: 1, runs: {}, records } }], readText: (hash) => texts.get(hash) ?? null };
}

test("EOL-only changes stay modified; detail snapshots retain the exact original bytes and EOF differences", () => {
  const before = "one\ntwo\n", after = "one\r\ntwo\r\n";
  const texts = new Map([["eol-before", before], ["eol-after", after]]);
  const r = record("eol-before", "eol-after");
  const detail = turnChangeDetail(source([r], texts), "u", r.path);
  assert.equal(detail.status, "modified", "normalizing the comparison is not proof of byte equality");
  assert.equal(detail.added, 0); assert.equal(detail.removed, 0);
  assert.ok(detail.flags.includes("line-endings-normalized"));
  assert.equal(detail.before.contents, before); assert.equal(detail.afterText, after);
  assert.equal(detail.fileDiff.deletionLines.join(""), before);
  assert.equal(detail.fileDiff.additionLines.join(""), after);
  const eof = computeNetChange([record("x", "y")], (h) => h === "x" ? "one\n" : "one", { isSensitive: () => false });
  assert.equal(eof.status, "modified");
  assert.ok(eof.added + eof.removed > 0, "a missing final newline is not a CRLF conversion");
});

test("large line / excessive lines are unavailable without pretending that capture or baseline is missing", () => {
  for (const [before, after] of [["a".repeat(70_000), "b".repeat(70_000)], ["a\n".repeat(150_000), "b\n".repeat(150_000)]]) {
    const net = computeNetChange([record("limit-before", "limit-after")], (h) => h === "limit-before" ? before : after, { isSensitive: () => false });
    assert.equal(net.status, "unavailable");
    assert.ok(net.flags.includes("diff-too-complex"));
    assert.ok(!net.flags.includes("baseline-missing"));
    assert.equal(net.fileDiff, undefined);
  }
});

test("metadata list skips all blob reads while preserving modified/pending status, and sync budget exhaustion never poisons detail", async () => {
  const { createDiffBudget } = await jiti.import("./net-change.ts");
  const { computeTurnChangeStats, computeTurnChangeDetailAsync } = await jiti.import("./turn-changes.ts");
  const { shutdownFileChangesDiffPoolForTests } = await jiti.import("./diff-pool.ts");
  resetSessionChangeListCacheForTests();
  try {
    const texts = new Map([["budget-before", "a\n"], ["budget-after", "b\n"]]);
    const r = record("budget-before", "budget-after", "/project/budget.txt");
    const s = source([r], texts);
    let reads = 0;
    s.readText = (hash) => { reads++; return texts.get(hash) ?? null; };
    const listed = listSessionChanges(s);
    assert.equal(reads, 0, "metadata list never reads blobs");
    const row = listed.turns[0].changes[0];
    assert.equal(row.status, "modified");
    assert.equal(row.statsStatus, "pending");
    assert.equal(row.added, null);
    assert.equal(row.removed, null);
    // Direct synchronous helper still honours an exhausted cooperative budget without poisoning detail.
    const deferred = computeNetChange([r], (hash) => { reads++; return texts.get(hash) ?? null; }, { isSensitive: () => false, diffBudget: createDiffBudget(0) });
    assert.equal(reads, 0);
    assert.equal(deferred.status, "unavailable");
    assert.ok(deferred.flags.includes("diff-deferred"));
    // Worker stats and detail both compute exact matching counts.
    const stats = await computeTurnChangeStats(s, "u");
    assert.equal(stats.changes[0].status, "modified");
    assert.equal(stats.changes[0].statsStatus, "ready");
    assert.equal(stats.changes[0].added, 1);
    assert.equal(stats.changes[0].removed, 1);
    const detail = await computeTurnChangeDetailAsync(s, "u", r.path);
    assert.equal(detail.status, "modified");
    assert.equal(detail.added, 1);
    assert.equal(detail.removed, 1);
  } finally {
    await shutdownFileChangesDiffPoolForTests();
  }
});
