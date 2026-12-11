/**
 * Real-CLI smoke of the file-changes capture (no network, no paid model): the
 * production factory spawns `pi --mode rpc` with the capture asset loaded
 * (PI_CLI_BIN), a faux provider scripts deterministic tool calls, and the
 * sidecar store is read back with the host's writer. Pinned here, because a
 * fake cannot: the asset really loads beside the bridge through jiti with its
 * relative imports; `tool_call` really runs before the tool in the child;
 * entry ids in records match the session file's entries; a steer re-anchors
 * later calls without starting a run; a fork's own changes land under the
 * fork's session id; a restart recovers a crashed capture as "unknown"; an
 * unwritable store never breaks a run.
 *
 * PI_CLI_BIN-gated like the other real-CLI smokes; run explicitly with
 * PI_CLI_BIN=<path to pi>.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";
import { createStoreWriter } from "./writer.mjs";
import { resolvePiCliBin, cleanupDir } from "../pi-rpc/test-utils.mjs";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const { startCliRpcSession } = await jiti.import("../pi-rpc/factory.ts");
const { resolveSessionPath } = await jiti.import("../session-reader.ts");
const executable = resolvePiCliBin();
const skip = executable ? false : "PI_CLI_BIN not set";

async function withTimeout(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timeout waiting for ${what}`)), ms); });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
}

const FAUX_FIXTURE = (fauxPath) => `import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "${fauxPath}";
const scripts = {
  "run one": [
    fauxAssistantMessage([fauxToolCall("write", { path: "a.txt", content: "v1\\n" })]),
    fauxAssistantMessage([fauxToolCall("edit", { path: "a.txt", edits: [{ oldText: "v1", newText: "v2" }] })]),
    fauxAssistantMessage([fauxToolCall("bash", { command: "printf 'x\\\\n' >> tracked.txt; printf 'y\\\\n' >> dirty.txt; echo n > new.txt" })]),
    fauxAssistantMessage("done one"),
  ],
  "slow please": [fauxAssistantMessage(${JSON.stringify("Working on it, this answer is deliberately long so the stream stays open long enough for a steering message to arrive while the run is still going. ".repeat(8))})],
  "also two": [fauxAssistantMessage([fauxToolCall("write", { path: "two.txt", content: "2\\n" })]), fauxAssistantMessage("done two")],
  "third": [fauxAssistantMessage([fauxToolCall("write", { path: "three.txt", content: "3\\n" })]), fauxAssistantMessage("done three")],
  "wake run": [fauxAssistantMessage([fauxToolCall("write", { path: "wake.txt", content: "wake\\n" })]), fauxAssistantMessage([fauxToolCall("bash", { command: "rm three.txt" })]), fauxAssistantMessage("wake done")],
  "forked": [fauxAssistantMessage([fauxToolCall("write", { path: "fork.txt", content: "f\\n" })]), fauxAssistantMessage("fork done")],
};
const counters = {};
const pick = (context) => {
  const lastUser = [...context.messages].reverse().find((message) => message.role === "user");
  const text = typeof lastUser?.content === "string" ? lastUser.content : (lastUser?.content ?? []).filter((block) => block.type === "text").map((block) => block.text).join(" ");
  const key = Object.keys(scripts).find((name) => text.includes(name)) ?? "run one";
  const index = counters[key] = (counters[key] ?? -1) + 1;
  return scripts[key][Math.min(index, scripts[key].length - 1)];
};
export default async function (pi) {
  const faux = fauxProvider({ provider: "faux", tokensPerSecond: 25 });
  faux.setResponses(Array.from({ length: 40 }, () => pick));
  pi.registerProvider(faux.provider);
  pi.registerCommand("wake-capture", { description: "Start a custom-message turn", handler: async () => {
    pi.sendMessage({ customType: "watcher", display: true, content: "wake run" }, { triggerTurn: true });
  } });
}
`;

test("real CLI: the capture asset records preimages before tools run, attributes shell changes to their window, re-anchors on steer, follows forks and recovers crashes", { skip }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "file-changes-cli-"));
  t.after(() => cleanupDir(root));
  const agentDir = join(root, "agent"), cwd = join(root, "project"), sessionDir = join(root, "sessions");
  for (const dir of [agentDir, join(agentDir, "extensions"), cwd, sessionDir]) mkdirSync(dir, { recursive: true });
  git(cwd, "init", "-q");
  writeFileSync(join(cwd, "tracked.txt"), "committed\n");
  git(cwd, "add", "tracked.txt");
  git(cwd, "commit", "-q", "-m", "init");
  writeFileSync(join(cwd, "dirty.txt"), "dirty\n");
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; });
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "faux", defaultModel: "faux-1" }));
  writeFileSync(join(agentDir, "extensions", "faux-fixture.js"), FAUX_FIXTURE(`${process.cwd().replaceAll("\\", "/")}/node_modules/@earendil-works/pi-ai/dist/providers/faux.js`));

  const writer = createStoreWriter(agentDir);
  // Every started child is shut down even when an assertion fails, or the test runner hangs on its pipes.
  const children = [];
  t.after(async () => { for (const child of children.splice(0)) { try { if (child.wrapper.isAlive()) await child.wrapper.shutdown(); } catch { /* already gone */ } } });
  const start = async (options) => {
    // Select the fixture model explicitly, independently of the CLI's startup default/fallback.
    // This capture test must never exercise a real provider.
    const child = await withTimeout(startCliRpcSession({ sessionDir, agentDir, executable, initialModel: { provider: "faux", modelId: "faux-1" }, toolNames: ["write", "edit", "bash", "read"], onLog: (line) => { if (process.env.FILE_CHANGES_DEBUG) console.error("[cli]", line); }, ...options }), 90_000, "the CLI child to start");
    children.push(child);
    return child;
  };
  const run = async (started, message) => {
    await withTimeout(started.wrapper.inner.prompt(message), 130_000, "the prompt to be admitted");
    await withTimeout(started.wrapper.inner.waitForIdle(), 90_000, "the run to settle");
  };
  const previousRegistry = globalThis.__piSessions;
  globalThis.__piSessions = new Map();
  t.after(() => { globalThis.__piSessions = previousRegistry; });

  // --- run one: write, edit, shell ---------------------------------------
  let started = await start({ cwd });
  const sessionFile = started.wrapper.inner.sessionFile;
  const sessionId = SessionManager.open(sessionFile, sessionDir).getSessionId();
  await run(started, "run one");
  let file = writer.loadSession(sessionId);
  assert.ok(file, "the capture asset wrote a session record file");
  const entries = SessionManager.open(sessionFile, sessionDir).getEntries();
  const entryIds = new Set(entries.map((entry) => entry.id));
  const toolRecords = file.records.filter((record) => record.kind === "tool");
  assert.equal(toolRecords.length, 2, "write and edit of a.txt");
  assert.deepEqual(toolRecords.map((record) => writer.readBlob(record.after.hash).toString()), ["v1\n", "v2\n"]);
  assert.equal(toolRecords[0].before.state, "absent");
  assert.equal(writer.readBlob(toolRecords[1].before.hash).toString(), "v1\n", "the edit's preimage is what the write left, read before the edit ran");
  for (const record of file.records) {
    assert.ok(entryIds.has(record.assistantEntryId), `assistant entry ${record.assistantEntryId} exists`);
    assert.ok(entryIds.has(record.resultEntryId), `toolResult entry ${record.resultEntryId} exists`);
    assert.ok(entryIds.has(record.anchorEntryId), `anchor entry ${record.anchorEntryId} exists`);
    const assistant = entries.find((entry) => entry.id === record.assistantEntryId);
    assert.ok(assistant.message.content.some((block) => block.type === "toolCall" && block.id === record.toolCallId), "the record's call sits in its assistant entry");
    const result = entries.find((entry) => entry.id === record.resultEntryId);
    assert.equal(result.message.toolCallId, record.toolCallId, "the result entry is the call's own");
  }
  const detected = file.records.filter((record) => record.kind === "detected");
  assert.deepEqual(detected.map((record) => record.path.slice(cwd.length + 1)).sort(), ["dirty.txt", "new.txt", "tracked.txt"]);
  const bashCall = entries.find((entry) => entry.id === detected[0].assistantEntryId).message.content.find((block) => block.type === "toolCall").id;
  for (const record of detected) {
    assert.equal(record.duringToolCallId, bashCall);
    assert.equal(record.toolName, "bash");
  }
  const byPath = new Map(detected.map((record) => [record.path, record]));
  assert.equal(byPath.get(join(cwd, "tracked.txt")).before.origin, "baseline", "the real disk bytes, copied before the run");
  assert.equal(writer.readBlob(byPath.get(join(cwd, "tracked.txt")).before.hash).toString(), "committed\n");
  assert.equal(byPath.get(join(cwd, "dirty.txt")).before.origin, "baseline");
  assert.equal(writer.readBlob(byPath.get(join(cwd, "dirty.txt")).before.hash).toString(), "dirty\n");
  assert.deepEqual(byPath.get(join(cwd, "new.txt")).before, { state: "absent" }, "a complete baseline listing proves the file was absent");
  const runs = Object.values(file.runs);
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0].flags, ["detection-by-stat"], "a healthy capture carries only the precision note");
  assert.ok(runs[0].settledAt >= runs[0].startedAt);

  // --- steer: a user message mid-run re-anchors the calls that follow ----
  // The RPC prompt promise resolves only once its run settles (the SDK
  // contract), so the steer goes out while that promise is still pending.
  const slowRun = withTimeout(started.wrapper.inner.prompt("slow please"), 120_000, "the slow run to settle");
  const streaming = await withTimeout((async () => {
    for (let attempt = 0; attempt < 800; attempt += 1) {
      if (started.wrapper.inner.isStreaming) return true;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return false;
  })(), 20_000, "the slow run to start streaming");
  assert.equal(streaming, true, "the slow run is streaming before the steer is sent");
  const disposition = await withTimeout(started.wrapper.inner.steer("also two"), 20_000, "the steer to be admitted");
  assert.equal(disposition, "queued", "a steer sent mid-run is queued, not handled as a command");
  await slowRun;
  file = writer.loadSession(sessionId);
  if (process.env.FILE_CHANGES_DEBUG) {
    for (const entry of SessionManager.open(sessionFile, sessionDir).getEntries()) {
      if (entry.type !== "message") continue;
      console.error("DBG", entry.id, entry.message.role, JSON.stringify(entry.message.content).slice(0, 160));
    }
    console.error("DBG records", file.records.map((record) => `${record.kind}:${record.path.slice(cwd.length + 1)}:${record.toolCallId}:${record.anchorEntryId}`));
    console.error("DBG runs", JSON.stringify(file.runs));
  }
  assert.equal(Object.values(file.runs).length, 2, "a steer continues its prompt run");
  const two = file.records.find((record) => record.path === join(cwd, "two.txt"));
  assert.ok(two, "the steered write is recorded");
  const steerEntry = SessionManager.open(sessionFile, sessionDir).getEntries().find((entry) => entry.type === "message" && entry.message.role === "user" && JSON.stringify(entry.message.content).includes("also two"));
  assert.equal(two.anchorEntryId, steerEntry.id, "a call under a steer anchors to the steer's user entry");
  assert.equal(Object.values(file.runs)[1].anchorEntryId, steerEntry.id);

  // --- fork: the fork's own change lands under the fork's session id ----
  await run(started, "third");
  const firstUser = SessionManager.open(sessionFile, sessionDir).getEntries().find((entry) => entry.type === "message" && entry.message.role === "user");
  const forked = await started.wrapper.send({ type: "fork_branch", entryId: firstUser.id });
  assert.equal(forked.cancelled, false);
  await started.wrapper.shutdown();
  const forkedPath = await resolveSessionPath(forked.newSessionId);
  assert.ok(forkedPath, "fork_branch caches the forked file path");
  const forkStarted = await start({ cwd, sessionId: forked.newSessionId, sessionFile: forkedPath });
  await run(forkStarted, "forked");
  const forkFile = writer.loadSession(forked.newSessionId);
  assert.ok(forkFile, "the fork's capture is stored under its own session id");
  assert.equal(forkFile.records.length, 1);
  assert.equal(forkFile.records[0].path, join(cwd, "fork.txt"));
  assert.equal(writer.loadSession(sessionId).records.length, file.records.length + 1, "the source session's records are untouched by the fork");
  await forkStarted.wrapper.shutdown();

  // --- crash recovery: a pending postimage becomes an explicit unknown ----
  file = writer.loadSession(sessionId);
  file.records.push({ ...file.records[0], id: "crashed", path: join(cwd, "crashed.txt"), toolCallId: "crashed-call", after: { state: "pending" }, interrupted: undefined });
  writer.saveSession(file);
  started = await start({ cwd, sessionId, sessionFile });
  const recovered = writer.loadSession(sessionId);
  const crashed = recovered.records.find((record) => record.id === "crashed");
  assert.equal(crashed.after.state, "unknown");
  assert.equal(crashed.interrupted, true);
  await started.wrapper.shutdown();

  // --- an unwritable store never breaks a run -----------------------------
  chmodSync(join(writer.root, "sessions"), 0o500);
  try {
    const dry = await start({ cwd });
    await run(dry, "run one");
    const dryId = SessionManager.open(dry.wrapper.inner.sessionFile, sessionDir).getSessionId();
    assert.equal(existsSync(join(writer.root, "sessions", `${dryId}.json`)), false, "nothing could be recorded");
    await dry.wrapper.shutdown();
  } finally {
    chmodSync(join(writer.root, "sessions"), 0o700);
  }
  assert.ok(readFileSync(join(sessionFile), "utf8").includes("done one"), "the session file itself was never touched by the capture except by pi");
});

