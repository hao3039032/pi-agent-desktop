# Pi Agent LW - Development Notes

## 直接上游与历史整理（最高优先级）

- 当前仓库是 `hao3039032/pi-agent-desktop`，**直接上游是 https://github.com/abcwyc/pi-agent-desktop**（remote `abcwyc`）。`agegr/pi-web`（remote `piweb`）是上游的上游，不是本仓库默认 rebase 目标。
- 用户说“rebase 上游 vX.Y.Z”时，默认指 **abcwyc 的 release tag**。禁止仅凭本地裸标签 `vX.Y.Z` 判断来源：两个仓库存在同名标签。必须先检查 `git remote -v` 和 `git ls-remote --tags abcwyc 'vX.Y.Z*'`，再用 `git fetch --no-tags abcwyc refs/tags/vX.Y.Z:refs/remotes/abcwyc/vX.Y.Z` 获取，使用 `abcwyc/vX.Y.Z^{commit}` 校验实际提交。
- 本次直接上游基线：**abcwyc v0.9.4 = `86f2a75891c448bcd6b1f6aeeea26e6616ae9093`**（轻量标签，直接指向该提交；v0.9.3 = `1aa0680014f6333587d09b3005c658994779dd74`，v0.9.2 = `f8521dfbf7724053c2d609ad9ed76c89f19362b3`，v0.9.1 = `ab9e5d22dbe70dfe2359094455da3972efc28161`，v0.9.0 = `3d2b6b888840e27c734b02d8226afa90e254cfda`，前一基线 v0.8.9 = `244cc42f1136e39c4dba3bca35455e7175e10505`，v0.8.8 = `2294e64865af642958cc1cd25650a430948d77e7`，v0.8.7 = `13d3efad9151092b5f8019ef06e8d15887ac6f3b`，v0.8.5 = `967df692601bb566f3343b0ba0e510a4dbaf8c44`，v0.8.4 = `7f2b14c5b25d5334560b76f23cc9086fd7578f38`，v0.8.2 = `620aa1ae1afc947e342c3304c3d8a223d04f33e3`，v0.7.8 = `fc00e56d42fff380ede8628fb3a0915793258fa3`，v0.7.7 = `2ef9721a26391ede95255e7787158ab05ebd203b`，v0.7.6 = `67340ed4bf85a37ab20d2c0eccfe62af4cb1afbc`，v0.7.5 = `2909e09a7af13e74635ac5027d55afb4b180b4f1`）。同名标签在两个仓库都存在；本仓库实际 remote 是 `upstream`（url 指向 abcwyc），必须用 `upstream/vX.Y.Z^{commit}` 校验，不能用本地裸标签。v0.7.8、v0.8.2、v0.8.4、v0.8.5、v0.8.7、v0.8.8、v0.8.9、v0.9.1 与 v0.9.4 均使用 merge 整合，保留 LW 与直接上游的提交历史。v0.9.1 合并（上游已把 pi 升到 1.8.0，并删除了 fork 从未接线的上游模块与 demo 站）之后，SDK 在独立提交里升到 pi 1.9.1。v0.9.4 合并一次带入 v0.9.2–v0.9.4（遥测、GITHUB_TOKEN 更新检查、终端 dock、Prism 全语言、启动图不加载 SDK、pi 1.10.0）；因 package.json/lock 冲突，SDK 在合并提交内直接升到 pi 1.10.0。
- 压缩提交只整理直接上游基线之后的 **LW 自有提交**；不得压缩、重写或重新归类 abcwyc 的桌面历史。先检查 merge-base、双方独有提交和变更范围；若范围突然变成数百个提交，停止并核对上游。
- 重写前保留 backup 分支；压缩后比对完整 Git tree，确保代码不变；rebase 后核验目标祖先关系并做行为回归。不得把 abort/回滚称为完成，不得在未授权时 force-push。
- 以下继承文档中的“fork/pi-web baseline”多指 **abcwyc 相对 pi-web 的维护边界**（例如 `scripts/fork-ownership.json`、CSS hash 基线）；不能据此决定 LW 的 rebase 范围。保留这些检查，但将直接上游整合与祖先项目的漂移统计分开。

### LW 功能合并边界
- `pi-subagents` 优先于内置子代理；按扩展来源识别，不按工具名猜测，并保留安全扩展对子代理的继承。
- 桌面原生拖放与浏览器 HTML5 拖放互斥，文件夹只插入路径，文件导入无本地字节上限。保留上游 `+` 文件选择器修复；非项目 Chats 仍只允许图片，不能通过原生拖放绕过。
- 生成图片展示在折叠过程之外；Artifacts 是生成页面的唯一应用级通道，不恢复已移除的 widget 工具与依赖。
- 上游已抽出的 hooks、组件和 `lib/i18n/locale-plugins.ts` 保持抽出状态；冲突时把 LW 接线迁移到新位置，不把旧实现整块覆盖回来。

## Quick Start

```bash
npm run dev   # port 30141
```

All application development entry points (`npm run dev`, `npm run web`, `npm run dev:lan` and the Tauri `beforeDevCommand` behind `npm run desktop:dev`) explicitly use **Webpack**. Its public dynamic-import fetch-priority control is required for the file-review loading path. A manual `next dev --turbopack` is a diagnostic only: its low-priority lazy chunks can remain behind the page's SSE streams; it is not the supported application default. Production builds already use Webpack.

Typecheck: `node_modules/.bin/tsc --noEmit` · Lint: `npm run lint`

The end-to-end gate for the session runtime and event stream is `e2e/send-reply.mjs` (inside `e2e/run.mjs`): a real prompt on pi-ai's faux model, streamed into the page, written to the session file and shown once after a reload. `lib/running-state.property.test.mjs` and `lib/composer-queue.property.test.mjs` hold the running-state and outbox invariants; their `todo` properties are known gaps, so turn one into a passing test when you fix it, never delete it.

**Never run `next build` during dev**: it pollutes `.next/` and breaks `npm run dev`.

---

## Local environment traps

- **Windows test environment:** `.gitattributes` pins LF because source assertions and preview manifest byte counts depend on identical checkout bytes. Do not fix those failures by regenerating hashes from CRLF files. Jiti on Windows can load `@/hooks/useI18n.tsx` and `@/hooks/useI18n` as different cache entries (slash/backslash resolution); tests must import stateful modules with the same spelling as components (`@/hooks/useI18n`, `@/lib/draft-store`).
- `npm test` globs must use escaped **double quotes** in package.json: single quotes survive Windows cmd parsing and Node 22 can report success with **0 tests**. Always inspect the test count. Spawn npm through `nodeCliInvocation()` (Node + npm-cli.js), never bare `spawn("npm")` on Windows.
- Some server integration tests require POSIX chmod semantics, file-symlink privileges, or Unix process cleanup behavior. Missing npm packages are not the cause of `0600` mode mismatches / symlink `EPERM` / child-cwd `EBUSY`. Use Linux CI/WSL for the full suite; do not weaken security assertions or silently enable system developer mode.
- **`node:test` runs `after` hooks in registration order, and a throwing one skips the rest.** Teardown that removes a sandbox must run *after* the session's `session_shutdown` + `dispose()` (or do both in one hook, each step in its own `finally`, as `lib/distro/permission-stack.integration.test.mjs` now does). Since pi-auto-review 0.28.4 its policy-audit SQLite handle lives under the agent dir and is open until `session_shutdown`; a `rmSync` registered before the dispose fails `EBUSY` on Windows, the skipped dispose leaves the permission system's heartbeat alive, and the test process never exits (the v0.8.9 Windows release hung to the 6 h job limit; the distro test steps now carry `timeout-minutes`). POSIX lets the unlink through, so Linux/macOS stay green and cannot catch it.
- **The app shell's own SDK variables break test attribution.** Running tests from inside the packaged app exports `PI_PACKAGE_DIR`, `PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT` and `JITI_ALIAS`, so `lib/pi-sdk-internals.ts` and Jiti resolve the *installed* application's packages instead of this checkout. Whole files then fail with SDK identity mismatches that look like source regressions. Clear them for the test process before blaming a diff: `env -u PI_PACKAGE_DIR -u PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT -u JITI_ALIAS node --experimental-strip-types --test <file>`.

