# Sessions, events and the chat client — fork notes

## Opening and refreshing conversations

The history reader in `useAgentSession` uses `fetchWithRetry` with a session-specific
65s deadline per attempt (one retry), including JSON body consumption. This exceeds
the live CLI snapshot's 60s budget; small settings/list requests keep their original
6s/10s deadlines. `SessionLoadNotice` shows opening, slow-after-8s, retrying, and
recoverable failure states in all three locales. Raw HTTP/RPC diagnostics are opt-in
`<details>`, never the headline or a replacement for a visible conversation.

Page-memory cached history is shown immediately and explicitly marked as synchronizing.
Failed background reads keep both history and the composer mounted. Retry clears the
failure immediately and never hides cached content. A session-generation + monotonic
read id guards all completions, timers and errors; switching/unmounting aborts transport
and prevents retries. Forced initial reads share their flight with passive refreshes;
a newer forced read cancels the old one. No fallback substitutes a disk-tail branch
for a failing live CLI snapshot. Cached branches are labelled stale and the branch
navigator/history-edit action stay locked until validated. The state-only read has its
own bounded deadline and does not remove already loaded history if it fails.

`lib/pi-rpc/line-buffer.ts` frames stdout incrementally: scan each new chunk for LF,
retain fragments, join once per complete record. The old accumulated-string scan was
quadratic in response size and could starve localhost health probes when tool outputs
or inline images made `get_entries` / `get_tree` large. This is a pre-existing hot path,
not proof of an SDK 1.5.0 regression. UTF-8 decoding still belongs to the pipe stream;
CRLF is accepted and Unicode U+2028/U+2029 remain message data.

For summary-tree display reads the bridge now returns recent bodies only, selected
inside the child (`pi-web-session-window.mjs`); the rest are lightweight metadata
needed by existing cumulative statistics, model settings, and navigation consumers.
This is NOT an O(page-size) metadata read yet: the child still walks the tree and the
host still aggregates metadata. Old message/image/tool/system payloads no longer cross
the pipe. Generic full-snapshot reads recover a native `get_tree` serialization stack
overflow through `session.snapshot-flat` (same live child, flat topology encoding),
never by substituting a disk-tail branch. The 4000-entry real-CLI smoke covers first
page, stats, non-tail navigation and generic snapshot recovery. Local comparisons of
SDK 1.4.0/1.5.0 reproduced native get_tree overflow at 2500/4000 entries in both;
there is no evidence yet of a new 1.5.0-specific serialization regression.

Validation: `hooks/useAgentSession.loading.test.mjs`, `lib/session-load.test.mjs`,
`components/SessionLoadNotice.test.mjs`, `lib/pi-rpc/line-buffer.test.mjs`, plus the
real-CLI active-leaf smoke. `node e2e/session-load.mjs` renders the actual notice and
styles at desktop/narrow sizes in both themes, without loading user sessions or
calling a model. `node --experimental-strip-types scripts/benchmark-rpc-framing.mjs
4 16 64` compares synthetic chunk framing + JSON parsing (not end-to-end UI time).
A local run measured old/new 118/3ms, 1610/8ms, 27732/33ms; timings vary by host.
Do not claim this fixes every disconnect: the health probe still detects an
unreachable service, and actual user-case diagnosis requires logs/timing.

## Generated session titles

Generate title makes a separate bounded request with the current conversation's
model and credentials. A stored key is not proof that the provider accepts it.
AppShell keeps progress and results in the global notice shelf after More closes;
authentication errors explain that the key/model needs attention and link to Models.
It never silently switches providers. A synchronous per-session guard prevents
duplicate submissions; results refresh the sidebar but only update the active
header when they still belong to that conversation.

Settings › General › "Name sessions automatically" (`autoTitle` in Pi Web's `settings.json`, `lib/session-title-settings.ts`, `/api/session-title/settings`; off by default because it is one more request to the session's model) has the server run the same generator once: `AgentSessionWrapper.autoTitleAfterRun()` fires from `notifyAgentRunCompleteIfIdle()` after the first run that ends `done`, and only for a session with no name. It never renames a named session, re-checks the name before writing (the user may have renamed it meanwhile), and skips wrappers with suppressed completion notifications (subagents). A failure is logged and retried after the next run. The rename goes out as `session_info_changed`, which refreshes every sidebar and the topbar.

## Editable composer outbox

`lib/composer-queue.ts` owns individually identified pending composer messages, including images.
Since the steer default, the composer only routes a running send into this outbox when Settings ›
General › Chat's queue-while-running switch is on (`hooks/useQueueWhileRunning.ts`); by default the
same submit goes through `sendStreamingPrompt("steer")` directly. Nothing below changes with the
switch: `ChatInput.resolveStreamingSendMode` picks the one route, never a second `onSend`.
`queue_composer` accepts into this outbox, `take_composer_message` claims one for edit/delete,
and `send_composer_message` claims one and submits it through the existing prompt admission
with `streamingBehavior: "steer"`. Already claimed IDs return a successful no-op with the latest
queue snapshot, without sending/restoring the message again. Every queue mutation increments
`pendingVersion`; clients ignore older polling, SSE or action snapshots so delayed responses
cannot resurrect consumed rows. Lock row actions immediately with a ref, before React renders.
Never clear/rebuild SDK
queues to emulate individual operations. SDK queues remain available to extensions.

After `agent_settled` and prompt-promise cleanup, the outbox checks `isRunning()` and admits
one next message through the existing MCP/preflight path. Rejection restores that entry and
pauses automatic delivery. Stop also pauses delivery, preserving entries for edit/delete or
explicit Send now; it must not stop one run only to start the next queued task immediately.
pi's own SDK queue (steers and follow-ups already handed to pi) is different: Stop clears it
before the abort, as pi's TUI does, and the page prepends those texts to the composer (#1576).
`composer_queue_update` and `get_state.queuedMessages.pending` keep views synchronized.
The process-global outbox survives page reloads and idle wrapper eviction, but not application
exit. Outbox data must not enter model context before delivery. Queue tests include real wrapper
admission and mocked run lifecycles; they do not call paid models or use user sessions.

Fork-owned notes moved out of `AGENTS.md` to keep it short. The upstream doc on the same topic (`docs/agents/*.md` without the `fork-` prefix) may describe the same area in other words; where they disagree, these notes describe this fork. Hard rules that must survive a merge are also listed in `AGENTS.md` under **Hard rules**.

