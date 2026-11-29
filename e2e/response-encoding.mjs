// Real Next HTTP/browser regression: JSON is compressed exactly once by the
// transport, never by the route helper. Also exercises cookies and file ranges.
// Build into .next-desktop first, then run:
// PI_WEB_DESKTOP_BUILD=1 E2E_BROWSER_EXECUTABLE=/path/to/chrome node e2e/response-encoding.mjs
// Uses a throwaway HOME, sessions and password. No model request is sent.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { createE2EServerEnv } from "../scripts/e2e-server-env.mjs";
import { launchFixtureBrowser } from "./fixture-browser.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const out = join(root, "test-results/response-encoding");
await mkdir(out, { recursive: true });
const scratch = await mkdtemp(join(tmpdir(), "pi-response-encoding-"));
const project = join(scratch, "project");
const agentDir = join(scratch, "agent");
const password = `fixture-${randomUUID()}`;
const env = createE2EServerEnv(process.env, agentDir, "start");
Object.assign(env, { PI_WEB_PASSWORD: password, PI_WEB_DISABLE_SCHEDULER: "1", PI_WEB_DISABLE_RELAY: "1" });
for (const key of ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_DOWNLOAD_DIR", "APPDATA", "LOCALAPPDATA"]) {
  await mkdir(env[key], { recursive: true });
}
await mkdir(project, { recursive: true });
const sessionsDir = join(agentDir, "sessions", "fixtures");
await mkdir(sessionsDir, { recursive: true });
const ids = Array.from({ length: 4 }, () => randomUUID());
const timestamp = new Date().toISOString();
for (const [index, id] of ids.entries()) {
  const entries = [
    { type: "session", version: 3, id, timestamp, cwd: project },
    { type: "message", id: "u1", parentId: null, timestamp, message: { role: "user", content: `compression prompt ${index}: ${"中文 payload 🧪 ".repeat(100)}` } },
    { type: "message", id: "a1", parentId: "u1", timestamp, message: { role: "assistant", content: [{ type: "text", text: `compression result ${index}: ${"readable JSON ".repeat(150)}` }] } },
  ];
  await writeFile(join(sessionsDir, `${id}.jsonl`), entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
}
const fileBytes = Buffer.from(Array.from({ length: 8192 }, (_, index) => index % 251));
await writeFile(join(project, "range.bin"), fileBytes);
const fileUrl = `/api/files/${project.split(/[\\/]/).filter(Boolean).map(encodeURIComponent).join("/")}/range.bin?type=download`;
const listener = createServer();
await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
const port = listener.address().port;
await new Promise((resolve) => listener.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const log = createWriteStream(join(out, "server.log"));
const server = spawn(process.execPath, [join(root, "node_modules/next/dist/bin/next"), "start", "-H", "127.0.0.1", "-p", String(port)], {
  cwd: root, env, stdio: ["ignore", "pipe", "pipe"],
});
server.stdout.pipe(log, { end: false });
server.stderr.pipe(log, { end: false });
let serverError;
server.once("error", (error) => { serverError = error; });
let browser;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];

function rawRequest(path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(origin + path, { method, headers, agent: false }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, bytes: Buffer.concat(chunks) }));
    });
    request.setTimeout(30_000, () => request.destroy(new Error(`HTTP timeout: ${method} ${path}`)));
    request.once("error", reject);
    request.end(body);
  });
}

function decodeOnce(response) {
  const encoding = response.headers["content-encoding"];
  if (!encoding || encoding === "identity") return response.bytes;
  if (encoding === "gzip") return gunzipSync(response.bytes);
  if (encoding === "br") return brotliDecompressSync(response.bytes);
  if (encoding === "deflate") return inflateSync(response.bytes);
  throw new Error(`Unexpected content encoding: ${encoding}`);
}

