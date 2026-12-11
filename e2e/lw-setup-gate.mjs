/**
 * Fresh LW profiles show the distro service setup gate
 * (`components/distro/DistroSetupGate.tsx`, "Connect to the service" / "连接服务" / "連線服務")
 * over the page until `/api/distro` reports the service configured or the user picks
 * "Later" / "稍后" / "稍後"; the choice lives in component state, so every full navigation
 * brings the gate back. Upstream's scripts never meet it.
 *
 * `hideLwSetupGate()` answers the status request as configured, so the gate never renders:
 * prefer it (a `BrowserContext`, or a `page` whose context it takes). `dismissSetupGate()`
 * clicks "Later" after a navigation, for a page whose requests are not routed.
 */
export async function hideLwSetupGate(target) {
  const context = typeof target.route === "function" ? target : target.context();
  await context.route("**/api/distro", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ providerId: "e2e", providerName: "e2e", configured: true, baseUrl: "", hasApiKey: true, npmMirror: false }),
  }));
}

export async function dismissSetupGate(page) {
  const gate = page.getByRole("dialog", { name: /^(Connect to the service|连接服务|連線服務)$/ });
  await gate.waitFor({ state: "visible", timeout: 1500 }).catch(() => {});
  const later = gate.getByRole("button", { name: /^(Later|稍后|稍後)$/ });
  if (await later.isVisible().catch(() => false)) {
    await later.click();
    await gate.waitFor({ state: "hidden" }).catch(() => {});
  }
}

/**
 * The fork's interface defaults to Simplified Chinese and ignores the browser's language
 * (`readInitialLocale()` in hooks/useI18n.tsx); upstream's scripts read English UI text.
 * Runs in every frame of the context: a sandboxed `about:srcdoc` document has no localStorage.
 */
export async function forceLwEnglishLocale(target) {
  const context = typeof target.addInitScript === "function" && typeof target.newPage === "function" ? target : target.context();
  await context.addInitScript(() => {
    try { localStorage.setItem("pi-locale", "en"); } catch { /* sandboxed frame: no storage */ }
  });
}

/** Both adaptations for a context (or a page): the gate never shows and the UI reads English. */
export async function adaptLwPage(target) {
  await hideLwSetupGate(target);
  await forceLwEnglishLocale(target);
}
