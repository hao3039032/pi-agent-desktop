import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

// Settings › General › Privacy › "Send error reports and usage data", run
// through the real route handlers in a temporary agent directory: the switch
// is off unless a stored true says otherwise, the environment still wins, and
// turning it off deletes what was waiting without creating a file where there
// was none.

delete process.env.NODE_TEST_CONTEXT;
delete process.env.CI;
delete process.env.DO_NOT_TRACK;
delete process.env.PI_WEB_TELEMETRY;

const agentDir = mkdtempSync(join(tmpdir(), "pi-web-telemetry-settings-route-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(agentDir, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, tsconfigPaths: true });
const { GET, PUT } = await jiti.import("./route.ts");
const store = await jiti.import("@/lib/telemetry/store");
const telemetryFile = () => join(agentDir, "pi-web", "telemetry.json");
const settingsFile = () => join(agentDir, "pi-web", "settings.json");

const put = (body, headers = {}) => PUT(new Request("http://localhost/api/telemetry/settings", {
  method: "PUT",
  headers: { host: "localhost", "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
}));
const get = () => GET();

test("off unless a stored true; a missing or corrupt settings file reads as off", async () => {
  store.resetTelemetryRuntime();
  assert.deepEqual(await (await get()).json(), { enabled: false, forcedOff: null });
  mkdirSync(join(agentDir, "pi-web"), { recursive: true });
  writeFileSync(settingsFile(), "{not json");
  assert.deepEqual(await (await get()).json(), { enabled: false, forcedOff: null });
  writeFileSync(settingsFile(), JSON.stringify({ telemetry: "true" }));
  assert.deepEqual(await (await get()).json(), { enabled: false, forcedOff: null });
});

test("a person turning it on is honoured; the environment still wins", async () => {
  store.resetTelemetryRuntime();
  rmSync(settingsFile(), { force: true });
  assert.deepEqual(await (await put({ enabled: true })).json(), { enabled: true, forcedOff: null });
  assert.deepEqual(await (await get()).json(), { enabled: true, forcedOff: null });

  process.env.DO_NOT_TRACK = "1";
  try {
    assert.deepEqual(await (await get()).json(), { enabled: false, forcedOff: "do-not-track" });
    assert.deepEqual(await (await put({ enabled: true })).json(), { enabled: false, forcedOff: "do-not-track" });
  } finally {
    delete process.env.DO_NOT_TRACK;
  }
  assert.deepEqual(await (await get()).json(), { enabled: true, forcedOff: null });
});

test("turning it off deletes what was waiting, and creates no file where there was none", async () => {
  store.resetTelemetryRuntime();
  rmSync(settingsFile(), { force: true });
  assert.deepEqual(await (await put({ enabled: false })).json(), { enabled: false, forcedOff: null });
  assert.equal(existsSync(telemetryFile()), false, "no file, nothing to delete, none created");

  store.resetTelemetryRuntime();
  assert.deepEqual(await (await put({ enabled: true })).json(), { enabled: true, forcedOff: null });
  store.recordUsage("cmd.prompt");
  store.flushTelemetry();
  assert.ok(existsSync(telemetryFile()), "something was recorded");
  const installId = JSON.parse(readFileSync(telemetryFile(), "utf8")).installId;
  assert.deepEqual(await (await put({ enabled: false })).json(), { enabled: false, forcedOff: null });
  assert.deepEqual(JSON.parse(readFileSync(telemetryFile(), "utf8")), { version: store.TELEMETRY_FILE_VERSION, installId, days: {} });
});

test("a request that is not allowed or not a boolean changes nothing", async () => {
  store.resetTelemetryRuntime();
  rmSync(settingsFile(), { force: true });
  const crossSite = await put({ enabled: true }, { origin: "https://evil.example", "sec-fetch-site": "cross-site" });
  assert.equal(crossSite.status, 403);
  assert.equal((await put({ enabled: "true" })).status, 400);
  assert.equal((await put({})).status, 400);
  assert.equal(existsSync(settingsFile()), false);
  assert.deepEqual(await (await get()).json(), { enabled: false, forcedOff: null });
});
