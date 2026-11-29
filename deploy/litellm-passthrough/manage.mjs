#!/usr/bin/env node
/**
 * Manage the LW update relay: the LiteLLM pass-through endpoint that serves
 * this repository's GitHub release endpoints under
 * `https://ai-new-api.91prize.com/pi-agent-desktop`.
 *
 *   node deploy/litellm-passthrough/manage.mjs check
 *   node deploy/litellm-passthrough/manage.mjs apply
 *   node deploy/litellm-passthrough/manage.mjs verify [--no-probe]
 *   node deploy/litellm-passthrough/manage.mjs rollback
 *
 * Every management request runs inside the LiteLLM container over ssh, against
 * the loopback management API, with no proxy and no redirect following. The
 * master key is only ever read from that container's own environment: it is
 * never a command-line argument, a log line, an error message or a file this
 * tool writes. `curl` reads its Authorization header from a stdin config
 * (`-K -`) produced by the container shell from `$LITELLM_MASTER_KEY`; when the
 * container has no curl, a `python3` stdlib request does the same and reads the
 * same variable — nothing is installed.
 *
 * Only the one endpoint this distribution owns is created or removed. An
 * identical registration is a no-op; anything else that already uses the id or
 * the path stops the run instead of being edited or replaced. `apply` writes a
 * creation receipt (ids only, no secrets) and re-reads the gateway to confirm
 * the registration; `rollback` deletes only what such a receipt names, and only
 * while it still matches exactly what `apply` would create.
 *
 * Environment:
 *   LITELLM_SSH_HOST       ssh target (default `lwpredict`)
 *   LITELLM_CONTAINER      container name (default `litellm`)
 *   LITELLM_LOCAL_BASE     in-container API base (default 127.0.0.1:4000)
 *   LITELLM_PUBLIC_ORIGIN  public gateway origin (default https://ai-new-api.91prize.com)
 *   LITELLM_RECEIPT        creation receipt path (default ./.litellm-passthrough-receipt.json)
 */
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The endpoint this distribution owns. One description for apply/verify/
 * rollback.
 *
 * Field names are the gateway's: a registration is identified by `id` (the
 * creation body and every list entry), while the delete call takes that id as
 * an `endpoint_id` query parameter. Both spellings are the API's, not ours.
 */
