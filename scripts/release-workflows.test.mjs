import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const readText = async (...args) => (await readFile(...args)).replace(/\r\n/g, "\n");

const root = dirname(dirname(fileURLToPath(import.meta.url)));

const componentUpdates = await readText(
  join(root, ".github", "workflows", "component-updates.yml"),
  "utf8",
);

test("component updates are manual-only with the permissions the sync needs", () => {
  assert.match(componentUpdates, /on:\s*\n\s*workflow_dispatch:/);
  assert.doesNotMatch(componentUpdates, /schedule:/);
  assert.doesNotMatch(componentUpdates, /actions: write/);
  assert.match(componentUpdates, /contents: write/);
  assert.match(componentUpdates, /pull-requests: write/);
  assert.match(componentUpdates, /issues: write/);
  assert.doesNotMatch(componentUpdates, /codex\/component-updates/);
});

test("the boundary is classified before the merge, not after", () => {
  // Once a merge commit exists the incoming changeset can no longer be
  // recovered with a plain diff, so ordering here is load-bearing.
  const classifyAt = componentUpdates.indexOf("fork-ownership.mjs classify");
  const mergeAt = componentUpdates.indexOf("git merge --no-edit --no-ff");
  assert.ok(classifyAt > -1, "sync must classify the upstream changeset");
  assert.ok(mergeAt > -1, "sync must still merge the upstream tag");
  assert.ok(classifyAt < mergeAt, "classification must run before the merge");
});

test("a manually requested direct sync is gated on the fork boundary", () => {
  // A clean merge into a fork-modified file can be a silent semantic conflict,
  // so only a no-overlap sync may reach a signed release without review.
  assert.match(
    componentUpdates,
    /steps\.boundary\.outputs\.review_required != 'true'[\s\S]{0,400}git push origin HEAD:main/,
  );
  const reviewStep = componentUpdates.slice(componentUpdates.indexOf("Open a review PR"));
  assert.match(reviewStep, /steps\.boundary\.outputs\.review_required == 'true'/);
  assert.match(reviewStep, /gh pr create/);
  assert.doesNotMatch(componentUpdates, /gh workflow run release\.yml/);
});

test("the signed release workflow is manual-only", async () => {
  const release = await readText(join(root, ".github", "workflows", "release.yml"), "utf8");
  assert.match(release, /on:\s*\n\s*workflow_dispatch:/);
  assert.doesNotMatch(release, /\bpush:/);
});

test("the merge gate covers tests, types, lint and a real build", () => {
  assert.match(componentUpdates, /npm test/);
  assert.match(componentUpdates, /tsc --noEmit/);
  assert.match(componentUpdates, /npm run lint/);
  assert.match(componentUpdates, /PI_WEB_DESKTOP_BUILD=1 node_modules\/\.bin\/next build/);
});

test("npm test covers every test directory, recursively", async () => {
  // Upstream ships components/*.test.mjs covering fork-modified files, and the
  // sync gate once ran only lib/ and scripts/, silently skipping them nightly.
  // The globs must recurse too: a flat components/*.test.mjs skips the
  // fork-owned tests under components/desktop/.
  const pkg = JSON.parse(await readText(join(root, "package.json"), "utf8"));
  assert.doesNotMatch(pkg.scripts.test, /'[^']*\.test\.mjs'/, "Windows cmd passes single quotes literally, silently running zero tests");
  for (const dir of ["app", "lib", "scripts", "components", "hooks", "relay", "relay-shell", "telemetry-server"]) {
    assert.match(
      pkg.scripts.test,
      new RegExp(`${dir}/\\*\\*/\\*\\.test\\.mjs`),
      `npm test must recurse into ${dir}/`,
    );
  }
});

