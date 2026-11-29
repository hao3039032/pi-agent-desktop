// The file-review loading path against the real Next dev server (this
// checkout, isolated agent dir, no user data): the explorer's loading states
// (a delayed listing is a skeleton, never "no files"; a background refresh
// keeps the rows; a cwd switch never flashes the old project), the click's
// feedback within 100 ms, the diff chain's staged timing with the SSE streams
// still open, the request diet of the change view (no disk read, HEAD diff or
// watch while history is shown), the entry graph carrying nothing of the
// diff/trees/highlighter stack until the reader asks for it, the intent
// prewarm (pointer, keyboard, touch), the local recovery of a failed chunk,
// and the repeat-open budget. Timings are written to test-results/file-loading/
// as JSON with the samples behind the medians. Cold (the service compiling the
// lazy chunks) and warm-service runs are separate browser pages, never mixed
// into one number; every "cold browser" sample clears the HTTP cache first.
//
//   node e2e/file-loading.mjs                         (default: next dev --webpack)
//   E2E_DEV_BUNDLER=turbopack node e2e/file-loading.mjs (diagnostic only; known unmet)
//   E2E_SERVER_MODE=start PI_WEB_DESKTOP_BUILD=1 node e2e/file-loading.mjs
//     (the successfully built .next-desktop production output; use STAGE=performance)
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchFixtureBrowser } from "./fixture-browser.mjs";
import { createE2EServerEnv } from "../scripts/e2e-server-env.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const mode = process.env.E2E_SERVER_MODE || "dev";
assert.ok(mode === "dev" || mode === "start", "file-loading measures next dev or the prebuilt next start runtime");
const bundler = process.env.E2E_DEV_BUNDLER || "webpack";
assert.ok(["webpack", "turbopack"].includes(bundler), `unknown E2E_DEV_BUNDLER ${bundler}`);
const bundlerArgs = mode === "dev" ? (bundler === "turbopack" ? [] : ["--webpack"]) : [];
const BUNDLER = mode === "start" ? "webpack" : bundler;
const STAGE = process.env.E2E_LOADING_STAGE || "all";
assert.ok(["all", "compare", "performance", "intent", "chunk", "explorer", "narrow"].includes(STAGE), `unknown E2E_LOADING_STAGE ${STAGE}`);
assert.ok(!(mode === "start" && STAGE === "chunk"), "numeric production chunk names require the bundler-graph check, not the dev chunk-abort fixture");
const RUN_ID = process.env.E2E_LOADING_RUN_ID || `${new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "")}-${BUNDLER}-${STAGE}`;
// Every invocation owns a directory: a failed run can never overwrite the
// previous raw JSON, screenshots or log. Run ID can be set for a final run.
const out = join(root, "test-results/file-loading/runs", RUN_ID);
await mkdir(out, { recursive: true });
const agent = await mkdtemp(join(out, "agent-"));
const SAMPLES = Number(process.env.E2E_LOADING_SAMPLES || 10);
const WARM_SAMPLES = Number(process.env.E2E_LOADING_WARM_SAMPLES || 3);
assert.ok(Number.isInteger(WARM_SAMPLES) && WARM_SAMPLES > 0, `invalid E2E_LOADING_WARM_SAMPLES ${WARM_SAMPLES}`);

const SESSION = "loading-e2e";
const SESSION2 = "loading-e2e-2";
const timestamp = "2026-11-29T00:00:00.000Z";
const workspace = join(agent, "workspace");
const workspace2 = join(agent, "workspace-2");

function git(cwd, ...args) {
  execFileSync("git", args, { cwd, stdio: ["ignore", "ignore", "pipe"] });
}

// --- the sample: a repo with a baseline, a working-tree change, and a
// --- session whose turn carries captured snapshot changes in the sidecar ----
await mkdir(join(agent, "sessions/test"), { recursive: true });
await mkdir(workspace, { recursive: true });
await mkdir(workspace2, { recursive: true });
git(workspace, "init", "-q");
git(workspace, "config", "user.email", "e2e@local");
git(workspace, "config", "user.name", "E2E");
const A_BEFORE = "one\ntwo\nthree\n";
const A_AFTER = "one\ntwo\nTHREE\nfour\n";
const B_BEFORE = "alpha\nbeta\n";
const B_AFTER = "alpha\nBETA\ngamma\n";
await writeFile(join(workspace, "a.ts"), `${A_BEFORE}import x from "y";\n`, "utf8");
await writeFile(join(workspace, "b.md"), `${B_BEFORE}note\n`, "utf8");
git(workspace, "add", "-A");
git(workspace, "commit", "-q", "-m", "init");
// The disk now holds the turn's after-state (uncommitted): the Git scope has rows.
await writeFile(join(workspace, "a.ts"), `${A_AFTER}import x from "y";\n`, "utf8");
await writeFile(join(workspace, "b.md"), `${B_AFTER}note\n`, "utf8");
await writeFile(join(workspace2, "other.txt"), "other\n", "utf8");

const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");
async function writeBlob(text) {
  const hash = sha(text);
  await mkdir(join(agent, "pi-web/file-changes/blobs", hash.slice(0, 2)), { recursive: true });
  await writeFile(join(agent, "pi-web/file-changes/blobs", hash.slice(0, 2), hash), text, "utf8");
  return hash;
}
const aBefore = await writeBlob(A_BEFORE);
const aAfter = await writeBlob(A_AFTER);
const bBefore = await writeBlob(B_BEFORE);
const bAfter = await writeBlob(B_AFTER);

const record = (id, path, before, after) => ({
  v: 1, id, sessionId: SESSION, runId: "run-1", cwd: workspace, path,
  anchorEntryId: "u1", assistantEntryId: "a1", resultEntryId: "r1",
  toolCallId: `t-${id}`, toolName: "edit", kind: "tool",
  before: { state: "captured", hash: before, size: Buffer.byteLength(before, "utf8") },
  after: { state: "captured", hash: after, size: Buffer.byteLength(after, "utf8") },
  time: Date.parse(timestamp),
});
const sidecar = {
  v: 1, sessionId: SESSION, cwd: workspace, updatedAt: Date.now(),
  runs: { "run-1": { runId: "run-1", startedAt: Date.parse(timestamp), settledAt: Date.parse(timestamp) + 1000, anchorEntryId: "u1", scope: "project", flags: [] } },
  records: [
    record("rec-a", join(workspace, "a.ts"), aBefore, aAfter),
    record("rec-b", join(workspace, "b.md"), bBefore, bAfter),
  ],
};
await mkdir(join(agent, "pi-web/file-changes/sessions"), { recursive: true });
await writeFile(join(agent, "pi-web/file-changes/sessions", `${SESSION}.json`), JSON.stringify(sidecar), "utf8");

