import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createJiti } from "jiti";

// The desktop update credential channel, end to end: the real handler, the real
// token check and the real models.json reader. This is the only place the saved
// LW key is read; everything here is about who may ask.
const DESKTOP_TOKEN = "d".repeat(48);
const INTERNAL_TOKEN = "e".repeat(64);
const KEY = "sk-lw-route-test-key";

const agentDir = await mkdtemp(join(tmpdir(), "pi-update-cred-route-"));
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const originalDesktopToken = process.env.PI_DESKTOP_API_TOKEN;
const originalUpdateToken = process.env.PI_DESKTOP_UPDATE_TOKEN;
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_DESKTOP_API_TOKEN = DESKTOP_TOKEN;
process.env.PI_DESKTOP_UPDATE_TOKEN = INTERNAL_TOKEN;

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const route = await jiti.import("./route.ts");
const { captureDesktopUpdateToken, resetDesktopUpdateTokenForTest } = await jiti.import("../../../../lib/desktop-update-auth.ts");

before(() => {
  // instrumentation-node.ts does this at startup; the process env here stands in
  // for the shell's hand-over, and the module removes it exactly the same way.
  captureDesktopUpdateToken();
});
after(async () => {
  resetDesktopUpdateTokenForTest();
  for (const [key, value] of [
    ["PI_CODING_AGENT_DIR", originalAgentDir],
    ["PI_DESKTOP_API_TOKEN", originalDesktopToken],
    ["PI_DESKTOP_UPDATE_TOKEN", originalUpdateToken],
  ]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(agentDir, { recursive: true, force: true });
});

async function writeModels(provider) {
  await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { lw: provider } }));
}

function request({ method = "GET", host = "127.0.0.1:38471", headers = {}, body } = {}) {
  return new Request("http://127.0.0.1:38471/api/desktop/update-credentials", {
    method,
    headers: { host, ...headers },
    ...(body ? { body } : {}),
  });
}

const AUTHORIZED = {
  "x-pi-desktop-token": DESKTOP_TOKEN,
  "x-pi-desktop-update-token": INTERNAL_TOKEN,
};

test("the shell's own request receives the saved key, uncached and minimal", async () => {
  await writeModels({ baseUrl: "https://ai-new-api.91prize.com/v1", apiKey: KEY });
  const response = await route.GET(request({ headers: AUTHORIZED }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  // The key plus the origin it belongs to: the shell compares that origin with
  // the relay it compiled in before attaching the key to any request.
  assert.deepEqual(await response.json(), {
    apiKey: KEY,
    serviceOrigin: "https://ai-new-api.91prize.com",
  });
});

test("no browser, LAN client or relayed phone may read it", async () => {
  await writeModels({ baseUrl: "https://ai-new-api.91prize.com", apiKey: KEY });

  const refusals = [
    ["no token", {}],
    ["only the desktop token", { "x-pi-desktop-token": DESKTOP_TOKEN }],
    ["only the internal token", { "x-pi-desktop-update-token": INTERNAL_TOKEN }],
    ["a wrong internal token", { ...AUTHORIZED, "x-pi-desktop-update-token": "f".repeat(64) }],
    ["a wrong desktop token", { ...AUTHORIZED, "x-pi-desktop-token": "0".repeat(48) }],
    ["a LAN host", AUTHORIZED],
  ];
  for (const [label, headers] of refusals) {
    const response = await route.GET(request({
      headers,
      host: label === "a LAN host" ? "192.168.1.20:38471" : "127.0.0.1:38471",
    }));
    assert.equal(response.status, 403, label);
  }

  // A relay-replayed request arrives from loopback with both tokens: the mark
  // this process did not issue is refused before anything is read.
  const relayed = await route.GET(request({
    headers: { ...AUTHORIZED, "x-pi-relay-mark": "0".repeat(64), "x-pi-relay-device": "device1234" },
  }));
  assert.equal(relayed.status, 403);
});

test("only GET is a handler, so nothing can be written through the channel", () => {
  const methods = Object.keys(route).filter((name) => /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(name));
  assert.deepEqual(methods, ["GET"]);
});

test("an unusable configuration answers a reason, never a key", async () => {
  await writeModels({ baseUrl: "https://other.example", apiKey: KEY });
  const mismatched = await route.GET(request({ headers: AUTHORIZED }));
  assert.equal(mismatched.status, 409);
  assert.equal(mismatched.headers.get("cache-control"), "no-store");
  assert.deepEqual(await mismatched.json(), { reason: "base-url" });

  await writeModels({ baseUrl: "https://ai-new-api.91prize.com", apiKey: "!pass show lw" });
  const command = await route.GET(request({ headers: AUTHORIZED }));
  assert.deepEqual(await command.json(), { reason: "api-key" });

  await writeFile(join(agentDir, "models.json"), '{"providers": {"lw": {"apiKey": "LEAK-ME"');
  const broken = await route.GET(request({ headers: AUTHORIZED }));
  assert.equal(broken.status, 409);
  const body = JSON.stringify(await broken.json());
  assert.equal(body.includes("LEAK-ME"), false);
});

test("without a captured token the channel fails closed", async () => {
  await writeModels({ baseUrl: "https://ai-new-api.91prize.com", apiKey: KEY });
  resetDesktopUpdateTokenForTest();
  const response = await route.GET(request({ headers: AUTHORIZED }));
  assert.equal(response.status, 403);
  captureDesktopUpdateToken({ PI_DESKTOP_UPDATE_TOKEN: INTERNAL_TOKEN });
});