test("no test file is left out of npm test", async () => {
  // Catches a test added in a directory the globs do not cover.
  const { execFileSync } = await import("node:child_process");
  const tracked = execFileSync("git", ["ls-files", "*.test.mjs"], { cwd: root, encoding: "utf8" })
    .split("\n")
    .filter(Boolean);

  const covered = tracked.filter((file) => /^(app|lib|scripts|components|hooks|relay|relay-shell|telemetry-server|public|deploy)\//.test(file));
  assert.deepEqual(
    tracked.filter((file) => !covered.includes(file)),
    [],
    "a .test.mjs file lives outside app/, lib/, scripts/, components/, hooks/, relay/, relay-shell/, telemetry-server/, public/ and deploy/ — extend npm test",
  );
});

test("a sync already awaiting review is skipped, not retried nightly", () => {
  // needs_update stays true while a review PR is open, so without this guard
  // the job would rebuild and collide with its own branch every night — and
  // file a failure issue each time.
  assert.match(componentUpdates, /gh pr list[\s\S]{0,160}--head "sync\/pi-web-\$PI_WEB_TAG"/);
  assert.match(componentUpdates, /awaiting_review=true/);

  const gated = componentUpdates
    .split("\n")
    .filter((line) => line.trimStart().startsWith("if: steps.releases.outputs.needs_update"));
  assert.ok(gated.length >= 3, "expected the sync/verify/publish steps to be gated");
  for (const line of gated) {
    assert.match(line, /steps\.pending\.outputs\.awaiting_review != 'true'/);
  }
});

test("a failed sync is reported instead of failing silently", () => {
  assert.match(componentUpdates, /if: failure\(\)/);
  assert.match(componentUpdates, /gh issue create/);
  assert.match(componentUpdates, /component-sync-failure/);
});

test("failure alerts do not depend on Issues being enabled", async () => {
  // This repository has Issues disabled, so the original issue-only alerts
  // failed silently and reported nothing at all. The job summary always works.
  const release = await readText(join(root, ".github", "workflows", "release.yml"), "utf8");

  for (const [name, workflow] of [["component-updates", componentUpdates], ["release", release]]) {
    assert.match(workflow, /GITHUB_STEP_SUMMARY/, `${name} must always write a job summary`);
    assert.match(
      workflow,
      /has_issues/,
      `${name} must check whether Issues are enabled before using them`,
    );
  }
});

test("the pi package list is derived, never hand-written in the workflow", () => {
  assert.match(componentUpdates, /scripts\/pi-packages\.mjs --install-spec/);
  assert.doesNotMatch(componentUpdates, /@earendil-works\/pi-coding-agent@/);
  assert.doesNotMatch(componentUpdates, /@earendil-works\/pi-tui@/);
});

test("history is never rewritten on main", () => {
  // --force-with-lease on the disposable sync branch is fine; a bare --force
  // anywhere, or any force push to main, is not.
  assert.doesNotMatch(componentUpdates, /--force(?!-with-lease)/);
  assert.doesNotMatch(componentUpdates, /push .*--force-with-lease origin HEAD:main/);
});

test("a failed release build is reported instead of failing silently", async () => {
  // Four consecutive v0.1.3 builds failed on Windows with no notification, and
  // the draft was published by hand with macOS artifacts and no manifest.
  const workflow = await readText(join(root, ".github", "workflows", "release.yml"), "utf8");

  assert.match(workflow, /if: failure\(\)/);
  assert.match(workflow, /gh issue create/);
  assert.match(workflow, /release-failure/);
  assert.match(workflow, /needs: \[build, manifest\]/);
});

test("the manifest job only publishes when every platform succeeded", async () => {
  // `needs: build` covers the whole matrix, so one failed platform keeps the
  // release a draft. Publishing a release that is missing a platform's
  // installer or its component manifest breaks updates for that platform.
  const workflow = await readText(join(root, ".github", "workflows", "release.yml"), "utf8");
  const manifestJob = workflow.slice(workflow.indexOf("\n  manifest:"), workflow.indexOf("\n  notify:"));

  assert.match(manifestJob, /needs: build/);
  assert.doesNotMatch(manifestJob, /if: (always|success\(\) \|\|)/);
  assert.match(manifestJob, /--draft=false --latest --prerelease=false/);
});

test("release workflow publishes Apple Silicon, Intel Mac, Linux x64, and Windows x64 installers", async () => {
  const workflow = await readText(
    join(root, ".github", "workflows", "release.yml"),
    "utf8",
  );

  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /max-parallel: 1/);
  assert.match(workflow, /runner: macos-26/);
  // Linking an older SDK ships the legacy traffic lights (0.7.1).
  assert.match(workflow, /--show-sdk-version\)"\n\s+echo "macOS SDK \$sdk"\n\s+test "\$\{sdk%%\.\*\}" -ge 26/);
  assert.match(workflow, /target: aarch64-apple-darwin/);
  assert.match(workflow, /runner: ubuntu-24\.04/);
  assert.match(workflow, /target: x86_64-unknown-linux-gnu/);
  assert.match(workflow, /--bundles deb/);
  assert.match(workflow, /libwebkit2gtk-4\.1-dev/);
  assert.match(workflow, /libayatana-appindicator3-dev/);
  assert.match(workflow, /runner: windows-latest/);
  assert.match(workflow, /target: x86_64-pc-windows-msvc/);
  assert.match(workflow, /--bundles nsis/);
  // Intel Macs are cross-compiled on the same macOS 26 runner with an x64 Node,
  // and the staged server's Node must match the target (an arm64 node in an
  // x86_64 app only fails at launch on an Intel Mac).
  assert.match(workflow, /target: x86_64-apple-darwin\n\s+args: --target x86_64-apple-darwin\n\s+apple_signing_identity: "-"\n\s+node_arch: x64\n\s+mac_arch: x86_64/);
  assert.match(workflow, /architecture: \$\{\{ matrix\.node_arch \}\}/);
  assert.match(workflow, /lipo -archs "src-tauri\/resources\/Pi Agent Server\.app\/Contents\/MacOS\/node"/);
  assert.match(workflow, /test "\$archs" = "\$\{\{ matrix\.mac_arch \}\}"/);
  // The Homebrew cask needs both DMGs.
  assert.match(workflow, /endswith\("_aarch64\.dmg"\)/);
  assert.match(workflow, /endswith\("_x64\.dmg"\)/);
  // Both Mac builds share a "macOS_" name segment so GitHub's by-name asset
  // list keeps them together; the Homebrew cask url follows the same names.
  assert.equal(workflow.match(/asset_name_pattern: "\[name\]_\[version\]_macOS_\[arch\]\[ext\]"/g)?.length, 2);
  assert.match(workflow, /releaseAssetNamePattern: \$\{\{ matrix\.asset_name_pattern \}\}/);
  assert.match(workflow, /update-homebrew-cask\.mjs "\$version" "\$arm_digest" "\$intel_digest"/);
  assert.doesNotMatch(workflow, /macos-15/);
  assert.match(workflow, /uploadUpdaterJson: true/);
  assert.match(workflow, /gh release edit "v\$version" --draft=false --latest --prerelease=false/);
});

