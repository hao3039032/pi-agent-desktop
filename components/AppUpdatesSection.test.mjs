import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const section = await readFile(new URL("./AppUpdatesSection.tsx", import.meta.url), "utf8");
const updater = await readFile(new URL("../lib/desktop-updater.ts", import.meta.url), "utf8");
// The fork layer is one file per language (lib/i18n/fork-messages); read all three as one text.
const locales = (await Promise.all(["en", "zh-CN", "zh-TW"].map((locale) => readFile(new URL(`../lib/i18n/fork-messages/${locale}.ts`, import.meta.url), "utf8")))).join("\n");
const native = await readFile(new URL("../lib/desktop-native.ts", import.meta.url), "utf8");
const availabilityRoute = await readFile(
  new URL("../app/api/desktop/update-availability/route.ts", import.meta.url),
  "utf8",
);

test("the download route picker is the shared AppSelect, labelled for screen readers", () => {
  // One spelling per concept: the aria-label and the visible label are the same
  // translated word, and the picker is the shared form component so the popup
  // matches every other application menu.
  assert.match(section, /<AppSelect\s+aria-label=\{t\("appSettings\.downloadRoute"\)\}/);
  assert.match(section, /id="settings-update-route-label">\s*\{t\("appSettings\.downloadRoute"\)\}/);
  assert.doesNotMatch(section, /<select[\s>]/i);
});

test("a route choice persists through APP_PREF_KEYS, never a free-text field", () => {
  // The preference store owns every fork localStorage key; the picker itself is
  // the only way to set one, so no arbitrary URL can be typed or pasted.
  assert.match(section, /APP_PREF_KEYS\.updateDownloadSource/);
  assert.match(section, /setPref\(APP_PREF_KEYS\.updateDownloadSource, next\)/);
  assert.match(section, /getPref\(APP_PREF_KEYS\.updateDownloadSource\) \|\| DEFAULT_UPDATE_SOURCE_ID/);
  assert.doesNotMatch(section, /updateDownloadSource[^\n]*JSON/);
});

test("the picker locks while an update is downloading and never unlocks the dialog", () => {
  // The route cannot change mid-download (the shell holds one install at a
  // time), and the busy state that keeps Settings open is driven by
  // upgradeProgress alone — the picker adds no second busy source.
  const picker = section.slice(section.indexOf("<AppSelect"), section.indexOf("</section>"));
  assert.match(picker, /disabled=\{Boolean\(upgradeProgress\)\}/);
  assert.match(section, /onBusyChange\?\.\(busy\)/);
});

test("a saved route missing from the build's list falls back to automatic, visibly", () => {
  // A mirror removed from a newer build must not silently reroute and must not
  // be sent to the shell (which would reject the unknown id).
  assert.match(section, /const staleRoute = routeId !== effectiveRouteId/);
  assert.match(section, /sourceId: effectiveRouteId/);
  assert.match(section, /appSettings\.downloadRouteStale/);
});

test("the picker only appears when the shell offered routes, with its own retry", () => {
  // Hidden in a browser and while the list is loading or failed; a failed list
  // shows an error and a retry, and installing then uses the automatic route.
  assert.match(section, /const showRoutePicker = \(updateSources\?\.length \?\? 0\) > 0/);
  assert.match(section, /appSettings\.downloadRouteLoadFailed/);
  assert.match(section, /setSourcesAttempt\(\(attempt\) => attempt \+ 1\)/);
  assert.match(section, /t\("common\.retry"\)/);
  assert.match(section, /isTauriDesktop\(\)/);
});

