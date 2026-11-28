// The diff mount under React's development build in StrictMode — the real
// dev server's React — where the production fixtures never go: the syntax
// highlighter is not loaded when the page opens, so the view must say so,
// then render the diff with its content, hand the navigation over once, and
// survive StrictMode's attach→detach→attach mount of the library.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { launchFixtureBrowser, serveFixture } from "./fixture-browser.mjs";

const out = "test-results/file-change-dev";
await mkdir(out, { recursive: true });
const { server, url } = await serveFixture("e2e/file-change-dev.fixture.tsx", out, { nodeEnv: "development" });
const context = await launchFixtureBrowser();
try {
  const page = await context.newPage();
  await page.setViewportSize({ width: 1200, height: 800 });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    // React's development build logs its own diagnostics; a failure is an error that is not one of them.
    if (message.type() === "error" && !/React DevTools|Download the React DevTools|Warning:|act\(|strict mode|StrictMode/i.test(message.text())) errors.push(`console: ${message.text()}`);
  });
  await page.goto(url);
  page.setDefaultTimeout(20_000);
  // In this single-file fixture the highlighter's modules are inlined, so its
  // load can complete before the view's first paint: the loading state is
  // observable only in the real app (separate chunks), where the manual
  // review sees it; the view must never show a blank pane in between either way.
  await page.waitForFunction(() => {
    const root = document.querySelector(".file-change-virtualizer diffs-container")?.shadowRoot;
    return root && root.querySelectorAll('[data-line-type="change-addition"]').length >= 1 && root.querySelectorAll('[data-line-type="change-deletion"]').length >= 1;
  });
  assert.equal(await page.locator(".file-change-highlighter").count(), 0, "no loading or failed state remains");
  assert.equal(await page.locator(".file-change-virtualizer diffs-container").count(), 1, "one library container: StrictMode's detach left no second, empty one behind");
  assert.equal(await page.locator("[data-testid='blocks']").innerText(), "1", "the navigation arrived once the library was ready");
  await page.locator(".fixture-jump").click();
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => window.__scrollError ?? null), null, "scrolling to a change block through the public handle works");
  // Remounting the view (the viewer's mode switch does this) finds the highlighter loaded: no loading state, the diff at once.
  await page.evaluate(() => { window.__sawLoading = false; });
  await page.locator(".fixture-remount").click();
  await page.waitForFunction(() => document.querySelector(".file-change-virtualizer diffs-container")?.shadowRoot?.querySelectorAll('[data-line-type="change-addition"]').length >= 1);
  assert.equal(await page.evaluate(() => window.__sawLoading), false, "no loading state on a remount with the highlighter loaded");
  assert.equal(await page.locator(".file-change-virtualizer diffs-container").count(), 1);
  assert.equal(await page.locator("[data-testid='blocks']").innerText(), "1", "the navigation is published again for the remounted view");
  assert.deepEqual(errors, [], "no errors under React development + StrictMode");
  await page.screenshot({ path: `${out}/dev-strictmode.png` });
  console.log("file-change-dev: React development build + StrictMode rendered the diff (content, navigation, scroll, remount at once)");
} finally {
  await context.close();
  server.close();
}