test("the distro release workflow builds on the macOS 26 SDK", async () => {
  const workflow = await readFile(
    join(root, ".github", "workflows", "distro-release.yml"),
    "utf8",
  ).then((text) => text.replaceAll("\r\n", "\n"));

  // Runner OS and link SDK are independent. Both macos-15 images must select
  // Xcode 26.3 BEFORE the unconditional macOS SDK gate (legacy traffic lights
  // shipped when an older SDK was used). Missing Xcode must fail closed.
  const selectIndex = workflow.indexOf("      - name: Select Xcode 26.3 on macos-15");
  const gateIndex = workflow.indexOf("      - name: Require the macOS 26 SDK");
  assert.ok(selectIndex >= 0 && gateIndex > selectIndex);
  const selection = workflow.slice(selectIndex, gateIndex);
  assert.match(selection, /if: runner\.os == 'macOS' && matrix\.runner == 'macos-15'/);
  assert.match(selection, /test -d \/Applications\/Xcode_26\.3\.app\/Contents\/Developer/);
  assert.match(selection, /sudo xcode-select --switch \/Applications\/Xcode_26\.3\.app\/Contents\/Developer/);
  assert.doesNotMatch(selection, /continue-on-error|\|\| true/);
  assert.match(workflow.slice(gateIndex), /Require the macOS 26 SDK\n\s+if: runner\.os == 'macOS'/);
  assert.match(workflow, /--show-sdk-version\)"\n\s+echo "macOS SDK \$sdk"\n\s+test "\$\{sdk%%\.\*\}" -ge 26/);
});

