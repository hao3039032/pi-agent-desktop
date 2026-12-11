import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

// startRpcSession() builds real sessions here; keep them out of ~/.pi.
// LW (CLI engine): extensions bind in the `pi --mode rpc` child, so the in-process startup-issue
// notices (collectStartupIssues → the wrapper's startupIssues) that upstream's other two tests
// pin here have no server-side source in this fork; this keeps the test that survives (M4).
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;
const root = await mkdtemp(join(tmpdir(), "pi-web-startup-issues-"));
process.env.HOME = root;
process.env.USERPROFILE = root;

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { startRpcSession } = await jiti.import("./rpc-manager.ts");

after(async () => {
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalUserProfile;
  await rm(root, { recursive: true, force: true });
});

const MODELS_JSON = {
  providers: {
    local: {
      baseUrl: "http://127.0.0.1:9",
      apiKey: "dummy",
      api: "openai-completions",
      models: [{ id: "local-model", name: "Local", reasoning: false, contextWindow: 1000, maxTokens: 100 }],
    },
  },
};

async function agentDir({ settings = { defaultProvider: "local", defaultModel: "local-model" }, files = {}, modelsJson = MODELS_JSON } = {}) {
  const dir = await mkdtemp(join(root, "agent-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  await mkdir(join(dir, "extensions"), { recursive: true });
  for (const [name, content] of Object.entries(files)) await writeFile(join(dir, "extensions", name), content);
  if (modelsJson) await writeFile(join(dir, "models.json"), JSON.stringify(modelsJson));
  await writeFile(join(dir, "settings.json"), JSON.stringify(settings));
  return dir;
}

async function start(t, dir) {
  const { session } = await startRpcSession(`__new__${randomUUID()}`, "", dir, {});
  t.after(() => session.shutdown());
  await session.waitUntilReady();
  return session;
}

function listen(session) {
  const notices = [];
  const stop = session.onEvent((event) => {
    if (event.method === "notify") notices.push({ id: event.id, type: event.notifyType, message: event.message });
    if (event.type === "extension_error") notices.push({ type: "extension_error", message: event.error });
  });
  return { notices, stop };
}

test("a session with no model at all is not told of pi's /login", async (t) => {
  const dir = await agentDir({ settings: {}, modelsJson: null });
  const session = await start(t, dir);
  const { notices, stop } = listen(session);
  stop();
  assert.deepEqual(notices, []);
});
