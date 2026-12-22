import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const settings = await jiti.import("./settings.ts");
const store = await jiti.import("./store.ts");
const uploader = await jiti.import("./uploader.ts");
// The receiver this build must stay compatible with (telemetry-server/).
const { normalizeReport } = await import("../../telemetry-server/server.mjs");

delete process.env.NODE_TEST_CONTEXT;
delete process.env.CI;
delete process.env.DO_NOT_TRACK;
delete process.env.PI_WEB_TELEMETRY;

const SECRET = "SECRET-PROMPT 请帮我修复这个 bug";
const REPLY = "SECRET-REPLY Sure, here is the fixed function";
const INSTALL = "3b241101-e2bb-4255-8caf-4136c566a962";

// The report is what leaves the computer. Its shape is pinned here so a new
// field cannot be added without this test (and README's "What is sent" list)
// changing with it. No field holds text that was not picked from a fixed list.
const REPORT_KEYS = ["appVersion", "arch", "channel", "days", "installId", "platform", "schema"];
const DAY_KEYS = ["day", "errors", "usage"];
const ERROR_KEYS = ["count", "firstAt", "kind", "lastAt", "source", "where"];

const dirs = [];
test.after(() => {
  store.resetTelemetryRuntime();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function seed() {
  const dir = mkdtempSync(join(tmpdir(), "pi-telemetry-report-"));
  dirs.push(dir);
  const paths = { path: join(dir, "pi-web", "telemetry.json"), settingsPath: join(dir, "pi-web", "settings.json") };
  const file = store.emptyTelemetryFile(INSTALL);
  store.addUsage(file, "2026-12-01", "cmd.prompt", 3);
  store.addError(file, "2026-12-01", { source: "server", kind: "TypeError", where: "route", message: SECRET, stack: REPLY });
  store.addUsage(file, "2026-12-02", "ui.page.tasks");
  mkdirSync(dirname(paths.path), { recursive: true });
  writeFileSync(paths.path, JSON.stringify(file));
  store.resetTelemetryRuntime(paths);
  // This fork ships the switch off (lib/telemetry/settings.ts); the uploader's on
  // path is what these tests exercise.
  settings.writeTelemetrySwitch(true, paths.settingsPath);
  return file;
}

test("the report carries exactly the documented fields, and the receiver accepts it as before", () => {
  seed();
  const report = uploader.buildTelemetryReport("2026-12-03", {});
  assert.ok(report);
  assert.deepEqual(Object.keys(report).sort(), REPORT_KEYS);
  assert.equal(report.schema, uploader.TELEMETRY_SCHEMA_VERSION);
  assert.equal(report.installId, INSTALL);
  assert.equal(report.channel, "web");
  assert.equal(report.days.length, 2);
  for (const day of report.days) {
    assert.deepEqual(Object.keys(day).sort(), DAY_KEYS);
    for (const error of day.errors) {
      for (const key of Object.keys(error)) {
        assert.ok(ERROR_KEYS.includes(key), `unexpected error field ${key}`);
      }
    }
  }
  assert.deepEqual(Object.keys(report.days[0].errors[0]).sort(), ERROR_KEYS);
  assert.deepEqual(report.days[0].errors[0], {
    source: "server", kind: "TypeError", where: "route", count: 1,
    firstAt: report.days[0].errors[0].firstAt, lastAt: report.days[0].errors[0].lastAt,
  });
  assert.deepEqual(report.days[0].usage, { "cmd.prompt": 3 });
  assert.deepEqual(report.days[1].usage, { "ui.page.tasks": 1 });
  assert.equal(JSON.stringify(report).includes("SECRET"), false);
  assert.equal(JSON.stringify(report).includes("REPLY"), false);
  // telemetry-server/ takes the same shape unchanged; it stores no message for an error now.
  const accepted = normalizeReport(JSON.parse(JSON.stringify(report)));
  assert.ok(accepted, "the receiver rejects the report");
  assert.deepEqual(accepted.days[0].errors[0], {
    source: "server", kind: "TypeError", message: "", stack: undefined, where: "route", count: 1,
    firstAt: report.days[0].errors[0].firstAt, lastAt: report.days[0].errors[0].lastAt,
  });
});

test("today is never in the report, and nothing finished means no report", () => {
  seed();
  const report = uploader.buildTelemetryReport("2026-12-02", {});
  assert.deepEqual(report?.days.map((day) => day.day), ["2026-12-01"]);
  assert.equal(uploader.buildTelemetryReport("2026-12-01", {}), null);
});

test("whatever reaches the in-memory file is sent only as the fixed lists allow", async () => {
  seed();
  // As if the day had been edited after loading, or added by code that bypassed the store.
  const day = store.loadTelemetryFile().days["2026-12-01"];
  day.usage["SECRET-usage"] = 5;
  day.errors.push({
    source: "server", kind: SECRET, message: SECRET, stack: `at ${REPLY}`, where: `route /api/${SECRET}`,
    count: 1, firstAt: REPLY, lastAt: REPLY, prompt: SECRET,
  });
  const sent = [];
  const ok = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return new Response(null, { status: 204 });
  };
  assert.equal(await uploader.sendPendingTelemetry(ok, { PI_WEB_TELEMETRY_URL: "http://127.0.0.1:9/v1/report" }), true);
  const body = JSON.stringify(sent[0]);
  assert.equal(body.includes("SECRET"), false);
  assert.equal(body.includes("REPLY"), false);
  assert.deepEqual(sent[0].days[0], {
    day: "2026-12-01",
    usage: { "cmd.prompt": 3 },
    errors: [
      sent[0].days[0].errors[0],
      { source: "server", kind: "Error", where: "other", count: 1, firstAt: "", lastAt: "" },
    ],
  });
  assert.ok(normalizeReport(sent[0]), "still a report the receiver takes");
});
