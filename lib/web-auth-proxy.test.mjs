import assert from "node:assert/strict";
import test, { after, before, beforeEach } from "node:test";
import { createJiti } from "jiti";
import { NextRequest } from "next/server.js";

const originalPassword = process.env.PI_WEB_PASSWORD;
const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { proxy } = await jiti.import("../proxy.ts");
const { createWebSessionToken } = await jiti.import("./web-auth.ts");
const { getAuthRetryAfterMs, recordAuthFailure, recordAuthSuccess } = await import("./auth-throttle.ts");

before(() => { process.env.PI_WEB_PASSWORD = "secret"; });
beforeEach(() => { recordAuthSuccess(); });
after(() => {
  recordAuthSuccess();
  if (originalPassword === undefined) delete process.env.PI_WEB_PASSWORD;
  else process.env.PI_WEB_PASSWORD = originalPassword;
});

function request(path, headers = {}, init = {}) {
  return new NextRequest(`http://localhost${path}`, {
    ...init,
    headers: { Host: "localhost", ...headers },
  });
}

test("redirects page navigation to the login page and preserves its query", () => {
  const response = proxy(request("/?session=abc"));
  assert.equal(response.status, 307);
  assert.equal(response.headers.get("location"), "http://localhost/login?next=%2F%3Fsession%3Dabc");
});

test("accepts a signed session for pages", () => {
  const token = createWebSessionToken("secret");
  const response = proxy(request("/", { Cookie: `pi_web_session=${token}` }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-middleware-next"), "1");
});

test("keeps Basic Auth compatibility for APIs but not pages", () => {
  const authorization = `Basic ${Buffer.from("pi:secret").toString("base64")}`;
  assert.equal(proxy(request("/api/sessions", { Authorization: authorization })).status, 200);
  assert.equal(proxy(request("/", { Authorization: authorization })).status, 307);
  const anonymous = proxy(request("/api/sessions"));
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get("cache-control"), "no-store");
});

test("unauthenticated API responses carry no WWW-Authenticate challenge", () => {
  // A Basic realm makes browsers raise the native credential dialog on top of
  // the /login flow, which is the reported double-prompt bug. Every refusal an
  // anonymous API caller can see — the plain 401, a wrong Basic password and
  // the throttle's 429 — must stay challenge-free while cookie and valid Basic
  // sessions keep passing through.
  const plain = proxy(request("/api/sessions"));
  assert.equal(plain.status, 401);
  assert.equal(plain.headers.get("www-authenticate"), null);

  // The authentication paths themselves keep working without the challenge.
  assert.equal(proxy(request("/api/sessions", { Authorization: basic("secret") })).status, 200);
  const token = createWebSessionToken("secret");
  const cookie = proxy(request("/api/sessions", { Cookie: `pi_web_session=${token}` }));
  assert.equal(cookie.status, 200);
  assert.equal(cookie.headers.get("x-middleware-next"), "1");

  const wrongBasic = proxy(request("/api/sessions", { Authorization: basic("guess") }));
  assert.equal(wrongBasic.status, 401);
  assert.equal(wrongBasic.headers.get("www-authenticate"), null);
  assert.ok(getAuthRetryAfterMs() > 0);

  // While blocked even the right password gets the challenge-free 429.
  const blocked = proxy(request("/api/sessions", { Authorization: basic("secret") }));
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get("www-authenticate"), null);

  const bearer = proxy(request("/api/sessions", { Authorization: "Bearer token" }));
  assert.equal(bearer.status, 401);
  assert.equal(bearer.headers.get("www-authenticate"), null);
});

test("the login page's stylesheet request gets an empty sheet, not a Basic challenge", async () => {
  const response = proxy(request("/api/custom-css"));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("www-authenticate"), null);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-middleware-next"), null, "the user's file must not be served");
  assert.equal(await response.text(), "");
  // Writing it and guessing passwords through it stay refused.
  const post = new NextRequest("http://localhost/api/custom-css", { method: "POST", headers: { Host: "localhost" } });
  assert.equal(proxy(post).status, 401);
  assert.equal(proxy(request("/api/custom-css", { Authorization: `Basic ${Buffer.from("pi:guess").toString("base64")}` })).status, 401);
});

test("leaves the login endpoint reachable without a session", () => {
  assert.equal(proxy(request("/login")).status, 200);
  assert.equal(proxy(request("/api/web-auth")).status, 200);
});

function basic(password) {
  return `Basic ${Buffer.from(`pi:${password}`).toString("base64")}`;
}