test("distro macOS runner choices keep architecture targets and release gates intact", async () => {
  const workflow = await readText(join(root, ".github", "workflows", "distro-release.yml"), "utf8");
  for (const [input, target, choices] of [
    ["macos_arm64_runner", "aarch64-apple-darwin", ["macos-26", "macos-15"]],
    ["macos_x64_runner", "x86_64-apple-darwin", ["macos-26", "macos-15"]],
  ]) {
    const block = workflow.match(new RegExp(`^      ${input}:\\n([\\s\\S]*?)(?=^      \\w+:|^\\S)`, "m"))?.[1];
    assert.ok(block, `${input} is a workflow_dispatch input`);
    assert.match(block, /type: choice/);
    assert.match(block, /default: macos-26/);
    assert.deepEqual([...block.matchAll(/^          - (.+)$/gm)].map((match) => match[1]), choices);
    assert.ok(workflow.includes(
      `          - runner: \${{ inputs.${input} || 'macos-26' }}\n            platform: macos\n            target: ${target}`,
    ), `${input} selects only its own target and defaults for dispatches omitting the input`);
  }
  assert.match(workflow, /runs-on: \$\{\{ matrix\.runner \}\}/);
  assert.match(workflow, /runner: windows-latest\n\s+platform: windows\n\s+target: x86_64-pc-windows-msvc/);
  assert.match(workflow, /if: matrix\.target == 'x86_64-apple-darwin' && runner\.arch == 'ARM64'/);
  assert.match(workflow, /PI_DESKTOP_TARGET_TRIPLE=x86_64-apple-darwin/);
  assert.match(workflow, /PI_DESKTOP_NODE_BINARY=\$dir\/bin\/node/);
  assert.match(workflow, /Verify packaged server\n[\s\S]*?if: runner\.os != 'Windows'\n\s+run: npm run desktop:verify/);
  assert.match(workflow, /max-parallel: 1/);
  assert.match(workflow, /releaseDraft: true/);
  assert.match(workflow, /publish:\n\s+needs: build/);
});

test("distro session smoke tests run after the bundled packages are installed", async () => {
  for (const name of ["distro-release.yml", "mac-build-test.yml"]) {
    const workflow = await readFile(join(root, ".github", "workflows", name), "utf8");
    const seed = workflow.indexOf("run: npm run distro:seed");
    const fetch = workflow.indexOf("uses: ./.github/actions/read-ext");
    assert.ok(fetch > workflow.indexOf("run: npm run desktop:prepare") && seed > fetch);
    assert.match(workflow.slice(fetch, seed), /secrets\.READ_EXT_DEPLOY_KEY/);
    assert.match(workflow.slice(seed), /^run: npm run distro:seed\s+env:\s+PI_READ_EXT_DIR: node_modules\/\.read-ext/);
    const permission = workflow.indexOf("lib/distro/permission-stack.integration.test.mjs");
    const verify = workflow.indexOf("run: npm run desktop:verify");
    const target = name === "distro-release.yml" ? "matrix.target" : "inputs.target";
    assert.ok(workflow.slice(seed, permission).includes("PI_DESKTOP_TARGET_TRIPLE: " + "${{ " + target + " }}"));
    assert.ok(seed !== -1 && permission > seed, `${name}: permission integration must run against the real seed`);
    assert.ok(permission !== -1 && verify > permission, `${name}: verify must include the shipped package set`);
    assert.match(workflow, /lib\/distro\/permission-stack\.integration\.test\.mjs\s+lib\/distro\/permission-stack\.cli\.smoke\.test\.mjs/);
    assert.match(workflow, /env -u PI_PACKAGE_DIR -u PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT -u JITI_ALIAS/);
  }
});

