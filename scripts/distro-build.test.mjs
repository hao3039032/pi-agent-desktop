import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { scanPayload } from "./packaged-payload.mjs";
import { mediaArtifacts, stageMediaTools } from "./distro-ffmpeg.mjs";
import {
  distroResources,
  distroVersion,
  isMirrorHost,
  updateMirrorEndpoints,
  updateMirrorEnv,
  updateMirrorList,
  updateProxyBase,
  updateProxyConfig,
} from "./distro-build-config.mjs";
import { compareVersions } from "./release-components.mjs";
import { seedInstallArgs, seedInstallEnv, seedPackageGroups, seedRelativePath, stageReadExt } from "./distro-seed.mjs";

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));

// LW layer over upstream's payload scan (DEFECT-000089). The distro stages
// pi / pi-seed / git / ripgrep under src-tauri/resources, some of them before
// the trace (ripgrep on macOS) and all of them on a second local run, so they
// must stay in the trace excludes and in the scanner's `build-output` rule.
// Both lists are upstream's files: a merge that rewrites either one drops the
// distro entries without a conflict worth noticing, hence this pin.
test("the distro's own stagings stay out of the traced server and fail the scan if they get in", async () => {
  const stagings = ["pi", "pi-seed", "git", "ripgrep"];
  const nextConfig = await readFile(join(rootDir, "next.config.ts"), "utf8");
  for (const name of stagings) {
    assert.ok(
      nextConfig.includes(`"src-tauri/resources/${name}/**"`),
      `next.config.ts outputFileTracingExcludes lost src-tauri/resources/${name}/**`,
    );
  }

  const root = await mkdtemp(join(tmpdir(), "distro-payload-"));
  try {
    const files = {
      ...Object.fromEntries(stagings.map((name) => [`server/src-tauri/resources/${name}/leftover`, "x"])),
      // The seed's jose ships a PEM marker as a parser literal: allowlisted
      // where it is staged, never a finding there.
      "pi-seed/npm/node_modules/jose/dist/webapi/key/import.js": "if (pem.indexOf('-----BEGIN PRIVATE KEY-----') !== 0) throw new TypeError()",
      // The stagings themselves, at the payload root, are the payload.
      "pi/pi": "binary",
      "ripgrep/rg": "binary",
    };
    for (const [path, content] of Object.entries(files)) {
      const full = join(root, ...path.split("/"));
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, content);
    }
    const result = await scanPayload(root);
    assert.deepEqual(
      result.findings.map((finding) => `${finding.rule} ${finding.path}`).sort(),
      stagings.map((name) => `build-output server/src-tauri/resources/${name}/leftover`).sort(),
    );
    assert.deepEqual(result.allowed.map((entry) => entry.path), ["pi-seed/npm/node_modules/jose/dist/webapi/key/import.js"]);
    // The distro release scans the seed on its own root; the same file must
    // be allowlisted there, and jose anywhere else must stay a finding.
    const seedOnly = await scanPayload(join(root, "pi-seed"));
    assert.deepEqual(seedOnly.findings, []);
    const elsewhere = join(root, "server", "node_modules", "jose", "dist", "webapi", "key");
    await mkdir(elsewhere, { recursive: true });
    await writeFile(join(elsewhere, "import.js"), "'-----BEGIN PRIVATE KEY-----'");
    const withServerJose = await scanPayload(root);
    assert.ok(withServerJose.findings.some((finding) => finding.path === "server/node_modules/jose/dist/webapi/key/import.js"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runtime dependencies are installed without joining the Pi package manifest", () => {
  const groups = seedPackageGroups({
    packages: ["npm:pi-subagents"],
    runtimePackages: ["npm:@anthropic-ai/sandbox-runtime"],
  });
  assert.deepEqual(groups.packages, ["npm:pi-subagents"]);
  assert.deepEqual(groups.runtimePackages, ["npm:@anthropic-ai/sandbox-runtime"]);
  assert.deepEqual(groups.all, [...groups.packages, ...groups.runtimePackages]);
  assert.deepEqual(seedPackageGroups({ packages: [] }).runtimePackages, []);
  assert.throws(() => seedPackageGroups({
    packages: ["npm:@scope/pkg@1"], runtimePackages: ["npm:@scope/pkg@2"],
  }), /duplicate install paths/);
});

// Drift guard for the pinned plan template: pi's updater (1.5.0) never
// installs a version-pinned npm spec it considers current — on a fresh
// staging, a bare `update --extensions` pass silently ships without it
// (verified against pi 1.5.0: the unpinned spec installs, the pinned one is
// skipped, `pi install <pinned spec>` installs). The seed must therefore run
// one `pi install` per listed source, the pinned package included.
test("every public distro source is installed per package, so the pinned plan template is not skipped", async () => {
  const distro = JSON.parse(await readFile(join(rootDir, "distro", "distro.json"), "utf8"));
  const pinned = distro.packages.find((source) => /^npm:@codella\/pi-prompt-plan@\d/.test(source));
  assert.ok(pinned, "the plan template must stay version-pinned in distro.json");
  const groups = seedPackageGroups(distro);
  const runs = seedInstallArgs(groups, "/node");
  const readExt = "git:github.com/hao3039032/read_ext";
  assert.ok(groups.packages.includes(readExt));
  assert.match(distro.readExtCommit, /^[a-f0-9]{40}$/);
  const publicGroups = seedPackageGroups(distro, { publicOnly: true });
  assert.deepEqual(publicGroups.all, groups.all.filter((source) => source !== readExt));
  assert.deepEqual(runs, publicGroups.all.map((source) => ["/node", "install", source]));
  assert.ok(runs.some((args) => args.join(" ") === `/node install ${pinned}`), "the pinned spec gets its own install");
  assert.ok(!runs.some((args) => args.includes("update")), "no update pass that would skip the pinned spec");
  assert.ok(!runs.some((args) => args.includes("--local")), "installs stay personal-scope (agent dir), never project settings");
});

test("read_ext ships an independently pinned FFmpeg pair for the target, not the build host", () => {
  const hashes = new Set();
  for (const [triple, suffix] of [
    ["x86_64-apple-darwin", "osx-x64"], ["aarch64-apple-darwin", "osx-arm64"],
    ["x86_64-pc-windows-msvc", "win-x64.exe"], ["x86_64-unknown-linux-gnu", "linux-x64"],
  ]) {
    const pair = mediaArtifacts(triple);
    assert.equal(pair.length, 2);
    for (const [index, tool] of ["ffmpeg", "ffprobe"].entries()) {
      const { name, url, sha256 } = pair[index];
      assert.equal(name, tool + (suffix.endsWith(".exe") ? ".exe" : ""));
      assert.ok(url.endsWith("/" + tool + "-" + suffix));
      assert.match(sha256, /^[a-f0-9]{64}$/);
      hashes.add(sha256);
    }
  }
  assert.equal(hashes.size, 8);
  assert.throws(() => mediaArtifacts("unrecognized"), /Unsupported FFmpeg target/);
});

test("read_ext packaging rejects corrupt downloads before writing or running them", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "media-stage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(stageMediaTools(root, "x86_64-apple-darwin", async () => new Response("corrupt")), /SHA-256 mismatch/);
  assert.deepEqual(await readdir(root), []);
});

test("private read_ext staging exports only pinned runtime files, not the dirty checkout or credentials", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "read-ext-stage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checkout = join(root, "private");
  await mkdir(join(checkout, "src"), { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: checkout, encoding: "utf8" }).trim();
  git("init", "--quiet");
  await writeFile(join(checkout, "package.json"), JSON.stringify({ name: "read_ext", pi: { extensions: ["./src/index.ts"] } }));
  await writeFile(join(checkout, "src/index.ts"), "pinned");
  await writeFile(join(checkout, "internal.txt"), "not distributed");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", "fixture");
  const sha = git("rev-parse", "HEAD");
  await writeFile(join(checkout, "src/index.ts"), "dirty");
  assert.throws(() => stageReadExt(root, "main", checkout), /readExtCommit/);
  stageReadExt(root, sha, checkout);
  const target = join(root, "git/github.com/hao3039032/read_ext");
  assert.deepEqual((await readdir(target)).sort(), ["package.json", "src"]);
  assert.equal(await readFile(join(target, "src/index.ts"), "utf8"), "pinned");
});