- **A checkout can lag `origin/main` and its lockfile.** Work lands on `origin/main` through PRs, so a local `main` only moves when something pulls it, and its `node_modules` only changes when something reinstalls. After a dependency bump a stale checkout fails `tsc` on missing modules and `npm test` stops at `check:deps`. `npm run sync` fast-forwards `main` from `origin` and runs `npm ci` only when `node_modules` lags the lockfile (`scripts/check-installed-deps.mjs` says so); run it before any check, build or test on a checkout you did not just create.
- **Building (or starting a fresh `next dev`) from inside the Pi desktop app's shell
  fails.** The app exports `NODE_ENV=production`, `__NEXT_PRIVATE_ORIGIN` and
  `__NEXT_PRIVATE_STANDALONE_CONFIG` (its own serialized Next config, from which function
  values are gone). Next's CLI prefers that serialized config over `next.config.ts`, so
  `next build` dies with `TypeError: generate is not a function` and a fresh `next dev`
  with `Missing field turbopackMemoryEviction` — while a dev server that was already
  running keeps working, which makes it look like a repo bug. `scripts/prepare-desktop.mjs`
  deletes both `__NEXT_PRIVATE_*` vars for this exact reason; do the same (or run from a
  normal terminal) before any `next build` / `npm run test:e2e`.
- The `node` on `PATH` may not be the one the project runs on: the Pi app bundles its own
  runtime, while a dev server started from a terminal uses another install. Check with
  `ps -o command= -p $(lsof -nP -iTCP:30141 -sTCP:LISTEN -t)`.
- `npm run test:e2e` refuses to start while a dev server holds `.next/dev/lock`, and
  `E2E_SERVER_MODE=start` (the mode CI uses) needs a production build. Both can be
  satisfied without touching the dev state by building into the isolated desktop dir and
  pointing the harness at it:
  `PI_WEB_DESKTOP_BUILD=1 node_modules/next/dist/bin/next build --webpack` then
  `E2E_SERVER_MODE=start PI_WEB_DESKTOP_BUILD=1 node e2e/run.mjs` (`next.config.ts` swaps
  `distDir` to `.next-desktop`, which is gitignored).
- A worktree's `node_modules` can lag the lockfile (created before an SDK bump), which
  fails tests that pin newer SDK behaviour. `npm test` runs `npm run check:deps` first and
  stops with the mismatched packages; `npm ci` fixes it.
- Windows test fixtures use `scripts/test-platform.mjs`: directory links are junctions,
  unavailable file links skip only their own subtests, and POSIX mode checks remain
  active on POSIX hosts. Shell-command fixtures select native Git Bash inside the
  test process; trust fixtures must not inherit the user's ancestor skills. Await
  session shutdown before deleting MCP working directories. Real PTY integration
  runs in a child process; fake-clock tests use a controlled PTY.
- **Slow lazy imports were observed in `next dev`.** Some diff/highlighter chunks waited about 15 s before their requests were sent, while the actual response took milliseconds. The page has several SSE streams and HMR; connection scheduling and background-tab throttling are hypotheses to isolate, not a proven explanation for every delay. The diff view shows an explicit highlighter-loading state (`components/FileChangeDiffImpl.tsx`). Compare Resource Timing/CDP queue, response and transfer phases, and measure production separately; do not assume a successful production build proves this latency absent.
- **`next dev` rewrites `AGENTS.md`**: it appends a "This is NOT the Next.js you know" block
  to this file on every start. Remove only that generated block before committing; review generated
  additions separately and never reset the entire file to discard development output.

### Upgrading pi

pi's packages up to 1.2.0 depend on each other with `^` ranges (1.3.0 pins them exactly), and the published pi-web's dependencies resolve afresh on install (no lockfile ships). Install every `@earendil-works/*` package the tree holds, the SDK's own dependencies included (`pi-codemode`, `pi-mcp`, `pi-telemetry`, …), with `npm install --save-exact`, so npm reuses those exact versions for the SDK's ranges. `lib/pi-packages.test.mjs` fails on any pi package that is not pinned that way.

---

## Architecture

- **Browsing** (read-only, no AgentSession): `GET /api/sessions` lists `~/.pi/agent/sessions/`; `GET /api/sessions/[id]` reads the `.jsonl` through SDK `SessionManager` helpers and `lib/session-reader.ts`, or an open wrapper's in-memory `SessionManager`. `GET /api/agent/running` snapshots the running ids.
- **Sending**: `POST /api/agent/[id]` → `startRpcSession()` (`lib/rpc-manager.ts`) creates the AgentSession in-process (`createAgentSessionFromServices()`); `session.send(cmd)` → `session.prompt()`.
- **Events**: `GET /api/agent/[id]/events` streams SSE `data: {...}` from `session.onEvent()`, fed by `session.subscribe()`.
- **Product scope**: a light web wrapper around pi, not an IDE or a platform of its own. Before adding a feature, check the out-of-scope list in [CONTRIBUTING.md](CONTRIBUTING.md).
- **Extension compatibility (principle)**: extensions written for the pi CLI must behave the same here. Fix display problems in the web client; never add pi-web-only options or fields to the extension API (`ctx.ui.*` options, `extension_ui_request`). pi's TUI (`node_modules/@earendil-works/pi-tui`) is the reference for what an extension asking for something means.

---

## Finding code

