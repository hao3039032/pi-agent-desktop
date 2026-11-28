// Chat card → right panel, end to end over the real components and the real
// workspace persistence hook: a written-file card's row opens the viewer on
// that turn's change (unified by default), the diff is @pierre/diffs'
// rendering of the one parsed snapshot diff inside the library's virtualizer,
// the layout, wrap and before/after switches work, asking for the same turn
// again is an explicit re-activation, the Source mode shows the disk (or its
// error, without taking the toolbar away), a missing or interrupted file
// shows its state, a legacy turn is labelled as a fragment, a branch switch
// keeps an opened turn on the branch it was opened on and refuses one that
// is not there, a hung disk read never blocks the history, a big diff renders
// a window of its rows, and a page reload (the cold start) restores the
// reader's mode, wrap and scroll from stored references alone. Scripted API
// answers only: no session files, model calls or user data.
//   node e2e/file-change-review.mjs
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { launchFixtureBrowser, serveFixture } from "./fixture-browser.mjs";

const out = "test-results/file-change-review";
await mkdir(out, { recursive: true });
const { server, url } = await serveFixture("e2e/file-change-review.fixture.tsx", out);
const context = await launchFixtureBrowser();
const results = [];
try {
  for (const theme of ["light", "dark"]) for (const width of [1280, 390]) {
    const page = await context.newPage();
    // A context's newPage takes no viewport; size the page itself.
    await page.setViewportSize({ width, height: 900 });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => { if (message.type() === "error") errors.push(`console: ${message.text()}`); });
    // The app's theme hook reads the stored preference; the stylesheet follows the class it sets.
    await page.addInitScript((value) => { localStorage.setItem("pi-locale", "zh-CN"); localStorage.setItem("pi-theme", value); }, theme);
    // The media previews load through <img>/<iframe>, not fetch: answer those
    // two files at the network level (the fixture stubs window.fetch only).
    await page.route(/\/api\/files\/.*logo\.svg/, (route) => route.fulfill({ status: 200, contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="currentColor"/></svg>' }));
    await page.route(/\/api\/files\/.*manual\.pdf/, (route) => route.fulfill({ status: 200, contentType: "application/pdf", body: "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 8 8]>>endobj\nxref\n0 4\n0000000000 65535 f \ntrailer<</Size 4/Root 1 0 R>>\nstartxref\n0\n%%EOF" }));
    await page.goto(url);
    await page.evaluate((value) => document.documentElement.classList.toggle("dark", value === "dark"), theme);
    page.setDefaultTimeout(10_000);
    const step = async (name, fn) => {
      try {
        return await fn();
      } catch (error) {
        await page.screenshot({ path: `${out}/failure-${theme}-${width}-${name}.png` });
        const where = (error.stack ?? "").split("\n").find((line) => line.includes("file-change-review.mjs:") && !line.includes("at async step")) ?? "";
        throw new Error(`[${theme}/${width}] ${name}: ${error.message.split("\n")[0]} ${where} (${errors.join(" | ")})`);
      }
    };
    // The warmed state the real app is in after its cards have been on screen for a while:
    // the diff library and highlighter loaded, so a diff mounts its renderer in the same
    // commit as its detail — where the viewer's position reset used to wipe the navigation.
    await page.waitForFunction(() => window.__diffWarm === true, null, { timeout: 30_000 });
    const cards = page.locator(".turn-files-card");
    // The change-block navigation over the library's handle: its position is the block count
    // when the reader is on none. It must arrive with the diff itself — the viewer's reset of
    // the reader's position used to wipe a handle the diff had just published (parent review).
    const navPosition = () => page.getByTestId("change-block-position").innerText();
    const viewer = page.locator(".file-viewer-shell");
    const row = (card, name) => card.locator(".turn-files-row").filter({ hasText: name });
    const contentRows = () => page.evaluate(() => ({
      additions: document.querySelector("diffs-container")?.shadowRoot?.querySelectorAll('[data-content] [data-line-type="change-addition"]').length ?? 0,
      deletions: document.querySelector("diffs-container")?.shadowRoot?.querySelectorAll('[data-content] [data-line-type="change-deletion"]').length ?? 0,
    }));
    const waitRows = async (predicate) => page.waitForFunction((source) => {
      const root = document.querySelector("diffs-container")?.shadowRoot;
      if (!root) return false;
      const count = (type) => root.querySelectorAll(`[data-content] [data-line-type="${type}"]`).length;
      return new Function("additions", "deletions", `return ${source};`)(count("change-addition"), count("change-deletion"));
    }, predicate);

    // --- two turns, two cards: each with its own counts from the capture -----------------
    await step("cards", async () => {
      await cards.first().waitFor();
      assert.equal(await cards.count(), 3, "one card per turn with changes");
      const first = cards.nth(0);
      const second = cards.nth(1);
      const third = cards.nth(2);
      assert.match(await row(first, "a.txt").innerText(), /\+3\s*−1/, "turn one's net counts");
      assert.match(await row(second, "a.txt").innerText(), /\+1\s*−1/, "turn two's own counts for the same file");
      await row(first, "d.txt").getByText("已不存在").waitFor();
      assert.match(await row(first, "b.txt").innerText(), /期间检测到/);
      // The gate under test: the real MessageView shows the card from the
      // capture's list alone (no write/edit call names these files), and a
      // turn that ends in its shell call without a text answer gets the card
      // alone under its last assistant entry.
      assert.equal(await page.locator(".message-assistant[data-entry-id='a-u1'] .turn-files-card").count(), 1, "an answered turn: the card hangs under its reply");
      assert.match(await page.locator(".message-assistant[data-entry-id='a-u1']").innerText(), /Updated a\.txt and b\.txt\./);
      assert.equal(await page.locator(".message-assistant--changes-only[data-entry-id='a-u2'] .turn-files-card").count(), 1, "a shell-only turn without a text answer: the card alone");
      assert.equal(await page.locator(".message-assistant--changes-only[data-entry-id='a-u2'] .message-assistant-content").count(), 0, "no duplicate process view");
      assert.match(await row(second, "e.txt").innerText(), /\+2\s*−0/, "turn two: e.txt from the capture");
      assert.equal(await page.locator(".message-assistant--changes-only[data-entry-id='a-u3'] .turn-files-card").count(), 1, "a delete-only turn: the card alone");
      await row(third, "gone.txt").getByText("删除").waitFor();
      assert.match(await row(third, "gone.txt").innerText(), /\+0\s*−2/, "the deleted file's counts");
      await row(third, "gone.txt").getByText("已不存在").waitFor();
    });

    // --- click → the viewer opens on the turn's change, inside the library's virtualizer ----
    await step("deleted-change", async () => {
      await row(cards.nth(2), "gone.txt").click();
      await viewer.waitFor();
      assert.equal(await page.evaluate(() => window.__requests.some((entry) => entry.includes("/file-changes/detail") && entry.includes("anchor=u3") && entry.includes("leaf=leaf-1"))), true, "the delete-only turn's row asks for its own change");
      assert.match(await page.locator(".file-change-status").innerText(), /删除/);
      assert.deepEqual(await contentRows(), { additions: 0, deletions: 2 }, "the recorded deletion");
    });

    await step("open-change", async () => {
      await row(cards.nth(0), "a.txt").click();
      await viewer.waitFor();
      const modes = page.locator(".file-viewer-mode-switch").first();
      assert.equal(await modes.locator("button", { hasText: "本轮修改" }).getAttribute("aria-pressed"), "true");
      assert.equal(await page.locator(".file-change-status").innerText(), "修改");
      assert.match(await page.locator(".file-viewer-meta").innerText(), /修改 · \+3 −1/);
      await page.locator("diffs-container").waitFor();
      await waitRows("additions >= 3 && deletions >= 1");
      assert.deepEqual(await contentRows(), { additions: 3, deletions: 1 }, "the rows match the card's numbers (same parse)");
      // Warmed up beforehand: the diff mounted in the same commit as the detail, and the
      // navigation is still there, without any interaction (the viewer's reset of the
      // reader's position must not wipe a handle the diff has just published).
      assert.equal(await navPosition(), "1", "the change-block navigation arrives with the diff (a.txt, turn one: one hunk)");
      assert.equal(await page.locator(".file-change-virtualizer").count(), 1, "the diff scrolls inside the library's virtualizer");
      assert.match(await page.locator(".file-change-header").innerText(), /按文件大小与修改时间检测/, "the precision note is shown, not hidden");
      assert.equal(await page.locator(".file-change-flag.is-warning").count(), 0, "a precision note is information, not a warning");
      if (width === 390) {
        assert.equal(await page.locator(".file-viewer-controls button", { hasText: "并排" }).count(), 0, "no split option on a phone");
      } else {
        assert.equal(await page.locator("diffs-container").evaluate((element) => Boolean(element.shadowRoot?.querySelector("code[data-unified]"))), true, "unified is the side panel's default");
        await page.locator(".file-viewer-controls button", { hasText: "并排" }).click();
        await page.waitForFunction(() => !document.querySelector("diffs-container")?.shadowRoot?.querySelector("code[data-unified]"));
        await page.locator(".file-viewer-controls button", { hasText: "统一" }).click();
        await page.waitForFunction(() => Boolean(document.querySelector("diffs-container")?.shadowRoot?.querySelector("code[data-unified]")));
        assert.equal(await navPosition(), "1", "split and back: the navigation follows the remounted diff");
      }
      const wrapToggle = page.locator(".file-viewer-actions .file-viewer-icon-button[aria-pressed]");
      assert.equal(await wrapToggle.count(), 1);
      const wrappedBefore = await wrapToggle.getAttribute("aria-pressed");
      await wrapToggle.click();
      await page.waitForFunction((before) => document.querySelector(".file-viewer-actions .file-viewer-icon-button[aria-pressed]")?.getAttribute("aria-pressed") !== before, wrappedBefore);
      await page.screenshot({ path: `${out}/change-${theme}-${width}.png` });
    });

    // --- before / after: the snapshots behind the diff, as text, distinct from the disk ----
    await step("before-after", async () => {
      const sides = page.locator(".file-change-side-switch");
      await sides.scrollIntoViewIfNeeded();
      await sides.locator("button", { hasText: "修改前" }).click();
      assert.match(await page.locator(".file-change-snapshot-text").innerText(), /^one\ntwo\nthree\nfour\n$/, "the recorded preimage");
      await sides.locator("button", { hasText: "修改后" }).click();
      assert.match(await page.locator(".file-change-snapshot-text").innerText(), /six\n$/, "the recorded postimage");
      await sides.locator("button", { hasText: "差异" }).click();
      await page.locator("diffs-container").waitFor();
      assert.equal(await navPosition(), "1", "back from the snapshots: the navigation is published again for the remounted diff");
      await page.screenshot({ path: `${out}/before-after-${theme}-${width}.png` });
    });

    // --- Source shows the disk; asking for the same turn again is an explicit re-activation
    await step("reactivate", async () => {
      await page.locator(".file-viewer-controls button", { hasText: "源码" }).click();
      await page.getByText("current disk content").first().waitFor();
      assert.equal(await page.locator(".file-change-view").count(), 0);
      await row(cards.nth(0), "a.txt").click();
      await page.locator(".file-change-view").waitFor();
      assert.equal(await page.locator(".file-viewer-mode-switch").first().locator("button", { hasText: "本轮修改" }).getAttribute("aria-pressed"), "true", "the same turn's row brings the change back");
      assert.equal(await navPosition(), "1", "re-activated: the navigation is there again, and the reader's position restarted on no block");
    });

    // --- a file gone from disk with an interrupted change: the source error stays inside the shell
    await step("interrupted-missing", async () => {
      await row(cards.nth(0), "d.txt").click();
      await page.locator(".file-change-notice", { hasText: "被中断" }).waitFor();
      assert.equal(await page.locator(".file-change-snapshot summary", { hasText: "修改前" }).count(), 1);
      await page.locator(".file-viewer-controls button", { hasText: "源码" }).click();
      await page.locator(".file-viewer-content").getByText(/not found|找不到|不存在|无法/i).first().waitFor();
      assert.equal(await viewer.count(), 1, "the toolbar stays: the reader can go back to the change");
      await page.locator(".file-viewer-controls button", { hasText: "本轮修改" }).click();
      await page.locator(".file-change-notice", { hasText: "被中断" }).waitFor();
      await page.screenshot({ path: `${out}/interrupted-${theme}-${width}.png` });
    });

    // --- detected and legacy states ------------------------------------------------------------
    await step("detected-and-legacy", async () => {
      await row(cards.nth(0), "b.txt").click();
      await page.locator(".file-change-flag", { hasText: "期间检测到" }).waitFor();
      await waitRows("additions >= 1");
      await row(cards.nth(0), "c.txt").click();
      await page.locator(".file-change-notice", { hasText: "历史片段" }).waitFor();
      assert.match(await page.locator(".file-change-status").innerText(), /历史片段/);
    });

    // --- branch switch: the open turn stays on its branch; a turn not there is refused ---------
    await step("branch", async () => {
      await row(cards.nth(1), "a.txt").click();
      await page.waitForFunction(() => /\+1\s*−1/.test(document.querySelector(".file-viewer-meta")?.textContent ?? ""));
      await waitRows("additions === 1 && deletions === 1");
      // The same file, another turn: the handle is the new change's (one hunk), never the previous one's.
      assert.equal(await navPosition(), "1", "the second turn's diff navigates its own single change block");
      // The tab names the leaf it was opened on, and the detail was asked on it.
      assert.equal(await page.evaluate(() => window.__requests.some((entry) => entry.includes("/file-changes/detail") && entry.includes("anchor=u2") && entry.includes("leaf=leaf-1"))), true, "the detail request names the branch leaf");
      await page.getByRole("button", { name: "switch branch" }).click();
      await page.waitForFunction(() => document.querySelectorAll(".turn-files-card").length === 1, null, { timeout: 10_000 });
      assert.equal(await cards.count(), 1, "the list follows the branch: the turn that is not on it leaves the chat");
      await page.waitForTimeout(500);
      assert.equal(await page.locator(".file-change-view").count(), 1, "the open change stays on screen: history does not follow the branch");
      assert.equal(await page.locator(".file-change-notice", { hasText: "不在" }).count(), 0);
      // After a cold start the tab comes back with its intent (leaf included) and is served again.
      await page.reload();
      await page.locator(".file-viewer-shell").waitFor();
      await page.locator("diffs-container").waitFor();
      await page.waitForFunction(() => window.__requests.some((entry) => entry.includes("/file-changes/detail") && entry.includes("anchor=u2") && entry.includes("leaf=leaf-1")));
      assert.equal(await page.evaluate(() => window.__requests.filter((entry) => entry.includes("/file-changes/detail")).length), 1, "after the reload the restored tab re-reads its change once");
      assert.equal(await page.locator(".file-change-notice", { hasText: "不在" }).count(), 0, "a tab on the branch it names is served after the reload");
      // A tab opened on a turn that is not on the branch it names: said so, never another branch's change.
      await page.getByRole("button", { name: "open stale intent" }).click();
      await page.locator(".file-change-notice", { hasText: "不在" }).waitFor();
      assert.equal(await page.locator("diffs-container").count(), 0, "no diff is shown in its place");
      await page.screenshot({ path: `${out}/branch-${theme}-${width}.png` });
    });

    // --- a hung disk read never blocks the history ------------------------------------------
    await step("hung-disk", async () => {
      await page.getByRole("button", { name: "open hung" }).click();
      await page.locator(".file-change-status").waitFor({ timeout: 5_000 });
      await waitRows("additions === 1 && deletions === 1");
      assert.equal(await page.locator(".file-viewer-shell").count(), 1, "the change renders while the disk read is still pending");
    });

    // --- history first for a media file, the current preview one step away, and back ------------------
    await step("media-preview", async () => {
      for (const [control, fileName, selector] of [["open svg", "logo.svg", "img"], ["open pdf", "manual.pdf", "iframe"]]) {
        await page.getByRole("button", { name: control, exact: true }).click();
        await page.locator(".file-change-view").waitFor();
        await page.locator("diffs-container").waitFor();
        assert.equal(await page.locator(selector).count(), 0, `${fileName}: the change is shown first, not the media`);
        await page.locator(".file-change-nav button", { hasText: "当前文件" }).click();
        await page.locator(`.file-viewer-shell ${selector}`).waitFor({ timeout: 10_000 });
        await page.locator(`.file-viewer-shell ${selector}`).first().waitFor();
        const src = await page.locator(`.file-viewer-shell ${selector}`).first().getAttribute("src");
        assert.ok(src.includes(encodeURIComponent(fileName)) || src.includes(fileName), `${fileName}: the current file's preview is mounted (${src})`);
        if (selector === "img") {
          await page.waitForFunction(() => { const img = document.querySelector(".file-viewer-shell img"); return img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0; }, null, { timeout: 10_000 });
        }
        assert.equal(await page.locator(".file-change-view").count(), 0);
        // Back: the change row is an explicit activation.
        await page.getByRole("button", { name: control, exact: true }).click();
        await page.locator(".file-change-view").waitFor();
        await page.locator("diffs-container").waitFor();
      }
      await page.screenshot({ path: `${out}/media-${theme}-${width}.png` });
    });

    // --- change blocks and line jumps through the library's handle ------------------------------
    await step("hunk-nav", async () => {
      // two.txt: two edits far apart → two hunks → two change blocks.
      await page.getByRole("button", { name: "open two", exact: true }).click();
      await page.locator("diffs-container").waitFor();
      await waitRows("additions === 2 && deletions === 2");
      const position = page.getByTestId("change-block-position");
      await position.waitFor();
      const blocks = Number((await position.innerText()).split("/")[0]);
      assert.equal(blocks, 2, `two.txt has ${blocks} change blocks`);
      // From no block: next is the first (line 3), then the second (line 38), back to the first.
      await page.locator(".file-change-nav").getByRole("button", { name: "下一处变更" }).click();
      await page.waitForFunction(() => /^1\/2/.test(document.querySelector("[data-testid=change-block-position]")?.textContent ?? ""));
      await page.locator(".file-change-nav").getByRole("button", { name: "下一处变更" }).click();
      await page.waitForFunction(() => /^2\/2/.test(document.querySelector("[data-testid=change-block-position]")?.textContent ?? ""));
      await page.locator(".file-change-nav").getByRole("button", { name: "上一处变更" }).click();
      await page.waitForFunction(() => /^1\/2/.test(document.querySelector("[data-testid=change-block-position]")?.textContent ?? ""));
      await page.locator(".file-change-nav-line input").fill("40");
      await page.locator(".file-change-nav-line input").press("Enter");
      // The library scrolled so that line 40 is at the top of its window: the
      // first visible new-side number is 40 (its 3 context lines are 37–39).
      // Before the jump the window was at the top of the file (lines 1–12 or so).
      const jumpLanded = await page.waitForFunction(() => {
        const root = document.querySelector("diffs-container")?.shadowRoot;
        const numbers = [...(root?.querySelectorAll("[data-content] [data-line-index]") ?? [])].map((node) => Number((node.getAttribute("data-line-index") ?? "").split(",")[1])).filter(Number.isFinite);
        return numbers.length > 0 && numbers.includes(38) && Math.max(...numbers) >= 40;
      }, null, { timeout: 10_000 }).then(() => true).catch(() => false);
      assert.equal(jumpLanded, true, "the jump to line 40 landed with line 38's change in view");
      // A line jump leaves the block position; "next" starts again from the first block.
      await page.locator(".file-change-nav").getByRole("button", { name: "下一处变更" }).click();
      await page.waitForFunction(() => /^1\/2/.test(document.querySelector("[data-testid=change-block-position]")?.textContent ?? ""));
      await page.locator(".file-change-nav").getByRole("button", { name: "下一处变更" }).click();
      await page.waitForFunction(() => /^2\/2/.test(document.querySelector("[data-testid=change-block-position]")?.textContent ?? ""));
    });

    // --- a request that only ends by the deadline: an error, no perpetual loading, and a retry that works ----
    await step("deadline", async () => {
      await page.evaluate(() => { window.__PI_WEB_FILE_CHANGE_DEADLINE_MS__ = 150; });
      await page.getByRole("button", { name: "open hangs" }).click();
      await page.locator(".file-change-notice.is-danger").waitFor({ timeout: 5_000 });
      assert.match(await page.locator(".file-change-notice.is-danger").innerText(), /超时|took too long/, "the deadline is reported");
      assert.equal(await page.locator(".file-change-loading").count(), 0, "loading stopped");
      assert.equal(await page.locator("diffs-container").count(), 0, "no stale diff of the previous file stays behind");
      await page.evaluate(() => { window.__hangAnswered = true; });
      await page.locator(".file-change-notice.is-danger").locator("button", { hasText: "重试" }).click();
      await page.locator("diffs-container").waitFor();
      await waitRows("additions === 1 && deletions === 1");
      await page.evaluate(() => { window.__PI_WEB_FILE_CHANGE_DEADLINE_MS__ = 20_000; });
    });

    // --- a big diff renders a window of its rows, and scrolls ----------------------------
    await step("big-diff", async () => {
      await page.getByRole("button", { name: "open big" }).click();
      await page.locator("diffs-container").waitFor();
      await page.waitForFunction(() => (document.querySelector("diffs-container")?.shadowRoot?.querySelectorAll('[data-content] [data-line-type]').length ?? 0) > 0);
      const rendered = await page.evaluate(() => document.querySelector("diffs-container").shadowRoot.querySelectorAll("[data-content] [data-line-type]").length);
      assert.ok(rendered < 1500, `a window of rows is rendered, not all 4000 (${rendered})`);
      const virtualizer = page.locator(".file-change-virtualizer");
      const scrollable = await virtualizer.evaluate((element) => element.scrollHeight - element.clientHeight);
      assert.ok(scrollable > 40_000, `the virtualizer scrolls through the whole diff (${scrollable}px of travel)`);
      await virtualizer.evaluate((element) => { element.scrollTop = 24_000; });
      await page.waitForFunction(() => document.querySelector(".file-change-virtualizer").scrollTop > 20_000);
      await page.waitForTimeout(600);
      const afterScroll = await page.evaluate(() => document.querySelector("diffs-container").shadowRoot.querySelectorAll("[data-content] [data-line-type]").length);
      assert.ok(afterScroll < 1500, `still a window after scrolling (${afterScroll})`);
      await page.screenshot({ path: `${out}/big-${theme}-${width}.png` });
    });

    // --- cold start: the real persistence hook restores the tab with the reader's view -----
    await step("cold-start", async () => {
      const scrollTop = await page.locator(".file-change-virtualizer").evaluate((element) => element.scrollTop);
      assert.ok(scrollTop > 20_000, "the reader scrolled the big diff");
      const stored = await page.evaluate(() => localStorage.getItem("pi-workspace-v1") ?? "");
      assert.doesNotMatch(stored, /line 1000|line 1 changed|one\\ntwo/, "stored tabs carry references and view state, never file text");
      assert.match(stored, /"changeIntent"/);
      await page.reload();
      await page.locator(".file-viewer-shell").waitFor();
      assert.equal(await page.locator(".file-viewer-mode-switch").first().locator("button", { hasText: "本轮修改" }).getAttribute("aria-pressed"), "true", "the mode the reader left is restored");
      await page.locator("diffs-container").waitFor();
      await page.waitForFunction(() => document.querySelector(".file-change-virtualizer")?.scrollTop > 20_000, null, { timeout: 10_000 });
      assert.equal(await page.locator(".file-viewer-actions .file-viewer-icon-button[aria-pressed]").getAttribute("aria-pressed"), "false", "the wrap choice the reader made is restored");
    });

    assert.deepEqual(errors, [], `no page errors (${theme}/${width})`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, `no horizontal overflow (${theme}/${width})`);
    results.push(`${theme}/${width}`);
    await page.close();
  }
  console.log(`file-change-review: ${results.length} viewport/theme runs passed (${results.join(", ")})`);
} finally {
  await context.close();
  server.close();
}