const entry = (row) => `${JSON.stringify(row)}\n`;
await writeFile(join(agent, `sessions/test/${SESSION}.jsonl`), [
  { type: "session", version: 3, id: SESSION, timestamp, cwd: workspace },
  { type: "message", id: "u1", parentId: null, timestamp, message: { role: "user", content: "edit the files" } },
  { type: "message", id: "a1", parentId: "u1", timestamp, message: { role: "assistant", content: [
    { type: "text", text: "editing" },
    { type: "toolCall", id: "t-rec-a", name: "edit", arguments: { path: join(workspace, "a.ts") } },
    { type: "toolCall", id: "t-rec-b", name: "edit", arguments: { path: join(workspace, "b.md") } },
  ] } },
  { type: "message", id: "r1", parentId: "a1", timestamp, message: { role: "toolResult", toolCallId: "t-rec-a", toolName: "edit", isError: false, content: [{ type: "text", text: "ok" }] } },
  { type: "message", id: "r2", parentId: "r1", timestamp, message: { role: "toolResult", toolCallId: "t-rec-b", toolName: "edit", isError: false, content: [{ type: "text", text: "ok" }] } },
  { type: "message", id: "ans", parentId: "r2", timestamp, message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
].map(entry).join(""));
await writeFile(join(agent, `sessions/test/${SESSION2}.jsonl`), [
  { type: "session", version: 3, id: SESSION2, timestamp, cwd: workspace2 },
  { type: "message", id: "u1", parentId: null, timestamp, message: { role: "user", content: "second project" } },
  { type: "message", id: "ans", parentId: "u1", timestamp, message: { role: "assistant", content: [{ type: "text", text: "ok" }] } },
].map(entry).join(""));

// --- the dev server ----------------------------------------------------------------------
const probe = createServer();
probe.listen(0, "127.0.0.1");
await once(probe, "listening");
const port = probe.address().port;
await new Promise((resolve) => probe.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const env = createE2EServerEnv(process.env, agent, mode);
for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_DOWNLOAD_DIR", "APPDATA", "LOCALAPPDATA"]) {
  await mkdir(env[key], { recursive: true });
}
const serverLog = createWriteStream(join(out, `server-${BUNDLER}.log`));
let server;
let serverExited;
let serverLogText = "";
/** The identical command every time; its log is captured per process. */
function spawnDev() {
  serverLogText = "";
  const child = spawn(process.execPath, [join(root, "node_modules/next/dist/bin/next"), mode, ...bundlerArgs, "-H", "127.0.0.1", "-p", String(port)], {
    cwd: root, env, stdio: ["ignore", "pipe", "pipe"],
  });
  child.once("error", (error) => { serverLogText += `\n[spawn error] ${error.message}\n`; });
  const capture = (data) => { const text = String(data); serverLogText += text; serverLog.write(text); };
  child.stdout.on("data", capture);
  child.stderr.on("data", capture);
  return child;
}
server = spawnDev();
serverExited = once(server, "exit");
let browser;
const stats = {
  bundler: BUNDLER, runtime: mode, stage: STAGE, runId: RUN_ID, scenarios: {},
  samplesRequested: SAMPLES,
  warmSamplesRequested: WARM_SAMPLES,
  feedbackPolicy: "DOM insertion, following frame and long-task overlap are observed and reported; 100 ms is not a per-sample pass/fail gate",
  prewarm: "plain=dispatchEvent(click) without intent; pointer/keyboard/touch include their 250 ms intent delay except touch (touchStart to click)",
  settle: "600 ms network quiet + two animation frames + requestIdleCallback (1 s cap) + 300 ms; no chunk preload is counted as a plain sample",
};
const wants = (...stages) => STAGE === "all" || stages.includes(STAGE);
const RUN_COMPARE = wants("compare", "performance");
const RUN_PERFORMANCE = wants("performance");
const cdpSessions = new Map();
const runLog = join(out, `run-${BUNDLER}.log`);
const recordLog = (message) => {
  const line = `${new Date().toISOString()} ${message}`;
  console.log(line);
  return appendFile(runLog, `${line}\n`, "utf8");
};
const writeStats = async (event) => {
  await writeFile(join(out, `timings-${BUNDLER}.json`), JSON.stringify(stats, null, 2));
  await recordLog(`stage=${STAGE} run=${RUN_ID} ${event}`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const p95 = (values) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.max(0, Math.ceil(values.length * 0.95) - 1))];
const running = () => server.exitCode === null && server.signalCode === null;
/** Stops the server for sure (SIGTERM, then SIGKILL) and waits for it. */
async function stopServer() {
  if (!server || !running()) return;
  const exited = serverExited;
  server.kill("SIGTERM");
  const forceKill = setTimeout(() => { if (running()) server.kill("SIGKILL"); }, 10_000);
  await exited.catch(() => {});
  clearTimeout(forceKill);
}
const interrupt = () => {
  process.exitCode = 130;
  void stopServer();
  void browser?.close().catch(() => {});
  setTimeout(() => process.exit(130), 3_000).unref();
};
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);

/**
 * Boots `next dev` until it answers /api/sessions with a real 200 and keeps
 * running. Next 16.4.4's security upgrade recommendation is decided by the
 * dev server after it is already listening (it asks the registry first, with
 * a bounded wait) and stops the first invocation in an agent session; its own
 * message allows retrying the same command (a receipt in .next/cache holds
 * for five minutes). So: the identical command is respawned when — and only
 * when — the process stopped with that message, at most three times, and the
 * first 200 is trusted only after the process survived the window in which
 * that decision is made. A process that exits for any other reason fails at
 * once; no detection is disabled and nothing is faked.
 */
const NUDGE_STOP = /stopped to show the upgrade recommendation/;
const NUDGE_WINDOW_MS = 25_000;
async function bootDevServer() {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const deadline = Date.now() + 180_000;
    let answered = false;
    while (Date.now() < deadline) {
      if (!running()) break;
      const response = await fetch(`${origin}/api/sessions`, { signal: AbortSignal.timeout(5_000) }).catch(() => null);
      if (response?.ok) {
        await response.arrayBuffer().catch(() => {});
        answered = true;
        break;
      }
      await sleep(500);
    }
    if (answered) {
      // The upgrade decision is made after "Ready": hold until the server has
      // outlived that window, or stopped for the recommendation.
      const until = Date.now() + NUDGE_WINDOW_MS;
      while (running() && Date.now() < until) await sleep(500);
      if (running()) return { attempts: attempt, nudged: attempt > 1 };
    } else {
      assert.ok(!running(), `the dev server answered /api/sessions within 180 s (see server-${BUNDLER}.log)`);
    }
    const stoppedForTheNudge = NUDGE_STOP.test(serverLogText);
    assert.ok(stoppedForTheNudge, `the dev server exited before readiness (code ${server.exitCode}, signal ${server.signalCode}); see server-${BUNDLER}.log`);
    console.log(`next dev stopped to show its upgrade recommendation (invocation ${attempt}): retrying the identical command, as its message allows`);
    server = spawnDev();
    serverExited = once(server, "exit");
  }
  throw new Error("next dev stopped for its upgrade recommendation three times; the same-command retry was not accepted");
}

