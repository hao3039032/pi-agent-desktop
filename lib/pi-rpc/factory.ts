/**
 * The session factory for the pi CLI RPC engine: builds the child process,
 * the CliAgentSessionCore and the real AgentSessionWrapper around it, the
 * way `startRpcSession()` builds the in-process engine (M1 scope: normal
 * project sessions; chats, subagent children and chat-only pins stay on the
 * in-process path until their milestones).
 *
 * File ownership: pi-web creates the session file (its id, cwd,
 * parentSession, pinned tool selection), then the child opens it with
 * `--session <path>` and appends the conversation. Both sides read fresh
 * from disk; pi-web appends only while no run is active.
 *
 * Tool selection maps onto spawn args with pi's relative syntax: the
 * defaults plus the pinned coding tools minus the remaining coding tools,
 * so extension and MCP tools the child registered stay available — the same
 * shape `resolveActiveToolNames()` produces for the in-process engine.
 *
 * Project trust needs no flag: pi-web and the CLI share `trust.json`, so
 * the child honours the decision the pi-web trust dialog saved.
 */

import { getAgentDir, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { AgentSessionWrapper } from "../rpc-manager";
import type { AgentRunOutcome, SessionEntry } from "../types";
import { getLatestModelChange, getLatestResponseModel } from "../session-reader";
import { appendSessionToolSelection, readSessionToolSelection, validateSessionToolSelection } from "../session-tool-selection";
import { sanitizeProjectCommandEnvironment } from "../project-command-env";
import { resolveShellTools } from "../powershell-settings";
import { PRESET_FULL } from "../tool-presets";
import { PiRpcClient } from "./client";
import { redactCliDiagnostic } from "./diagnostics";
import { CliAgentSessionCore, ensureSessionFile, initialCoreState } from "./core";
import type { AgentSessionLike } from "../pi-types";

export interface StartCliSessionOptions {
  /** pi-web's registry key (the URL session id), not the child's session id. */
  sessionId: string;
  /** Existing session file to resume; mutually exclusive with cwd. */
  sessionFile?: string;
  /** Working folder for a new session; required when sessionFile is absent. */
  cwd?: string;
  /** Parent session file recorded in a fork's header. */
  parentSession?: string;
  /** Pinned tool selection for a new session (built-in names only). */
  toolNames?: string[];
  /** Skip reading a persisted pin (the caller already resolved selection). */
  resolvedToolNames?: string[] | undefined;
  initialModel?: { provider: string; modelId: string };
  thinkingLevel?: string;
  /** Absolute path of the pi CLI executable. */
  executable: string;
  /** Overrides ~/.pi/agent for settings (tests pass a sandbox). */
  agentDir?: string;
  /**
   * Session storage directory for a NEW session (defaults to
   * ~/.pi/agent/sessions/<encoded-cwd>/). Tests pass a sandbox dir so their
   * sessions never enter the real store the session list reads.
   */
  sessionDir?: string;
  env?: NodeJS.ProcessEnv;
  onLog?: (line: string) => void;
  /** Completion notifications (startRpcSession wires notifySessionEvent). */
  onAgentRunComplete?: (sessionId: string, outcome: AgentRunOutcome, sessionName?: string | null) => void;
  /** A blocking extension dialog is waiting for the user (phone push). */
  onAttentionNeeded?: (sessionId: string, prompt: string, sessionName?: string | null) => void;
  /**
   * Registration hook for the live path (startRpcSession): when present the
   * factory hands the wrapper over instead of starting it itself —
   * registerRpcWrapper() owns wrapper.start().
   */
  registerWrapper?: (wrapper: AgentSessionWrapper, realSessionId: string) => void;
  /**
   * A chat-only pin (no tools, no extensions/skills/templates/themes, the
   * exact prompt from the session's context files). The factory writes the
   * prompt to a temp file and passes --system-prompt <path>.
   */
  chatOnlyExactPrompt?: string;
  /** Whether the wrapper should adopt the chat-only policy (no tools UI). */
  chatOnly?: boolean;
  /** A side chat: closed tool allow-list, first-prompt naming, no completion push. */
  sideChat?: boolean;
  /** A side chat is quiet like a subagent run, including its completion push. */
  suppressCompletionNotifications?: boolean;
  /**
   * A non-project chat: loads the chat policy extension
   * (assets/pi-web-chat.mjs) with this scope. `filesEnabled` mirrors the
   * loopback-only rule that gates named-file reads and Downloads saving.
   */
  chatWorkspace?: { folder: boolean; unlocked: boolean; filesEnabled: boolean; systemPrompt: string };
}

export interface StartedCliSession {
  core: CliAgentSessionCore;
  wrapper: AgentSessionWrapper;
  realSessionId: string;
  sessionFile: string;
}

/** App-shell vars that repoint the SDK's module resolution at the packaged app. */
const STRIP_ENV_KEYS = ["PI_PACKAGE_DIR", "PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT", "JITI_ALIAS"];

/**
 * How long child UI raised during startup may wait for the wrapper's relay
 * (a `session_start` confirm, a startup notify/status). The handshake, the
 * bridge commands and the wrapper's construction are all local work, so this
 * is generous; when it expires the dialog is CANCELLED, never approved.
 */
const STARTUP_UI_WINDOW_MS = 60_000;

/**
 * The bridge extension shipped next to the server code. The server root is
 * the process cwd in both dev and the desktop layout; an env override keeps
 * unusual embeds workable.
 */
export function resolveBridgeExtensionPath(): string {
  return resolveAssetPath("pi-web-bridge.mjs");
}

/** The artifacts guide extension (assets/pi-web-artifacts.mjs), same layout rules as the bridge. */
export function resolveArtifactsExtensionPath(): string {
  return resolveAssetPath("pi-web-artifacts.mjs");
}

/** The file-changes capture extension (assets/pi-web-file-changes.mjs), same layout rules as the bridge. */
export function resolveFileChangesExtensionPath(): string {
  return resolveAssetPath("pi-web-file-changes.mjs");
}

/** A shipped extension asset next to the server code (bridge, chat policy). */
function resolveAssetPath(file: string): string {
  if (process.env.PI_WEB_BRIDGE_EXTENSION && file === "pi-web-bridge.mjs") {
    return process.env.PI_WEB_BRIDGE_EXTENSION;
  }
  const candidates = [
    join(process.cwd(), "lib", "pi-rpc", "assets", file),
    join(process.cwd(), "resources", "server", "lib", "pi-rpc", "assets", file),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `pi-web extension asset not found: ${file} (looked at ${candidates.join(", ")})`,
  );
}

export function buildCliEnv(base: Partial<NodeJS.ProcessEnv> = {}): NodeJS.ProcessEnv {
  // The child inherits the host environment (PATH, TEMP, credentials, the
  // documented PI_* overrides): the sanitizer then strips what must not
  // reach it — the host runtime variables that lib/project-command-env.ts
  // strips from `!` commands (PORT, NODE_ENV, NEXT_*, PI_WEB_PASSWORD — the
  // web password guards this server and no project command needs it) and
  // the app-shell vars that repoint the SDK at the packaged app. The
  // agent-bin PATH prepend is host-side only and stays out.
  const env = sanitizeProjectCommandEnvironment({ ...process.env, ...base });
  for (const key of STRIP_ENV_KEYS) delete env[key];
  return env;
}

/** The coding tool domain, mirroring rpc-manager's CODING_TOOL_NAMES. */
const CODING_TOOL_NAMES = [...PRESET_FULL, "powershell"];
const CODING_TOOL_SET = new Set(CODING_TOOL_NAMES);

/**
 * pi's relative tool syntax for a pinned selection: defaults, plus the
 * selected coding tools, minus the rest of the coding domain. Extension and
 * MCP tools keep whatever the child's defaults gave them.
 *
 * `defaultTools` is the settings.json list the shell mapping reads (the
 * powershell switch maps a selected `bash` onto `powershell`), mirroring
 * resolveActiveToolNames() on the in-process engine. Every coding tool —
 * bash AND powershell — gets an explicit +/- so an unselected shell can never
 * survive through the child's defaults.
 */
export function buildToolArgs(selection: readonly string[], defaultTools?: readonly string[]): string[] {
  return ["--tools", buildToolEntries(selection, defaultTools).join(",")];
}

/**
 * A side chat's closed tool allow-list. Plain names REPLACE pi's entire
 * selection (including extension/custom tools), unlike the relative +/-
 * syntax used for normal projects. MCP is separately disabled at spawn, so
 * neither direct nor codemode calls can reach it; no codemode/tool_search or
 * subagent control tools are listed. An empty list means no tools, not pi's
 * default loadout; the caller keeps chat-only side chats on --no-tools.
 */
export function buildSideChatToolArgs(selection: readonly string[], defaultTools?: readonly string[]): string[] {
  return ["--tools", resolveSpawnToolNames(selection, defaultTools).join(",")];
}

/** The selection after the shell mapping — what the child actually runs. */
export function resolveSpawnToolNames(selection: readonly string[], defaultTools?: readonly string[]): string[] {
  return buildToolEntries(selection, defaultTools)
    .filter((entry) => entry.startsWith("+"))
    .map((entry) => entry.slice(1));
}

function buildToolEntries(selection: readonly string[], defaultTools?: readonly string[]): string[] {
  const selected = new Set(
    resolveShellTools(
      selection.filter((name) => CODING_TOOL_SET.has(name)),
      defaultTools,
    ),
  );
  // An empty selection (chat-only) is rejected by startCliRpcSession before
  // this point; M3 maps it onto --no-tools (which also drops extension tools,
  // unlike --no-builtin-tools).
  return CODING_TOOL_NAMES.map((name) => (selected.has(name) ? `+${name}` : `-${name}`));
}

/**
 * The pi CLI executable the session engine spawns: PI_CLI_BIN (dev/tests,
 * highest precedence), the packaged resources location, then PATH.
 */
export function resolvePiExecutable(): string {
  if (process.env.PI_CLI_BIN && existsSync(process.env.PI_CLI_BIN)) return process.env.PI_CLI_BIN;
  const exeName = process.platform === "win32" ? "pi.exe" : "pi";
  const packaged = [
    join(process.cwd(), "resources", "pi", exeName),
    join(process.cwd(), "pi", exeName),
    // The desktop server runs with cwd = <resources>/server; pi ships beside it.
    join(process.cwd(), "..", "pi", exeName),
  ].find((candidate) => existsSync(candidate));
  if (packaged) return packaged;
  return "pi"; // resolved from PATH by the spawn itself
}

/** The coding tools a chat spawns with: file tools for a folder chat, read alone for legacy, everything when unlocked. */
function chatSpawnToolNames(chat: { folder: boolean; unlocked: boolean }): string[] {
  if (chat.unlocked) return [...PRESET_FULL, "powershell"];
  if (chat.folder) return ["read", "write", "edit", "grep", "find", "ls"];
  return ["read"];
}

/**
 * A private per-session dir (0700) holding the --system-prompt file (0600):
 * the prompt carries the project's context files, so it must not sit in the
 * shared tmp under a predictable name. The core deletes the dir on dispose —
 * pi reads --system-prompt once at startup, so disposal timing is safe.
 */
function createExactPromptFile(prompt: string): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-prompt-"));
  const file = join(dir, "system-prompt.txt");
  writeFileSync(file, prompt, { encoding: "utf8", mode: 0o600 });
  return {
    path: file,
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best effort: a held handle leaves the file behind harmlessly.
      }
    },
  };
}

