import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

const root = process.cwd();
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });

test("no local Rust build output is tracked, while source trees remain eligible", () => {
  const tracked = git("ls-files", "crates/**").split("\n").filter(Boolean);
  assert.deepEqual(tracked.filter((file) => file.split("/").includes("target")), []);
  const ignored = execFileSync("git", ["check-ignore", "-v", "crates/management-host/target/.rustc_info.json"], { cwd: root, encoding: "utf8" });
  assert.match(ignored, /crates\/\*\*\/target\//);
  assert.throws(() => git("check-ignore", "-q", "crates/management-host/src/lib.rs"), /Command failed/);
  // Fixture-cache existence is intentionally machine-local, not a CI invariant.
  // A clean clone has no cache; this test runs identically there.
});

test("the upstream demo site stays deleted", () => {
  // Upstream deleted demo/ with the modules this fork never wired in (abcwyc v0.9.1); its
  // icons, which this guard once kept byte-identical, went with it. scripts/deleted-upstream-files.test.mjs
  // lists the rest.
  assert.equal(git("ls-files", "demo/**").trim(), "", "a merge brought the demo site back; delete it again");
  assert.equal(existsSync(join(root, "demo")), false, "no untracked demo copy either");
});

test("the bundled pi-web pin agrees with the packaged pi-web version", () => {
  const pins = JSON.parse(readFileSync(join(root, "scripts/release-component-pins.json"), "utf8"));
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(pins["pi-web"].version, pkg.version);
});

// The runner exports this to its own test files; inherited unchanged, a nested
// `node --test` skips the file and exits 0, which would make this guard vacuous.
const cleanEnv = { ...process.env, PI_WEB_INTEGRITY_NESTED: "1" };
delete cleanEnv.NODE_TEST_CONTEXT;

/** What the next commit will contain: index paths, working-tree bytes. */
function materializePendingTree(scratch) {
  for (const file of git("ls-files", "-z").split("\0").filter(Boolean)) {
    mkdirSync(dirname(join(scratch, file)), { recursive: true });
    copyFileSync(join(root, file), join(scratch, file));
  }
  execFileSync("git", ["-C", scratch, "add", "-A"]);
}

test("a clean checkout with no local Rust cache passes these integrity checks", {
  skip: process.env.PI_WEB_INTEGRITY_NESTED === "1" ? "already running inside the clean checkout" : false,
}, () => {
  const scratch = mkdtempSync(join(tmpdir(), "pi-web-merge-integrity-"));
  execFileSync("git", ["init", "-q", scratch]);
  materializePendingTree(scratch);
  // The copy carries neither this machine's ignored build output nor any object
  // from a remote/upstream ref, so the checks below cannot lean on either.
  assert.equal(git("-C", scratch, "ls-files", "crates/**").includes("/target/"), false);
  assert.equal(statSync(join(scratch, "crates/management-host/target/.rustc_info.json"), { throwIfNoEntry: false }), undefined);
  execFileSync(process.execPath, ["--test", join(root, "scripts/merge-tree-integrity.test.mjs")], { cwd: scratch, stdio: "pipe", env: cleanEnv });
});

test("only the dynamic manifest route remains", () => {
  assert.equal(statSync(join(root, "app/manifest.ts"), { throwIfNoEntry: false }), undefined);
  assert.equal(readFileSync(join(root, "app/manifest.webmanifest/route.ts"), "utf8").includes("MetadataRoute"), true);
});
