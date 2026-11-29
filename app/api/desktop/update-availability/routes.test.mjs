import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

// The settings card may not offer a download route the shell would refuse, so
// it asks which one can authenticate. The answer is a reason: no key, no
// address, no file content.
const DESKTOP_TOKEN = "d".repeat(48);
const KEY = "sk-lw-availability-test-key";

const agentDir = await mkdtemp(join(tmpdir(), "pi-update-availability-"));
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const originalDesktopToken = process.env.PI_DESKTOP_API_TOKEN;
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_DESKTOP_API_TOKEN = DESKTOP_TOKEN;

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const route = await jiti.import("./route.ts");

after(async () => {
  for (const [key, value] of [
    ["PI_CODING_AGENT_DIR", originalAgentDir],
    ["PI_DESKTOP_API_TOKEN", originalDesktopToken],
  ]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(agentDir, { recursive: true, force: true });
});

async function writeModels(provider) {
  await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { lw: provider } }));
}

function request({ host = "127.0.0.1:38471", headers = {} } = {}) {
  return new Request("http://127.0.0.1:38471/api/desktop/update-availability", {
    method: "GET",
    headers: { host, ...headers },
  });
}

const AUTHORIZED = { "x-pi-desktop-token": DESKTOP_TOKEN };

test("an unusable LW configuration answers its reason and nothing else", async () => {
  for (const [provider, reason] of [
    [{ baseUrl: "https://ai-new-api.91prize.com", apiKey: KEY }, null],
    [{ baseUrl: "https://other.example", apiKey: KEY }, "base-url"],
    [{ baseUrl: "https://ai-new-api.91prize.com", apiKey: "!pass show lw" }, "api-key"],
    [{ baseUrl: "https://ai-new-api.91prize.com", apiKey: "sk-${LW_KEY}" }, "api-key"],
    [{ baseUrl: "https://ai-new-api.91prize.com" }, "api-key"],
  ]) {
    await writeModels(provider);
    const response = await route.GET(request({ headers: AUTHORIZED }));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = await response.json();
    assert.deepEqual(body, reason === null ? { available: true } : { available: false, reason });
    // Neither the key nor the saved address travels with the answer.
    const serialized = JSON.stringify(body);
    assert.equal(serialized.includes(KEY), false);
    assert.equal(serialized.includes("ai-new-api.91prize.com"), false);
  }
});

test("an unreadable models.json is a reason, never its bytes", async () => {
  await writeFile(join(agentDir, "models.json"), '{"providers": {"lw": {"apiKey": "LEAK-ME"');
  const response = await route.GET(request({ headers: AUTHORIZED }));
  const serialized = JSON.stringify(await response.json());
  assert.equal(serialized.includes("LEAK-ME"), false);
  assert.deepEqual(JSON.parse(serialized), { available: false, reason: "unreadable" });
});

test("only the desktop shell on this computer may ask", async () => {
  await writeModels({ baseUrl: "https://ai-new-api.91prize.com", apiKey: KEY });
  for (const [label, init] of [
    ["no token", { headers: {} }],
    ["wrong token", { headers: { "x-pi-desktop-token": "0".repeat(48) } }],
    ["a LAN host", { headers: AUTHORIZED, host: "192.168.1.20:38471" }],
    ["a relayed request", { headers: { ...AUTHORIZED, "x-pi-relay-mark": "0".repeat(64), "x-pi-relay-device": "device1234" } }],
  ]) {
    const response = await route.GET(request(init));
    assert.equal(response.status, 403, label);
  }
});