## Branch summaries (pi's "Summarize branch?")
pi can summarize the branch being left onto the one entered (`navigateTree(id, { summarize, customInstructions })`, a `branch_summary` entry that becomes the new leaf). In BranchNavigator a plain row click stays a plain switch — rows are also how branches are browsed, and a dialog on every click would be in the way — while rows of other branches offer "Summarize & switch" (hover; always shown on touch) with an optional focus line. That switch is server-first (`summarizeAndNavigate` in `useAgentSession`): the transcript to show only exists once pi has written the summary, so the view does not switch optimistically like a plain switch. It blocks like an LLM call, locks branch switching and the composer, and shows a progress strip in the composer whose Stop sends `abort_branch_summary` (pi answers `{ cancelled: true, aborted: true }` and the leaf stays put). `branch_summary` entries render as a summary card (`CompactionMessageView kind="branch_summary"`) and start a displayed turn; they used to be projected as a fake user bubble that offered Edit / Fork. `branchSummary.skipPrompt` has nothing to skip here, since the GUI never prompts.

## Session files can be fully rewritten
`parentSession` in the header is **display metadata only** — has zero effect on chat content. Safe to rewrite the entire file (pi does this itself during migrations). Used when cascade-reparenting children on delete and by continue-in-project; both go through `replaceFileAtomicSync()` (`lib/atomic-file.ts`: temp file beside the real path, then rename), never an in-place `writeFileSync`, so a crash or a full disk cannot truncate a transcript. The same helper rewrites `settings.json`, `auth.json` and `SKILL.md`; it keeps a symlinked file's link and its mode.

## A new session has no file until pi flushes it
Pi delays the first flush of a new session until an assistant message exists, so a run that just started is invisible to the disk scan behind `/api/sessions`. The sidebar list is derived purely from `.jsonl` files, so without help the session the user is actively watching cannot be found in the list until the turn ends.
- `/api/sessions` merges live runtime rows via `getRpcSessionInfos()` (`lib/rpc-manager.ts`) with `mergeSessionLists()` (`lib/session-reader.ts`); the disk row wins for a persisted id, and a runtime row is suppressed until a user message exists (otherwise an untouched "new chat" runtime renders a row that later vanishes). `ensure_session`-created idle runtimes are also suppressed. Once a prompt is submitted the wrapper's `pendingPromptPreview` (`getPendingPromptPreview()`) stands in for the missing user entry, so the row shows during MCP preparation and SDK preflight; `finishPrompt` clears it on completion, rejection and abort, and `notifyRunningChange()` dedupes on the running ids *and* `sessionListVersion` so every window refetches (see `docs/agents/sessions.md`).
- Sessions created by subagents carry a `relation: { kind: "subagent", ... }`; sidebar rows for subagents are hidden and their state aggregates into the parent row (`listSessionFamilies` in `lib/session-family.ts`).
- The disk scan behind the list is upstream's incremental scanner (`lib/session-list-scanner.ts`, `listSessionsIncremental`), fingerprinted per file on size+mtime in a persisted index (`globalThis.__piWebScanIndex`), so post-turn refreshes only re-parse the session that changed. `invalidateSessionListCache()` drops the merged list. Include symlinked project directories when touching the directory walk.
- `GET /api/sessions` returns a `sessionListVersion` counter; the sidebar's SSE handler refetches the list (reusing the invalidated server cache, no forced scan) whenever the version moves — that is how edits from another window/process appear.
- The sidebar refetches the list once per running id it has no row for, because a session can start running between list fetches.

## Unsent drafts stay visible in the sidebar (Codex-style rows)
A new session has no file until the first message is sent, and a project with
no sessions has no group at all — an unsent draft used to be invisible the
moment the user switched away, and a cross-project new-session click even
orphaned it (see below). Drafts now have a sidebar presence:

- Draft keys: the active composer writes `new:<draftId>:<cwd>`; switching away
  rekeys it to `parked-new:<cwd>` (`parkedNewSessionDraftKey()` in
  `lib/draft-store.ts` — the single spelling every surface shares).
- `lib/sidebar-draft-rows.ts` projects parked drafts plus the active
  new-session cwd into rows: a row whose project root matches an existing
  group renders as that group's top row (never counted toward the 5-session
  preview window); a cwd without a group gets a synthetic group (basename
  name, no sessions) — the active empty project sorts first, parked synthetic
  groups after all real groups. Chat cwds never produce rows (their parked
  data is kept but invisible).
- `SessionSidebar` re-renders through `subscribeParkedDrafts()` (microtask
  debounced; `parked-new:*` keys only; a `storage` listener reads back parked
  keys written by another window). Parked rows show a first-line preview
  (60-char cap) or the image count; hover offers a discard "×". Clicking a
  parked row goes through the sidebar's own `handleNewSession(cwd, "project")`
  (un-archives, restores the parked draft); the active row only focuses the
  composer (`onFocusComposer`).
- `handleNewSession` in `AppShell` parks the outgoing draft *before* restoring
  the target cwd's parked draft when the cwds differ. The same-cwd second
  click keeps its documented blank-composer reset (no parking). Every fresh
  composer creation point consumes the cwd's parked draft the same way: the
  initial `?cwd` validation, `handleCwdChange`, `handleNewSession`, and
  `handleSessionDeleted` (deleting the open session lands in a fresh composer
  for the same cwd, which must come back with its parked draft).
- The active draft's cwd is tracked in `activeNewSessionCwdRef` beside
  `activeNewSessionDraftKeyRef` (the key cannot be parsed for it — paths
  contain colons). `pagehide` parks the active draft and `flushDrafts()`
  writes localStorage synchronously; `pageshow` (bfcache restore) moves the
  parked snapshot back into the same active key — the composer never
  unmounted and its key is empty after the park, so the move is clean and the
  next switch-away cannot merge the draft with its own copy. A reload
  (no bfcache) instead consumes `parked-new:<cwd>` through the initial
  `?cwd` validation path, so the composer comes back with its text.
  Both halves are one store-owned park token
  (`parkDraftForPageHide()` → `PageHideDraftPark` → `unparkDraftAfterPageRestore()`
  in `lib/draft-store.ts`), because a restored draft must land where the
  composer actually shows it: a draft written to the active key while no
  composer displays it is overwritten by the next keystroke.
  - `parkDraftForPageHide()` parks a **non-empty** composer with the same
    `rekeyDraft()` move every other park path uses, including its merge into an
    already-parked draft — so a reload still finds the whole text under
    `parked-new:<cwd>`. A **blank** composer parks nothing: a blank composer's
    `pagehide` used to record a park anyway, and the restore then pulled that
    cwd's parked draft (possibly another window's) into an empty composer's
    active key.
  - The token records what the park left (`parked`) and what the composer
    displayed (`own`). `unparkDraftAfterPageRestore()` moves the parked slot
    back to the active key — as one draft, never merged twice — while the
    composer is still on that key and the slot still holds that content, then
    returns it so `AppShell` shows it through the composer's
    `adoptStoredDraft()` (same text, images and files the store holds; no
    re-key, no focus, no session). Attached files and images travel through the
    move (`draftsEqual` compares them).
  - A slot another window rewrote or deleted while this page was frozen is left
    in that window's row, and this page's own text goes back under its active
    key instead: nothing is fused twice and neither side loses text. When the
    composer is not mounted (or already moved to another key) the restore
    declines and the draft stays parked, where the sidebar row and the reload
    path still own it. A second `pagehide` without a restore keeps the first
    token.
