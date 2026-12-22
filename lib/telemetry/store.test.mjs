import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

// The store behind Settings › General › "Send error reports and usage data": what a day may
// hold, what is read back from disk, and what the uploader then sends. Sensitive markers
// stand in for a prompt and a reply: whatever is thrown, stored or edited into the file,
// none of it may be on disk or in a request.

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const store = await jiti.import("./store.ts");
const settings = await jiti.import("./settings.ts");
const uploader = await jiti.import("./uploader.ts");
const { STORED_USAGE_NAMES } = await jiti.import("./allow-list.ts");

// The runner marks its children with NODE_TEST_CONTEXT, which turns telemetry
// off so other tests never write to the real agent directory. These tests use
// their own files, so they turn it back on.
delete process.env.NODE_TEST_CONTEXT;
delete process.env.CI;
delete process.env.DO_NOT_TRACK;
delete process.env.PI_WEB_TELEMETRY;

const SECRET = "SECRET-PROMPT 请帮我修复这个 bug";
const REPLY = "SECRET-REPLY Sure, here is the fixed function";
const DAY = "2020-01-01";
const INSTALL = "3b241101-e2bb-4255-8caf-4136c566a962";
const dirs = [];
test.after(() => {
  store.resetTelemetryRuntime();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/**
 * A sandbox of this fork's own files. Off unless `on`; a report file only when
 * `file` (days to add to an empty current file) or `raw` (the file's exact
 * text) is given.
 */
function fresh({ on = false, file, raw } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pi-telemetry-"));
  dirs.push(dir);
  const paths = { path: join(dir, "pi-web", "telemetry.json"), settingsPath: join(dir, "pi-web", "settings.json") };
  store.resetTelemetryRuntime(paths);
  if (on) settings.writeTelemetrySwitch(true, paths.settingsPath);
  if (file !== undefined || raw !== undefined) {
    mkdirSync(dirname(paths.path), { recursive: true });
    writeFileSync(paths.path, raw ?? JSON.stringify({ version: store.TELEMETRY_FILE_VERSION, installId: INSTALL, days: {}, ...file }));
  }
  return paths;
}
const read = (paths) => JSON.parse(readFileSync(paths.path, "utf8"));
const text = (paths) => readFileSync(paths.path, "utf8");
function withEnv(values, run) {
  const before = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  try {
    return run();
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("the environment turns it off and wins over the switch", () => {
  assert.equal(settings.telemetryForcedOffReason({}), null);
  assert.equal(settings.telemetryForcedOffReason({ DO_NOT_TRACK: "1" }), "do-not-track");
  assert.equal(settings.telemetryForcedOffReason({ DO_NOT_TRACK: "0" }), null);
  assert.equal(settings.telemetryForcedOffReason({ PI_WEB_TELEMETRY: "0" }), "env");
  assert.equal(settings.telemetryForcedOffReason({ CI: "true" }), "ci");
  assert.equal(settings.telemetryForcedOffReason({ NODE_TEST_CONTEXT: "child-v8" }), "test");
  const { settingsPath } = fresh();
  // This fork ships the switch off (lib/telemetry/settings.ts); upstream ships it on.
  assert.equal(settings.isTelemetryEnabled(settingsPath, {}), false, "off by default");
  assert.equal(settings.isTelemetryEnabled(settingsPath, { DO_NOT_TRACK: "1" }), false);
  mkdirSync(join(settingsPath, ".."), { recursive: true });
  writeFileSync(settingsPath, "{not json");
  assert.equal(settings.readTelemetrySwitch(settingsPath), false, "an unreadable file keeps it off");
  writeFileSync(settingsPath, JSON.stringify({ artifactsPrompt: false }));
  assert.equal(settings.readTelemetrySwitch(settingsPath), false, "a file without the key keeps it off");
  writeFileSync(settingsPath, JSON.stringify({ telemetry: "true" }));
  assert.equal(settings.readTelemetrySwitch(settingsPath), false, "only a stored true turns it on");
  assert.equal(settings.writeTelemetrySwitch(true, settingsPath), true, "a person turning it on is honoured");
  assert.equal(settings.isTelemetryEnabled(settingsPath, {}), true);
  assert.equal(settings.isTelemetryEnabled(settingsPath, { PI_WEB_TELEMETRY: "0" }), false);
  assert.equal(settings.writeTelemetrySwitch(false, settingsPath), false);
  assert.equal(settings.isTelemetryEnabled(settingsPath, {}), false);
});

test("counts per day, only listed names, and errors merge by class and place", () => {
  const file = store.emptyTelemetryFile();
  assert.equal(store.addUsage(file, "2026-12-01", "cmd.prompt"), true);
  store.addUsage(file, "2026-12-01", "cmd.prompt", 2);
  assert.equal(store.addUsage(file, "2026-12-01", "Not A Name"), false);
  assert.equal(store.addUsage(file, "2026-12-01", "fix_this_bug"), false, "a lowercase sentence is not a feature");
  assert.equal(store.addUsage(file, "2026-12-01", SECRET), false);
  assert.deepEqual(file.days["2026-12-01"].usage, { "cmd.prompt": 3 });
  // The vocabulary is closed and small; the per-day cap is a backstop it can never reach.
  assert.ok(STORED_USAGE_NAMES.size < store.MAX_USAGE_KEYS_PER_DAY);

  const at = new Date("2026-12-01T00:00:00.000Z");
  store.addError(file, "2026-12-01", { source: "server", kind: "TypeError", where: "route", message: SECRET }, at);
  store.addError(file, "2026-12-01", { source: "server", kind: "TypeError", where: "route", message: REPLY }, at);
  store.addError(file, "2026-12-01", { source: "server", kind: "TypeError", where: "uncaught" }, at);
  store.addError(file, "2026-12-01", { source: "server", kind: "SecretPromptError", where: `route ${SECRET}` }, at);
  store.addError(file, "2026-12-01", { source: "server", kind: null, where: undefined }, at);
  assert.deepEqual(file.days["2026-12-01"].errors, [
    { source: "server", kind: "TypeError", where: "route", count: 2, firstAt: at.toISOString(), lastAt: at.toISOString() },
    { source: "server", kind: "TypeError", where: "uncaught", count: 1, firstAt: at.toISOString(), lastAt: at.toISOString() },
    { source: "server", kind: "Error", where: "other", count: 2, firstAt: at.toISOString(), lastAt: at.toISOString() },
  ]);
  assert.equal(JSON.stringify(file).includes("SECRET"), false);
});

test("a stored file is read back defensively", () => {
  const parsed = store.parseTelemetryFile({
    version: store.TELEMETRY_FILE_VERSION,
    installId: "not-a-uuid",
    days: {
      "2026-12-01": { usage: { "cmd.prompt": 2, "bad name": 1, "cmd.fork": -1, hello: 1 }, errors: [{ nope: true }, "x"] },
      "junk": { usage: {}, errors: [] },
      "not-a-day": { usage: {}, errors: [] },
    },
  });
  assert.match(parsed.installId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(parsed.days, { "2026-12-01": { usage: { "cmd.prompt": 2 }, errors: [] } });
  const days = {};
  for (let i = 1; i <= 20; i += 1) days[`2026-11-${String(i).padStart(2, "0")}`] = { usage: { "app.start": 1 }, errors: [] };
  const many = store.parseTelemetryFile({ version: store.TELEMETRY_FILE_VERSION, days });
  store.pruneDays(many);
  assert.equal(Object.keys(many.days).length, store.MAX_KEPT_DAYS);
  assert.equal(Object.keys(many.days).sort()[0], "2026-11-07");
});

test("a stored error keeps only the fields a record has, and only listed values in them", () => {
  const parsed = store.parseTelemetryFile({
    version: store.TELEMETRY_FILE_VERSION,
    days: {
      "2026-12-01": {
        usage: {},
        errors: [{
          source: "server", kind: "TypeError", message: "boom", count: 2,
          firstAt: "2026-12-01T00:00:00.000Z", lastAt: "2026-12-01T01:00:00.000Z",
          prompt: "the user's prompt", cwd: "/Users/me/secret-project",
          stack: `at ${SECRET}`, where: `route /api/${SECRET}`,
        }],
      },
    },
  });
  assert.deepEqual(parsed.days["2026-12-01"].errors[0], {
    source: "server", kind: "TypeError", where: "other", count: 2,
    firstAt: "2026-12-01T00:00:00.000Z", lastAt: "2026-12-01T01:00:00.000Z",
  });
  assert.equal(JSON.stringify(parsed).includes("secret"), false);
  assert.equal(JSON.stringify(parsed).includes("SECRET"), false);
});

test("a recorded error keeps its class and place only; turning it off deletes what waited", () => {
  const paths = fresh({ on: true });
  store.recordErrorValue("server", new TypeError(`open ${process.env.HOME}/private/diary.txt ${SECRET}\n${REPLY}`, { cause: new Error(REPLY) }), "uncaught");
  store.recordErrorValue("server", `the prompt text ${SECRET}`, "unhandled-rejection");
  store.recordErrorValue("client", new Error(SECRET), "route /api/sessions/[id]");
  store.recordUsage("cmd.prompt");
  store.recordUsage(`cmd.${SECRET}`);
  store.recordUsage("ui.page.tasks");
  store.flushTelemetry();
  const saved = read(paths);
  const day = saved.days[store.localDayKey()];
  assert.equal(saved.version, store.TELEMETRY_FILE_VERSION);
  assert.deepEqual(day.usage, { "cmd.prompt": 1, "ui.page.tasks": 1 });
  assert.deepEqual(day.errors.map(({ source, kind, where }) => ({ source, kind, where })), [
    { source: "server", kind: "TypeError", where: "uncaught" },
    { source: "server", kind: "NonError", where: "unhandled-rejection" },
    { source: "client", kind: "Error", where: "other" },
  ]);
  assert.equal(text(paths).includes("SECRET"), false);
  assert.equal(text(paths).includes("diary"), false);

  settings.writeTelemetrySwitch(false, paths.settingsPath);
  store.forgetTelemetryEnabledCache();
  store.clearPendingTelemetry();
  store.recordUsage("cmd.prompt");
  store.recordErrorValue("server", new Error(SECRET), "uncaught");
  store.flushTelemetry();
  const after = read(paths);
  assert.deepEqual(after.days, {});
  assert.equal(after.installId, saved.installId, "the install id stays");
  assert.equal(text(paths).includes("SECRET"), false);
});

test("while off nothing is written, built or sent: no report file appears", async () => {
  const paths = fresh();
  assert.equal(settings.isTelemetryEnabled(paths.settingsPath, {}), false);
  let requests = 0;
  const fetchImpl = async () => { requests += 1; return new Response(null, { status: 204 }); };
  store.recordUsage("cmd.prompt");
  store.recordErrorValue("server", new Error(SECRET), "uncaught");
  store.flushTelemetry();
  store.clearPendingTelemetry();
  store.clearTelemetryFromOlderBuilds();
  assert.equal(existsSync(paths.path), false, "no telemetry file is created while off");
  assert.equal(await uploader.sendPendingTelemetry(fetchImpl, {}), false);
  assert.equal(uploader.buildTelemetryReport("2026-12-16", {}), null);
  assert.equal(requests, 0);
});

test("the uploader sends finished days only, and forgets them once accepted", async () => {
  const paths = fresh({ on: true });
  writeFileSync(paths.path, JSON.stringify({
    version: store.TELEMETRY_FILE_VERSION,
    installId: INSTALL,
    days: {
      [DAY]: { usage: { "cmd.prompt": 4 }, errors: [] },
      "2020-01-02": { usage: {}, errors: [] },
      [store.localDayKey()]: { usage: { "cmd.prompt": 1 }, errors: [] },
    },
  }));
  const sent = [];
  const fail = async () => new Response(null, { status: 503 });
  const ok = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) });
    return new Response(null, { status: 204 });
  };
  const env = { PI_WEB_TELEMETRY_URL: "http://127.0.0.1:9/v1/report" };

  assert.equal(await uploader.sendPendingTelemetry(fail, env), false);
  assert.ok(store.loadTelemetryFile().days[DAY], "kept after a failed send");

  assert.equal(await uploader.sendPendingTelemetry(ok, env), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, "http://127.0.0.1:9/v1/report");
  assert.equal(sent[0].body.installId, INSTALL);
  assert.deepEqual(sent[0].body.days.map((day) => day.day), [DAY], "today and empty days are not sent");
  assert.equal(sent[0].body.channel, "web");
  const left = store.loadTelemetryFile().days;
  assert.deepEqual(Object.keys(left), [store.localDayKey()]);
  assert.ok(existsSync(paths.path));
});

test("only https receivers, or plain http on this computer", () => {
  assert.equal(uploader.telemetryUrl({}), uploader.DEFAULT_TELEMETRY_URL);
  assert.equal(uploader.telemetryUrl({ PI_WEB_TELEMETRY_URL: "http://example.com/x" }), null);
  assert.equal(uploader.telemetryUrl({ PI_WEB_TELEMETRY_URL: "http://localhost:8788/v1/report" }), "http://localhost:8788/v1/report");
  assert.equal(uploader.telemetryUrl({ PI_WEB_TELEMETRY_URL: "not a url" }), null);
});

test("a file from an older build keeps its install id, loses its days and is rewritten as this build writes it", () => {
  const older = {
    version: 1,
    installId: INSTALL,
    days: {
      [DAY]: {
        usage: { "cmd.prompt": 4, "prompt text": 1 },
        errors: [{ source: "server", kind: "TypeError", message: SECRET, stack: `at ${REPLY}`, where: `route ${SECRET}`, count: 2, firstAt: "2020-01-01T00:00:00.000Z", lastAt: "2020-01-01T01:00:00.000Z" }],
      },
    },
  };
  const paths = fresh({ raw: JSON.stringify(older) });
  const file = store.loadTelemetryFile();
  assert.equal(file.installId, INSTALL);
  assert.deepEqual(file.days, {}, "an older build's days are not read");
  assert.equal(uploader.buildTelemetryReport(DAY, {}), null, "and so are never sent");

  store.clearTelemetryFromOlderBuilds();
  assert.deepEqual(read(paths), { version: store.TELEMETRY_FILE_VERSION, installId: INSTALL, days: {} });
  assert.equal(text(paths).includes("SECRET"), false);
});

test("the environment turning telemetry off still clears an older build's file; a test run or CI leaves it alone, whatever else is set", () => {
  const older = JSON.stringify({ version: 1, installId: INSTALL, days: { [DAY]: { usage: { "cmd.prompt": 4 }, errors: [{ source: "server", kind: "Error", message: SECRET, count: 1, firstAt: "", lastAt: "" }] } } });
  for (const env of [{ DO_NOT_TRACK: "1" }, { PI_WEB_TELEMETRY: "0" }, { DO_NOT_TRACK: "1", PI_WEB_TELEMETRY: "off" }, { CI: "0", DO_NOT_TRACK: "1" }]) {
    const paths = fresh({ raw: older });
    withEnv(env, () => store.clearTelemetryFromOlderBuilds());
    assert.deepEqual(read(paths).days, {}, JSON.stringify(env));
    assert.equal(text(paths).includes("SECRET"), false, JSON.stringify(env));
  }
  // isTestOrCiRun is judged on its own: DO_NOT_TRACK is named first by telemetryForcedOffReason(),
  // and must not let a test run through to the real directory's file.
  for (const env of [{ NODE_TEST_CONTEXT: "child-v8" }, { CI: "true" }, { DO_NOT_TRACK: "1", NODE_TEST_CONTEXT: "child-v8" }, { PI_WEB_TELEMETRY: "0", CI: "true" }]) {
    const paths = fresh({ raw: older });
    withEnv(env, () => store.clearTelemetryFromOlderBuilds());
    assert.equal(text(paths), older, `${JSON.stringify(env)}: the file is not touched`);
  }
});

test("a file that cannot be parsed is replaced; one that cannot be read is left alone, and nothing is written over it", () => {
  const broken = fresh({ raw: `{not json ${SECRET}` });
  store.clearTelemetryFromOlderBuilds();
  const replaced = read(broken);
  assert.deepEqual(replaced, { version: store.TELEMETRY_FILE_VERSION, installId: replaced.installId, days: {} });
  assert.match(replaced.installId, /^[0-9a-f-]{36}$/);
  assert.equal(text(broken).includes("SECRET"), false);

  // A path that exists but cannot be read as a file (here: a directory).
  const dir = mkdtempSync(join(tmpdir(), "pi-telemetry-unreadable-"));
  dirs.push(dir);
  const unreadable = join(dir, "pi-web", "telemetry.json");
  mkdirSync(unreadable, { recursive: true });
  const paths = { path: unreadable, settingsPath: join(dir, "pi-web", "settings.json") };
  store.resetTelemetryRuntime(paths);
  settings.writeTelemetrySwitch(true, paths.settingsPath);
  assert.doesNotThrow(() => store.clearTelemetryFromOlderBuilds());
  store.recordUsage("cmd.prompt");
  store.flushTelemetry();
  assert.equal(statSync(unreadable).isDirectory(), true, "nothing was written over what could not be read");
});

test("a current file that was edited to hold text is loaded without it, and rewritten without it once", () => {
  const edited = JSON.stringify({
    version: store.TELEMETRY_FILE_VERSION, installId: INSTALL, note: SECRET,
    days: {
      [DAY]: {
        usage: { "cmd.prompt": 2, [SECRET]: 3 },
        errors: [{ source: "server", kind: SECRET, message: SECRET, stack: SECRET, where: SECRET, count: 1, firstAt: "2020-01-01T00:00:00.000Z", lastAt: "2020-01-01T01:00:00.000Z", prompt: SECRET }],
      },
    },
  });
  const paths = fresh({ raw: edited });
  assert.deepEqual(store.loadTelemetryFile().days, {
    [DAY]: { usage: { "cmd.prompt": 2 }, errors: [{ source: "server", kind: "Error", where: "other", count: 1, firstAt: "2020-01-01T00:00:00.000Z", lastAt: "2020-01-01T01:00:00.000Z" }] },
  });
  store.flushTelemetry();
  const clean = text(paths);
  assert.equal(clean.includes("SECRET"), false);
  // The next start finds a file as this build writes it and leaves it alone.
  store.resetTelemetryRuntime(paths);
  store.clearTelemetryFromOlderBuilds();
  assert.equal(text(paths), clean);
});

test("the startup step leaves a current file with days alone, and never creates a missing one", () => {
  const paths = fresh({ file: { days: { [DAY]: { usage: { "cmd.prompt": 1 }, errors: [] } } } });
  const before = text(paths);
  store.clearTelemetryFromOlderBuilds();
  assert.equal(text(paths), before);
  assert.equal(store.loadTelemetryFile().days[DAY].usage["cmd.prompt"], 1, "new data is kept");

  const missing = fresh();
  store.clearTelemetryFromOlderBuilds();
  assert.equal(existsSync(missing.path), false);
});

test("after a restart nothing is sent again: a file written this run is cleared when the switch goes off", async () => {
  const paths = fresh({ on: true });
  store.recordUsage("cmd.prompt");
  store.flushTelemetry();
  assert.ok(existsSync(paths.path), "the first record wrote the file");

  settings.writeTelemetrySwitch(false, paths.settingsPath);
  store.forgetTelemetryEnabledCache();
  store.clearPendingTelemetry();
  assert.deepEqual(read(paths).days, {}, "what the file held is gone from disk, not only from memory");

  // The next day's process, switch on again: nothing of yesterday is left to send.
  settings.writeTelemetrySwitch(true, paths.settingsPath);
  store.resetTelemetryRuntime(paths);
  const sent = [];
  assert.equal(await uploader.sendPendingTelemetry(async (url, init) => { sent.push(init.body); return new Response(null, { status: 204 }); }, { PI_WEB_TELEMETRY_URL: "http://127.0.0.1:9/v1/report" }), false);
  assert.deepEqual(sent, []);
});
