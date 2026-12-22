import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import ts from "typescript";
import { createJiti } from "jiti";

// This fork's two promises about Settings › General › Privacy › "Send error reports and usage
// data" (lib/telemetry/), each pinned here so a later edit or an upstream merge cannot undo it
// quietly:
//
//   1. It is OFF by default. Until a person turns it on, nothing is recorded, nothing is sent,
//      and no request reaches the receiver.
//   2. Chat prompts and replies never leave the machine through it, switch on or off: the
//      module reads no session or transcript code, a usage count can only be a plain identifier
//      plus a number, and an error report keeps just the first line of an exception's message —
//      and no exception this app raises puts a prompt or a reply into its message.
//
// The one channel of free text is that first line. A provider's own error text (a 4xx body)
// can pass through it when a request fails; it is scrubbed for paths, addresses, URLs, names
// and credentials first (lib/telemetry/sanitize.ts), and it is not something the app writes.

const root = join(import.meta.dirname, "..", "..");
const jiti = createJiti(import.meta.url, { tsconfigPaths: true, interopDefault: true });
const store = await jiti.import("./store.ts");
const settings = await jiti.import("./settings.ts");
const uploader = await jiti.import("./uploader.ts");
const { isValidUsageName } = await jiti.import("./sanitize.ts");

delete process.env.NODE_TEST_CONTEXT;
delete process.env.CI;
delete process.env.DO_NOT_TRACK;
delete process.env.PI_WEB_TELEMETRY;

