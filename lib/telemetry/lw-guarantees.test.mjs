import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

// This fork's two promises about Settings › General › Privacy › "Send error reports and
// usage data" (lib/telemetry/), each checked here by behaviour so a later edit or an
// upstream merge cannot undo it quietly:
//
//   1. It is OFF by default, and nothing is recorded, written or sent until a person turns
//      it on (lib/telemetry/settings.ts, store.test.mjs, client.test.mjs).
//   2. A report consists of counts of listed features and of listed error classes at listed
//      places, and of nothing else (lib/telemetry/allow-list.ts): no message, cause, stack,
//      path, route or other text is stored, read back or sent. So no prompt or reply can be
//      in one, whatever ends up in an exception. This file runs the app's own entry points
//      (Next's onRequestError, the process hooks' expressions) with sensitive markers and
//      follows them to disk and into the report; store.test.mjs and uploader.test.mjs do the
//      same for the store, the file and the request body.

const root = join(import.meta.dirname, "..", "..");
delete process.env.NODE_TEST_CONTEXT;
delete process.env.CI;
delete process.env.DO_NOT_TRACK;
delete process.env.PI_WEB_TELEMETRY;

// Everything below stays in a temporary agent directory.
const agentDir = mkdtempSync(join(tmpdir(), "pi-web-telemetry-guarantees-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
test.after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(agentDir, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const store = await jiti.import("./store.ts");
const settings = await jiti.import("./settings.ts");
const uploader = await jiti.import("./uploader.ts");
const { onRequestError } = await jiti.import("../../instrumentation.ts");

const SECRET = "SECRET-PROMPT 请帮我重写 lib/foo.ts 并解释每一处改动";
const REPLY = "SECRET-REPLY Sure, here is the whole plan for your secret project …";
const TELEMETRY_FILE = join(agentDir, "pi-web", "telemetry.json");
const MARKERS = [SECRET, REPLY, "请帮我重写", "secret-project"];

function on() {
  store.resetTelemetryRuntime();
  rmSync(TELEMETRY_FILE, { force: true });
  settings.writeTelemetrySwitch(true);
}

async function withEnv(values, run) {
  const before = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

// ── 2. A closed module: nothing that could read a conversation is reachable from it ──

const ALLOWED_IMPORTS = new Set([
  "./allow-list", "./error-value", "./settings", "./store", "./uploader", "./client",
  "../agent-dir", "../atomic-file", "../artifact-settings", "../branding", "../desktop-api", "../desktop-server-token",
]);
const NODE_BUILTIN = /^[a-z][a-z0-9+.-]*:(?!\/\/)/;

/** Every module specifier a source imports: `from "x"`, a side-effect `import "x"` and `import("x")`. */
function importsOf(source) {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  return [...code.matchAll(/\b(?:from\s+|import\s*\(?\s*)["']([^"']+)["']/g)].map((match) => match[1]);
}

test("the import scanner sees a side-effect import and a dynamic one, and not a comment", () => {
  assert.deepEqual(importsOf([
    'import "pkg-a";',
    'import { a } from "./b";',
    'import type { C } from "./c";',
    'export async function f() { await import("pkg-d"); }',
    '// from "not-an-import"',
    '/* import("nor-this") */',
    'const url = "https://example.com/v1/report";',
  ].join("\n")), ["pkg-a", "./b", "./c", "pkg-d"]);
});

test("the telemetry module imports no session, transcript, message or SDK code", () => {
  // A closed import surface is what makes "it never reads a conversation" a fact about the
  // code rather than a promise: add a module here only after reviewing what it can reach.
  const offenders = [];
  for (const name of readdirSync(join(root, "lib/telemetry"))) {
    if (!/\.ts$/.test(name) || name === "types.ts") continue;
    for (const specifier of importsOf(readFileSync(join(root, "lib/telemetry", name), "utf8"))) {
      if (NODE_BUILTIN.test(specifier) || ALLOWED_IMPORTS.has(specifier)) continue;
      offenders.push(`${name}: ${specifier}`);
    }
  }
  assert.deepEqual(offenders, []);
});

// ── 2. The app's own entry points, with sensitive markers ──

test("an error Next reports from a route keeps its class and the kind of route: not the message, the cause, the route pattern or the path", async () => {
  on();
  await withEnv({ NEXT_RUNTIME: "nodejs" }, async () => {
    await onRequestError(
      new TypeError(`Cannot read properties of ${SECRET} (${process.env.HOME}/secret-project/lib/x.ts)`, { cause: new Error(REPLY) }),
      { path: `/api/sessions/${SECRET}`, method: "GET" },
      { routeType: "route", routePath: "/api/sessions/[id]" },
    );
    await onRequestError(new Error(REPLY), { path: "/", method: "GET" }, { routeType: "render", routePath: "/" });
    await onRequestError(SECRET, { path: "/", method: "GET" }, { routePath: "/api/only/the-pattern/[id]" });
    await onRequestError(new RangeError(REPLY), { path: "/", method: "POST" }, { routeType: `action ${SECRET}` });
  });
  store.flushTelemetry();
  const raw = readFileSync(TELEMETRY_FILE, "utf8");
  for (const marker of [...MARKERS, process.env.HOME]) assert.equal(raw.includes(marker), false, marker);
  const day = JSON.parse(raw).days[store.localDayKey()];
  assert.deepEqual(day.errors.map(({ source, kind, where, count }) => [source, kind, where, count]), [
    ["server", "TypeError", "route", 1],
    ["server", "Error", "render", 1],
    ["server", "NonError", "other", 1],
    ["server", "RangeError", "other", 1],
  ]);
});

test("onRequestError records nothing outside the Node runtime or while the switch is off", async () => {
  on();
  await withEnv({ NEXT_RUNTIME: "edge" }, () => onRequestError(new Error(SECRET), { path: "/", method: "GET" }, { routeType: "route" }));
  store.flushTelemetry();
  assert.equal(existsSync(TELEMETRY_FILE), false);

  settings.writeTelemetrySwitch(false);
  store.forgetTelemetryEnabledCache();
  await withEnv({ NEXT_RUNTIME: "nodejs" }, () => onRequestError(new Error(SECRET), { path: "/", method: "GET" }, { routeType: "route" }));
  store.flushTelemetry();
  assert.equal(existsSync(TELEMETRY_FILE), false);
});

test("the process hooks in instrumentation-node.ts count under fixed places, and nothing else reaches telemetry from there", () => {
  const source = readFileSync(join(root, "instrumentation-node.ts"), "utf8");
  assert.deepEqual([...source.matchAll(/recordErrorValue\([^)]*\)/g)].map((match) => match[0]), [
    'recordErrorValue("server", error, "uncaught")',
    'recordErrorValue("server", reason, "unhandled-rejection")',
  ]);
  assert.deepEqual([...source.matchAll(/recordUsage\([^)]*\)/g)].map((match) => match[0]), ['recordUsage("app.start")']);
  const clearAt = source.indexOf("clearTelemetryFromOlderBuilds();");
  const startCount = source.indexOf('recordUsage("app.start")');
  assert.ok(clearAt >= 0 && startCount >= 0, "the startup step and the start count are both there");
  assert.ok(clearAt < startCount, "an older build's file is cleared before anything is counted");

  // Those expressions, run as written, with what a crash can carry.
  on();
  const error = new Error(`${SECRET}\n${REPLY}`, { cause: new TypeError(REPLY) });
  const reason = { prompt: SECRET, reply: REPLY };
  store.recordErrorValue("server", error, "uncaught");
  store.recordErrorValue("server", reason, "unhandled-rejection");
  store.recordUsage("app.start");
  store.flushTelemetry();
  const raw = readFileSync(TELEMETRY_FILE, "utf8");
  for (const marker of MARKERS) assert.equal(raw.includes(marker), false, marker);
  const day = JSON.parse(raw).days[store.localDayKey()];
  assert.deepEqual(day.usage, { "app.start": 1 });
  assert.deepEqual(day.errors.map(({ source, kind, where, count }) => [source, kind, where, count]), [
    ["server", "Error", "uncaught", 1],
    ["server", "NonError", "unhandled-rejection", 1],
  ]);
});

test("from a thrown value to the report: the day as it is sent holds only listed names, classes, places, counts and times", async () => {
  on();
  await withEnv({ NEXT_RUNTIME: "nodejs" }, () => onRequestError(new TypeError(SECRET, { cause: REPLY }), { path: SECRET, method: "GET" }, { routeType: "route", routePath: SECRET }));
  store.recordError({ source: "client", kind: "TypeError", where: "page", message: SECRET, stack: SECRET });
  store.recordUsage("cmd.prompt");
  store.recordUsage(`cmd.${SECRET}`);
  store.recordErrorValue("server", SECRET, `route ${SECRET}`);
  store.flushTelemetry();
  const raw = readFileSync(TELEMETRY_FILE, "utf8");
  for (const marker of MARKERS) assert.equal(raw.includes(marker), false, marker);

  // The next day: the report the uploader would build from the file a fresh process loads.
  store.resetTelemetryRuntime();
  const tomorrow = store.localDayKey(new Date(Date.now() + 24 * 60 * 60 * 1000));
  const report = uploader.buildTelemetryReport(tomorrow, {});
  const body = JSON.stringify(report);
  for (const marker of MARKERS) assert.equal(body.includes(marker), false, marker);
  assert.deepEqual(Object.keys(report).sort(), ["appVersion", "arch", "channel", "days", "installId", "platform", "schema"]);
  assert.equal(report.days.length, 1);
  assert.deepEqual(Object.keys(report.days[0]).sort(), ["day", "errors", "usage"]);
  assert.deepEqual(report.days[0].usage, { "cmd.prompt": 1 });
  assert.deepEqual(report.days[0].errors.map(({ source, kind, where, count }) => [source, kind, where, count]), [
    ["server", "TypeError", "route", 1],
    ["client", "TypeError", "page", 1],
    ["server", "NonError", "other", 1],
  ]);
  for (const error of report.days[0].errors) {
    assert.deepEqual(Object.keys(error).sort(), ["count", "firstAt", "kind", "lastAt", "source", "where"]);
  }
});
