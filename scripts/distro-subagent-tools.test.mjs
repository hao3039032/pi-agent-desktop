import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after } from "node:test";
import {
  REVIEWED_EXTRAS,
  compareSubagentTools,
  describeToolProblems,
  overrideKeysFor,
  parseAgentDefinition,
  readAgentDefinitions,
  validateDefinitions,
  verifyStagedSubagentTools,
} from "./distro-subagent-tools.mjs";
import { seedRelativePath } from "./distro-seed.mjs";

// This is the packaging gate: the distro's `subagentTools` must cover every
// native pi-subagents role. It reads the package the installer ships
// (src-tauri/resources/pi-seed), not whatever this machine has installed.
// `fileURLToPath`, not `URL.pathname`: the latter yields `/C:/…` on Windows.
const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
const distro = JSON.parse(readFileSync(join(rootDir, "distro", "distro.json"), "utf8"));
const STAGED_SEED = join(rootDir, "src-tauri", "resources", "pi-seed");
const STAGED_AGENTS = join(STAGED_SEED, ...seedRelativePath("npm:pi-subagents").split("/"), "agents");

const root = mkdtempSync(join(tmpdir(), "pi-subagent-tools-"));
after(() => rmSync(root, { recursive: true, force: true }));

let serial = 0;
function packageWith(definitions) {
  const dir = join(root, `agents-${serial++}`);
  mkdirSync(dir, { recursive: true });
  for (const [file, body] of Object.entries(definitions)) writeFileSync(join(dir, file), body);
  return dir;
}

function agent({ name, tools = [], aliases = [], runner = false, extra = [], rawTools = null, rawFrontmatter = null }) {
  const frontmatter = rawFrontmatter ?? [
    ...(name ? [`name: ${name}`] : []),
    ...(aliases.length ? [`aliases: ${aliases.join(", ")}`] : []),
    ...(runner ? ["runner:", "  type: external-cli", "  command: claude"] : []),
    ...(rawTools !== null ? [rawTools] : tools.length ? [`tools: ${tools.join(", ")}`] : []),
    ...extra,
  ];
  return ["---", ...frontmatter, "---", "", `You are ${name ?? "an agent"}.`].join("\n");
}

test("the reader takes the fields this gate needs, in the shapes pi-subagents documents", () => {
  const definition = parseAgentDefinition(`---
name: worker
aliases: developer, coder
tools: read, grep, codemode
acceptanceRole: writer
description: Implementation agent; comma, semicolons: fine
inheritSkills: false
---

Body text that mentions tools: no, it does not.
`);
  assert.deepEqual(definition, {
    name: "worker",
    aliases: ["developer", "coder"],
    tools: ["read", "grep", "codemode"],
    external: false,
  });

  // A `- item` block and an inline `[a, b]` array are the other two spellings.
  assert.deepEqual(parseAgentDefinition(agent({ name: "scout", rawTools: "tools:\n  - read\n  - bash" })).tools, ["read", "bash"]);
  assert.deepEqual(parseAgentDefinition(agent({ name: "scout", rawTools: "tools: [read, bash]" })).tools, ["read", "bash"]);
  assert.deepEqual(parseAgentDefinition(agent({ name: "scout", rawTools: "tools: []" })).tools, []);

  // Only `runner.type: external-cli` is an external agent.
  assert.equal(parseAgentDefinition(agent({ name: "claude-code", runner: true })).external, true);
  assert.equal(parseAgentDefinition(agent({ name: "worker", tools: ["read"] })).external, false);
});

test("a declaration this gate cannot read stops the build instead of dropping an agent", () => {
  for (const [label, body, reason] of [
    ["no frontmatter", "just text", /no YAML frontmatter/],
    ["flow mapping", agent({ name: "worker", rawFrontmatter: ["name: worker", "model: {id: x}"] }), /unsupported value for model/],
    ["anchor", agent({ name: "worker", extra: ["thinking: &level high"] }), /unsupported value for thinking/],
    ["unknown nested block", agent({ name: "worker", extra: ["windows:", "  type: x"] }), /unsupported block for windows/],
    ["stray indented line", agent({ name: "worker", rawFrontmatter: ["name: worker", "  lone: value"] }), /unexpected indented line/],
    ["unterminated array", agent({ name: "worker", rawTools: "tools: [read, bash" }), /unterminated inline array/],
    ["unsupported runner type", agent({ name: "worker", extra: ["runner:", "  type: http"] }), /unsupported runner\.type "http"/],
    ["runner without type", agent({ name: "worker", extra: ["runner:", "  command: x"] }), /unsupported runner\.type ""/],
    ["runner as a scalar", agent({ name: "worker", extra: ["runner: claude"] }), /runner must be a mapping/],
  ]) {
    assert.throws(() => parseAgentDefinition(body, `${label}.md`), reason, label);
  }
});