export async function startCliRpcSession(options: StartCliSessionOptions): Promise<StartedCliSession> {
  const { executable } = options;
  if (!executable) throw new Error("startCliRpcSession: executable is required");
  const requestedToolNames = options.toolNames === undefined
    ? undefined
    : validateSessionToolSelection(options.toolNames);

  // 1. The session file: pi-web owns header and custom entries.
  let manager: SessionManager;
  if (options.sessionFile) {
    manager = SessionManager.open(options.sessionFile, options.sessionDir);
  } else {
    if (!options.cwd) throw new Error("startCliRpcSession: cwd is required for a new session");
    manager = SessionManager.create(
      options.cwd,
      options.sessionDir,
      options.parentSession ? { parentSession: options.parentSession } : undefined,
    );
  }
  const entries = manager.getEntries() as unknown as SessionEntry[];
  const persistedToolNames = readSessionToolSelection(entries);
  const requested = options.resolvedToolNames !== undefined ? options.resolvedToolNames : requestedToolNames;
  const selection = persistedToolNames ?? requested;
  // An empty selection is the chat-only pin; it needs the exact prompt. A
  // rejected start must not touch the disk, so the validation stays here.
  if (selection !== undefined && selection.length === 0 && !options.chatOnlyExactPrompt) {
    throw new Error("An empty tool pin needs the exact prompt (chat-only sessions)");
  }
  if (persistedToolNames === undefined && requested !== undefined) {
    // A pinned selection arriving for an unpinned session is persisted
    // before the child opens the file, exactly like startRpcSession.
    appendSessionToolSelection(manager, requested);
  }
  return startCliRpcSessionFromManager(manager, options, selection);
}