test("a wrong Basic password blocks further attempts, even with the right password", () => {
  assert.equal(proxy(request("/api/sessions", { Authorization: basic("guess") })).status, 401);
  assert.ok(getAuthRetryAfterMs() > 0);

  for (const path of ["/api/sessions", "/api/web-auth"]) {
    const response = proxy(request(path, { Authorization: basic("secret") }));
    assert.equal(response.status, 429, path);
    assert.equal(response.headers.get("retry-after"), "1");
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
});

test("GET /api/web-auth cannot be used to check Basic passwords without the throttle", () => {
  assert.equal(proxy(request("/api/web-auth", { Authorization: basic("guess") })).status, 200);
  assert.ok(getAuthRetryAfterMs() > 0);
  assert.equal(proxy(request("/api/web-auth", { Authorization: basic("guess-2") })).status, 429);
});

test("a signed session keeps working while Basic attempts are blocked", () => {
  proxy(request("/api/sessions", { Authorization: basic("guess") }));
  const token = createWebSessionToken("secret");
  const response = proxy(request("/api/sessions", {
    Authorization: basic("guess"),
    Cookie: `pi_web_session=${token}`,
  }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-middleware-next"), "1");
});

test("only Basic credentials count as password attempts", () => {
  const response = proxy(request("/api/sessions", { Authorization: "Bearer token" }));
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("www-authenticate"), null);
  assert.equal(getAuthRetryAfterMs(), 0);
});

test("a Basic success does not reset earlier failures", () => {
  recordAuthFailure(Date.now() - 2_000);
  assert.equal(getAuthRetryAfterMs(), 0);
  assert.equal(proxy(request("/api/sessions", { Authorization: basic("secret") })).status, 200);

  assert.equal(proxy(request("/api/sessions", { Authorization: basic("guess") })).status, 401);
  // The second failure in a row doubles the block instead of starting over.
  assert.ok(getAuthRetryAfterMs() > 1_000);
});

// The shell reads the saved LW key from its own server while checking for an
// update. That request carries no browser session, so this exact path is
// exempted from the password stage — and nothing else is.
const DESKTOP_TOKEN = "d".repeat(48);
const UPDATE_TOKEN = "e".repeat(64);

test("the update credential channel is reached by the shell without the browser password", async () => {
  const jitiChannel = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
  const channel = await jitiChannel.import("./desktop-update-auth.ts");
  channel.resetDesktopUpdateTokenForTest();
  channel.captureDesktopUpdateToken({ PI_DESKTOP_UPDATE_TOKEN: UPDATE_TOKEN });
  const previous = process.env.PI_DESKTOP_API_TOKEN;
  process.env.PI_DESKTOP_API_TOKEN = DESKTOP_TOKEN;
  try {
    const authorized = proxy(request("/api/desktop/update-credentials", {
      "x-pi-desktop-token": DESKTOP_TOKEN,
      "x-pi-desktop-update-token": UPDATE_TOKEN,
    }));
    assert.equal(authorized.status, 200);
    assert.equal(authorized.headers.get("x-middleware-next"), "1");

    // Knowing the desktop token is not enough: the WebView can read it.
    assert.equal(proxy(request("/api/desktop/update-credentials", {
      "x-pi-desktop-token": DESKTOP_TOKEN,
    })).status, 401);
    // No token at all is an ordinary browser request.
    assert.equal(proxy(request("/api/desktop/update-credentials")).status, 401);
    // A different desktop path is not opened by the exemption.
    assert.equal(proxy(request("/api/desktop/save", {
      "x-pi-desktop-token": DESKTOP_TOKEN,
      "x-pi-desktop-update-token": UPDATE_TOKEN,
    })).status, 401);
    // The exemption is a GET; the route has no other method anyway.
    assert.equal(proxy(request("/api/desktop/update-credentials", {
      "x-pi-desktop-token": DESKTOP_TOKEN,
      "x-pi-desktop-update-token": UPDATE_TOKEN,
    }, { method: "POST" })).status, 401);
    // A LAN client cannot reach it even with both tokens. `desktop/server-launcher.cjs`
    // sets the peer's forwarded address for non-loopback sockets, which is what
    // makes the Host unreachable here.
    assert.equal(proxy(request("/api/desktop/update-credentials", {
      Host: "192.168.1.20:30141",
      "x-forwarded-for": "192.168.1.20",
      "x-pi-desktop-token": DESKTOP_TOKEN,
      "x-pi-desktop-update-token": UPDATE_TOKEN,
    })).status, 403);
  } finally {
    channel.resetDesktopUpdateTokenForTest();
    if (previous === undefined) delete process.env.PI_DESKTOP_API_TOKEN;
    else process.env.PI_DESKTOP_API_TOKEN = previous;
  }
});