try {
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (serverError) throw serverError;
    assert.equal(server.exitCode, null, "Next exited before readiness");
    try {
      const response = await fetch(origin + "/api/web-auth", { signal: AbortSignal.timeout(1000) });
      if (response.ok) break;
    } catch { /* startup */ }
    assert.ok(Date.now() < deadline, "Next readiness deadline exceeded");
    await pause(100);
  }
  const unauthorized = await rawRequest("/api/sessions");
  assert.equal(unauthorized.status, 401);
  const login = await rawRequest("/api/web-auth", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password }),
  });
  assert.equal(login.status, 200);
  assert.deepEqual(JSON.parse(decodeOnce(login)), { ok: true });
  assert.equal(login.headers["x-middleware-set-cookie"], undefined, "internal cookie headers must not leak");
  const setCookie = login.headers["set-cookie"]?.find((value) => value.startsWith("pi_web_session="));
  assert.ok(setCookie);
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/i);
  const cookie = setCookie.split(";", 1)[0];
  const jsonPaths = ["/api/sessions", "/api/sessions?summary=1", `/api/sessions/${ids[0]}`];
  for (const accepted of ["identity", "gzip", "br", "gzip;q=0, identity"]) {
    for (const path of jsonPaths) {
      const response = await rawRequest(path, { headers: { Cookie: cookie, "Accept-Encoding": accepted } });
      assert.equal(response.status, 200, path);
      const decoded = decodeOnce(response);
      // This is the regression: one HTTP decode must produce JSON, not another gzip body.
      assert.notDeepEqual([...decoded.subarray(0, 2)], [0x1f, 0x8b], "JSON must not be doubly compressed");
      const data = JSON.parse(decoded.toString("utf8"));
      assert.match(response.headers["content-type"], /application\/json/);
      if (path.startsWith("/api/sessions?") || path === "/api/sessions") {
        assert.match(response.headers["cache-control"], /no-store/);
        assert.equal(data.sessions.length, ids.length);
      } else {
        assert.equal(data.info.id, ids[0]);
        assert.ok(JSON.stringify(data).includes("compression result 0"));
      }
      if (accepted === "gzip") assert.equal(response.headers["content-encoding"], "gzip", "Next still compresses eligible JSON");
      if (accepted.includes("q=0") || accepted === "identity") assert.equal(response.headers["content-encoding"], undefined);
      results.push({ path, accepted, encoding: response.headers["content-encoding"] ?? "identity", encodedBytes: response.bytes.length, decodedBytes: decoded.length });
    }
  }
  const full = await rawRequest(fileUrl, { headers: { Cookie: cookie, "Accept-Encoding": "gzip" } });
  assert.equal(full.status, 200);
  assert.match(full.headers["content-disposition"], /attachment/);
  assert.equal(createHash("sha256").update(decodeOnce(full)).digest("hex"), createHash("sha256").update(fileBytes).digest("hex"));
  for (const [range, start, end] of [["bytes=16-1039", 16, 1040], ["bytes=-256", fileBytes.length - 256, fileBytes.length]]) {
    const response = await rawRequest(fileUrl, { headers: { Cookie: cookie, Range: range, "Accept-Encoding": "identity" } });
    assert.equal(response.status, 206);
    assert.equal(response.headers["content-range"], `bytes ${start}-${end - 1}/${fileBytes.length}`);
    assert.deepEqual(response.bytes, fileBytes.subarray(start, end));
  }
  const invalidRange = await rawRequest(fileUrl, { headers: { Cookie: cookie, Range: "bytes=99999-" } });
  assert.equal(invalidRange.status, 416);
  assert.equal(invalidRange.headers["content-range"], `bytes */${fileBytes.length}`);
  const head = await rawRequest(fileUrl, { method: "HEAD", headers: { Cookie: cookie } });
  assert.equal(head.status, 200);
  assert.equal(head.bytes.length, 0);

  browser = await launchFixtureBrowser();
  const page = await browser.newPage();
  await page.setViewportSize({ width: 1280, height: 900 });
  const cookieValue = cookie.slice(cookie.indexOf("=") + 1);
  await page.context().addCookies([{ name: "pi_web_session", value: cookieValue, url: origin, httpOnly: true, sameSite: "Lax" }]);
  await page.addInitScript(() => localStorage.setItem("pi-locale", "zh-CN"));
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(`${origin}/?session=${ids[0]}`, { waitUntil: "domcontentloaded" });
  const later = page.getByRole("button", { name: "稍后", exact: true });
  if (await later.isVisible().catch(() => false)) await later.click();
  await page.getByText("compression result 0:", { exact: false }).first().waitFor({ timeout: 30_000 });
  const browserJson = await page.evaluate(async () => {
    const response = await fetch("/api/sessions?summary=1");
    return { status: response.status, count: (await response.json()).sessions.length, cookie: document.cookie };
  });
  assert.equal(browserJson.status, 200);
  assert.equal(browserJson.count, ids.length);
  assert.ok(!browserJson.cookie.includes("pi_web_session"), "HttpOnly auth cookie is not readable by page scripts");
  assert.deepEqual(pageErrors, []);
  await page.screenshot({ path: join(out, "browser.png") });
  await page.context().clearCookies();
  await page.context().request.post(origin + "/api/web-auth", { data: { password } });
  assert.equal((await page.context().request.get(origin + "/api/sessions")).status(), 200);
  const logout = await page.context().request.delete(origin + "/api/web-auth");
  assert.equal(logout.status(), 200);
  assert.equal((await page.context().request.get(origin + "/api/sessions")).status(), 401);
  await writeFile(join(out, "results.json"), JSON.stringify({ results, browser: browserJson.count, checks: ["cookies", "compression-negotiation", "single-decode-json", "download-hash", "range", "head", "browser-session-render", "logout"] }, null, 2));
  console.log(`response-encoding: ${results.length} real HTTP encoding cases, cookies/login/logout, file download/range/HEAD and browser session rendering passed`);
} finally {
  await browser?.close();
  server.kill("SIGTERM");
  await Promise.race([new Promise((resolve) => server.exitCode !== null ? resolve() : server.once("exit", resolve)), pause(3000)]);
  if (server.exitCode === null) server.kill("SIGKILL");
  log.end();
  await rm(scratch, { recursive: true, force: true });
}