/** The page's own probe: when the row was pointed at, touched or focused, clicked, and when feedback and readable content appeared. */
const PROBE_INIT = () => {
  const probe = { intentAt: null, clickAt: null, feedbackAt: null, feedbackBy: null, feedbackFrameAt: null, contentAt: null, moduleSkeletonAt: null, longTaskEntries: [] };
  window.__loadingProbe = probe;
  // Keep every long task so overlap can be reported separately for DOM
  // feedback, its following frame and readable content; no task is dropped
  // merely because it began before the click.
  try {
    new PerformanceObserver((list) => {
      if (probe.clickAt === null || probe.contentAt !== null) return;
      for (const entry of list.getEntries()) probe.longTaskEntries.push({ startAt: entry.startTime, durationMs: entry.duration });
    }).observe({ type: "longtask", buffered: false });
  } catch { /* no longtask timeline in this runtime */ }
  const onRow = (event) => Boolean(event.target?.closest?.(".turn-files-row"));
  const FEEDBACK_SELECTORS = [".file-viewer-module-loading", ".file-viewer-shell", ".file-viewer-loading", ".file-change-loading", ".file-change-highlighter", "diffs-container"];
  const feedback = () => FEEDBACK_SELECTORS.find((selector) => document.querySelector(selector)) ?? null;
  const content = () => (document.querySelector("diffs-container")?.shadowRoot?.querySelectorAll('[data-content] [data-line-type="change-addition"], [data-content] [data-line-type="change-deletion"]').length ?? 0) > 0;
  document.addEventListener("pointerenter", (event) => { if (probe.intentAt === null && onRow(event)) probe.intentAt = performance.now(); }, true);
  document.addEventListener("touchstart", (event) => { if (probe.intentAt === null && onRow(event)) probe.intentAt = performance.now(); }, true);
  document.addEventListener("focusin", (event) => { if (probe.intentAt === null && onRow(event)) probe.intentAt = performance.now(); }, true);
  document.addEventListener("click", (event) => {
    if (!onRow(event) || probe.clickAt !== null) return;
    probe.clickAt = performance.now();
    let observer;
    const check = () => {
      if (probe.feedbackAt === null) {
        const by = feedback();
        if (by) {
          probe.feedbackAt = performance.now();
          probe.feedbackBy = by;
          // The next frame is the first opportunity the reader has to see the
          // inserted feedback. It is reported separately from DOM insertion;
          // long-task overlap up to this point is not hidden.
          requestAnimationFrame(() => { probe.feedbackFrameAt = performance.now(); });
        }
      }
      if (probe.moduleSkeletonAt === null && document.querySelector(".file-viewer-module-loading")) probe.moduleSkeletonAt = performance.now();
      if (probe.contentAt === null && content()) probe.contentAt = performance.now();
      if (probe.contentAt !== null) observer?.disconnect();
      return probe.contentAt !== null;
    };
    observer = new MutationObserver(check);
    observer.observe(document.documentElement, { childList: true, subtree: true });
    const poll = () => {
      if (check()) return;
      requestAnimationFrame(poll);
    };
    requestAnimationFrame(poll);
  }, true);
};

/** A network recorder on one page: requests with timestamps, priorities, and which are still open. */
async function trackNetwork(page) {
  const cdp = await (async () => {
    if (!cdpSessions.has(page)) {
      const session = await page.context().newCDPSession(page);
      await session.send("Network.enable");
      cdpSessions.set(page, session);
    }
    return cdpSessions.get(page);
  })();
  const requests = new Map();
  const order = [];
  cdp.on("Network.requestWillBeSent", (params) => {
    const url = new URL(params.request.url);
    if (url.origin !== origin) return;
    if (requests.has(params.requestId)) return;
    requests.set(params.requestId, { url: params.request.url, path: url.pathname + url.search, start: params.timestamp, seenAt: Date.now(), type: params.type, priority: params.request.initialPriority ?? params.resourcePriority ?? null, response: null, finished: false });
    order.push(params.requestId);
  });
  cdp.on("Network.responseReceived", (params) => {
    const request = requests.get(params.requestId);
    if (!request) return;
    request.response = { status: params.response.status, ts: params.timestamp, priority: params.response.priority ?? request.priority, mimeType: params.response.mimeType, timing: params.response.timing };
  });
  cdp.on("Network.loadingFinished", (params) => {
    const request = requests.get(params.requestId);
    if (request) { request.finished = true; request.finishedAt = params.timestamp; request.encodedBytes = params.encodedDataLength; }
  });
  cdp.on("Network.loadingFailed", (params) => {
    const request = requests.get(params.requestId);
    if (request) { request.finished = true; request.failed = true; request.errorText = params.errorText; }
  });
  return {
    cdp,
    entries: () => order.map((id) => requests.get(id)).filter(Boolean),
    paths: () => order.map((id) => requests.get(id)?.path).filter(Boolean),
  };
}

// The heavy lazy libraries: matched on dev chunk URLs of both bundlers
// (turbopack names the modules, webpack dev names the entry file).
const HEAVY_LIB_URL = /pierre|shiki|@shikijs|FileChangeDiffImpl/i;
const VIEWER_CHUNK_URL = /_next\/static\/chunks\/.*FileViewer/i;