```
app/api/
  sessions/route.ts               GET  list all sessions
  sessions/[id]/route.ts          GET/PATCH/DELETE session
  sessions/[id]/context/route.ts  GET ?leafId= — context for a specific leaf
  sessions/[id]/export/route.ts   GET exported HTML for a session
  agent/new/route.ts              POST { cwd, message, toolNames?, provider?, modelId? }
  agent/[id]/route.ts             GET state | POST any command
  agent/[id]/events/route.ts      GET SSE stream
  agent/[id]/subagents/route.ts   GET/POST restricted pi-subagents fleet view + control actions
  agent/running/route.ts          GET currently-running session ids
  agent/running/events/route.ts   GET SSE stream of currently-running session ids
  agent/tasks/route.ts            GET live task snapshots (running step, waiting dialogs, last outcome) for the Tasks page
  sessions/[id]/file-changes/      GET a session's changes per displayed turn (captured snapshots, else the transcript's account); detail?anchor&path= one change's parsed diff
  calendar/route.ts               GET ?from=&to= (ms) prompts per session, scheduled runs and planned slots for the Tasks calendar
  remote-access/route.ts          GET/PUT Tailscale remote-access setting (PUT only from loopback)
  network-proxy/route.ts          GET/PUT the app's HTTP proxy setting (PUT only from this computer); test/route.ts POST a connection test
  push/{config,subscribe,unsubscribe,test}/route.ts  Web Push key, device subscriptions, test send
  relay/route.ts                  GET/PUT encrypted relay status and config (PUT local-only)
  relay/pairing/**                POST pairing QR ticket, POST [id] approve/deny (local-only)
  relay/devices/[id]/route.ts     DELETE revoke a paired phone (local-only)
  auth/all-providers/route.ts     GET API-key provider list
  auth/api-key/[provider]/route.ts GET/POST/DELETE provider API key status/storage
  auth/login/[provider]/route.ts  GET OAuth/device-code SSE | POST manual code
  auth/logout/[provider]/route.ts POST OAuth logout
  auth/providers/route.ts         GET OAuth provider list
  cwd/validate/route.ts           POST validate/select a cwd
  default-cwd/route.ts            POST create ~/pi-cwd-YYYYMMDD
  files/[...path]/route.ts        GET file contents for viewer
  home/route.ts                   GET user home directory
  models/route.ts                 GET { models, modelList, defaultModel }
  models/enabled/route.ts         GET/PUT enabledModels switches for the Models panel
  models/refresh/route.ts         POST fetch provider catalogs from pi.dev on demand
  models/nonchat/route.ts         GET classifier + image models (with sign-in state) and the global Code mode choice
  models-config/route.ts          GET/PUT — read/write ~/.pi/agent/models.json
  models-config/catalog/route.ts  GET models.dev pricing presets
  models-config/discover/route.ts POST fetch a configured provider's upstream model list
  models-config/builtin-match/route.ts GET ?baseUrl=&modelId= built-in providers at that endpoint + pi's settings for the model
  models-config/test/route.ts     POST test a configured model/provider
  plugins/route.ts                GET/POST package plugin management
  skills/route.ts                 GET/PATCH loaded skills and disable-model-invocation
  skills/install/route.ts         POST install skills through npx skills add
  skills/search/route.ts          GET/POST skills.sh search
  scheduled-tasks/**              GET/POST tasks, PATCH/DELETE [id], POST [id]/run, GET [id]/runs, POST run seen, POST preview, GET events (SSE)
  worktrees/route.ts              GET list / POST create / PUT switch branch / DELETE git worktrees
  worktrees/fetch/route.ts        POST git fetch --prune + fresh branch lists
  desktop/read-images/route.ts    POST read natively-picked images into attachment payloads
  desktop/save/route.ts           POST copy a file to, or write bytes at, a natively-picked path
  artifacts/settings/route.ts     GET/PUT the "artifacts in the side panel" prompt switch
  session-title/settings/route.ts GET/PUT the "name sessions automatically" switch
  artifacts/route.ts              GET ?q= artifacts across all sessions (Artifacts page)
  artifacts/item/route.ts         GET ?session=&identifier= one artifact with every version
  artifacts/file/route.ts         GET ?path= one written/edited file's calls | ?session=&toolCallId= a write's content

lib/
  file-changes/        a turn's file changes: capture engine (runs in the pi child), sidecar store + quota, net diff, turn mapping, read models
  agent-client.ts      typed fetch helper for /api/agent commands
  artifacts.ts         `:::artifact` scanner, markdown encoding, version collection
  artifact-store.ts    client store shared by ChatWindow, message cards and the artifact panel
  artifact-index.ts    server index of artifacts in every session file (Artifacts page)
  artifact-settings.ts / pi-rpc/assets/pi-web-artifacts.mjs  prompt switch file + `<artifacts>` prompt section asset (CLI-engine port of the removed artifact-guide-extension.ts)
  html-preview.ts      inline HTML/SVG/React preview detection, sandbox, srcdoc bootstrap, React document
  preview-runtime.ts   loads public/preview-runtime/ (bundled React, Sucrase, Tailwind) for React previews
  app-prefs.ts         APP_PREF_KEYS + typed localStorage accessors (SSR/private-mode safe)
  desktop-native.ts    native dialogs, open/reveal path, external links, save/import, window lifecycle
  desktop-notify.ts    native completion notifications (skipped while the window is focused)
  cwd-project-roots.ts cwd → project root identities the server reported (parked draft rows)
  draft-store.ts       local draft persistence helpers
  file-access.ts       allowed file roots for /api/files and worktrees
  file-paths.ts        client/server path encoding helpers
  enabled-models.ts    pure minimal-edit engine for the `enabledModels` pattern list
  enabled-models-runtime.ts  SDK adapter: per-pattern resolution, provider kinds, settings IO
  markdown.ts          shared markdown helpers
  npx.ts               npx runner used by skill install
  pi-types.ts          local structural types for pi SDK objects
  pi-subagents-rpc.ts client for the pi-subagents package's event-bus RPC (ping/status/steer/interrupt/stop only)
  pi-subagents-view.ts  bounded projection of status replies into the fleet panel's view types
  network-proxy.ts    Settings › General › Network proxy: process.env + dispatcher rebuild; network-proxy-test.ts the connection test
  rpc-manager.ts      AgentSessionWrapper + registry + startRpcSession
  scheduled-tasks/    scheduler, runner, cron, store, run index for scheduled tasks (see docs/agents/scheduled-tasks.md)
  session-reader.ts   SessionManager wrappers + path cache + buildSessionContext adapter
  session-prompts.ts  every user prompt with its time and reply, read on demand for the Tasks calendar (fingerprint cache)
  tool-presets.ts     PRESET_NONE/DEFAULT/FULL + getPresetFromTools()
  types.ts            shared TypeScript types
  normalize.ts        normalizeToolCalls() — field name mismatch between file format and our types
  workspace-state.ts  persisted session/cwd/file-tab restore for desktop cold starts
  worktree.ts         project/worktree resolution and git worktree operations

components/
  AppShell.tsx        layout + URL state + tab management
  SessionSidebar.tsx  session tree + FileExplorer
  ChatWindow.tsx      chat composition + completion sound wrapper
  ChatInput.tsx       input bar + model/thinking/tools/compact controls
  MessageView.tsx     renders one message (user/assistant/toolCall/toolResult)
  BranchNavigator.tsx in-session branch switcher
  MarkdownBody.tsx    markdown renderer
  HtmlPreviewBlock.tsx / HtmlPreviewErrorBar.tsx  inline previews and their error strip
  ArtifactCard.tsx / ArtifactPanel.tsx / ArtifactView.tsx / artifact-tabs.ts  artifact card in messages, right-panel tab, shared viewer
  artifacts/          Artifacts page (cross-session list, search, preview) and its sidebar row
  ModelsConfig.tsx    modal for editing models.json (opened from sidebar bottom)
  EnabledModelsSection.tsx  model switches inside ModelsConfig, backed by enabledModels
  SubagentFleetPanel.tsx  native fleet controls opened by the composer's pi-subagents widget tags
  PluginsConfig.tsx   modal for installed package plugins
  SkillsConfig.tsx    modal for loaded/search/installable skills
  scheduled/          Scheduled page (list, detail, editor, run history) and its sidebar row
  tasks/              Tasks page (waiting / running / recent across projects), its Calendar mode (TaskCalendar, calendar-helpers) and its sidebar row
  RemoteAccessSection.tsx  Settings › General › Remote access (Tailscale) and "Notify this device"
  RelaySection.tsx    Settings › General › Remote relay: relay config, pairing QR, approvals, paired phones
  SettingsPanel.tsx   settings dialog; its General tab hosts the app intro, Version & Updates and the desktop-only switches
  AppUpdatesSection.tsx  Version & Updates block at the top of General
  desktop/DesktopAppSection.tsx  window/tray prefs; renders nothing outside Tauri
  FileExplorer.tsx    file tree inside sidebar
  FileIcons.tsx       file icon helpers
  FileViewer.tsx      file content in a tab
  TabBar.tsx          tab bar (Chat + open file tabs)

hooks/
  useAgentSession.ts       messages, streaming, SSE, fork/navigate, reconciliation; built-in slash commands (/session, bare /mcp)
  useAudio.ts              completion sound + AudioContext unlock
  useDragDrop.ts           shared drag/drop state
  useIsMobile.ts           responsive breakpoint
  useScheduledTasks.ts     shared store + SSE for scheduled tasks
  useKeyboardShortcuts.ts  Esc stops the running agent unless a field or nearer handler took it; Ctrl+Alt+N
  useResizablePanel.ts     drag/keyboard panel size kept per key; persistClamp: false never saves a short window's clamp
  useTheme.ts              theme state
```