test("the hint states the option's scope instead of implying the notice above followed it", () => {
  // The version the card shows is the one the chosen route reports; the note
  // must not claim a server-side check still drives it.
  assert.match(section, /appSettings\.downloadRouteHint/);
  const hints = locales.match(/appSettings\.downloadRouteHint": "([^"]+)"/g) ?? [];
  assert.equal(hints.length, 3, "en, zh-CN and zh-TW must all name the scope");
  assert.ok(!hints.some((hint) => /server's own check/.test(hint)), "the old wording is gone");
});

test("every route word exists in all three locales", () => {
  for (const key of [
    "appSettings.downloadRoute",
    "appSettings.downloadRouteAuto",
    "appSettings.downloadRouteDirect",
    "appSettings.downloadRouteHint",
    "appSettings.downloadRouteStale",
    "appSettings.downloadRouteLoadFailed",
    "appSettings.downloadRouteLw",
    "appSettings.downloadRouteUnavailable",
    "appSettings.updateRouteUnavailable",
    "appSettings.updateRouteLwNotConfigured",
    "appSettings.updateRouteLwBaseUrl",
    "appSettings.updateRouteLwApiKey",
    "appSettings.updateRouteLwUnreadable",
    "appSettings.checkingUpdates",
  ]) {
    const occurrences = locales.split(`"${key}"`).length - 1;
    assert.equal(occurrences, 3, `${key} must exist in en, zh-CN and zh-TW`);
  }
});

test("mirror choices are named by the shell, not composed in the page", () => {
  // The page echoes the host the shell listed; it never assembles a mirror URL
  // or a host of its own.
  assert.match(section, /: source\.host \?\? source\.id/);
  assert.doesNotMatch(section, /https:\/\/\$\{/);
  assert.match(updater, /mirror:<host>/);
});

test("the packaged app's verdict comes from the shell's check over the chosen route", () => {
  // The card never gates its button on /api/updates, and a build whose GitHub
  // access is blocked must still check (and install) through the LW relay.
  assert.match(section, /checkDesktopUpdate\(effectiveRouteId\)/);
  assert.match(section, /const nativeChecks = desktop === true && showRoutePicker/);
  assert.match(section, /const updateAvailable = nativeChecks\s*\n?\s*\? nativeCheck\.status === "available"/);
  assert.match(section, /const canUpgrade = !upgradeProgress && nativeCheck\.status === "available"/);
  // …and it is re-decided when the route stops being usable: a verdict that
  // arrived before the availability answer changed must not leave an install
  // button for a route the card just disabled.
  assert.match(section, /&& nativeChecks && routeReady && !lwBlocked/);
  // A browser (or a build with no updater key) keeps the read-only information
  // and is offered no install button: `upgradeProgress` can only be armed from
  // that button, so the gate below never shows one there. While an install
  // runs the button must stay rendered (disabled) — it is where the download
  // percentage is shown; gating it on `canUpgrade` alone hid the progress.
  assert.match(section, /\{\(canUpgrade \|\| upgradeProgress\) && \(/);
  const installStart = section.indexOf("{(canUpgrade || upgradeProgress) && (");
  assert.ok(installStart >= 0, "install button guard must exist");
  const installTail = section.slice(installStart);
  const installEnd = installTail.indexOf("</ConfigButton>");
  assert.ok(installEnd > 0, "install button closing tag must exist");
  const installButton = installTail.slice(0, installEnd);
  assert.match(installButton, /disabled=\{!canUpgrade\}/);
  assert.match(installButton, /\{upgradeLabel\}/);
  // No recheck control, like upstream's card: the card carries the status
  // line and the install button only. A failed check is retried by switching
  // the route or by re-opening Settings, never by a second button here.
  assert.doesNotMatch(section, /updateCheckAgain|const recheck = |onClick=\{recheck\}/);
});

test("the server's release metadata is read only where the shell cannot answer", () => {
  // Fetching it unconditionally is what let a stale server-side "latest
  // release" replace the native route's verdict, versions and link.
  assert.match(
    section,
    /const fallbackInfo = desktop === false \|\| \(desktop === true && updateSources !== null && !showRoutePicker\)/,
  );
  assert.match(section, /if \(!fallbackInfo\) return;/);
  const fetch = section.slice(section.indexOf('fetch("/api/updates?refresh=1"'));
  assert.ok(fetch.length > 0);
  // The fetch is inside the guarded effect, not a bare mount effect.
  assert.equal(section.split('fetch("/api/updates?refresh=1"').length - 1, 1);
  // Highlights come from the server only in fallback mode.
  assert.match(section, /const releaseSummary = !nativeChecks && !loading && !loadError/);
});

test("the current version and the link are the shell's, not the server's", () => {
  // The packaged app reports its own version; the server's metadata is not
  // consulted for it.
  assert.match(section, /nativeCheck\.currentVersion\s*\n?\s*: APP_VERSION\)/);
  // Links are the fixed release list or the tag of the version the shell found.
  assert.match(section, /export function releaseTagUrl/);
  assert.match(section, /APP_RELEASES_URL\}\/tag\/v\$\{value\}/);
  assert.match(section, /const releaseHref = nativeChecks \? taggedReleaseUrl \?\? APP_RELEASES_URL/);
  assert.match(section, /const releaseUrl = nativeChecks \? APP_RELEASES_URL/);
  // A version that is not a plain version string never becomes a URL.
  assert.match(section, /const RELEASE_VERSION = \/\^\[0-9A-Za-z\]/);
});

test("a stale check cannot overwrite a newer one, and a route switch drops the old answer", () => {
  // Only the newest request may write state; a slow answer for a route the user
  // has left is dropped instead of being shown as the new route's result.
  assert.match(section, /const requestId = checkRequest\.current \+ 1;/);
  const guards = section.split("checkRequest.current !== requestId").length - 1;
  assert.equal(guards, 2, "both the success and the failure path must check the request id");
  // The previous route's verdict is cleared before the new check starts.
  const effect = section.slice(section.indexOf("const requestId = checkRequest.current + 1;"));
  assert.ok(
    effect.indexOf('setNativeCheck({ status: "checking" })') < effect.indexOf("checkDesktopUpdate("),
    "the card must clear the old verdict before asking",
  );
  // A route change arms the next request id immediately, so an answer already
  // in flight cannot land on the new route's card.
  const change = section.slice(section.indexOf("const handleRouteChange"));
  assert.ok(change.indexOf("checkRequest.current += 1") < change.indexOf("setPref("));
  assert.match(change, /setUpgradeError\(null\)/);
  // An unmount drops the answer too: every promise callback checks `cancelled`.
  assert.match(section, /let cancelled = false;/);
  assert.match(section, /if \(cancelled \|\| checkRequest\.current !== requestId\) return;/);
});

test("saving the LW service re-reads the routes and re-checks only the relay route", () => {
  assert.match(section, /subscribeServiceConfigSaved/);
  assert.match(section, /effectiveRouteId !== LW_UPDATE_SOURCE_ID/);
  assert.match(section, /setCheckAttempt\(\(attempt\) => attempt \+ 1\)/);
  // The saved service also decides whether the relay can authenticate.
  assert.match(section, /setAvailabilityAttempt\(\(attempt\) => attempt \+ 1\)/);
  assert.match(section, /setSourcesAttempt\(\(attempt\) => attempt \+ 1\)/);
});

test("an LW choice is disabled and explained when the saved service cannot authenticate", () => {
  // The label never composes an origin; availability is the server's own
  // non-sensitive verdict, computed by the same credential checks.
  assert.match(section, /source\.kind === "lw"/);
  assert.match(section, /appSettings\.downloadRouteLw/);
  assert.match(section, /source\.available === false \|\| lwUnavailable/);
  assert.match(section, /disabled: true/);
  assert.match(section, /updateAvailabilityNative\(\)/);
  assert.match(native, /fetch\("\/api\/desktop\/update-availability"/);
  // The route answers a reason and never the key.
  assert.match(availabilityRoute, /readUpdateAvailability/);
  assert.doesNotMatch(availabilityRoute, /readUpdateProxyCredential/);
  assert.match(availabilityRoute, /isDesktopBootstrapRequest/);
  // Whichever reason comes back has its own sentence.
  for (const key of ["updateRouteLwNotConfigured", "updateRouteLwBaseUrl", "updateRouteLwApiKey", "updateRouteLwUnreadable"]) {
    assert.match(section, new RegExp(`appSettings\\.${key}`), key);
  }
});

test("a known-unusable LW route is not checked, and the saved choice is never rerouted", () => {
  // No fallback: `lw` stays selected (it is still in the shell's list), the
  // shell is not asked to fail on a key we already know is unusable, and the
  // card says why instead of silently using another route.
  assert.match(section, /const lwBlocked = effectiveRouteId === LW_UPDATE_SOURCE_ID && lwUnavailable/);
  assert.match(section, /const routeReady = effectiveRouteId !== LW_UPDATE_SOURCE_ID/);
  assert.match(
    section,
    /if \(!routeReady\) \{\s*\n\s*\/\/[^\n]*\n(\s*\/\/[^\n]*\n)*\s*setNativeCheck\(\{ status: "idle" \}\);/,
  );
  assert.match(section, /lwBlocked \? t\("appSettings\.updateRouteUnavailable"\)/);
  // With the LW route held there is no install button to press either:
  // `canUpgrade` requires `!lwBlocked` regardless of line wrapping.
  assert.match(section, /const canUpgrade =[\s\S]*?!lwBlocked/);
  assert.match(section, /const lwReasonText = !lwUnavailable/);
});

test("a saved service invalidates the old check before the new key is read", () => {
  // The previous answer was produced from the key that just changed; keeping its
  // "available" on screen while the new key is read (and possibly found
  // unusable) would offer an install for a route that no longer works.
  const subscriber = section.slice(section.indexOf("useEffect(() => subscribeServiceConfigSaved"));
  assert.ok(
    subscriber.indexOf("checkRequest.current += 1") < subscriber.indexOf("setAvailabilityAttempt"),
    "the request id must be armed before the availability re-read",
  );
  assert.ok(subscriber.indexOf('setNativeCheck({ status: "idle" })') < subscriber.indexOf("setAvailabilityAttempt"));
  assert.ok(subscriber.indexOf("setUpgradeError(null)") < subscriber.indexOf("setAvailabilityAttempt"));
  // Only the relay route re-checks: no other route depends on the saved service.
  assert.match(subscriber, /serviceRecheck\.current = currentRouteId\.current === LW_UPDATE_SOURCE_ID/);
});

test("an up-to-date check shows the manifest's version when it named one", () => {
  // A local build can be ahead of the published release (or the manifest can be
  // newer but not for this platform): the card shows what the route reported,
  // and only falls back to the shell's own version when the manifest said
  // nothing.
  assert.match(section, /\? `v\$\{nativeCheck\.latestVersion \?\? nativeCheck\.currentVersion\}`/);
});

test("a credentials or auth failure keeps the shell's own sentence", () => {
  // These are verdicts about the saved LW configuration, not network outages:
  // describing them as "unreachable GitHub" would send the user to the wrong
  // place (there is no retry remedy for a wrong key).
  assert.match(section, /if \(error\.kind === "transport"\) return t\("appSettings\.updateDownloadUnreachable"/);
  assert.match(section, /if \(error\.kind === "manifest"\) return t\("appSettings\.updateManifestUnreadable"/);
  assert.match(section, /return error\.message;/);
});