test("real CLI: a plain extension wake anchors captured write/delete and the host list/detail to the same turn as chat", { skip }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "file-changes-wake-cli-"));
  const agentDir = join(root, "agent"), cwd = join(root, "project"), sessionDir = join(root, "sessions");
  for (const dir of [join(agentDir, "extensions"), cwd, sessionDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "faux", defaultModel: "faux-1" }));
  writeFileSync(join(agentDir, "extensions", "faux-fixture.js"), FAUX_FIXTURE(`${process.cwd().replaceAll("\\", "/")}/node_modules/@earendil-works/pi-ai/dist/providers/faux.js`));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  let child;
  t.after(async () => {
    try { await child?.wrapper.shutdown(); }
    finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
      await cleanupDir(root);
    }
  });
  child = await startCliRpcSession({ cwd, sessionDir, agentDir, executable, toolNames: ["write", "bash"], initialModel: { provider: "faux", modelId: "faux-1" } });
  assert.equal(child.wrapper.inner.model?.provider, "faux", "the fixture must not run on an inherited/default real provider");
  await withTimeout(child.wrapper.inner.prompt("third"), 60_000, "baseline turn");
  await withTimeout(child.wrapper.inner.waitForIdle(), 60_000, "baseline idle");
  const writer = createStoreWriter(agentDir);
  const sid = child.realSessionId;
  let settle;
  const settled = new Promise((resolve) => { settle = resolve; });
  const off = child.wrapper.onEvent((event) => { if (event.type === "agent_settled") settle(); });
  try {
    await child.wrapper.inner.prompt("/wake-capture");
    await withTimeout(settled, 60_000, "custom-message run");
  } finally { off(); }
  const manager = SessionManager.open(child.wrapper.sessionFile, sessionDir);
  const entries = manager.getEntries(), leafId = manager.getLeafId();
  const wake = entries.find((entry) => entry.type === "custom_message" && entry.customType === "watcher");
  assert.ok(wake, "SDK records a real custom_message, not a fabricated user entry");
  const captured = writer.loadSession(sid);
  const records = captured.records.filter((record) => record.anchorEntryId === wake.id);
  assert.equal(records.length, 2, "write and shell deletion both re-anchor at the extension message");
  const { listSessionChanges, turnChangeDetail } = await jiti.import("./turn-changes.ts");
  const { buildSessionContext } = await jiti.import("../session-reader.ts");
  const { getTurnAnchors } = await jiti.import("../message-display.ts");
  const context = buildSessionContext(entries, leafId);
  const anchors = getTurnAnchors(context.messages).flatMap((yes, i) => yes ? [context.entryIds[i]] : []);
  const source = { sessionId: sid, entries, leafId, cwd, records: [{ sessionId: sid, file: captured }], readText: (hash) => writer.readBlob(hash)?.toString() ?? null };
  const list = listSessionChanges(source);
  assert.deepEqual(list.turns.map((turn) => turn.anchorEntryId), anchors);
  assert.equal(list.turns.find((turn) => turn.anchorEntryId === wake.id).changes.length, 2);
  assert.equal(turnChangeDetail(source, wake.id, join(cwd, "wake.txt")).afterText, "wake\n");
  const removed = turnChangeDetail(source, wake.id, join(cwd, "three.txt"));
  assert.equal(removed.status, "deleted");
  assert.equal(removed.before.contents, "3\n");
});
