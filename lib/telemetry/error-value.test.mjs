import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { errorKindOf } = await jiti.import("./error-value.ts");

test("a standard error is counted under its class", () => {
  assert.equal(errorKindOf(new TypeError("x is undefined")), "TypeError");
  assert.equal(errorKindOf(new RangeError("out of range")), "RangeError");
  assert.equal(errorKindOf(new Error("plain")), "Error");
  const system = Object.assign(new Error("ENOENT: no such file or directory"), { name: "SystemError", code: "ENOENT" });
  assert.equal(errorKindOf(system), "SystemError");
  assert.equal(errorKindOf(new DOMException("The user aborted a request.", "AbortError")), "AbortError");
});

test("a class of the app's or a provider's own counts as Error: its name is text someone chose", () => {
  class SecretPromptError extends Error {}
  assert.equal(errorKindOf(new SecretPromptError("the prompt text")), "Error");
  const renamed = Object.assign(new TypeError("x"), { name: "请帮我修复这个 bug" });
  assert.equal(errorKindOf(renamed), "Error");
  // A name that is not a string never makes reporting throw.
  assert.equal(errorKindOf(Object.assign(new Error("x"), { name: Symbol("odd") })), "Error");
});

test("a value that is not an error is NonError, whatever it carries", () => {
  assert.equal(errorKindOf("assistant: Sure, here is the whole reply"), "NonError");
  assert.equal(errorKindOf({ message: "the prompt", prompt: "the prompt" }), "NonError");
  assert.equal(errorKindOf(undefined), "NonError");
});
