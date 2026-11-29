#!/usr/bin/env node
/**
 * Fork: keep the distro's subagent tool overrides in step with the bundled
 * pi-subagents package.
 *
 * Why this exists: `tools` in an agent definition (and in
 * `subagents.agentOverrides.<name>.tools`) is a *replacement* allowlist, not a
 * `+name` addition. A distro override written for pi-subagents 0.90.0 keeps
 * working when a later package ships a new tool for the same role — and the
 * role silently loses it. `defaultTools: ["+codemode"]` does not help here: it
 * edits the parent's default tool set, not a child's allowlist.
 *
 * So the packaging step (`scripts/distro-seed.mjs`) reads the staged package's
 * own `agents/*.md` frontmatter and requires:
 *   - every native builtin role ships a `tools` list (an empty or missing one
 *     fails the build: there is nothing to compare), and
 *   - every configured override of that role — the canonical name *and* each
 *     alias a user might have written — keeps every tool the package ships,
 *   - every tool an override adds beyond the package (`codemode` today) is in
 *     REVIEWED_EXTRAS: adding one is a deliberate decision, not silent drift.
 *
 * External CLI agents (`runner.type: external-cli`) are skipped: their tool
 * list belongs to the other program. Any other `runner` declaration is not a
 * shape this gate understands, and it fails the build instead of being ignored.
 *
 * The frontmatter grammar is deliberately finite (plain scalars, comma lists,
 * `- item` blocks and inline `[a, b]` arrays, plus one nested map for
 * `runner`). Anything outside it is an error, never a silently dropped agent or
 * tool: a gate that skips what it cannot read cannot protect anything.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Tools this distro deliberately grants on top of what the package ships.
 * `codemode` runs the pi host's official sandbox factory inside a native child
 * (pi-subagents docs, "How `tools` behaves"); the distro ships classifier and
 * image models that are only reachable from codemode scripts.
 */
export const REVIEWED_EXTRAS = ["codemode"];

/** Fields pi-subagents documents as lists on an agent definition. */
const LIST_FIELDS = new Set(["tools", "aliases", "defaultReads", "excludeTools", "skills", "extensions"]);

/** The one nested mapping an agent definition uses: an external runner. */
const NESTED_FIELDS = new Set(["runner"]);

