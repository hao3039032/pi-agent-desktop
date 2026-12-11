import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { build } from "esbuild";

// The chat's tool-call card path must compile for the browser on its own.
// MessageView used to import the server's transcript account (legacy.ts →
// net-change.ts → the pi SDK and Node built-ins), which broke the browser
// bundle and dragged the diff library into every message. This is a real
// compile of the production component, not a mock: zero errors, no Node
// built-in, no server module, and @pierre only in lazily loaded chunks.

const SERVER_MODULES = /lib\/file-changes\/(net-change|legacy|store|session-source|turn-changes|capture|writer|contract|manifest|delete-hook|diff-pool|diff-core|diff-worker)\.|lib\/rpc-manager|lib\/session-reader|lib\/session-source|lib\/agent-dir/;
// The one pi package the message path may hold: pi-ai's partial-JSON parser
// for a tool call's streamed input (upstream #1324 / #1396). It imports only
// `partial-json`, nothing of the SDK, Node or the server.
const BROWSER_SAFE_PI = ["node_modules/@earendil-works/pi-ai/dist/utils/json-parse.js"];

async function compile(entry) {
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "browser",
    jsx: "automatic",
    outdir: "/tmp/pfr-bundle-check",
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

test("MessageView compiles for the browser with no Node built-in and no server module", async () => {
  const { entry, all } = await compile("components/MessageView.tsx");
  const builtins = entry.imports.filter((imp) => imp.path.startsWith("node:") || imp.path === "path" || imp.path === "fs" || imp.path === "os");
  assert.deepEqual(builtins.map((imp) => imp.path), [], "the entry chunk imports no Node built-in");
  const server = all.filter((input) => (/node_modules\/@earendil-works/.test(input) && !BROWSER_SAFE_PI.includes(input)) || SERVER_MODULES.test(input));
  assert.deepEqual(server, [], "no pi SDK or server-side file-changes module in any chunk");
  for (const allowed of BROWSER_SAFE_PI) {
    const source = await readFile(new URL(`../${allowed}`, import.meta.url), "utf8");
    assert.deepEqual([...source.matchAll(/^import .*? from "([^"]+)"/gm)].map((match) => match[1]), ["partial-json"], `${allowed} stays a pure parser`);
  }
});

test("the diff library stays out of the message path and in lazily loaded chunks", async () => {
  const { entry, lazy } = await compile("components/MessageView.tsx");
  const inEntry = Object.keys(entry.inputs).filter((input) => input.includes("node_modules/@pierre/"));
  assert.deepEqual(inEntry, [], "MessageView's chunk holds no @pierre module");
  const inLazy = lazy.flatMap(([, output]) => Object.keys(output.inputs ?? {})).filter((input) => input.includes("node_modules/@pierre/"));
  assert.ok(inLazy.some((input) => input.includes("@pierre/diffs")), "the diff renderer is a lazily loaded chunk");
});

test("MessageView's file-changes import is the pure adapter module, and legacy.ts keeps the server account", async () => {
  const messageView = await readFile(new URL("./MessageView.tsx", import.meta.url), "utf8");
  assert.match(messageView, /import \{ toolCallDiffPatch \} from "@\/lib\/file-changes\/patch-adapters"/);
  assert.doesNotMatch(messageView, /from "@\/lib\/file-changes\/legacy"/);
  const adapters = await readFile(new URL("../lib/file-changes/patch-adapters.ts", import.meta.url), "utf8");
  const imports = [...adapters.matchAll(/^import\s+(\w+)\s+from\s+"([^"]+)";|^import\s+\{[^}]*\}\s+from\s+"([^"]+)";|^import type \{[^}]*\} from "([^"]+)";/gm)];
  assert.ok(imports.length > 0, "the adapters are imported");
  for (const match of imports) {
    const source = match[2] ?? match[3] ?? match[4];
    assert.ok(!/^node:|^path$|^fs$|^os$|^crypto$/.test(source), `no Node built-in in the adapters (${source})`);
    assert.ok(!/@earendil-works/.test(source), "no SDK in the adapters");
    assert.ok(!source.endsWith("net-change") && !source.endsWith("legacy") && !source.endsWith("store"), `no server module in the adapters (${source})`);
  }
  const runtimeImports = [...adapters.matchAll(/^import\s+(?!type)\{[^}]*\}\s+from\s+"([^"]+)";/gm)].map((match) => match[1]);
  assert.ok(!runtimeImports.some((source) => source === "@pierre/diffs"), "the adapters do not pull the diff library at runtime (type import only)");
  const legacy = await readFile(new URL("../lib/file-changes/legacy.ts", import.meta.url), "utf8");
  assert.match(legacy, /import \{ editPatch, rowsToUnifiedPatch \} from ".\/patch-adapters"/);
  assert.doesNotMatch(legacy, /export function (toolCallDiffPatch|numberedDiffToRows|rowsToUnifiedPatch)\(/, "the adapters live in one place");
  // The adapters' behaviour is the same code the legacy account relied on: its tests still run against it.
  const adapterExports = [...adapters.matchAll(/^export function (\w+)\(/gm)].map((match) => match[1]).sort();
  assert.deepEqual(adapterExports, ["editPatch", "numberedDiffToRows", "rowsToUnifiedPatch", "toolCallDiffPatch"]);
});
