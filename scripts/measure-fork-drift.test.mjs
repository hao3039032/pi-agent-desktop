import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { readForkOwnership } from "./fork-ownership.mjs";

const manifest = await readForkOwnership();

// This repo has no `pi-web-upstream` remote, so `npm run drift` always takes the
// no-remote fallback in scripts/measure-fork-drift.mjs: the commit named in the
// manifest's `upstreamBaseline` label. The label is prose for humans; `git diff`
// needs a rev that resolves. Upstream's script parses it with
// /@([0-9a-f]{7,40})(?:\s|$)/ and otherwise hands the whole label to git, which
// rejects it as an ambiguous argument — these pins keep that path honest.

const baselineRev = (label) => label.match(/@([0-9a-f]{7,40})(?:\s|$)/)?.[1] ?? label;

test("the manifest's upstreamBaseline parses into a usable git rev", () => {
  const rev = baselineRev(manifest.upstreamBaseline);
  assert.match(rev, /^[0-9a-f]{7,40}$/);
  assert.ok(manifest.upstreamBaseline.includes(rev));
});

test("the rev parser accepts only @<7-40 hex> followed by a space or the end", () => {
  assert.equal(baselineRev("v0.15.0@f130910 (pi-web release v0.15.0)"), "f130910");
  assert.equal(
    baselineRev("v0.15.0@0123456789abcdef0123456789abcdef01234567 (v0.16.0)"),
    "0123456789abcdef0123456789abcdef01234567",
  );
  // The label itself comes back when no rev is found, for git to reject loudly.
  assert.equal(baselineRev("v0.15.0 (f130910)"), "v0.15.0 (f130910)");
  assert.equal(baselineRev("v0.15.0@f13091"), "v0.15.0@f13091");
  assert.equal(baselineRev(""), "");
});

test("the drift script routes the no-remote fallback through the parser", async () => {
  // Importing measure-fork-drift.mjs itself would run its git commands, so the
  // wiring is pinned on the source instead: the fallback must parse the sha out
  // of the manifest label, never pass the raw label through.
  const source = await readFile(new URL("./measure-fork-drift.mjs", import.meta.url), "utf8");
  assert.match(source, /manifest\.upstreamBaseline\.match\(\/@\(\[0-9a-f\]\{7,40\}\)\(\?:\\s\|\$\)\/\)\?/);
  assert.match(source, /return fallback;/);
});

test("the fork's review boundary is read by the risk model", async () => {
  // lib/api-types.ts sits just under the medium threshold against pi-web
  // v0.15.0 but needs review on every upstream edit (the CLI-engine type
  // surface); the manifest names it and the script honours it. The module runs
  // its main() only as the entry point, so importing it here runs no git.
  const { expectedRisk, isReviewBoundary } = await import("./measure-fork-drift.mjs");
  assert.ok(isReviewBoundary("lib/api-types.ts", manifest));
  assert.equal(isReviewBoundary("lib/types.ts", manifest), false);
  assert.equal(expectedRisk("lib/api-types.ts", 0, manifest), "medium");
  assert.equal(expectedRisk("lib/types.ts", 0, manifest), "low");
});
