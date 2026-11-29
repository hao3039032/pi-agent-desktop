/**
 * Distribution defaults for the bundled pi-subagents roles' tool allowlists.
 *
 * `tools` in pi-subagents is a replacement allowlist, not an addition: a role
 * with `tools: [read, bash]` gets exactly those two, and `defaultTools:
 * ["+codemode"]` only edits the *parent* session's default set. So a role that
 * should have `codemode` needs it named in its own list, and a list that misses
 * a tool the package ships silently removes it (scripts/distro-subagent-tools.mjs
 * fails the package build for that).
 *
 * This seeds the lists once, into `settings.json`'s
 * `subagents.agentOverrides.<role>.tools`. A role the user already configured —
 * including `tools: []` — is left exactly as it is, and so is a disabled role.
 * The result is the user's own settings file; nothing here runs at session
 * start, so a role's list is never re-widened behind their back.
 */
import { isRecord } from "./json-file";

export interface SubagentToolsReport {
  /** Roles that got the distro's list. */
  applied: string[];
  /** Roles that already had a `tools` key (including `[]`): kept as is. */
  kept: string[];
  /** Roles the user disabled: kept disabled, and not given a list. */
  disabled: string[];
  /** Roles whose override is not an object: left untouched. */
  invalid: string[];
}

/** `settings.subagents` after the defaults, plus what happened to each role. */
export function seedSubagentTools(
  existing: unknown,
  defaults: Record<string, readonly string[]>,
): { subagents: unknown; report: SubagentToolsReport } {
  const roles = Object.keys(defaults);
  // A hand-edited value of another shape is the user's: replacing it would
  // discard configuration this code does not understand, and pi-subagents
  // reports its own error for it.
  if (existing !== undefined && !isRecord(existing)) {
    return { subagents: existing, report: { applied: [], kept: [], disabled: [], invalid: roles } };
  }
  const report: SubagentToolsReport = { applied: [], kept: [], disabled: [], invalid: [] };
  const subagents: Record<string, unknown> = isRecord(existing) ? { ...existing } : {};
  if (subagents.agentOverrides !== undefined && !isRecord(subagents.agentOverrides)) {
    return { subagents: existing, report: { applied: [], kept: [], disabled: [], invalid: roles } };
  }
  const overrides: Record<string, unknown> = isRecord(subagents.agentOverrides)
    ? { ...subagents.agentOverrides }
    : {};

  for (const [role, tools] of Object.entries(defaults)) {
    const current = overrides[role];
    if (current === undefined) {
      overrides[role] = { tools: [...tools] };
      report.applied.push(role);
      continue;
    }
    if (!isRecord(current)) {
      // A hand-edited value of another shape is the user's; guessing a merge
      // would replace something this code does not understand.
      report.invalid.push(role);
      continue;
    }
    if (current.disabled === true) {
      report.disabled.push(role);
      continue;
    }
    if ("tools" in current) {
      report.kept.push(role);
      continue;
    }
    // Every other override field (model, thinking, output, …) stays.
    overrides[role] = { ...current, tools: [...tools] };
    report.applied.push(role);
  }

  subagents.agentOverrides = overrides;
  return { subagents, report };
}

/** One line for the start-up log; empty when the defaults were already in place. */
export function describeSubagentSeed(report: SubagentToolsReport): string {
  const parts: string[] = [];
  if (report.applied.length > 0) parts.push(`tools set for ${report.applied.join(", ")}`);
  if (report.kept.length > 0) parts.push(`kept the user's own lists: ${report.kept.join(", ")}`);
  if (report.disabled.length > 0) parts.push(`left disabled: ${report.disabled.join(", ")}`);
  if (report.invalid.length > 0) parts.push(`not an object, left alone: ${report.invalid.join(", ")}`);
  return parts.join("; ");
}