- Storage is one localStorage key per draft since the v0.8.9 merge (`pi-chat-draft-v2:<key>` = `{ value, images, at }`): `getDraft()` reads a key lazily, a save writes only the changed keys (`pending`), the old `pi-chat-drafts-v1` blob is migrated on first touch, and the 40-draft cap trims by `at`. Two windows editing different drafts therefore never overwrite one another; a pending key absent from memory is a delete not yet written.
- Cross-window sync is parked-key-only and conflict-scoped: the `storage`
  listener takes events whose key is a parked draft's storage key, adopts a
  well-formed remote draft and mirrors a removal (`newValue: null`) for parked
  keys whose local copy is committed (written, not pending); keys with unsaved
  local edits — or memory-only data storage cannot represent (attached files,
  oversized images), whose in-memory copy is the only copy — always win, and
  keep winning until the key is deleted locally or becomes fully
  persistable. A save that fails (quota / private mode) keeps the key pending,
  so those protections survive it. Comparison uses the persisted projection
  (text + persistable image data/mime in order); a malformed or non-draft
  entry is ignored, never read as a removal, and a key this window never read
  (its row comes from storage) still notifies on a remote change. The listener
  never writes storage back, so windows cannot ping-pong. Concurrent edits to
  the same parked draft in two windows are last-write-wins on save — there is
  no merge, and memory-only keys are exempt from sync entirely while they
  hold such data (not real-time consistent across windows).
  `listParkedNewSessionDrafts()` lists the in-memory parked drafts (unsaved
  edits included, unwritten deletes hidden) and then scans storage for the
  rest, each entry parsed on its own.
- Parked rows wait for the first successful `/api/sessions` load before they
  render (the server's chat identity is what classifies chat cwds). The
  active new-session row is classified through `knownChatCwd` — the chat cwd
  the shell's own `?cwd` validation / chat-workspace probe already resolved —
  so a chat cwd never synthesizes a project group even before the list
  loads, while a project cwd still appears immediately. Archived project
  roots hide their draft rows in every view, like their sessions.
- A draft row's project root comes from `serverProjectRootFor()` (the selected
  project's worktree listing, then session rows), then from
  `lib/cwd-project-roots.ts`: the cwd → project root pairs the server reported
  for this browser, persisted in localStorage. That store exists because a git
  worktree without sessions is identified *only* by its project's worktree
  listing — once the user switched to another project the listing was replaced
  and the row fell back to its own path, became a synthetic project named after
  the worktree, and escaped the archived-root hiding (keyed by the real root).
  Re-asking the server is not an option: it is one request per parked draft,
  and after a restart a session-less worktree path is not in the file-access
  allow-list, so `/api/worktrees?cwd=` is denied. `SessionSidebar` records only
  server answers and never a client-side guess (an incomplete row without a
  resolved `projectRoot` is skipped, not stored as "its own project" — the real
  session list fills that field, so this only guards a partial shape); the map
  is capped at 200 entries, written only when the bounded result differs from
  the stored snapshot (a changed value, or an eviction — a batch that answers a
  brand-new identity and then re-confirms it so the trim removes it again
  writes nothing), and grants no access — reads and agent starts still pass the
  server's own authorization.
  `projectRootFor()` (project selection) deliberately keeps its plain
  cwd fallback; only draft rows use the remembered identity.
- The identity map is shared between windows because the parked drafts are.
  The stored snapshot is the committed authority, and an answer only overrides
  it when the answer is a value the snapshot does not carry. The store keeps
  that apart as two things:
  - `pending` — answers whose value the snapshot lacks (a correction, a new
    identity). Only these may override the snapshot, and a failed write keeps
    them so the next real change retries instead of dropping the correction.
    An answer that matches the committed value *after re-reading the snapshot*
    is never pending: it is a re-confirmation, or a revert of an unsaved value
    back to what is committed. That distinction is why a failed-then-reverted
    value cannot later resurrect a project another window already corrected.
  - `observedOrder` — this window's answers in arrival order, pending values
    and re-confirmations in one list, because that list is the eviction order
    ("least recently remembered first"). One list also keeps a mixed batch
    honest: `[newIdentity, ...200 re-confirmed]` answers the new identity
    first, so the new one is evicted first rather than a key that was just
    re-confirmed. An order that predates a newer write is dropped (compare the
    order-sensitive map this window last read with the current one): a poll that
    ran before another window's write must not reorder that write's keys, and
    must not resurrect a value it replaced. Pending answers the fresh snapshot
    already carries are dropped *before* that sweep, so a correction another
    window has committed cannot keep the position it was queued at and evict
    that window's newer identity. A repeated confirmation writes
    nothing, so polling cannot age out an identity that is still being
    confirmed; the refreshed order reaches disk with the next real change.
  - Every batch of server answers is classified only *after* re-reading the
    snapshot. Otherwise an answer that agrees with this window's stale memory
    would be dismissed as a poll even though the snapshot now says something
    else — the answer would be silently dropped.
  - A `storage` event ignores its own payload and re-reads the stored snapshot,
    because a queued event can predate a correction this window already applied
    and wrote. Nothing is written back from the listener, so windows cannot
    ping-pong; subscribers re-render instead — a mapping that arrives after the
    draft's own `storage` event still fixes the row (the projection runs on
    every render, not behind a cache version).
  - Local answers notify subscribers too, whenever they change a grouping (a new
    or corrected identity, an adopted snapshot, an eviction). The sidebar
    projects draft rows during render and records answers in a passive effect,
    so without that notify an already-rendered row could keep the grouping the
    cache just replaced. A pure re-confirmation does not notify (nothing is
    re-rendered, nothing is written), so polling cannot loop.
  - A corrupt stored value (absent, unparsable, an array, a key removal) is
    ignored when reading — the last good map stays — and is replaced on the next
    write; there is nothing in it worth preserving, and refusing to write would
    block corrections forever.
  - The read-modify-write of the *whole* snapshot is not atomic. Two windows
    writing at the same instant resolve last-writer-wins for the entire
    snapshot, so concurrent updates to different keys can be lost, and no
    per-key merge is guaranteed. The bounded claim this store does make: it
    never resurrects or reorders an entry merely copied from an older snapshot,
    and the updates it protects are the ones already visible on disk when it
    reads before writing.
- The composer's draft-key layout effect in `ChatInput` writes the outgoing
  text back to the previous key only while the store still holds that key.
  `AppShell`'s park paths clear it (the draft now lives under
  `parked-new:<cwd>`), and the effect runs again when the new draft key arrives
  — without the guard it recreated `new:<oldId>:<cwd>` with the same text: an
  orphan copy nothing can display, which the 40-entry persistence window then
  pushed real parked drafts out for. Per-session drafts have no other owner, so
  their write-back is unchanged.
