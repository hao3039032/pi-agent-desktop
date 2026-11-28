// Browser launch for the Pierre fixture e2e files (file-change-review,
// changed-files-tree). Playwright's own chromium when it is installed; an
// explicit executable (E2E_BROWSER_EXECUTABLE, e.g. a system Chrome) with a
// throwaway profile otherwise. Never the user's browser profile: the
// temporary profile directory is removed on close.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";

export async function launchFixtureBrowser(options = {}) {
  const executablePath = process.env.E2E_BROWSER_EXECUTABLE?.trim();
  if (executablePath) {
    const profile = await mkdtemp(join(tmpdir(), "pi-web-e2e-profile-"));
    const context = await chromium.launchPersistentContext(profile, {
      executablePath,
      headless: true,
      ...options,
    });
    const close = context.close.bind(context);
    context.close = async () => {
      await close();
      await rm(profile, { recursive: true, force: true });
    };
    return context;
  }
  return chromium.launch({ channel: process.env.E2E_BROWSER_CHANNEL || undefined, headless: true, ...options });
}

/**
 * Builds a fixture with esbuild and serves it with the app's stylesheets on
 * a loopback port. React's production build unless `nodeEnv` says otherwise:
 * `"development"` is the real dev server's React (warnings, StrictMode's
 * double render and double effect/ref cycles), for the fixtures that pin
 * behaviour the production build cannot show.
 */
export async function serveFixture(entry, outDir, { nodeEnv = "production" } = {}) {
  const { build } = await import("esbuild");
  const { mkdir, readFile } = await import("node:fs/promises");
  const { createServer } = await import("node:http");
  await mkdir(outDir, { recursive: true });
  await build({ entryPoints: [entry], bundle: true, platform: "browser", jsx: "automatic", outfile: `${outDir}/fixture.js`,
    define: { "process.env.NODE_ENV": JSON.stringify(nodeEnv) }, logLevel: "warning" });
  const script = await readFile(`${outDir}/fixture.js`);
  const css = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"].map((p) => readFile(p, "utf8"))))
    .map((s) => s.replace(/^@import[^;]*;/gm, "")).join("\n");
  const server = createServer((req, res) => {
    if (req.url === "/fixture.js") { res.setHeader("Content-Type", "application/javascript"); res.end(script); return; }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style><div id="root"></div><script src="/fixture.js"></script>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}