Paths say what most files are: a route is `app/api/<url path>/route.ts`, server modules are in `lib/`, React in `components/` and `hooks/`, and most files open with a comment naming what they own. To find the doc for a file, search Topic Notes below for its path or glob. Files whose role the name does not give:

- `lib/app-model-runtime.ts`: `createAppModelRuntime()`, the ModelRuntime behind the model routes and discovery, without the providers it must not offer (Google AI Ultra). Session processes build their own runtime in the pi child.
- `lib/agent-dir.ts`: resolves the agent dir without the pi SDK, for the desktop identity probe and `instrumentation-node.ts` (`lib/startup-graph.test.mjs`).
- `lib/telemetry/`: error reports and usage counts (`lib/telemetry/store.ts`, the hourly `uploader.ts` to `PI_WEB_TELEMETRY_URL`, the Settings › General › Privacy switch in `settings.ts`); `telemetry-server/` is upstream's dependency-free receiver. **LW decision (2026-12-16; counts only since 2026-12-22): off by default, and no free text** — `readTelemetrySwitch()` is on only for a stored `telemetry: true`; the page's reporter stays off until `/api/telemetry/settings` answers an explicit `true` (a failed or late answer never turns it on or overrides the switch) and the switch renders off until then (upstream ships it on by default and silent, to abcwyc's `https://pi-telemetry.348580.xyz`). A report holds only what `lib/telemetry/allow-list.ts` lists — feature counters, standard error classes, fixed places, counts and times: no message, cause, stack, route or path is recorded, read back or sent. `PI_WEB_TELEMETRY=0` or `DO_NOT_TRACK` forces it off, `PI_WEB_DISABLE_TELEMETRY_UPLOAD=1` keeps the file local.
- `components/TerminalHost.tsx`: moves a terminal's DOM node between the right panel and the dock without remounting (upstream's terminal dock; LW's workspace terminals share it).
- `scripts/sdk-bundle.mjs`: `switchSdkToBundle()`, the staged `pi-coding-agent` running from `dist/bundle` (`prepare-desktop.mjs`); the fork's scope-package mirroring for the pi-subagents runner runs before it.

---

## Topic Notes

Read the doc for the area you touch before changing it. Upstream docs (no prefix) come from pi-web and describe upstream's UI, parts of which this fork replaced with its own components (the sidebar, new-session header, debug panel, streaming and highlighting paths); `fork-*` docs hold this fork's notes and win where the two disagree. The file lists below name only files this tree has.

Upstream modules this fork never wired in were deleted (2026-12), with upstream's `demo/` site: `scripts/deleted-upstream-files.test.mjs` lists them and fails if a merge brings one back. Upstream doc sections that still name them (`lib/turn-duration.ts`, `lib/markdown-blocks.ts`, `lib/session-tree.ts`, …) describe upstream's UI, not this tree. A merge that re-adds one takes the deletion again; wiring one in is a feature change. `hooks/useSessionUiState.ts` is upstream's and is wired (the sidebar's pins and archive).