test("a role with no tools list is loud unless the distro overrides it explicitly", () => {
  // A new native role without `tools` has nothing to compare: that must fail
  // rather than be skipped, because its child tool set would be decided by
  // accident.
  const agents = readAgentDefinitions(packageWith({ "new-role.md": agent({ name: "new-role" }) }));
  const report = compareSubagentTools({ agents, approved: {} });
  assert.deepEqual(report.undeclaredTools, ["new-role"]);
  assert.deepEqual(report.missingAgents, []);
  assert.match(describeToolProblems(report)[0], /ships no tools list/);

  // An explicit distro list IS the reviewed answer for that role.
  const reviewed = compareSubagentTools({ agents, approved: { "new-role": ["read", "codemode"] } });
  assert.deepEqual(reviewed.undeclaredTools, []);
  assert.deepEqual(reviewed.covered, ["new-role"]);
  assert.deepEqual(reviewed.missingAgents, []);
  assert.deepEqual(describeToolProblems(reviewed), []);
});

test("a role that would lose a tool is the failure this gate exists for", () => {
  const agentsDir = packageWith({
    "worker.md": agent({ name: "worker", aliases: ["developer"], tools: ["read", "bash", "edit"] }),
    "scout.md": agent({ name: "scout", tools: ["read", "write"] }),
  });
  const agents = readAgentDefinitions(agentsDir);

  const covered = compareSubagentTools({
    agents,
    approved: { worker: ["read", "bash", "edit", "codemode"], scout: ["read", "write", "codemode"] },
  });
  assert.deepEqual(covered.missingTools, []);
  assert.deepEqual(covered.missingAgents, []);
  assert.deepEqual(covered.unreviewedTools, []);
  assert.deepEqual(covered.unknownRoles, []);
  assert.deepEqual(covered.covered, ["scout", "worker"]);

  const dropped = compareSubagentTools({
    agents,
    approved: { worker: ["read", "bash"], scout: ["read", "write"] },
  });
  assert.deepEqual(dropped.missingTools, [{ role: "worker", agent: "worker", tools: ["edit"] }]);
  assert.match(describeToolProblems(dropped)[0], /worker: the distro override would remove edit/);

  // A brand-new tool on the package side must fail the build, not be ignored.
  const grown = packageWith({ "worker.md": agent({ name: "worker", tools: ["read", "apply_patch"] }) });
  const missing = compareSubagentTools({
    agents: readAgentDefinitions(grown),
    approved: { worker: ["read", "codemode"] },
  });
  assert.deepEqual(missing.missingTools, [{ role: "worker", agent: "worker", tools: ["apply_patch"] }]);
});

test("every configured alias is checked, not just one chosen key", () => {
  const agentsDir = packageWith({
    "worker.md": agent({ name: "worker", aliases: ["developer", "coder"], tools: ["read", "edit"] }),
  });
  const agents = readAgentDefinitions(agentsDir);
  assert.deepEqual(overrideKeysFor(agents[0]), ["worker", "developer", "coder"]);

  // The canonical override is right; a stale alias override would still strip
  // `edit` from any child launched under that alias.
  const report = compareSubagentTools({
    agents,
    approved: {
      worker: ["read", "edit", "codemode"],
      developer: ["read", "codemode"],
      coder: ["read", "edit", "codemode"],
    },
  });
  assert.deepEqual(report.missingTools, [{ role: "developer", agent: "worker", tools: ["edit"] }]);
  assert.match(describeToolProblems(report)[0], /developer \(alias of worker\): .* would remove edit/);
  assert.deepEqual(report.missingAgents, []);

  // An alias-only override is still an override of that role.
  const aliasOnly = compareSubagentTools({ agents, approved: { coder: ["read", "edit", "codemode"] } });
  assert.deepEqual(aliasOnly.missingAgents, []);
  assert.deepEqual(aliasOnly.missingTools, []);
  assert.deepEqual(aliasOnly.covered, ["worker"]);
});

test("an unreviewed grant is rejected; the reviewed extras are allowed", () => {
  const agentsDir = packageWith({ "reviewer.md": agent({ name: "reviewer", tools: ["read", "watchdog_diff"] }) });
  const agents = readAgentDefinitions(agentsDir);
  assert.ok(REVIEWED_EXTRAS.includes("codemode"));

  const extra = compareSubagentTools({ agents, approved: { reviewer: ["read", "watchdog_diff", "bash"] } });
  assert.deepEqual(extra.unreviewedTools, [{ role: "reviewer", agent: "reviewer", tools: ["bash"] }]);
  assert.match(describeToolProblems(extra)[0], /review it and add it to REVIEWED_EXTRAS/);

  const reviewed = compareSubagentTools({ agents, approved: { reviewer: ["read", "watchdog_diff", "codemode"] } });
  assert.deepEqual(reviewed.unreviewedTools, []);
});