export const DESIRED_ENDPOINT = Object.freeze({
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

export const DEFAULTS = Object.freeze({
  sshHost: "lwpredict",
  container: "litellm",
  localBase: "http://127.0.0.1:4000",
  publicOrigin: "https://ai-new-api.91prize.com",
  receipt: ".litellm-passthrough-receipt.json",
  /** One management request, inside the container. */
  requestTimeoutSeconds: 30,
  /** One ssh invocation, including the docker exec it starts. */
  sshTimeoutMs: 60_000,
  /** The public probe: bounded, so a hanging gateway cannot stall a release. */
  probeTimeoutMs: 15_000,
});

export class ManageError extends Error {
  constructor(message, { code = "error" } = {}) {
    super(message);
    this.name = "ManageError";
    this.code = code;
  }
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

/**
 * The `python3` fallback: same request, same key source, no shell quoting of
 * the key and no redirect or proxy. Written as one program so the container
 * never needs a file.
 */
const PYTHON_REQUEST = `
import os, sys, urllib.error, urllib.request
method, url, payload = sys.argv[1], sys.argv[2], sys.argv[3]
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None
headers = {"Authorization": "Bearer " + os.environ.get("LITELLM_MASTER_KEY", "")}
data = None
if payload:
    data = payload.encode()
    headers["Content-Type"] = "application/json"
request = urllib.request.Request(url, data=data, headers=headers, method=method)
opener = urllib.request.build_opener(NoRedirect, urllib.request.ProxyHandler({}))
try:
    with opener.open(request, timeout=TIMEOUT) as response:
        body, status = response.read().decode(), response.status
except urllib.error.HTTPError as error:
    body, status = error.read().decode(), error.code
sys.stdout.write(body + "\\n" + str(status))
`;

/**
 * The remote shell script for one API call.
 *
 * The key crosses a pipe from the container's environment into curl's stdin
 * config, so it appears in no argv and no file. `--noproxy`/`--max-time` keep
 * the loopback call off any proxy and bounded; redirects are not followed at
 * all (no `-L`, and the python fallback refuses them too). Without curl the
 * same request runs on the container's own python3 — nothing is installed.
 */
export function remoteScript({ method, path, body }, localBase = DEFAULTS.localBase) {
  const url = `${localBase}${path}`;
  const payload = body === undefined ? "" : JSON.stringify(body);
  const curl = [
    `printf 'header = "Authorization: Bearer %s"\\n' "$LITELLM_MASTER_KEY" | `,
    `curl -sS --noproxy '*' --max-time ${DEFAULTS.requestTimeoutSeconds} -K - `,
    `-w '\\n%{http_code}' -X ${method} ${shellQuote(url)}`,
    payload ? ` --data-binary ${shellQuote(payload)} -H 'Content-Type: application/json'` : "",
  ].join("");
  const python = `python3 -c ${shellQuote(PYTHON_REQUEST.replace("TIMEOUT", String(DEFAULTS.requestTimeoutSeconds)))}`
    + ` ${shellQuote(method)} ${shellQuote(url)} ${shellQuote(payload)}`;
  // `command -v` is read-only: this only picks an implementation, it installs
  // nothing. The exit code distinguishes "no client at all" from a request.
  return `if command -v curl >/dev/null 2>&1; then ${curl}; `
    + `elif command -v python3 >/dev/null 2>&1; then ${python}; `
    + `else echo 'no curl or python3 in the LiteLLM container' >&2; exit 127; fi`;
}

function validateLocalBase(base) {
  let url;
  try {
    url = new URL(base);
  } catch {
    throw new ManageError(`LITELLM_LOCAL_BASE is not a URL: ${JSON.stringify(base)}`, { code: "config" });
  }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1";
  if (url.protocol !== "http:" || !loopback) {
    throw new ManageError(
      `LITELLM_LOCAL_BASE must be a loopback http address inside the container, got ${JSON.stringify(base)}`,
      { code: "config" },
    );
  }
  return base.replace(/\/+$/, "");
}

/** An ssh target and container name that cannot become an ssh option or a flag. */
function validateSshTarget(sshHost, container) {
  if (!/^[A-Za-z0-9._@][A-Za-z0-9._@-]*$/.test(sshHost)) {
    throw new ManageError(`LITELLM_SSH_HOST is not a plain ssh target: ${JSON.stringify(sshHost)}`, { code: "config" });
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(container)) {
    throw new ManageError(`LITELLM_CONTAINER is not a container name: ${JSON.stringify(container)}`, { code: "config" });
  }
  return { sshHost, container };
}

/**
 * Default executor: ssh into the host and run the script inside the container.
 *
 * `BatchMode` keeps a missing key from turning into a password prompt, the
 * connect and process timeouts bound a host that stopped answering, and the
 * `--` separates the target from the command so no value can be read as an ssh
 * option.
 */
export function createSshExecutor({
  sshHost = DEFAULTS.sshHost,
  container = DEFAULTS.container,
} = {}) {
  const target = validateSshTarget(sshHost, container);
  return (command) => {
    const result = spawnSync(
      "ssh",
      [
        "-o", "BatchMode=yes",
        "-o", "ConnectTimeout=10",
        "--",
        target.sshHost,
        `docker exec ${shellQuote(target.container)} sh -c ${shellQuote(command)}`,
      ],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: DEFAULTS.sshTimeoutMs,
      },
    );
    if (result.error) {
      const timedOut = result.error.code === "ETIMEDOUT";
      throw new ManageError(
        timedOut
          ? `ssh did not answer within ${DEFAULTS.sshTimeoutMs / 1000}s`
          : `ssh failed: ${result.error.message}`,
        { code: "transport" },
      );
    }
    return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  };
}

/**
 * A tiny HTTP client over the executor. `exec` is injectable so the whole
 * management flow can be tested without a server, an ssh target or a key.
 */
export function createClient(exec, { localBase = DEFAULTS.localBase } = {}) {
  const base = validateLocalBase(localBase);
  return async function request({ method, path, body }) {
    const result = exec(remoteScript({ method, path, body }, base));
    if (result.status !== 0) {
      // Deliberately no stderr echo beyond the exit status: it can contain the
      // request echo that some shells print, headers included.
      throw new ManageError(
        result.status === 127
          ? "the container has neither curl nor python3 for the management request"
          : `the container command failed (ssh exit ${result.status}); check access to ${DEFAULTS.sshHost}`,
        { code: result.status === 255 ? "transport" : "command" },
      );
    }
    return parseResponse(result.stdout);
  };
}

/** Split curl's `body` + `\n<status>` output. */
export function parseResponse(stdout) {
  const text = String(stdout);
  const separator = text.lastIndexOf("\n");
  if (separator < 0) {
    throw new ManageError("the gateway answered nothing", { code: "transport" });
  }
  const status = Number(text.slice(separator + 1).trim());
  const body = text.slice(0, separator).trim();
  let json;
  if (body) {
    try {
      json = JSON.parse(body);
    } catch {
      json = undefined;
    }
  }
  return { status: Number.isFinite(status) ? status : 0, body, json };
}

function unauthorizedStatus(status) {
  return status === 401 || status === 403;
}

/** The registration list, or a clear failure. */
export async function listEndpoints(request) {
  const response = await request({ method: "GET", path: "/config/pass_through_endpoint" });
  if (unauthorizedStatus(response.status)) {
    throw new ManageError("the gateway refused the master key (HTTP 401/403)", { code: "auth" });
  }
  if (response.status !== 200) {
    throw new ManageError(`the gateway answered HTTP ${response.status} for the endpoint list`, { code: "gateway" });
  }
  const entries = Array.isArray(response.json)
    ? response.json
    : Array.isArray(response.json?.endpoints) ? response.json.endpoints : null;
  if (!entries) {
    throw new ManageError("the endpoint list was not a JSON array", { code: "gateway" });
  }
  return entries;
}

/** Fields that must match for "this is the registration we manage". */
const COMPARED_FIELDS = [
  "id",
  "path",
  "target",
  "include_subpath",
  "auth",
  "methods",
  "cost_per_request",
  "timeout",
  "headers",
];

function sameValue(a, b) {
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b)
      && a.length === b.length
      && a.every((value, index) => value === b[index]);
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const aKeys = Object.keys(a).sort();
    const bKeys = Object.keys(b).sort();
    return aKeys.length === bKeys.length
      && aKeys.every((key, index) => key === bKeys[index] && sameValue(a[key], b[key]));
  }
  return a === b;
}