- Deliberately out of scope: draft rows in the Chats section, salvaging
  historical orphan `new:*` keys, and multiple drafts per cwd.

## Asynchronous notification turns and streaming order
Both the package's `subagent-notify` and historical `pi-web:subagent-notification`
start a displayed turn, even with `display: false`. `isSubagentNotificationType`
is shared by client grouping and the session reader's whole-turn pagination so
paging cannot merge a package wake back into its parent's earlier answer.
`ChatWindow` renders completed trailing messages before the streaming message:
the last textual answer may precede later tool calls and notifications and must
not determine the live bubble's chronological position. Regression coverage in
`components/ChatWindow.stream-order.test.mjs` executes the component's actual
render loop with inert leaf components and checks both pagination boundaries.

## Event pipeline: SDK → wire → client (`lib/agent-event-stream.ts`, `lib/agent-event-wire.ts`)
- Per-agent SSE goes through `createAgentEventStream(req, id, sessionPromise)`: the session starts **asynchronously** (the route never `await`s `startRpcSession`), the stream filters events through `toClientAgentEvent()` and forwards them with one shared `TextEncoder`. Cancellation is `cancelStream(closeController)`; closing with `false` keeps the session's own listeners alive.
- The sidebar's running-id stream (`/api/agent/running/events`) keeps the older inline `dispose` pattern and must stay registered in `app/api/agent/running-events.test.mjs`.
- `subscribeRunningSessions()`/`notifyRunningChange()` in `rpc-manager.ts` broadcast the running-id set; `SessionSidebar` treats the stream as authoritative for running state (`sseAuthoritativeRef`) once connected, and a `sessionListVersion` bump on any SSE frame triggers a cache-reusing list refetch.

- **Numbered events and resume** (`lib/agent-event-log.ts`): every event `AgentSessionWrapper.emit()` hands its listeners gets the next `seq`, and the stream sends it on the event. `connected` carries the log's `epoch` (one per wrapper), its last `seq`, and `snapshotPending: true`: that high-water mark is **not** yet a consumed cursor. The log keeps, in wire form, only what a page cannot rebuild: no `*_delta`, no `tool_execution_update`, capped at 1,000 events / 4 MiB, oldest first. On unexpected disconnect `AgentEventConnection` requests `?resume=<epoch>:<consumed seq>`; the resumed handshake retains that prefix, and each actually delivered durable event advances it (overlapping durable events are ignored; coalesced progress can arrive out of order). The stream skips held dialogs/notices but replays the latest active-tool snapshots (`onEvent(…, { replayHeld: false, replayActiveTools: true })`), then the current assistant snapshot. Tool progress repairs are immediate, non-droppable snapshot frames, not delayed live updates. Only the trailing `snapshot_complete { epoch, seq }` commits the high-water mark, including omitted delta numbers. A disconnect halfway through replay resumes after its delivered prefix; a first/full snapshot interrupted before the marker has no usable cursor and requests a full snapshot again, including all held dialogs. Changed epoch or an unavailable range likewise resets the cursor until the replacement snapshot completes. `lib/agent-event-connection.test.mjs` pins partial replay, incomplete initial/replacement snapshots and overlapping events; `lib/agent-event-stream.test.mjs` pins ordering and tool repairs; the running-state properties still compare durable replay with a never-dropped stream.
- **`connected.running`** is `isRunning()`. In pi 1.8 `isStreaming` is `_isAgentRunActive`, true from a run's start to its `agent_settled` (retry back-off and post-run pipeline included), but false during a compaction outside a run and while a prompt is still being admitted; `connected` also carries `runState`, the same object `get_state` reports (`AgentSessionWrapper.runState()`), and the client reads it with `readConnectedRunActivity()` (`lib/agent-run-state.ts`): a run or a prompt being admitted marks the page running, a compaction outside a run only sets the compacting state. Marking every busy session as running (#290) made a page that reconnected during a manual `/compact` show a run nothing would settle: the spinner stayed after `compaction_end` until the 15 s reconcile, which then announced a finished run. A server without `runState` is read from `running`, then `isStreaming`, as before.

## Opening very large session files (`lib/session-slim-load.ts`)
`openSessionManager()` (read-only, non-`mutable`) opens files of 16 MiB or more through `openSlimSessionManager()` instead of `SessionManager.open()`. Browser-automation tools store a DOM outline in a tool result's `details` (120 of 129 MB in one real file) that the UI never reads (`lib/tool-result-details.ts`); the loader cuts that span out of oversized (≥256 KiB) `toolResult` lines as bytes before decoding, so it is never turned into a string or object graph. Measured on a 129 MB session: 654 ms → 93 ms.
- Every shortcut falls back to a full parse of the line if a `patch`/`diff`/`preview`/`result`/`modelImages` key or a `pi-web-subagent` marker appears in the candidate span. Before cutting, a string/escape-aware container-boundary check requires that span to contain exactly one `details` object or array: `usage`, `nestedCalls` or unknown siblings between `details` and the `isError`/`timestamp` anchor must never be swallowed. Other value shapes or unknown surviving message keys also fall back.
- The manager is built with `persist=false` through the SDK's private constructor, so slimmed entries can never be written over the real file. Mutable opens (`{ mutable: true }`, live wrappers) still use the SDK. `session-slim-load.test.mjs` pins the constructor shape against `SessionManager.open()`; after an SDK bump, a failure there means the constructor changed.
- `KEPT_DETAIL_MARKERS` must stay in step with all fields retained by `projectToolResultDetails()` in `lib/tool-result-details.ts`, including LW's `modelImages`. The tests compare generated-image promotion and usage totals through both line loading and a real ≥16 MiB file, while checking that dead outlines still take the shortcut and disk bytes never change.

## Session listing: incremental scanner vs upstream catalogue
- `lib/session-list-scanner.ts` is the live scanner behind `SessionManager.listAll()`'s replacement: per-file info minus `allMessagesText`, re-parsed only when a file's size/mtime fingerprint changes; `invalidateSessionListCache()` drops the merged list cache. The fork's older scanner (`lib/session-scan.ts`) was deleted: nothing read its cache.
- `resolveSessionPath()` tries a targeted header read (bounded to 4 KiB) before falling back to a full scan; `readSessionHeader()` never parses the whole file.
- `GET /api/sessions` sends `firstMessage` through `sessionListFirstMessage()` (`lib/slash-display.ts`): the `/skill:` command for a skill expansion, then at most 200 code points. Every list reader shows one line of it; on a real home the untrimmed field was 84% of a 1 MB list fetched three times per cold start. The scanner and `GET /api/sessions/[id]` keep the full text.
- Never reintroduce a literal `homedir()` into an fs call in these paths — route it through `userHome()` or the scanner walks the whole user profile at build time and Windows releases fail.

