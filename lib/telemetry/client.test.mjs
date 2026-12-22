import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

// The page's side of "Send error reports and usage data", run against a fake
// /api/telemetry/settings and /api/telemetry/client: what it posts, and when.
// Sensitive markers stand in for a prompt and a reply; none may appear in a
// request, and none may be posted before the server has said the switch is on.

const SECRET = "SECRET-PROMPT 请帮我重写 lib/foo.ts 并解释每一处改动";
const REPLY = "SECRET-REPLY Sure! Here is the whole plan for your secret project …";
const SETTINGS = "/api/telemetry/settings";
const CLIENT = "/api/telemetry/client";

const settled = async () => {
  for (let turn = 0; turn < 6; turn += 1) await new Promise((resolve) => setImmediate(resolve));
};

/**
 * A page with the reporter installed. `hold` leaves the settings question
 * open until `answer()`; `reject` fails it; `status` answers without a body;
 * `body` is what it answers (an explicit `true` by default).
 */
async function openPage(t, { hold = false, reject, status, body } = {}) {
  const requests = [];
  let answerSettings = null;
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    requests.push({ url, init });
    if (url === SETTINGS) {
      if (hold) return new Promise((resolve) => { answerSettings = resolve; });
      if (reject) throw reject;
      return status ? new Response(null, { status }) : Response.json(body === undefined ? { enabled: true } : body);
    }
    return new Response(null, { status: 204 });
  });
  globalThis.window = Object.assign(new EventTarget(), { location: { pathname: "/" } });
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  t.after(() => { delete globalThis.window; delete globalThis.document; });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // A fresh module per page: the reporter's state belongs to the page.
  const client = await createJiti(import.meta.url, { tsconfigPaths: true, moduleCache: false }).import("./client.ts");
  const cleanup = client.installTelemetryReporter();
  await settled();
  const posts = () => requests.filter((request) => request.url === CLIENT).map((request) => JSON.parse(request.init.body));
  const marks = () => JSON.stringify(requests.map((request) => request.init.body ?? ""));
  return {
    client, posts, marks, cleanup,
    error: (error) => window.dispatchEvent(Object.assign(new Event("error"), { message: error?.message ?? "", error })),
    rejection: (reason) => window.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason })),
    pageHide: () => window.dispatchEvent(new Event("pagehide")),
    answer: (value) => answerSettings(Response.json(value)),
  };
}

test("off until the server says on: nothing is queued or posted while the answer is pending, not even on pagehide", async (t) => {
  const page = await openPage(t, { hold: true });
  page.error(new TypeError(`${SECRET}\n${REPLY}`, { cause: new Error(REPLY) }));
  page.rejection(new Error(REPLY));
  page.client.trackUsage("page.tasks");
  page.pageHide();
  t.mock.timers.tick(120_000);
  page.pageHide();
  assert.deepEqual(page.posts(), []);
  assert.equal(page.marks().includes("SECRET"), false);

  page.answer({ enabled: false });
  await settled();
  page.client.trackUsage("page.tasks");
  page.error(new TypeError(SECRET));
  page.pageHide();
  t.mock.timers.tick(120_000);
  assert.deepEqual(page.posts(), []);
  page.cleanup();
});

test("a settings answer that is not an explicit true leaves the page side off for good", async (t) => {
  const outcomes = [
    ["the request fails", { reject: new Error(`network ${SECRET}`) }],
    ["the server answers 500", { status: 500 }],
    ["the body is not an object", { body: "true" }],
    ["enabled is not a boolean", { body: { enabled: "true" } }],
    ["enabled is false", { body: { enabled: false } }],
    ["no body", { body: null }],
  ];
  for (const [name, options] of outcomes) {
    await t.test(name, async (t) => {
      const page = await openPage(t, options);
      page.error(new TypeError(SECRET, { cause: REPLY }));
      page.rejection(REPLY);
      page.client.trackUsage("page.tasks");
      page.pageHide();
      t.mock.timers.tick(120_000);
      page.pageHide();
      assert.deepEqual(page.posts(), []);
    });
  }
});

