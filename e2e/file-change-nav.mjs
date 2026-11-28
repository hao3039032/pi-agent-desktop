// The viewer's change body (the real ChangeBody, not the diff mount alone)
// with its detail already in hand and the renderer already loaded — the
// state the real app is in after its cards warmed the diff up. The diff then
// mounts in the same commit as the detail and publishes its navigation from
// a layout effect of that commit, before the body's own effects: the change-
// block navigation must be there with the diff, and survive a remount.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { launchFixtureBrowser, serveFixture } from "./fixture-browser.mjs";

const out = "test-results/file-change-nav";
await mkdir(out, { recursive: true });
const { server, url } = await serveFixture("e2e/file-change-nav.fixture.tsx", out);
const context = await launchFixtureBrowser();
try {
  const page = await context.newPage();
  await page.setViewportSize({ width: 1200, height: 800 });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") errors.push(`console: ${message.text()}`); });
  await page.goto(url);
  page.setDefaultTimeout(20_000);
  await page.waitForFunction(() => window.__diffWarm === true, null, { timeout: 60_000 }).catch(() => { throw new Error("step: warm-up never completed (__diffWarm)"); });
  // The diff and its navigation arrive together, without any interaction.
  await page.waitForFunction(() => document.querySelector(".file-change-virtualizer diffs-container")?.shadowRoot?.querySelectorAll('[data-line-type="change-addition"]').length >= 2).catch(() => { throw new Error(`step: diff never rendered; viewer: ${"<"}viewer state unknown>`); });
  const position = page.getByTestId("change-block-position");
  assert.equal(await position.innerText(), "2", "the change-block navigation is there with the diff (two hunks)");
  // The handle is the current one: stepping through the blocks moves the position.
  await page.locator(".file-change-nav").getByRole("button", { name: "下一处变更" }).click();
  await page.waitForFunction(() => /^1\/2/.test(document.querySelector("[data-testid=change-block-position]")?.textContent ?? ""));
  await page.locator(".file-change-nav").getByRole("button", { name: "下一处变更" }).click();
  await page.waitForFunction(() => /^2\/2/.test(document.querySelector("[data-testid=change-block-position]")?.textContent ?? ""));
  // A remount (the viewer's mode switch) publishes the navigation again, for the new handle.
  await page.locator(".fixture-remount").click();
  await page.waitForFunction(() => document.querySelector("[data-testid=change-block-position]")?.textContent === "2");
  assert.equal(await position.innerText(), "2", "remounted: the navigation is back, on no block");
  await page.screenshot({ path: `${out}/nav-warm.png` });
  assert.deepEqual(errors, []);
  console.log("file-change-nav: the real change body with a warm renderer shows the navigation with the diff (2 blocks, stepping, remount)");
} finally {
  await context.close();
  server.close();
}
