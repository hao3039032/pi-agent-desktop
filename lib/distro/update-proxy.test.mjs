import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { DISTRO } = await jiti.import("../distro/config.ts");
const {
  UpdateCredentialError,
  isLiteralApiKey,
  isOfficialServiceBase,
  readUpdateAvailability,
  readUpdateProxyCredential,
  updateProxyOrigin,
} = await jiti.import("./update-proxy.ts");

const ORIGIN = "https://ai-new-api.91prize.com";
const KEY = "sk-lw-literal-key-0123456789";

const dir = await mkdtemp(join(tmpdir(), "pi-update-proxy-"));
after(() => rm(dir, { recursive: true, force: true }));

let serial = 0;
async function modelsFile(provider, { jsonc = false } = {}) {
  const path = join(dir, `models-${serial++}.json`);
  const body = jsonc
    ? `{
  // a comment pi accepts
  "providers": {
    "lw": ${JSON.stringify(provider)},
  },
}`
    : JSON.stringify({ providers: { lw: provider } });
  await writeFile(path, body);
  return path;
}

function providerWith(overrides) {
  return { baseUrl: ORIGIN, apiKey: KEY, ...overrides };
}

function reasonOf(fn) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof UpdateCredentialError, String(error));
    return error.reason;
  }
  assert.fail("expected a refusal");
}

test("the relay origin is the distribution's own service, from one config source", () => {
  assert.equal(updateProxyOrigin(), ORIGIN);
  assert.equal(DISTRO.updateProxy.serviceOrigin, ORIGIN);
  assert.equal(DISTRO.updateProxy.pathPrefix, "/pi-agent-desktop");
  // The same origin the models.json chat provider is seeded with.
  assert.equal(DISTRO.defaultBaseUrl, ORIGIN);
});

test("the saved key is answered for exactly this service origin", async () => {
  for (const baseUrl of [ORIGIN, `${ORIGIN}/`, `${ORIGIN}/v1`, `${ORIGIN}/v1/`]) {
    const credential = readUpdateProxyCredential({ modelsPath: await modelsFile(providerWith({ baseUrl })) });
    // The shell compares the stated origin with the relay it compiled in, so a
    // key saved for another service is never attached to this build's gateway.
    assert.deepEqual(credential, { apiKey: KEY, serviceOrigin: ORIGIN });
    assert.deepEqual(Object.keys(credential).sort(), ["apiKey", "serviceOrigin"]);
  }
  // JSONC comments are what pi itself accepts.
  const jsonc = readUpdateProxyCredential({
    modelsPath: await modelsFile(providerWith({}), { jsonc: true }),
  });
  assert.equal(jsonc.apiKey, KEY);
});

test("another service address never borrows the saved key", async () => {
  for (const baseUrl of [
    "",
    "https://other.example",
    "https://other.example/v1",
    `${ORIGIN}/pi-agent-desktop`,
    `${ORIGIN}/extra`,
    `${ORIGIN}/v1/../pi-agent-desktop`,
    `${ORIGIN}/./v1`,
    `${ORIGIN}/%2e%2e/v1`,
    `http://${ORIGIN.slice("https://".length)}`,
    "https://user:pw@ai-new-api.91prize.com",
    "https://ai-new-api.91prize.com:8443",
    "https://ai-new-api.91prize.com/?x=1",
    "https://ai-new-api.91prize.com/#x",
    "not a url",
    42,
  ]) {
    const path = await modelsFile(providerWith({ baseUrl }));
    assert.equal(
      reasonOf(() => readUpdateProxyCredential({ modelsPath: path })),
      "base-url",
      JSON.stringify(baseUrl),
    );
  }
});

