import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { after } from "node:test";
import { createJiti } from "jiti";

// The shell's internal update token: captured once per launch, removed from the
// environment before any child process starts, and never reachable from the
// page. These run the real module.
const jiti = createJiti(import.meta.url, { moduleCache: false });
const auth = await jiti.import("./desktop-update-auth.ts");
const {
  DESKTOP_UPDATE_TOKEN_ENV,
  DESKTOP_UPDATE_TOKEN_HEADER,
  captureDesktopUpdateToken,
  getDesktopUpdateToken,
  isDesktopUpdateRequestAuthorized,
  resetDesktopUpdateTokenForTest,
} = auth;

const TOKEN = "a".repeat(64);
after(() => {
  resetDesktopUpdateTokenForTest();
  delete process.env[DESKTOP_UPDATE_TOKEN_ENV];
});

function request(headers = {}) {
  return new Request("http://127.0.0.1:38471/api/desktop/update-credentials", { headers });
}

test("the token leaves the environment on capture and survives a reload", () => {
  resetDesktopUpdateTokenForTest();
  const env = { [DESKTOP_UPDATE_TOKEN_ENV]: TOKEN, PATH: "/usr/bin" };

  captureDesktopUpdateToken(env);
  // A child spawned after this point cannot inherit it.
  assert.equal(DESKTOP_UPDATE_TOKEN_ENV in env, false);
  assert.equal(env.PATH, "/usr/bin", "only the update token is removed");
  assert.equal(getDesktopUpdateToken(), TOKEN);

  // A module reload sees no variable; the captured value must not be lost.
  captureDesktopUpdateToken(env);
  assert.equal(getDesktopUpdateToken(), TOKEN);
});

test("a missing or short token fails closed", () => {
  resetDesktopUpdateTokenForTest();
  captureDesktopUpdateToken({});
  assert.equal(getDesktopUpdateToken(), null);
  captureDesktopUpdateToken({ [DESKTOP_UPDATE_TOKEN_ENV]: "   " });
  assert.equal(getDesktopUpdateToken(), null);
  captureDesktopUpdateToken({ [DESKTOP_UPDATE_TOKEN_ENV]: "short" });
  assert.equal(getDesktopUpdateToken(), null);
});

test("only this launch's token authorizes the credential channel", () => {
  resetDesktopUpdateTokenForTest();
  captureDesktopUpdateToken({ [DESKTOP_UPDATE_TOKEN_ENV]: TOKEN });

  assert.equal(
    isDesktopUpdateRequestAuthorized(request({ [DESKTOP_UPDATE_TOKEN_HEADER]: TOKEN })),
    true,
  );
  for (const headers of [
    {},
    { [DESKTOP_UPDATE_TOKEN_HEADER]: "" },
    { [DESKTOP_UPDATE_TOKEN_HEADER]: "b".repeat(64) },
    // A prefix of the real token is not the token.
    { [DESKTOP_UPDATE_TOKEN_HEADER]: TOKEN.slice(0, 63) },
    { [DESKTOP_UPDATE_TOKEN_HEADER]: `${TOKEN}0` },
    // The desktop token is a different header, and knowing it is not enough.
    { "x-pi-desktop-token": TOKEN },
  ]) {
    assert.equal(isDesktopUpdateRequestAuthorized(request(headers)), false, JSON.stringify(headers));
  }

  // Without a captured token nothing matches, whatever the request carries.
  resetDesktopUpdateTokenForTest();
  assert.equal(
    isDesktopUpdateRequestAuthorized(request({ [DESKTOP_UPDATE_TOKEN_HEADER]: TOKEN })),
    false,
  );
  assert.equal(isDesktopUpdateRequestAuthorized(request({}), null), false);
});