/**
 * The spawn half for callers that already own the session manager
 * (startRpcSession routes project sessions here after its own policy work).
 * `selection` is the effective pinned selection (persisted pin wins).
 */
export async function startCliRpcSessionFromManager(
  manager: SessionManager,
  options: StartCliSessionOptions,
  selection: string[] | undefined,
): Promise<StartedCliSession> {
  const { executable } = options;
  if (!executable) throw new Error("startCliRpcSession: executable is required");
  const sessionFile = ensureSessionFile(manager);
  const sessionCwd = manager.getCwd();
  const promptCleanups: Array<() => void> = [];

  // 2. Spawn args.
  const args: string[] = ["--session", sessionFile];
  // Keep the child's own session storage (/new, /branch, fork targets) on the
  // same dir pi-web chose — otherwise the child reverts to the global store.
  if (options.sessionDir) args.push("--session-dir", options.sessionDir);
  if (options.chatOnlyExactPrompt !== undefined) {
    // The chat-only pin mirrors CHAT_ONLY_RESOURCE_LOADER_OPTIONS: no tools,
    // no discoverable resources, and the exact prompt (built from the
    // session's context files) replaces pi's own — so context files must not
    // be added a second time. The bridge and the artifacts guide stay
    // loaded: navigate/reload remain live and the artifacts switch keeps its
    // per-run semantics (an explicit --extension loads under --no-extensions).
    const promptFile = createExactPromptFile(options.chatOnlyExactPrompt);
    promptCleanups.push(promptFile.cleanup);
    args.push(
      "--no-tools",
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-context-files",
      "--system-prompt", promptFile.path,
    );
  }
  if (options.chatWorkspace) {
    const chat = options.chatWorkspace;
    // The chat policy extension carries the tool guards, grants and the
    // save_to_downloads tool; no context files may leak into a chat's prompt
    // (the chat preamble replaces pi's system prompt).
    const promptFile = createExactPromptFile(chat.systemPrompt);
    promptCleanups.push(promptFile.cleanup);
    args.push(
      "--no-context-files",
      "--system-prompt", promptFile.path,
      "--extension", resolveAssetPath("pi-web-chat.mjs"),
    );
    // Delegation tools hand work to agents that carry their own tools — a
    // chat's limits would not reach them; pi-web spawns them off.
    if (!chat.unlocked) {
      args.push("--exclude-tools", ["Agent", "get_subagent_result", "steer_subagent"].join(","));
    }
  }
  // The bridge owns tree navigation and reload inside the child; without it
  // the wrapper's navigate_tree would send literal command text to the model.
  args.push("--extension", resolveBridgeExtensionPath());
  // The artifacts guide is its own asset, loaded exactly where the bridge
  // used to carry it — every session kind that loads the bridge (normal,
  // chat-only pin, chat workspace) keeps the same artifacts switch behavior:
  // per-run, default-on, off, driven by Pi Web's own settings file. A
  // chat-only pin passes --no-extensions, but an explicit --extension loads
  // anyway, which is how the bridge itself stays live there.
  args.push("--extension", resolveArtifactsExtensionPath());
  // The file-changes capture must see every tool call of every session kind
  // from inside the child: its preimage is read in `tool_call`, before the
  // tool runs, which no host-side notification can do. An explicit
  // --extension also loads under the chat-only pin's --no-extensions.
  args.push("--extension", resolveFileChangesExtensionPath());
  // The shell mapping reads the same settings.json the in-process engine
  // reads (resolveActiveToolNames), so a pinned `bash` follows the powershell
  // switch instead of enabling both shells.
  const settings = SettingsManager.create(sessionCwd, options.agentDir ?? getAgentDir());
  // A chat-only pin has NO tools active; otherwise the shell-mapped selection.
  const spawnToolNames = options.chatOnlyExactPrompt !== undefined
    ? []
    : options.chatWorkspace
    ? chatSpawnToolNames(options.chatWorkspace)
    : selection === undefined
      ? undefined
      : resolveSpawnToolNames(selection, settings.getDefaultTools());
  if (selection !== undefined && options.chatOnlyExactPrompt === undefined && !options.chatWorkspace) {
    args.push(...(options.sideChat
      ? buildSideChatToolArgs(selection, settings.getDefaultTools())
      : buildToolArgs(selection, settings.getDefaultTools())));
  }
  if (options.sideChat) {
    // --tools alone never removes MCP (direct or codemode-reachable), and the
    // registry-level closed list keeps extension/custom/subagent tools out.
    args.push("--no-mcp");
  }
  if (options.chatWorkspace && !options.chatWorkspace.unlocked) {
    // The file tools (a folder chat) or read alone (legacy) replace the
    // coding domain; the chat extension filters everything else per run.
    args.push(...buildToolArgs(chatSpawnToolNames(options.chatWorkspace), settings.getDefaultTools()));
  }
  if (options.thinkingLevel) args.push("--thinking", options.thinkingLevel);

  // Session binding for bridge requests, generated before the child spawns so
  // the same nonce reaches the environment AND the core: the child's bridge
  // extension echoes it in every reply, so an ordinary notify (or a same-named
  // command another extension registered) can never be mistaken for a result.
  const bridgeNonce = randomUUID();

  const log = (line: string) => {
    const safe = redactCliDiagnostic(line, { ...process.env, ...options.env });
    if (options.onLog) options.onLog(safe);
    else console.error(`[pi-rpc ${options.sessionId}] ${safe}`);
  };
  let offProcessExit: (() => void) | undefined;
  const client = new PiRpcClient(executable, {
    args,
    cwd: sessionCwd,
    env: buildCliEnv({
      PI_WEB_BRIDGE_NONCE: bridgeNonce,
      ...(options.chatWorkspace
        ? ({
            PI_WEB_CHAT_MODE: options.chatWorkspace.unlocked ? "unlocked" : options.chatWorkspace.folder ? "folder" : "legacy",
            ...(options.chatWorkspace.filesEnabled ? { PI_WEB_CHAT_FILES: "1" } : {}),
          } as Record<string, string>)
        : {}),
      ...(options.agentDir ? ({ PI_CODING_AGENT_DIR: options.agentDir } as Record<string, string>) : {}),
      ...(options.env ?? {}),
    } as NodeJS.ProcessEnv),
    onLog: log,
    onExit: (code) => {
      log(`child pid ${client.pid ?? "?"} exited (code ${code ?? "?"}, signal ${client.terminationSignal ?? "none"})`);
    },
  });

  // The child raises extension UI while it boots — `session_start` runs before
  // our first stdin line is honoured, so a startup confirm/notify can arrive
  // before the get_state handshake answers, and long before the wrapper (whose
  // relay answers it) exists. Hold it: same id, bounded, replayed in arrival
  // order once attachUiRelay registers the handlers. Without the window such a
  // dialog would be cancelled on the spot and the user's own approval lost.
  client.beginUiAttachWindow({ timeoutMs: STARTUP_UI_WINDOW_MS });

  try {
    // 3. Handshake; the child must have adopted OUR session file.
    const state = await client.command<{ sessionId?: string; sessionFile?: string }>("get_state", {}, 90_000);
    const header = manager.getHeader();
    if (state.sessionId && header?.id && state.sessionId !== header.id) {
      throw new Error(
        `pi child opened session ${state.sessionId} instead of ${header.id}; refusing to run a stray session`,
      );
    }

    // Session binding for bridge requests: the nonce generated before the
    // spawn (PI_WEB_BRIDGE_NONCE) also authenticates the core's requests.
    const bridgeExtensionPath = resolveBridgeExtensionPath();

    const core = new CliAgentSessionCore({
      client,
      initialState: initialCoreState(state),
      sessionFile,
      cwd: sessionCwd,
      ...(options.sessionDir ? { sessionDir: options.sessionDir } : {}),
      // Post-mapping names: the picker must show the shell the child actually
      // runs (bash → powershell under the switch), and the coding domain
      // includes powershell so both shells are listed.
      spawnToolNames,
      knownToolNames: CODING_TOOL_NAMES,
      bridgeExtensionPath,
      bridgeNonce,
      ...(options.agentDir ? { agentDir: options.agentDir } : {}),
      onDispose: () => {
        offProcessExit?.();
        for (const cleanup of promptCleanups) cleanup();
      },
    });
    await core.refreshState();
    await core.refreshCommands();
    // The bridge is load-bearing (navigate/reload go through it); a missing
    // command — or one a different extension registered under the same name —
    // means the bridge did not load, and the literal command text would reach
    // the model. Fail the session instead.
    if (!core.hasBridgeCommand("pi-web:navigate")) {
      throw new Error("pi-web bridge extension did not register its commands; refusing to start the session");
    }
    // Tool operations: "unsupported" (older asset) degrades to restart-based
    // switching with the spawn-time list; a protocol failure is logged loudly
    // and makes every later tools read fail with the stored error instead of
    // silently standing in a static list.
    let liveTools = false;
    try {
      await core.refreshTools();
      liveTools = core.supportsLiveToolSwitch();
    } catch (error) {
      options.onLog?.(
        `[pi-rpc] bridge tool operations FAILED (${error instanceof Error ? error.message : String(error)}); `
          + "tool reads will error until it recovers — this is a protocol fault, not a degraded mode",
      );
    }

    // 4. Restore the saved model unless the child already runs it. pi-web's
    // in-process engine only restores a model the user can authenticate; the
    // child stays on its default when set_model fails, which mirrors that.
    const savedModel = getLatestModelChange(manager.getEntries() as unknown as SessionEntry[])
      ?? getLatestResponseModel(manager.getEntries() as unknown as SessionEntry[]);
    const wanted = savedModel ?? (options.initialModel ?? null);
    if (wanted) {
      const current = core.model;
      if (!current || current.provider !== wanted.provider || current.id !== wanted.modelId) {
        await applyModel(core, wanted.provider, wanted.modelId, options.onLog);
      }
    }

    // 5. The wrapper over the RPC core, with the UI relay wired in.
    // M1 bridge: the wrapper consumes AgentSessionLike; the core satisfies
    // it structurally (every member it reads is implemented). The assertion
    // collapses when the wrapper's consumption narrows in M2.
    const wrapper = new AgentSessionWrapper(core as unknown as AgentSessionLike, {
      // Live tool switching needs the bridge's tool operations AND a session
      // whose tool set is the user's to change (chats keep their spawn-time set).
      noLiveToolSwitch: !liveTools
        || options.chatOnly === true
        || options.chatOnlyExactPrompt !== undefined
        || options.chatWorkspace !== undefined
        || options.sideChat === true,
      ...(options.chatOnly ? { chatOnly: true } : {}),
      ...(options.sideChat
        ? { sideChat: true, suppressCompletionNotifications: options.suppressCompletionNotifications === true }
        : {}),
      ...(options.chatWorkspace
        ? { chatWorkspace: true, chatFolder: options.chatWorkspace.folder, chatUnlocked: options.chatWorkspace.unlocked }
        : {}),
      ...(options.chatOnlyExactPrompt !== undefined
        ? { exactSystemPrompt: () => options.chatOnlyExactPrompt! }
        : {}),
      ...(options.onAgentRunComplete ? { onAgentRunComplete: options.onAgentRunComplete } : {}),
      ...(options.onAttentionNeeded ? { onAttentionNeeded: options.onAttentionNeeded } : {}),
      terminateProcess: async () => {
        client.kill();
        await core.waitForChildExit();
      },
    });
    core.attachUiRelay({
      relayExternalUiRequest: (request) => wrapper.relayExternalUiRequest(request as never),
      relayExternalUiEvent: (event) => wrapper.relayExternalUiEvent(event as never),
    });
    // The relay owns every child-UI method now: close the window (anything left
    // never found a handler and is cancelled) so later UI relays immediately.
    client.endUiAttachWindow();
    if (options.registerWrapper) {
      // The live path (startRpcSession) owns start() through registerRpcWrapper.
      options.registerWrapper(wrapper, core.sessionId);
    } else {
      wrapper.start();
    }

    offProcessExit = client.onProcessExit((code) => wrapper.handleProcessExit(code, client.terminationSignal));
    // onProcessExit calls synchronously if death raced registration.
    if (client.hasExited) {
      offProcessExit();
      throw new Error("pi process exited while attaching the session wrapper");
    }

    return {
      core,
      wrapper,
      realSessionId: core.sessionId,
      sessionFile,
    };
  } catch (error) {
    // Also clears any startup UI the window is still holding.
    await client.close().catch(() => {});
    for (const cleanup of promptCleanups) cleanup();
    throw error;
  }
}

async function applyModel(
  core: CliAgentSessionCore,
  provider: string,
  modelId: string,
  onLog?: (line: string) => void,
): Promise<void> {
  try {
    let model = core.modelRuntime.getModel(provider, modelId);
    if (!model) {
      await core.modelRuntime.refresh({ allowNetwork: false });
      model = core.modelRuntime.getModel(provider, modelId);
    }
    if (!model) {
      onLog?.(`[pi-rpc] saved model ${provider}/${modelId} is not configured; keeping the child's default`);
      return;
    }
    await core.setModel(model);
  } catch (error) {
    onLog?.(`[pi-rpc] restoring model ${provider}/${modelId} failed: ${error instanceof Error ? error.message : String(error)}; keeping the child's default`);
  }
}

/** Convenience for tests and the future M2 wiring: agentDir resolution. */
export function defaultAgentDir(): string {
  return getAgentDir();
}