test("PR CI builds the real distro seed before the complete test suite", async () => {
  const workflow = await readText(join(root, ".github", "workflows", "ci.yml"), "utf8");
  const seed = workflow.indexOf("run: npm run distro:seed");
  assert.ok(workflow.includes("npm run distro:seed -- --public-only"));
  assert.doesNotMatch(workflow, /READ_EXT_DEPLOY_KEY|actions\/read-ext/);
  const tests = workflow.indexOf("npm test", seed);
  assert.ok(seed !== -1 && tests > seed, "clean checkouts must not skip the permission-stack suites");
  assert.match(workflow.slice(seed, tests + "npm test".length), /env -u PI_PACKAGE_DIR -u PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT -u JITI_ALIAS npm test/);
});

test("the distro release stages the pi CLI by target triple through the shared script", async () => {
  const workflow = await readFile(
    join(root, ".github", "workflows", "distro-release.yml"),
    "utf8",
  ).then((text) => text.replaceAll("\r\n", "\n"));

  // The four targets differ in architecture, and one of the macOS builds runs
  // on the other architecture's runner: the Rust target triple has to pick
  // the archive, and scripts/pi-cli-release.mjs owns that map (the hand-written
  // `case` on matrix.platform downloaded pi-macos-x64.zip, which the release
  // never published — every macOS job died at this step).
  assert.match(workflow, /node scripts\/pi-cli-release\.mjs/);
  assert.match(workflow, /--target "\$\{\{ matrix\.target \}\}"/);
  assert.match(workflow, /--github-env "\$GITHUB_ENV"/);
  // A target-specific archive must also be the SDK version we tested, not the script's
  // moving latest default (which otherwise makes an exact npm pin ineffective in the app).
  assert.ok(workflow.includes('require("./package.json").dependencies["@earendil-works/pi-coding-agent"]'));
  assert.ok(workflow.includes('[[ "$pi_version" =~ ^[0-9]+\\.[0-9]+\\.[0-9]+$ ]]'));
  assert.match(workflow, /--base "https:\/\/github\.com\/earendil-works\/pi\/releases\/download\/v\$pi_version"/);
  // prepare-desktop stages the WHOLE distribution (wasm, theme), not just the
  // executable: the download step exports the directory it extracted into.
  assert.match(workflow, /PI_CLI_DISTRIBUTION_DIR: \$\{\{ env\.PI_CLI_DISTRIBUTION_DIR \}\}/);
  assert.doesNotMatch(workflow, /pi-macos-x64\.zip/);
  assert.doesNotMatch(workflow, /releases\/latest\/download/);
  for (const target of [
    "x86_64-pc-windows-msvc",
    "aarch64-apple-darwin",
    "x86_64-apple-darwin",
  ]) {
    assert.match(workflow, new RegExp(`target: ${target}`), `the matrix carries ${target}`);
  }
});

