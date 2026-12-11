// Real Chromium + IntersectionObserver E2E for lazy per-turn file-change stats:
// 1. Cold open with saved scroll restoration to historical turn u5:
//    - u1 (at scrollTop=0 before restore) is NEVER erroneously requested;
//    - latest turn u12 (priority=latest) and restored visible turn u5 (priority=visible)
//      each load exact counts; offscreen turns stay pending with zero requests.
// 2. Scrolling to historical turn u2 triggers its stats on demand and caches it.
// 3. Clicking a row while its turn stats is held open immediately fetches detail
//    without waiting on stats and backfills exact counts into the card.
// 4. Switching sessions aborts in-flight stats for the previous session.
//   E2E_BROWSER_EXECUTABLE=/usr/bin/google-chrome-stable node e2e/file-change-lazy-stats.mjs
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { launchFixtureBrowser, serveFixture } from "./fixture-browser.mjs";

const out = "test-results/file-change-lazy-stats";
await mkdir(out, { recursive: true });
const { server, url } = await serveFixture("e2e/file-change-lazy-stats.fixture.tsx", out);
const context = await launchFixtureBrowser();

try {
  const page = await context.newPage();
  await page.setViewportSize({ width: 900, height: 700 });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`console: ${message.text()}`);
  });
  await page.addInitScript(() => {
    localStorage.setItem("pi-locale", "en");
  });
  await page.goto(url);
  page.setDefaultTimeout(10_000);

  // 1. Wait until scroll restoration completes and both latest (u12) and restored-visible (u5) stats settle.
  await page.waitForFunction(() => document.body.dataset.restoreReady === "true");
  await page.locator('[data-turn-anchor="u5"] .turn-files-row .turn-files-added', { hasText: "+5" }).waitFor();
  await page.locator('[data-turn-anchor="u12"] .turn-files-row .turn-files-added', { hasText: "+12" }).waitFor({ state: "attached" });

  const initialRequests = await page.evaluate(() => window.__statsRequests.map((r) => `${r.sessionId}:${r.anchor}:${r.priority}`));
  assert.ok(initialRequests.includes("sA:u12:latest"), `latest turn requested (${initialRequests})`);
  assert.ok(initialRequests.includes("sA:u5:visible"), `restored visible turn u5 requested (${initialRequests})`);
  assert.equal(initialRequests.some((r) => r.includes(":u1:")), false, `u1 must NOT be requested before/during scroll restore (${initialRequests})`);
  assert.equal(initialRequests.some((r) => r.includes(":u2:")), false, `offscreen u2 not requested (${initialRequests})`);
  assert.equal(initialRequests.some((r) => r.includes(":u9:")), false, `offscreen u9 not requested (${initialRequests})`);

  // Offscreen pending card u2 shows path & Modified status, never +0/-0 or Diff unavailable.
  const u2Text = await page.locator('[data-turn-anchor="u2"]').innerText();
  assert.match(u2Text, /sA-file-2\.ts/);
  assert.match(u2Text, /Modified/);
  assert.doesNotMatch(u2Text, /\+0|−0|Diff unavailable/);

  // 2. Scroll to historical turn u2 -> IntersectionObserver loads u2 lazily and caches it.
  await page.evaluate(() => {
    const scroller = document.querySelector('[data-testid="scroll-container"]');
    const target = scroller.querySelector('[data-turn-anchor="u2"]');
    scroller.scrollTop = Math.max(0, target.offsetTop - 40);
  });
  await page.locator('[data-turn-anchor="u2"] .turn-files-row .turn-files-added', { hasText: "+2" }).waitFor();
  const afterU2 = await page.evaluate(() => window.__statsRequests.filter((r) => r.anchor === "u2").length);
  assert.equal(afterU2, 1, "u2 requested once on entering viewport");

  // Scroll away to u5 and back to u2 -> cached, zero additional stats fetch.
  await page.evaluate(() => {
    const scroller = document.querySelector('[data-testid="scroll-container"]');
    const u5 = scroller.querySelector('[data-turn-anchor="u5"]');
    scroller.scrollTop = Math.max(0, u5.offsetTop - 40);
  });
  await page.waitForTimeout(80);
  await page.evaluate(() => {
    const scroller = document.querySelector('[data-testid="scroll-container"]');
    const u2 = scroller.querySelector('[data-turn-anchor="u2"]');
    scroller.scrollTop = Math.max(0, u2.offsetTop - 40);
  });
  await page.waitForTimeout(80);
  assert.equal(await page.evaluate(() => window.__statsRequests.filter((r) => r.anchor === "u2").length), 1, "u2 served from cache on return");

  // 3. Hold stats for u8 forever, scroll u8 into view (starts hanging stats), then click its row immediately ->
  //    detail completes without waiting for stats AND backfills +8 −1 into the card!
  await page.evaluate(() => {
    window.__holdStatsForAnchor = "u8";
    const scroller = document.querySelector('[data-testid="scroll-container"]');
    const u8 = scroller.querySelector('[data-turn-anchor="u8"]');
    scroller.scrollTop = Math.max(0, u8.offsetTop - 40);
  });
  await page.waitForFunction(() => window.__statsRequests.some((r) => r.anchor === "u8"));
  await page.locator('[data-turn-anchor="u8"] .turn-files-row').click();
  await page.waitForFunction(() => window.__openedDetail?.anchorEntryId === "u8");
  await page.locator('[data-turn-anchor="u8"] .turn-files-row .turn-files-added', { hasText: "+8" }).waitFor();

  // 4. Switch to session sB while sA's u8 stats request is still in flight -> sA's u8 stats is aborted!
  await page.evaluate(() => { window.__switchSession("sB"); });
  await page.waitForFunction(() => window.__statsRequests.some((r) => r.sessionId === "sA" && r.anchor === "u8" && r.aborted === true));
  await page.waitForFunction(() => window.__statsRequests.some((r) => r.sessionId === "sB" && r.anchor === "u12" && r.priority === "latest"));

  assert.deepEqual(errors, [], `zero page/console errors (${errors.join(" | ")})`);
  console.log("file-change-lazy-stats: passed (scroll-restore, viewport-lazy, click-before-stats, switch-session-abort)");
  await page.close();
} finally {
  await context.close();
  server.close();
}