// The installs run from the repo root (cwd of scripts/distro-seed.mjs), so
// their isolation must come from the environment: PI_CODING_AGENT_DIR points
// pi's personal settings at the throwaway staging dir, and an offline host
// must not silently skip the installs.
test("the install environment is pinned to the throwaway agent dir", () => {
  const env = seedInstallEnv("/tmp/pi-seed-staging", { PI_OFFLINE: "1", PATH: "/usr/bin" });
  assert.equal(env.PI_CODING_AGENT_DIR, "/tmp/pi-seed-staging");
  assert.equal(env.PI_OFFLINE, undefined);
  assert.equal(env.PATH, "/usr/bin");
});

test("distro versions sort between upstream releases", () => {
  assert.equal(distroVersion("0.4.8", 1), "0.4.801");
  assert.equal(distroVersion("0.4.8", 0), "0.4.800");
  assert.equal(distroVersion("0.4.10", 3), "0.4.1003");
  // after upstream 0.4.8 + any revision, before upstream 0.4.9
  assert.ok(Number(distroVersion("0.4.8", 99).split(".")[2]) < Number(distroVersion("0.4.9", 0).split(".")[2]));
  assert.throws(() => distroVersion("0.4.8", 100));
  assert.throws(() => distroVersion("0.4.8-beta.1", 1));
});

