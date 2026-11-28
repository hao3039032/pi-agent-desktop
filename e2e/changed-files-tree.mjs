// The file panel's changed-files navigation, over the real FileExplorer with
// scripted list and Git answers. Two scopes, one at a time and never blended:
// the Git scope (the working tree against HEAD) opens rows on the HEAD
// comparison; the turn scope (a displayed turn of the conversation, picked
// explicitly) opens rows on that turn's change, with the turn's own counts —
// no fabricated Git status on a history row. The @pierre/trees tree shows
// status and counts on the rows, opens by mouse and keyboard, hosts the app's
// menu (every item clicked), maps Windows separators and a name with a
// newline back to the absolute path it was given, and leaves the project
// tree's lazy load and outside-link approval untouched.
//   node e2e/changed-files-tree.mjs
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { launchFixtureBrowser, serveFixture } from "./fixture-browser.mjs";

const out = "test-results/changed-files-tree";
await mkdir(out, { recursive: true });
const { server, url } = await serveFixture("e2e/changed-files-tree.fixture.tsx", out);
const context = await launchFixtureBrowser();
const runs = [];
try {
  for (const theme of ["light", "dark"]) for (const width of [1280, 390]) {
    const open = async (viewMode) => {
      const page = await context.newPage();
      await page.setViewportSize({ width, height: 900 });
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => { if (message.type() === "error") errors.push(`console: ${message.text()}`); });
      await page.addInitScript(({ theme: value, mode }) => {
        localStorage.setItem("pi-locale", "zh-CN");
        localStorage.setItem("pi-theme", value);
        localStorage.removeItem("pi-web:sidebar-changes-scope");
        if (mode === "tree") localStorage.setItem("pi-web:sidebar-changes-view-mode", "tree");
        else localStorage.removeItem("pi-web:sidebar-changes-view-mode");
      }, { theme, mode: viewMode });
      await page.goto(url);
      await page.evaluate((value) => document.documentElement.classList.toggle("dark", value === "dark"), theme);
      page.setDefaultTimeout(10_000);
      const step = async (name, fn) => {
        try {
          return await fn();
        } catch (error) {
          await page.screenshot({ path: `${out}/failure-${theme}-${width}-${name}.png` });
          const where = (error.stack ?? "").split("\n").find((line) => line.includes("changed-files-tree.mjs:") && !line.includes("at async step")) ?? "";
          throw new Error(`[${theme}/${width}] ${name}: ${error.message.split("\n")[0]} ${where} (${errors.join(" | ")})`);
        }
      };
      return { page, errors, step };
    };
    const treeRows = (page, host = "file-tree-container.changed-files-tree") => page.evaluate((selector) => {
      const host = [...document.querySelectorAll(selector)][0];
      return [...host.shadowRoot.querySelectorAll("button[data-type='item']")].map((row) => ({
        path: row.getAttribute("data-item-path"),
        type: row.getAttribute("data-item-type"),
        git: (row.querySelector("[data-item-section='git']")?.textContent ?? "").trim() || null,
        decoration: (row.querySelector("[data-item-section='decoration']")?.textContent ?? "").trim() || null,
      }));
    }, host);
    const lastOpened = (page) => page.evaluate(() => window.__opened.at(-1));
    const openedCount = (page) => page.evaluate(() => window.__opened.length);

    // --- tree view, Git scope (the default) --------------------------------------
    const { page, errors, step } = await open("tree");
    await step("git-tree", async () => {
      await page.locator("file-tree-container.changed-files-tree").first().waitFor();
      await page.waitForFunction(() => (document.querySelector("file-tree-container.changed-files-tree")?.shadowRoot?.querySelectorAll("button[data-type='item']").length ?? 0) >= 5);
      const rows = await treeRows(page);
      const byPath = new Map(rows.map((row) => [row.path, row]));
      assert.deepEqual([...byPath.keys()].sort(), ["docs/", "docs/guide.md", "gone.txt", "src/", "src/app.ts"], "the Git scope is the working tree's changes only");
      assert.equal(byPath.get("notes.md"), undefined, "the turn's files are not blended into the Git scope");
      assert.match(byPath.get("src/app.ts").git, /M/);
      assert.equal(byPath.get("src/app.ts").decoration, null, "no turn counts on a Git-scope row");
      const header = await page.locator(".file-changes-scope-row").locator("xpath=..").innerText();
      assert.match(header, /3 个文件/, "the count is the Git scope's");
      assert.match(header, /\+2/, "and its stats are git's");
      await page.screenshot({ path: `${out}/git-tree-${theme}-${width}.png` });
    });

    // Keyboard in the Git scope: Enter opens on the HEAD comparison.
    await step("git-keyboard", async () => {
      await page.evaluate(() => document.querySelector("file-tree-container.changed-files-tree").shadowRoot.querySelector("button[data-type='item']").focus());
      await page.keyboard.press("ArrowDown");
      await page.waitForFunction(() => document.querySelector("file-tree-container.changed-files-tree").shadowRoot.activeElement?.getAttribute("data-item-path") === "docs/guide.md");
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => window.__opened.length === 1);
      assert.deepEqual(await lastOpened(page), { path: "/repo/docs/guide.md", options: { modeHint: "diff", __from: "explorer" } });
    });

    // The menu, each item clicked: the Git scope's rows never offer the turn's change.
    await step("git-menu", async () => {
      const tree = page.locator("file-tree-container.changed-files-tree").first();
      const row = tree.locator("button[data-item-path='src/app.ts']");
      await row.click({ button: "right" });
      const menu = page.locator(".changed-files-menu");
      await menu.waitFor();
      assert.equal(await menu.getByText("打开本轮修改").count(), 0, "a Git-scope row is not offered a turn's change");
      await menu.getByText("与 HEAD 对比").click();
      await page.waitForFunction(() => window.__opened.length === 2);
      assert.deepEqual(await lastOpened(page), { path: "/repo/src/app.ts", options: { modeHint: "diff", __from: "explorer" } }, "compare with HEAD opens the absolute path on the HEAD diff");
      await row.click({ button: "right" });
      await menu.waitFor();
      await menu.getByText("打开源码").click();
      await page.waitForFunction(() => window.__opened.length === 3);
      assert.deepEqual(await lastOpened(page), { path: "/repo/src/app.ts", options: { modeHint: "source", __from: "explorer" } }, "open source is an explicit source intent");
      await row.click({ button: "right" });
      await menu.waitFor();
      // Mention reaches the explorer's onAtMention (a no-op here); the menu closes.
      await menu.getByText("提及").click();
      await menu.waitFor({ state: "detached" });
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => {});
      await row.click({ button: "right" });
      await menu.waitFor();
      await menu.getByText("复制路径").click();
      await menu.waitFor({ state: "detached" });
      const copied = await page.evaluate(() => navigator.clipboard.readText().catch(() => ""));
      assert.equal(copied, "/repo/src/app.ts", "copy path copies the absolute path");
      // A folder's menu has no file actions, and still copies the folder's absolute path.
      await tree.locator("button[data-item-path='docs/']").click({ button: "right" });
      await menu.waitFor();
      assert.equal(await menu.getByText("与 HEAD 对比").count(), 0);
      assert.equal(await menu.getByText("打开源码").count(), 0);
      assert.equal(await menu.getByText("打开本轮修改").count(), 0);
      assert.equal(await menu.getAttribute("data-menu-path"), "/repo/docs", "the folder's menu resolves to its absolute path");
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "detached" });
    });

    // --- the turn scope: picked explicitly, with the turn's own rows and counts ---------
    await step("turn-scope", async () => {
      await page.locator(".file-changes-scope button", { hasText: "本会话的轮次" }).click();
      await page.waitForFunction(() => document.querySelector(".file-changes-turn-pick") !== null);
      const rows = await treeRows(page);
      const byPath = new Map(rows.map((row) => [row.path, row]));
      assert.deepEqual([...byPath.keys()].sort(), ["line\nbreak.txt", "notes.md", "src/", "src/app.ts"], "the turn scope is the turn's files only");
      assert.equal(byPath.get("docs/guide.md"), undefined, "a Git-only file is not blended into the turn scope");
      assert.equal(byPath.get("src/app.ts").git, null, "no fabricated Git status on a history row");
      assert.equal(byPath.get("src/app.ts").decoration, "+2 −1", "the capture's net counts sit on the row");
      assert.equal(byPath.get("notes.md").decoration, "+4");
      const header = await page.locator(".file-changes-scope-row").locator("xpath=..").innerText();
      assert.match(header, /第 1 轮 · 3 个文件/, "the count is the turn's");
      assert.match(header, /\+7/, "and its stats are the turn's net (2+4+1)");
      await page.locator("file-tree-container.changed-files-tree").first().locator("button[data-item-path='src/app.ts']").click();
      await page.waitForFunction(() => window.__opened.length === 4);
      const opened = await lastOpened(page);
      assert.equal(opened.path, "/repo/src/app.ts");
      assert.deepEqual(opened.options.change, { sessionId: "s1", anchorEntryId: "u1", leafId: "leaf-1" }, "a turn's row opens that turn's change with the branch leaf");
      // A name with a newline is one path end to end.
      await page.evaluate(() => {
        const row = [...document.querySelector("file-tree-container.changed-files-tree").shadowRoot.querySelectorAll("button[data-type='item']")].find((item) => item.getAttribute("data-item-path")?.startsWith("line"));
        row.focus();
        row.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true }));
      });
      await page.waitForFunction(() => window.__opened.length === 5);
      assert.equal((await lastOpened(page)).path, "/repo/line\nbreak.txt");
      // The menu on a turn row offers the turn's change, and it opens on it.
      const row = page.locator("file-tree-container.changed-files-tree").first().locator("button[data-item-path='notes.md']");
      await row.click({ button: "right" });
      const menu = page.locator(".changed-files-menu");
      await menu.waitFor();
      await menu.getByText("打开本轮修改").click();
      await page.waitForFunction(() => window.__opened.length === 6);
      assert.equal((await lastOpened(page)).path, "/repo/notes.md");
      assert.deepEqual((await lastOpened(page)).options.change, { sessionId: "s1", anchorEntryId: "u1", leafId: "leaf-1" });
      await page.screenshot({ path: `${out}/turn-tree-${theme}-${width}.png` });
    });

    // --- flat view: same scopes, same rule, no fabricated Git letters ------------------------
    await step("flat", async () => {
      await page.locator(".file-changes-view-toggle").click();
      await page.locator(".file-changes-view-toggle[aria-pressed='false']").waitFor();
      // Turn scope flat: rows are turn rows with the capture's status, no Git letter.
      assert.equal(await page.locator(".turn-change-row").count(), 3, "the turn scope's flat rows");
      assert.equal(await page.locator(".file-changes-scope-row").locator("xpath=..").locator("div[title='/repo/src/app.ts'] span").filter({ hasText: /^(M|U|D)$/ }).count(), 0, "no Git status letter on a history row");
      await page.locator(".turn-change-row[data-turn-change='added']").click();
      await page.waitForFunction(() => window.__opened.length === 7);
      assert.deepEqual((await lastOpened(page)).options.change, { sessionId: "s1", anchorEntryId: "u1", leafId: "leaf-1" });
      // Back to the Git scope: ChangeRows open the HEAD comparison.
      await page.locator(".file-changes-scope button", { hasText: "Git 变更" }).click();
      await page.getByText("guide.md", { exact: true }).click();
      await page.waitForFunction(() => window.__opened.length === 8);
      assert.deepEqual((await lastOpened(page)).options, { modeHint: "diff", __from: "explorer" });
      await page.screenshot({ path: `${out}/flat-${theme}-${width}.png` });
    });

    // --- Windows separators map back to the absolute path; folders open nothing ----------
    await step("windows", async () => {
      const host = page.locator("[data-testid=win-label]").locator("xpath=following-sibling::file-tree-container[1]");
      await host.waitFor();
      await host.locator("button[data-item-path='readme.md']").click();
      await page.waitForFunction(() => window.__opened.length === 9);
      assert.equal((await lastOpened(page)).path, "C:\\work\\repo\\readme.md", "the tree path `readme.md` maps back to the Windows absolute path");
      await host.locator("button[data-item-path='src/app.ts']").click();
      await page.waitForFunction(() => window.__opened.length === 10);
      assert.equal((await lastOpened(page)).path, "C:\\work\\repo\\src\\app.ts");
      await host.locator("button[data-item-path='src/']").click();
      await page.waitForTimeout(300);
      assert.equal(await openedCount(page), 10, "a folder row toggles and opens nothing");
    });

    // --- the project tree (the changes list yields to it): unchanged behaviour -----
    await step("project-tree", async () => {
      await page.locator(".fixture-toggle-changes").click();
      await page.locator("div[role='button'][title='/repo/src']").waitFor();
      assert.equal(await page.locator("file-tree-container.changed-files-tree").count(), 1, "only the Windows instance remains");
      const listsBefore = await page.evaluate(() => window.__lists.length);
      await page.locator("div[role='button'][title='/repo/src']").click();
      await page.locator("div[role='button'][title='/repo/src/app.ts']").waitFor();
      assert.ok((await page.evaluate(() => window.__lists)).includes("/repo/src"), "a folder lists when it opens, not before");
      assert.equal(await page.evaluate(() => window.__lists.includes("/repo/src/deep")), false, "nothing is listed ahead");
      await page.locator("div[role='button'][title='/repo/src/deep']").click();
      await page.getByText("empty", { exact: true }).waitFor();
      const linked = page.locator("div[role='button'][title='/repo/linked']");
      assert.match(await linked.locator("[aria-label]").first().getAttribute("aria-label"), /\/elsewhere\/project/, "an outside link is marked on its row");
      assert.equal(await page.evaluate(() => window.__lists.includes("/repo/linked")), false, "the link is listed only after it is allowed");
      await linked.click();
      await page.getByRole("button", { name: /允许浏览/ }).waitFor();
      assert.ok((await page.evaluate(() => window.__lists.length)) >= listsBefore + 2);
    });

    assert.deepEqual(errors, [], `no page errors (${theme}/${width})`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, `no horizontal overflow (${theme}/${width})`);
    runs.push(`${theme}/${width}`);
    await page.close();
  }
  console.log(`changed-files-tree: ${runs.length} viewport/theme runs passed (${runs.join(", ")})`);
} finally {
  await context.close();
  server.close();
}