- [sessions.md](docs/agents/sessions.md): AgentSession lifecycle and shutdown, fork vs in-session branching, the sidebar's on-disk Fork, session file rewrites, toolCall normalization, a run's message keys across the file read, SSE reconnect and tool events, a tool card's flat arguments as rows, transcript system / usage / context-edit entries, running-state polling, custom-message collapsing, hand-written anchors in rendered Markdown landing after the sanitizer's id prefix, Windows drive-letter Markdown links becoming `file:///` before sanitizing, user messages' raw HTML shown as text, ```svg fences previewed only as an `<img>`, display math's Copy button, long thinking rendered in pieces, history caches (tool-result images, subagent runs, session views), a patch shown in one column or two, the session sidebar (toolbar row and its brand, project groups, their order and display names, pins, archive, new-session project adoption, the files below the sessions or in a tab), the project/worktree bar above a fresh composer (the header: brand, then the bar) and what it carries across the remount, exported HTML, the extension status bar and its `command:` buttons, extension UI colors (pi's palette theme, the page's light/dark ANSI palette), cache and cost notices (pi's `notices.*` settings; the legacy `showCacheMissNotices` only fills keys a file does not set), the read-only Debug **server snapshot** (connections, server state, sessions the server holds — the server side only; abcwyc v0.8.4 ships no client panel either). Files: `lib/rpc-manager.ts`, `lib/session-reader.ts`, `lib/session-fork*.ts`, `lib/session-delete.ts`, `lib/normalize.ts`, `lib/message-keys.ts`, `lib/session-ui-state*.ts`, `hooks/useAgentSession.ts`, `hooks/useResizablePanel.ts`, `app/api/agent/**`, `app/api/sessions/**`, `components/SessionSidebar.tsx`, `handleNewSession`, `handleSelectSession` and the bar's handlers in `components/AppShell.tsx`, `components/BranchNavigator.tsx`, `components/MessageView.tsx`, `lib/message-display.ts`, `lib/patch.ts`, `components/FileViewer.tsx`, `components/MarkdownBody.tsx`, `lib/markdown.ts`, `lib/streaming-message.ts`, `components/MermaidBlock.tsx`, `lib/session-view-cache.ts`, `components/CodemodeToolView.tsx`, `components/ExtensionWidgets.tsx`, `lib/extension-ui-theme.ts`, `components/AnsiText.tsx`, `lib/transcript-notices*.ts`, `app/api/cache-miss-notices/**`, `lib/tool-fields.ts`, `lib/debug-*.ts`, `lib/stream-client.ts`, `lib/page-stream-registry.ts`, `lib/file-watch-registry.ts`.
- [tools.md](docs/agents/tools.md): tool presets and Chat only, exact system prompts, tool exposure, the codemode / tool-search / mcp built-ins, the read-only MCP policy, the Code mode and PowerShell `defaultTools` switches. Files: `lib/tool-presets.ts`, `lib/tool-preset-preference.ts`, `lib/chat-only.ts`, `lib/exact-system-prompt.ts`, `lib/builtin-extensions.ts`, `lib/mcp-read-only-policy.ts`, `lib/codemode-settings.ts`, `lib/powershell-settings.ts`, `lib/global-settings-file.ts`, `app/api/agent/new/route.ts`, `app/api/tools/settings/route.ts`, tool selection in `lib/rpc-manager.ts`.
- [mcp-runtime.md](docs/agents/mcp-runtime.md): the per-session MCP host (when servers register and connect, reported states, trust read on every sync, idle release); `/mcp` in the composer. Files: `lib/mcp-host.ts`, `lib/mcp-transport.ts`, `lib/mcp-status.ts`, `lib/mcp-command.ts`, `lib/mcp-config-key.ts`, MCP wiring in `lib/rpc-manager.ts` and `lib/builtin-extensions.ts`, `/mcp` handling in `hooks/useAgentSession.ts`.
- [mcp-settings.md](docs/agents/mcp-settings.md): Settings › MCP reads without running anything, masking, the trust dialog's server list, row states, notices, Code mode choice, trust from Settings, Escape stacking, every `mcp.json` write and undo. Files: `app/api/mcp/route.ts`, `app/api/project-trust/route.ts`, `lib/mcp-config-read.ts`, `lib/mcp-config-file.ts`, `lib/mcp-override.ts`, `lib/mcp-undo.ts`, `lib/mcp-secrets.ts`, `lib/mcp-server-display.ts`, `lib/mcp-json-error.ts`, `lib/project-trust.ts`, `lib/regular-file.ts`, `lib/stacked-dialog.ts`, `lib/settings-navigation.ts`, `components/McpConfig.tsx`, `components/mcp-config-helpers.ts`, `components/ProjectTrustDialog.tsx`, `components/SettingsPanel.tsx`.
- [mcp-test-sign-in.md](docs/agents/mcp-test-sign-in.md): Settings › MCP Test (route checks, bounded connection, `!command` queue, redaction, status store) and OAuth sign-in / sign-out. Files: `app/api/mcp/test/**`, `app/api/mcp/sign-in/**`, `lib/mcp-test.ts`, `lib/mcp-entry-request.ts`, `lib/mcp-status.ts`, `lib/mcp-sign-in.ts`, `lib/mcp-sign-out.ts`, `components/McpSignIn.tsx`, `components/mcp-sign-in-helpers.ts`, `components/OAuthPastePanel.tsx`.
- [mcp-add.md](docs/agents/mcp-add.md): Settings › MCP add (paste re-parsed on the server, host-variable confirmation, literal secrets kept global, fresh-folder trust, the add pane) and the paste importer's escaping and grammars. Files: `lib/mcp-add.ts`, `lib/mcp-import*.ts`, `lib/shell-words.ts`, fresh-folder trust in `lib/project-trust.ts`, `components/McpAddServer.tsx`, `components/mcp-add-helpers.ts`, the `add` action of `app/api/mcp/route.ts`.
- [models.md](docs/agents/models.md): default model and reasoning level, providers registered at session_start, mid-run reasoning changes, remote provider catalogs, `enabledModels` scoping and minimal edits, provider auth listing and credentials. Files: `app/api/models/**`, `app/api/models-config/**`, `app/api/auth/**`, `lib/default-preferences.ts`, `lib/model-scope.ts`, `lib/enabled-models*.ts`, `lib/model-catalog-refresh.ts`, `lib/deferred-provider-models.ts`, `lib/provider-listing*.ts`, `components/ModelsConfig.tsx`, `components/EnabledModelsSection.tsx`, `components/ModelSelector.tsx`, `components/SelectorRow.tsx`.
- [files-and-access.md](docs/agents/files-and-access.md): worktrees and project grouping, the file access allow-list (the `/api/files` security boundary), file tree visibility, uploads and chat file drops, web password throttling. Files: `app/api/files/**`, `app/api/cwd/**`, `app/api/worktrees/**`, `app/api/file-index/**`, `app/api/web-auth/**`, `proxy.ts`, `lib/path-security.ts`, `lib/file-access.ts`, `lib/linked-directory.ts`, `lib/session-file-references*.ts`, `lib/file-tree-visibility.ts`, `lib/file-upload-client.ts`, `lib/worktree.ts`, `lib/paths.ts`, `lib/auth-throttle.ts`, `components/FileExplorer.tsx`, `hooks/useDragDrop.ts`.
- [settings-ui.md](docs/agents/settings-ui.md): Plugins and Skills routes, sidebar group switches, the shared `SettingsUi` blocks every settings panel and add pane uses. Files: `app/api/plugins/**`, `app/api/skills/**`, `components/SettingsUi.tsx`, `components/settings-ui-helpers.ts`, `components/SkillsConfig.tsx`, `components/PluginsConfig.tsx`; also before adding a settings section or add pane.
- [subagents.md](docs/agents/subagents.md): removed with the CLI engine (M4) — the pi-subagents package runs its own children inside the pi child process; `lib/subagents.ts` keeps the legacy marker readers the session routes use.
- [fork-tools-subagents.md](docs/agents/fork-tools-subagents.md) § restricted API: the pi-subagents fleet monitor — `app/api/agent/[id]/subagents`, `lib/pi-subagents-rpc.ts`, `lib/pi-subagents-view.ts`, the `subagentsEventBus` on the wrapper, `components/SubagentFleetPanel.tsx`.
- [scheduled-tasks.md](docs/agents/scheduled-tasks.md): scheduled tasks (the Scheduled page): server-side scheduler and its lease, catch-up and overlap rules, read-only default, the run index that hides runs from the project tree, why shared state is on `globalThis`. Files: `lib/scheduled-tasks/**`, `app/api/scheduled-tasks/**`, `instrumentation-node.ts`, `hooks/useScheduledTasks.ts`, `components/scheduled/**`, the Scheduled row in `components/SessionSidebar.tsx`, the page overlay in `components/AppShell.tsx`.
- [file-changes.md](docs/agents/file-changes.md): a turn's file changes with before/after snapshots — the capture extension inside the pi child (`tool_call` preimage, `tool_result` postimage, manifest-window detection for shell changes, scope and credential rules, run/entry ids, failure states), the sidecar store, its proper-lockfile session lock and run-token lease (a run publishes its lease under the same lock the collector deletes under; one that cannot is not captured and says so), its quota and the fork-history hand-over a session deletion confirms before it deletes (a busy store defers the deletion: `409`/`deferred`, never an orphaned fork), with the windows it does not close, the read API and its authorization, the browser-safe `patch-adapters.ts` the chat's tool-call cards import (never the server-side `legacy.ts`), the written-files card gated in `MessageView` (shell-only, delete-only and no-answer turns), @pierre/diffs as the only diff engine/renderer, the viewer's Changes mode and the @pierre/trees changed-files navigation (the project tree itself is untouched). Files: `lib/file-changes/**`, `lib/pi-rpc/assets/pi-web-file-changes.mjs`, `app/api/sessions/[id]/file-changes/**`, `components/FileChangeDiff*.tsx`, `components/ChangedFilesTree.tsx`, `components/TurnWrittenFiles.tsx`, the card gate in `components/MessageView.tsx`, `hooks/useSessionFileChanges.ts`, `hooks/useDiffViewMode.ts`, the Changes mode of `components/FileViewer.tsx`, `components/file-tab-state.ts`, `lib/workspace-state.ts`.
- [artifacts.md](docs/agents/artifacts.md): inline HTML/SVG/React previews and `:::artifact` blocks, output vs process files on the Artifacts page: what renders where, the sandbox rules and the desktop `about:srcdoc` allowance, the auto-run rule for scripted pages, the bundled React runtime (inlined, because sandboxed frames cannot reach localhost; `npm run preview-runtime` regenerates it), the fix flow and the prompt switch, the cross-session Artifacts page. Files: `lib/artifacts.ts`, `lib/artifact-store.ts`, `lib/artifact-index.ts`, `lib/file-output-role.ts`, `lib/artifact-file-roles.ts`, `lib/artifact-favorites.ts`, `components/artifacts/**`, `lib/html-preview.ts`, `lib/html-preview-stream.ts`, `lib/preview-theme-kit.ts`, `lib/artifact-settings.ts`, `lib/pi-rpc/assets/pi-web-artifacts.mjs`, `hooks/useArtifactPublisher.ts`, `hooks/useHtmlPreviewFrame.ts`, `lib/preview-runtime.ts`, `scripts/build-preview-runtime.mjs`, `public/preview-runtime/`, `components/Artifact*.tsx`, `components/HtmlPreview*.tsx`, `components/artifact-tabs.ts`, `app/api/artifacts/**`, `is_inline_frame_document` in `src-tauri/src/lib.rs`.
- [remote-relay.md](docs/remote-relay.md): the end-to-end encrypted relay (Noise IK over a dumb relay, phone shell + tunnel service worker, pairing, request mark). Files: `lib/relay/**`, `relay/` (server, Docker), `relay-shell/` (`npm run relay:shell`), `app/api/relay/**`, `components/RelaySection.tsx`, `e2e/relay.mjs`; deploying: [remote-relay-deploy.md](docs/remote-relay-deploy.md). A request carrying the relay mark comes from a paired phone: it is never local (`isLocalRequest`), and local-only routes must ask `isLocalRequest()`, never a loopback Host.
- [terminal.md](docs/terminal.md): workspace terminals: right or bottom position and how a move keeps the shell, lifecycle and leases, transport. Files: `components/Terminal*.tsx`, `components/terminal-tab-state.ts`, `lib/terminal-*.ts`, `app/api/terminal/**`, `e2e/terminal*.mjs`.
- [side-sessions.md](docs/agents/side-sessions.md): side chats (`/side`, the composer's Side chat button, "Ask in side chat"): the copied file and its `pi-web:side` entry, the parent's tool pin as pi's allow-list, the boundary message, no built-in extensions. Files: `createSideSession()` in `lib/session-fork.ts`, `lib/side-session.ts`, `startSideChat()` in `hooks/useAgentSession.ts`.
- [client-platform.md](docs/agents/client-platform.md): mobile software keyboard and viewport height, completion sound. Files: `hooks/useViewportHeight.ts`, `hooks/useAudio.ts`, the keyboard-open CSS.

Fork notes:
- [fork-sessions.md](docs/agents/fork-sessions.md): branch summaries, the not-yet-flushed new session, unsent-draft sidebar rows (`parked-new:` keys, `pagehide` parking), the SDK → wire → client event pipeline, the incremental session scanner, `useAgentSession` guards (request ids, load deadline, streaming seed, render-phase scroll save), compaction / retry / 0.86 events, `isRunning()` and `isIdle`, running-state propagation and reconciliation, session automation, the session actions menu and Settings › Agent behavior, the single-shot composer send, `!command` output, stats, transcript system messages, extension command session actions. Files: `lib/draft-store.ts`, `lib/sidebar-draft-rows.ts`, `lib/cwd-project-roots.ts`, the draft parking in `components/AppShell.tsx`, the draft rows in `components/SessionSidebar.tsx`.
- [fork-models.md](docs/agents/fork-models.md): routed model, cost by model and cache warming, classifier and image models, the four thinking-level states, model defaults, remote provider catalogs (refresh only on request), `enabledModels` minimal edits and `resync`, auth and credential deletion.
- [fork-tools-subagents.md](docs/agents/fork-tools-subagents.md): new-session tool presets and Chat only, exact system prompts through `before_agent_start`, built-in subagents (setting, disabled built-ins, profile files, notifications).
- [fork-files-security.md](docs/agents/fork-files-security.md): security posture (web password, OAuth tokens, preview sandboxes), worktrees and branch switching, the file access allow-list, web password throttling.
- [fork-desktop.md](docs/agents/fork-desktop.md): the Tauri shell (desktop token, native menus in Rust, file context menu, window state, tauri plugin version pairing), workspace terminals and node-pty / quickjs staging, Windows overwrite installs, and the payload credential scan that keeps `.pi/mcp.json` out of an installer.
- [fork-ui.md](docs/agents/fork-ui.md): who contains whom in the topbar / chat column / right panel, the settings dialog tabs, touch affordances, completion sound, plugins and skills.
- [fork-chat-workspace.md](docs/agents/fork-chat-workspace.md): the non-project Chats section, the hidden `chat-workspace` cwd and `workspaceKind` identity, project-workbench suppression, and the server-enforced chat policy (skills and MCP yes; no file, shell or other extension tools; no context files), text attachments, and continuing a chat in a project.

### AgentSession lifecycle (`lib/rpc-manager.ts`)
- One `AgentSessionWrapper` per session id, keyed in `globalThis.__piSessions`
- `globalThis` survives Next.js hot-reload; plain module-level Map does not
- Idle timeout: 10 minutes. Concurrent `startRpcSession()` calls share a single start Promise (`globalThis.__piStartLocks`)

### Hard rules
Each one undid a real regression; the linked note has the reasoning, and `test:` names the check that fails when the rule is broken. A rule without one is held only by review: give it a check before adding prose.
- `AgentSessionWrapper.isRunning()` ORs in `inner.isIdle === false`; dropping it evicts wrappers mid-retry. test: `lib/idle-session-cap.test.mjs`. ([fork-sessions](docs/agents/fork-sessions.md))
- Never assign `agent.state.systemPrompt` (a getter since pi 0.86). Exact prompts go only through `lib/exact-system-prompt.ts`; do not add a second path. test: `lib/rpc-manager.test.mjs`. ([fork-tools-subagents](docs/agents/fork-tools-subagents.md))
- `useAgentSession`: keep the monotonic request ids, `fetchWithRetry` for the session load, `seedStreamingSnapshot()`, the render-phase scroll save, and the `sessionHookMountedRef` re-assert before `maintainEventsConnected()`. test: `components/useAgentSession-session-isolation.test.mjs`, `hooks/useAgentSession.test.mjs`, `hooks/useAgentSession.context-usage.test.mjs`. ([fork-sessions](docs/agents/fork-sessions.md))
- The composer sends exactly one `onSend` per submit; a second raw send restores the text into the box. test: `components/ChatInput.test.mjs`. ([fork-sessions](docs/agents/fork-sessions.md))
- A send while the agent runs steers the current run by default; the editable outbox is opt-in via Settings › General › Chat (`hooks/useQueueWhileRunning.ts`). One route (`ChatInput.resolveStreamingSendMode`), never a second `onSend`. ([fork-ui](docs/agents/fork-ui.md))
- Do not re-add the legacy `auto_compaction_*` event cases or a manual DeepSeek xhigh clamp. test: `hooks/useAgentSession.events-086.test.mjs`, `scripts/hard-rules.test.mjs`. ([fork-sessions](docs/agents/fork-sessions.md))
- `enabledModels`: never compare patterns as strings, never assume `provider/*` covers a provider, never rebuild the list from `getAvailable()`; every toggle is a minimal edit and only `resync` repairs entries. test: `lib/enabled-models.test.mjs`, `lib/enabled-models.property.test.mjs`, `lib/enabled-models-runtime.test.mjs`. ([fork-models](docs/agents/fork-models.md))
- Every package build and every pi-subagents upgrade must compare the bundled roles' own `tools`/`aliases` (`agents/*.md` in the staged `pi-seed` copy) with `distro.json`'s `subagentTools` — `codemode`, `contact_supervisor`, `watchdog_diff` and the web tools included. A child's `tools` list replaces the package's, so a tool a newer package ships for a role silently disappears from the distro override; `defaultTools: ["+codemode"]` does not reach a child. A new tool is reviewed and then synced, never dropped to make a test pass and never widened blindly. The gate is `scripts/distro-subagent-tools.mjs` (run by `scripts/distro-seed.mjs`, tested in `scripts/distro-subagent-tools.test.mjs`); `REVIEWED_EXTRAS` holds the deliberately added tools. Runtime `subagents.agentOverrides` changes do **not** reach an already-running child or a snapshot-resumed one (its recovery descriptor pins agent, model, tools and ceilings), so verifying one requires a fresh launch and its actual declared tools. test: `scripts/distro-subagent-tools.test.mjs`. ([fork-tools-subagents](docs/agents/fork-tools-subagents.md))
- Provider catalogs refresh over the network only when the user presses "Refresh catalog". test: `lib/model-catalog-refresh.test.mjs`. ([fork-models](docs/agents/fork-models.md))
- Credential deletes go through `removeStoredCredentialIfType()`, and both provider lists refresh after any auth change. test: `app/api/auth/api-key/[provider]/route.test.mjs`, `app/api/auth/logout/[provider]/route.test.mjs`, `components/ModelsConfig.test.mjs`. ([fork-models](docs/agents/fork-models.md))
- Never give one iframe both `allow-scripts` and `allow-same-origin`; keep `SERVE_EXT_TO_MIME` in `getServeMime`. test: `scripts/hard-rules.test.mjs`, `lib/html-preview.test.mjs`, `app/api/files/stream-route.test.mjs`. ([fork-files-security](docs/agents/fork-files-security.md))
- Manual-code OAuth handshake tokens are `crypto.randomUUID()`. The auth throttle stays global, and its reset window stays longer than the max delay. test: `scripts/hard-rules.test.mjs`, `lib/auth-throttle.test.mjs`, `lib/auth-throttle.property.test.mjs`. ([fork-files-security](docs/agents/fork-files-security.md))
- No literal `homedir()` in session-scanner fs calls; use `userHome()`. test: `scripts/hard-rules.test.mjs`. ([fork-sessions](docs/agents/fork-sessions.md))
- Child UI raised before the wrapper's relay exists is held by `beginUiAttachWindow()`: replay in arrival order, cancel (never approve) on deadline/overflow/exit/`close()`/`kill()`. ([fork-sessions](docs/agents/fork-sessions.md))
- A turn's file-change history is captured in the child from public lifecycle events only (`tool_call` before execution, `tool_result` after), stored under `<agentDir>/pi-web/file-changes/`, and read back through a turn and a path the session authorizes; never fill a missing preimage from the disk or `HEAD`, never claim a manifest-window change as the agent's, never show a failed capture as "no changes". test: `lib/file-changes/`. ([file-changes](docs/agents/file-changes.md))
- `autoRetryEnabled` starts **undefined** on the CLI engine (`get_state` has no such field); only `set_auto_retry` or an `auto_retry_start` event sets it. ([fork-sessions](docs/agents/fork-sessions.md))
- Native-dialog routes (`/api/desktop/*`, `?type=import`) require the per-process desktop token; never a static token or User-Agent check. `read-images` derives its cap from `MAX_ATTACHED_IMAGES`. test: `app/api/desktop/routes.test.mjs`, `lib/desktop-api-contract.test.mjs`. ([fork-desktop](docs/agents/fork-desktop.md))
- Open local paths with `explorer.exe` on Windows, never `cmd.exe /C start`. "Open with the default app" refuses programs and installers by extension (`is_launchable_path` in `src-tauri/src/lib.rs`), never by mode bits. test: `lib/open-in-file-manager.test.mjs`, `scripts/hard-rules.test.mjs`. ([fork-desktop](docs/agents/fork-desktop.md))
- Native popup menus are built in Rust (`show_popup_menu`); do not go back to the JS `Menu` API. test: `lib/desktop-menu.test.mjs`. ([fork-desktop](docs/agents/fork-desktop.md))
- `tauri-plugin-*` crates and `@tauri-apps/plugin-*` packages stay on the same minor; fix drift in `Cargo.lock`, never by pinning npm down. test: `scripts/release-workflows.test.mjs`. ([fork-desktop](docs/agents/fork-desktop.md))
- Window state flags are `SIZE | POSITION | MAXIMIZED`; never `VISIBLE` or `DECORATIONS`. test: `scripts/hard-rules.test.mjs`. ([fork-desktop](docs/agents/fork-desktop.md))
- After an SDK bump run `npm run desktop:prepare && npm run desktop:verify`; never hard-code a nested staging destination; keep all three Windows `node_modules` guards. `desktop:verify` gates the *staged server* (boots under the bundled Node, creates a session over the bundled pi child, no module-resolution errors), never Code mode's sandbox: since the CLI-engine migration the sandbox runs inside the bundled pi distribution, so a server-side self-test can never run and `peekCodemodeSandbox()`-style assertions fail the macOS/Linux release jobs while Windows (step skipped) stays green. The staged `pi-coding-agent` runs from `dist/bundle` (`scripts/sdk-bundle.mjs`) after the fork's scope-package mirroring; the session child is the distro's standalone `pi`, not that package. test: `scripts/stage-package.test.mjs`, `scripts/windows-overwrite-install.test.mjs`. ([fork-desktop](docs/agents/fork-desktop.md))
- The staged payload must carry no `.pi/`, no `Bearer ak_`, no armoured private key and no `src-tauri/target` leftover: `outputFileTracingExcludes` is inert on Windows, so the load-bearing defence is the pre-trace cleanup plus the throwing scan in `scripts/prepare-desktop.mjs` (`scripts/packaged-payload.mjs`). test: `scripts/packaged-payload.test.mjs`. ([fork-desktop](docs/agents/fork-desktop.md))
- Layout: the center column contains topbar and chat; the right-panel block is a full-height sibling inside the outer row; no `paddingLeft: sidebarResizer.width` on the topbar. Pinned by `components/AppShell.right-panel-row.test.mjs`. ([fork-ui](docs/agents/fork-ui.md))
- `SettingsPanel` keeps the `onBusyChange` guard so a desktop update cannot be dismissed mid-install. test: `components/SettingsPanel.test.mjs`. ([fork-ui](docs/agents/fork-ui.md))
- Chats own a server-created folder under the chat root (a new chat is requested with the root, never a path built in the browser); `workspaceKind` / `chatFolder` come from the server, and chats stay out of project trust / worktrees / project files / terminals. Since the explicitly approved v0.7.7 merge, folder chats may browse/open/upload inside their own folder in the right panel (upstream behavior — the folder is user-accessible via “Show chat folder” anyway, the @mention path stays off in chats, and agent file tools stay folder-confined); legacy chats have no panel. Keep folder-path guards and the per-chat-switch panel reset. Server policy keeps a chat off the shell, with file tools confined to its folder, `read` also opening skills and files the user named in their own message (read-only), MCP tools limited to those their server marks read-only, no extension tool the user has not allowed, and context-file-free, even for persisted sessions. Only the per-chat unlock (`pi-web:chat-unlock`, never on a network-exposed server) lifts that. Legacy chats (the old shared `chat-workspace` cwd) keep their old policy. Upstream owns this policy in `lib/chat-workspace-policy.ts` (ADR-style single path — do not add a second one). test: `lib/chat-workspace-policy.test.mjs`. ([fork-chat-workspace](docs/agents/fork-chat-workspace.md))
- `instrumentation-node.ts` and `app/api/desktop/identity/route.ts` load no pi package before the first request is answered: the distro overlay (`initDistro()`, whose seeding reads the SDK) is imported through `import()` and still awaited, and the scheduler and the SDK cache warm-up start 3 s later (`startSdkBackgroundWork`). test: `lib/startup-graph.test.mjs`. ([fork-desktop](docs/agents/fork-desktop.md))
- The update check sends `GITHUB_TOKEN` / `GH_TOKEN` to `api.github.com` only, never to a mirror, and falls back to an anonymous request on 401; a rate limit is named in the error and still falls through to the redirect probe and the mirrors. test: `lib/app-updates.test.mjs`. ([fork-desktop](docs/agents/fork-desktop.md))
- Telemetry is off by default in LW and carries no free text, so no prompt or reply can be in it: `lib/telemetry/` imports no session, transcript or SDK code; a counter, an error class and a place are each one of the fixed lists in `lib/telemetry/allow-list.ts` (a new one is added there on purpose, and `allow-list.test.mjs` checks the lists cover what the app counts with); and the same filter (`toReportDay`) applies to what is recorded, to what a report file reads back and to the request body, the page's POST included. The page side posts nothing before the server says on. A report file from an older build is rewritten empty at startup (`clearTelemetryFromOlderBuilds()`, never in a test run or CI, and never over a file it could not read). Do not turn the default back on, do not keep a message, cause, stack, route or path in a record, and do not widen the module's imports without a review. test: `lib/telemetry/allow-list.test.mjs`, `lib/telemetry/lw-guarantees.test.mjs`, `lib/telemetry/store.test.mjs`, `lib/telemetry/uploader.test.mjs`, `lib/telemetry/client.test.mjs`, `app/api/telemetry/client/route.test.mjs`, `app/api/telemetry/settings/route.test.mjs`. ([fork-ui](docs/agents/fork-ui.md))

---

### Two kinds of branching — don't confuse them
- **Fork** (Fork button on user message): creates a new independent `.jsonl` file (`parentSession` header field). In the sidebar it is a row of its own beside its source, marked with the fork glyph; only subagent runs and side chats nest under a row, folded by default (`lib/sidebar-session-nodes.ts`, `lib/sidebar-subagent-expansion.ts`, #237).
- **In-session branch** (Continue button / BranchNavigator): calls `navigate_tree` within the same file. Multiple entries share the same `parentId`. Switching between them calls `/api/sessions/[id]/context?leafId=`.

### Upstream merge sentinels (not the same "fork" as session fork)
This repo directly forks `abcwyc/pi-agent-desktop`. The following sentinels were inherited from abcwyc's fork of `agegr/pi-web`; they protect that older maintenance boundary, not the target of LW rebases. `components/fork-extractions.test.mjs` guards the failure mode that a clean merge can still be wrong: code this fork *moved* to another file reappears at its origin, or a fork change is silently reverted. Git does not track cross-file moves, so neither shows up in `tsc`, eslint, or the upstream suite.

When one of those assertions fails, the default is to restore the behaviour, not to delete the assertion. A failure saying a marker is "absent from the origin but also from the extraction targets — it looks deleted, not moved" means the feature is probably gone: that is exactly how the project-picker filter box was found missing after a restyle had left every project past the 7-row cap unreachable. Risk levels live in `scripts/fork-ownership.json`; the reasoning is in `docs/ownership-boundaries.md`.

The third direction is `forbiddenMarkers` on a `FORK_FEATURES` entry: a region the *fork* deleted that upstream still ships. A clean merge re-adds it silently, so the entry asserts those strings stay absent from the file (the new-session branding header in `components/ChatWindow.tsx`, the sidebar header's theme toggle in `components/AppShell.tsx`, and the loopback-Host check in `app/api/open-in-explorer/route.ts`; the full list is the `forbiddenMarkers` entries in `components/fork-extractions.test.mjs`). A failure there means "put the removal back", never "drop the marker".

### Upstream merge decisions (standing rules)
Full per-merge reasoning (segments E, F, G, with what was adopted and what was declined) is in [merge-history.md](docs/merge-history.md). The rules that still bind a future merge:
- **Upstream owns SDK adaptation.** Exact system prompts go through `lib/exact-system-prompt.ts` (`before_agent_start`); the session list comes from `lib/session-list-scanner.ts`; MCP and Code mode run on ADR 0006's `builtin:*` extensions (`createMcpExtension()` is never passed as a bare inline factory) and `resolveActiveToolNames()` replaced `withExtensionTools()`. Do not re-add a second path for any of these.
- **Declined upstream UI stays declined**: the sidebar explorer and resizable session/explorer panes (`data-resize-handle="sidebar-sections"`), upstream's rewrites of `DirectoryPicker` and `SessionSearch` (the fork keeps and renders its own versions of both), `ChatMinimap`, `getSessionListIndices` windowing, the second mobile toolbar group, the topbar models/skills/settings quick-buttons, `ExtensionStatusBar` (the fork's `ExtensionStatusLine` replaces it). A merge that brings one back is re-introducing declined UI, not a test to satisfy.
- **Fork layers that must survive a merge**: `userHome()` routing instead of literal `homedir()`, models-config literal-key redaction, `resolveSessionReferences` in the send/queue paths, the monotonic request-id guards in `useAgentSession`, the project-tree sidebar with the full-height layout, desktop i18n and Settings sections.
- **`lib/startup-preferences.ts` stays deleted** (new-session model picks are session-scoped); `PUT /api/models/default` is the only writer of global defaults.
- **`package-lock.json` keeps the tauri plugin versions pinned to `src-tauri/Cargo.lock`**: restore HEAD's lock before `npm install --package-lock-only`, or the carets re-resolve and `scripts/release-workflows.test.mjs` fails.
- After a merge: `node scripts/upstream-css-baseline.mjs update <upstream-ref>` and `npm run drift`.

## Pi Session File Format

Location: `~/.pi/agent/sessions/<encoded-cwd>/<timestamp>_<uuid>.jsonl`

```jsonl
{"type":"session","version":3,"id":"<uuid>","timestamp":"...","cwd":"/path","parentSession":"/abs/path/to/parent.jsonl"}
{"type":"model_change","id":"<8hex>","parentId":null,"provider":"zenmux","modelId":"claude-sonnet-4-6","timestamp":"..."}
{"type":"message","id":"<8hex>","parentId":"<8hex>","message":{"role":"user","content":"..."}}
{"type":"message","id":"<8hex>","parentId":"<8hex>","message":{"role":"assistant","content":[...],...}}
{"type":"message","id":"<8hex>","parentId":"<8hex>","message":{"role":"toolResult","toolCallId":"...","content":[...]}}
{"type":"compaction","id":"<8hex>","parentId":"<8hex>","summary":"...","firstKeptEntryId":"<8hex>","tokensBefore":N}
{"type":"session_info","id":"...","parentId":"...","name":"user-defined name"}
```

`SessionContext.entryIds[]` parallels `messages[]`: each displayed message's `.jsonl` entry id, used for fork and navigate_tree.

## Styling: fork CSS lives only in `app/native-theme.css`

**UI consistency is mandatory (user requirement).** Every application menu, dropdown,
option picker and autocomplete popup must use the shared `.app-menu` surface and menu
tokens in `app/native-theme.css`. Form choices use `components/AppSelect.tsx`; do not
introduce raw `<select>` controls or OS-native application option menus. Preserve the
same palette, nested radii, inset, row spacing, selected/disabled states and focus
treatment in both themes. Use the existing design as the reference, consult the
sources in `docs/ui-menu-audit.md`, and inspect actual rendered states at desktop and
narrow widths before claiming visual consistency. System file/directory dialogs are
separate OS tasks. Run `node --test scripts/ui-menu-consistency.test.mjs` after menu work;
changes to shared choices also run `node e2e/option-controls.mjs`.

`app/globals.css` and `app/settings.css` are pi-web's and stay byte-identical to upstream — `scripts/upstream-css-baseline.test.mjs` fails on any edit. Put every fork rule in `app/native-theme.css` (imported last in `app/layout.tsx`); overrides of upstream rules that other theme rules must beat go in its "fork base layer" at the top. After an upstream merge run `node scripts/upstream-css-baseline.mjs update <upstream-ref>` (the sync workflow does). Layout of the theme file and the design intent to restore after a merge: `docs/native-theme.md`.

## CSS Variables (`app/globals.css`, re-tokened in `app/native-theme.css`)

```
--bg --bg-panel --bg-hover --bg-selected --border
--text --text-muted --text-dim
--accent --user-bg --tool-bg
--font-mono
```