test("the shell generates the token per launch and never returns it to the page", async () => {
  const [rust, channel, instrumentation, route, proxy, capability, permissions] = await Promise.all([
    readFile(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8"),
    readFile(new URL("../src-tauri/src/update_proxy.rs", import.meta.url), "utf8"),
    readFile(new URL("../instrumentation-node.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/desktop/update-credentials/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../proxy.ts", import.meta.url), "utf8"),
    readFile(new URL("../src-tauri/capabilities/desktop-updater.json", import.meta.url), "utf8"),
    readFile(new URL("../src-tauri/permissions/desktop-shell.toml", import.meta.url), "utf8"),
  ]);

  // A fresh token each launch, handed over through the server's environment.
  assert.match(rust, /let desktop_update_token\s*=\s*\n?\s*generate_random_hex\(\)/);
  assert.match(rust, /\.env\(DESKTOP_UPDATE_TOKEN_ENV, desktop_update_token\)/);
  // No command returns it: the only token command in the shell is the desktop
  // token, and the update channel is managed state without a getter command.
  const handlers = rust.slice(rust.indexOf("generate_handler!["), rust.indexOf("])", rust.indexOf("generate_handler![")));
  assert.match(handlers, /get_desktop_api_token/);
  assert.doesNotMatch(handlers, /update_token|update_channel/i);
  assert.doesNotMatch(channel, /#\[tauri::command\]/);
  assert.doesNotMatch(channel, /derive\([^)]*Serialize/);

  // Captured before anything can spawn a child.
  const register = instrumentation.slice(instrumentation.indexOf("registerNodeInstrumentation"));
  assert.ok(
    register.indexOf("captureDesktopUpdateToken(") < register.indexOf("applyCodemodeWorkerDefault()"),
    "the token must be captured before any work that can spawn a child",
  );

  // The route requires this computer, the desktop token and the internal token.
  // `isDesktopBootstrapRequest` is this app's spelling of "this computer + the
  // desktop token" (`isLocalRequest` + `isDesktopApiRequestAllowed` + no relay
  // mark), and it is what `proxy.ts` uses for the same decision.
  for (const check of [
    "isDesktopBootstrapRequest(request)",
    "isDesktopUpdateRequestAuthorized(request)",
  ]) {
    assert.ok(route.includes(check), `the route must require ${check}`);
  }
  assert.match(route, /"Cache-Control": "no-store"/);

  // The browser-password bypass is this exact GET, not the whole desktop API.
  const exemption = proxy.slice(proxy.indexOf("/api/desktop/update-credentials") - 320, proxy.indexOf("/api/desktop/update-credentials") + 160);
  assert.match(exemption, /request\.method === "GET"/);
  assert.match(exemption, /isDesktopBootstrapRequest\(request\)/);
  assert.match(exemption, /isDesktopUpdateRequestAuthorized\(request\)/);
  assert.doesNotMatch(proxy, /pathname\.startsWith\("\/api\/desktop"\)\s*\)\s*return NextResponse\.next\(\)/);

  // The command surface lists the new check; installing still requires a key.
  assert.match(capability, /allow-check-available-update/);
  assert.match(permissions, /commands\.allow = \["check_available_update"\]/);
});

test("the internal token is only ever sent to the loopback channel", async () => {
  const [proxySource, channel, updater] = await Promise.all([
    readFile(new URL("../src-tauri/src/update_proxy.rs", import.meta.url), "utf8"),
    readFile(new URL("./desktop-update-auth.ts", import.meta.url), "utf8"),
    readFile(new URL("../src-tauri/src/update_install.rs", import.meta.url), "utf8"),
  ]);
  // One request builder, one URL: the loopback address derived from the
  // startup URL's port. Nothing else in the shell knows the header name (its own
  // unit tests may name it to check that the installer sends it).
  assert.match(channel, /UPDATE_TOKEN_HEADER/);
  const updaterProduction = updater.slice(0, updater.indexOf("#[cfg(test)]"));
  assert.ok(updaterProduction.length > 0 && updaterProduction.length < updater.length, "the updater has a test module to leave out");
  assert.doesNotMatch(updaterProduction, /UPDATE_TOKEN_HEADER|update-credentials/);
  const fetch = channelSource(proxySource);
  assert.match(fetch, /loopback_server_url\(server\)/);
  assert.match(fetch, /\.no_proxy\(\)/);
  assert.match(fetch, /redirect\(reqwest::redirect::Policy::none\(\)\)/);
  assert.match(fetch, /timeout\(CREDENTIAL_TIMEOUT\)/);
  // The key is attached to the relay origin only, never to the canonical or a
  // mirror request: the one header builder guards on the relay route.
  const builder = updater.slice(updater.indexOf("fn relay_authorization("));
  const builderBody = builder.slice(0, builder.indexOf("\n}"));
  assert.ok(builderBody.indexOf("is_relay_route(route)") >= 0, "the builder must guard on the relay route");
  assert.ok(builderBody.indexOf("is_relay_route(route)") < builderBody.indexOf("Bearer "));
  // …and there are exactly three places that build it: the builder itself, the
  // check's request (inside `if is_relay_route(route)`) and the status probe
  // (only ever called for the relay). A fourth one would be a new path that
  // needs the same review.
  assert.equal(updater.split("format!(\"Bearer {}\"").length - 1, 3);
});

/** The credential request in `fetch_credential`, without the test module below it. */
function channelSource(rust) {
  const start = rust.indexOf("pub(crate) async fn fetch_credential(");
  // `#[cfg(test)]` also appears on test-only helpers above this function; the
  // module header is the boundary that matters.
  const end = rust.indexOf("#[cfg(test)]\nmod tests");
  return rust.slice(start, end > start ? end : undefined);
}

test("neither the internal token nor the saved key reaches a log line or an IPC answer", async () => {
  const [rustProxy, rustLib, rustInstaller, moduleSource, routeSource] = await Promise.all([
    readFile(new URL("../src-tauri/src/update_proxy.rs", import.meta.url), "utf8"),
    readFile(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8"),
    readFile(new URL("../src-tauri/src/update_install.rs", import.meta.url), "utf8"),
    readFile(new URL("./desktop-update-auth.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/desktop/update-credentials/route.ts", import.meta.url), "utf8"),
  ]);
  // The token is never logged and never serialized: the channel struct has no
  // `Serialize`, and no log statement names the value. (lib.rs has one
  // unrelated menu-error `eprintln!`; nothing there may name the token.)
  for (const source of [rustProxy, rustInstaller]) {
    assert.doesNotMatch(source, /dbg!\(|println!\(|eprintln!\(/);
  }
  for (const line of rustLib.split("\n")) {
    if (!/println!\(|eprintln!\(|dbg!\(/.test(line)) continue;
    assert.doesNotMatch(line, /token|credential|api_key/i, line);
  }
  for (const line of rustProxy.split("\n")) {
    if (!/desktop_log|log::|eprintln!/.test(line)) continue;
    assert.doesNotMatch(line, /token|credential|api_key/i, line);
  }
  // The page-facing module and route never print either.
  for (const source of [moduleSource, routeSource]) {
    assert.doesNotMatch(source, /console\.(log|info|warn|error|debug)/);
  }
  // The refusal answer carries a reason code, never the key it refused.
  assert.match(routeSource, /\{ reason \}/);
  assert.doesNotMatch(routeSource, /apiKey[^\n]*error\.message/);
});
