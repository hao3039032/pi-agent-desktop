// Desktop update sources e2e: the real "Version & Updates" card with a stubbed
// native shell. Nothing is downloaded or installed — the shell stub answers the
// check per route and records what the page asked for.
//
// Covers: the LW route is offered and labelled from the shell's own list; the
// card's verdict comes from the native check over the selected route; a route
// switch re-checks and drops the previous answer; a slow answer for the route
// the user left cannot overwrite the new one; saving the LW service re-checks;
// unavailable/invalid configurations show the shell's reason rather than a
// network story. Both themes at desktop and phone width.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { launchFixtureBrowser, serveFixture } from './fixture-browser.mjs';

const outDir = 'test-results/ui-update-sources';
await mkdir(outDir, { recursive: true });
const { server, url } = await serveFixture('e2e/update-sources.fixture.jsx', outDir);
const browser = await launchFixtureBrowser();
const results = [];

const calls = (page) => page.evaluate(() => window.__updateSourcesFixture.calls.map((call) => call.args?.source ?? call.command));

async function checksFor(page, source) {
  return page.evaluate(
    (id) => window.__updateSourcesFixture.calls
      .filter((call) => call.command === 'check_available_update' && call.args?.source === id).length,
    source,
  );
}

async function configure(page, { checks, sources }) {
  await page.evaluate(({ checks: nextChecks, sources: nextSources }) => {
    const state = window.__updateSourcesFixture;
    if (nextChecks) Object.assign(state.checks, nextChecks);
    if (nextSources) state.sources = nextSources;
    state.calls.length = 0;
  }, { checks, sources });
}

function routeSelect(page) {
  return page.getByRole('combobox', { name: '下载线路', exact: true });
}

/** What the card showed as its current version. */
async function currentVersionText(page) {
  return page.locator('.settings-update-row', { hasText: '当前版本' }).locator('dd').textContent();
}

/**
 * What the card looks like in this theme: the computed palette, not the stored
 * preference. The fixture mounts the app's real `useTheme()`, so this is the
 * same `data-theme`/`.dark` switch the application uses.
 */
async function palette(page) {
  return page.evaluate(() => {
    const card = document.querySelector('.settings-update-card');
    const body = getComputedStyle(document.body);
    const cardStyle = getComputedStyle(card);
    return {
      attribute: document.documentElement.dataset.theme,
      darkClass: document.documentElement.classList.contains('dark'),
      bodyBackground: body.backgroundColor,
      bodyColor: body.color,
      cardBackground: cardStyle.backgroundColor,
      cardColor: cardStyle.color,
      viewportWidth: window.innerWidth,
      cardWidth: Math.round(card.getBoundingClientRect().width),
      shellTheme: window.__updateSourcesFixture.calls.filter((call) => call.command === 'set_ui_theme').at(-1)?.args?.theme ?? null,
    };
  });
}

