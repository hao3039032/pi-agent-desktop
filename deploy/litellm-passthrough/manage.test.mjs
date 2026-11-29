import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import {
  DEFAULTS,
  DESIRED_ENDPOINT,
  ManageError,
  apply,
  createClient,
  creationReceipt,
  differences,
  entryId,
  listEndpoints,
  main,
  parseResponse,
  planApply,
  remoteScript,
  rollback,
  verifyPublicRefusal,
  verifyRegistration,
} from "./manage.mjs";

// Offline: a fake ssh executor answers with the bytes the container client
// would print and records every command. Nothing here needs a server, an ssh
// target or a key.
function fakeExecutor(responses) {
  const commands = [];
  const exec = (command) => {
    commands.push(command);
    const next = responses.shift();
    if (next === undefined) throw new Error(`unexpected request: ${command.slice(0, 80)}`);
    return { status: 0, stdout: next, stderr: "" };
  };
  return { exec, commands };
}

function json(status, body) {
  return `${JSON.stringify(body)}\n${status}`;
}

/** What the gateway lists after `apply` created the endpoint. */
const REGISTERED = { ...DESIRED_ENDPOINT };

const dir = await mkdtemp(join(tmpdir(), "pi-litellm-receipt-"));
after(() => rm(dir, { recursive: true, force: true }));

let serial = 0;
function receiptPath() {
  return join(dir, `receipt-${serial++}.json`);
}

test("the registration uses the gateway's field names and the approved values", () => {
  // `id` is the creation field; the delete call takes that id as
  // `endpoint_id`. The endpoint itself is exactly the approved one.
  assert.deepEqual(DESIRED_ENDPOINT, {
    id: "pi-agent-desktop-releases",
    path: "/pi-agent-desktop",
    target: "https://github.com/hao3039032/pi-agent-desktop/releases",
    include_subpath: true,
    auth: true,
    methods: ["GET"],
    cost_per_request: 0,
    timeout: 600,
    headers: {},
  });
  assert.equal(entryId({ id: "x" }), "x");
  assert.equal(entryId({ endpoint_id: "x" }), null, "the list is read by its own field name");
});

