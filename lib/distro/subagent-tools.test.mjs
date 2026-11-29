import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true, moduleCache: false });
const { describeSubagentSeed, seedSubagentTools } = await jiti.import("./subagent-tools.ts");

const DEFAULTS = {
  worker: ["read", "bash", "codemode"],
  scout: ["read", "codemode"],
};

test("a role without a tools key gets the distribution's whole list", () => {
  const { subagents, report } = seedSubagentTools(undefined, DEFAULTS);
  assert.deepEqual(subagents, {
    agentOverrides: {
      worker: { tools: ["read", "bash", "codemode"] },
      scout: { tools: ["read", "codemode"] },
    },
  });
  assert.deepEqual(report.applied, ["worker", "scout"]);
  assert.equal(describeSubagentSeed(report), "tools set for worker, scout");

  // The defaults are copied, never shared with the config object.
  subagents.agentOverrides.worker.tools.push("edit");
  assert.deepEqual(DEFAULTS.worker, ["read", "bash", "codemode"]);
});

test("a role's own tools list is kept, including an empty one", () => {
  const existing = {
    agentOverrides: {
      worker: { model: "lw/deepseek-v4.1-flash", tools: ["read"] },
      scout: { tools: [] },
    },
    defaultModel: "lw/glm-5.4",
  };
  const { subagents, report } = seedSubagentTools(existing, DEFAULTS);
  assert.deepEqual(subagents.agentOverrides.worker, { model: "lw/deepseek-v4.1-flash", tools: ["read"] });
  assert.deepEqual(subagents.agentOverrides.scout, { tools: [] });
  assert.equal(subagents.defaultModel, "lw/glm-5.4");
  assert.deepEqual(report.kept, ["worker", "scout"]);
  assert.deepEqual(report.applied, []);
});

test("other override fields survive, and a disabled role is left alone", () => {
  const existing = {
    agentOverrides: {
      worker: { thinking: "high", output: "research.md" },
      scout: { disabled: true, model: "lw/glm-5.4" },
    },
  };
  const { subagents, report } = seedSubagentTools(existing, DEFAULTS);
  // The worker keeps its own fields and gains only the tools list.
  assert.deepEqual(subagents.agentOverrides.worker, {
    thinking: "high",
    output: "research.md",
    tools: ["read", "bash", "codemode"],
  });
  // A disabled role is not given a list: that would be a second change to a
  // role the user turned off.
  assert.deepEqual(subagents.agentOverrides.scout, { disabled: true, model: "lw/glm-5.4" });
  assert.deepEqual(report.disabled, ["scout"]);
  assert.deepEqual(report.applied, ["worker"]);
  assert.equal(describeSubagentSeed(report), "tools set for worker; left disabled: scout");
});

test("a role nobody in the distro knows about is untouched", () => {
  const existing = { agentOverrides: { specialist: { tools: ["read", "web_search"] } } };
  const { subagents } = seedSubagentTools(existing, DEFAULTS);
  assert.deepEqual(subagents.agentOverrides.specialist, { tools: ["read", "web_search"] });
});

test("a value of another shape is reported and never replaced", () => {
  for (const existing of ["subagents", ["worker"], { agentOverrides: ["worker"] }, { agentOverrides: "worker" }]) {
    const { subagents, report } = seedSubagentTools(existing, DEFAULTS);
    assert.deepEqual(subagents, existing, JSON.stringify(existing));
    assert.deepEqual(report.invalid, ["worker", "scout"]);
    assert.deepEqual(report.applied, []);
    assert.match(describeSubagentSeed(report), /not an object, left alone/);
  }
  // One malformed role does not stop the others.
  const mixed = seedSubagentTools({ agentOverrides: { worker: "read,bash" } }, DEFAULTS);
  assert.deepEqual(mixed.subagents.agentOverrides.worker, "read,bash");
  assert.deepEqual(mixed.subagents.agentOverrides.scout, { tools: ["read", "codemode"] });
  assert.deepEqual(mixed.report.invalid, ["worker"]);
  assert.deepEqual(mixed.report.applied, ["scout"]);
});

test("running twice changes nothing the second time", () => {
  const first = seedSubagentTools(undefined, DEFAULTS);
  const second = seedSubagentTools(first.subagents, DEFAULTS);
  assert.deepEqual(second.subagents, first.subagents);
  assert.deepEqual(second.report.applied, []);
  assert.deepEqual(second.report.kept, ["worker", "scout"]);
});