test("a .0 base encodes its revision as a prerelease suffix", () => {
  // X.Y.(0*100+R) would collide with upstream's own patch space.
  assert.equal(distroVersion("0.5.0", 1), "0.5.0-rev.1");
  assert.equal(distroVersion("0.5.0", 12), "0.5.0-rev.12");
  assert.equal(distroVersion("0.5.0", 0), "0.5.0-rev.0");
  // The suffix must keep the distro stream monotonic for the updater:
  // entering a .0 base from an older stable,
  assert.ok(compareVersions(distroVersion("0.6.0", 1), "0.5.209") > 0);
  // rebuilds on the same base (numeric identifiers: rev.10 > rev.9),
  assert.ok(compareVersions(distroVersion("0.6.0", 10), distroVersion("0.6.0", 9)) > 0);
  // and leaving it for the next upstream patch's first distro release.
  assert.ok(compareVersions(distroVersion("0.6.1", 1), distroVersion("0.6.0", 99)) > 0);
  // It also never equals an upstream tag.
  assert.ok(compareVersions(distroVersion("0.5.0", 0), "0.5.0") !== 0);
});

test("distro resources extend the upstream list per platform", () => {
  assert.deepEqual(distroResources("windows", ["resources/server", "resources/node"]),
    ["resources/server", "resources/node", "resources/pi-seed", "resources/pi", "resources/git"]);
  assert.deepEqual(distroResources("macos", ["resources/server"]),
    ["resources/server", "resources/pi-seed", "resources/pi", "resources/node", "resources/ripgrep"]);
  assert.deepEqual(distroResources("linux", ["resources/server", "resources/node"]),
    ["resources/server", "resources/node", "resources/pi-seed", "resources/pi"]);
});

test("seed paths match where pi installs each source", () => {
  assert.equal(seedRelativePath("npm:pi-subagents"), "npm/node_modules/pi-subagents");
  assert.equal(seedRelativePath("npm:@scope/pkg@^1"), "npm/node_modules/@scope/pkg");
  assert.equal(seedRelativePath("git:github.com/o/repo@v1"), "git/github.com/o/repo");
  assert.throws(() => seedRelativePath("./local"));
});

test("distro.json updateMirrors is the one list, validated at build time", () => {
  assert.deepEqual(updateMirrorList(["gh-proxy.com", "https://ghproxy.cn/"]), ["gh-proxy.com", "ghproxy.cn"]);
  assert.deepEqual(updateMirrorList(undefined), []);
  assert.deepEqual(updateMirrorList([]), []);
  // The value the native installer compiles in must match the manifest
  // endpoints, so both legs of an update name the same hosts.
  assert.equal(updateMirrorEnv(["gh-proxy.com", "ghproxy.cn"]), "gh-proxy.com,ghproxy.cn");
  assert.throws(() => updateMirrorList(["https://evil.example/path"]), /not a host/);
  assert.throws(() => updateMirrorList(["localhost"]), /not a host/);
  assert.throws(() => updateMirrorList([42]), /strings/);
  assert.throws(() => updateMirrorList("gh-proxy.com"), /must be an array/);
});

test("updater mirror endpoints are the prefixed latest.json URLs", () => {
  assert.deepEqual(updateMirrorEndpoints(["gh-proxy.com", "ghproxy.cn/"], "hao3039032/pi-agent-desktop"), [
    "https://gh-proxy.com/https://github.com/hao3039032/pi-agent-desktop/releases/latest/download/latest.json",
    "https://ghproxy.cn/https://github.com/hao3039032/pi-agent-desktop/releases/latest/download/latest.json",
  ]);
  // No mirrors configured → direct-only, unchanged release feed.
  assert.deepEqual(updateMirrorEndpoints(undefined, "hao3039032/pi-agent-desktop"), []);
  assert.deepEqual(updateMirrorEndpoints([], "hao3039032/pi-agent-desktop"), []);
  // A non-host entry fails the build loudly instead of shipping a broken endpoint.
  assert.throws(() => updateMirrorEndpoints(["https://evil.example/path"], "r"), /not a host/);
  assert.throws(() => updateMirrorEndpoints([42], "r"), /strings/);
});

