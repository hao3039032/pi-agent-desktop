import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { applySubagentSettingRemoval, REMOVED_SUBAGENT_SETTINGS, SUBAGENT_CONFIG_FILE } = await jiti.import("./subagent-setting-removal.ts");

function agentDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-subagent-setting-removal-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function writeConfig(dir, name, contents) {
  const path = join(dir, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof contents === "string" ? contents : `${JSON.stringify(contents, null, 2)}\n`);
  return path;
}

// pi-subagents 0.91 refuses a config that still sets a removed key; this distro seeded
// `toolActivation: "dynamic"` into that very file (distro.json agentFiles and the one-shot
// lazy seed), so without this pass an upgraded install loses pi-subagents altogether.
test("the seeded toolActivation comes out and every other key stays", (t) => {
  const dir = agentDir(t);
  writeConfig(dir, SUBAGENT_CONFIG_FILE, { toolActivation: "dynamic", timeoutMs: 3600000, checkpointBeforeDeadlineMs: 300000 });

  const report = applySubagentSettingRemoval(dir);

  assert.deepEqual(report.removed, [{ file: SUBAGENT_CONFIG_FILE, keys: ["toolActivation"] }]);
  assert.deepEqual(report.invalid, []);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, SUBAGENT_CONFIG_FILE), "utf8")), { timeoutMs: 3600000, checkpointBeforeDeadlineMs: 300000 });
});

test("every removed setting goes, whatever its value: the extension refuses them all alike", (t) => {
  const dir = agentDir(t);
  writeConfig(dir, SUBAGENT_CONFIG_FILE, { toolActivation: "eager", toolDescriptionMode: "compact", waitTool: true, globalConcurrencyLimit: 6 });

  const report = applySubagentSettingRemoval(dir);

  assert.deepEqual(report.removed, [{ file: SUBAGENT_CONFIG_FILE, keys: [...REMOVED_SUBAGENT_SETTINGS] }]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, SUBAGENT_CONFIG_FILE), "utf8")), { globalConcurrencyLimit: 6 });
});

test("a config without them is left byte for byte, and the pass is idempotent", (t) => {
  const dir = agentDir(t);
  writeConfig(dir, SUBAGENT_CONFIG_FILE, { timeoutMs: 3600000, checkpointBeforeDeadlineMs: 300000, globalConcurrencyLimit: 6 });
  const before = readFileSync(join(dir, SUBAGENT_CONFIG_FILE), "utf8");

  assert.deepEqual(applySubagentSettingRemoval(dir), { removed: [], invalid: [] });
  assert.equal(readFileSync(join(dir, SUBAGENT_CONFIG_FILE), "utf8"), before);

  writeConfig(dir, SUBAGENT_CONFIG_FILE, { toolActivation: "dynamic", timeoutMs: 1 });
  assert.equal(applySubagentSettingRemoval(dir).removed.length, 1);
  assert.equal(applySubagentSettingRemoval(dir).removed.length, 0, "a second run has nothing to do");
});

test("a missing or unparsable file is reported or skipped, never created or rewritten", (t) => {
  const dir = agentDir(t);
  assert.deepEqual(applySubagentSettingRemoval(dir), { removed: [], invalid: [] });
  assert.equal(join(dir, SUBAGENT_CONFIG_FILE).length > 0, true);

  const broken = "{ not json";
  writeConfig(dir, SUBAGENT_CONFIG_FILE, broken);
  assert.deepEqual(applySubagentSettingRemoval(dir), { removed: [], invalid: [SUBAGENT_CONFIG_FILE] });
  assert.equal(readFileSync(join(dir, SUBAGENT_CONFIG_FILE), "utf8"), broken);

  writeConfig(dir, SUBAGENT_CONFIG_FILE, "[1, 2]");
  assert.deepEqual(applySubagentSettingRemoval(dir).invalid, [SUBAGENT_CONFIG_FILE]);
});

test("the seed for a fresh agent dir carries none of the removed settings", async () => {
  const { DISTRO } = await jiti.import("./config.ts");
  const seeded = DISTRO.agentFiles[SUBAGENT_CONFIG_FILE];
  for (const key of REMOVED_SUBAGENT_SETTINGS) assert.equal(key in seeded, false, key);
});
