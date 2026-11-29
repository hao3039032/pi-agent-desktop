# LW update relay (LiteLLM pass-through endpoint)

The `lw` download route in Settings › General › Version & Updates needs a
gateway path that serves this repository's GitHub release endpoints. On the
production LiteLLM instance (`ssh lwpredict`, container `litellm`, v1.111.0)
that is one pass-through endpoint:

| field | value |
|---|---|
| `id` | `pi-agent-desktop-releases` |
| path | `/pi-agent-desktop` (include subpaths) |
| target | `https://github.com/hao3039032/pi-agent-desktop/releases` |
| auth | required (the user's own LW key) |
| methods | `GET` |
| cost per request | `0` |
| timeout | 600 s |
| headers | none |

The creation body and every list entry carry that id in the gateway's own field
name, `id`. The delete call takes it as an `endpoint_id` query parameter — the
API spells the same value two ways; both are LiteLLM's, not ours.

So the client asks for

```
GET https://ai-new-api.91prize.com/pi-agent-desktop/latest/download/latest.json
GET https://ai-new-api.91prize.com/pi-agent-desktop/download/v<version>/<asset>
```

and the gateway forwards to `…/releases/latest/download/latest.json` and
`…/releases/download/v<version>/<asset>`. `distro/distro.json`'s `updateProxy`
is the one configuration source for the origin and the prefix; the shell
compiles it in at release time.

**This directory only manages that registration.** It never edits another
endpoint. The pre-existing `/exa/search` and `/exa/contents` endpoints are
untouched: apply is a single `POST` of the object above and nothing else.

## Running it

```bash
node deploy/litellm-passthrough/manage.mjs check     # dry look: registered? conflicting?
node deploy/litellm-passthrough/manage.mjs apply     # create it (identical = no-op), then re-read it
node deploy/litellm-passthrough/manage.mjs verify    # exact match, then a keyless public probe
node deploy/litellm-passthrough/manage.mjs rollback  # remove only what this tool created (receipt)
```

Environment (all optional): `LITELLM_SSH_HOST` (default `lwpredict`),
`LITELLM_CONTAINER` (default `litellm`), `LITELLM_LOCAL_BASE` (default
`http://127.0.0.1:4000`, must be loopback), `LITELLM_PUBLIC_ORIGIN` (default
`https://ai-new-api.91prize.com`), `LITELLM_RECEIPT` (default
`./.litellm-passthrough-receipt.json`).

Every API call runs inside the container over ssh, against the loopback
management API, with no proxy and no redirect following (the ssh call itself is
`BatchMode` with a connect and process timeout). The **master key is only read
from that container's own environment** (`$LITELLM_MASTER_KEY`) and piped
straight into curl's stdin config (`-K -`): it is not an argument, not a log
line, not an error message, not a file this tool writes, and not something the
operator has to type or paste. If the container has no `curl`, the same request
runs on its `python3` stdlib and reads the same environment variable; nothing is
installed. A container with neither stops the run with its own message.

## Safety rules the tool enforces

- **Idempotent apply**: the same registration is recognised field by field and
  skipped. A second run writes nothing.
- **No edits, ever**: if the id or the path already belongs to a *different*
  registration (another target, another method list, extra headers, a different
  timeout), `apply` and `rollback` both stop and name the conflict. Fix it by
  hand if it really is yours.
- **Rollback is narrow**: it deletes only an entry named by the creation receipt
  `apply` wrote (id, path, target — no secrets), and only while that entry still
  matches the exact desired object. An endpoint that was already registered when
  `apply` first looked is a `skip`, produces no receipt, and is therefore never
  removable by this tool. A missing entry is "nothing to roll back"; a
  mismatched one is refused.
- **A 2xx is not the verdict**: `apply` re-reads the endpoint list and requires
  the exact entry to come back; `rollback` re-reads it and requires the id to be
  gone. A gateway that answered but did not change anything is a failure.
- **`verify` has two halves**: the management check (with the master key, over
  ssh) and the public probe *without* a key. The probe must be refused with
  HTTP 401/403 — a `200` means the relay serves anyone, and a redirect is a
  broken relay rather than a working one, because the native client refuses
  redirects on this route and the gateway is what follows GitHub's own redirect.
  The probe is time-bounded and its body is discarded.
- **Auth is its own verdict**: HTTP 401/403 is reported as a master-key problem,
  an ssh failure as a transport problem. An error body is never echoed.

## Team permissions and production acceptance

`auth: true` is not sufficient on the deployed LiteLLM v1.111.0: a normal
virtual key also needs `allowed_passthrough_routes` on its key or team. The
existing Exa setup grants `/exa` at team scope. The update relay follows that
same scope: append `/pi-agent-desktop` while retaining `/exa` and all other
metadata. The prefix grants this route and its descendants, not arbitrary
pass-through endpoints. New teams need the same explicit grant. A locally
configured key does not prove this remote permission exists.

The management API currently refuses changes to this field without an
Enterprise license. The operator explicitly approved a narrowly scoped database
update for this deployment: only `LiteLLM_TeamTable.metadata`
`allowed_passthrough_routes` on the three existing Exa-enabled teams was changed,
in one transaction with row locks and an exact prior-value check. The prior
route lists and other-metadata fingerprints were backed up outside the checkout.
Do not automate database permission changes in `manage.mjs`: endpoint management
and team authorization are separate operations. Direct database updates do not
invalidate the running auth cache; the initial old-permission refusal cleared
after cache expiry without a restart.

Production acceptance (2026-11-30, local time):

- No key / invalid key: HTTP 401; existing ordinary LW key: manifest HTTP 200.
- `v0.8.707` Windows installer: 182,115,577 bytes in about 29.7 seconds
  (~5.85 MiB/s for this one run), matching the GitHub release asset digest
  `sha256:b4363ddf4fefdeb13ddedb095ca33472caf71a50b586f29d0c9412bcfd2a7c64`.
- Signature file: HTTP 200. No installer was executed and no signing settings
  changed; the application still uses the updater plugin for signature checks.
- A cancelled download closed on the client and produced the gateway’s
  interrupted-stream log. The gateway remained healthy; observed memory before
  and after was about 1.285 GiB (not a concurrency or load test).
- Both Exa endpoint configurations were fingerprint-identical before and after;
  each affected team’s metadata excluding the route list was unchanged.
- The deployed helpers were exercised with traversal/encoded subpaths and
  synthetic authorization/cookie/protected `x-pass-*` headers. These checks
  confirm helper behavior, not a complete end-to-end proxy security audit.

A permission rollback must restore only the backed-up route-list field after
checking its current value; do not replace the full metadata object. The
endpoint-only `rollback` command does not undo team permission grants.

## What the gateway does with requests (verify these before relying on them)

These are properties of LiteLLM's pass-through implementation, not of this
tool. Check them on the live version rather than assuming:

- **Redirects**: LiteLLM's HTTPX client follows redirects by default, so
  GitHub's redirect to its CDN is followed server-side and the asset bytes are
  relayed chunk by chunk. The desktop shell also disables redirects for its own
  relay requests, so the hop cannot be used to move a request to another origin
  from the client side.
- **Headers**: `forward_headers` defaults to `false`, so ordinary client
  headers are not forwarded to the target. That is **not** a blanket guarantee:
  LiteLLM has special handling for `x-pass-*` headers (which are forwarded
  unless its own protected list — auth, host and the like — stops them), and it
  adds its own headers for the upstream request. Which client headers actually
  reach GitHub (a `Range`, an `Accept`, a hop-by-hop header) is **unverified**
  here: this repository has no source-level evidence for any specific one, so
  treat "no client header reaches GitHub" as untested until someone checks it on
  the deployed version.
- **Auth**: with `auth: true` the endpoint requires a valid LiteLLM key. The
  shell sends the user's saved LW key as `Authorization: Bearer …` for this
  route only; the key never reaches github.com, the public mirrors, or the
  server's own credential channel logs.
- **Registration lifetime**: `POST /config/pass_through_endpoint` writes to the
  gateway's database and the running process picks it up immediately; a restart
  restores it from the database. Do not restart the gateway to "verify" the
  registration — ask it with `check`/`verify` instead.

## Offline tests

```bash
node --test deploy/litellm-passthrough/manage.test.mjs
```

They run the whole flow against a fake ssh executor: no server, no key, no
network. They pin the payload shape and field names, the key handling, the
loopback/no-proxy/no-redirect rules, the curl-or-python choice, idempotence,
conflict refusal, the post-apply read-back, receipt-only rollback, the split
between the management check and the keyless public probe, auth/transport
classification, and that no error body is echoed.