// The LW update relay is one configuration source: the shell compiles the base
// in, the credential channel reads the same two fields. A shape that could be
// read as a second URL fails the release build.
test("distro.json updateProxy is validated and compiled into the shell", async () => {
  assert.deepEqual(updateProxyConfig(undefined), null);
  assert.deepEqual(
    updateProxyConfig({ serviceOrigin: "https://ai-new-api.91prize.com", pathPrefix: "/pi-agent-desktop" }),
    { serviceOrigin: "https://ai-new-api.91prize.com", pathPrefix: "/pi-agent-desktop" },
  );
  assert.equal(
    updateProxyBase({ serviceOrigin: "https://ai-new-api.91prize.com/", pathPrefix: "/pi-agent-desktop" }),
    "https://ai-new-api.91prize.com/pi-agent-desktop",
  );
  assert.equal(updateProxyBase(undefined), "");

  for (const [label, value, reason] of [
    ["http origin", { serviceOrigin: "http://gw.example", pathPrefix: "/p" }, /must be https/],
    ["credentials", { serviceOrigin: "https://user:pw@gw.example", pathPrefix: "/p" }, /credentials/],
    ["port", { serviceOrigin: "https://gw.example:8443", pathPrefix: "/p" }, /port/],
    ["query", { serviceOrigin: "https://gw.example/?x=1", pathPrefix: "/p" }, /query or fragment/],
    ["fragment", { serviceOrigin: "https://gw.example/#x", pathPrefix: "/p" }, /query or fragment/],
    ["path on origin", { serviceOrigin: "https://gw.example/relay", pathPrefix: "/p" }, /must not carry a path/],
    ["explicit default port", { serviceOrigin: "https://gw.example:443", pathPrefix: "/p" }, /must not name a port/],
    ["dot segment", { serviceOrigin: "https://gw.example/a/../", pathPrefix: "/p" }, /`\.` or `\.\.` segment/],
    ["trailing dot segment", { serviceOrigin: "https://gw.example/x/..", pathPrefix: "/p" }, /`\.` or `\.\.` segment/],
    ["encoded dot segment", { serviceOrigin: "https://gw.example/%2e/", pathPrefix: "/p" }, /`\.` or `\.\.` segment/],
    ["single-label host", { serviceOrigin: "https://localhost", pathPrefix: "/p" }, /not a host/],
    ["missing slash", { serviceOrigin: "https://gw.example", pathPrefix: "p" }, /one path segment/],
    ["trailing slash", { serviceOrigin: "https://gw.example", pathPrefix: "/p/" }, /one path segment/],
    ["nested path", { serviceOrigin: "https://gw.example", pathPrefix: "/a/b" }, /one path segment/],
    ["empty prefix", { serviceOrigin: "https://gw.example", pathPrefix: "" }, /one path segment/],
    ["missing origin", { pathPrefix: "/p" }, /must be a string/],
    ["unknown key", { serviceOrigin: "https://gw.example", pathPrefix: "/p", target: "https://x" }, /unknown key/],
    ["array", [], /must be an object/],
  ]) {
    assert.throws(() => updateProxyConfig(value), reason, label);
  }

  const shipped = updateProxyConfig(
    JSON.parse(await readFile(new URL("../distro/distro.json", import.meta.url), "utf8")).updateProxy,
  );
  assert.ok(shipped, "this distribution ships the LW relay");
  assert.equal(shipped.serviceOrigin, "https://ai-new-api.91prize.com");
  assert.equal(shipped.pathPrefix, "/pi-agent-desktop");

  const buildConfig = await readFile(new URL("./distro-build-config.mjs", import.meta.url), "utf8");
  const shell = await readFile(new URL("../src-tauri/src/update_proxy.rs", import.meta.url), "utf8");
  assert.match(buildConfig, /appendFileSync\(process\.env\.GITHUB_ENV, `PI_AGENT_DESKTOP_UPDATE_PROXY=/);
  assert.match(buildConfig, /updateProxyBase\(distro\.updateProxy\)/);
  assert.match(shell, /option_env!\("PI_AGENT_DESKTOP_UPDATE_PROXY"\)/);
});

test("the same distro.json list reaches both the manifest and the shell", async () => {
  // The build step hands the shell its mirrors through $GITHUB_ENV, and the
  // shell reads exactly that variable name at compile time. Asserting both
  // sides here keeps the two legs of an update from drifting apart.
  const buildConfig = await readFile(new URL("./distro-build-config.mjs", import.meta.url), "utf8");
  const installer = await readFile(
    new URL("../src-tauri/src/update_install.rs", import.meta.url),
    "utf8",
  );
  assert.match(buildConfig, /appendFileSync\(process\.env\.GITHUB_ENV, `PI_AGENT_DESKTOP_UPDATE_MIRRORS=/);
  assert.match(installer, /option_env!\("PI_AGENT_DESKTOP_UPDATE_MIRRORS"\)/);
  // Both read the field from the distribution config, not a second list.
  assert.match(buildConfig, /updateMirrorEnv\(distro\.updateMirrors\)/);
  assert.match(buildConfig, /updateMirrorEndpoints\(distro\.updateMirrors, branding\.repository\)/);
  // The packaged server gets the file itself, so it resolves the same list.
  const prepare = await readFile(new URL("./prepare-desktop.mjs", import.meta.url), "utf8");
  assert.match(prepare, /copyFile\(join\(rootDir, "distro", "distro\.json"\), join\(serverResourcesDir, "distro\.json"\)\)/);
});

// The release build, the server and the shell each validate `updateMirrors`
// with their own copy of the rules. These cases are duplicated verbatim in
// lib/update-mirrors.test.mjs and src-tauri/src/update_install.rs so a value
// one side accepts cannot be silently dropped by another.
const ACCEPTED_MIRRORS = ["gh-proxy.com", "ghproxy.cn", "mirror.example.org:8443", "a-b.c-d.example"];
const REJECTED_MIRRORS = [
  "", "localhost", "gh-proxy.com/", "https://gh-proxy.com", "gh-proxy.com/https://github.com",
  "user:pass@gh-proxy.com", "-bad.example.com", "bad-.example.com", "bad..example.com",
  "gh-proxy.com:abc", "gh-proxy.com:123456", "gh-proxy.com:0", "gh-proxy.com:65536",
  "with space.example.com",
];

test("mirror hosts use the same accept/reject rules as the server and the shell", () => {
  for (const host of ACCEPTED_MIRRORS) assert.equal(isMirrorHost(host), true, host);
  for (const host of REJECTED_MIRRORS) assert.equal(isMirrorHost(host), false, host);
});

test("a mirror list is normalized, but duplicates and overflow fail the build", () => {
  assert.deepEqual(updateMirrorList(["https://GH-Proxy.com/", " ghproxy.cn "]), ["gh-proxy.com", "ghproxy.cn"]);
  assert.deepEqual(updateMirrorList(undefined), []);
  assert.throws(() => updateMirrorList(["a.com", "a.com"]), /repeats a mirror/);
  assert.throws(() => updateMirrorList(["a.com", "b.com", "c.com", "d.com"]), /at most 3/);
  assert.throws(() => updateMirrorList(["gh-proxy.com:0"]), /not a host/);
});

test("the shell pins the repository this build releases from", async () => {
  const { readFile } = await import("node:fs/promises");
  const distro = JSON.parse(await readFile(new URL("../distro/distro.json", import.meta.url), "utf8"));
  const installer = await readFile(new URL("../src-tauri/src/update_install.rs", import.meta.url), "utf8");
  const pinned = /const REPOSITORY: &str = "([^"]+)";/.exec(installer);
  assert.equal(pinned?.[1], distro.app.repository);
  const branding = await readFile(new URL("../lib/branding.ts", import.meta.url), "utf8");
  assert.match(branding, new RegExp(`APP_REPOSITORY = "${distro.app.repository}"`));
});

// The seed is staged after desktop:prepare's last scan, so the distro release
// scans it in its own step; PortableGit is the one staging left unscanned
// (sha256-pinned third-party archive that cannot pass the scanner).
test("the distro release scans the seed, and only root-level PortableGit is left out of the last gate", async () => {
  const workflow = await readFile(join(rootDir, ".github", "workflows", "distro-release.yml"), "utf8");
  const seed = workflow.indexOf("run: npm run distro:seed");
  const scan = workflow.indexOf("run: node scripts/check-packaged-payload.mjs --root src-tauri/resources/pi-seed");
  const build = workflow.indexOf("tauri-apps/tauri-action");
  assert.ok(seed !== -1 && scan > seed && build > scan, "the seed scan must run after distro:seed and before the build");

  const prepare = await readFile(join(rootDir, "scripts", "prepare-desktop.mjs"), "utf8");
  assert.match(prepare, /dir === stagedResourcesDir \? entries\.filter\(\(entry\) => entry\.name !== "git"\) : entries/);
});