/** Differences between a registered entry and what this tool would create. */
export function differences(entry, desired = DESIRED_ENDPOINT) {
  const changed = [];
  for (const field of COMPARED_FIELDS) {
    if (!sameValue(entry?.[field], desired[field])) changed.push(field);
  }
  return changed;
}

/** The registration id, in the gateway's own field name. */
export function entryId(entry) {
  return typeof entry?.id === "string" ? entry.id : null;
}

/**
 * What `apply` would do, without changing anything.
 *
 * `create` when neither the id nor the path is registered; `skip` when the
 * exact registration is already there; otherwise `conflict`, with the reasons —
 * a different endpoint on our id or our path is never edited, replaced or
 * deleted by this tool.
 */
export function planApply(entries, desired = DESIRED_ENDPOINT) {
  const byId = entries.filter((entry) => entryId(entry) === desired.id);
  const byPath = entries.filter((entry) => entry?.path === desired.path);
  const matching = byId.filter((entry) => differences(entry, desired).length === 0);

  if (matching.length > 1) {
    return { action: "conflict", reasons: [`${matching.length} identical registrations exist; remove the extras by hand`] };
  }
  if (matching.length === 1) {
    const others = [...byId, ...byPath].filter((entry) => entry !== matching[0]);
    if (others.length > 0) {
      return {
        action: "conflict",
        reasons: ["another registration shares the id or the path", ...describe(others)],
      };
    }
    return { action: "skip", endpoint: matching[0] };
  }
  if (byId.length > 0 || byPath.length > 0) {
    return {
      action: "conflict",
      reasons: ["the id or the path is already used by a different registration", ...describe([...byId, ...byPath])],
    };
  }
  return { action: "create" };
}

/** Identifiers without values, for messages that end up in a terminal. */
function describe(entries) {
  return [...new Set(entries.map((entry) => `${entry?.path ?? "?"} (${entryId(entry) ?? "?"})`))];
}

/** Where `apply` records what it created. */
export function receiptPath(env = process.env) {
  const configured = env.LITELLM_RECEIPT?.trim();
  return configured ? configured : join(process.cwd(), DEFAULTS.receipt);
}

/**
 * The creation receipt: the id and path this run registered, and nothing else.
 *
 * It exists so `rollback` can tell "this tool created it" from "it was already
 * there when this tool first looked". No key, no header value and no target
 * beyond what the public configuration already says.
 */
export function creationReceipt(endpoint = DESIRED_ENDPOINT, now = new Date()) {
  return {
    tool: "deploy/litellm-passthrough/manage.mjs",
    action: "created",
    id: endpoint.id,
    path: endpoint.path,
    target: endpoint.target,
    createdAt: now.toISOString(),
  };
}

