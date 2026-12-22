import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

// The vocabulary of a report (lib/telemetry/allow-list.ts): a counter, an error class and a place are
// each one of a fixed list, and the lists cover exactly what the app counts with. A value that is
// not listed never enters the store, the file or a request, whatever it says.

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const {
  COUNTED_COMMAND_TYPES, ERROR_KINDS, ERROR_SITES, PAGE_VIEWS, SETTINGS_SECTIONS, STORED_USAGE_NAMES,
  isPageUsageName, isStoredUsageName, toErrorKind, toErrorSite, toTimestamp,
} = await jiti.import("./allow-list.ts");

const RECEIVER_NAME = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/; // telemetry-server/server.mjs

test("every counter, error class and place is a short plain name the receiver accepts", () => {
  for (const name of STORED_USAGE_NAMES) assert.match(name, RECEIVER_NAME, name);
  for (const kind of ERROR_KINDS) assert.match(kind, /^[A-Za-z]+$/, kind);
  for (const site of ERROR_SITES) assert.match(site, RECEIVER_NAME, site);
});

test("the server's own counters, every counted command and every page counter are listed; nothing else is", () => {
  for (const name of ["app.start", "session.new.project", "session.new.chat", "relay.prompt", "scheduled.run.auto", "scheduled.run.manual"]) {
    assert.equal(isStoredUsageName(name), true, name);
  }
  for (const type of COUNTED_COMMAND_TYPES) assert.equal(isStoredUsageName(`cmd.${type}`), true, type);
  assert.equal(isStoredUsageName("cmd.get_state"), false, "a status read is not counted");
  assert.equal(isStoredUsageName("cmd.SECRET-请帮我修复"), false);
  assert.equal(isStoredUsageName("hello"), false, "a lowercase word that is not a feature");
  assert.equal(isStoredUsageName("ui.page.tasks"), true);
  assert.equal(isStoredUsageName("ui.page.secret-project"), false);
  assert.equal(isStoredUsageName("ui.app.openx"), false);
  assert.equal(isStoredUsageName(""), false);
  assert.equal(isStoredUsageName(undefined), false);
});

test("the page may count only its own listed features", () => {
  assert.equal(isPageUsageName("app.open"), true);
  assert.equal(isPageUsageName("panel.right"), true);
  assert.equal(isPageUsageName("page.tasks"), true);
  assert.equal(isPageUsageName("settings.mcp"), true);
  assert.equal(isPageUsageName("page.SECRET-项目"), false);
  assert.equal(isPageUsageName("ui.page.tasks"), false, "the ui. prefix is the server's");
  assert.equal(isPageUsageName("cmd.prompt"), false);
  assert.equal(isPageUsageName("请帮我修复这个 bug"), false);
});

test("the pages and Settings sections the page counts are exactly the ones the app has", async () => {
  const { SETTINGS_SECTION_VALUES } = await jiti.import("../settings-navigation.ts");
  assert.deepEqual([...SETTINGS_SECTION_VALUES], [...SETTINGS_SECTIONS]);
  const shell = readFileSync(join(import.meta.dirname, "..", "..", "components", "AppShell.tsx"), "utf8");
  const views = [...(/^type WorkspaceView = (.+);$/m.exec(shell)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual([...PAGE_VIEWS], views);
});

test("an error class is one of the listed ones; any other name, whatever it says, is Error", () => {
  for (const kind of ["TypeError", "RangeError", "ReferenceError", "SyntaxError", "SystemError", "AbortError", "TimeoutError", "NonError"]) {
    assert.equal(toErrorKind(kind), kind);
  }
  assert.equal(toErrorKind("SecretPromptError"), "Error");
  assert.equal(toErrorKind("请帮我修复这个 bug"), "Error");
  assert.equal(toErrorKind(""), "Error");
  assert.equal(toErrorKind(undefined), "Error");
  assert.equal(toErrorKind({ name: "TypeError" }), "Error");
});

test("a place is one of the listed ones; a route, a path or a page location is other", () => {
  for (const site of ["uncaught", "unhandled-rejection", "route", "render", "action", "middleware", "page"]) {
    assert.equal(toErrorSite(site), site);
  }
  assert.equal(toErrorSite("route /api/sessions/[id]"), "other");
  assert.equal(toErrorSite("page /secret-project"), "other");
  assert.equal(toErrorSite(""), "other");
  assert.equal(toErrorSite(undefined), "other");
});

test("a time is this app's own ISO form or left out", () => {
  assert.equal(toTimestamp("2026-12-16T08:01:40.559Z"), "2026-12-16T08:01:40.559Z");
  assert.equal(toTimestamp("2026-12-16T08:01:40Z"), "2026-12-16T08:01:40Z");
  assert.equal(toTimestamp("2026-12-16T08:01:40+08:00"), "");
  assert.equal(toTimestamp("yesterday, in the secret project"), "");
  assert.equal(toTimestamp(1765872100559), "");
});
