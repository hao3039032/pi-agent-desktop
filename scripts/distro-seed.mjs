#!/usr/bin/env node
/**
 * Fork: pre-install the distro's pi packages into src-tauri/resources/pi-seed.
 *
 * Runs on each release runner (packages can contain platform-specific
 * binaries), after `npm ci`. pi itself does the installing — the bundled SDK's
 * CLI runs `pi install` for public sources against a throwaway agent
 * dir — so the result is exactly what `pi install` would produce on the
 * user's machine. At runtime lib/distro/seed.ts points the user's
 * settings.json at these copies, so the user needs neither npm nor git.
 *
 *   node scripts/distro-seed.mjs
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { desktopTargetTriple } from "./desktop-platform.mjs";
import { stageMediaTools } from "./distro-ffmpeg.mjs";
import { verifyStagedSubagentTools } from "./distro-subagent-tools.mjs";

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
const distro = JSON.parse(readFileSync(join(rootDir, "distro", "distro.json"), "utf8"));
const seedDir = join(rootDir, "src-tauri", "resources", "pi-seed");
const cli = join(rootDir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");

// Keep the registration identity stable across commit bumps (including user
// uninstalls). Only the seed hash, not settings.packages, depends on the pin.
const readExt = "git:github.com/hao3039032/read_ext";

/** Relative (posix) location pi installs a package source at, inside the agent dir. */
export function seedRelativePath(source) {
  if (source.startsWith("npm:")) {
    const spec = source.slice(4).trim();
    const at = spec.indexOf("@", spec.startsWith("@") ? 1 : 0);
    return `npm/node_modules/${at > 0 ? spec.slice(0, at) : spec}`;
  }
  const git = /^git:([^/]+)\/([^/]+)\/([^/@#]+?)(?:\.git)?(?:[@#].*)?$/.exec(source.trim());
  if (git) return `git/${git[1]}/${git[2]}/${git[3]}`;
  throw new Error(`Unsupported distro package source (use npm: or git:): ${source}`);
}

/** Install both groups, but only Pi resource packages may reach user settings. */
export function seedPackageGroups(config, { publicOnly = false } = {}) {
  const packages = publicOnly ? config.packages.filter((source) => source !== readExt) : config.packages;
  const runtimePackages = config.runtimePackages ?? [];
  const all = [...packages, ...runtimePackages];
  const paths = all.map(seedRelativePath);
  if (new Set(paths).size !== paths.length) {
    throw new Error("Distro package groups must not contain duplicate install paths");
  }
  const publicSources = all.filter((source) => source !== readExt);
  return { packages, runtimePackages, all, publicSources };
}

/**
 * The pi CLI invocations that install every distro package into a throwaway
 * agent dir — one `pi install` per public source, never one `update --extensions`
 * pass: pi's updater (1.5.0) never installs a version-pinned npm spec it
 * considers current, so a fresh staging with a bare `update` silently ships
 * without the distro's pinned package (npm:@codella/pi-prompt-plan@x.y.z).
 * Kept pure for scripts/distro-build.test.mjs.
 */
export function seedInstallArgs(groups, cliPath) {
  return groups.publicSources.map((source) => [cliPath, "install", source]);
}

/**
 * The environment for those installs: `PI_CODING_AGENT_DIR` points pi's
 * personal settings at the throwaway staging dir (without `--local` the CLI
 * never touches a project `.pi/settings.json`, so running it from the repo
 * root is safe), and an offline host must not silently skip the installs.
 */
export function seedInstallEnv(stagingDir, base = process.env) {
  const env = { ...base, PI_CODING_AGENT_DIR: stagingDir };
  delete env.PI_OFFLINE;
  return env;
}

function run(command, args, env) {
  const result = spawnSync(command, args, { stdio: "inherit", env, cwd: rootDir });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed (${result.error?.message ?? `exit ${result.status}`})`);
  }
}

/** The private, peer-only package needs no install scripts. Export just its
 * runtime tree from the pinned Git object, never a working copy or .git.
 * Actions passes a shallow checkout; local builds use normal Git credentials. */
export function stageReadExt(staging, commit, checkout) {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error("Invalid distro.readExtCommit");
  if (!checkout) {
    checkout = join(staging, ".read-ext");
    run("git", ["init", "--quiet", checkout]);
    run("git", ["-C", checkout, "fetch", "--depth=1", "https://github.com/hao3039032/read_ext.git", commit]);
  }
  const target = join(staging, seedRelativePath(readExt));
  mkdirSync(target, { recursive: true });
  run("git", ["-C", checkout, `--work-tree=${target}`, "restore", `--source=${commit}`, "--worktree", "--", "package.json", "src"]);
  const pkg = JSON.parse(readFileSync(join(target, "package.json"), "utf8"));
  if (pkg.name !== "read_ext" || !pkg.pi?.extensions?.includes("./src/index.ts") ||
      !existsSync(join(target, "src", "index.ts")) || Object.keys(pkg.dependencies ?? {}).length) {
    throw new Error("Review the pinned read_ext package layout and runtime dependencies before bundling");
  }
}

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    yield full;
    if (entry.isDirectory() && !entry.isSymbolicLink()) yield* walk(full);
  }
}

/**
 * `npm` / `npm.cmd` shims for the npm CLI bundled at resources/node (see
 * prepare-desktop.mjs). pi spawns `npm` from PATH; the npm package's own
 * wrappers are not present in every Node distribution, so ship explicit ones.
 * `node` itself is on PATH: the Rust shell prepends the bundled runtime's dir.
 */
function writeNpmShims(binDir) {
  mkdirSync(binDir, { recursive: true });
  writeFileSync(
    join(binDir, "npm"),
    '#!/bin/sh\nexec node "${0%/*}/../../node/node_modules/npm/bin/npm-cli.js" "$@"\n',
    { mode: 0o755 },
  );
  writeFileSync(
    join(binDir, "npm.cmd"),
    '@node "%~dp0\\..\\..\\node\\node_modules\\npm\\bin\\npm-cli.js" %*\r\n',
  );
}

async function main() {
  if (!existsSync(cli)) throw new Error(`pi CLI not found at ${cli}; run npm ci first`);

  const staging = mkdtempSync(join(tmpdir(), "pi-seed-"));
  try {
    const groups = seedPackageGroups(distro, { publicOnly: process.argv.includes("--public-only") });
    // Never ask the public installers to resolve a private repository.
    writeFileSync(join(staging, "settings.json"), JSON.stringify({ packages: groups.publicSources }, null, 2));
    for (const args of seedInstallArgs(groups, cli)) run(process.execPath, args, seedInstallEnv(staging));
    let mediaTools;
    if (groups.packages.includes(readExt)) {
      stageReadExt(staging, distro.readExtCommit, process.env.PI_READ_EXT_DIR);
      const triple = process.env.PI_DESKTOP_TARGET_TRIPLE ?? desktopTargetTriple();
      mediaTools = await stageMediaTools(join(staging, "ffmpeg"), triple);
    }

    rmSync(seedDir, { recursive: true, force: true });
    mkdirSync(seedDir, { recursive: true });

    const installedPackages = groups.all.map((source) => {
      const path = seedRelativePath(source);
      const installed = join(staging, ...path.split("/"));
      const pkgJson = join(installed, "package.json");
      if (!existsSync(pkgJson)) throw new Error(`${source} was not installed at ${installed}`);
      return { source, path, version: JSON.parse(readFileSync(pkgJson, "utf8")).version };
    });

    for (const top of ["npm", "git", "ffmpeg"]) {
      const from = join(staging, top);
      if (existsSync(from)) cpSync(from, join(seedDir, top), { recursive: true, verbatimSymlinks: true });
    }
    for (const pkg of installedPackages) {
      if (!pkg.path.startsWith("git/")) continue;
      const dir = join(seedDir, ...pkg.path.split("/"));
      // History is not needed for a read-only bundled copy.
      rmSync(join(dir, ".git"), { recursive: true, force: true });
      // pi installs git packages with a plain `npm install --omit=dev`, which
      // on npm >= 7 also installs peer dependencies: a full private copy of
      // pi and its SDKs (~170 MB per package) that pi's extension loader never
      // uses, because it aliases @earendil-works/* and typebox to the host.
      // Reinstall without peers, the same way pi installs npm: packages.
      rmSync(join(dir, "node_modules"), { recursive: true, force: true });
      rmSync(join(dir, "package-lock.json"), { force: true });
      const pkgJson = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      if (Object.keys(pkgJson.dependencies ?? {}).length > 0) {
        const result = spawnSync(
          "npm",
          ["install", "--omit=dev", "--legacy-peer-deps", "--no-audit", "--no-fund", "--no-package-lock"],
          { cwd: dir, stdio: "inherit", shell: process.platform === "win32" },
        );
        if (result.status !== 0) throw new Error(`npm install failed for ${pkg.source}`);
      }
    }

    // Source maps and type declarations are never loaded at runtime; dropping
    // them saves ~20 MiB / ~4k files in every installer.
    for (const file of [...walk(seedDir)]) {
      if (/\.(?:map|d\.ts|d\.mts|d\.cts)$/.test(file) && statSync(file).isFile()) rmSync(file);
    }

    writeNpmShims(join(seedDir, "bin"));

    // The distro's subagent tool overrides must cover what the *staged* package
    // ships for each native role: a child's `tools` list replaces the package's
    // own, so a role that misses a newly added tool silently loses it. Read the
    // copy in pi-seed (what the installer contains), never this machine's
    // installed package.
    if (distro.subagentTools) {
      const subagentsSource = groups.packages.find((source) => source === "npm:pi-subagents");
      if (!subagentsSource) {
        throw new Error("distro.json subagentTools is set but pi-subagents is not a bundled package");
      }
      const { agentsDir, report, problems } = verifyStagedSubagentTools({
        seedDir,
        relativePath: seedRelativePath(subagentsSource),
        approved: distro.subagentTools,
      });
      if (problems.length > 0) {
        throw new Error(
          `distro.json subagentTools does not match the bundled pi-subagents roles (${agentsDir}):\n${problems.join("\n")}`,
        );
      }
      console.log(`pi-seed: subagent tools cover ${report.covered.join(", ")}`);
    } else {
      console.warn("pi-seed: distro.json has no subagentTools; bundled roles run with the package's own tool lists");
    }

    const packages = installedPackages.filter((pkg) => groups.packages.includes(pkg.source));
    const runtimePackages = installedPackages.filter((pkg) => groups.runtimePackages.includes(pkg.source));
    const seedVersion = createHash("sha256")
      .update(JSON.stringify({ distro, packages, runtimePackages, mediaTools }))
      .digest("hex")
      .slice(0, 16);
    writeFileSync(
      join(seedDir, "manifest.json"),
      `${JSON.stringify({ distro: distro.id, revision: distro.revision, seedVersion, packages, runtimePackages, mediaTools }, null, 2)}\n`,
    );

    // NSIS cannot package paths over MAX_PATH. Budget for a long per-user
    // install root: C:\Users\<20 chars>\AppData\Local\<product>\resources\pi-seed\
    const installPrefix = 90;
    const overlong = [];
    let files = 0;
    let bytes = 0;
    for (const file of walk(seedDir)) {
      const rel = relative(seedDir, file);
      if (installPrefix + rel.length > 259) overlong.push(rel.split(sep).join("/"));
      const stats = statSync(file);
      if (stats.isFile()) { files++; bytes += stats.size; }
    }
    console.log(`pi-seed: ${packages.length} Pi packages + ${runtimePackages.length} runtime dependencies, ${files} files, ${(bytes / 1048576).toFixed(1)} MiB (seed ${seedVersion})`);
    for (const pkg of installedPackages) console.log(`  ${pkg.source} ${pkg.version} -> ${pkg.path}`);
    if (overlong.length > 0) {
      throw new Error(`pi-seed paths too long for Windows installs:\n${overlong.slice(0, 20).join("\n")}`);
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