function writeReceipt(path, receipt) {
  writeFileSync(path, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
}

/** The receipt this tool wrote, or null when there is none. */
function readReceipt(path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    throw new ManageError(`the creation receipt at ${path} is not JSON; remove it by hand`, { code: "receipt" });
  }
}

function matchesReceipt(receipt, desired = DESIRED_ENDPOINT) {
  return receipt?.action === "created"
    && receipt.id === desired.id
    && receipt.path === desired.path
    && receipt.target === desired.target;
}

export async function apply(request, { log = () => {}, receipt = receiptPath() } = {}) {
  const entries = await listEndpoints(request);
  const plan = planApply(entries);
  if (plan.action === "conflict") {
    throw new ManageError(`refusing to change anything: ${plan.reasons.join("; ")}`, { code: "conflict" });
  }
  if (plan.action === "skip") {
    // An existing registration is not this run's creation: no receipt, so
    // `rollback` cannot delete something `apply` never made.
    log("the LW update relay is already registered exactly as expected");
    return { action: "skip", endpoint: plan.endpoint };
  }
  const response = await request({ method: "POST", path: "/config/pass_through_endpoint", body: DESIRED_ENDPOINT });
  if (unauthorizedStatus(response.status)) {
    throw new ManageError("the gateway refused the master key (HTTP 401/403)", { code: "auth" });
  }
  if (response.status < 200 || response.status >= 300) {
    throw new ManageError(`the gateway refused the registration (HTTP ${response.status})`, { code: "gateway" });
  }
  // The gateway answered; record what this run created before confirming, so a
  // half-applied state stays removable.
  const written = creationReceipt();
  writeReceipt(receipt, written);
  log(`registered ${DESIRED_ENDPOINT.id} at ${DESIRED_ENDPOINT.path}`);

  // A 2xx is not proof the registration reads back as asked: re-read the list
  // and require the exact entry.
  const confirmation = planApply(await listEndpoints(request));
  if (confirmation.action !== "skip") {
    throw new ManageError(
      `the registration did not read back as expected (${confirmation.action}${confirmation.reasons ? `: ${confirmation.reasons.join("; ")}` : ""}); `
      + `it is recorded in ${receipt} for rollback`,
      { code: "verify" },
    );
  }
  log("the registration reads back exactly as configured");
  return { action: "create", endpoint: confirmation.endpoint };
}

/** The management half of `verify`: the registration matches and is unique. */
export async function verifyRegistration(request) {
  const plan = planApply(await listEndpoints(request));
  if (plan.action !== "skip") {
    throw new ManageError(
      plan.action === "conflict"
        ? `the relay registration does not match: ${plan.reasons.join("; ")}`
        : "the relay is not registered",
      { code: "verify" },
    );
  }
  return plan.endpoint;
}

/**
 * The public half of `verify`: the relay refuses a request without a key.
 *
 * The endpoint is registered with `auth: true`, so an unauthenticated request
 * must be refused by the gateway. A `200` would mean anyone can read release
 * metadata through it, and a redirect is not success either: the native client
 * refuses redirects on this route by design (the gateway follows GitHub's own
 * redirect to its CDN), so a 3xx here would be a broken relay, not a working
 * one. This asks without any key — the point is the refusal, not the manifest.
 */
