/**
 * pi-subagents 0.91 removed three settings, and a config that still sets one
 * of them fails to load, with a message naming what replaces it
 * (docs/configuration.md, "the subagent tools"): `toolActivation` (the core
 * subagent tools are always declared now and the rarely used ones load through
 * Pi's tool search; the `subagents_enable` loader is gone), `toolDescriptionMode`
 * (descriptions are fixed) and `waitTool` (use `subagent_wait`).
 *
 * This distro seeded `toolActivation: "dynamic"` into
 * `<agentDir>/extensions/subagent/config.json` for new installs (`distro.json`
 * `agentFiles`) and, once per agent dir, into the file of an existing one
 * (lib/distro/lazy-tool-activation.ts). Neither writes the key any more; but
 * without this pass every install that upgrades the package to 0.91 would lose
 * pi-subagents altogether, since the extension refuses the file whatever value
 * it holds — the lazy seed's rule that "a value the user chose is never
 * rewritten" cannot apply to a setting the extension no longer has. The other
 * two were never seeded here; a file that sets them fails the same way, so
 * they go too. Every other key in the file is carried through untouched.
 *
 * A release migration (lib/distro/release-migrations.ts), recorded once per
 * agent dir; idempotent, so a retry after a failed write is safe.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { readJsonObject, writeJsonObject } from "./json-file";

/** pi-subagents' own config file, relative to the agent dir. */
export const SUBAGENT_CONFIG_FILE = "extensions/subagent/config.json";

/** The settings pi-subagents 0.91 removed; a config setting any of them fails to load. */
export const REMOVED_SUBAGENT_SETTINGS = ["toolActivation", "toolDescriptionMode", "waitTool"] as const;

export interface SubagentSettingRemovalReport {
  /** The file a removed setting was deleted from, and which. */
  removed: { file: string; keys: string[] }[];
  /** The file exists but is not a JSON object: never rewritten. */
  invalid: string[];
}

export function applySubagentSettingRemoval(agentDir: string): SubagentSettingRemovalReport {
  const report: SubagentSettingRemovalReport = { removed: [], invalid: [] };
  const path = join(agentDir, SUBAGENT_CONFIG_FILE);
  if (!existsSync(path)) return report;

  const config = readJsonObject(path);
  if (!config) {
    report.invalid.push(SUBAGENT_CONFIG_FILE);
    return report;
  }
  const keys = REMOVED_SUBAGENT_SETTINGS.filter((key) => key in config);
  if (keys.length === 0) return report;

  for (const key of keys) delete config[key];
  writeJsonObject(path, config);
  report.removed.push({ file: SUBAGENT_CONFIG_FILE, keys: [...keys] });
  return report;
}
