import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

// The page's share of "Send error reports and usage data", run through the
// real route handler into the real store and its file, in a temporary agent
// directory. The page is not trusted to say what a record is: whatever text
// the request carries beyond a listed counter and a listed error class must
// not reach the disk.

delete process.env.NODE_TEST_CONTEXT;
delete process.env.CI;
delete process.env.DO_NOT_TRACK;
delete process.env.PI_WEB_TELEMETRY;

const agentDir = mkdtempSync(join(tmpdir(), "pi-web-telemetry-route-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(agentDir, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, tsconfigPaths: true });
const { POST } = await jiti.import("./route.ts");
const store = await jiti.import("@/lib/telemetry/store");
const settings = await jiti.import("@/lib/telemetry/settings");

const SECRET = "SECRET-PROMPT 请帮我修复这个 bug";
const REPLY = "SECRET-REPLY Sure, here is the fixed function";
const file = () => join(agentDir, "pi-web", "telemetry.json");

/** The page's request starts from a machine with no report file and the switch as given. */
function reset({ on = false } = {}) {
  store.resetTelemetryRuntime();
  rmSync(file(), { force: true });
  rmSync(join(agentDir, "pi-web", "settings.json"), { force: true });
  if (on) settings.writeTelemetrySwitch(true);
}

function post(body, headers = {}) {
  return POST(new Request("http://localhost/api/telemetry/client", {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
}

test("keeps listed counters and error classes only: no message, stack, location or unknown name in the request reaches the disk", async () => {
  reset({ on: true });
  const response = await post({
    usage: { "page.tasks": 2, "page.SECRET-项目": 4, [SECRET]: 1, app: "open", "panel.right": 1.9, "settings.mcp": -3, "page.artifacts": "5" },
    errors: [
      { kind: "TypeError", message: SECRET, stack: `at ${SECRET}`, where: `page /${SECRET}` },
      { kind: SECRET, message: REPLY, where: SECRET },
      { kind: "NonError", prompt: SECRET },
      { kind: "TypeError", message: REPLY },
      SECRET,
      null,
    ],
    prompt: SECRET,
  });
  assert.equal(response.status, 204);
  store.flushTelemetry();
  const raw = readFileSync(file(), "utf8");
  assert.equal(raw.includes("SECRET"), false);
  assert.equal(raw.includes("请帮我修复"), false);
  const day = JSON.parse(raw).days[store.localDayKey()];
  assert.deepEqual(day.usage, { "ui.page.tasks": 2, "ui.panel.right": 1 });
  assert.deepEqual(day.errors.map((error) => [error.source, error.kind, error.where, error.count]), [
    ["client", "TypeError", "page", 2],
    ["client", "Error", "page", 1],
    ["client", "NonError", "page", 1],
  ]);
});

test("while the switch is off the page's POST records nothing and creates no file", async () => {
  reset();
  const response = await post({ usage: { "page.tasks": 1 }, errors: [{ kind: "TypeError", message: SECRET }] });
  assert.equal(response.status, 204);
  store.flushTelemetry();
  assert.equal(existsSync(file()), false);
});

test("a request that is not allowed or not JSON is refused before anything is recorded", async () => {
  reset({ on: true });
  const crossSite = await post({ usage: { "page.tasks": 1 } }, { origin: "https://evil.example", "sec-fetch-site": "cross-site" });
  assert.equal(crossSite.status, 403);
  const notJson = await post("{}", { "content-type": "text/plain" });
  assert.equal(notJson.status, 415);
  const broken = await post("{not json");
  assert.equal(broken.status, 400);
  store.flushTelemetry();
  assert.equal(existsSync(file()), false);
});