export async function verifyPublicRefusal(url, {
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULTS.probeTimeoutMs,
} = {}) {
  let response;
  try {
    response = await fetchImpl(url, {
      redirect: "manual",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const aborted = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new ManageError(
      aborted
        ? `the public relay did not answer within ${timeoutMs / 1000}s`
        : `the public relay did not answer: ${error instanceof Error ? error.message : error}`,
      { code: "probe" },
    );
  }
  // Never leave a body half-read: the probe is one request and nothing else.
  await response.body?.cancel().catch(() => {});
  if (response.status === 401 || response.status === 403) {
    return { status: response.status };
  }
  if (response.status >= 300 && response.status < 400) {
    throw new ManageError(
      `the public relay answered HTTP ${response.status} (a redirect); the gateway must follow GitHub's redirect itself`,
      { code: "probe" },
    );
  }
  if (response.status === 200) {
    throw new ManageError(
      "the public relay answers without a key; the registration must require authentication",
      { code: "probe" },
    );
  }
  throw new ManageError(`the public relay answered HTTP ${response.status} without a key`, { code: "probe" });
}

export async function rollback(request, { log = () => {}, receipt = receiptPath() } = {}) {
  const written = readReceipt(receipt);
  if (!written) {
    throw new ManageError(
      `no creation receipt at ${receipt}: this tool only removes a registration it created itself`,
      { code: "receipt" },
    );
  }
  if (!matchesReceipt(written)) {
    throw new ManageError(
      `the creation receipt at ${receipt} does not describe this distribution's relay; refusing to delete anything`,
      { code: "conflict" },
    );
  }
  const entries = await listEndpoints(request);
  const plan = planApply(entries);
  if (plan.action === "create") {
    log("the LW update relay is not registered; nothing to roll back");
    rmSync(receipt, { force: true });
    return { action: "none" };
  }
  if (plan.action === "conflict") {
    throw new ManageError(
      `refusing to delete anything: ${plan.reasons.join("; ")}`,
      { code: "conflict" },
    );
  }
  // `plan.endpoint` is unique and matches exactly; the receipt already named
  // this id, path and target, so this can only remove this tool's own creation.
  const endpointId = entryId(plan.endpoint);
  if (endpointId !== DESIRED_ENDPOINT.id) {
    throw new ManageError("refusing to delete a registration whose id is not this tool's", { code: "conflict" });
  }
  // The query parameter is LiteLLM's own: list/create calls it `id`, the delete
  // call takes `endpoint_id`.
  const response = await request({
    method: "DELETE",
    path: `/config/pass_through_endpoint?endpoint_id=${encodeURIComponent(endpointId)}`,
  });
  if (unauthorizedStatus(response.status)) {
    throw new ManageError("the gateway refused the master key (HTTP 401/403)", { code: "auth" });
  }
  if (response.status < 200 || response.status >= 300) {
    throw new ManageError(`the gateway refused the deletion (HTTP ${response.status})`, { code: "gateway" });
  }
  // Confirm the deletion: a 2xx alone is not evidence the entry is gone.
  if (await listEndpoints(request).then((rest) => rest.some((entry) => entryId(entry) === endpointId))) {
    throw new ManageError("the gateway answered the deletion but the registration is still listed", { code: "verify" });
  }
  rmSync(receipt, { force: true });
  log(`removed ${endpointId}`);
  return { action: "delete", endpoint: plan.endpoint };
}

const USAGE = `usage: manage.mjs <check|apply|verify|rollback> [--no-probe]

  check     read the gateway's pass-through endpoints and report what apply would do
  apply     register the LW update relay (same registration = no-op), then re-read it
  verify    assert the registration matches, then assert the public relay refuses a keyless request
  rollback  remove this tool's registration, if a creation receipt names it and it still matches

The master key is read from the LiteLLM container's environment; it is never an
argument, a log line or a file. Nothing is edited or replaced in place.
apply writes ${DEFAULTS.receipt} (ids only, no secrets; LITELLM_RECEIPT overrides the path).`;

export async function main(argv, { exec, log = console.log, error = console.error, env = process.env } = {}) {
  const [command, ...flags] = argv;
  if (!command || command === "--help" || command === "-h") {
    log(USAGE);
    return 0;
  }
  if (!["check", "apply", "verify", "rollback"].includes(command)) {
    error(USAGE);
    return 2;
  }
  const localBase = env.LITELLM_LOCAL_BASE ?? DEFAULTS.localBase;
  const publicOrigin = (env.LITELLM_PUBLIC_ORIGIN ?? DEFAULTS.publicOrigin).replace(/\/+$/, "");
  const client = createClient(
    exec ?? createSshExecutor({ sshHost: env.LITELLM_SSH_HOST ?? DEFAULTS.sshHost, container: env.LITELLM_CONTAINER ?? DEFAULTS.container }),
    { localBase },
  );
  const receipt = receiptPath(env);

  try {
    if (command === "check") {
      const plan = planApply(await listEndpoints(client));
      if (plan.action === "conflict") {
        log(`conflict: ${plan.reasons.join("; ")}`);
        return 1;
      }
      log(plan.action === "skip" ? "registered exactly as expected" : "not registered; apply would create it");
      return 0;
    }
    if (command === "apply") {
      await apply(client, { log, receipt });
      return 0;
    }
    if (command === "verify") {
      const endpoint = await verifyRegistration(client);
      log(`verified the management registration ${entryId(endpoint)} at ${endpoint.path}`);
      if (!flags.includes("--no-probe")) {
        const status = await verifyPublicRefusal(`${publicOrigin}${DESIRED_ENDPOINT.path}/latest/download/latest.json`);
        log(`the public relay refuses a request without a key (HTTP ${status.status})`);
      }
      return 0;
    }
    await rollback(client, { log, receipt });
    return 0;
  } catch (cause) {
    if (cause instanceof ManageError) {
      error(`error (${cause.code}): ${cause.message}`);
      return 1;
    }
    throw cause;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