test("the master key only travels through the container's own environment", () => {
  for (const request of [
    { method: "GET", path: "/config/pass_through_endpoint" },
    { method: "POST", path: "/config/pass_through_endpoint", body: DESIRED_ENDPOINT },
    { method: "DELETE", path: "/config/pass_through_endpoint?endpoint_id=x" },
  ]) {
    const script = remoteScript(request);
    assert.match(script, /\$LITELLM_MASTER_KEY/);
    // curl reads the header from stdin, python from the environment: either
    // way the key is not in argv and not in a file.
    assert.match(script, /-K -/);
    assert.match(script, /os\.environ\.get\("LITELLM_MASTER_KEY"/);
    assert.doesNotMatch(script, /sk-[A-Za-z0-9]/);
    assert.doesNotMatch(script, /LITELLM_MASTER_KEY=/);
    assert.doesNotMatch(script, />\s*\S*tmp/);
    // Only loopback addresses are called.
    assert.match(script, /http:\/\/127\.0\.0\.1:4000/);
  }
});

test("management requests stay on loopback, off proxies and off redirects", () => {
  const script = remoteScript({ method: "GET", path: "/config/pass_through_endpoint" });
  // curl: no proxy, bounded, and no `-L`.
  assert.match(script, /--noproxy '\*'/);
  assert.match(script, /--max-time 30/);
  assert.doesNotMatch(script, /\s-L\s/);
  // python fallback: refuses redirects and disables proxies as well.
  assert.match(script, /class NoRedirect/);
  assert.match(script, /urllib\.request\.ProxyHandler\(\{\}\)/);
  assert.match(script, /NoRedirect, urllib\.request\.ProxyHandler/);
  // curl is only *checked*, never installed.
  assert.match(script, /command -v curl/);
  assert.match(script, /command -v python3/);
  assert.doesNotMatch(script, /apk add|apt-get|pip install/);
});

test("a non-loopback in-container base is refused instead of becoming an exfiltration hop", async () => {
  for (const localBase of ["https://ai-new-api.91prize.com", "http://10.0.0.5:4000", "not a url"]) {
    assert.throws(
      () => createClient(() => ({ status: 0, stdout: "" }), { localBase }),
      ManageError,
      localBase,
    );
  }
});

test("curl output is split into body and status, and a broken answer is reported", () => {
  assert.deepEqual(parseResponse('{"ok":true}\n200'), { status: 200, body: '{"ok":true}', json: { ok: true } });
  assert.deepEqual(parseResponse("\n204"), { status: 204, body: "", json: undefined });
  assert.deepEqual(parseResponse("not json\n502"), { status: 502, body: "not json", json: undefined });
  assert.throws(() => parseResponse("no status"), /answered nothing/);
});

test("apply creates the relay, re-reads it, and records a receipt without secrets", async () => {
  const path = receiptPath();
  const run = fakeExecutor([
    json(200, [{ id: "exa-search", path: "/exa/search", target: "https://api.exa.ai/search" }]),
    json(200, { id: DESIRED_ENDPOINT.id }),
    json(200, [REGISTERED]),
  ]);
  const created = await apply(createClient(run.exec), { receipt: path });
  assert.equal(created.action, "create");
  assert.equal(run.commands.length, 3, "create, then re-read the list");
  assert.match(run.commands[1], /-X POST/);
  assert.match(run.commands[1], /"path":"\\?\/pi-agent-desktop/);
  // The existing /exa endpoints stay: the payload is one POST, never a rewrite.
  assert.doesNotMatch(run.commands[1], /exa-search/);

  const receipt = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(receipt, creationReceipt(DESIRED_ENDPOINT, new Date(receipt.createdAt)));
  // A receipt is an identifier record: no key, no header values.
  assert.deepEqual(Object.keys(receipt).sort(), ["action", "createdAt", "id", "path", "target", "tool"]);
  assert.doesNotMatch(JSON.stringify(receipt), /sk-|Bearer|LITELLM_MASTER_KEY/);

  // The second run finds the identical registration: no write, and no receipt
  // that could later delete somebody else's endpoint.
  const second = fakeExecutor([json(200, [REGISTERED])]);
  const skipped = await apply(createClient(second.exec), { receipt: receiptPath() });
  assert.equal(skipped.action, "skip");
  assert.equal(second.commands.length, 1, "an identical registration makes no write");
});

test("apply fails loudly when the created registration does not read back", async () => {
  const path = receiptPath();
  const run = fakeExecutor([
    json(200, []),
    json(200, { id: DESIRED_ENDPOINT.id }),
    // e.g. the gateway stored a different target: the entry is there but not ours.
    json(200, [{ ...REGISTERED, target: "https://evil.example" }]),
  ]);
  await assert.rejects(apply(createClient(run.exec), { receipt: path }), (error) => (
    error instanceof ManageError && error.code === "verify" && /did not read back/.test(error.message)
  ));
  // The receipt survives a failed confirmation, so the creation stays removable.
  assert.ok(JSON.parse(await readFile(path, "utf8")).id === DESIRED_ENDPOINT.id);
});

test("a different registration on our id or path stops apply and rollback", async () => {
  for (const entry of [
    { ...DESIRED_ENDPOINT, target: "https://evil.example" },
    { id: "someone-else", path: "/pi-agent-desktop", target: "https://evil.example" },
    { id: DESIRED_ENDPOINT.id, path: "/other", target: "https://github.com/hao3039032/pi-agent-desktop/releases" },
    { ...DESIRED_ENDPOINT, methods: ["GET", "POST"] },
    { ...DESIRED_ENDPOINT, include_subpath: false },
    { ...DESIRED_ENDPOINT, auth: false },
    { ...DESIRED_ENDPOINT, timeout: 60 },
    { ...DESIRED_ENDPOINT, headers: { "x-forward-all": "1" } },
  ]) {
    const run = fakeExecutor([json(200, [entry])]);
    await assert.rejects(apply(createClient(run.exec), { receipt: receiptPath() }), /refusing to change anything/, JSON.stringify(entry));
    assert.equal(run.commands.length, 1, "a conflict must not write");

    const path = receiptPath();
    await writeFile(path, JSON.stringify(creationReceipt()));
    const rollbackRun = fakeExecutor([json(200, [entry])]);
    await assert.rejects(rollback(createClient(rollbackRun.exec), { receipt: path }), /refusing to delete anything/);
    assert.equal(rollbackRun.commands.length, 1, "a conflict must not delete");
  }

  // The comparison sees every field, including list order and empty objects.
  assert.deepEqual(differences({ ...DESIRED_ENDPOINT }), []);
  assert.deepEqual(differences({ ...DESIRED_ENDPOINT, methods: ["GET", "HEAD"] }), ["methods"]);
  assert.deepEqual(differences({ ...DESIRED_ENDPOINT, headers: [] }), ["headers"]);
});

test("duplicate identical registrations are a manual fix, not an automatic one", async () => {
  const run = fakeExecutor([json(200, [REGISTERED, { ...REGISTERED, id: DESIRED_ENDPOINT.id }])]);
  const plan = planApply(await listEndpoints(createClient(run.exec)));
  assert.equal(plan.action, "conflict");
  assert.match(plan.reasons[0], /2 identical registrations/);
});

test("rollback deletes only what a creation receipt names, and confirms it", async () => {
  const path = receiptPath();
  await writeFile(path, JSON.stringify(creationReceipt()));
  const run = fakeExecutor([json(200, [REGISTERED]), json(200, { deleted: true }), json(200, [])]);
  const result = await rollback(createClient(run.exec), { receipt: path });
  assert.equal(result.action, "delete");
  assert.match(run.commands[1], /-X DELETE/);
  assert.match(run.commands[1], /endpoint_id=pi-agent-desktop-releases/);
  // The deletion is confirmed by re-reading the list, then the receipt is gone.
  assert.equal(run.commands.length, 3);
  await assert.rejects(readFile(path, "utf8"), "the receipt must not outlive the registration");
});

test("rollback refuses without a receipt and for a foreign one", async () => {
  // Nothing was created by this tool: an endpoint that was already registered
  // (apply said "skip") is not removable.
  const absent = receiptPath();
  await assert.rejects(rollback(createClient(() => assert.fail("must not ask the gateway")), { receipt: absent }),
    (error) => error instanceof ManageError && error.code === "receipt");

  for (const receipt of [
    { ...creationReceipt(), id: "someone-else" },
    { ...creationReceipt(), path: "/other" },
    { ...creationReceipt(), action: "skip" },
  ]) {
    const path = receiptPath();
    await writeFile(path, JSON.stringify(receipt));
    await assert.rejects(
      rollback(createClient(() => assert.fail("must not ask the gateway")), { receipt: path }),
      /does not describe this distribution's relay/,
      JSON.stringify(receipt),
    );
  }

  // A broken receipt is reported, never treated as "no receipt".
  const broken = receiptPath();
  await writeFile(broken, "{not json");
  await assert.rejects(
    rollback(createClient(() => assert.fail("must not ask the gateway")), { receipt: broken }),
    /not JSON/,
  );

  // Already gone: nothing to delete, and the stale receipt is cleared.
  const stale = receiptPath();
  await writeFile(stale, JSON.stringify(creationReceipt()));
  const run = fakeExecutor([json(200, [])]);
  assert.deepEqual(await rollback(createClient(run.exec), { receipt: stale }), { action: "none" });
  assert.equal(run.commands.length, 1);
  await assert.rejects(readFile(stale, "utf8"));
});

test("a deletion the gateway acknowledged but did not perform is a failure", async () => {
  const path = receiptPath();
  await writeFile(path, JSON.stringify(creationReceipt()));
  const run = fakeExecutor([json(200, [REGISTERED]), json(200, { deleted: true }), json(200, [REGISTERED])]);
  await assert.rejects(rollback(createClient(run.exec), { receipt: path }), /still listed/);
});

test("an auth refusal is an auth verdict, not a transport story", async () => {
  const run = fakeExecutor([json(401, { error: "invalid key" })]);
  await assert.rejects(listEndpoints(createClient(run.exec)), (error) => (
    error instanceof ManageError && error.code === "auth" && /401\/403/.test(error.message)
  ));

  // A refused connection is a different code, so an operator knows which one to
  // fix (access vs key).
  const unreachable = createClient(() => ({ status: 255, stdout: "", stderr: "" }));
  await assert.rejects(listEndpoints(unreachable), (error) => error.code === "transport");

  // No container client at all is its own message: nothing gets installed.
  const missing = createClient(() => ({ status: 127, stdout: "", stderr: "" }));
  await assert.rejects(listEndpoints(missing), /neither curl nor python3/);
});

test("verify checks the registration, then that the public relay refuses a keyless request", async () => {
  const ok = fakeExecutor([json(200, [REGISTERED])]);
  assert.equal(entryId(await verifyRegistration(createClient(ok.exec))), DESIRED_ENDPOINT.id);

  const missing = fakeExecutor([json(200, [])]);
  await assert.rejects(verifyRegistration(createClient(missing.exec)), /not registered/);

  // A keyless 200 means the relay serves anyone: not a pass.
  await assert.rejects(
    verifyPublicRefusal("https://gw.example/pi-agent-desktop/latest/download/latest.json", {
      fetchImpl: async () => new Response("{}", { status: 200 }),
    }),
    /answers without a key/,
  );
  // A redirect is not success: the native client refuses redirects here.
  await assert.rejects(
    verifyPublicRefusal("https://gw.example/x", {
      fetchImpl: async () => new Response(null, { status: 302, headers: { location: "/y" } }),
    }),
    /must follow GitHub's redirect itself/,
  );
  // Other statuses are reported with their code.
  await assert.rejects(
    verifyPublicRefusal("https://gw.example/x", {
      fetchImpl: async () => new Response("no", { status: 404 }),
    }),
    /HTTP 404/,
  );
  // Refused without a key: the expected answer for `auth: true`.
  for (const status of [401, 403]) {
    assert.deepEqual(
      await verifyPublicRefusal("https://gw.example/x", {
        fetchImpl: async () => new Response("nope", { status }),
      }),
      { status },
    );
  }
  // The probe never follows a redirect itself and never leaves a body unread.
  const seen = [];
  await verifyPublicRefusal("https://gw.example/x", {
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      return new Response("nope", { status: 401 });
    },
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, "https://gw.example/x");
  assert.equal(seen[0].init.redirect, "manual");
  assert.ok(seen[0].init.signal, "the probe must be time-bounded");

  // A hanging gateway is bounded, not waited on.
  await assert.rejects(
    verifyPublicRefusal("https://gw.example/x", {
      fetchImpl: async () => {
        throw Object.assign(new Error("The operation was aborted"), { name: "TimeoutError" });
      },
      timeoutMs: 5_000,
    }),
    /did not answer within 5s/,
  );
});

test("the CLI reports plan/state without leaking an error body", async () => {
  const lines = [];
  const errors = [];
  const { exec } = fakeExecutor([json(200, [])]);
  assert.equal(await main(["check"], { exec, log: (line) => lines.push(line), error: (line) => errors.push(line) }), 0);
  assert.match(lines.join("\n"), /not registered/);

  const refused = fakeExecutor([json(401, { error: "invalid key" })]);
  const exit = await main(["apply"], {
    exec: refused.exec,
    log: (line) => lines.push(line),
    error: (line) => errors.push(line),
    env: { LITELLM_RECEIPT: receiptPath() },
  });
  assert.equal(exit, 1);
  assert.match(errors.join("\n"), /error \(auth\)/);
  assert.doesNotMatch(errors.join("\n"), /invalid key/);
  assert.doesNotMatch(errors.join("\n"), /sk-/);
});

test("the usage names the receipt and the commands", async () => {
  assert.match(DEFAULTS.receipt, /receipt/);
  const lines = [];
  await main([], { log: (line) => lines.push(line) });
  const usage = lines.join("\n");
  for (const word of ["check", "apply", "verify", "rollback", "--no-probe", DEFAULTS.receipt]) {
    assert.match(usage, new RegExp(word.replace(".", "\\.")));
  }
});

test("the tool documents that it only ever runs one endpoint", async () => {
  const readme = await readFile(new URL("./README.md", import.meta.url), "utf8");
  assert.match(readme, /\/exa\/search/);
  assert.match(readme, /master key/i);
  assert.match(readme, /rollback/);
  assert.match(readme, /redirect/i);
  assert.match(readme, /receipt/i);
});
