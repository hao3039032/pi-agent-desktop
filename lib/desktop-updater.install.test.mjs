import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

// Bundle the real updater, replacing only native imports. Each import models
// an old lazy chunk that becomes unavailable once the installer replaces files.
const built = await build({
  entryPoints: [fileURLToPath(new URL("./desktop-updater.ts", import.meta.url))],
  bundle: true, write: false, format: "esm", platform: "browser", target: "es2022",
  plugins: [{
    name: "native-update-fixture",
    setup(build) {
      build.onResolve({ filter: /^@tauri-apps\// }, ({ path }) => ({ path, namespace: "native-fixture" }));
      build.onLoad({ filter: /.*/, namespace: "native-fixture" }, ({ path }) => ({
        contents: `
          const fixture = globalThis.__desktopUpdaterInstallTest;
          await fixture.load(${JSON.stringify(path)});
          export const invoke = fixture.invoke;
          export const listen = fixture.listen;
          export const relaunch = fixture.relaunch;
        `,
        loader: "js",
      }));
    },
  }],
});
let serial = 0;
async function fixture(t, { loadFailure = false, installed = true, installFailure, relaunchFailure } = {}) {
  const priorWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const priorFixture = Object.getOwnPropertyDescriptor(globalThis, "__desktopUpdaterInstallTest");
  t.after(() => {
    for (const [key, descriptor] of [["window", priorWindow], ["__desktopUpdaterInstallTest", priorFixture]]) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  Object.defineProperty(globalThis, "window", { configurable: true, value: { __TAURI_INTERNALS__: {} } });
  const events = [];
  let replaced = false;
  let progress;
  globalThis.__desktopUpdaterInstallTest = {
    async load(name) {
      events.push(`load:${name}`);
      if (replaced) throw new Error("Loading old chunk failed after installation");
      if (loadFailure && name === "@tauri-apps/plugin-process") throw new Error("Loading process chunk failed");
    },
    async listen(name, callback) {
      assert.equal(name, "pi-update-progress");
      progress = callback;
      events.push("listen");
      return async () => { events.push("unlisten"); };
    },
    async invoke(command, args) {
      assert.equal(command, "install_available_update");
      assert.deepEqual(args, { source: "direct" });
      events.push("install");
      progress({ payload: { phase: "downloading", downloadedBytes: 10, totalBytes: 10, sourceHost: "github.com", targetVersion: "0.8.706" } });
      if (installFailure) throw installFailure;
      replaced = installed;
      return { installed, targetVersion: "0.8.706", sourceHost: "github.com" };
    },
    async relaunch() {
      events.push("relaunch");
      assert.equal(replaced, true);
      if (relaunchFailure) throw new Error("native relaunch failed");
    },
  };
  const code = built.outputFiles[0].text + `\n// isolated module ${serial++}\n`;
  const updater = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
  return { events, run: () => updater.installLatestDesktopRelease(({ phase }) => events.push(`phase:${phase}`), { sourceId: "direct" }) };
}

test("the updater loads its restart chunk before installation replaces old assets", async (t) => {
  const { run, events } = await fixture(t);
  assert.deepEqual(await run(), { installed: true, targetVersion: "0.8.706", sourceHost: "github.com" });
  assert.equal(events[0], "phase:checking", "busy is armed before any lazy import");
  assert.ok(events.indexOf("load:@tauri-apps/plugin-process") < events.indexOf("install"));
  assert.deepEqual(events.slice(-3), ["phase:installing", "relaunch", "unlisten"]);
});

test("a missing restart chunk prevents installation rather than failing afterwards", async (t) => {
  const { run, events } = await fixture(t, { loadFailure: true });
  await assert.rejects(run(), /Loading process chunk failed/);
  assert.ok(!events.includes("install"));
  assert.ok(!events.includes("listen"));
});

test("no available update does not relaunch and releases the progress listener", async (t) => {
  const { run, events } = await fixture(t, { installed: false });
  assert.deepEqual(await run(), { installed: false });
  assert.ok(!events.includes("relaunch"));
  assert.equal(events.at(-1), "unlisten");
});

test("signature failures retain their kind, do not relaunch, and release the listener", async (t) => {
  const { run, events } = await fixture(t, { installFailure: { kind: "signature", message: "Invalid signature" } });
  await assert.rejects(run(), (error) => error.kind === "signature" && error.message === "Invalid signature");
  assert.ok(!events.includes("relaunch"));
  assert.equal(events.at(-1), "unlisten");
});

test("native relaunch failures are reported and still release the listener", async (t) => {
  const { run, events } = await fixture(t, { relaunchFailure: true });
  await assert.rejects(run(), /native relaunch failed/);
  assert.equal(events.at(-1), "unlisten");
});