/** The heavy chain requested after a moment, split into browser queue, request, response and transfer phases. */
const chainAfter = (net, sinceMs, predicate = (path) => HEAVY_LIB_URL.test(path)) => net.entries().filter((request) => predicate(request.path) && request.seenAt >= sinceMs).map((request) => {
  const timing = request.response?.timing;
  const phaseMs = (milliseconds) => Number.isFinite(milliseconds) && milliseconds >= 0 ? Number(milliseconds.toFixed(1)) : null;
  return {
    path: request.path.replace(/^\/_next\/static\/chunks\//, "").slice(0, 110),
    priority: request.priority,
    responsePriority: request.response?.priority ?? null,
    askedAfterMs: request.seenAt - sinceMs,
    // responseReceived is first-byte time, not the end of the browser queue.
    // CDP's timing.requestTime is the actual start of the network request.
    // CDP's other timing fields are already milliseconds relative to requestTime.
    queueMs: timing ? Number(((timing.requestTime - request.start) * 1000).toFixed(1)) : null,
    sendStartMs: phaseMs(timing?.sendStart),
    sendEndMs: phaseMs(timing?.sendEnd),
    receiveHeadersStartMs: phaseMs(timing?.receiveHeadersStart),
    receiveHeadersEndMs: phaseMs(timing?.receiveHeadersEnd),
    ttfbMs: phaseMs(timing?.receiveHeadersStart),
    transferMs: request.finishedAt && timing ? Number(((request.finishedAt - request.start) * 1000 - timing.receiveHeadersEnd).toFixed(1)) : null,
    totalMs: request.finishedAt ? Number(((request.finishedAt - request.start) * 1000).toFixed(1)) : null,
    encodedBytes: request.encodedBytes ?? null,
    status: request.response?.status ?? null,
    failed: Boolean(request.failed),
    errorText: request.errorText ?? null,
  };
});

const allChunksAfter = (net, sinceMs) => chainAfter(net, sinceMs, (path) => path.startsWith("/_next/static/chunks/"));

/**
 * Opens a change from its card row and times, from the click itself, (a) the
 * first feedback the page shows and (b) changed lines being readable. The
 * trigger says where the intent came from: `click` is a plain click with no
 * pointer, focus or touch before it (the worst case), `pointer` hovers the
 * row first, `keyboard` focuses it and presses Enter, `touch` taps it.
 */
async function measureOpen(page, { name, file = join(workspace, "a.ts"), trigger = "click" }) {
  let reloadRecoveries = 0;
  for (;;) {
    const row = page.locator(".turn-files-row").filter({ has: page.locator(".turn-files-name", { hasText: file.split("/").pop() }) }).first();
    await row.waitFor({ timeout: 30_000 });
    // Reset the probe in place: its listeners write into the object they closed over.
    await page.evaluate(() => { Object.assign(window.__loadingProbe, { intentAt: null, clickAt: null, feedbackAt: null, feedbackBy: null, feedbackFrameAt: null, contentAt: null, moduleSkeletonAt: null, longTaskEntries: [] }); });
    const startedAt = Date.now();
    let didReload = false;
    let resolveReload;
    const reloadPromise = new Promise((resolve) => { resolveReload = resolve; });
    const onNavigation = (frame) => {
      if (frame !== page.mainFrame()) return;
      didReload = true;
      resolveReload();
    };
    page.on("framenavigated", onNavigation);
    try {
      if (trigger === "pointer") {
        await row.hover();
        await sleep(250);
        await row.click();
      } else if (trigger === "keyboard") {
        await row.focus();
        await sleep(250);
        await page.keyboard.press("Enter");
      } else if (trigger === "touch") {
        const box = await row.boundingBox();
        const cdp = cdpSessions.get(page);
        await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
        const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      } else {
        await row.dispatchEvent("click");
      }
      const contentDone = page.waitForFunction(() => window.__loadingProbe?.contentAt !== null && window.__loadingProbe?.contentAt !== undefined && window.__loadingProbe?.feedbackFrameAt !== null && window.__loadingProbe?.feedbackFrameAt !== undefined, null, { timeout: 120_000 }).then(
        () => ({ done: true }),
        (error) => ({ done: false, error }),
      );
      const outcome = await Promise.race([contentDone, reloadPromise.then(() => ({ reload: true }))]);
      if (!outcome.done && !didReload) throw outcome.error;
    } catch (error) {
      if (!didReload) throw error;
    } finally {
      page.off("framenavigated", onNavigation);
    }
    if (didReload) {
      reloadRecoveries += 1;
      assert.ok(reloadRecoveries <= 2, `${name}: more than two full reloads interrupted the measurement`);
      await recordLog(`${name}: full reload invalidated the attempt; restarting the same trigger after the app settles`);
      await page.waitForLoadState("domcontentloaded");
      await row.waitFor({ timeout: 30_000 });
      const later = page.getByRole("button", { name: "稍后" });
      if (await later.count()) await later.first().click().catch(() => {});
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await sleep(500);
      continue;
    }
    const probe = await page.evaluate(() => ({ ...window.__loadingProbe }));
    assert.ok(probe.clickAt !== null, `${name}: the row's click reached the page`);
    assert.ok(probe.feedbackAt !== null && probe.feedbackFrameAt !== null, `${name}: no feedback appeared after the click`);
    const overlapUntil = (until) => probe.longTaskEntries.reduce((sum, entry) => sum + Math.max(0, Math.min(entry.startAt + entry.durationMs, until) - Math.max(entry.startAt, probe.clickAt)), 0);
    return {
      feedbackMs: Number((probe.feedbackAt - probe.clickAt).toFixed(1)),
      feedbackFrameMs: Number((probe.feedbackFrameAt - probe.clickAt).toFixed(1)),
      feedbackBy: probe.feedbackBy,
      contentMs: Number((probe.contentAt - probe.clickAt).toFixed(1)),
      intentBeforeClickMs: probe.intentAt !== null ? Number((probe.clickAt - probe.intentAt).toFixed(1)) : null,
      longTasksMs: Number(overlapUntil(probe.contentAt).toFixed(1)),
      longTasksBeforeFeedbackFrameMs: Number(overlapUntil(probe.feedbackFrameAt).toFixed(1)),
      longTaskEntries: probe.longTaskEntries.map((entry) => ({ startAfterClickMs: Number((entry.startAt - probe.clickAt).toFixed(1)), durationMs: Number(entry.durationMs.toFixed(1)) })),
      moduleSkeletonSeen: probe.moduleSkeletonAt !== null,
      moduleSkeletonMs: probe.moduleSkeletonAt !== null ? Number((probe.contentAt - probe.moduleSkeletonAt).toFixed(1)) : null,
      reloadRecoveries,
      startedAt,
    };
  }
}

function assertFeedback(sample, name) {
  assert.ok(sample.feedbackBy, `${name}: no feedback appeared after the click`);
  assert.ok(Number.isFinite(sample.feedbackFrameMs) && sample.feedbackFrameMs >= 0, `${name}: feedback's following frame was not recorded`);
}

/** Every page this script opened, for the failure screenshot. */
const openedPages = [];
async function openMeasurePage(theme = "light", { width = 1280, height = 900 } = {}) {
  const page = await browser.newPage();
  openedPages.push(page);
  await page.setViewportSize({ width, height });
  await page.addInitScript((value) => {
    localStorage.setItem("pi-locale", "zh-CN");
    localStorage.setItem("pi-theme", value);
  }, theme);
  await page.addInitScript(PROBE_INIT);
  return page;
}

const marks = (page) => page.evaluate(() => performance.getEntriesByType("mark").filter((mark) => mark.name.startsWith("pi-web:")).map((mark) => ({ name: mark.name, at: Number(mark.startTime.toFixed(1)) })));

const openEventStreams = (net) => net.entries().filter((request) => request.path.includes("/events") && request.response && !request.finished).map((request) => request.path);
const DISK_REQUESTS = /\/api\/files\/.*(?:type=read|type=watch)|\/api\/git\/diff\?/;

try {
  const boot = await bootDevServer();
  stats.boot = boot;
  await recordLog(`stage boot bundler=${BUNDLER} attempts=${boot.attempts}`);
  // Ready, then hot: the page and the APIs the flow uses are compiled before
  // any measurement — a measurement never mixes dev compilation of the shell.
  // Dev startup can briefly close sockets (the first compile); every warm-up
  // request retries until the server holds.
  const retryingFetch = async (path, { attempts = 30 } = {}) => {
    for (let i = 0; ; i++) {
      try {
        return await fetch(`${origin}${path}`);
      } catch (error) {
        if (i >= attempts) throw error;
        await sleep(500);
      }
    }
  };
  {
    const page = await retryingFetch(`/?session=${SESSION}`);
    assert.equal(page.status, 200, "the app page compiled");
    for (const path of [`/api/sessions/${SESSION}/context`, `/api/sessions/${SESSION}/file-changes`]) {
      const response = await retryingFetch(path);
      assert.equal(response.status, 200, path);
    }
    const detail = await retryingFetch(`/api/sessions/${SESSION}/file-changes/detail?anchor=u1&path=${encodeURIComponent(join(workspace, "a.ts"))}`);
    assert.ok(detail.ok, "the detail route answered");
    const body = await detail.json();
    assert.ok(body.fileDiff || body.patch, "the detail carries a diff the viewer can render");
  }

  browser = await launchFixtureBrowser();
  const pageErrors = [];
  browser.on("page", (page) => page.on("pageerror", (error) => pageErrors.push(error.message)));

  /** The page's first-run dialogs (a fresh profile has no provider yet) are put aside, as a reader would. */
  const dismissFirstRunDialogs = async (page) => {
    const later = page.getByRole("button", { name: "稍后" });
    if (await later.count()) await later.first().click().catch(() => {});
  };
  /** Waits until the page has stopped loading things: no new request for 600 ms (the event streams stay open by design). */
  const settlePage = async (page, net) => {
    await dismissFirstRunDialogs(page);
    let last = net.entries().length;
    for (let i = 0; i < 120; i++) {
      await sleep(600);
      const now = net.entries().length;
      if (now === last) break;
      last = now;
    }
    // Network quiet is not main-thread quiet: the previous page's lazy
    // evaluation can still be running. Start from two painted frames and an
    // idle callback so a click does not inherit that page's startup work.
    await page.evaluate(() => new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    }));
    await page.evaluate(() => new Promise((resolve) => {
      if (typeof requestIdleCallback === "function") requestIdleCallback(() => resolve(), { timeout: 1_000 });
      else setTimeout(resolve, 0);
    }));
    await sleep(300);
  };
  const openColdPage = async (options) => {
    const page = await openMeasurePage(options?.theme ?? "light", options ?? {});
    const net = await trackNetwork(page);
    // An empty HTTP cache: the chunks are fetched again, the service is warm.
    await net.cdp.send("Network.clearBrowserCache");
    await page.goto(`${origin}/?session=${SESSION}`, { waitUntil: "domcontentloaded" });
    await page.locator(".turn-files-card").waitFor({ timeout: 60_000 });
    await settlePage(page, net);
    return { page, net };
  };
  const assertNoHeavyBefore = (net, name) => {
    if (mode === "start") return; // Production chunk names are numeric; base/current graph checks carry this proof.
    assert.deepEqual(
      net.paths().filter((path) => HEAVY_LIB_URL.test(path)),
      [],
      `${name}: no diff/trees/highlighter library before a change is opened`,
    );
  };

  // ---- 1. cold: the service compiles the lazy chunks while the reader waits -------
  if (RUN_COMPARE) {
    const { page, net } = await openColdPage();
    assertNoHeavyBefore(net, "cold");
    const cold = await measureOpen(page, { name: "cold" });
    assertFeedback(cold, "cold");
    const chain = chainAfter(net, cold.startedAt);
    stats.scenarios.cold = { ...cold, heavyRequests: chain.length, slowestQueueMs: Math.max(0, ...chain.map((request) => request.queueMs ?? 0)), slowestStaticChunkQueueMs: Math.max(0, ...allChunksAfter(net, cold.startedAt).map((request) => request.queueMs ?? 0)), priorities: [...new Set(chain.map((request) => request.priority))], chain, allChunks: allChunksAfter(net, cold.startedAt), marks: await marks(page) };
    await writeStats(`sample cold feedback=${cold.feedbackMs}/${cold.feedbackFrameMs}ms content=${cold.contentMs}ms heavy=${chain.length} slowestQueue=${stats.scenarios.cold.slowestQueueMs}ms`);
    // The change view's request diet: history only. While the change is shown,
    // the disk is not read, the HEAD diff is not asked, and no watch is opened.
    assert.deepEqual(net.paths().filter((path) => DISK_REQUESTS.test(path)), [], "cold: the change view asked for nothing from the disk, HEAD or the watcher");
    await page.screenshot({ path: join(out, `cold-${BUNDLER}.png`) });
    await page.close();
  }

  // ---- 2. warm service, empty browser cache: the numbers the targets are about -----
  if (RUN_COMPARE) {
    const samples = [];
    const warmSamples = [];
    stats.scenarios.warmColdBrowser = { samples: warmSamples };
    let lastNet;
    let lastPage;
    for (let i = 0; i < WARM_SAMPLES; i++) {
      const { page, net } = await openColdPage();
      assertNoHeavyBefore(net, "warm service / empty cache");
      const file = i % 2 === 0 ? join(workspace, "a.ts") : join(workspace, "b.md");
      const sample = await measureOpen(page, { name: `warm-cold-browser-${i}`, file });
      const chain = chainAfter(net, sample.startedAt);
      const measured = { ...sample, heavyRequests: chain.length, slowestQueueMs: Math.max(0, ...chain.map((request) => request.queueMs ?? 0)), slowestStaticChunkQueueMs: Math.max(0, ...allChunksAfter(net, sample.startedAt).map((request) => request.queueMs ?? 0)), chain, allChunks: allChunksAfter(net, sample.startedAt), eventStreams: openEventStreams(net), marks: await marks(page), openRequestsAtClick: net.entries().filter((request) => !request.finished && request.seenAt < sample.startedAt).map((request) => request.path) };
      // Written before any assertion: the sample is evidence either way.
      warmSamples.push(measured);
      await writeStats(`sample warm-cold-browser-${i} feedback=${sample.feedbackMs}/${sample.feedbackFrameMs}ms content=${sample.contentMs}ms heavy=${chain.length} slowestQueue=${measured.slowestQueueMs}ms streams=${measured.eventStreams.length}`);
      samples.push(measured);
      assertFeedback(sample, `sample ${i}`);
      assert.deepEqual(net.paths().filter((path) => DISK_REQUESTS.test(path)), [], `sample ${i}: the change view asked for nothing from the disk, HEAD or the watcher`);
      assert.ok(net.paths().some((path) => path.includes("/file-changes/detail")), `sample ${i}: the turn's detail was requested`);
      lastNet = net;
      lastPage = page;
      if (i < 2) await page.close();
    }
    // The SSE streams are still open while all of this loaded.
    assert.ok(samples.every((sample) => sample.eventStreams.length >= 2), `the page holds its event streams open (${samples.map((sample) => sample.eventStreams.length).join("/")})`);
    // No segment of the diff chain may sit in the browser's scheduler for
    // seconds: the 15 s parking of the baseline is what the priority removes.
    // The priority is webpack's knob; Turbopack's chunk loader has none, so
    // under Turbopack the wait is measured and reported, not asserted.
    const parked = samples.flatMap((sample) => sample.chain.filter((request) => (request.queueMs ?? 0) > 3_000));
    const parkedPaths = [...new Set(parked.map((request) => request.path))];
    if (BUNDLER === "webpack") assert.deepEqual(parkedPaths, [], `no diff-chain request waited over 3 s for its response (${BUNDLER})`);
    const content = samples.map((sample) => sample.contentMs);
    assert.ok(median(content) < 3_000, `warm-service/empty-browser content is inside the 3 s target (median ${median(content).toFixed(0)} ms)`);
    Object.assign(stats.scenarios.warmColdBrowser, {
      samplesMs: content,
      medianMs: Number(median(content).toFixed(1)),
      p95Ms: Number(p95(content).toFixed(1)),
      maxMs: Number(Math.max(...content).toFixed(1)),
      feedbackMs: samples.map((sample) => sample.feedbackMs),
      feedbackBy: samples.map((sample) => sample.feedbackBy),
      slowestQueueMs: Math.max(...samples.map((sample) => sample.slowestQueueMs)),
      slowestStaticChunkQueueMs: Math.max(...samples.map((sample) => sample.slowestStaticChunkQueueMs)),
      parkedOver3s: parkedPaths,
      priorities: [...new Set(samples.flatMap((sample) => sample.chain.map((request) => request.priority)))],
    });
    await lastPage.screenshot({ path: join(out, `warm-cold-browser-${BUNDLER}.png`) });

    if (RUN_PERFORMANCE) {
    // ---- 3. repeat opens (hot) --------------------------------------------------
    const samplesHot = [];
    stats.scenarios.repeat = { samples: samplesHot };
    for (let i = 0; i < SAMPLES; i++) {
      const file = i % 2 === 0 ? join(workspace, "a.ts") : join(workspace, "b.md");
      const sample = await measureOpen(lastPage, { name: `repeat-${i}`, file });
      samplesHot.push(sample);
      await writeStats(`sample repeat-${i} feedback=${sample.feedbackMs}/${sample.feedbackFrameMs}ms content=${sample.contentMs}ms skeleton=${sample.moduleSkeletonSeen ? `${sample.moduleSkeletonMs}ms` : "none"}`);
      assert.ok(sample.contentMs < 30_000, `repeat ${i}: the diff rendered (${file})`);
    }
    const hot = samplesHot.map((sample) => sample.contentMs);
    stats.scenarios.repeat = {
      samples: samplesHot,
      samplesMs: hot,
      medianMs: Number(median(hot).toFixed(1)),
      p95Ms: Number(p95(hot).toFixed(1)),
      maxMs: Number(Math.max(...hot).toFixed(1)),
      count: hot.length,
    };
    assert.ok(median(hot) < 500, `repeat opens are inside 500 ms (median ${median(hot).toFixed(0)} ms)`);

    // ---- 4. rapid switching: the last file opened is the one shown ----------------
    {
      const rows = lastPage.locator(".turn-files-row");
      const a = rows.filter({ has: lastPage.locator(".turn-files-name", { hasText: "a.ts" }) });
      const b = rows.filter({ has: lastPage.locator(".turn-files-name", { hasText: "b.md" }) });
      const order = [a, b, a, b];
      for (const row of order) {
        await row.dispatchEvent("click");
        await sleep(60);
      }
      // The shown header names the file of the change on screen, and the
      // diff's changed lines are b.md's.
      await lastPage.waitForFunction(() => (document.querySelector("diffs-container")?.shadowRoot?.querySelectorAll('[data-content] [data-line-type="change-addition"], [data-content] [data-line-type="change-deletion"]').length ?? 0) > 0, null, { timeout: 30_000 });
      await sleep(400);
      const shown = await lastPage.evaluate(() => ({
        path: document.querySelector(".file-viewer-path")?.textContent ?? "",
        text: document.querySelector("diffs-container")?.shadowRoot?.textContent ?? "",
      }));
      assert.ok(shown.path.includes("b.md"), `after rapid switching the viewer names b.md (names "${shown.path}")`);
      assert.ok(shown.text.includes("BETA") && shown.text.includes("gamma"), "after rapid switching the diff is b.md's change");
      assert.ok(!shown.text.includes("THREE"), "after rapid switching nothing of a.ts remains on screen");
      stats.scenarios.rapidSwitch = { shownPath: shown.path };
    }

    // Re-activating the same intent must not cancel or stall the last click:
    // two a.ts activations are followed immediately by b.md.
    {
      const rows = lastPage.locator(".turn-files-row");
      const a = rows.filter({ has: lastPage.locator(".turn-files-name", { hasText: "a.ts" }) });
      const b = rows.filter({ has: lastPage.locator(".turn-files-name", { hasText: "b.md" }) });
      await a.dispatchEvent("click");
      await a.dispatchEvent("click");
      await b.dispatchEvent("click");
      await lastPage.waitForFunction(() => (document.querySelector("diffs-container")?.shadowRoot?.querySelectorAll('[data-content] [data-line-type="change-addition"], [data-content] [data-line-type="change-deletion"]').length ?? 0) > 0, null, { timeout: 30_000 });
      await sleep(400);
      const shown = await lastPage.evaluate(() => ({
        path: document.querySelector(".file-viewer-path")?.textContent ?? "",
        text: document.querySelector("diffs-container")?.shadowRoot?.textContent ?? "",
      }));
      assert.ok(shown.path.includes("b.md"), `after same-intent re-activation the final b.md intent wins (names "${shown.path}")`);
      assert.ok(shown.text.includes("BETA") && shown.text.includes("gamma"), "the final b.md change is shown");
      assert.ok(!shown.text.includes("THREE"), "the superseded a.ts intent is not shown");
      stats.scenarios.sameIntent = { sameFileClicks: 2, finalPath: shown.path };
    }

    // ---- 5. mode switches: history asks for nothing; a disk view asks for its own ----
    {
      const beforeSource = lastNet.paths().length;
      await lastPage.locator(".file-viewer-controls button", { hasText: "源码" }).click();
      await lastPage.waitForFunction(() => Boolean(document.querySelector(".file-viewer-content")?.textContent?.trim()), null, { timeout: 20_000 });
      const sourceRequests = lastNet.paths().slice(beforeSource);
      assert.ok(sourceRequests.some((path) => /\/api\/files\/.*type=read/.test(path)), "entering Source reads the file");
      assert.ok(sourceRequests.some((path) => /\/api\/git\/diff\?/.test(path) || path.includes("type=watch")), "entering a disk view asks for its own data (HEAD diff or watch)");
      await lastPage.locator(".file-viewer-controls button", { hasText: "本轮修改" }).click();
      await lastPage.locator("diffs-container").waitFor({ timeout: 20_000 });
      const backRequests = lastNet.paths().slice(beforeSource + sourceRequests.length);
      assert.deepEqual(backRequests.filter((path) => DISK_REQUESTS.test(path)), [], "returning to the change view asks for nothing from the disk");
      // Back on the change: the cached detail made no request either.
      assert.deepEqual(backRequests.filter((path) => path.includes("/file-changes/detail")), [], "the return to the change was served from the detail cache");
      // HEAD (Diff) and back to the change: a disk view asks for its own data
      // again, and the history is served from the cache once more.
      const headDiffResponse = lastPage.waitForResponse((response) => /\/api\/git\/diff\?/.test(response.url()), { timeout: 20_000 });
      await lastPage.locator(".file-viewer-controls button", { hasText: "差异" }).first().click();
      await headDiffResponse;
      await lastPage.locator(".file-viewer-controls button", { hasText: "差异" }).first().and(lastPage.locator('[aria-pressed="true"]')).waitFor({ timeout: 10_000 });
      const beforeBack = lastNet.paths().length;
      await lastPage.locator(".file-viewer-controls button", { hasText: "本轮修改" }).first().click();
      await lastPage.locator(".file-viewer-controls button", { hasText: "本轮修改" }).first().and(lastPage.locator('[aria-pressed="true"]')).waitFor({ timeout: 10_000 });
      await sleep(500);
      const headRequests = lastNet.paths().slice(beforeSource + sourceRequests.length + backRequests.length, beforeBack);
      assert.ok(headRequests.some((path) => /\/api\/git\/diff\?/.test(path)), "the HEAD view asked for the HEAD comparison");
      const backAgain = lastNet.paths().slice(beforeBack);
      assert.deepEqual(backAgain.filter((path) => DISK_REQUESTS.test(path) || path.includes("/file-changes/detail")), [], "back on the change again: nothing from the disk, and the cached detail made no request");
      stats.scenarios.modeSwitches = { sourceRequests, backRequests, headRequests, backAgain };
    }
    }
    await lastPage.close();
  }

  // ---- 6. the intent prewarm: pointer, keyboard and touch, each on an empty cache -----
  if (wants("intent")) {
    const intents = [];
    stats.scenarios.intent = intents;
    for (const trigger of ["pointer", "keyboard", "touch"]) {
      const { page, net } = await openColdPage();
      assertNoHeavyBefore(net, `intent ${trigger}`);
      const sample = await measureOpen(page, { name: `intent-${trigger}`, trigger });
      // The chain began at the intent, not at the click: the first heavy
      // request was seen within a few ms of it (touch: its click follows at once).
      const firstHeavy = net.entries().find((request) => HEAVY_LIB_URL.test(request.path));
      const chain = chainAfter(net, sample.startedAt);
      const measured = { trigger, ...sample, firstHeavyRequestMs: firstHeavy ? firstHeavy.seenAt - sample.startedAt : null, heavyRequests: chain.length, slowestQueueMs: Math.max(0, ...chain.map((request) => request.queueMs ?? 0)), chain };
      intents.push(measured);
      await writeStats(`sample intent-${trigger} feedback=${sample.feedbackMs}/${sample.feedbackFrameMs}ms content=${sample.contentMs}ms heavy=${chain.length} slowestQueue=${measured.slowestQueueMs}ms`);
      assertFeedback(sample, trigger);
      if (trigger !== "touch") assert.ok(sample.intentBeforeClickMs !== null && sample.intentBeforeClickMs > 100, `${trigger}: the intent reached the page before the click`);
      assert.ok(firstHeavy, `${trigger}: the heavy chain was requested`);
      await page.close();
    }
  }

  // ---- 7. a failed chunk is said in place and recovers by its retry ------------------
  if (wants("chunk")) {
    const page = await openMeasurePage();
    const net = await trackNetwork(page);
    // Install the refusal before navigation: Next may prefetch this chunk
    // while the card renders. Starting to abort only at the click would leave
    // a cached successful prefetch and test nothing (the viewer just opens).
    let failViewerChunk = true;
    const viewerChunkRequests = [];
    await page.route(/\/_next\/static\/chunks\//, async (route) => {
      const url = route.request().url();
      if (!VIEWER_CHUNK_URL.test(url)) return route.continue();
      viewerChunkRequests.push({ url, at: Date.now() });
      if (failViewerChunk) return route.abort("failed");
      return route.continue();
    });
    await page.goto(`${origin}/?session=${SESSION}`, { waitUntil: "domcontentloaded" });
    await page.locator(".turn-files-card").waitFor({ timeout: 60_000 });
    await dismissFirstRunDialogs(page);
    const row = page.locator(".turn-files-row").filter({ has: page.locator(".turn-files-name", { hasText: "a.ts" }) });
    await row.dispatchEvent("click");
    stats.scenarios.chunkFailure = { phase: "waiting-for-failure", chunkRequests: viewerChunkRequests, viewerRequests: net.paths().filter((path) => VIEWER_CHUNK_URL.test(path)), chunkPaths: net.paths().filter((path) => path.startsWith("/_next/static/chunks/")) };
    await writeStats("stage chunk-failure waiting-for-local-retry");
    // The failure is the panel's own, with a retry; the app stays up.
    const failure = page.locator(".lazy-module-failed").first();
    await failure.waitFor({ timeout: 30_000 }).catch(async (error) => {
      stats.scenarios.chunkFailure = {
        ...stats.scenarios.chunkFailure,
        chunkRequests: viewerChunkRequests,
        viewerRequests: net.paths().filter((path) => VIEWER_CHUNK_URL.test(path)),
        chunkPaths: net.paths().filter((path) => path.startsWith("/_next/static/chunks/")),
        panelText: await page.locator("#file-panel").innerText().catch(() => ""),
      };
      await writeStats("stage chunk-failure no-local-retry");
      throw error;
    });
    assert.ok(viewerChunkRequests.length >= 1, "the viewer's chunk was requested at least once");
    assert.ok(await page.locator(".turn-files-card").count() > 0, "the chat stays rendered while the panel's chunk failed");
    const text = await failure.textContent();
    assert.match(text, /无法加载/, "the failure is said in the reader's language");
    failViewerChunk = false;
    const before = viewerChunkRequests.length;
    await failure.getByRole("button", { name: "重试" }).click();
    await page.locator("diffs-container").waitFor({ timeout: 60_000 });
    await page.waitForFunction(() => (document.querySelector("diffs-container")?.shadowRoot?.querySelectorAll('[data-content] [data-line-type]').length ?? 0) > 0, null, { timeout: 30_000 });
    assert.equal(viewerChunkRequests.length - before, 1, "the retry requested the chunk exactly once");
    assert.equal(await page.locator(".lazy-module-failed").count(), 0, "the failure notice left with the retry");
    stats.scenarios.chunkFailure = { phase: "recovered", chunkRequests: viewerChunkRequests, viewerRequests: net.paths().filter((path) => VIEWER_CHUNK_URL.test(path)), recovered: true };
    await writeStats("stage chunk-failure recovered");
    await page.close();

    // The viewer module can be ready while FileChangeDiffImpl is still in
    // transit. The detail must not leave a blank diff host: the same-size
    // local loading box stays until the implementation really renders.
    const delayedPage = await openMeasurePage();
    let releaseDiffChunk = () => {};
    const diffChunkGate = new Promise((resolve) => { releaseDiffChunk = resolve; });
    let delayedDiffRequests = 0;
    await delayedPage.route(/FileChangeDiffImpl/, async (route) => {
      delayedDiffRequests += 1;
      await diffChunkGate;
      await route.continue();
    });
    await delayedPage.goto(`${origin}/?session=${SESSION}`, { waitUntil: "domcontentloaded" });
    await delayedPage.locator(".turn-files-card").waitFor({ timeout: 60_000 });
    await dismissFirstRunDialogs(delayedPage);
    await delayedPage.locator(".turn-files-row").filter({ has: delayedPage.locator(".turn-files-name", { hasText: "a.ts" }) }).dispatchEvent("click");
    const moduleLoading = delayedPage.locator(".file-change-highlighter.is-loading");
    await moduleLoading.waitFor({ state: "visible", timeout: 30_000 });
    assert.match(await moduleLoading.innerText(), /正在加载差异视图/);
    assert.equal(await delayedPage.locator("diffs-container").count(), 0, "no empty library container is mounted before the implementation");
    assert.equal(await delayedPage.locator(".lazy-module-failed").count(), 0);
    assert.equal(delayedDiffRequests, 1, "the delayed implementation chunk was requested once");
    releaseDiffChunk();
    await delayedPage.waitForFunction(() => (document.querySelector("diffs-container")?.shadowRoot?.querySelectorAll('[data-content] [data-line-type]').length ?? 0) > 0, null, { timeout: 30_000 });
    assert.equal(await moduleLoading.count(), 0, "the local loading box left after the implementation rendered");
    stats.scenarios.chunkFailure = { ...stats.scenarios.chunkFailure, diffModuleLoadingWasVisible: true, delayedDiffRequests };
    await writeStats("stage chunk-failure delayed DiffImpl kept local loading until ready");
    await delayedPage.close();
  }

  // ---- 8. the explorer's loading states -------------------------------------------
  if (wants("explorer")) {
    const page = await openMeasurePage();
    const net = await trackNetwork(page);
    await page.goto(`${origin}/?session=${SESSION}`, { waitUntil: "domcontentloaded" });
    await page.locator(".turn-files-card").waitFor({ timeout: 60_000 });
    await dismissFirstRunDialogs(page);
    // The file panel opens: the light explorer is part of the app, so the panel
    // answers at once — a skeleton for the listing, never a blank wait for a
    // module, and never "no files" before the answer (StrictMode included:
    // dev React double-runs the effect, the second run used to clear loading).
    await page.locator(".main-file-toggle").click();
    await page.waitForFunction(() => [...document.querySelectorAll("#file-tree-panel *")].some((node) => (node.textContent ?? "") === "a.ts") || document.querySelector("#file-tree-panel .file-tree-loading") !== null, null, { timeout: 20_000 });
    assert.deepEqual(net.paths().filter((path) => /pierre|shiki/i.test(path)), [], "the directory listing loaded nothing Pierre-backed");

    // A delayed listing after a cwd switch: the old project's files must not
    // flash, "no files" must not appear, and no click may be needed to wake it.
    // Keep the listing pending until the panel has been reopened. Selecting
    // another project normally clears file tabs and closes the right panel;
    // assertions against hidden DOM alone are not enough to exercise loading.
    let releaseListing = () => {};
    const listingGate = new Promise((resolve) => { releaseListing = resolve; });
    await page.route(/\/api\/files\/.*type=list/, async (route) => {
      await listingGate;
      await route.continue();
    });
    await page.locator(".session-item").filter({ hasText: "second project" }).first().click();
    await page.waitForFunction((session) => new URLSearchParams(location.search).get("session") === session, SESSION2, { timeout: 10_000 });
    const secondProject = page.locator(".session-item").filter({ hasText: "second project" }).first();
    assert.equal(await secondProject.getAttribute("aria-selected"), "true", "the second project is the selected session");
    await page.waitForFunction(() => document.querySelector(".app-topbar")?.textContent?.includes("workspace-2"), null, { timeout: 10_000 });
    await page.waitForFunction(() => document.querySelector("#file-panel")?.classList.contains("right-panel-closed"), null, { timeout: 10_000 });
    await page.locator("#file-tree-panel .file-tree-loading").waitFor({ state: "attached", timeout: 5_000 });
    await page.locator(".main-file-toggle").click();
    await page.locator("#file-panel.right-panel-open").waitFor({ state: "visible" });
    await page.locator("#file-tree-panel").waitFor({ state: "visible" });
    await page.locator("#file-tree-panel .file-tree-loading").waitFor({ state: "visible", timeout: 5_000 });
    try {
      const staleRows = await page.evaluate(() => [...document.querySelectorAll("#file-tree-panel *")].some((node) => (node.textContent ?? "") === "a.ts"));
      assert.equal(staleRows, false, "the previous project's files did not flash after the cwd switch");
      const emptyBeforeAnswer = await page.evaluate(() => [...document.querySelectorAll("#file-tree-panel *")].some((node) => (node.textContent ?? "").trim() === "未找到文件"));
      assert.equal(emptyBeforeAnswer, false, "a slow directory is never reported as empty");
    } finally {
      releaseListing();
    }
    await page.waitForFunction(() => [...document.querySelectorAll("#file-tree-panel *")].some((node) => (node.textContent ?? "") === "other.txt"), null, { timeout: 30_000 });
    assert.equal(await page.evaluate(() => document.querySelector("#file-tree-panel .file-tree-message") !== null), false, "a delayed listing is never reported as an error");
    stats.scenarios.explorerLoading = { selectedSession: SESSION2, selectedCwd: workspace2, reopenedPanel: true, loadingWasVisible: true };
    await writeStats("stage explorer slow-listing visible without stale rows or false empty");

    // A background refresh (the window regains focus) keeps the rows on screen.
    const focusPage = await browser.newPage();
    await focusPage.goto("about:blank");
    await focusPage.bringToFront();
    await sleep(300);
    await page.bringToFront();
    await sleep(500);
    assert.ok(await page.evaluate(() => [...document.querySelectorAll("#file-tree-panel *")].some((node) => (node.textContent ?? "") === "other.txt")), "the background refresh kept the rows on screen (no empty flash)");
    assert.equal(await page.evaluate(() => document.querySelector("#file-tree-panel .file-tree-loading") !== null), false, "a same-cwd refresh does not replace the rows with a skeleton");
    await focusPage.close();
    await page.unroute(/\/api\/files\/.*type=list/);

    // Rapid panel toggles end with the panel open and its rows shown.
    for (let i = 0; i < 5; i++) {
      await page.locator(".file-tree-toggle").click();
      await sleep(80);
    }
    await page.locator(".file-tree-toggle").click();
    await page.locator("#file-panel.right-panel-open").waitFor({ state: "visible" });
    await page.locator("#file-tree-panel").waitFor({ state: "visible" });
    await page.waitForFunction(() => [...document.querySelectorAll("#file-tree-panel *")].some((node) => (node.textContent ?? "") === "other.txt"), null, { timeout: 20_000 });
    stats.scenarios.quickToggles = { finalPanelOpen: true, finalTreeVisible: true, clicks: 6 };
    await writeStats("stage explorer quick toggles final panel open");

    // Back to the first project: the changed-files tree is a lazy chunk, brought
    // in on entering tree mode, with nothing Pierre-backed before it.
    await page.locator(".session-item").filter({ hasText: "edit the files" }).first().click();
    await page.waitForFunction((session) => new URLSearchParams(location.search).get("session") === session, SESSION, { timeout: 10_000 });
    assert.equal(await page.locator(".session-item").filter({ hasText: "edit the files" }).first().getAttribute("aria-selected"), "true");
    await page.waitForFunction(() => document.querySelector("#file-panel")?.classList.contains("right-panel-closed"), null, { timeout: 10_000 });
    await page.locator(".main-file-toggle").click();
    await page.locator("#file-panel.right-panel-open").waitFor({ state: "visible" });
    await page.locator("#file-tree-panel").waitFor({ state: "visible" });
    await page.waitForFunction(() => [...document.querySelectorAll("#file-tree-panel *")].some((node) => (node.textContent ?? "") === "a.ts"), null, { timeout: 20_000 });
    assert.deepEqual(net.paths().filter((path) => /pierre|shiki|ChangedFilesTree/i.test(path)), [], "the directory listing loaded nothing of the changed-files tree");
    // The Git section starts collapsed like the product's default; expand it
    // before asking for the section's tree/list mode toggle.
    const changesSectionToggle = page.locator(".context-panel-files-toolbar button[aria-pressed]").first();
    await changesSectionToggle.click();
    assert.equal(await changesSectionToggle.getAttribute("aria-pressed"), "true");
    const toggle = page.locator(".file-changes-view-toggle");
    await toggle.waitFor({ state: "visible", timeout: 30_000 });
    await toggle.click();
    await page.waitForFunction(() => document.querySelector(".changed-files-tree") !== null, null, { timeout: 30_000 });
    const treeChunks = net.paths().filter((path) => /pierre|shiki|ChangedFilesTree/i.test(path));
    assert.ok(treeChunks.some((path) => /trees|ChangedFilesTree/i.test(path)), "the changed-files tree (@pierre/trees) loaded on entering tree mode");
    assert.deepEqual(net.paths().filter((path) => /shiki|diffs/i.test(path)), [], "the tree mode loaded neither the diff renderer nor the highlighter");
    stats.scenarios.changedFilesTree = { loadedAfterToggle: treeChunks };
    await page.screenshot({ path: join(out, `explorer-${BUNDLER}.png`) });
    await page.close();
  }

  // ---- 9. narrow dark, after the page was in the background --------------------------
  if (wants("narrow")) {
    const page = await openMeasurePage("dark", { width: 390, height: 900 });
    await page.goto(`${origin}/?session=${SESSION}`, { waitUntil: "domcontentloaded" });
    await page.locator(".turn-files-card").waitFor({ timeout: 60_000 });
    await dismissFirstRunDialogs(page);
    await sleep(1500);
    const background = await browser.newPage();
    await background.goto("about:blank");
    await background.bringToFront();
    await sleep(2_000);
    await page.bringToFront();
    const afterBackground = await measureOpen(page, { name: "narrow-dark-after-background" });
    assertFeedback(afterBackground, "narrow dark after background");
    await background.close();
    stats.scenarios.narrow = { theme: "dark", width: 390, height: 900, ...afterBackground };
    await writeStats(`sample narrow-dark-after-background feedback=${afterBackground.feedbackMs}/${afterBackground.feedbackFrameMs}ms content=${afterBackground.contentMs}ms`);
    await page.screenshot({ path: join(out, `narrow-dark-${BUNDLER}.png`) });
    await page.close();
  }

  assert.deepEqual(pageErrors, [], "no uncaught page error in any scenario");
  stats.pageErrors = pageErrors;
  const summary = stats.scenarios;
  const parts = [`file-loading (${BUNDLER}, stage ${STAGE}, boot attempts ${boot.attempts})`];
  if (summary.cold) parts.push(`cold ${summary.cold.contentMs} ms (feedback ${summary.cold.feedbackMs}/${summary.cold.feedbackFrameMs} ms)`);
  if (summary.warmColdBrowser) parts.push(`warm service / empty cache median ${summary.warmColdBrowser.medianMs} ms / p95 ${summary.warmColdBrowser.p95Ms} ms / max ${summary.warmColdBrowser.maxMs} ms (${summary.warmColdBrowser.samplesMs.length} samples)`);
  if (summary.repeat) parts.push(`repeat median ${summary.repeat.medianMs} ms / p95 ${summary.repeat.p95Ms} ms / max ${summary.repeat.maxMs} ms (${summary.repeat.count} samples)`);
  if (summary.intent) parts.push(`intents ${summary.intent.map((item) => `${item.trigger} ${item.contentMs} ms`).join(", ")}`);
  if (summary.warmColdBrowser) parts.push(`event streams held open: ${summary.warmColdBrowser.samples.map((item) => item.eventStreams.length).join("/")}; slowest chain queue ${summary.warmColdBrowser.slowestQueueMs} ms`);
  stats.completedAt = new Date().toISOString();
  await writeStats(parts.join("; "));
} catch (error) {
  process.exitCode = 1;
  stats.failedAt = String(error?.message ?? error);
  await recordLog(`failed ${stats.failedAt}`).catch(() => {});
  for (const [index, page] of openedPages.entries()) {
    if (page.isClosed()) continue;
    await page.screenshot({ path: join(out, `failure-${BUNDLER}-${index}.png`) }).catch(() => {});
  }
  throw error;
} finally {
  await writeFile(join(out, `timings-${BUNDLER}.json`), JSON.stringify(stats, null, 2)).catch(() => {});
  await browser?.close().catch(() => {});
  await stopServer();
  serverLog.end();
  await rm(agent, { recursive: true, force: true }).catch(() => {});
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
}