function fresh(settingsJson) {
  const dir = join(root, ".tmp-telemetry-" + process.pid + "-" + Math.random().toString(36).slice(2));
  const paths = { path: join(dir, "pi-web", "telemetry.json"), settingsPath: join(dir, "pi-web", "settings.json") };
  store.resetTelemetryRuntime(paths);
  if (settingsJson !== undefined) {
    mkdirSync(join(dir, "pi-web"), { recursive: true });
    writeFileSync(paths.settingsPath, typeof settingsJson === "string" ? settingsJson : JSON.stringify(settingsJson));
    tempDirs.push(dir);
  }
  return paths;
}
const tempDirs = [];
test.after(() => {
  store.resetTelemetryRuntime();
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 1. Off by default, and inert while off
// ---------------------------------------------------------------------------

test("off by default: a missing, keyless or unreadable settings file keeps it off; only a stored true turns it on", () => {
  assert.equal(settings.isTelemetryEnabled(fresh().settingsPath, {}), false, "no settings file");
  assert.equal(settings.isTelemetryEnabled(fresh({ artifactsPrompt: true }).settingsPath, {}), false, "a file without the key");
  assert.equal(settings.isTelemetryEnabled(fresh("{not json").settingsPath, {}), false, "an unreadable file");
  assert.equal(settings.isTelemetryEnabled(fresh({ telemetry: true }).settingsPath, {}), true, "a person turned it on");
  assert.equal(settings.isTelemetryEnabled(fresh({ telemetry: true }).settingsPath, { DO_NOT_TRACK: "1" }), false, "the environment still wins");
});

test("while off nothing is written, built or sent: no telemetry file, no report, no request", async () => {
  const { path, settingsPath } = fresh(); // the default: off
  assert.equal(settings.isTelemetryEnabled(settingsPath, {}), false);
  store.recordUsage("cmd.prompt");
  store.recordUsage("ui.page.tasks");
  store.recordErrorValue("server", new Error("TypeError: x is undefined"), "route /api/sessions/[id]");
  store.recordErrorValue("server", "a rejected string", "unhandled-rejection");
  store.flushTelemetry();
  assert.equal(existsSync(path), false, "no telemetry file is created while off");

  let requests = 0;
  const fetchImpl = async () => { requests += 1; return new Response("{}", { status: 200 }); };
  assert.equal(await uploader.sendPendingTelemetry(fetchImpl, {}), false, "nothing to send");
  assert.equal(uploader.buildTelemetryReport("2026-12-16", {}), null, "no report is built");
  assert.equal(requests, 0, "no request reaches the receiver");
});

test("the page's reporter is inert until the server says on, and the switch renders off until then", () => {
  const client = readFileSync(join(root, "lib/telemetry/client.ts"), "utf8");
  assert.match(client, /enabled = data\?\.enabled === true;/, "only an explicit true from /api/telemetry/settings turns the page side on");
  assert.match(client, /if \(enabled === false \|\| typeof window === "undefined"\) return;/, "trackUsage does nothing while off");
  const section = readFileSync(join(root, "components/TelemetrySettingsSection.tsx"), "utf8");
  assert.match(section, /checked=\{state\?\.enabled \?\? false\}/, "the switch never shows on before the server has answered");
});

// ---------------------------------------------------------------------------
// 2. Prompts and replies never leave through it
// ---------------------------------------------------------------------------

test("a usage count can only be a plain identifier and a number: no prompt or reply can be a key or a value", () => {
  const file = store.emptyTelemetryFile("install");
  const day = "2026-12-16";
  const notNames = [
    "请帮我修复这个 bug",
    "Sure, here is the fixed function:",
    "user: 帮我写一个函数", "reply: def f(): pass", "cmd.prompt is the prompt text",
    "a b", "Prompt text", "x".repeat(200), "", "prompt\n", "<tool>read</tool>",
  ];
  for (const name of notNames) {
    assert.equal(isValidUsageName(name), false, JSON.stringify(name));
    assert.equal(store.addUsage(file, day, name), false, JSON.stringify(name));
  }
  assert.equal(store.addUsage(file, day, "cmd.prompt"), true);
  assert.equal(store.addUsage(file, day, "cmd.prompt", "12"), false, "a count that is not a number is refused");
  assert.equal(store.addUsage(file, day, "cmd.prompt", NaN), false);
  assert.deepEqual(file.days[day], { usage: { "cmd.prompt": 1 }, errors: [] });
});

const ERROR_RECORD_KEYS = ["source", "kind", "message", "stack", "where", "count", "firstAt", "lastAt"];

test("an error record has no field for content, and its message is one scrubbed line", () => {
  const file = store.emptyTelemetryFile("install");
  const prompt = "Please refactor lib/foo.ts and explain every change you make";
  const record = store.sanitizeErrorInput({
    source: "server",
    kind: "TypeError",
    // Later lines are where a dump of input would be; only the first line is kept.
    message: `Cannot read properties of undefined (reading 'x')\n${prompt}\nassistant: Sure! Here is the plan …`,
    stack: `TypeError: Cannot read properties of undefined (reading 'x')\n    at handler (<app>/app/api/sessions/[id]/route.ts:10:5)\n    at ${"/home/me/projects/secret/"}lib/x.ts:1:1`,
    where: "route /api/sessions/[id]",
  }, { homes: ["/home/me"], appRoot: root });
  assert.deepEqual(Object.keys(record).sort(), ["kind", "message", "source", "stack", "where"]);
  assert.equal(record.message, "Cannot read properties of undefined (reading 'x')");
  assert.doesNotMatch(record.stack, /secret|\/home\/me/);
  assert.equal(store.addSanitizedError(file, "2026-12-16", record), true);
  const stored = file.days["2026-12-16"].errors[0];
  assert.deepEqual(Object.keys(stored).sort(), [...ERROR_RECORD_KEYS].sort());
  assert.equal(JSON.stringify(stored).includes(prompt), false);
});

test("the telemetry module imports no session, transcript, message or SDK code", () => {
  // A closed import surface is what makes "it never reads a conversation" a fact about the
  // code rather than a promise: add a module here only after reviewing what it can reach.
  const allowed = new Set([
    "./error-value", "./sanitize", "./settings", "./store", "./uploader", "./client",
    "../agent-dir", "../atomic-file", "../user-home", "../artifact-settings", "../branding",
    "../desktop-api", "../desktop-server-token",
  ]);
  const nodeBuiltins = /^[a-z][a-z0-9+.-]*:(?!\/\/)/; // node:fs, fs, path, crypto, os, net …
  const offenders = [];
  for (const name of readdirSync(join(root, "lib/telemetry"))) {
    if (!/\.ts$/.test(name) || /\.test\./.test(name) || name === "types.ts") continue;
    const source = readFileSync(join(root, "lib/telemetry", name), "utf8");
    for (const [, specifier] of source.matchAll(/from\s+["']([^"']+)["']/g)) {
      if (nodeBuiltins.test(specifier) || allowed.has(specifier)) continue;
      offenders.push(`${name}: ${specifier}`);
    }
  }
  assert.deepEqual(offenders, []);
  // And nothing outside it hands telemetry anything but a name, an error or a route pattern.
  const files = [];
  for (const dir of ["app", "lib", "components", "hooks"]) {
    for (const name of readdirSync(join(root, dir), { recursive: true })) {
      if (/\.(ts|tsx)$/.test(name) && !/\.test\./.test(name) && !name.startsWith("telemetry")) files.push(join(dir, name));
    }
  }
  const bad = [];
  let counted = 0;
  for (const file of files) {
    const text = readFileSync(join(root, file), "utf8");
    if (!/recordUsage\(|trackUsage\(|recordErrorValue\(|recordError\(/.test(text)) continue;
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const visit = (node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression.getText(sf);
        const line = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
        if (callee === "recordUsage" || callee === "trackUsage") {
          counted += 1;
          // The name: a string literal, a choice between literals, or a template whose only
          // hole is a bounded identifier (`type` allow-listed by COUNTED_COMMAND_TYPES, a
          // view / section name, the server-validated `ui.*` pass-through). Never a value
          // that could be text a person typed: isValidUsageName refuses such keys anyway.
          // `ui.${name}`.slice(0, 64) wraps the template in a bounded slice.
          const unslice = (a) => (ts.isCallExpression(a) && ts.isPropertyAccessExpression(a.expression) && a.expression.name.text === "slice")
            ? a.expression.expression : a;
          const arg = node.arguments[0] && unslice(node.arguments[0]);
          const ok = arg && (
            ts.isStringLiteral(arg) || ts.isConditionalExpression(arg) || (
              ts.isTemplateExpression(arg)
              && /^[a-z]+(\.[a-z]+)*\.$/.test(arg.head.text)
              && arg.templateSpans.every((span) => ts.isIdentifier(span.expression) && /^[a-z][A-Za-z]*$/.test(span.expression.text))
            )
          );
          if (!ok) bad.push(`${file}:${line(node)} ${arg?.getText(sf)}`);
          // The count, when given, is a number.
          if (node.arguments[1] && !/Math\.(min|floor)|\d/.test(node.arguments[1].getText(sf))) bad.push(`${file}:${line(node)} count ${node.arguments[1].getText(sf)}`);
        }
        if (callee === "recordErrorValue" || callee === "recordError") {
          counted += 1;
          // The error is an Error-like value or a caught reason; `where` is a fixed string or
          // a route pattern — never content.
          const where = node.arguments[callee === "recordErrorValue" ? 2 : 0];
          if (where && callee === "recordErrorValue" && !ts.isStringLiteral(where) && !/context\?\.route/.test(where.getText(sf))) {
            bad.push(`${file}:${line(node)} where ${where.getText(sf)}`);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  assert.ok(counted >= 9, `found only ${counted} telemetry call sites`);
  assert.deepEqual(bad, []);
});

test("no exception this app raises puts a prompt or a reply into its message", () => {
  // Error messages are the only free text an error report keeps (first line). An exception
  // built from what a person typed would carry it; none is. What is allowed: an Error's own
  // message (`error.message`, `failure.message`, `this.toolsFailure.message`) and a local
  // `message` that the surrounding lines derive from one (a status or validation text). What
  // is not: a variable named like a conversation part, or `.content` / `.text` / `.messages` /
  // `.prompt` read off anything (an Error has none of those), or `.message` read off a
  // command, a request body or a transcript entry.
  const CONVERSATION_PART = /^(prompt|reply|answer|transcript|userPrompt|userText)$/;
  const CONVERSATION_FIELD = /^(content|text|messages|prompts|prompt|reply)$/;
  const ERROR_LIKE = /(?:error|err|failure|cause|toolsFailure)/i;
  const DERIVED_FROM_ERROR = /error\.message|errorMessage|failure\.message|data\.error|payload\)\.message|message: string|String\(error\)|\/\*[^]*?\*\//;
  const offenders = [];
  for (const dir of ["app", "lib", "components", "hooks"]) {
    for (const name of readdirSync(join(root, dir), { recursive: true })) {
      if (!/\.(ts|tsx)$/.test(name) || /\.test\./.test(name)) continue;
      const file = join(dir, name);
      const text = readFileSync(join(root, file), "utf8");
      if (!/new [A-Za-z]*Error\(/.test(text)) continue;
      const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const visit = (node) => {
        if (ts.isNewExpression(node) && /[A-Za-z]*Error$/.test(node.expression.getText(sf)) && node.arguments) {
          for (const arg of node.arguments) {
            const check = (expr) => {
              if (ts.isIdentifier(expr)) {
                if (CONVERSATION_PART.test(expr.text)) return expr.text;
                if (expr.text === "message") {
                  // A local `message`: fine only when the lines above derive it from an error
                  // or take it as a status string.
                  const before = text.slice(Math.max(0, arg.getStart(sf) - 900), arg.getStart(sf));
                  if (!DERIVED_FROM_ERROR.test(before)) return "message (not derived from an error)";
                }
              }
              if (ts.isPropertyAccessExpression(expr)) {
                if (CONVERSATION_FIELD.test(expr.name.text)) return expr.getText(sf);
                if (expr.name.text === "message" && !ERROR_LIKE.test(expr.expression.getText(sf))) return expr.getText(sf);
              }
              return null;
            };
            const found = ts.isTemplateExpression(arg)
              ? arg.templateSpans.map((span) => check(span.expression)).find(Boolean)
              : check(arg);
            if (found) offenders.push(`${file}:${sf.getLineAndCharacterOfPosition(arg.getStart(sf)).line + 1} \${${found}} in new ${node.expression.getText(sf)}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
  }
  assert.deepEqual(offenders, []);
});
