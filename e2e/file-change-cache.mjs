// Mounted-viewer cache invalidation against the real FileViewer and detail
// cache. Each scenario is a fresh document with scripted fetch answers: a
// recorded 404 becoming a write, partial becoming complete, an ordinary
// changed answer, a late body after invalidation, authorization failure, a
// session switch, and two mounted viewers sharing one singleflight.
//   E2E_BROWSER_EXECUTABLE=/usr/bin/google-chrome-stable node e2e/file-change-cache.mjs
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { launchFixtureBrowser, serveFixture } from "./fixture-browser.mjs";

const out = "test-results/file-change-cache";
await mkdir(out, { recursive: true });
const { server, url } = await serveFixture("e2e/file-change-cache.fixture.tsx", out);
const context = await launchFixtureBrowser();
const results = [];
try {
  const open = async (scenario) => {
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => { if (message.type() === "error") errors.push(`console: ${message.text()}`); });
    await page.goto(`${url}?scenario=${scenario}`);
    return { page, errors };
  };
  const added = (page, value) => page.waitForFunction((expected) => {
    const values = [...document.querySelectorAll(".turn-files-added")].map((node) => node.textContent?.trim());
    return values.length > 0 && values.every((text) => text === expected);
  }, value, { timeout: 20_000 });
  const asks = (page, expected) => page.waitForFunction((count) => window.__asks === count, expected, { timeout: 20_000 });
  const body = (page) => page.evaluate(() => document.body.innerText);
  const diffText = (page) => page.evaluate(() => document.querySelector("diffs-container")?.shadowRoot?.textContent ?? "");
  const refresh = (page) => page.evaluate(() => window.__refresh());
  const step = async (name, fn) => {
    try { await fn(); } catch (error) { throw new Error(`${name}: ${error.message}`); }
  };

  for (const scenario of ["valid", "not-found", "pending", "late", "authorization", "unmount", "session-switch", "multi"]) {
    const { page, errors } = await open(scenario);
    await step(scenario, async () => {
      if (scenario === "not-found") {
        await page.waitForFunction(() => document.body.innerText.includes("没有记录此文件的修改前后内容"), null, { timeout: 20_000 });
        await asks(page, 1);
        await refresh(page);
        await added(page, "+2");
        await asks(page, 2);
        assert.doesNotMatch(await body(page), /没有记录此文件的修改前后内容/);
      } else if (scenario === "pending") {
        await page.waitForFunction(() => document.querySelector(".file-change-view")?.getAttribute("data-change-status") === "partial", null, { timeout: 20_000 });
        await asks(page, 1);
        await refresh(page);
        await added(page, "+2");
        await asks(page, 2);
      } else if (scenario === "late") {
        await asks(page, 1);
        await refresh(page);
        await added(page, "+2");
        await page.evaluate(() => window.__resolveStale());
        await page.waitForTimeout(200);
        assert.doesNotMatch((await body(page)) + (await diffText(page)), /stale-before-invalidation/);
        await asks(page, 2);
      } else if (scenario === "authorization") {
        await added(page, "+1");
        await asks(page, 1);
        await refresh(page);
        await page.waitForFunction(() => document.body.innerText.includes("无法加载该修改记录"), null, { timeout: 20_000 });
        await asks(page, 2);
        await page.waitForTimeout(500);
        assert.equal(await page.evaluate(() => window.__asks), 2, "authorization did not retry automatically");
        assert.doesNotMatch((await body(page)) + (await diffText(page)), /first|stale-before-invalidation/);
      } else if (scenario === "unmount") {
        await asks(page, 1);
        await page.evaluate(() => window.__unmount());
        await page.evaluate(() => window.__resolveStale());
        await page.waitForTimeout(200);
        assert.doesNotMatch((await body(page)) + (await diffText(page)), /stale-before-invalidation/);
        await asks(page, 1);
      } else if (scenario === "session-switch") {
        await asks(page, 1);
        await page.evaluate(() => window.__switch());
        await added(page, "+2");
        await page.evaluate(() => window.__resolveStale());
        await page.waitForTimeout(200);
        const text = (await body(page)) + (await diffText(page));
        assert.match(text, /new session body/);
        assert.doesNotMatch(text, /stale-before-invalidation/);
        await asks(page, 2);
      } else {
        await added(page, "+1");
        await asks(page, 1);
        await refresh(page);
        await added(page, "+2");
        await asks(page, 2);
      }
      assert.deepEqual(errors, [], "no page or console error");
    });
    results.push(scenario);
    await page.close();
    console.log(`file-change-cache: ${scenario} passed`);
  }
  console.log(`file-change-cache: ${results.length} mounted-viewer scenarios passed`);
} finally {
  await context.close();
  server.close();
}