/** Scalar starts that would need a real YAML parser (flow maps, anchors, tags…). */
const UNSUPPORTED_SCALAR = /^[[{&*!|>%@`]/;

function syntaxError(file, line, reason) {
  return new Error(`${file}:${line}: ${reason}`);
}

/**
 * One list value, in the shapes this gate reads: `a, b`, `[a, b]` or a `- item`
 * block. Anything else is reported, not guessed at. Returns the index of the
 * line after the value.
 */
function readList(lines, index, inline, file) {
  const value = inline.trim();
  if (!value) {
    const items = [];
    let line = index + 1;
    for (; line < lines.length; line += 1) {
      const raw = lines[line];
      if (!raw.trim()) continue;
      const block = /^\s+-\s*(\S.*?)\s*$/.exec(raw);
      if (!block) break;
      items.push(block[1]);
    }
    return { items, next: line };
  }
  if (value.startsWith("[")) {
    if (!value.endsWith("]")) {
      throw syntaxError(file, index + 1, `unterminated inline array for a list field: ${JSON.stringify(value)}`);
    }
    return { items: value.slice(1, -1).split(",").map((item) => item.trim()).filter(Boolean), next: index + 1 };
  }
  if (UNSUPPORTED_SCALAR.test(value) || value.includes("[") || value.includes("]")) {
    throw syntaxError(file, index + 1, `unsupported list syntax: ${JSON.stringify(value)}`);
  }
  return { items: value.split(",").map((item) => item.trim()).filter(Boolean), next: index + 1 };
}

/** A nested `runner:` mapping, one level deep, plain scalars only. */
function readNested(lines, index, file) {
  const entries = {};
  let line = index + 1;
  for (; line < lines.length; line += 1) {
    const raw = lines[line];
    if (!raw.trim()) continue;
    if (!/^\s+\S/.test(raw)) break;
    const pair = /^\s+([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(raw);
    if (!pair) throw syntaxError(file, line + 1, `unsupported nested declaration: ${JSON.stringify(raw.trim())}`);
    const [, key, value] = pair;
    if (!value.trim() || UNSUPPORTED_SCALAR.test(value.trim())) {
      throw syntaxError(file, line + 1, `unsupported value for runner.${key}: ${JSON.stringify(value.trim())}`);
    }
    entries[key] = value.trim();
  }
  return { entries, next: line };
}

/**
 * The frontmatter fields this gate needs.
 *
 * `file` is only used in error messages. Throws on a missing frontmatter block
 * or any construct outside the supported grammar: a definition this gate cannot
 * read must stop the build, because ignoring it would silently drop the role
 * (and every tool it ships) from the comparison.
 */
export function parseAgentDefinition(text, file = "<agent>") {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/.exec(text);
  if (!frontmatter) throw syntaxError(file, 1, "no YAML frontmatter block");
  const lines = frontmatter[1].split(/\r?\n/);
  const scalars = {};
  const lists = {};
  const nested = {};
  let index = 0;
  while (index < lines.length) {
    const raw = lines[index];
    if (!raw.trim()) {
      index += 1;
      continue;
    }
    if (/^\s/.test(raw)) {
      // A continuation line outside a block this gate opened.
      throw syntaxError(file, index + 1, `unexpected indented line: ${JSON.stringify(raw.trim())}`);
    }
    const pair = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(raw);
    if (!pair) throw syntaxError(file, index + 1, `unsupported frontmatter line: ${JSON.stringify(raw)}`);
    const [, key, inline] = pair;
    if (LIST_FIELDS.has(key)) {
      const list = readList(lines, index, inline, file);
      lists[key] = list.items;
      index = list.next;
      continue;
    }
    if (NESTED_FIELDS.has(key)) {
      if (inline.trim()) {
        throw syntaxError(file, index + 1, `${key} must be a mapping, not ${JSON.stringify(inline.trim())}`);
      }
      const block = readNested(lines, index, file);
      nested[key] = block.entries;
      index = block.next;
      continue;
    }
    if (!inline.trim()) {
      throw syntaxError(file, index + 1, `unsupported block for ${key}: this gate only reads ${[...NESTED_FIELDS].join(", ")}`);
    }
    if (UNSUPPORTED_SCALAR.test(inline.trim())) {
      throw syntaxError(file, index + 1, `unsupported value for ${key}: ${JSON.stringify(inline.trim())}`);
    }
    scalars[key] = inline.trim();
    index += 1;
  }

  const runner = nested.runner;
  if (runner && runner.type !== "external-cli") {
    throw syntaxError(
      file,
      1,
      `unsupported runner.type ${JSON.stringify(runner.type ?? "")}: only external-cli is a definition this gate can exclude`,
    );
  }
  return {
    name: typeof scalars.name === "string" && scalars.name ? scalars.name : null,
    aliases: lists.aliases ?? [],
    tools: lists.tools ?? [],
    // Only `runner.type: external-cli` is excluded; anything else already threw.
    external: Boolean(runner),
  };
}

/**
 * Every agent definition in a pi-subagents package's `agents/` directory.
 *
 * Throws on a duplicate canonical name or an ambiguous alias: resolving an
 * override against two definitions is exactly the silent mismatch this gate
 * exists to prevent.
 */
export function readAgentDefinitions(agentsDir) {
  const definitions = [];
  for (const entry of readdirSync(agentsDir)) {
    if (!entry.endsWith(".md")) continue;
    const path = join(agentsDir, entry);
    if (!statSync(path).isFile()) continue;
    definitions.push({ ...parseAgentDefinition(readFileSync(path, "utf8"), entry), file: entry });
  }
  definitions.sort((a, b) => a.file.localeCompare(b.file));
  validateDefinitions(definitions);
  return definitions;
}

/** Duplicate names and aliases that would make an override ambiguous. */
export function validateDefinitions(definitions) {
  const byName = new Map();
  for (const definition of definitions) {
    if (!definition.name) throw new Error(`${definition.file}: frontmatter has no name`);
    if (byName.has(definition.name)) {
      throw new Error(`duplicate agent name ${JSON.stringify(definition.name)}: ${byName.get(definition.name).file} and ${definition.file}`);
    }
    byName.set(definition.name, definition);
  }
  const aliasOwner = new Map();
  for (const definition of definitions) {
    for (const alias of definition.aliases) {
      if (byName.has(alias)) {
        throw new Error(`${definition.file}: alias ${JSON.stringify(alias)} is also the name of ${byName.get(alias).file}`);
      }
      const owner = aliasOwner.get(alias);
      if (owner && owner !== definition.file) {
        throw new Error(`alias ${JSON.stringify(alias)} is declared by both ${owner} and ${definition.file}`);
      }
      if (aliasOwner.get(alias) === definition.file) {
        throw new Error(`${definition.file}: alias ${JSON.stringify(alias)} is declared twice`);
      }
      aliasOwner.set(alias, definition.file);
    }
  }
}

/** Every name and alias an override may use for one definition. */
export function overrideKeysFor(agent) {
  return [agent.name, ...agent.aliases].filter(Boolean);
}

/**
 * Compare the bundled roles with the distro's overrides.
 *
 * `missingAgents` — a native role the package ships that the distro overrides
 * neither by name nor by alias.
 * `missingTools` — the real failure: an override would *remove* a tool the
 * package ships. One entry per configured key, so a correct canonical override
 * cannot mask a stale alias override.
 * `unreviewedTools` — an override grants a tool the package does not ship for
 * that role and REVIEWED_EXTRAS does not name.
 * `undeclaredTools` — a native role that ships no tools list (so there is
 * nothing to compare) and that the distro does not override explicitly.
 * `externalRoles` — an override for an external CLI agent: its tools belong to
 * that program, not to this list.
 * `unknownRoles` — an override for a name no definition uses.
 */
export function compareSubagentTools({ agents, approved, reviewedExtras = REVIEWED_EXTRAS }) {
  validateDefinitions(agents);
  const external = new Map(agents.filter((agent) => agent.external).map((agent) => [agent.name, agent]));
  const native = agents
    .filter((agent) => !agent.external)
    .sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""));

  const missingAgents = [];
  const missingTools = [];
  const unreviewedTools = [];
  const undeclaredTools = [];
  const externalRoles = [];
  const covered = [];
  const configured = new Set();

  for (const agent of native) {
    const keys = overrideKeysFor(agent).filter((key) => approved[key] !== undefined);
    for (const key of keys) configured.add(key);
    if (keys.length === 0) {
      if (agent.tools.length === 0) {
        // Nothing shipped to compare against and no explicit distro list: the
        // child's tools would come from whichever side wins by accident.
        undeclaredTools.push(agent.name);
      } else {
        missingAgents.push(agent.name);
      }
      continue;
    }
    if (agent.tools.length === 0) {
      // The distro wrote the list itself, so that list is the reviewed answer.
      covered.push(agent.name);
      continue;
    }
    covered.push(agent.name);
    for (const key of keys) {
      const override = approved[key];
      const absent = agent.tools.filter((tool) => !override.includes(tool));
      if (absent.length > 0) missingTools.push({ role: key, agent: agent.name, tools: absent });
      const extra = override.filter((tool) => !agent.tools.includes(tool) && !reviewedExtras.includes(tool));
      if (extra.length > 0) unreviewedTools.push({ role: key, agent: agent.name, tools: extra });
    }
  }

  for (const key of Object.keys(approved)) {
    if (configured.has(key)) continue;
    if (external.has(key) || [...external.values()].some((agent) => agent.aliases.includes(key))) {
      externalRoles.push(key);
      continue;
    }
  }
  const known = new Set([
    ...native.flatMap((agent) => overrideKeysFor(agent)),
    ...agents.flatMap((agent) => overrideKeysFor(agent)),
  ]);
  const unknownRoles = Object.keys(approved)
    .filter((key) => !known.has(key) && !externalRoles.includes(key))
    .sort();

  return {
    missingAgents,
    missingTools,
    unreviewedTools,
    undeclaredTools,
    externalRoles,
    unknownRoles,
    covered: covered.sort(),
  };
}

/** One line per problem, for a build log; empty when the overrides are in step. */
export function describeToolProblems(report) {
  const lines = [];
  for (const role of report.missingAgents) {
    lines.push(`${role}: the package ships this native role but the distro overrides no tools for it (by name or alias)`);
  }
  for (const { role, agent, tools } of report.missingTools) {
    lines.push(
      `${role}${role === agent ? "" : ` (alias of ${agent})`}: the distro override would remove ${tools.join(", ")} (a child's tools list replaces the shipped one)`,
    );
  }
  for (const { role, agent, tools } of report.unreviewedTools) {
    lines.push(
      `${role}${role === agent ? "" : ` (alias of ${agent})`}: the override grants ${tools.join(", ")} on top of the package; review it and add it to REVIEWED_EXTRAS`,
    );
  }
  for (const role of report.undeclaredTools) {
    lines.push(`${role}: the package ships no tools list for this native role, so the gate cannot compare one; declare its tools or override it explicitly`);
  }
  for (const role of report.externalRoles) {
    lines.push(`${role}: this names an external CLI agent; its tools belong to that program, not to this distribution's list`);
  }
  for (const role of report.unknownRoles) {
    lines.push(`${role}: no bundled agent of that name (aliases count)`);
  }
  return lines;
}

/**
 * The gate `scripts/distro-seed.mjs` runs against the staged package: what the
 * installer will actually contain, not the copy this dev machine has installed.
 */
export function verifyStagedSubagentTools({ seedDir, relativePath, approved, reviewedExtras }) {
  const agentsDir = join(seedDir, ...relativePath.split("/"), "agents");
  const report = compareSubagentTools({
    agents: readAgentDefinitions(agentsDir),
    approved,
    reviewedExtras,
  });
  return { agentsDir, report, problems: describeToolProblems(report) };
}