test("on: the page posts listed counters and error classes, and no message, cause, stack or location", async (t) => {
  const page = await openPage(t);
  class ProviderError extends Error {}
  page.error(new TypeError(`${SECRET}\n${REPLY}`, { cause: new Error(REPLY) }));
  page.error(new ProviderError(REPLY));
  page.rejection(REPLY);
  page.rejection(new DOMException("The user aborted a request.", "AbortError"));
  page.client.trackUsage("page.tasks");
  page.client.trackUsage("page.tasks");
  page.client.trackUsage("panel.right");
  page.client.trackUsage(`page.${SECRET}`);
  page.client.trackUsage("ui.page.tasks");
  page.pageHide();
  assert.deepEqual(page.posts(), [{
    usage: { "app.open": 1, "page.tasks": 2, "panel.right": 1 },
    errors: [{ kind: "TypeError" }, { kind: "Error" }, { kind: "NonError" }],
  }]);
  assert.equal(page.marks().includes("SECRET"), false);
  page.pageHide();
  assert.equal(page.posts().length, 1, "nothing is left to send");
});

test("an error goes out soon after it happened, once per class per page", async (t) => {
  const page = await openPage(t);
  page.error(new TypeError(SECRET));
  page.error(new RangeError(REPLY));
  page.error(new TypeError("again"));
  t.mock.timers.tick(2_000);
  assert.deepEqual(page.posts(), [{ usage: { "app.open": 1 }, errors: [{ kind: "TypeError" }, { kind: "RangeError" }] }]);
  page.pageHide();
  assert.equal(page.posts().length, 1);
});

test("a late answer never overrides the switch the person turned on in Settings on this page", async (t) => {
  const page = await openPage(t, { hold: true });
  page.client.setTelemetryEnabledOnPage(true);
  page.client.trackUsage("settings.mcp");
  page.answer({ enabled: false });
  await settled();
  page.client.trackUsage("page.tasks");
  page.pageHide();
  assert.deepEqual(page.posts(), [{ usage: { "app.open": 1, "settings.mcp": 1, "page.tasks": 1 }, errors: [] }]);
});

test("a late answer never turns the page side back on after it was turned off here", async (t) => {
  const page = await openPage(t, { hold: true });
  page.client.setTelemetryEnabledOnPage(true);
  page.client.trackUsage("page.tasks");
  page.client.setTelemetryEnabledOnPage(false);
  page.answer({ enabled: true });
  await settled();
  page.client.trackUsage("page.tasks");
  page.error(new TypeError(SECRET));
  page.pageHide();
  t.mock.timers.tick(120_000);
  assert.deepEqual(page.posts(), []);
});

test("turning the switch off on the page drops what was queued", async (t) => {
  const page = await openPage(t);
  page.client.trackUsage("page.tasks");
  page.client.setTelemetryEnabledOnPage(false);
  page.pageHide();
  t.mock.timers.tick(120_000);
  assert.deepEqual(page.posts(), []);
});

test("the open is counted once per page: a second on does not count it again, and an off drops it with the rest", async (t) => {
  const page = await openPage(t, { hold: true });
  page.client.setTelemetryEnabledOnPage(true);
  page.client.setTelemetryEnabledOnPage(true);
  page.pageHide();
  assert.deepEqual(page.posts(), [{ usage: { "app.open": 1 }, errors: [] }]);

  page.client.trackUsage("page.tasks");
  page.client.setTelemetryEnabledOnPage(false);
  page.client.setTelemetryEnabledOnPage(true);
  page.client.trackUsage("panel.right");
  page.pageHide();
  assert.deepEqual(page.posts().at(-1), { usage: { "panel.right": 1 }, errors: [] }, "the off dropped what was queued; the open is not counted a second time");
});

test("the login page asks for nothing: signed out, telemetry answers a Basic challenge", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url) => { requests.push(url); return Response.json({ enabled: false }); });
  globalThis.window = Object.assign(new EventTarget(), { location: { pathname: "/login" } });
  globalThis.document = new EventTarget();
  t.after(() => { delete globalThis.window; delete globalThis.document; });
  const { installTelemetryReporter } = await createJiti(import.meta.url, { tsconfigPaths: true, moduleCache: false })
    .import("./client.ts");

  installTelemetryReporter()();
  assert.deepEqual(requests, []);

  window.location.pathname = "/";
  const cleanup = installTelemetryReporter();
  assert.deepEqual(requests, [SETTINGS]);
  await settled();
  cleanup();
});