/** Mean RGB luminance, to compare the two palettes without pinning colours. */
function luminance(color) {
  const channels = (color.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
  return channels.reduce((sum, value) => sum + value, 0) / Math.max(1, channels.length);
}

const palettes = {};

try {
  for (const theme of ['dark', 'light']) {
    for (const width of [1280, 390]) {
      const page = await browser.newPage();
      // A persistent context (the E2E_BROWSER_EXECUTABLE path) ignores viewport
      // options passed to `newPage`; set it on the page or the "narrow" pass
      // would silently render at 1280.
      await page.setViewportSize({ width, height: 900 });
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.addInitScript((next) => {
        localStorage.setItem('pi-locale', 'zh-CN');
        // The preference the real theme hook reads on mount.
        localStorage.setItem('pi-theme', next);
        // The saved choice is the LW relay: the card must check through it
        // without depending on the server-side release notice.
        localStorage.setItem('pi-web:update-download-source', 'lw');
      }, theme);
      await page.goto(url);
      await page.waitForFunction(() => document.documentElement.dataset.fixtureReady === '1');
      const select = routeSelect(page);
      await select.waitFor();

      // 0. The palette is the one this iteration names, and it came from the
      //    app's own theme switch (a fixture that only wrote localStorage would
      //    leave <html> on the default palette and prove nothing).
      const colors = await palette(page);
      assert.equal(colors.attribute, theme, `${theme}: data-theme must be the tested palette`);
      assert.equal(colors.darkClass, theme === 'dark', `${theme}: the .dark class must follow`);
      assert.equal(colors.shellTheme, theme, `${theme}: the resolved palette must reach the shell`);
      assert.equal(colors.viewportWidth, width, `${theme}: the page must really be ${width} wide`);
      palettes[`${theme}:${width}`] = colors;

      // The card itself, in the palette this iteration is about, at both widths.
      await page.locator('.settings-update-card').screenshot({ path: `${outDir}/update-sources-${theme}-${width}.png` });

      // 1. The saved LW route is used for the check, and the card says what the
      //    shell answered (up to date here). The current version is the shell's
      //    own, not the build constant or the server's metadata.
      await page.getByText('当前已是最新版本。', { exact: true }).waitFor();
      assert.equal(await checksFor(page, 'lw'), 1, 'the saved lw route must be checked once');
      assert.match(await select.textContent(), /LW 中转/);
      assert.match(await currentVersionText(page), /v0\.8\.707/);
      // A packaged build must not read the server's release metadata at all:
      // that stale payload says 0.2.0 / available.
      assert.equal(
        await page.evaluate(() => window.__updateSourcesFixture.fetches.filter((url) => url.startsWith('/api/updates')).length),
        0,
        'the native card must not consult /api/updates',
      );

      // 2. A route switch re-checks over the newly selected route.
      await configure(page, {
        checks: { direct: { status: 'available', currentVersion: '0.8.707', latestVersion: '0.8.708', delay: 0 } },
      });
      await select.click();
      await page.getByRole('listbox').waitFor();
      // The open app-menu with every route enabled: the surface a user actually
      // picks from, captured rather than only the closed card.
      await page.getByRole('listbox').screenshot({ path: `${outDir}/update-sources-menu-${theme}-${width}.png` });
      await page.getByRole('option', { name: '仅 GitHub 直连', exact: true }).click();
      await page.getByText('检测到新版本。', { exact: true }).waitFor();
      assert.equal(await checksFor(page, 'direct'), 1);
      assert.equal(await checksFor(page, 'lw'), 0, 'a switch must not re-check the old route');
      assert.match(await page.locator('.settings-update-card').textContent(), /v0\.8\.708/);
      // The install button appears only because the shell said "available", and
      // is the only button in the card's action area (no separate recheck button).
      const sideButtons = page.locator('.settings-update-side button');
      assert.equal(await sideButtons.count(), 1, 'the card must render only the install button when an update is available');
      const install = page.getByRole('button', { name: '更新', exact: true });
      await install.waitFor();
      assert.equal(await page.evaluate(() => window.__updateSourcesFixture.calls.some((call) => call.command === 'install_available_update')), false);

      // 2b. Clicking the update button keeps it visible (disabled) and shows
      //     every progress phase (preparing -> downloading -> percent ->
      //     installing) at full readable opacity, locks the route picker, and
      //     restores the enabled button cleanly if the install fails.
      await install.click();
      const busyButton = page.locator('.settings-update-side button').first();
      await page.getByRole('button', { name: '正在准备更新…', exact: true }).waitFor();
      assert.equal(await busyButton.isDisabled(), true, 'update button must be disabled while preparing');
      assert.equal(await select.isDisabled(), true, 'route picker must lock while installing');
      assert.equal(
        await busyButton.evaluate((el) => getComputedStyle(el).opacity),
        '1',
        'progress button must stay at full opacity so download percentage remains readable',
      );
      await page.waitForFunction(() => window.__updateSourcesFixture.activeListeners === 1);
      assert.equal(await page.evaluate(() => window.__updateSourcesFixture.busyChanges.at(-1)), true);
      assert.equal(
        await page.evaluate(() => window.__updateSourcesFixture.calls.some((call) => call.command === 'install_available_update' && call.args?.source === 'direct')),
        true,
      );

      await page.evaluate(() => window.__emitUpdateProgress({
        phase: 'downloading',
        sourceHost: 'gh-proxy.com',
        downloadedBytes: 0,
        targetVersion: '0.8.708',
      }));
      await page.getByRole('button', { name: '正在下载…', exact: true }).waitFor();
      assert.equal(await busyButton.isDisabled(), true);
      assert.match(await busyButton.getAttribute('title') ?? '', /gh-proxy\.com/);

      await page.evaluate(() => window.__emitUpdateProgress({
        phase: 'downloading',
        sourceHost: 'gh-proxy.com',
        downloadedBytes: 42,
        totalBytes: 100,
        targetVersion: '0.8.708',
      }));
      await page.getByRole('button', { name: '正在下载 42%', exact: true }).waitFor();
      assert.equal(await busyButton.isDisabled(), true);

      await page.evaluate(() => window.__emitUpdateProgress({
        phase: 'installing',
        sourceHost: 'gh-proxy.com',
        downloadedBytes: 100,
        targetVersion: '0.8.708',
      }));
      await page.getByRole('button', { name: '正在安装并重启…', exact: true }).waitFor();
      assert.equal(await busyButton.isDisabled(), true);

      await page.evaluate(() => window.__settleInstall({
        error: {
          kind: 'transport',
          message: 'network lost',
          attemptedHosts: ['github.com'],
        },
      }));
      await page.getByRole('button', { name: '更新', exact: true }).waitFor();
      assert.equal(await busyButton.isDisabled(), false, 'failed install must restore the update button');
      assert.equal(await select.isDisabled(), false, 'failed install must unlock the route picker');
      await page.getByRole('alert').filter({ hasText: /github\.com/ }).waitFor();
      assert.equal(await page.evaluate(() => window.__updateSourcesFixture.activeListeners), 0, 'progress listener must unlisten after failure');
      assert.equal(await page.evaluate(() => window.__updateSourcesFixture.busyChanges.at(-1)), false);

      // 3. A slow answer for the route the user left cannot overwrite the new
      //    route's verdict.
      await configure(page, {
        checks: {
          lw: { status: 'available', currentVersion: '0.8.707', latestVersion: '0.9.900', delay: 700 },
          'mirror:gh-proxy.com': { status: 'upToDate', currentVersion: '0.8.707', delay: 0 },
        },
      });
      await select.click();
      await page.getByRole('listbox').waitFor();
      await page.getByRole('option', { name: 'LW 中转（需已保存的 LW 服务）', exact: true }).click();
      // Before the slow LW answer arrives, switch away again.
      await select.click();
      await page.getByRole('listbox').waitFor();
      await page.getByRole('option', { name: 'gh-proxy.com', exact: true }).click();
      await page.getByText('当前已是最新版本。', { exact: true }).waitFor();
      await page.waitForTimeout(900);
      assert.match(await page.locator('.settings-update-card').textContent(), /当前已是最新版本。/);
      assert.doesNotMatch(await page.locator('.settings-update-card').textContent(), /v0\.9\.900/, 'a stale answer must be dropped');
      assert.equal(await page.getByRole('button', { name: '更新', exact: true }).count(), 0);

      // 4. Saving the LW service re-checks only the LW route.
      await configure(page, {
        checks: { lw: { status: 'upToDate', currentVersion: '0.8.707', delay: 0 } },
      });
      await select.click();
      await page.getByRole('listbox').waitFor();
      await page.getByRole('option', { name: 'LW 中转（需已保存的 LW 服务）', exact: true }).click();
      await page.getByText('当前已是最新版本。', { exact: true }).waitFor();
      const before = await checksFor(page, 'lw');
      await page.evaluate(() => window.__notifyServiceSaved());
      await page.waitForFunction(
        (count) => window.__updateSourcesFixture.calls.filter((call) => call.command === 'check_available_update' && call.args?.source === 'lw').length > count,
        before,
      );

      // 5. An unusable LW configuration keeps the choice and shows the shell's
      //    own reason — never "GitHub is unreachable".
      await configure(page, {
        checks: {
          lw: {
            failure: {
              kind: 'credentials',
              message: 'The saved LW service address is not this build\'s relay origin, so the LW update relay is unavailable.',
              attemptedHosts: [],
            },
          },
        },
      });
      await page.evaluate(() => window.__notifyServiceSaved());
      await page.getByText(/The saved LW service address is not this build's relay origin/).waitFor();
      assert.match(await select.textContent(), /LW 中转/);
      assert.equal(await page.evaluate(() => window.__updateSourcesFixture.calls.some((call) => call.command === 'install_available_update')), false);
      // No recheck control (the card's second button was removed): a failed
      // verdict stays until the route changes or the service is saved again,
      // and the action area offers no button to press.
      assert.equal(await page.locator('.settings-update-side button').count(), 0, 'a failed check must not render a recheck or install button');

      // 6. An LW route the server says cannot authenticate is disabled, the
      //    saved choice stays (no rerouting), the reason is shown, and the
      //    shell is not asked to fail on it.
      await configure(page, { checks: { lw: { status: 'upToDate', currentVersion: '0.8.707', delay: 0 } } });
      await page.evaluate(() => { window.__updateSourcesFixture.availability = { available: false, reason: 'api-key' }; });
      const checksBeforeUnavailable = await checksFor(page, 'lw');
      await page.evaluate(() => window.__notifyServiceSaved());
      await page.getByText(/已保存的 LW Key 缺失或不是字面量 Key/).waitFor();
      assert.match(await select.textContent(), /LW 中转/);
      assert.equal(await checksFor(page, 'lw'), 0, 'a known-unusable lw route must not be sent to the shell');
      // The picker disables the unusable option, and the card offers no button.
      await select.click();
      await page.getByRole('listbox').waitFor();
      assert.equal(
        await page.getByRole('option', { name: /LW 中转.*当前不可用/ }).getAttribute('data-disabled'),
        '',
        'the unusable lw option must be disabled',
      );
      // The open menu in the disabled-LW state: the row a user cannot pick and
      // the notice that explains it are both on screen here.
      await page.getByRole('listbox').screenshot({ path: `${outDir}/update-sources-menu-disabled-${theme}-${width}.png` });
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('.settings-update-side button').count(), 0, 'a held LW route offers neither a recheck nor an install button');
      // Saving the configuration again (a usable key) brings the check back.
      await page.evaluate(() => { window.__updateSourcesFixture.availability = { available: true }; });
      await page.evaluate(() => window.__notifyServiceSaved());
      await page.waitForFunction(
        (count) => window.__updateSourcesFixture.calls.filter((call) => call.command === 'check_available_update' && call.args?.source === 'lw').length > count,
        checksBeforeUnavailable,
      );
      await page.getByText('当前已是最新版本。', { exact: true }).waitFor();

      assert.deepEqual(errors, []);
      results.push({ theme, width, palette: await palette(page), checks: await calls(page) });
      await page.close();
    }
  }

  // Regression: the v0.8.8 merge dropped setLoading(false) on the fallback
  // success path. Run the real component, not a source-string assertion.
  for (const mode of ['browser', 'no-key']) {
    for (const outcome of ['available', 'check-error', 'http-error']) {
      const page = await browser.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.addInitScript(() => localStorage.setItem('pi-locale', 'zh-CN'));
      await page.goto(`${url}/?mode=${mode}`);
      await page.waitForFunction(() => typeof window.__settleFallback === 'function');
      await page.getByText('正在检查 GitHub 发布…', { exact: true }).waitFor();
      assert.equal(await routeSelect(page).count(), 0);
      await page.evaluate((result) => {
        const component = {
          project: 'pi-agent-desktop', currentVersion: '0.8.8', latestVersion: '9.9.9',
          releaseStatus: 'available', updateAvailable: true,
          releaseUrl: 'https://github.com/hao3039032/pi-agent-desktop/releases/tag/v9.9.9',
          ...(result === 'check-error' ? { releaseStatus: 'error', latestVersion: null, releaseUrl: null, updateAvailable: false } : {}),
        };
        window.__settleFallback(result === 'http-error' ? 503 : 200, {
          components: [component],
          ...(result === 'check-error' ? { errors: [{ project: 'pi-agent-desktop', message: 'fixture upstream unavailable' }] } : {}),
        });
      }, outcome);
      const latest = page.locator('.settings-update-row', { hasText: '最新版本' }).locator('dd');
      if (outcome === 'available') {
        await latest.getByRole('link', { name: /v9\.9\.9/ }).waitFor();
        await page.getByText('检测到新版本。', { exact: true }).waitFor();
        assert.match(await latest.locator('a').getAttribute('href'), /\/tag\/v9\.9\.9$/);
      } else {
        await page.locator('.settings-update-status').filter({ hasText: '无法检查 GitHub 发布。' }).waitFor();
        assert.match(await latest.textContent(), /无法检查 GitHub 发布。/);
        assert.doesNotMatch(await latest.textContent(), /v9\.9\.9/);
        assert.equal(await page.locator('.settings-update-badge').count(), 0, 'failed checks must not advertise an upgrade');
      }
      assert.equal(await page.getByText('正在检查 GitHub 发布…', { exact: true }).count(), 0);
      assert.equal(await page.getByRole('button', { name: '更新', exact: true }).count(), 0);
      assert.equal(await page.evaluate(() => window.__updateSourcesFixture.calls.some((call) => call.command === 'check_available_update')), false);
      assert.deepEqual(errors, []);
      results.push({ mode, outcome });
      await page.close();
    }
  }

  // The two palettes have to be different, measurably: the previous version of
  // this script took two identical light screenshots while claiming both themes.
  for (const width of [1280, 390]) {
    const dark = palettes[`dark:${width}`];
    const light = palettes[`light:${width}`];
    assert.ok(dark && light, `both palettes must be captured at ${width}`);
    assert.notEqual(dark.bodyBackground, light.bodyBackground, `body background must differ at ${width}`);
    assert.notEqual(dark.cardBackground, light.cardBackground, `card background must differ at ${width}`);
    assert.ok(
      luminance(dark.bodyBackground) < luminance(light.bodyBackground),
      `dark must be darker at ${width}: ${dark.bodyBackground} vs ${light.bodyBackground}`,
    );
    assert.ok(
      luminance(dark.bodyColor) > luminance(light.bodyColor),
      `dark text must be lighter at ${width}: ${dark.bodyColor} vs ${light.bodyColor}`,
    );
  }
  // The narrow pass must be a real narrow layout, not the desktop one again.
  for (const theme of ['dark', 'light']) {
    assert.ok(
      palettes[`${theme}:390`].cardWidth < palettes[`${theme}:1280`].cardWidth,
      `${theme}: the 390 card must be narrower (${palettes[`${theme}:390`].cardWidth} vs ${palettes[`${theme}:1280`].cardWidth})`,
    );
  }

  await writeFile(`${outDir}/update-sources.json`, `${JSON.stringify({ results, palettes }, null, 2)}\n`);
  console.log('PASS: update sources — browser/no-key fallback success, upstream error and HTTP error settle loading; real dark/light palettes (data-theme, .dark, distinct computed colours), LW label, native-only version/verdict, check per route, install download progress display (preparing/downloading/percent/installing/error reset at full opacity), stale answer dropped, service-save invalidation, unavailable LW disabled with its reason and no shell call, credentials wording, no recheck button; card and open app-menu screenshots for both themes at 1280/390.');
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