## Client session hook: guards you must keep when merging upstream (`hooks/useAgentSession.ts`)
- **Monotonic request ids**: `contextLoadIdRef`/`toolsLoadIdRef`/`sessionGenerationRef` — checking only the session id is not enough when the user switches A→B→A before a request settles. `loadContext`/`loadTools`/the `agent_end` refresh all capture and re-verify identity.
- **Session-load deadline**: `loadSession` fetches through `fetchWithRetry` (one retry with a longer deadline); a hung first attempt must not leave "loading session" forever.
- **Streaming seed**: `seedStreamingSnapshot()` re-hydrates the streaming bubble from `get_state.streamingMessage` on reconnect paths (page refresh mid-run).
- **Render-phase scroll save**: the departing session's scroll position is saved inside the `sessionIdentity !== appliedIdentity` render block, not in an effect cleanup — the browser clamps scrollTop to 0 before cleanup runs. `pendingInitialScrollTopRef` is consumed by the first-messages layout effect; upstream's `pendingScrollRestore` visibility gate hides the container until an in-page viewport restore lands.

## ToolCall field normalization
Pi stores toolCall blocks as `{type:"toolCall", id, name, arguments}` but `ToolCallContent` uses `{toolCallId, toolName, input}`. `normalizeToolCalls()` in `lib/normalize.ts` handles this — called in both `session-reader.ts` (file load) and `ChatWindow.handleAgentEvent()` (streaming).

## SSE reconnect on page refresh mid-stream
On `ChatWindow` mount, `GET /api/agent/[id]` is called. If `state.isStreaming === true`, SSE is reconnected automatically. `thinkingLevel` and `isCompacting` are also synced from this response.

## Compaction & summarization-retry SSE events
pi 0.86 emits `compaction_start`/`compaction_end` (the legacy `auto_compaction_*` names are gone — do not re-add their cases) plus `summarization_retry_scheduled/attempt_start/finished` when summary generation enters backoff. `handleAgentEvent` keeps `isCompacting` in sync and mirrors the retry counter into `summarizationRetry`, shown as "Compacting… (retry n/m)" on the compact control. `compaction_end.willRetry` deliberately leaves the counter in place so the countdown stays visible between compaction passes. Manual compact is a blocking POST — the button stays disabled until the response returns. Starting one lives in the composer's session (gear) menu, offered while `canCompactNow` (`onCompact && !isStreaming && !isCompacting`); a running compaction gets its own row control guarded only by `onCompact && isCompacting`, because an auto-compaction mid-run must stay visible and abortable, which is exactly when `isStreaming && isCompacting`.

## 0.86 event surface — the wire forwards everything, the client switch must keep up
`agent-event-wire.ts` whitelists by omission (only `turn_start/turn_end` dropped), so any new SDK event reaches the browser and is silently ignored unless `handleAgentEvent` has a case. Currently handled beyond the message lifecycle: `bash_execution_update` (live `!command` output, tail-capped by `PENDING_BASH_OUTPUT_CAP`), `thinking_level_changed` (immediate selector sync), `session_info_changed` (server invalidates the list cache), `entry_appended` (throttled idle-only transcript refresh — the SDK fires it for extension custom entries and cache warming, never for normal streaming). `executeBash` must `ensureEventsConnected(sid)` *before* dispatching the bash command, or the chunks have no stream to arrive on.

## `isRunning()` must consult the SDK's `isIdle`
pi ≥ 0.86 `isIdle` stays false through auto-retry backoff, branch summaries, and queued continuations — states where `isStreaming/isCompacting/isBashRunning` are all false between events. `AgentSessionWrapper.isRunning()` therefore ORs `inner.isIdle === false` into the flag check; dropping it re-introduces mid-retry wrapper eviction (`evictIfDiskAhead`) and premature idle shutdown. `IDLE_RESET_EVENT_TYPES` includes the retry-backoff events for the same reason.

## Idle-session cap (`lib/idle-session-cap.ts`)
Every session the user opens starts a wrapper that the 10-minute idle timer keeps loaded after they leave it; on a real home, opening one 135 MB transcript held ~160 MB of heap for those 10 minutes, and each large session browsed in that window added its own. On top of the timer, `enforceIdleSessionCap()` (`lib/rpc-manager.ts`) runs whenever a wrapper registers and 31 s after one loses its last SSE listener, and shuts down the oldest *unused* wrappers beyond 256 MiB of session-file bytes. The most recently left one is always kept. There is deliberately no session-count limit: 0.8.1 also capped the count at 4, which evicted ordinary small sessions while the user switched among a handful, so each switch back cold-started a wrapper (slower than 0.8.0). Do not re-add a count; the 10-minute idle timer bounds small sessions. `idleCapCandidate()` decides what is unused, and refuses anything that is running (`isRunning()`, so the `isIdle` rule above still holds), has an SSE listener (the selected session keeps one, plus a liveness lease), shows an extension dialog or custom UI, has queued composer messages, is held by a liveness provider, was used in the last 30 s, or has no file on disk yet. `PI_WEB_IDLE_TIMEOUT_MS=0` turns the cap off along with the timer. A capped session reopens on the next request like one the timer shut down.