test("nothing reintroduces a literal homedir() into an fs call", async () => {
  // This is what broke the Windows build for every release: @vercel/nft folds
  // homedir() at build time and globs the whole user profile, which dies on the
  // profile's junction loops. lib/user-home.ts exists to keep it dynamic.
  const guarded = [
    "lib/file-access.ts",
    "lib/directory-browser.ts",
    "lib/skill-lock.ts",
    "app/api/cwd/validate/route.ts",
    "lib/default-cwd.ts",
    "lib/enabled-models-runtime.ts",
    "lib/linked-directory.ts",
    "app/api/skills/route.ts",
    "lib/chat-workspace-policy.ts",
    "lib/chat-file-access.ts",
  ];

  for (const file of guarded) {
    const source = await readText(join(root, file), "utf8");
    const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    assert.doesNotMatch(
      code,
      /\bhomedir\s*\(/,
      `${file} calls homedir() directly — use userHome() from lib/user-home.ts instead`,
    );
    assert.match(code, /userHome\s*\(/, `${file} should resolve the home directory via userHome()`);
  }
});

test("the Windows debug workflow cannot release or sign anything", async () => {
  const workflow = await readText(
    join(root, ".github", "workflows", "windows-build-debug.yml"),
    "utf8",
  );

  // Manual only, and it must never touch signing keys or create a release.
  assert.match(workflow, /on:\s*\n\s*workflow_dispatch:/);
  assert.doesNotMatch(workflow, /schedule:/);
  assert.doesNotMatch(workflow, /tauri-action/);
  assert.doesNotMatch(workflow, /TAURI_SIGNING_PRIVATE_KEY/);
  assert.doesNotMatch(workflow, /gh release/);
  assert.match(workflow, /contents: read/);
  assert.match(workflow, /trace-stray-scandir\.cjs/);
});

test("desktop staging ships node-pty native prebuilds with executable helpers", async () => {
  const prepareSource = await readText(new URL("./prepare-desktop.mjs", import.meta.url), "utf8");
  // Next's tracer cannot follow node-pty's runtime-computed prebuilds path;
  // staging must copy the tree and fix the macOS spawn-helper bits for both
  // darwin variants (a staged build may run on either architecture).
  assert.match(prepareSource, /node_modules", "node-pty"\)/);
  assert.match(prepareSource, /\["darwin-arm64", "darwin-x64"\]/);
  assert.match(prepareSource, /chmod\(join\(ptyDestination, "prebuilds", variant, "spawn-helper"\), 0o755\)/);
});

test("desktop staging ships the Amazon Bedrock SDK the file tracer cannot see", async () => {
  const prepareSource = await readText(new URL("./prepare-desktop.mjs", import.meta.url), "utf8");
  // bedrock-converse-stream.lazy.js imports through a variable specifier on
  // purpose, so Next never traces @aws-sdk/client-bedrock-runtime into the
  // standalone server. Packaging must stage that closure itself.
  assert.match(prepareSource, /bedrock-converse-stream\.js/);
  assert.match(prepareSource, /stageResolvedClosure\(/);
  assert.match(prepareSource, /@aws-sdk\/client-bedrock-runtime/);
  assert.match(prepareSource, /@smithy\/node-http-handler/);
  assert.match(prepareSource, /http-proxy-agent/);
  assert.match(prepareSource, /https-proxy-agent/);
});

test("desktop staging ships the child extension assets and verify gates their presence", async () => {
  const prepareSource = await readText(new URL("./prepare-desktop.mjs", import.meta.url), "utf8");
  const verifySource = await readText(new URL("./verify-packaged-server.mjs", import.meta.url), "utf8");
  // Every session spawns its pi child with --extension pointing at these
  // files (bridge, artifacts guide, chat policy), resolved at RUNTIME from
  // the server cwd by resolveAssetPath() — a dynamic path Next's file tracer
  // cannot follow. A missing asset fails the session start, so staging must
  // copy the assets dir itself and the packaged-server gate must check it.
  assert.match(prepareSource, /lib", "pi-rpc", "assets"/);
  assert.match(prepareSource, /endsWith\("\.mjs"\)/);
  assert.match(prepareSource, /extensionAssetsDestination, asset\)/);
  for (const asset of ["pi-web-bridge.mjs", "pi-web-artifacts.mjs", "pi-web-chat.mjs"]) {
    assert.match(verifySource, new RegExp(asset.replace(/[.]/g, "\\.")), `${asset} is presence-checked`);
  }
});

test("desktop staging drops sharp's musl native builds for Linux bundles", async () => {
  const prepareSource = await readFile(new URL("./prepare-desktop.mjs", import.meta.url), "utf8");
  // npm installs sharp's glibc and musl libvips variants on Linux. The musl
  // .so files need libc.musl-x86_64.so.1, which no glibc system provides, so
  // linuxdeploy (the AppImage bundler's dependency walker) fails with
  // "Could not find dependency: libc.musl-x86_64.so.1" — the opaque
  // "failed to run linuxdeploy" that killed the Linux release from v0.6.504
  // (misdiagnosed as the .relr.dyn/strip issue tauri#14796). Staging must
  // delete the linuxmusl packages when targeting linux-gnu.
  assert.match(prepareSource, /endsWith\("-unknown-linux-gnu"\)/);
  assert.match(prepareSource, /entry\.name\.includes\("linuxmusl"\)/);
});

test("every workflow step that compiles the app embeds the updater public key", async () => {
  // lib.rs registers tauri-plugin-updater only when option_env! sees
  // PI_AGENT_DESKTOP_UPDATER_PUBLIC_KEY while the Rust code compiles; the
  // pubkey a workflow step writes into tauri.conf.json is NOT read on that
  // path. A `tauri build` step (directly or through tauri-action) without the
  // env var therefore ships an app whose updater plugin is missing entirely:
  // check() invokes plugin:updater|check, the command does not exist, and the
  // app can never detect updates. mac-build-test.yml did exactly that while
  // its own header claimed it was for iterating on "updater behavior".
  const offenders = [];
  for (const file of await readdir(join(root, ".github", "workflows"))) {
    if (!file.endsWith(".yml")) continue;
    const text = await readFile(join(root, ".github", "workflows", file), "utf8");
    // Steps start at `      - name:` (six-space job indent); everything up to
    // the next one belongs to the same step, env block included.
    for (const chunk of text.split(/\n(?=      - name:)/)) {
      if (!/tauri build|uses: tauri-apps\/tauri-action/.test(chunk)) continue;
      if (!chunk.includes("PI_AGENT_DESKTOP_UPDATER_PUBLIC_KEY")) {
        offenders.push(`${file}: ${/^      - name: (.*)$/m.exec(chunk)?.[1] ?? "(unnamed step)"}`);
      }
    }
  }
  assert.deepEqual(
    offenders,
    [],
    "these steps compile the app without PI_AGENT_DESKTOP_UPDATER_PUBLIC_KEY, so the updater plugin is never registered (see lib.rs option_env! gate)",
  );
});

test("the desktop shell links only one direct windows-sys crate", async () => {
  // cfg(windows) and cfg(target_os = "windows") both match on the runner.
  // Two different direct versions under the same name cause rustc E0464;
  // transitive versions used by other packages are fine.
  const lock = await readText(join(root, "src-tauri", "Cargo.lock"), "utf8");
  const shell = lock.split("[[package]]").find((pkg) => pkg.includes('name = "pi-agent-desktop"'));
  assert.ok(shell);
  assert.equal(shell.match(/^ "windows-sys(?: [^"]+)?",$/gm)?.length, 1);
});

test("the Tauri crates stay on the npm packages' major/minor", async () => {
  // `tauri build` aborts six minutes into every platform of a signed release
  // with "Found version mismatched Tauri packages" when a `tauri-plugin-*`
  // crate and its `@tauri-apps/plugin-*` npm package (or `tauri` and
  // `@tauri-apps/api`) sit on different major/minor releases. v0.4.7 died
  // exactly this way: the component sync ran a plain `npm install`, which
  // re-resolved the caret ranges to plugin-updater 2.12.0 / plugin-notification
  // 2.4.0 while Cargo.lock kept 2.10.1 / 2.3.3. Both halves are committed
  // files, so the comparison the CLI performs belongs in this suite rather than
  // on three runners.
  const cargoLock = await readText(join(root, "src-tauri", "Cargo.lock"), "utf8");
  const npmLock = JSON.parse(await readText(join(root, "package-lock.json"), "utf8"));
  const release = (version) => version.split(".").slice(0, 2).join(".");

  const crateVersions = new Map();
  for (const [, name, version] of cargoLock.matchAll(
    /\[\[package\]\]\nname = "([^"]+)"\nversion = "([^"]+)"/g,
  )) {
    crateVersions.set(name, version);
  }

  const npmVersions = new Map();
  for (const [path, entry] of Object.entries(npmLock.packages)) {
    const name = path.match(/(?:^|\/)node_modules\/(@tauri-apps\/[^/]+)$/)?.[1];
    if (!name) continue;
    npmVersions.set(name, [...(npmVersions.get(name) ?? []), entry.version]);
  }

  // Same pairing and the same skip rule as the CLI: a crate without an npm twin
  // (tauri-plugin-fs here) is not compared, only what both sides install.
  const pairs = [["tauri", "@tauri-apps/api"]];
  for (const crate of crateVersions.keys()) {
    if (crate.startsWith("tauri-plugin-")) {
      pairs.push([crate, `@tauri-apps/plugin-${crate.slice("tauri-plugin-".length)}`]);
    }
  }

  const mismatched = [];
  for (const [crate, npm] of pairs) {
    const crateVersion = crateVersions.get(crate);
    if (!crateVersion || !npmVersions.has(npm)) continue;
    for (const npmVersion of npmVersions.get(npm)) {
      if (release(crateVersion) !== release(npmVersion)) {
        mismatched.push(`${crate} (v${crateVersion}) : ${npm} (v${npmVersion})`);
      }
    }
  }

  assert.deepEqual(
    mismatched,
    [],
    "align them in src-tauri/Cargo.lock (cargo update -p <crate> --precise <version>)",
  );
});

test("the Intel backfill only adds to a published release", async () => {
  const workflow = await readText(
    join(root, ".github", "workflows", "release-add-intel-mac.yml"),
    "utf8",
  );

  assert.match(workflow, /on:\s*\n\s*workflow_dispatch:/);
  // Builds the release's own source, signed with the release key.
  assert.match(workflow, /ref: v\$\{\{ inputs\.version \}\}/);
  assert.match(workflow, /test "\$\(node -p "require\('\.\/src-tauri\/pi-agent-desktop-package\.json'\)\.version"\)" = "\$VERSION"/);
  assert.match(workflow, /TAURI_SIGNING_PRIVATE_KEY: \$\{\{ secrets\.TAURI_SIGNING_PRIVATE_KEY \}\}/);
  assert.match(workflow, /architecture: x64/);
  assert.match(workflow, /test "\$archs" = "x86_64"/);
  assert.match(workflow, /PAYLOAD_CANARY: "1"/);
  assert.match(workflow, /npx tauri build --target x86_64-apple-darwin/);
  // Never a draft or prerelease, never a second Intel DMG, and it shares the
  // release workflow's lock so the two cannot race on latest.json.
  assert.match(workflow, /test "\$\(jq -r \.isDraft <<<"\$release"\)" = false/);
  assert.match(workflow, /already has an Intel Mac DMG/);
  assert.match(workflow, /group: pi-agent-desktop-release/);
  // latest.json keeps every existing platform and gains darwin-x86_64.
  assert.match(workflow, /\.platforms\["darwin-x86_64"\] = \{signature: \$signature, url: \$url\}/);
  assert.match(workflow, /jq -e '\.platforms\["darwin-aarch64"\] and \.platforms\["darwin-x86_64"\]'/);
  // It touches assets only: publishing state belongs to release.yml.
  assert.doesNotMatch(workflow, /gh release edit/);
  assert.doesNotMatch(workflow, /tauri-action/);
  assert.match(workflow, /update-homebrew-cask\.mjs "\$VERSION" "\$arm_digest" "\$intel_digest"/);
});
