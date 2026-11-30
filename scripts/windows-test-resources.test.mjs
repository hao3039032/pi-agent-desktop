import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Execute the real build.rs after a stub tauri_build::build(). Tauri's resource
// compiler is tested by the Windows cargo gate; these cases pin our selection
// of its host-dependent output names without needing a Windows SDK.
const rustc = spawnSync("rustc", ["--version"], { encoding: "utf8" });
test("Windows test resources accept MSVC/cross and Windows-GNU output names, and fail clearly if missing", {
  skip: rustc.error?.code === "ENOENT" ? "rustc is not installed" : false,
}, () => {
  assert.equal(rustc.status, 0, rustc.stderr);
  const dir = mkdtempSync(join(tmpdir(), "pi-test-resource-"));
  try {
    const source = readFileSync(new URL("../src-tauri/build.rs", import.meta.url), "utf8");
    const driver = join(dir, "build.rs");
    const binary = join(dir, process.platform === "win32" ? "build.exe" : "build");
    writeFileSync(driver, `mod tauri_build { pub fn build() {} }\n${source}`);
    const compiled = spawnSync("rustc", ["--edition=2021", driver, "-o", binary], { encoding: "utf8" });
    assert.equal(compiled.status, 0, compiled.stderr);
    const run = (os) => spawnSync(binary, [], {
      env: { ...process.env, OUT_DIR: dir, CARGO_CFG_TARGET_OS: os }, encoding: "utf8",
    });
    const linux = run("linux");
    assert.equal(linux.status, 0, linux.stderr);
    assert.equal(linux.stdout, "");
    const missing = run("windows");
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /tauri-build did not produce resource\.lib or libresource\.a/);
    for (const name of ["resource.lib", "libresource.a"]) {
      writeFileSync(join(dir, name), "fixture resource");
      const result = run("windows");
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), `cargo:rustc-link-search=native=${dir}`);
      rmSync(join(dir, name));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only the Windows lib-test harness links the extra resource", () => {
  const source = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
  assert.match(source, /#\[cfg\(all\(test, target_os = "windows"\)\)\]\s*#\[link\(name = "resource", kind = "static"\)\]\s*extern "C" \{\}/);
  const build = readFileSync(new URL("../src-tauri/build.rs", import.meta.url), "utf8");
  assert.doesNotMatch(build, /println!\("cargo:rustc-link-arg/);
});
