import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";

// The ordinary project directory tree must compile for the browser on its
// own, with nothing Pierre-backed in its entry chunk: the changed-files tree
// (@pierre/trees), the diff renderer (@pierre/diffs) and the syntax
// highlighter (Shiki) are lazily loaded chunks the explorer opens only on
// demand, so listing a project's files never bundles or downloads them.

const SERVER_MODULES = /lib\/file-changes\/(net-change|legacy|store|session-source|turn-changes|capture|writer|contract|manifest|delete-hook|diff-pool|diff-core|diff-worker)\.|lib\/rpc-manager|lib\/session-reader|lib\/session-source|lib\/agent-dir/;

async function compile(entry) {
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "browser",
    jsx: "automatic",
    outdir: "/tmp/file-explorer-bundle-check",
    write: false,
    define: { "process.env.NODE_ENV": '"production"' },
    logLevel: "silent",
    metafile: true,
    alias: { "@": process.cwd() },
  });
  const outputs = result.metafile.outputs;
  const entryKey = Object.keys(outputs).find((key) => key.endsWith(`/${entry.split("/").pop().replace(/\.tsx?$/, ".js")}`));
  assert.ok(entryKey, `the entry output for ${entry}`);
  return { entry: outputs[entryKey], lazy: Object.entries(outputs).filter(([key]) => key !== entryKey), all: Object.keys(result.metafile.inputs) };
}

test("FileExplorer compiles for the browser with no Node built-in, no server module and no SDK", async () => {
  const { entry, all } = await compile("components/FileExplorer.tsx");
  const builtins = entry.imports.filter((imp) => imp.path.startsWith("node:") || imp.path === "path" || imp.path === "fs" || imp.path === "os");
  assert.deepEqual(builtins.map((imp) => imp.path), [], "the entry chunk imports no Node built-in");
  const server = all.filter((input) => /node_modules\/@earendil-works/.test(input) || SERVER_MODULES.test(input));
  assert.deepEqual(server, [], "no pi SDK or server-side file-changes module in any chunk");
});

test("nothing Pierre-backed or Shiki is in the explorer's entry chunk; the trees and the diff chain are lazily loaded chunks", async () => {
  const { entry, lazy } = await compile("components/FileExplorer.tsx");
  const inEntry = Object.keys(entry.inputs).filter((input) => /node_modules\/(@pierre|shiki|@shikijs)\//.test(input));
  assert.deepEqual(inEntry, [], "the explorer's chunk holds no @pierre or Shiki module (a plain directory listing never loads them)");
  const inLazy = lazy.flatMap(([, output]) => Object.keys(output.inputs ?? {})).filter((input) => /node_modules\/(@pierre|shiki|@shikijs)\//.test(input));
  assert.ok(inLazy.some((input) => input.includes("@pierre/trees")), "the changed-files tree is a lazily loaded chunk");
  assert.ok(inLazy.some((input) => input.includes("@pierre/diffs")), "the diff renderer is a lazily loaded chunk");
  assert.ok(inLazy.some((input) => /shiki|@shikijs/.test(input)), "the syntax highlighter is a lazily loaded chunk");
});

test("the changed-files navigation's type import crosses into the explorer without its module", async () => {
  const { entry } = await compile("components/FileExplorer.tsx");
  assert.ok(
    Object.keys(entry.inputs).some((input) => input.endsWith("components/LazyChangedFilesTree.tsx")),
    "the explorer renders the tree through the lazy wrapper module",
  );
  assert.ok(
    !Object.keys(entry.inputs).some((input) => input.endsWith("components/ChangedFilesTree.tsx")),
    "the tree component itself is not in the explorer's chunk",
  );
});