test("a role nobody overrides, an external CLI role, and a role the package no longer ships", () => {
  const agentsDir = packageWith({
    "worker.md": agent({ name: "worker", tools: ["read"] }),
    "reviewer.md": agent({ name: "reviewer", tools: ["read"] }),
    "claude-code.md": agent({ name: "claude-code", runner: true }),
  });
  const report = compareSubagentTools({
    agents: readAgentDefinitions(agentsDir),
    approved: { worker: ["read"], "claude-code": ["read"], "gpt-pro": ["read"] },
  });
  assert.deepEqual(report.missingAgents, ["reviewer"]);
  assert.deepEqual(report.externalRoles, ["claude-code"]);
  assert.deepEqual(report.unknownRoles, ["gpt-pro"]);
  assert.deepEqual(report.covered, ["worker"]);
  const lines = describeToolProblems(report).join("\n");
  assert.match(lines, /reviewer: the package ships this native role/);
  assert.match(lines, /claude-code: this names an external CLI agent/);
  assert.match(lines, /gpt-pro: no bundled agent of that name/);

  // An alias of an external agent is the same verdict, not an unknown role.
  const aliased = compareSubagentTools({
    agents: readAgentDefinitions(packageWith({
      "worker.md": agent({ name: "worker", tools: ["read"] }),
      "claude-code.md": agent({ name: "claude-code", aliases: ["cc"], runner: true }),
    })),
    approved: { worker: ["read"], cc: ["read"] },
  });
  assert.deepEqual(aliased.externalRoles, ["cc"]);
  assert.deepEqual(aliased.unknownRoles, []);
});

test("duplicate names and ambiguous aliases stop the build", () => {
  const duplicate = packageWith({
    "a.md": agent({ name: "worker", tools: ["read"] }),
    "b.md": agent({ name: "worker", tools: ["read"] }),
  });
  assert.throws(() => readAgentDefinitions(duplicate), /duplicate agent name "worker"/);

  // An alias that shadows another agent's name.
  const shadows = packageWith({
    "worker.md": agent({ name: "worker", aliases: ["scout"], tools: ["read"] }),
    "scout.md": agent({ name: "scout", tools: ["read"] }),
  });
  assert.throws(() => readAgentDefinitions(shadows), /alias "scout" is also the name of/);

  // The same alias on two agents.
  const shared = packageWith({
    "a.md": agent({ name: "a", aliases: ["helper"], tools: ["read"] }),
    "b.md": agent({ name: "b", aliases: ["helper"], tools: ["read"] }),
  });
  assert.throws(() => readAgentDefinitions(shared), /alias "helper" is declared by both/);

  // A missing name is not a definition this gate can resolve overrides for.
  assert.throws(() => readAgentDefinitions(packageWith({ "x.md": agent({ tools: ["read"] }) })), /frontmatter has no name/);

  // The same checks run for hand-built agents (the unit-level API).
  assert.throws(
    () => validateDefinitions([
      { name: "worker", aliases: [], tools: [], external: false, file: "a.md" },
      { name: "worker", aliases: [], tools: [], external: false, file: "b.md" },
    ]),
    /duplicate agent name/,
  );
});

test("the shipped distro.json covers the package the installer stages", {
  skip: !existsSync(STAGED_AGENTS) && "pi-seed is not staged in this checkout (run scripts/distro-seed.mjs)",
}, () => {
  assert.ok(distro.subagentTools, "distro.json must ship subagentTools");
  const { report, problems } = verifyStagedSubagentTools({
    seedDir: STAGED_SEED,
    relativePath: seedRelativePath("npm:pi-subagents"),
    approved: distro.subagentTools,
  });
  assert.deepEqual(problems, [], problems.join("\n"));
  // The 7 bundled native roles, aliases included, and nothing invented.
  assert.deepEqual(report.covered, [
    "delegate",
    "evidence-auditor",
    "oracle",
    "researcher",
    "reviewer",
    "scout",
    "worker",
  ]);
  for (const [role, tools] of Object.entries(distro.subagentTools)) {
    assert.ok(tools.includes("codemode"), `${role} must be able to run a codemode script`);
    assert.equal(new Set(tools).size, tools.length, `${role} repeats a tool`);
    // `+name` / `-name` entries are only valid in defaultTools: a tools list
    // replaces the default set, and pi-subagents fails the launch instead.
    assert.ok(!tools.some((tool) => /^[+-]/.test(tool)), `${role} must name plain tools`);
  }
});