## Running-state and cross-window propagation
`notifyRunningChange()` fires on `agent_start` as well as `agent_end` (idle → running was never pushed, so other windows' sidebars missed starts), and every `/api/agent/running/events` frame carries `sessionListVersion` — the sidebar refetches the list when the version moves. `session_info_changed` (renames from any window/extension) invalidates the list cache *and* broadcasts a running frame, because that frame is the version's only delivery channel; the running set itself is unchanged.

## Session actions and agent behavior (0.86, #333)
The composer's session menu (`components/SessionActionsMenu.tsx`) holds actions on this session only, today manual compaction, and is shown only while one can start. Auto-compaction, auto-retry and the steering / follow-up delivery modes are pi's *global* settings (its setters write `settings.json`), so they are in Settings › General › Agent behavior: `app/api/agent-behavior/route.ts` writes the file under pi's lock, then `reloadLiveSessionSettings()` has every live session read it again, because each `SettingsManager` keeps its own copy and the agent its own queue modes. A project's `.pi/settings.json` still wins; the section shows the global values. The `set_auto_*` / `set_*_mode` commands remain in the RPC surface (`/auto-compact` uses one). `abort_retry` (`hooks/useAbortRetry.ts`) backs the "Cancel retry" link in the retry banner. Thinking levels come from `getSupportedThinkingLevels` per model; do not reintroduce a manual DeepSeek xhigh clamp — 0.86 `setThinkingLevel` clamps to `getAvailableThinkingLevels()` itself and a manual `state.thinkingLevel` write bypasses the append/emit path.

## Composer send path is single-shot and guarded
The prompt-anchor spacer must subtract the floating composer's separate trailing spacer (`composerOverlaySpacerRef`). Both contribute to the same scroll height; counting the composer clearance twice makes the first streaming tail-follow scroll push the sent message above the viewport.

`ChatInput.handleSend` routes slash commands through `runBuiltinCommand` (the pending-guard wrapper) and sends exactly one `onSend` with the `#session`-mention-resolved text. A merge once left a second raw `onSend(msg, …)` behind it: the first send flips `agentRunningRef`, the second hits the running guard and *restores the just-sent text back into the composer* — every message appeared to "stick". `components/ChatInput.test.mjs` runs the extracted handler in a VM to pin one-send semantics.

### Submission isolation across switches

Explicit New remounts `ChatWindow`; ordinary session selection reuses it. Do not
infer a shared runtime from a transient running flag. `useAgentSession` captures
its submission generation at render (not callback invocation), checks it after
creation/model/SSE waits and before dispatch, and drops stale runtime-creation
responses. A draft promoted to its real session id is the same generation.
Explicit rejection restores the source session draft even after selection moves;
ambiguous transport failures never restore a potentially accepted submission.
An abandoned, unpromoted New composer retains the existing discard policy.

Cold reopen: a first prompt marks `promptPreparingRef` until the server admits
it (or emits `prompt_done`/exits). SSE readiness alone is not admission: an
idle poll during child startup or POST preflight must not settle the optimistic
run. The composer displays “preparing session” and keeps a second submission in
its draft until admission, rather than starting the outbox before the first
prompt. Before the prompt POST is dispatched, Stop cancels that local submission,
removes its optimistic bubble and restores its source draft exactly once, even
before a new runtime has an id. Late creation/model/SSE completions cannot send
it, and the selected session's warm event stream is left open. Stop remains
visible during preparation even with newly typed draft text. Once dispatched,
Stop uses the existing server abort; it does not restore a possibly accepted
message. The separate Stop compaction action always targets the runtime, not
this local submission, while sharing the pending/error/force-stop safeguards.

The admission HTTP wait has a 130-second deadline (the CLI RPC allows 120s).
When `AbortSignal.timeout` is unavailable, it uses `AbortController` plus an
owned timer, cleared in `finally` on success, rejection or timeout (including
stale responses after switching sessions). Its response check uses `aborted`
and an optional `reason`, not `throwIfAborted`, which older macOS WebViews do
not implement either.
A lost/expired HTTP response releases preparation, warns that acceptance is
uncertain and resumes normal settlement/reconciliation. It never restores or
resends that message automatically. Late failures cannot clear a newer run's
preparation. Both initial and background history snapshots begun before a new
submission are discarded; history single-flights are scoped to session generation
and prompt run so a current refresh cannot inherit an obsolete request.
The browser fixture delays handshake, admission and background history, triggers
`online` reconciliation, tests pre-dispatch Stop with/without a runtime id, and
expires an HTTP reply after SSE reports a running agent without duplicating it.

`ChatInput` also owns a composer generation, invalidated by switches/unmounts but
not imperative draft promotion (`rekeyDraft` keeps the generation). Send, steer
and follow-up share one single-flight gate (`submitResolvedMessage`): a second
submit while one is in flight is dropped. A switch (including A→B→A) or unmount
after the await never submits; the guard is the composer generation
(`isCurrentComposer`), **not** `draftKeyRef` equality — a draft promotion rekeys
the same composer and the pending send must survive it. An edit or attachment
replacement while references resolve (or while a built-in command is tried first)
**cancels the stale submission**: the newer draft is neither submitted nor
cleared. The snapshot compared is the intent-time `value`/`images`/`files` the
caller captured, so a change during the built-in wait before the gate is caught
too. Every actual send clears the input *before* invoking the hook, so a
synchronous rejection restores into an empty composer instead of
`mergeRestoredSubmissionText` appending the submitted text/images to the
still-present original (doubling them). Shell submissions obey the same
post-readiness guard without clearing another session's busy state. Keep
shell-only running controls distinct from agent steer.

Attached-file submissions are literal model input on the CLI engine too. The
stock RPC `prompt` command has no `expandPromptTemplates` field (the child always
dispatches `/commands` and expands skills/templates), so the wrapper's
file-bearing routes (`prompt`, parked replay, `steer`/`follow_up` re-routed to
`prompt`, outbox delivery) pass `expandPromptTemplates: false`, and
`RpcAgentSession.prompt` rides the **same stock prompt command** with one
transport guard: a single leading newline when the text starts with `/`. All
three child-side triggers gate on a raw leading `/` — extension-command dispatch
(`prompt()`), `_expandSkillCommand()` and `expandPromptTemplate()` — so `\n/…` is
never dispatched or expanded, while input hooks still run and admission stays the
SDK's **real** preflight: `handled`/`queued`/`started` dispositions,
no-model/no-auth/compaction errors rejecting the command (the wrapper's
`rejectPreflight` → HTTP rejection → draft restore), and the epoch settle
contract. The newline is whitespace: every display/restore path
(`splitAttachedFiles`, `getUserInputText`, `attachmentAwareTitle`) trims it, and
the wrapper keeps the original text for its optimistic bubble and rejection
restore. There is **no** `prompt.literal` bridge op: a fire-and-forget
`pi.sendUserMessage` that guesses the disposition from `isIdle` would
false-accept a rejected prompt and hang waiting for a run that never starts
(the v0.8.7 merge's first port did exactly that; the review loop replaced it).
Pinned by `lib/rpc-manager-attached-prompts.test.mjs` (wrapper routes),
`session.unit.test.mjs` + `bridge-protocol.unit.test.mjs` (wire encoding, real
dispositions and rejection), `bridge.unit.test.mjs` (the op stays absent) and
`lib/pi-rpc/literal-prompt.cli.smoke.test.mjs` (a real `pi` child: rejection
propagates, plain commands dispatch, a literal `/command` does not, input hooks
run, and the record round-trips losslessly — `PI_CLI_BIN`-gated, so it is skipped
in the default `npm test`/CI and must be run explicitly with `PI_CLI_BIN` set).
Two known, accepted limits of the transport newline: a recalled steering message
(`handleRecallQueue` → `prependText`) returns the wire text verbatim, so a literal
`/…` steer comes back into the composer with its leading newline (one extra blank
line, cosmetic); and a third-party `input` hook that trims or rewrites the text to
start with `/` would re-enable skill/template expansion (the child expands after
input hooks) — extension-command dispatch stays guarded because it runs before the
hooks, and pi-web ships no such hook.

Behavioral coverage: `hooks/useAgentSession.submission-isolation.test.mjs` executes
actual callbacks with controlled delayed replies; `node e2e/session-submission.mjs`
mounts the real hook and composer under React StrictMode in an isolated browser
with fake HTTP/SSE (no Next build, model requests or user sessions). It checks
running A → New → first prompt, subsequent outbox routing and delayed references
across ordinary selection and A→B→A.

## `!command` output renders live, then collapses
The pending bash bubble accumulates `bash_execution_update` deltas into `pendingBash.output` and renders them through `BashExecutionView` as a synthesized partial result, default-expanded while running (`ToolCallBlock defaultExpanded`). When the run finishes the persisted message mounts collapsed like any other tool call — live-watched, then folded, is intentional.

## Stats count standalone usage entries
pi 0.86 cache warming appends `type:"usage"` entries (`kind: "cache_warm"`); `lib/session-stats.ts` folds them in exactly like the SDK's `getSessionStats()`. Skipping them under-reported tokens/cost against the TUI.

## Transcript system messages, usage entries and context edits (pi >= 0.86)
- Every new session's first request persists a `message` entry with `role: "system"` holding the prompt sections and tool declarations; later prompt or tool changes append more. The agent loop announces them with `message_start` / `message_end` like any message. They are provider input, never conversation: `toClientAgentEvent()` drops them before the SSE stream (they carry every tool schema), `handleAgentEvent` skips any that slip through, `entryToUiMessage()` returns null for them, and `BranchNavigator` / `lib/project-tree.ts` never label or preview a branch with one. They still count toward `messageCount` and `totalMessages`, exactly as the SDK counts them.
- `usage` entries (`kind: "cache_warm"`) record prompt-cache warming that is billed but never enters model context. `computeSessionStats()` adds them like compaction usage so the token/cost counters match `/session` in the TUI.
- `context_edit` entries omit or replace an earlier entry's model context without changing raw history; the UI ignores them. A retain-none compaction stores its own id in `firstKeptEntryId`.
- `SessionManager.listAll()` now reads files newest-mtime first (then reverse filename) so `--resume` can render progressively; its stable sort keeps that order for sessions with equal activity time, and `listSessionsIncremental()` reproduces it from the stat fingerprints it already keeps.

## Running state polling + reconciliation
- Every status read of `GET /api/agent/[id]` (the mount, a hidden page's return, the idle-grace check, prompt settlement, the 15 s reconcile) goes through `readAgentRunActivity()` (`lib/agent-run-state.ts`). The reply's top-level `running` means only "the server has the session loaded"; what is under way is `state.isRunning` (the wrapper's `isRunning()`, the same answer as the running-events stream, `connected.running` and the `!command` check) and `state.isAgentRunActive` (pi's run, start to `agent_settled`). Do not combine `isStreaming` / `isPromptRunning` / `isCompacting` in the hook again; `lib/running-state.property.test.mjs` checks the reading against `isRunning()`.
- The sidebar does not poll running state: it subscribes to `/api/agent/running/events` (SSE) and reconnects on `visibilitychange`/`online` and after the stream closes. The session-list response is only the initial fallback until the first SSE frame arrives (`sseAuthoritativeRef`).
- `invalidateSessionListCache()` bumps the generation but **keeps** the previous scan, and the cache is fresh only while its recorded generation matches. Ordinary agent activity invalidates it constantly, and rebuilding costs hundreds of milliseconds because `loadAllSessions()` re-reads every forked and subagent session. Callers that only need metadata — mapping search hits to sidebar rows — pass `listAllSessions({ allowStale: true })` to read the previous scan and let the rebuild happen in the background. A stale scan is a complete catalogue apart from sessions created seconds ago, so those callers accept a brief window where a brand-new session is not yet listed.
- `useAgentSession` treats per-session SSE as primary for chat events and opens it before each prompt. `prompt_done` completes the current UI stage and notification immediately, but the idle SSE stays open for a 30-second grace window and is reused by the next prompt. `agent_start` cancels that close timer; `agent_settled` finishes extension-injected runs that have no wrapper-level `prompt_done` and starts a fresh grace window. Do not close on the first `agent_end`: retries, compaction, and extension-queued messages can continue the same logical prompt.
- While a run is active, `useAgentSession` periodically calls `GET /api/agent/[id]` and also reconciles on `visibilitychange`/`online`. This fixes missed terminal events from background tabs or half-open connections.
- Prompt runs use a monotonic run id; late SSE or slow reconciliation responses from an old run must be ignored so they cannot resurrect stale streaming bubbles.
- Every SSE (re)connection in `useAgentSession` is gated on `sessionHookMountedRef`. React Strict Mode (on by default in `next dev`) re-runs effects in declaration order after a simulated unmount: the mount-only effect's cleanup sets that ref to `false`, and it is only restored when that effect re-runs, *after* the warm-session effect. The warm-session effect therefore re-asserts the ref before `maintainEventsConnected()`. Without it a dev-server tab never opened the event stream on mount or when switching back to a running session, so streamed output and new messages stayed invisible until the 15-second reconcile poll or a page refresh (`next start` was unaffected).

## Per-session scroll restore must be saved before the render-phase reset
Switching sessions resets chat state *during render* (`sessionIdentity !== appliedIdentity` in `useAgentSession`), so the message list is emptied in the same commit — the browser clamps the container's `scrollTop` to 0 before any effect cleanup runs. Saving the position from an effect cleanup therefore records 0 for every switch (which restores as "top of the chat"). The save lives inside the render-phase reset block; an unmount-only cleanup covers ChatWindow remounts (there the DOM is still intact when cleanup runs). Positions and the lazy-load `visibleCount` are cached per session in module-level LRUs (`lib/scroll-memory.ts`): `scrollTop` is a pixel offset into the render window that existed at save time, so `visibleCount` must be restored with it or the offset lands on the wrong message. A viewport at the bottom is deliberately not saved — the restore path then falls back to scroll-to-bottom so users following the tail keep following it.

## Tail follow tracks rendered height
`useAgentSession` owns both the scrollport and message-content refs. Its ResizeObserver
follows changes to the rendered content and viewport while `isNearBottomRef` is attached.
SSE animation-frame scrolling alone is insufficient: Markdown preprocessing and paced
word rendering can grow the reply after that frame, leaving the last lines beneath the
floating composer. Upward scrolling still detaches follow, and pending prompt positioning
and initial scroll restoration keep priority. The composer's trailing spacer remains the
clearance for its measured height.

`PLAYWRIGHT_CHANNEL=chrome node e2e/chat-scroll-tail.mjs` replays synthetic SSE through
the real application with isolated history and no model calls. It checks loaded long
history, delayed Markdown growth, composer/viewport resizing, detached history reading
and return to latest at desktop and phone widths.

## The session load must have a deadline
Switching chats does **not** remount `ChatWindow` — `AppShell.handleSelectSession` deliberately keeps `sessionKey` stable so the input dock does not flash. That makes the single `GET /api/sessions/[id]` in `loadSession()` the only thing that ever clears `loading`, and the retry button only appears once the load *fails*. A bare `fetch` there is a hang away from leaving "loading session" on screen permanently, which is exactly what desktop users hit on the first switches after a cold start. It goes through `fetchWithRetry()` (`lib/fetch-timeout.ts`): a hung first attempt is abandoned, then retried once with a longer deadline — the server finishes its cold-start work regardless of the client giving up, so the retry usually lands warm.

## Extension command session actions (`ctx.newSession` / `ctx.fork` / `ctx.switchSession`)
The pi CLI's `AgentSessionRuntime` replaces its single session in place; Pi Web hosts many, so `createExtensionCommandContextActions()` in `lib/rpc-manager.ts` gives the target its own wrapper instead: `newSession` starts one through `startRpcSession()` (with `parentSession`, the source's model/thinking/tool selection, then `setup()` + `refreshContext()`), `fork` writes the file through the same `writeForkedSession()` the browser's Fork uses, and `switchSession` resolves the file's id. The source wrapper is not torn down — it finishes the command that asked for the move — and emits `session_replaced { sessionId }`, which `useAgentSession` follows through `onSessionForked`. `session_before_switch` / `session_before_fork` handlers still cancel, and `withSession` receives the target's `createReplacedSessionContext()`. These used to be stubs returning `{ cancelled: true }`, so commands built on them silently did nothing; `lib/rpc-manager-extension-session-actions.test.mjs` pins the behaviour.

## Startup extension UI and unconfirmed run state (pi CLI engine)
The child raises extension UI while it boots, before the wrapper's relay exists. `PiRpcClient.beginUiAttachWindow()` (opened by `factory.ts` before the `get_state` handshake, closed right after `core.attachUiRelay`) is an explicit bounded hold: a request keeps its original `id` and deadline, replay is strictly in arrival order (it stops at the first method with no handler, so registering handlers one at a time cannot reorder), overflow evicts the oldest, and the deadline, `close()`, `kill()` and child exit cancel — a dialog is **never** approved on the user's behalf. `CliRpcCore` holds non-bridge `notify` (and any fire-and-forget method) raised before `attachUiRelay` in a bounded backlog; bridge result envelopes are still consumed immediately, so `refreshTools` before the relay is unaffected. A dialog *awaited inside* the `session_start` handler is unanswerable over RPC (pi runs startup handlers before attaching its stdin reader and exits when the loop empties) — a startup prompt must be deferred out of the handler. `lib/pi-rpc/startup-ui.unit.test.mjs` (fake child) and `startup-ui.smoke.test.mjs` (real pi, no LLM) pin it.

`get_state` reports no `autoRetryEnabled` field, so `initialCoreState` leaves it **undefined**: the UI's `automation` keeps `null` and the gear hides the switch until `set_auto_retry` or an `auto_retry_start` event proves the value. Never default it to `true` again — that claimed an enabled retry policy the child never confirmed.

## Honest system-prompt display (pi CLI engine)

`get_state` reads `getActiveEntries()` from the live CLI (entries and leafId in one response), then uses the SDK's `buildSessionProjection` and `getCurrentSystemPrompt` to replay the active branch, including compaction checkpoints. It never guesses a prompt from desktop options or uses the disk tail after navigation. `systemPromptStatus` is `recorded`, `configured` (only the spawn-time custom base, when no record exists), `none` (confirmed absence), or `unknown` (query failed). A recorded composition takes precedence over the configured base, including chat-only sessions; the CLI and extensions can append sections. Recorded text is not proof of provider receipt. Base changes require restarting the session process; other settings follow CLI semantics, not a blanket restart rule. Reading this panel generates no prompt.

Session starts, tool-policy restarts and chat-unlock writes share the per-session `withSessionWriterLock`: ownership spans old-child shutdown, actual exit, host append and replacement start. Other sessions are independent. Exit-wait failure retains the gate (fail-closed); a wrapper-disposal timeout never proves the CLI has exited. Tests in `lib/session-writer-lock.test.mjs` cover delayed append versus replacement, rejection and retry, and production entry-point wiring.

## CLI stop, process exit, and post-compaction usage

- A CLI exit is a terminal transport event (`session_process_exit`), not successful
  agent completion. The factory invalidates its exact wrapper, cancels lifecycle
  consumers, clears the running set, and closes SSE. The client clears busy states
  and closes its EventSource before shutdown can auto-reconnect and respawn the
  failed process. Stop/steer/follow-up control requests never start a dead session.
- Stop awaits the CLI's `clear_queue` receipt before aborting, never the event-maintained host queue mirror (`RpcAgentSession.clearQueue()` is async; the wrapper also accepts the in-process SDK's synchronous return). Queue-command errors propagate. Parked prompts cannot flush while Stop awaits either reply; a failed clear leaves them intact, and a successful clear followed by a failed abort keeps the receipt visible and recoverable through a retry or Recall. That failed Stop's parked items carry a per-item `recallOnly` hold; the in-flight pause always ends, so a later run's new compaction messages still flush normally. Only successful abort/Recall consumes the protected texts and parked admissions. Tests use the real CLI adapter with a delayed fake client, including compaction ending during the wait.
- Stop displays a pending state, deduplicates clicks, and reports failure instead
  of only logging to the console. `lib/agent-command-timeouts.ts` shares the CLI's
  30-second per-control-RPC budget with the browser: Stop's HTTP wait covers both
  sequential clear/abort replies plus 5 seconds (65 seconds); shell Stop waits
  one RPC plus that margin (35 seconds). A server-confirmed Stop failure carries a runtime
  instance id; only explicit confirmation may force-kill that same CLI process.
  A replacement instance is rejected. Other sessions and the app are not killed;
  background work owned by the terminated CLI may be interrupted. This is not a
  guarantee that all descendant processes have been reaped.
- Exit code/signal/pid and bounded, redacted stderr lines reach the server log even
  without a custom log callback. This improves diagnosis; code 3 alone does not
  identify the cause of a crash or prove a provider failure.
- Manual compaction has no `agent_settled`. After its successful RPC response the
  adapter awaits fresh CLI stats, and `compaction_end` also invalidates/refetches
  cached usage. Request generations discard older pre-compaction replies. The
  `context_usage` event updates the ring; missing usage clears it. CLI null
  tokens/percent after compaction means unknown until a subsequent response, not
  zero. If stats refresh fails, compaction remains successful but old usage is
  not retained. Desktop code never estimates a replacement percentage.
- Regression tests: `lib/pi-rpc/process-exit.unit.test.mjs`,
  `lib/pi-rpc/session.unit.test.mjs`, `hooks/useAgentSession.stop.test.mjs`,
  `app/api/agent/[id]/control-route.test.mjs`, and
  `lib/pi-rpc/recovery.smoke.test.mjs`. The real-CLI smoke isolates cwd/agent/session
  storage and supplies compaction with a fixture extension (no provider request).

## Exported session HTML
- `/api/sessions/[id]/export` delegates to pi's export helper and returns its HTML unmodified. Since pi 1.5.0 the template walks the session tree iteratively, so very deep linear sessions no longer overflow the browser call stack; do not bring back string patches on the generated HTML, they turn every export into a 500 when the template changes. `app/api/sessions/[id]/export/route.test.mjs` pins this.
