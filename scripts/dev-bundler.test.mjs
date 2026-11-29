import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const { getNextDevArgs } = require("../bin/pi-web-node-args.js");
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("application development entry points share one explicit Webpack argument source", () => {
  assert.deepEqual(getNextDevArgs(), ["dev", "--webpack"]);
  assert.equal(pkg.scripts.dev, "next dev --webpack -H 127.0.0.1 -p 30141");
  assert.match(read("../scripts/web-dev.mjs"), /getNextDevArgs\(\), "-H", "127\.0\.0\.1"/);
  assert.match(read("../scripts/lan-server.mjs"), /mode === "dev" \? getNextDevArgs\(\) : \[mode\]/);
  assert.equal(pkg.scripts["dev:lan"], "node scripts/lan-server.mjs dev");
  assert.equal(pkg.scripts.web, "node scripts/web-dev.mjs");
});

test("desktop development inherits npm run dev rather than adding a second bundler flag", () => {
  assert.equal(pkg.scripts["desktop:dev"], "node scripts/desktop-dev.mjs --config src-tauri/tauri.dev.conf.json");
  const desktop = read("../scripts/desktop-dev.mjs");
  assert.match(desktop, /\[tauriCli, "dev", \.\.\.process\.argv\.slice\(2\)\]/);
  assert.doesNotMatch(desktop, /--webpack|--turbopack/);
  const tauri = JSON.parse(read("../src-tauri/tauri.conf.json"));
  assert.equal(tauri.build.beforeDevCommand, "npm run dev");
  const devConfig = JSON.parse(read("../src-tauri/tauri.dev.conf.json"));
  assert.equal(devConfig.build?.beforeDevCommand, undefined);
});

test("production commands do not inherit the development-only flag", () => {
  assert.equal(pkg.scripts.build, "next build --webpack");
  assert.equal(pkg.scripts.start, "next start -H 127.0.0.1 -p 30141");
  assert.equal(pkg.scripts["start:lan"], "node scripts/lan-server.mjs start");
  assert.match(read("../scripts/lan-server.mjs"), /mode === "dev" \? getNextDevArgs\(\) : \[mode\]/);
});

test("file-loading measures the application default and makes Turbopack an explicit diagnostic", () => {
  const source = read("../e2e/file-loading.mjs");
  assert.match(source, /process\.env\.E2E_DEV_BUNDLER \|\| "webpack"/);
  assert.match(source, /bundler === "turbopack" \? \[\] : \["--webpack"\]/);
  assert.match(source, /E2E_DEV_BUNDLER=turbopack node e2e\/file-loading\.mjs \(diagnostic only; known unmet\)/);
});