test("only a literal key is ever handed over", async () => {
  for (const apiKey of [
    "$LW_API_KEY",
    "!pass show lw",
    "`pass show lw`",
    "sk-${LW_API_KEY}",
    "sk-!cmd",
    "sk-`cmd`",
    " ",
    "",
    "sk key",
    "sk\tkey",
    `sk-${"a".repeat(5000)}`,
    42,
    null,
  ]) {
    const path = await modelsFile(providerWith({ apiKey }));
    assert.equal(
      reasonOf(() => readUpdateProxyCredential({ modelsPath: path })),
      "api-key",
      JSON.stringify(apiKey),
    );
  }
  // The literal test itself, independent of the file shape. A marker anywhere
  // disqualifies the value: refusing only a leading one would let a spliced
  // reference through.
  assert.equal(isLiteralApiKey(KEY), true);
  assert.equal(isLiteralApiKey("  "), false);
  assert.equal(isLiteralApiKey("$ENV"), false);
  assert.equal(isLiteralApiKey("!cmd"), false);
  assert.equal(isLiteralApiKey("sk-${ENV}"), false);
  assert.equal(isLiteralApiKey("sk-!cmd"), false);
  assert.equal(isLiteralApiKey("sk-`cmd`"), false);
});

test("an unconfigured or unreadable models.json is its own reason, with no file contents", async () => {
  const missing = join(dir, "absent.json");
  assert.equal(reasonOf(() => readUpdateProxyCredential({ modelsPath: missing })), "not-configured");

  const noProvider = join(dir, "no-provider.json");
  await writeFile(noProvider, JSON.stringify({ providers: { other: providerWith({}) } }));
  assert.equal(
    reasonOf(() => readUpdateProxyCredential({ modelsPath: noProvider })),
    "not-configured",
  );

  const broken = join(dir, "broken.json");
  await writeFile(broken, '{"providers": {"lw": {"apiKey": "SECRET-IN-FILE"');
  let refusal;
  try {
    readUpdateProxyCredential({ modelsPath: broken });
  } catch (error) {
    refusal = error;
  }
  assert.ok(refusal instanceof UpdateCredentialError);
  assert.equal(refusal.reason, "unreadable");
  // The answer crosses a process boundary: neither the file's bytes nor the
  // parser's snippet may travel with it.
  assert.equal(refusal.message, "The model configuration could not be read.");
  assert.ok(!refusal.message.includes("SECRET-IN-FILE"));
});

test("base URL comparison names the accepted spellings and rejects the rest", () => {
  for (const value of [ORIGIN, `${ORIGIN}/`, `${ORIGIN}/v1`, "https://AI-NEW-API.91PRIZE.COM/v1"]) {
    assert.equal(isOfficialServiceBase(value, ORIGIN), true, value);
  }
  for (const value of [
    "",
    "https://other.example",
    `${ORIGIN}.evil.example`,
    `${ORIGIN}/v1beta`,
    `http://${ORIGIN.slice(8)}`,
    "https://ai-new-api.91prize.com:443",
    "https://ai-new-api.91prize.com:443/v1",
    `${ORIGIN}/v1/../../pi-agent-desktop`,
  ]) {
    assert.equal(isOfficialServiceBase(value, ORIGIN), false, value);
  }
});

test("the card learns why the LW route cannot run without learning the key", async () => {
  assert.deepEqual(
    readUpdateAvailability({ modelsPath: await modelsFile(providerWith({})) }),
    { available: true },
  );
  for (const [overrides, reason] of [
    [{ apiKey: "$ENV" }, "api-key"],
    [{ baseUrl: "https://other.example" }, "base-url"],
  ]) {
    const availability = readUpdateAvailability({ modelsPath: await modelsFile(providerWith(overrides)) });
    assert.deepEqual(availability, { available: false, reason });
  }
  const absent = readUpdateAvailability({ modelsPath: join(dir, "absent-availability.json") });
  assert.deepEqual(absent, { available: false, reason: "not-configured" });
  // No key ever travels with this answer.
  for (const availability of [
    readUpdateAvailability({ modelsPath: await modelsFile(providerWith({})) }),
    readUpdateAvailability({ modelsPath: await modelsFile(providerWith({ apiKey: "$ENV" })) }),
  ]) {
    assert.deepEqual(Object.keys(availability).sort(), availability.available
      ? ["available"]
      : ["available", "reason"]);
    assert.ok(!JSON.stringify(availability).includes(KEY));
  }
});
