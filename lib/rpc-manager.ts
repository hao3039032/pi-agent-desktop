import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import { createAgentSessionServices, getAgentDir, SessionManager, SettingsManager, Theme, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { AgentSessionServices } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager as TuiKeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { randomUUID } from "crypto";
import { existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { isDeepStrictEqual } from "util";
import { validateAgentImages } from "./image-attachments";
import { resolvePiExecutable, startCliRpcSessionFromManager } from "./pi-rpc/factory";
import { extractActiveSystemPrompt } from "./system-prompt-snapshot";
import { userImageDisplayText, userMessageImageCount } from "./user-image-display";
import { withSessionWriterLock } from "./session-writer-lock";
import { cwdMissingError } from "./missing-cwd";
import { createProjectCommandBashOperations } from "./project-command-env";
import { createAppModelRuntime } from "./app-model-runtime";
import { recordUsage } from "./telemetry/store";
import { invalidateModelsCache } from "./models-cache";
import { invalidateModelRuntimeWithExtensions } from "./model-runtime";
import { findDeferredModel } from "./deferred-provider-models";
import { isBlockingExtensionUiRequest } from "./extension-ui-queue";
import {
  cacheSessionPath,
  getLatestModelChange,
  getLatestResponseModel,
  getSessionListVersion,
  invalidateSessionListCache,
  invalidateSessionManagerCache,
  invalidateSessionPathCache,
  readLatestSessionEntryId,
} from "./session-reader";
import { computeLiveSessionTotalActiveMs } from "./session-timing";
import { getProjectTrustStatus, projectTrustReloadOptions } from "./project-trust";
import { notifySessionEvent } from "./web-push";
import type { AgentRunOutcome, AgentTaskSnapshot } from "./types";
export type { AgentRunOutcome, AgentTaskSnapshot } from "./types";
import { isVerboseLogging } from "../bin/pi-web-options.js";
import { hasActiveSessionLivenessProvider } from "./session-liveness";
import type { AgentSession, SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import { IDLE_SESSION_CAP_GRACE_MS, selectIdleSessionsToEvict, type IdleSessionCandidate, type IdleSessionCapLimits } from "./idle-session-cap";
import { PRODUCT_NAME } from "./branding";
import type { AgentSessionLike, ExtensionUiContextLike, NavigateTreeOptions, ToolInfo } from "./pi-types";
import type {
  CacheWarmingInfo,
  ExtensionUiRequest,
  ExtensionUiResponse,
  ExtensionWidgetItem,
  RoutedModelInfo,
  SessionEntry,
  SessionInfo,
  SessionMessageEntry,
  SubagentSessionStatus,
} from "./types";
import { getUsageCostBreakdown } from "./usage-breakdown";
import {
  createSessionReplacementActions,
  UNSAVED_SESSION_FORK_ERROR,
  writeForkedSession,
  type ExtensionCommandContextActionsLike,
} from "./session-replacement";
import { extensionUiTheme } from "./extension-ui-theme";
import { createHeadlessCustomUiTui, DEFAULT_CUSTOM_UI_COLUMNS, type HeadlessCustomUiTui } from "./custom-ui-terminal";
import { readSubagentRun, readSubagentSessionResources, settleOrphanedSubagentStatus, SUBAGENT_CONTROL_TOOL_NAMES } from "./subagents";
import type { SubagentEventBus, SubagentRpcTransport } from "./pi-subagents-rpc";
import { createBridgeSubagentTransport, createEventBusSubagentTransport } from "./pi-subagents-rpc";
import { loadResultHasPiSubagentsExtension } from "./subagent-extension";
import { hasUnsettledSubagentRun } from "./subagent-runtime";
import {
  hasSideMetadata,
  readSideRelation,
  sideToolNames,
} from "./side-session";
import { SIDE_SESSION_NAME, sideChatNameFrom } from "./session-family";
import { generateSessionTitle, generateSessionTitleFromTranscript, type GeneratedSessionTitle } from "./session-title";
import { isAutoTitleEnabled } from "./session-title-settings";
import { resolveShellTools } from "./powershell-settings";
import { contextFilesSystemPrompt } from "./chat-only";
import type { McpHost } from "./mcp-host";
import type { DebugMcpHost, DebugSessionLifecycle, DebugWrapperSnapshot } from "./debug-types";
import { mcpPromptPreparation, type McpCommandCandidate } from "./mcp-command";
import { isNestedToolExecutionEvent } from "./agent-event-wire";
import { AgentEventLog, type LoggedAgentEvent } from "./agent-event-log";
import type { AgentRunStateFields } from "./agent-run-state";
import { collectStartupIssues, extensionErrorMessage, limitStartupNotices, type StartupIssue } from "./startup-issues";
import { anyNoticeShown, collectLiveAssistantNotices, filterTranscriptNotices, readNoticeSettings, withSessionPrices } from "./transcript-notices-server";
import {
  appendClearedSessionToolSelection,
  appendSessionToolSelection,
  readSessionToolSelection,
  validateSessionToolSelection,
} from "./session-tool-selection";
import {
  createChatFolder,
  ensureChatCwd,
  isChatFolderPath,
  isChatRootPath,
  isChatWorkspacePath,
} from "./chat-workspace";
import { appendChatUnlock, readChatUnlocked } from "./chat-unlock";
import type { ScheduledRunMarkerData } from "./scheduled-run-marker";
import { saveAttachedFilesToFolder } from "./chat-attachment-files";
import { splitAttachedFiles } from "./chat-attachments";
import { deriveSessionPolicy, type SessionPolicy } from "./session-policy";
import { readChatSettings } from "./chat-settings";
import { isNetworkExposedServer } from "./chat-file-access";
import {
  CHAT_FOLDER_TOOL_NAMES,
  CHAT_READ_TOOL_NAME,
  chatBlockedToolNames,
  chatWorkspacePrompt,
  isChatToolAllowed,
} from "./chat-workspace-policy";
import { ComposerQueue } from "./composer-queue";
import type { PendingComposerMessage } from "./composer-queue-types";

// ============================================================================
// Types
// ============================================================================

export interface AgentEvent {
  type: string;
  [key: string]: unknown;
}

/** `seq` is the event's number in the session's event log; replayed held requests have none. */
type EventListener = (event: AgentEvent, seq?: number) => void;
/** `sessionName`: the caller's copy of the title; omitted, the push looks it up. */
type AgentRunCompleteListener = (sessionId: string, outcome: AgentRunOutcome, sessionName?: string | null) => void;
/** A blocking extension dialog (select / confirm / input / editor / custom) is waiting for the user. */
type AttentionNeededListener = (sessionId: string, prompt: string, sessionName?: string | null) => void;

// How recent runs ended, kept past the wrapper: the idle timeout destroys a
// wrapper 10 minutes after its run, and the Tasks page is often read later than
// that (from a phone). Process-wide, so a server restart forgets them.
type RecentRunOutcome = NonNullable<AgentTaskSnapshot["lastRun"]>;
const RECENT_RUN_OUTCOME_LIMIT = 200;
const RECENT_RUN_OUTCOMES_KEY = Symbol.for("pi-web:recent-run-outcomes");

function recentRunOutcomes(): Map<string, RecentRunOutcome> {
  const store = globalThis as unknown as Record<symbol, Map<string, RecentRunOutcome> | undefined>;
  return store[RECENT_RUN_OUTCOMES_KEY] ??= new Map();
}

function recordRecentRunOutcome(sessionId: string, run: RecentRunOutcome): void {
  const outcomes = recentRunOutcomes();
  outcomes.delete(sessionId);
  outcomes.set(sessionId, run);
  while (outcomes.size > RECENT_RUN_OUTCOME_LIMIT) {
    outcomes.delete(outcomes.keys().next().value as string);
  }
}

export function resetRecentRunOutcomesForTests(): void {
  recentRunOutcomes().clear();
}

const BLOCKING_UI_METHODS = new Set<string>(["select", "confirm", "input", "editor", "custom"]);

function agentRunOutcome(event: AgentEvent): AgentRunOutcome {
  const messages = Array.isArray(event.messages) ? event.messages as Array<Record<string, unknown>> : [];
  const last = [...messages].reverse().find((message) => message?.role === "assistant");
  if (last?.stopReason === "aborted") return { status: "aborted" };
  if (last?.stopReason === "error") {
    return { status: "failed", error: typeof last.errorMessage === "string" ? last.errorMessage : "" };
  }
  return { status: "done" };
}

/**
 * A prompt parked while a manual compaction runs. pi's SDK refuses prompts then
 * ("Cannot submit a prompt while compaction is in progress"), so the wrapper
 * holds the submission and flushes it FIFO at compaction end, as pi's TUI
 * `compactionQueuedMessages` does (interactive-mode.js).
 */
type ParkedPrompt = {
  message: string;
  images?: Array<{ type: "image"; data: string; mimeType: string }>;
  /** The composer's steer / followUp; undefined: sent as a fresh prompt, parked as steer (the TUI's Enter). */
  streamingBehavior?: "steer" | "followUp";
  /** Settles the admission's `pendingPromptCount` (idempotent): on delivery, recall, Stop or a failed send. */
  settle: () => void;
  /** A flush is waiting for its admission; it stays a queue row (Recall, Stop) until then. */
  delivering?: boolean;
  /** A failed Stop protected this unsent item; only Recall or a successful Stop takes it back. */
  recallOnly?: boolean;
};

/** What Recall and Stop hand back to the composer: the texts by queue, and the parked prompts' images. */
type RecalledPrompts = {
  steering: string[];
  followUp: string[];
  images?: Array<{ data: string; mimeType: string }>;
};

type PendingUiResponse = {
  resolve: (response: ExtensionUiResponse) => void;
  cancel: () => void;
};

type CustomUiComponent = {
  render: (width: number) => string[];
  handleInput?: (data: string) => void;
  dispose?: () => void;
  invalidate?: () => void;
};

type ExtensionWidgetComponent = {
  render: (width: number) => unknown;
  dispose?: () => void;
};

type ExtensionWidgetFactory = (tui: HeadlessCustomUiTui, theme: Theme) => unknown;

type ActiveExtensionWidget = {
  key: string;
  component: ExtensionWidgetComponent;
  placement: "aboveEditor" | "belowEditor";
  generation: number;
  clearEmitted: boolean;
  rendered: boolean;
};

type ActiveCustomUi = {
  component: CustomUiComponent;
  width: number;
  resolve: (value: unknown) => void;
  settled: boolean;
};

const MAX_TIMER_MS = 2 ** 31 - 1;

type ExtensionUiRequestBody = Record<string, unknown> & {
  method: ExtensionUiRequest["method"];
  timeout?: number;
  expiresAt?: number;
};


// `debugSnapshot` is optional: a host built before a hot reload lacks it.
type WrapperMcpHost = Pick<McpHost, "prepareForPrompt" | "dispose"> & Partial<Pick<McpHost, "debugSnapshot">>;

type AgentSessionWrapperOptions = {
  exactSystemPrompt?: () => string;
  chatOnly?: boolean;
  /** A non-project chat. Chats reject tool commands, and shell commands unless unlocked. */
  chatWorkspace?: boolean;
  /** The chat owns a folder: its file tools work inside it (a legacy chat has none). */
  chatFolder?: boolean;
  /** The user let this chat use their computer. */
  chatUnlocked?: boolean;
  /**
   * The pi CLI engine has no in-memory tool switch (pi 1.4.0): selection is
   * spawn-time, changes respawn the child, and pi restores a branch's
   * loadout from its transcript on navigate/reload. With this flag the
   * wrapper skips the live re-pin instead of failing the flow.
   */
  noLiveToolSwitch?: boolean;
  onAgentRunComplete?: AgentRunCompleteListener;
  onAttentionNeeded?: AttentionNeededListener;
  /** CLI-only, targets exactly this wrapper's child, never a replacement. */
  terminateProcess?: () => Promise<void>;
  suppressCompletionNotifications?: boolean;
  /** Connects the session's MCP servers before a prompt starts a run, and lets go of them when it closes (lib/mcp-host.ts). */
  mcpHost?: WrapperMcpHost;
  /**
   * The session's extension event bus, created and kept by `startRpcSession()`
   * so the restricted subagents API can speak the pi-subagents package's
   * public event-bus RPC (lib/pi-subagents-rpc.ts). Only normal project
   * sessions get one; chats and subagent children never do.
   */
  subagentsEventBus?: SubagentEventBus;
  /** A side chat (ADR 0007): fewer tools, and the first prompt names it. */
  sideChat?: boolean;
  /**
   * The notices of what went wrong as the session started (lib/startup-issues.ts), told to every
   * stream it opens. Left out (a subagent, a side chat), the wrapper keeps none: its parent's page said them.
   */
  startupIssues?: readonly StartupIssue[];
  /**
   * Runs once session_start has run, as the last step of the first binding: what waits for the
   * binding (prompts, get_commands, get_state) sees what it did. Handles its own errors.
   */
  afterSessionStart?: () => Promise<void>;
  /** The deferred model (#1240) and level afterSessionStart switches to; see pendingStartupModel(). */
  deferredStartupModel?: StartupModelTarget;
};

type StartupModelTarget = { provider: string; id: string; thinkingLevel?: string };

/** An extension's dialog on a wrapper already disposed, which no page can answer. */
function closedSessionUiError(): Error {
  return new Error("The session has closed; no dialog can be shown");
}

/** Startup notices kept for later streams: the loader's (capped), the model, then session_start errors. */
const STARTUP_NOTICE_LIMIT = 20;

/**
 * Chat only loads no extensions, so a provider one registers is missing from its runtime (#804).
 * Said instead of "Model not found", or pi's "No API key found" for a session left without a model.
 */
function chatOnlyExtensionModelError(provider: string, modelId: string): Error {
  return new Error(
    `${provider}/${modelId} is provided by an extension, and Chat only loads no extensions. Choose another model or tool preset.`,
  );
}

export const MCP_WAIT_STOPPED_MESSAGE = "Stopped while MCP servers were connecting; the message was not sent.";

const IDLE_RESET_EVENT_TYPES = new Set([
  "agent_end",
  "agent_settled",
  "compaction_end",
  // Retry backoffs can wait minutes between events; each schedule/attempt
  // resets the idle timer so a mid-retry wrapper is never disposed.
  "auto_retry_start",
  "auto_retry_end",
  "summarization_retry_scheduled",
  "summarization_retry_attempt_start",
]);

const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Which push a finished run earns. A run the user stopped needs no message on
 * their phone; a failure and a completion say different things.
 */
function pushRunOutcome(sessionId: string, outcome: AgentRunOutcome, sessionName?: string | null): void {
  if (outcome.status === "aborted") return;
  const push = outcome.status === "failed"
    ? notifySessionEvent(sessionId, { kind: "failed", detail: outcome.error }, sessionName)
    : notifySessionEvent(sessionId, { kind: "complete" }, sessionName);
  void push.catch((error) => {
    console.error("[pi-web] failed to send completion push:", error instanceof Error ? error.message : error);
  });
}

/** A blocking extension dialog is waiting: the phone says so even unattended. */
function pushAttentionNeeded(sessionId: string, prompt: string, sessionName?: string | null): void {
  void notifySessionEvent(sessionId, { kind: "attention", detail: prompt }, sessionName).catch((error) => {
    console.error("[pi-web] failed to send attention push:", error instanceof Error ? error.message : error);
  });
}

/**
 * One host-side runtime per agentDir, for CLI sessions' title requests. Keyed
 * on the agentDir alone: every chat has its own folder as cwd, so a cwd key
 * would retain one full services graph per named chat for the process's life.
 * Only the model catalog and its credentials are needed, and resource loading
 * is off below.
 */
const titleRuntimes = new Map<string, Promise<AgentSessionServices>>();

function titleRuntimeFor(agentDir: string): Promise<AgentSessionServices> {
  const key = agentDir;
  let runtime = titleRuntimes.get(key);
  if (!runtime) {
    // Only the model catalog and its credentials matter here: loading extensions,
    // skills, templates or context files just to name a session would be waste.
    // The agent dir stands in for the cwd for the same reason (lib/model-runtime.ts),
    // so no project's resources leak into a shared runtime. The runtime is the
    // app's (createAppModelRuntime): a default one would offer what the app
    // keeps out (Google AI Ultra). The promise is cached, so concurrent titles
    // share one creation; a failed one is tried again.
    runtime = createAppModelRuntime({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") })
      .then((modelRuntime) => createAgentSessionServices({
        cwd: agentDir,
        agentDir,
        modelRuntime,
        resourceLoaderOptions: {
          noExtensions: true,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
        },
      }));
    titleRuntimes.set(key, runtime);
    runtime.catch(() => titleRuntimes.delete(key));
  }
  return runtime;
}

/** The transcript a CLI session's title request reads: the entries of its own file. */
export function titleMessagesFromEntries(entries: readonly unknown[]): AgentMessage[] {
  const messages: AgentMessage[] = [];
  for (const entry of entries) {
    const record = entry as { type?: string; message?: unknown; summary?: unknown };
    if (record.type === "message" && record.message) {
      messages.push(record.message as AgentMessage);
    } else if (record.type === "compaction" && typeof record.summary === "string") {
      messages.push({ role: "compactionSummary", summary: record.summary, content: [] } as unknown as AgentMessage);
    } else if (record.type === "branch_summary" && typeof record.summary === "string") {
      messages.push({ role: "branchSummary", summary: record.summary, content: [] } as unknown as AgentMessage);
    }
  }
  return messages;
}

/**
 * A title for this session, whichever engine it runs on. The in-process engine
 * streams it from the session's own Agent; the CLI engine keeps every model call
 * in the child, so the transcript comes off the session file and the request runs
 * on a host-side ModelRuntime with the same shape.
 */
export async function generateSessionTitleForWrapper(inner: AgentSessionLike): Promise<GeneratedSessionTitle> {
  const agentMessages = (inner.agent as { state?: { messages?: unknown } } | undefined)?.state?.messages;
  if (Array.isArray(agentMessages) && agentMessages.length > 0) {
    return generateSessionTitle(inner as unknown as AgentSession);
  }
  const model = inner.model;
  if (!model) throw new Error("The session has no model to name it with");
  const services = await titleRuntimeFor(getAgentDir());
  const resolved = services.modelRuntime.getModel(model.provider, model.id);
  if (!resolved) {
    throw new Error(`The model ${model.provider}/${model.id} is not available to generate a title`);
  }
  return generateSessionTitleFromTranscript({
    messages: titleMessagesFromEntries(inner.sessionManager.getEntries() as readonly unknown[]),
    model: resolved,
    thinkingLevel: inner.agent.state?.thinkingLevel as ThinkingLevel | undefined,
    streamSimple: (target, context, options) => services.modelRuntime.streamSimple(target, context, options),
  });
}

/**
 * Resolves the PI_WEB_IDLE_TIMEOUT_MS environment variable into a session idle
 * timeout in milliseconds. An unset/blank value returns the 10-minute default,
 * `0` disables idle shutdown, and positive values up to Node's timer limit
 * (2147483647 ms) are used as-is. Invalid or out-of-range values fall back to
 * the default with a console warning.
 * @param rawValue Value to parse; defaults to the environment variable.
 */
export function resolveSessionIdleTimeoutMs(
  rawValue: string | undefined = process.env.PI_WEB_IDLE_TIMEOUT_MS,
): number {
  if (rawValue !== undefined && rawValue.trim() !== "") {
    const parsed = Number(rawValue);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 2_147_483_647) return parsed;
    console.warn(`[pi-web] invalid PI_WEB_IDLE_TIMEOUT_MS "${rawValue}", falling back to 10 minutes`);
  }
  return DEFAULT_SESSION_IDLE_TIMEOUT_MS;
}

/** Resolved once: the debug panel reads it rather than resolving the variable again, which warns. */
export const SESSION_IDLE_TIMEOUT_MS = resolveSessionIdleTimeoutMs();

const DEFAULT_SESSION_SHUTDOWN_DEADLINE_MS = 5_000;

/**
 * Resolves the PI_WEB_SHUTDOWN_DEADLINE_MS environment variable into the time
 * extensions get to handle `session_shutdown` before the wrapper disposes the
 * SDK session anyway. An unset/blank value returns the 5-second default, and
 * positive values up to Node's timer limit (2147483647 ms) are used as-is.
 * `0`, invalid and out-of-range values fall back to the default with a console
 * warning: shutdown always has a deadline.
 * @param rawValue Value to parse; defaults to the environment variable.
 */
export function resolveSessionShutdownDeadlineMs(
  rawValue: string | undefined = process.env.PI_WEB_SHUTDOWN_DEADLINE_MS,
): number {
  if (rawValue !== undefined && rawValue.trim() !== "") {
    const parsed = Number(rawValue);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 2_147_483_647) return parsed;
    console.warn(`[pi-web] invalid PI_WEB_SHUTDOWN_DEADLINE_MS "${rawValue}", falling back to 5 seconds`);
  }
  return DEFAULT_SESSION_SHUTDOWN_DEADLINE_MS;
}

const SESSION_SHUTDOWN_DEADLINE_MS = resolveSessionShutdownDeadlineMs();

/** Bounds `set_model`'s offline provider refresh, as pi's model selector bounds its own. */
const MODEL_REFRESH_TIMEOUT_MS = 15_000;

const SESSION_REPLACEMENT_COMMAND_TYPES = new Set(["fork", "clone"]);
const COMMANDS_ALLOWED_DURING_SESSION_REPLACEMENT = new Set([
  "get_state",
  "get_session_stats",
  "get_last_assistant_text",
  "get_tools",
  "get_commands",
  "extension_ui_response",
  "extension_ui_input",
]);

export interface RpcSessionStartOptions {
  toolNames?: string[];
  initialModel?: { provider: string; modelId: string };
  allowInitialModelFallback?: boolean;
  thinkingLevel?: ThinkingLevel;
  /** Header `parentSession` of a brand-new session (ignored when opening a file). */
  parentSession?: string;
  /**
   * A subagent child's parent's model runtime, which the child runs on as at spawn. Without it,
   * a child whose parent is open takes the parent's from the registry.
   */
  parentModelRuntime?: ModelRuntime;
}

const CODING_TOOL_NAMES = ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"];
/** The names a chat may keep active (lib/chat-workspace-policy.ts decides which tools those are). */
function restrictToChatTools(session: AgentSessionLike, names: readonly string[], hasFolder: boolean): string[] {
  const registered = new Map(session.getAllTools().map((tool) => [tool.name, tool]));
  const extra = new Set(readChatSettings().allowedTools);
  return names.filter((name) => isChatToolAllowed(registered.get(name) ?? { name }, extra, hasFolder));
}

// A tool that hands work to another agent. A chat loads no extension that registers one.
const THINKING_LEVEL_NAMES = new Set<ThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
// The SDK's DEFAULT_THINKING_LEVEL (dist/core/defaults.js), which it does not export.
const SDK_DEFAULT_THINKING_LEVEL: ThinkingLevel = "medium";

const CUSTOM_UI_KEYBINDINGS = new TuiKeybindingsManager(TUI_KEYBINDINGS);

// `ctx.mode` for extensions. pi's docs tell authors to guard `custom()` with
// `ctx.mode === "tui"`, and pi's RPC mode answers `custom()` with nothing; this
// page renders it, so extensions are told they run in the TUI.
const EXTENSION_MODE = "tui" as const;

// Tools that belong to the session, not to a branch of it: the ones that reach other tools,
// and pi-web's subagent tools, which the built-in subagent setting switches on for the whole
// session. Navigation keeps them although the target branch was recorded without them.
const SESSION_TOOL_NAMES = new Set<string>(["codemode", "tool_search", ...SUBAGENT_CONTROL_TOOL_NAMES]);

/**
 * The active tools for a coding tool selection. The selection replaces only the coding
 * tools: every other tool named in `carry` that is still registered and not withdrawn stays
 * active, so a tool an extension, `tool_search`, or `defaultTools` activated survives, and a
 * tool one switched off stays off. Nothing else is added: pi itself activates the extension
 * tools it registers (all of them when it builds or reloads a session, then each new one), so
 * `carry` already holds them. An empty selection is Chat only.
 *
 * Order follows `carry`, the order the `pi` CLI declares for the same set: regrouping the
 * coding tools ahead rewrites the prompt's `<tools>` section and drops the provider's prompt
 * cache on every harness switch (#1405). Newly selected coding tools go at the end.
 */
export function resolveActiveToolNames(
  session: AgentSessionLike,
  requested: readonly string[],
  carry: readonly string[],
): string[] {
  if (requested.length === 0) return [];

  const codingToolNames = new Set(CODING_TOOL_NAMES);
  const registered = new Map(session.getAllTools().map((tool) => [tool.name, tool]));
  const selectedToolNames = resolveShellTools(
    requested.filter((name) => codingToolNames.has(name)),
    session.settingsManager.getDefaultTools(),
  );
  const carriedToolNames = carry.filter((name) => {
    if (codingToolNames.has(name)) return selectedToolNames.includes(name);
    const tool = registered.get(name);
    return tool !== undefined && tool.exposure !== "hidden";
  });

  return [...new Set([...carriedToolNames, ...selectedToolNames])];
}

/** pi's "Cannot submit a prompt while compaction is in progress" rejection. */
function isCompactionInProgressError(error: unknown): boolean {
  return error instanceof Error && /compaction is in progress/i.test(error.message);
}

// ============================================================================
// AgentSessionWrapper
// Wraps AgentSession with the same interface the rest of the app expects
// ============================================================================

/**
 * Commands a person chose to run, counted per day for "Send error reports and
 * usage data" (lib/telemetry/). Status reads and dialog plumbing are left out.
 */
const COUNTED_COMMAND_TYPES = new Set([
  "prompt", "steer", "follow_up", "abort", "bash", "compact", "fork", "fork_branch", "clone",
  "navigate_tree", "set_model", "set_thinking_level", "set_tools", "set_session_name", "reload",
  "set_auto_compaction", "set_auto_retry",
]);

export class AgentSessionWrapper {
  // A Set, not an array: an SSE stream unsubscribes from inside emit() when it
  // closes on session_shutdown, and splicing an array mid-iteration made the
  // next stream miss that same event.
  private listeners = new Set<EventListener>();
  // Numbers every emitted event and keeps what a page reconnecting mid-run missed (lib/agent-event-log.ts).
  private readonly eventLog = new AgentEventLog();
  private activeToolEvents = new Map<string, AgentEvent>();
  private pendingUiResponses = new Map<string, PendingUiResponse>();
  private pendingUiRequests = new Map<string, AgentEvent>();
  private activeCustomUis = new Map<string, ActiveCustomUi>();
  private extensionUiAbortController = new AbortController();
  private extensionStatuses = new Map<string, string>();
  private extensionWidgets = new Map<string, ExtensionWidgetItem>();
  private activeExtensionWidgets = new Map<string, ActiveExtensionWidget>();
  private extensionWidgetGenerations = new Map<string, number>();
  private extensionWidgetsResetting = false;
  private pendingPromptCount = 0;
  private pendingPromptPreview: { text: string; timestamp: number } | null = null;
  // Prompts waiting for the running compaction to finish (ParkedPrompt above).
  private parkedDuringCompaction: ParkedPrompt[] = [];
  // Pause only while Stop awaits replies; protected items carry recallOnly across a failure,
  // rather than leaving a global pause that strands new compaction messages in later runs.
  private parkedStopWaits = 0;
  // A successful clear followed by a failed abort still owes these texts to the composer.
  private pendingQueueRecall: RecalledPrompts = { steering: [], followUp: [] };
  private activeMutatingCommands = 0;
  private sessionReplacement: "fork" | "clone" | null = null;
  private agentRunNeedsCompletion = false;
  // Whether the last run ended because it was stopped (pi 1.1's `agent_settled.aborted`), not finished.
  private lastRunAborted = false;
  private readonly manualCompactionWork = new Set<Promise<void>>();
  private readonly compactWithoutContinuation: AgentSessionLike["compact"] | undefined;
  private promptAdmissionTail: Promise<void> = Promise.resolve();
  private extensionsBound = false;
  private extensionBindingPromise: Promise<void> | null = null;
  private extensionBindingError: unknown = null;
  // get_state calls waiting for the binding, released early by a blocking dialog (waitForStateRead()).
  private blockingUiWaiters = new Set<() => void>();
  private readonly exactSystemPrompt?: () => string;
  /** What this session may reach; computed once at start (lib/session-policy.ts). */
  private readonly policy: SessionPolicy;
  private readonly chatFolder: boolean;
  private readonly noLiveToolSwitch: boolean;
  private readonly onAgentRunComplete?: AgentRunCompleteListener;
  private readonly onAttentionNeeded?: AttentionNeededListener;
  private readonly suppressCompletionNotifications: boolean;
  // Overwritten by every `agent_end`, so an auto-retry that recovers reports success.
  private lastRunOutcome: AgentRunOutcome = { status: "done" };
  private runStartedAt: number | null = null;
  // Set once this wrapper has named the session, or found it already named.
  private autoTitleSettled = false;
  private retrying = false;
  private lastFinishedRun: AgentTaskSnapshot["lastRun"] = null;
  private readonly mcpHost?: WrapperMcpHost;
  private readonly subagentsEventBus?: SubagentEventBus;
  private readonly sideChat: boolean;
  private readonly afterSessionStart?: () => Promise<void>;
  private deferredStartupModel: StartupModelTarget | null;
  // What the session was built on, so a model or level picked before the deferred switch stands.
  private readonly builtOnModel: string | undefined;
  private readonly builtOnThinkingLevel: string | undefined;
  private mcpHostDisposed = false;
  // The MCP wait of the prompt being admitted; Stop ends it.
  private mcpPromptWait: { controller: AbortController; done: Promise<void> } | null = null;
  private unsubscribe: (() => void) | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  // Last time a listener was attached or left, or a command/event reset the idle timer.
  private lastUsedAt = Date.now();
  private onUnwatchedCallback: (() => void) | null = null;
  private onDestroyCallback: (() => void) | null = null;
  private shutdownPromise: Promise<void> | null = null;
  private sessionShutdownEmitted = false;
  private extensionShutdownRequested = false;
  private extensionShutdownComplete = false;
  private forceShutdownOnIdle = false;
  // What went wrong as the session started, told to each stream under the same ids (the page
  // shows each once); null on a subagent's or side chat's wrapper.
  private readonly startupNotices: AgentEvent[] | null;
  // The armed idle timer is the forced cleanup Stop scheduled.
  private forcedIdleTimerArmed = false;
  private _alive = true;
  private resolveDisposed: () => void = () => {};
  private readonly disposed = new Promise<void>((resolve) => { this.resolveDisposed = resolve; });
  // Set when shutdown() starts. The SDK session stays usable until destroy(),
  // but lookups must treat the wrapper as gone from this point on.
  private closing = false;
  private readonly composerQueue: ComposerQueue;
  // Aborted when shutdown() or destroy() starts: in-flight subagent RPC on the
  // wrapper's extension bus must not outlive the session it belongs to
  // (lib/pi-subagents-rpc.ts takes it as its AbortSignal).
  private readonly lifecycleAbort = new AbortController();
  readonly instanceId = randomUUID();
  private stopRequested = false;
  private readonly terminateProcess?: () => Promise<void>;
  // Bookkeeping for the debug panel (getDebugSnapshot()): times and type names only, written
  // beside the code they describe and read nowhere else.
  private readonly createdAt = Date.now();
  private startedAt: number | null = null;
  private closingAt: number | null = null;
  // When the armed idle timer fires; idleTimer itself is never set back to null.
  private idleDeadlineAt: number | null = null;
  private idleLastResetAt: number | null = null;
  private lastEventType: string | null = null;
  private lastEventAt: number | null = null;
  private lastCommandType: string | null = null;
  private lastCommandAt: number | null = null;

  constructor(
    public readonly inner: AgentSessionLike,
    options: AgentSessionWrapperOptions = {},
  ) {
    this.exactSystemPrompt = options.exactSystemPrompt;
    this.policy = deriveSessionPolicy({
      chatOnly: options.chatOnly,
      chatWorkspace: options.chatWorkspace,
      chatUnlocked: options.chatUnlocked,
    });
    this.chatFolder = options.chatFolder === true;
    this.noLiveToolSwitch = options.noLiveToolSwitch === true;
    this.onAgentRunComplete = options.onAgentRunComplete;
    this.onAttentionNeeded = options.onAttentionNeeded;
    this.terminateProcess = options.terminateProcess;
    this.suppressCompletionNotifications = options.suppressCompletionNotifications ?? false;
    this.mcpHost = options.mcpHost;
    this.composerQueue = new ComposerQueue(inner.sessionId, {
      canDeliver: () => this.isAlive() && !this.isRunning(),
      deliver: (item, steer) => this.send({
        type: "prompt", message: item.message, images: item.images,
        streamingBehavior: steer ? "steer" : "followUp",
      }),
      changed: (items, pendingVersion) => this.emit({ type: "composer_queue_update", items, pendingVersion }),
      failed: error => this.emit({
        type: "prompt_error",
        errorMessage: error instanceof Error ? error.message : String(error),
      }),
    });
    this.subagentsEventBus = options.subagentsEventBus;
    this.sideChat = options.sideChat === true;
    this.afterSessionStart = options.afterSessionStart;
    this.deferredStartupModel = options.deferredStartupModel ?? null;
    this.builtOnModel = inner.model && `${inner.model.provider}/${inner.model.id}`;
    this.builtOnThinkingLevel = inner.agent?.state?.thinkingLevel;
    this.startupNotices = options.startupIssues ? [] : null;
    for (const issue of options.startupIssues ?? []) this.notifyIssue(issue);

    // An extension's ctx.compact() calls the public SDK method, and its onComplete may
    // start the next turn. Observe the call itself: agent_settled and the interrupted
    // prompt can finish before compaction_start, so neither can tell us whether the
    // abort is terminal. The wrapper's own `compact` command has no completion callback
    // and keeps the untracked method: prompts parked meanwhile report their own prompt_done.
    const compact = inner.compact?.bind(inner);
    this.compactWithoutContinuation = compact;
    if (compact) inner.compact = (...args) => this.trackManualCompactionWork(compact(...args));
    const prompt = inner.prompt?.bind(inner);
    if (prompt) inner.prompt = (...args) => {
      // A completion callback can submit a prompt whose async input/auth preflight
      // has not set isStreaming yet. Follow that promise as well as active runs.
      const duringCompaction = this.manualCompactionWork.size > 0 && !inner.isCompacting;
      const operation = prompt(...args);
      return duringCompaction ? this.trackManualCompactionWork(operation) : operation;
    };
  }

  private trackManualCompactionWork<T>(operation: Promise<T>): Promise<T> {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.manualCompactionWork.add(promise);
    const finish = () => {
      this.manualCompactionWork.delete(promise);
      resolve();
      this.notifyAgentRunCompleteIfIdle();
      this.checkExtensionShutdown();
    };
    // Attach after the caller: the SDK's await in ctx.compact() must get to run
    // onComplete (or onError) before we decide whether its session will continue.
    queueMicrotask(() => { void operation.then(finish, finish); });
    return operation;
  }

  waitForCompactionContinuation(): Promise<void> | undefined {
    if (this.manualCompactionWork.size === 0) return;
    return this.drainManualCompactionWork();
  }

  private async drainManualCompactionWork(): Promise<void> {
    for (;;) {
      if (this.manualCompactionWork.size > 0) {
        await Promise.all(this.manualCompactionWork);
      } else if (this.inner.isStreaming) {
        // sendCustomMessage({ triggerTurn: true }) starts a run without prompt().
        await this.inner.waitForIdle();
      } else {
        return;
      }
    }
  }

  get sessionId(): string {
    return this.inner.sessionId;
  }

  get sessionFile(): string {
    return this.inner.sessionFile ?? "";
  }

  get cwd(): string {
    return this.inner.sessionManager.getCwd();
  }

  get streamingMessage() {
    return this.inner.agent.state?.streamingMessage;
  }

  get isStreaming(): boolean {
    return this.inner.isStreaming;
  }

  /**
   * False from the moment shutdown() or destroy() begins, not only once the SDK
   * session is disposed: extensions may take up to the shutdown deadline to
   * handle session_shutdown, and a prompt routed here meanwhile would be lost.
   */
  isAlive(): boolean {
    return this._alive && !this.closing;
  }

  /** Explicit exit keeps its stream through cleanup, even when it starts during binding. */
  isExtensionShutdownRequested(): boolean {
    return this.extensionShutdownRequested;
  }

  /**
   * What is under way, as the page reads it (lib/agent-run-state.ts): get_state and every event
   * stream's `connected` frame send exactly this, so the two never describe a session differently.
   */
  runState(): AgentRunStateFields {
    return {
      isRunning: this.isRunning(),
      isAgentRunActive: this.inner.isStreaming || (this.inner.isIdle === false && !this.inner.isCompacting),
      isStreaming: this.inner.isStreaming,
      isPromptRunning: this.pendingPromptCount > 0,
      isCompacting: this.inner.isCompacting,
      isBashRunning: this.inner.isBashRunning,
    };
  }

  isRunning(): boolean {
    // `isIdle` (pi ≥ 0.86) spans the whole post-run pipeline — auto-retry
    // backoff, branch summaries, queued continuations — which the four flags
    // below cannot see (an agent_end with willRetry=false on the flags looks
    // idle until the next agent_start). Older SDKs fall back to the flags.
    const sdkIdle = this.inner.isIdle;
    return this._alive && (
      this.pendingPromptCount > 0
      || this.inner.isStreaming
      || this.inner.isCompacting
      || this.inner.isBashRunning
      || this.manualCompactionWork.size > 0
      || sdkIdle === false
    );
  }

  /**
   * True while an extension's blocking dialog is unanswered: select, confirm,
   * input, editor, or a custom overlay still open. The run is parked on a promise
   * only the user can settle, so the sidebar shows awaiting input rather than the
   * running spinner. Never true for an idle session: a custom overlay that
   * outlives its turn is not a parked run.
   */
  isAwaitingInput(): boolean {
    return this.isRunning() && this.hasBlockingUiRequest();
  }

  private hasBlockingUiRequest(): boolean {
    for (const request of this.pendingUiRequests.values()) {
      if (isBlockingExtensionUiRequest(request as unknown as ExtensionUiRequest)) return true;
    }
    return false;
  }

  /**
   * A page that has this session selected renews it (POST /api/agent/[id]/lease): the idle
   * countdown starts over at the full timeout, so a closed tab's session is reaped one idle
   * timeout after its last renewal. Not a command: lastCommand and the mutating count stay as
   * they are. A closing wrapper gets no new timer, and resetIdleTimer() leaves Stop's forced
   * deadline where it is.
   */
  renewIdleTimer(): void {
    if (!this.isAlive()) return;
    this.resetIdleTimer();
  }

  /**
   * Drop this idle wrapper when the on-disk JSONL has an entry the in-memory
   * index never saw (another pi process appended). Rechecks isRunning() so a
   * prompt that started during the probe cannot be disposed.
   */
  evictIfDiskAhead(): boolean {
    if (!this.isAlive() || this.isRunning()) return false;
    const diskLatestId = readLatestSessionEntryId(this.sessionFile);
    if (!diskLatestId || this.inner.sessionManager.getEntry(diskLatestId)) return false;
    if (this.isRunning()) return false;
    this.destroy();
    invalidateSessionListCache();
    return true;
  }

  getPendingPromptPreview() {
    return this.pendingPromptPreview;
  }

  /** A project session pinned to an empty tool list (exact prompt, nothing loaded). */
  private get chatOnly(): boolean {
    return this.policy.kind === "chat-only";
  }

  /** A non-project chat that is still limited (no shell; files only in its own folder, if it has one). */
  private get chatWorkspace(): boolean {
    return this.policy.kind === "chat";
  }

  /** A chat the user let use their computer. */
  private get chatUnlocked(): boolean {
    return this.policy.kind === "chat-unlocked";
  }

  isChatOnly(): boolean {
    return this.chatOnly;
  }

  /** Limited chat: no shell, and file tools only in its own folder. */
  isChatWorkspace(): boolean {
    return this.chatWorkspace;
  }

  /** Any chat, limited or unlocked; a chat's tool preset is not the user's to change. */
  isChat(): boolean {
    return this.chatWorkspace || this.chatUnlocked;
  }

  isChatUnlocked(): boolean {
    return this.chatUnlocked;
  }

  /** False on the pi CLI engine: tool changes need a session restart. */
  canLiveSwitchTools(): boolean {
    return !this.noLiveToolSwitch;
  }

  /**
   * This session's extension event bus, when the wrapper was given one — the
   * transport the pi-subagents extension's `subagents:rpc:v1` bridge listens
   * on. Absent for chats, subagent children and wrappers started before the
   * bridge existed; callers treat that as "not available".
   */
  getSubagentsEventBus(): SubagentEventBus | undefined {
    return this.subagentsEventBus;
  }

  /**
   * The restricted pi-subagents RPC transport for this session. On the CLI
   * engine the package's listener lives in the pi child, so the call goes
   * through that child's bridge; the in-process bus is the fallback for an
   * engine that owns the bus here. Absent when neither path exists.
   */
  getSubagentsRpcTransport(): SubagentRpcTransport | undefined {
    const inner = this.inner;
    if (typeof inner.requestSubagentsRpc === "function") {
      const request = inner.requestSubagentsRpc.bind(inner);
      return createBridgeSubagentTransport((method, params, options) => request(method, params, options));
    }
    if (this.subagentsEventBus) return createEventBusSubagentTransport(this.subagentsEventBus);
    return undefined;
  }

  /**
   * Whether pi-subagents is loaded in this session, by extension source/path
   * (never by tool name). `unknown` means this engine cannot tell — it must
   * never be reported as "not installed".
   */
  piSubagentsExtensionState(): "loaded" | "not-loaded" | "unknown" {
    const inner = this.inner;
    if (typeof inner.piSubagentsExtensionState === "function") return inner.piSubagentsExtensionState();
    const extensions = inner.resourceLoader?.getExtensions?.().extensions;
    if (!extensions || !Array.isArray(extensions)) return "unknown";
    return loadResultHasPiSubagentsExtension(extensions) ? "loaded" : "not-loaded";
  }

  /** Aborts once shutdown() or destroy() starts; scoped subagent RPC uses it as its cancellation signal. */
  getLifecycleAbortSignal(): AbortSignal {
    return this.lifecycleAbort.signal;
  }

  hasSuppressedCompletionNotifications(): boolean {
    return this.suppressCompletionNotifications;
  }

  /**
   * What the debug panel shows of this wrapper: its fields and the SDK's plain getters, as
   * counts, flags and times. Never send(): that moves the idle timer, waits for extensions and
   * renders the system prompt.
   */
  getDebugSnapshot(): DebugWrapperSnapshot {
    const inner = this.inner;
    return {
      sessionId: this.sessionId,
      state: this.isAlive() ? "alive" : "closing",
      stale: false,
      subagent: this.suppressCompletionNotifications,
      chatOnly: this.chatOnly,
      createdAt: this.createdAt,
      startedAt: this.startedAt,
      closingAt: this.closingAt,
      extensions: this.extensionBindingError !== null
        ? "failed"
        : this.extensionsBound
          ? "bound"
          : this.extensionBindingPromise ? "binding" : "none",
      run: {
        running: this.isRunning(),
        streaming: inner.isStreaming === true,
        promptRunning: this.pendingPromptCount > 0,
        // The running prompt holds one count until its run ends; a queued steer or follow-up
        // drops its own at once and reads in queuedMessages instead.
        pendingPrompts: Math.max(0, this.pendingPromptCount - 1),
        bashRunning: inner.isBashRunning === true,
        compacting: inner.isCompacting === true,
        retrying: inner.isRetrying === true,
        queuedMessages: typeof inner.pendingMessageCount === "number" ? inner.pendingMessageCount : 0,
        waitingForMcp: this.mcpPromptWait !== null,
        runningTools: this.activeToolEvents.size,
        mutatingCommands: this.activeMutatingCommands,
        replacement: this.sessionReplacement,
      },
      idle: {
        timeoutMs: SESSION_IDLE_TIMEOUT_MS,
        nextCheckAt: this.idleDeadlineAt,
        lastResetAt: this.idleLastResetAt,
        forcedByStop: this.forceShutdownOnIdle && this.idleDeadlineAt !== null,
      },
      awaitingInput: this.isAwaitingInput(),
      pendingUiRequests: this.pendingUiRequests.size,
      customUis: this.activeCustomUis.size,
      eventListeners: this.listeners.size,
      lastEvent: this.lastEventType !== null && this.lastEventAt !== null
        ? { type: this.lastEventType, at: this.lastEventAt }
        : null,
      lastCommand: this.lastCommandType !== null && this.lastCommandAt !== null
        ? { type: this.lastCommandType, at: this.lastCommandAt }
        : null,
    };
  }

  /** The MCP host's state for the debug panel; null without a host (Chat only, MCP unavailable). */
  getMcpDebugSnapshot(): DebugMcpHost | null {
    return this.mcpHost?.debugSnapshot?.() ?? null;
  }

  start(): void {
    this.startedAt = Date.now();
    this.unsubscribe = this.inner.subscribe((event: AgentEvent) => {
      this.lastEventType = typeof event.type === "string" ? event.type : null;
      this.lastEventAt = Date.now();
      if (event.type === "agent_start") {
        this.stopRequested = false;
        this.agentRunNeedsCompletion = true;
        this.runStartedAt ??= Date.now();
        this.lastRunAborted = false;
        // Cross-window liveness: idle → running must reach other windows'
        // sidebars through the running-events stream, not just this one's SSE.
        notifyRunningChange();
      }
      if (event.type === "auto_retry_start") this.retrying = true;
      if (event.type === "auto_retry_end" || event.type === "agent_start") this.retrying = false;
      if (event.type === "agent_settled") this.lastRunAborted = event.aborted === true;
      if (event.type === "agent_end") {
        this.lastRunOutcome = agentRunOutcome(event);
        invalidateSessionListCache();
        notifyRunningChange();
        // Every tool call of the run has finished; nothing is left to replay.
        this.activeToolEvents.clear();
      }
      // Renames (this window, another window, or an extension) bump the list
      // version so every sidebar refetches titles. The running-events frame is
      // the delivery channel for the version, so broadcast even though the
      // running set itself is unchanged.
      if (event.type === "session_info_changed") {
        invalidateSessionListCache();
        notifyRunningChange();
      }
      this.trackActiveToolEvent(event);
      if (IDLE_RESET_EVENT_TYPES.has(event.type)) this.resetIdleTimer();
      if (event.type === "compaction_end") {
        // Prompts parked while compaction ran go out now, FIFO, whatever its outcome (as the TUI).
        this.flushParkedPrompts();
      }
      // No subagentsActive marker on agent_settled: the pi-subagents package
      // runs its children inside the CLI child, invisible to this host.
      this.emit(event);
      // `agent_end` fires before the post-run pipeline (compaction, branch
      // summaries, queued continuations) completes, so the running set can
      // only shrink at `agent_settled` — or when the RPC prompt itself
      // settles (see finishPrompt). Compaction also flips `isCompacting`
      // outside any run (manual compact).
      if (
        event.type === "agent_settled"
        || event.type === "compaction_start"
        || event.type === "compaction_end"
      ) {
        notifyRunningChange();
      }
      if (event.type === "agent_settled") {
        // Stop during a retry back-off ends the run with no new agent_end (agent-session.js
        // _finishCancelledRetry), so the last one still says "error"; the SDK reports the Stop here.
        if (event.aborted === true) this.lastRunOutcome = { status: "aborted" };
        this.composerQueue.wake();
        this.notifyAgentRunCompleteIfIdle();
      }
      this.checkExtensionShutdown();
    });
    this.resetIdleTimer();
    // A reopened wrapper may already be running (restored mid-run); make
    // connected sidebars reconcile instead of waiting for the next event.
    notifyRunningChange();
    this.composerQueue.wake();
  }

  /**
   * An assistant `message_end` with the notices pi's TUI shows under
   * its `notices.*` settings (#1265), as `transcriptNotices` beside the message.
   * The message itself is left alone: pi writes that object to the file.
   */
  private withTranscriptNotices(event: AgentEvent): AgentEvent {
    const message = event.message as { role?: unknown } | undefined;
    if (this.listeners.size === 0 || message?.role !== "assistant") return event;
    try {
      const manager = this.inner.sessionManager;
      const settings = readNoticeSettings(manager.getCwd());
      if (!anyNoticeShown(settings)) return event;
      const entries = manager.getEntries() as unknown as SessionEntry[];
      const notices = filterTranscriptNotices(collectLiveAssistantNotices(
        entries,
        manager.getBranch() as unknown as SessionEntry[],
        message,
        withSessionPrices(entries, this.inner.modelRuntime),
      ), settings);
      return notices.length > 0 ? { ...event, transcriptNotices: notices } : event;
    } catch (error) {
      console.warn("[pi-web] transcript notices failed:", error instanceof Error ? error.message : error);
      return event;
    }
  }

  /**
   * Keep the latest start or update of each running tool call for onEvent() to
   * replay. Calls a tool makes itself (a codemode script's, which carry
   * `parentToolCallId`) are left out: a reconnecting client would show each as a
   * top-level tool, and the parent's own update already reports them. A nested
   * end can still arrive after its parent's, and is ignored like the rest.
   */
  private trackActiveToolEvent(event: AgentEvent): void {
    const toolCallId = event.toolCallId;
    if (typeof toolCallId !== "string" || isNestedToolExecutionEvent(event)) return;
    if (event.type === "tool_execution_start" || event.type === "tool_execution_update") {
      this.activeToolEvents.set(toolCallId, event);
    } else if (event.type === "tool_execution_end") {
      this.activeToolEvents.delete(toolCallId);
      const nestedPrefix = `${toolCallId}/`;
      for (const id of this.activeToolEvents.keys()) {
        if (id.startsWith(nestedPrefix)) this.activeToolEvents.delete(id);
      }
    }
  }

  private notifyAgentRunCompleteIfIdle(): void {
    if (!this.isAlive()) return;
    if (!this.isRunning()) this.runStartedAt = null;
    if (!this.agentRunNeedsCompletion || this.isRunning() || this.composerQueue.snapshot().length) return;
    this.agentRunNeedsCompletion = false;
    this.runStartedAt = null;
    this.retrying = false;
    this.lastFinishedRun = { outcome: this.lastRunOutcome, finishedAt: Date.now() };
    if (this.suppressCompletionNotifications) return;
    this.autoTitleAfterRun();
    recordRecentRunOutcome(this.sessionId, this.lastFinishedRun);
    // A stopped run still reports its "aborted" outcome; listeners decide what to announce.
    try {
      this.onAgentRunComplete?.(this.sessionId, this.lastRunOutcome, this.sessionNameForPush());
    } catch (error) {
      console.error("[pi-web] completion listener failed:", error instanceof Error ? error.message : error);
    }
  }

  /**
   * The title this session already carries, for a push to name it without the
   * notifier scanning every session file. `null` means "known to have no name" —
   * the notifier then skips the lookup instead of scanning; undefined is only
   * for a read that failed, which leaves the lookup as the fallback.
   */
  private sessionNameForPush(): string | null | undefined {
    try {
      // An empty name is no name: say so, so an untitled session's first push
      // does not enumerate every session file just to learn it has no title.
      return this.inner.sessionManager.getSessionName() || null;
    } catch {
      return undefined;
    }
  }

  /**
   * Settings › General › "Name sessions automatically" (#201): after the first
   * run that ends well, title a session that has no name yet. Once named it is
   * never renamed here; "Generate title" in the topbar stays the way to redo it.
   * A failure is logged and retried after the next run.
   */
  private autoTitleAfterRun(): void {
    if (this.autoTitleSettled || this.lastRunOutcome.status !== "done" || !isAutoTitleEnabled()) return;
    // Completion bookkeeping runs after this; a naming problem must not break it.
    let named: boolean;
    try {
      named = Boolean(this.inner.sessionManager.getSessionName());
    } catch {
      return;
    }
    this.autoTitleSettled = true;
    if (named) return;
    void generateSessionTitleForWrapper(this.inner)
      .then(({ title }) => {
        // The user may have renamed it, or closed it, while the request ran.
        if (!this.isAlive() || this.inner.sessionManager.getSessionName()) return;
        // Returned, so a failing write lands in the .catch below (and retries)
        // instead of escaping as an unhandled rejection. `setSessionName` may
        // also be synchronous in-process, so promise-wrap it.
        return Promise.resolve(this.inner.setSessionName(title)).then(() => {
          invalidateSessionListCache();
        });
      })
      .catch((error) => {
        this.autoTitleSettled = false;
        console.warn("[pi-web] automatic session title failed:", error instanceof Error ? error.message : error);
      });
  }

  getTaskSnapshot(): AgentTaskSnapshot {
    const running = this.isRunning();
    const waiting: AgentTaskSnapshot["waiting"] = [];
    for (const event of this.pendingUiRequests.values()) {
      const method = typeof event.method === "string" ? event.method : "";
      if (!BLOCKING_UI_METHODS.has(method)) continue;
      const prompt = typeof event.title === "string" ? event.title
        : typeof event.message === "string" ? event.message
          : "";
      waiting.push({ method, prompt });
    }
    if (!running) this.runStartedAt = null;
    let activity: AgentTaskSnapshot["activity"] = null;
    if (running) {
      const tools = [...this.activeToolEvents.values()];
      const latest = tools[tools.length - 1];
      activity = this.inner.isCompacting ? { kind: "compacting" }
        : this.retrying ? { kind: "retrying" }
          : latest && typeof latest.toolName === "string" ? { kind: "tool", name: latest.toolName }
            : { kind: "thinking" };
    }
    return {
      sessionId: this.sessionId,
      running,
      // Running before agent_start (MCP prepare, preflight): pin the start so it does not drift.
      runStartedAt: running ? this.runStartedAt ??= Date.now() : null,
      activity,
      waiting,
      lastRun: this.lastFinishedRun,
    };
  }

  private notifyAttentionNeeded(request: ExtensionUiRequestBody): void {
    if (this.suppressCompletionNotifications || !BLOCKING_UI_METHODS.has(request.method)) return;
    const prompt = typeof request.title === "string" ? request.title
      : typeof request.message === "string" ? request.message
        : "";
    try {
      this.onAttentionNeeded?.(this.sessionId, prompt, this.sessionNameForPush());
    } catch (error) {
      console.error("[pi-web] attention listener failed:", error instanceof Error ? error.message : error);
    }
  }

  /** `prompt_done`, saying `aborted` when the prompt's run was stopped rather than finished. */
  private promptDoneEvent(): AgentEvent {
    // No subagentsActive marker here: the pi-subagents package runs its children
    // inside the CLI child, so the host cannot see whether one is still at work.
    return { type: "prompt_done", ...(this.lastRunAborted ? { aborted: true } : {}) };
  }

  /** Parked prompts as queue rows: a plain one is a steer, as the TUI parks Enter during compaction. */
  private parkedQueueMessages(entries: readonly ParkedPrompt[]): { steering: string[]; followUp: string[] } {
    const steering: string[] = [];
    const followUp: string[] = [];
    for (const entry of entries) {
      (entry.streamingBehavior === "followUp" ? followUp : steering).push(entry.message);
    }
    return { steering, followUp };
  }

  /** pi's own queue plus the prompts parked during compaction, as the TUI's `getAllQueuedMessages()`. */
  private mergedQueuedMessages(): { steering: string[]; followUp: string[] } {
    const parked = this.parkedQueueMessages(this.parkedDuringCompaction);
    return {
      steering: [...this.pendingQueueRecall.steering, ...this.inner.getSteeringMessages(), ...parked.steering],
      followUp: [...this.pendingQueueRecall.followUp, ...this.inner.getFollowUpMessages(), ...parked.followUp],
    };
  }

  private emitQueueUpdate(): void {
    this.emit({ type: "queue_update", ...this.mergedQueuedMessages() });
  }

  private parkDuringCompaction(entry: ParkedPrompt): void {
    if (this.parkedStopWaits > 0) entry.recallOnly = true;
    this.parkedDuringCompaction.push(entry);
    this.emitQueueUpdate();
  }

  /**
   * Take every parked prompt back (Recall, Stop), those a flush has not handed to
   * the SDK yet included: their admissions settle, the texts and images return to
   * the composer.
   */
  private recallParkedPrompts(): RecalledPrompts {
    const parked = this.parkedDuringCompaction;
    if (parked.length === 0) return { steering: [], followUp: [] };
    this.parkedDuringCompaction = [];
    for (const entry of parked) entry.settle();
    this.emitQueueUpdate();
    // A plain prompt's client waits for prompt_done; nothing ran.
    if (parked.some((entry) => entry.streamingBehavior === undefined)) this.emit({ type: "prompt_done", aborted: true });
    const images = parked.flatMap((entry) => entry.images ?? []).map(({ data, mimeType }) => ({ data, mimeType }));
    return { ...this.parkedQueueMessages(parked), ...(images.length ? { images } : {}) };
  }

  /**
   * Deliver the prompts parked while compaction ran, FIFO: pi's TUI
   * `flushCompactionQueue()` in the wrapper. Each goes through the prompt
   * admission chain like any prompt, so the SDK decides start-or-join for one
   * submission at a time and a prompt sent after compaction_end queues behind
   * them. Each carries a `streamingBehavior` (a plain one as steer), so the
   * first starts a run when idle and the rest join it. An entry stays listed
   * until its delivery holds admission, so Recall and Stop still take it back.
   */
  private flushParkedPrompts(): void {
    if (this.parkedStopWaits > 0) return;
    for (const entry of this.parkedDuringCompaction) {
      if (entry.delivering || entry.recallOnly) continue;
      entry.delivering = true;
      void this.deliverParkedPrompt(entry);
    }
  }

  private async deliverParkedPrompt(entry: ParkedPrompt): Promise<void> {
    const releaseAdmission = await this.acquirePromptAdmission();
    entry.delivering = false;
    const index = this.parkedDuringCompaction.indexOf(entry);
    if (index === -1 || this.parkedStopWaits > 0 || entry.recallOnly) {
      // Recalled or paused by Stop while it waited.
      releaseAdmission();
      return;
    }
    this.parkedDuringCompaction.splice(index, 1);
    this.emitQueueUpdate();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      releaseAdmission();
    };
    let disposition: "handled" | "queued" | "started" | undefined;
    let failure: unknown;
    try {
      await this.inner.prompt(entry.message, {
        ...(entry.images?.length ? { images: entry.images } : {}),
        // A parked submission must retain the same literal-text treatment as
        // initial admission; otherwise compaction could re-enable /commands.
        ...(splitAttachedFiles(entry.message).files.length > 0 ? { expandPromptTemplates: false } : {}),
        source: "rpc",
        streamingBehavior: entry.streamingBehavior ?? "steer",
        preflightResult: (result) => {
          disposition = result;
          release();
        },
      });
      const continuation = this.waitForCompactionContinuation();
      if (continuation) await continuation;
    } catch (error) {
      failure = error;
    }
    release();
    if (failure !== undefined && disposition === undefined && isCompactionInProgressError(failure)) {
      // Another compaction started first: wait for that one's end.
      this.parkDuringCompaction(entry);
      return;
    }
    entry.settle();
    if (failure !== undefined) {
      // Refused unsent: keep it as a queue row for Recall or the next compaction end, as the TUI's restoreQueue().
      if (disposition === undefined) this.parkDuringCompaction(entry);
      this.emit({
        type: "prompt_error",
        errorMessage: failure instanceof Error ? failure.message : String(failure),
      });
    }
    // The client of a plain prompt waits for prompt_done; the delivery that started
    // the run sends it when that run ends, one that joined a run rides that run's.
    if (disposition === "started" || (disposition !== "queued" && entry.streamingBehavior === undefined)) {
      this.emit(this.promptDoneEvent());
    }
  }

  beginExtensionBinding(): void {
    void this.ensureExtensionsBound().catch((err) => {
      console.error("[pi-web] failed to dispatch session_start to extensions:", err instanceof Error ? err.message : err);
    });
  }

  async waitUntilReady(): Promise<void> {
    await this.waitForExtensionsBound();
  }

  /**
   * The deferred model (#1240) the session still switches to once session_start has run, null
   * once it has. A model picked meanwhile (a session_start dialog may hold the binding, #1678)
   * stands, so there is none; a level picked meanwhile replaces the target's.
   */
  pendingStartupModel(): StartupModelTarget | null {
    const target = this.deferredStartupModel;
    // By name: pi refreshes the model object itself when an extension registers providers.
    const model = this.inner.model;
    if (!target || (model && `${model.provider}/${model.id}`) !== this.builtOnModel) return null;
    const thinkingLevel = this.inner.agent.state?.thinkingLevel;
    return thinkingLevel === this.builtOnThinkingLevel ? target : { ...target, thinkingLevel };
  }

  /** The model and level the session runs on, or will once its deferred switch is made. */
  startupModel(): { model?: { provider: string; id: string }; thinkingLevel?: string } {
    const pending = this.pendingStartupModel();
    const model = pending ?? this.inner.model;
    return {
      ...(model ? { model: { provider: model.provider, id: model.id } } : {}),
      thinkingLevel: pending?.thinkingLevel ?? this.inner.agent.state?.thinkingLevel,
    };
  }

  /**
   * A subagent run prompts the SDK session directly (`lib/subagent-runtime.ts`), past `send()`:
   * wait for session_start first, as a sent prompt does (a resumed child's deferred model is
   * switched to at its end, and one of its dialogs may hold it, #1678), then connect the
   * session's MCP servers. Stop (`abort`) ends the wait as it ends a sent prompt's, and so does
   * `signal`. Resolves whether the run may start.
   */
  async prepareMcpForRun(signal: AbortSignal): Promise<boolean> {
    const mcpHost = this.mcpHost;
    if (this.inner.isStreaming || (!mcpHost && (this.extensionsBound || !this.extensionBindingPromise))) {
      return !signal.aborted;
    }
    const controller = new AbortController();
    const stop = () => controller.abort();
    if (signal.aborted) stop();
    signal.addEventListener("abort", stop, { once: true });
    const stopped = new Promise<void>((resolve) => {
      if (controller.signal.aborted) resolve();
      else controller.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    // Registered before the binding is awaited, so a Stop meanwhile already ends it.
    const waited = (async () => {
      await Promise.race([this.waitForExtensionsBound(), stopped]);
      if (mcpHost && !controller.signal.aborted) await mcpHost.prepareForPrompt(controller.signal);
    })().catch((error: unknown) => {
      console.error("[pi-web] MCP servers could not be prepared:", error instanceof Error ? error.message : error);
    });
    const wait = { controller, done: waited };
    this.mcpPromptWait = wait;
    try {
      await waited;
    } finally {
      signal.removeEventListener("abort", stop);
      if (this.mcpPromptWait === wait) this.mcpPromptWait = null;
    }
    return !controller.signal.aborted;
  }

  private ensureExtensionsBound(): Promise<void> {
    if (this.extensionsBound) return Promise.resolve();
    if (this.extensionBindingPromise) return this.extensionBindingPromise;

    this.extensionBindingError = null;
    this.extensionBindingPromise = (async () => {
      if (!this._alive) return;
      const uiContext = this.createExtensionUiContext();
      if (typeof this.inner.bindExtensions === "function") {
        const bindExtensions = this.inner.bindExtensions as (bindings: {
          uiContext?: ExtensionUiContextLike;
          mode?: typeof EXTENSION_MODE;
          commandContextActions?: ExtensionCommandContextActionsLike;
          shutdownHandler?: () => void;
          onError?: (error: { extensionPath: string; event: string; error: string }) => void;
        }) => Promise<void>;
        await bindExtensions.call(this.inner, {
          uiContext,
          mode: EXTENSION_MODE,
          commandContextActions: this.createExtensionCommandContextActions(),
          shutdownHandler: () => {
            this.extensionShutdownRequested = true;
            this.checkExtensionShutdown();
          },
          onError: (error) => this.emit({
            type: "extension_error",
            extensionPath: error.extensionPath,
            event: error.event,
            error: error.error,
          }),
        });
      } else {
        this.inner.extensionRunner.setUIContext?.(uiContext, EXTENSION_MODE);
      }
      // Not on a closing wrapper: what it would write lands in a session being shut down,
      // perhaps after a replacement took the file.
      if (this._alive && !this.closing) await this.afterSessionStart?.();
      this.extensionsBound = true;
      if (isVerboseLogging()) console.log("[pi-web] session_start dispatched to extensions");
    })().catch((err) => {
      this.extensionBindingError = err;
      throw err;
    }).finally(() => {
      this.deferredStartupModel = null;
      this.checkExtensionShutdown();
    });

    return this.extensionBindingPromise;
  }

  /** Defer out of the extension callback, including session_start, before awaiting binding. */
  private checkExtensionShutdown(): void {
    if (!this.extensionShutdownRequested) return;
    queueMicrotask(() => {
      if (!this.isAlive() || this.isRunning() || this.activeMutatingCommands > 0) return;
      void this.shutdown().catch((error) => {
        console.error("[pi-web] extension-requested shutdown failed:", error);
      });
    });
  }

  private async waitForExtensionsBound(): Promise<void> {
    try {
      if (this.extensionBindingPromise) await this.extensionBindingPromise;
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err));
    }
    if (this.extensionBindingError) {
      throw this.extensionBindingError instanceof Error
        ? this.extensionBindingError
        : new Error(String(this.extensionBindingError));
    }
  }

  /** The session's extension commands as pi looks them up: by invocation name, with the extension's path. */
  private extensionCommandCandidates(): McpCommandCandidate[] {
    try {
      return this.inner.extensionRunner.getRegisteredCommands().map((command) => ({
        name: command.invocationName,
        sourceInfo: command.sourceInfo,
      }));
    } catch {
      // Unreadable: treat the prompt as one that may start a run, as before.
      return [];
    }
  }

  /**
   * get_state waits for the binding, so a fresh session reports the model and prompt its
   * session_start handlers left, but not past a blocking dialog one of them waits on: the dialog
   * reaches the page only through the event stream, which a fresh composer opens once
   * /api/agent/new has answered with this state (#1678). It then reports the state as it is.
   * startRpcSession() waits the same way for a deferred model's switch.
   */
  async waitForStateRead(): Promise<void> {
    if (this.extensionsBound || !this.extensionBindingPromise) return this.waitForExtensionsBound();
    if (this.hasBlockingUiRequest()) return;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    this.blockingUiWaiters.add(release);
    try {
      await Promise.race([this.waitForExtensionsBound(), blocked]);
    } finally {
      this.blockingUiWaiters.delete(release);
    }
  }

  private shouldWaitForExtensions(type: string): boolean {
    return type === "prompt"
      || type === "steer"
      || type === "follow_up"
      || type === "get_commands";
  }

  private async withFinalIdleReset<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } finally {
      this.resetIdleTimer();
      // Abort/compact settle outside the run broadcasts above when the
      // session was idle beforehand (nothing to abort, compact finished
      // without touching a run).
      notifyRunningChange();
    }
  }

  /** Apply a coding tool selection; `carry` defaults to the tools active now. */
  async setActiveToolSelection(toolNames: string[], carry?: readonly string[]): Promise<void> {
    if (this.sideChat) return; // the CLI spawn allow-list owns a side chat's fixed tools
    if (this.noLiveToolSwitch) {
      // The child restored the target branch's loadout itself; the pin
      // re-applies at the next respawn (setRpcSessionTools).
      return;
    }
    if (carry === undefined) {
      // The carry must reflect the engine's live state: a tool registered
      // since the last query (a late MCP server) would otherwise be switched
      // off by the loadout change.
      await this.inner.refreshTools?.();
      carry = this.inner.getActiveToolNames();
    }
    const names = resolveActiveToolNames(this.inner, toolNames, carry);
    await this.inner.setActiveToolsByName(this.chatWorkspace ? restrictToChatTools(this.inner, names, this.chatFolder) : names);
  }

  /** Persist the session's tool-selection pin (the engine's writer when it has one). */
  async persistToolSelection(toolNames: string[] | undefined): Promise<void> {
    if (typeof this.inner.persistToolSelection === "function") {
      await this.inner.persistToolSelection(toolNames);
      return;
    }
    if (toolNames === undefined) appendClearedSessionToolSelection(this.inner.sessionManager);
    else appendSessionToolSelection(this.inner.sessionManager, toolNames);
  }

  /**
   * Tag this session as a scheduled run's output through the engine's single
   * writer. The tag must be confirmed before the run's prompt is sent, so a
   * failure rejects and the runner fails the run instead of proceeding with an
   * untagged session. The host never appends this entry beside a live child.
   */
  async markScheduledRun(data: ScheduledRunMarkerData): Promise<void> {
    if (typeof this.inner.appendScheduledRunMarker !== "function") {
      throw new Error("this engine cannot tag a scheduled run before its prompt starts");
    }
    await this.inner.appendScheduledRunMarker(data);
  }

  /**
   * The live set_tools path: resolve the selection against the engine's real
   * state, then persist the pin AND apply the set in one engine transaction
   * when it has one (the CLI child confirms and appends atomically). The
   * in-process engine keeps its two steps (pin, then apply).
   */
  async applyToolSelectionWithPin(toolNames: string[]): Promise<void> {
    if (this.sideChat || this.noLiveToolSwitch) return;
    await this.inner.refreshTools?.();
    const carry = this.inner.getActiveToolNames();
    const names = resolveActiveToolNames(this.inner, toolNames, carry);
    if (typeof this.inner.applyToolSelection === "function") {
      await this.inner.applyToolSelection(names, toolNames);
      return;
    }
    await this.persistToolSelection(toolNames);
    await this.inner.setActiveToolsByName(names);
  }

  /**
   * pi restores the target branch's loadout from its transcript when it navigates the tree,
   * which can bring back coding tools the pinned preset leaves out and drop codemode, so a
   * normal session applies its selection again when the set changed, and otherwise keeps the
   * order the prompt was in. Chat only declares no tools, and a subagent's tools are fixed by
   * its profile; both keep what pi restored.
   */
  private async navigateTreeKeepingToolSelection(
    targetId: string,
    options: NavigateTreeOptions,
  ): Promise<{ cancelled: boolean; aborted?: boolean }> {
    const activeBefore = this.inner.getActiveToolNames();
    const result = await this.inner.navigateTree(targetId, options);
    // A side chat's CLI tool set is a closed spawn-time allow-list: it never
    // re-applies the parent's transcript loadout or a pin (which could carry
    // extension/MCP/subagent tools). setRpcSessionTools also refuses by
    // metadata, so its selection stays fixed across navigation.
    if (this.sideChat) return { cancelled: result.cancelled, ...(result.aborted ? { aborted: true } : {}) };
    if (result.cancelled || this.chatOnly || this.chatUnlocked) {
      return { cancelled: result.cancelled, ...(result.aborted ? { aborted: true } : {}) };
    }
    if (this.chatWorkspace) {
      // The target branch's transcript may declare coding tools a chat must not have.
      const activeAfter = this.inner.getActiveToolNames();
      await this.setActiveToolSelection(
        this.chatFolder ? [...CHAT_FOLDER_TOOL_NAMES] : [CHAT_READ_TOOL_NAME],
        [...activeAfter, ...activeBefore.filter((name) => SESSION_TOOL_NAMES.has(name))],
      );
      return { cancelled: false };
    }

    const entries = this.inner.sessionManager.getEntries() as unknown as SessionEntry[];
    if (!readSubagentSessionResources(entries)) {
      const activeAfter = this.inner.getActiveToolNames();
      const isToolChanged = activeBefore.length !== activeAfter.length
        || activeBefore.some((name) => !activeAfter.includes(name));
      if (isToolChanged) {
        await this.setActiveToolSelection(
          readSessionToolSelection(entries) ?? activeAfter,
          [...activeAfter, ...activeBefore.filter((name) => SESSION_TOOL_NAMES.has(name))],
        );
      }
    }
    return { cancelled: false };
  }

  /** The first prompt names a side chat that still has the name it started with. */
  private async nameSideChat(message: unknown): Promise<void> {
    if (this.inner.sessionManager.getSessionName() !== SIDE_SESSION_NAME || typeof message !== "string") return;
    const name = sideChatNameFrom(message);
    if (!name) return;
    // The CLI confirms the rename asynchronously (session.ts). Only drop the
    // catalogue cache after it has actually landed on disk; a rejected rename
    // reaches the prompt caller instead of leaving a fire-and-forget rejection.
    await this.inner.setSessionName(name);
    invalidateSessionListCache();
  }

  /** A copy of a side chat would be read as one, or show its parent's history as a new session. */
  private refuseForkOfSideChat(): void {
    if (hasSideMetadata(this.inner.sessionManager.getEntries() as unknown as SessionEntry[])) {
      throw new Error("A side chat cannot be forked");
    }
  }

  private emit(event: AgentEvent): void {
    // A session_start handler that throws as the session starts is one of its startup issues, as
    // pi's TUI shows it then: every stream the page opens hears it, not only one open at that moment.
    if (event.type === "extension_error" && event.event === "session_start" && this.startupNotices && !this.extensionsBound) {
      const message = extensionErrorMessage(event.extensionPath, String(event.error));
      console.warn(`[pi-web] session ${this.sessionId}: ${message}`);
      this.notifyIssue({ type: "error", message });
      return;
    }
    if (
      event.type === "extension_ui_request"
      && this.blockingUiWaiters.size > 0
      && isBlockingExtensionUiRequest(event as unknown as ExtensionUiRequest)
    ) {
      for (const release of this.blockingUiWaiters) release();
    }
    const seq = this.eventLog.append(event);
    for (const listener of this.listeners) {
      try {
        listener(event, seq);
      } catch (error) {
        console.error(
          `[pi-web] failed to deliver ${event.type} event:`,
          error instanceof Error ? error.message : error,
        );
      }
    }
  }

  private async acquirePromptAdmission(): Promise<() => void> {
    const previous = this.promptAdmissionTail;
    let release!: () => void;
    this.promptAdmissionTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    return release;
  }

  private resetIdleTimer(): void {
    this.lastUsedAt = Date.now();
    if (!this._alive) {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      this.idleDeadlineAt = null;
      return;
    }
    if (!this.isRunning()) this.forceShutdownOnIdle = false;
    // A stuck user reloads, reopens the session or presses Stop again, and
    // each of those commands lands here. Moving the forced deadline for them
    // would keep a run that Stop cannot unwind alive indefinitely.
    if (this.forceShutdownOnIdle && this.forcedIdleTimerArmed) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    // A resolved timeout of 0 disables idle shutdown, but a run that Stop could
    // not unwind is still reaped after the default delay; otherwise it stays
    // running until the server restarts (#656).
    const timeoutMs = SESSION_IDLE_TIMEOUT_MS
      || (this.forceShutdownOnIdle ? DEFAULT_SESSION_IDLE_TIMEOUT_MS : 0);
    this.forcedIdleTimerArmed = timeoutMs !== 0 && this.forceShutdownOnIdle;
    this.idleLastResetAt = Date.now();
    if (timeoutMs === 0) {
      this.idleDeadlineAt = null;
      return;
    }
    this.idleDeadlineAt = this.idleLastResetAt + timeoutMs;
    this.idleTimer = setTimeout(() => {
      this.idleDeadlineAt = null;
      // The fork's host-side stub (lib/subagent-runtime.ts) answers for the pi-subagents package:
      // a child that waits for a slot holds its own session inside the CLI child (#1590 upstream).
      if (!this.forceShutdownOnIdle && (this.isRunning() || hasUnsettledSubagentRun(this.sessionId) || hasActiveSessionLivenessProvider({
        sessionId: this.sessionId,
        sessionFile: this.sessionFile || undefined,
      }))) {
        this.resetIdleTimer();
        return;
      }
      void this.shutdown().catch((error) => {
        console.error("[pi-web] failed to shut down idle session:", error instanceof Error ? error.message : error);
      });
    }, timeoutMs);
  }

  private persistBashOnlySession(): void {
    const manager = this.inner.sessionManager;
    const sessionFile = manager.getSessionFile();
    if (!sessionFile || existsSync(sessionFile)) return;

    const header = manager.getHeader();
    if (!header) return;

    const content = [header, ...manager.getEntries()]
      .map((entry) => JSON.stringify(entry))
      .join("\n") + "\n";
    // pi 1.8 no longer creates the session folder until its own first write.
    mkdirSync(dirname(sessionFile), { recursive: true });
    writeFileSync(sessionFile, content, { encoding: "utf8", flag: "wx" });

    // Pi delays the first flush until a user or assistant message exists.
    // A leading shell command is neither, so mark this SDK manager as
    // flushed after writing its own generated entries.
    (manager as unknown as { flushed: boolean }).flushed = true;
    cacheSessionPath(this.inner.sessionId, sessionFile);
  }

  /**
   * `replayHeld: false` is for a stream that resumes from the event log (eventsSince()): the page
   * already has the dialogs and startup notices, so they are not told again. A resumed stream
   * still requests active tool snapshots: their progress updates are not kept in the log.
   */
  onEvent(listener: EventListener, options: { replayHeld?: boolean; replayActiveTools?: boolean } = {}): () => void {
    if (this.extensionShutdownComplete) {
      listener({ type: "session_ended", sessionId: this.sessionId });
      return () => {};
    }
    this.listeners.add(listener);
    this.lastUsedAt = Date.now();
    if (options.replayHeld === false) {
      if (options.replayActiveTools) for (const event of this.activeToolEvents.values()) listener(event);
      return this.listenerRemover(listener);
    }
    for (const event of this.pendingUiRequests.values()) listener(event);
    for (const event of this.activeToolEvents.values()) listener(event);
    for (const event of this.startupNotices ?? []) listener(event);
    return this.listenerRemover(listener);
  }

  private listenerRemover(listener: EventListener): () => void {
    return () => {
      if (!this.listeners.delete(listener)) return;
      this.lastUsedAt = Date.now();
      if (this.listeners.size === 0) this.onUnwatchedCallback?.();
    };
  }

  /** The event log's name and last number, for a stream's `connected` frame. */
  get eventEpoch(): string {
    return this.eventLog.epoch;
  }

  get lastEventSeq(): number {
    return this.eventLog.lastSeq;
  }

  /** The logged events after a page's last seen one, or null when it must start over from a snapshot. */
  eventsSince(epoch: string, seq: number): LoggedAgentEvent[] | null {
    return this.eventLog.since(epoch, seq);
  }

  onUnwatched(cb: () => void): void {
    this.onUnwatchedCallback = cb;
  }

  /**
   * This wrapper as a candidate for the idle-session cap (lib/idle-session-cap.ts),
   * or null while anything still needs it loaded: a run (isRunning()), an SSE
   * listener, a pending extension dialog, queued composer messages, an extension
   * liveness provider, or use within the grace period. A session with no file on
   * disk yet is never a candidate: shutting it down would lose it.
   */
  idleCapCandidate(now: number = Date.now()): IdleSessionCandidate | null {
    if (!this.isAlive() || this.isRunning() || this.forceShutdownOnIdle) return null;
    if (this.listeners.size > 0 || this.pendingUiRequests.size > 0 || this.activeCustomUis.size > 0) return null;
    if (this.composerQueue.snapshot().length > 0) return null;
    if (now - this.lastUsedAt < IDLE_SESSION_CAP_GRACE_MS) return null;
    const sessionFile = this.sessionFile;
    if (!sessionFile) return null;
    let bytes: number;
    try {
      bytes = statSync(sessionFile).size;
    } catch {
      return null;
    }
    if (hasActiveSessionLivenessProvider({ sessionId: this.sessionId, sessionFile })) return null;
    return { id: this.sessionId, idleSince: this.lastUsedAt, bytes };
  }

  onDestroy(cb: () => void): void {
    this.onDestroyCallback = cb;
  }

  /**
   * Resolves `true` once the SDK session is disposed, or `false` after `timeoutMs`:
   * session_shutdown hooks are bounded, but a dispose() may still not return.
   */
  waitUntilDisposed(timeoutMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    });
    return Promise.race([this.disposed.then(() => true), timedOut]).finally(() => clearTimeout(timer));
  }

  private async withSessionReplacement<T>(
    replacement: "fork" | "clone",
    operation: () => Promise<T>,
  ): Promise<T> {
    if (this.sessionReplacement) throw new Error("Session is already being copied");
    this.sessionReplacement = replacement;
    try {
      return await operation();
    } finally {
      if (this._alive) this.sessionReplacement = null;
    }
  }

  private isSessionRunningForReplacement(): boolean {
    return this.inner.isBashRunning
      || this.inner.isStreaming
      || this.inner.isCompacting
      || this.pendingPromptCount > 0;
  }

  private async shutdownAfterSessionReplacement(replacement: "fork" | "clone"): Promise<void> {
    try {
      await this.shutdown();
    } catch (error) {
      console.error(
        `[pi-web] ${replacement} succeeded, but source session shutdown failed:`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  async send(command: Record<string, unknown>): Promise<unknown> {
    const type = command.type as string;
    // A status read (the chat's reconciliation, every few seconds while it runs) would hide the
    // last command that did something; it never resets the idle timer either.
    if (type !== "get_state") {
      this.lastCommandType = typeof type === "string" ? type : null;
      this.lastCommandAt = Date.now();
    }
    if (COUNTED_COMMAND_TYPES.has(type)) recordUsage(`cmd.${type}`);
    const allowedDuringReplacement = COMMANDS_ALLOWED_DURING_SESSION_REPLACEMENT.has(type);
    if (this.sessionReplacement && !allowedDuringReplacement) {
      throw new Error("Session is being copied to a new session");
    }
    if (!this.isAlive()) throw new Error("Session process is closed; send a new prompt to restart it");
    if (SESSION_REPLACEMENT_COMMAND_TYPES.has(type) && this.activeMutatingCommands > 0) {
      throw new Error(`Cannot ${type} while another session command is running`);
    }

    const tracksMutation = !allowedDuringReplacement;
    if (tracksMutation) this.activeMutatingCommands += 1;

    try {
      // Status reconciliation must not postpone forced cleanup after Stop.
      if (type !== "get_state") this.resetIdleTimer();
      if (this.shouldWaitForExtensions(type)) await this.waitForExtensionsBound();
      else if (type === "get_state") await this.waitForStateRead();
      if (!this.isAlive()) throw new Error("Session process is closed");
      if (this.sessionReplacement && !allowedDuringReplacement) {
        throw new Error("Session is being copied to a new session");
      }

      if (type === "prompt" || type === "steer" || type === "follow_up" || type === "queue_composer") {
        const imageError = validateAgentImages(command.images);
        if (imageError) throw new Error(imageError);
      }
      // A session whose folder was deleted outside pi-web stays readable, but a
      // run there would reach the model only for its tools to fail (and `write`
      // to recreate the folder). The pi CLI does not resume such a session
      // either; refuse as /api/agent/new does. (A `!` command already refuses.)
      // Typed, so the route names the folder for the composer (#1422).
      if (type === "prompt" && !existsSync(this.cwd)) {
        throw cwdMissingError(this.cwd);
      }

      switch (type) {
      case "queue_composer":
        return this.composerQueue.enqueue(command.message as string, command.images as PendingComposerMessage["images"]);
      case "take_composer_message":
        return {
          item: this.composerQueue.take(command.id as string),
          pending: this.composerQueue.snapshot(), pendingVersion: this.composerQueue.version,
        };
      case "send_composer_message":
        await this.composerQueue.sendNow(command.id as string);
        return { item: null, pending: this.composerQueue.snapshot(), pendingVersion: this.composerQueue.version };
      case "prompt": {
        // A chat's folder keeps a copy of the text files attached to the message.
        if (this.chatFolder && typeof command.message === "string") {
          saveAttachedFilesToFolder(this.cwd, command.message);
        }
        // Serialize only admission. Once the preceding prompt has either
        // passed or failed preflight, the SDK can atomically decide whether
        // this submission starts a run or joins its streaming queue.
        const releaseAdmission = await this.acquirePromptAdmission();
        try {
          if (this.inner.isBashRunning) {
            throw new Error("Cannot send a prompt while a shell command is running");
          }
          if (this.sideChat) await this.nameSideChat(command.message);
          if (this.extensionUiAbortController.signal.aborted) {
            this.extensionUiAbortController = new AbortController();
          }
          const promptImages = command.images as Array<{ type: "image"; data: string; mimeType: string }> | undefined;
          const streamingBehavior = command.streamingBehavior as "steer" | "followUp" | undefined;
          let preflightAccepted = false;
          let preflightSettled = false;
          let promptSettled = false;
          // A prompt parked behind compaction is answered with `{ queued: true }`:
          // the message is not a sent one yet.
          let parked = false;
          let acceptPreflight!: () => void;
          let rejectPreflight!: (error: unknown) => void;
          const preflight = new Promise<void>((resolve, reject) => {
            // Acceptance owes no completion: only a run does, and its agent_start says so.
            // An extension command pi handles, or input an extension swallows, starts
            // none, and a run the command starts itself may begin after this (#1345).
            acceptPreflight = () => {
              preflightAccepted = true;
              if (preflightSettled) return;
              preflightSettled = true;
              resolve();
            };
            rejectPreflight = (error) => {
              if (preflightSettled) return;
              preflightSettled = true;
              reject(error);
            };
          });
          const finishPrompt = () => {
            if (promptSettled) return;
            promptSettled = true;
            this.pendingPromptCount = Math.max(0, this.pendingPromptCount - 1);
            if (this.pendingPromptCount === 0) {
              this.pendingPromptPreview = null;
              invalidateSessionListCache();
            }
            this.resetIdleTimer();
            // The prompt promise settles AFTER agent_end/agent_settled were
            // broadcast (the SDK resolves it only once the run is fully idle),
            // and pendingPromptCount kept isRunning() true until now. Without
            // this broadcast the last frame on the running-events stream still
            // contains the session id and the sidebar spinner never stops.
            notifyRunningChange();
            this.composerQueue.wake();
            this.notifyAgentRunCompleteIfIdle();
            this.checkExtensionShutdown();
          };

          this.pendingPromptCount += 1;
          // A submitted prompt belongs in the list before MCP/preflight or the
          // SDK's first message. Composer warm-up never enters this path.
          this.pendingPromptPreview ??= {
            text: typeof command.message === "string" ? command.message : "",
            timestamp: Date.now(),
          };
          invalidateSessionListCache();
          // Admission already makes isRunning() true; the SDK's agent_start
          // (and its broadcast) may lag behind preflight by a beat.
          notifyRunningChange();
          // A prompt that may start a run first connects the session's MCP servers and
          // waits for the ones still connecting. The SDK runs before_agent_start before a
          // run has an abort signal, so Stop is honoured here: it ends the wait, and the
          // message is rejected unsent, which returns it to the composer. pi runs an
          // extension command before anything else and starts no run for it: another
          // extension's command skips this, and the built-in `/mcp`, which acts on the
          // registered servers, registers them without waiting (`mcpPromptPreparation()`).
          const mcpPreparation = this.mcpHost && !this.inner.isStreaming
            ? mcpPromptPreparation(typeof command.message === "string" ? command.message : "", this.extensionCommandCandidates())
            : "none";
          if (this.mcpHost && mcpPreparation !== "none") {
            const controller = new AbortController();
            const waited = this.mcpHost.prepareForPrompt(controller.signal, { wait: mcpPreparation === "wait" })
              .catch((error: unknown) => {
                console.error("[pi-web] MCP servers could not be prepared:", error instanceof Error ? error.message : error);
              })
              .then(() => {
                if (!controller.signal.aborted) return;
                finishPrompt();
                throw new Error(MCP_WAIT_STOPPED_MESSAGE);
              });
            const wait = { controller, done: waited.then(() => undefined, () => undefined) };
            this.mcpPromptWait = wait;
            try {
              await waited;
            } finally {
              if (this.mcpPromptWait === wait) this.mcpPromptWait = null;
            }
          }
          // A new prompt, not one queued into a run: what an earlier run's Stop said is over.
          // Not at acceptance: pi accepts a command that awaits a run of its own after that
          // run settled, and the run's Stop must still keep its push and chime away.
          if (!streamingBehavior) this.lastRunAborted = false;
          let prompt: Promise<void>;
          try {
            prompt = this.inner.prompt(command.message as string, {
              ...(promptImages?.length ? { images: promptImages } : {}),
              ...(streamingBehavior ? { streamingBehavior } : {}),
              // Files are serialized as text, but the whole submission is model
              // input. Use the SDK's option to suppress /extension dispatch and
              // skill/template expansion, including outbox deliveries. Plain
              // commands retain the SDK default; input hooks still run normally.
              ...(splitAttachedFiles(command.message as string).files.length > 0 ? { expandPromptTemplates: false } : {}),
              source: "rpc",
              // Match pi's RPC contract: acknowledge only after synchronous prompt
              // validation and extension preflight have accepted the submission.
              // Every disposition (handled, queued, started) is an acceptance; a
              // rejected prompt never calls this and rejects `prompt` instead.
              preflightResult: () => acceptPreflight(),
            });
          } catch (error) {
            finishPrompt();
            throw error;
          }

          void prompt.then(async () => {
            // Compatibility fallback if a future SDK resolves without invoking
            // the internal callback. This waits for the run, but never acks early.
            acceptPreflight();
            const continuation = this.waitForCompactionContinuation();
            if (continuation) await continuation;
            finishPrompt();
            if (!streamingBehavior) this.emit(this.promptDoneEvent());
          }, (error) => {
            // pi's SDK refuses prompts while a manual compaction runs. Park the
            // submission and flush it at compaction end (the TUI's
            // compactionQueuedMessages). An extension command typed meanwhile
            // still runs: the SDK executes commands before it refuses. The parked
            // prompt keeps this admission's count outstanding until it settles,
            // so the wrapper cannot idle out from under it.
            if (!preflightAccepted && isCompactionInProgressError(error)) {
              this.parkDuringCompaction({
                message: command.message as string,
                images: promptImages,
                streamingBehavior,
                settle: finishPrompt,
              });
              parked = true;
              acceptPreflight();
              // The refusal can land after that compaction's end already flushed.
              if (!this.inner.isCompacting) this.flushParkedPrompts();
              return;
            }
            rejectPreflight(error);
            finishPrompt();
            invalidateSessionListCache();
            // A preflight rejection is returned by the POST itself. Only an
            // unexpected failure after acceptance needs the asynchronous event.
            if (preflightAccepted) {
              this.emit({
                type: "prompt_error",
                errorMessage: error instanceof Error ? error.message : String(error),
              });
              if (!streamingBehavior) this.emit(this.promptDoneEvent());
            }
          }).catch((error) => {
            console.error(
              "[pi-web] prompt completion handler failed:",
              error instanceof Error ? error.message : error,
            );
          });

          await preflight;
          return parked ? { queued: true } : null;
        } finally {
          releaseAdmission();
        }
      }

      case "abort_retry":
        // Cancel an in-flight auto-retry backoff without aborting the whole run.
        this.inner.abortRetry?.();
        return null;

      case "abort": {
        this.stopRequested = true;
        this.parkedStopWaits += 1;
        for (const entry of this.parkedDuringCompaction) entry.recallOnly = true;
        try {
          this.composerQueue.pause();
          this.forceShutdownOnIdle = true;
          // Arm the forced cleanup now: the reset above ran before this flag,
          // and the final reset only runs once the SDK run has unwound.
          this.resetIdleTimer();
          // Stop must unwind extension commands that have not started the agent yet.
          this.extensionUiAbortController.abort(new DOMException("Extension UI cancelled by Stop", "AbortError"));
          // A prompt still waiting for MCP servers is withdrawn before it starts a run.
          if (this.mcpPromptWait) {
            const wait = this.mcpPromptWait;
            wait.controller.abort();
            await wait.done;
          }
          // pi's TUI clears every queue before it aborts (Esc, `restoreQueuedMessagesToEditor`)
          // and puts the texts in the editor: left queued, a steer the stopped run would
          // take at its next turn boundary was still sent, and the rest went out with the
          // next prompt. Prompts parked behind a compaction come back too: Stop ends the
          // compaction, whose end would send them.
          const cleared = await this.inner.clearQueue();
          this.pendingQueueRecall.steering.push(...cleared.steering);
          this.pendingQueueRecall.followUp.push(...cleared.followUp);
          if (cleared.steering.length || cleared.followUp.length) this.emitQueueUpdate();
          await this.withFinalIdleReset(() => this.inner.abort());
          const recalled = this.recallParkedPrompts();
          const steering = [...this.pendingQueueRecall.steering, ...recalled.steering];
          const followUp = [...this.pendingQueueRecall.followUp, ...recalled.followUp];
          this.pendingQueueRecall = { steering: [], followUp: [] };
          if (!steering.length && !followUp.length) return null;
          this.emitQueueUpdate();
          return { steering, followUp, ...(recalled.images ? { images: recalled.images } : {}) };
        } finally {
          this.parkedStopWaits -= 1;
          if (!this.isRunning()) this.forceShutdownOnIdle = false;
        }
      }

      case "get_state": {
        const model = this.inner.model;
        const contextUsage = this.inner.getContextUsage();
        // Replay the CLI's active projection, not the disk tail. A failed
        // query means unknown, never "no record" or a different branch.
        const promptSnapshot = await this.readSystemPromptSnapshot();
        return {
          sessionId: this.inner.sessionId,
          sessionFile: this.inner.sessionFile ?? "",
          streamingMessage: this.inner.agent.state?.streamingMessage,
          // isRunning, isAgentRunActive, isStreaming, isPromptRunning, isCompacting, isBashRunning.
          ...this.runState(),
          autoCompactionEnabled: this.inner.autoCompactionEnabled,
          autoRetryEnabled: this.inner.autoRetryEnabled,
          steeringMode: this.inner.steeringMode,
          followUpMode: this.inner.followUpMode,
          model: model ? { id: model.id, provider: model.provider } : undefined,
          messageCount: 0,
          pendingMessageCount: (this.inner.pendingMessageCount ?? 0) + this.composerQueue.snapshot().length,
          queuedMessages: {
            // pi's queues plus prompts parked while a compaction runs.
            ...this.mergedQueuedMessages(),
            pending: this.composerQueue.snapshot(),
            pendingVersion: this.composerQueue.version,
          },
          contextUsage: contextUsage
            ? { percent: contextUsage.percent, contextWindow: contextUsage.contextWindow, tokens: contextUsage.tokens }
            : null,
          // Computed from the live entries on every read, like `GET /api/sessions/[id]`
          // does for a snapshot: the SDK's stats carry no active time, and a panel that
          // kept a snapshot while messages streamed in showed the pre-gap value for the
          // rest of the run, however long it lasted (#1334).
          totalActiveMs: computeLiveSessionTotalActiveMs(this.inner.sessionManager),
          // Recorded CLI composition, configured base only, confirmed absence,
          // or unknown on a failed read. A transcript is not provider receipt.
          systemPrompt: promptSnapshot.text,
          systemPromptStatus: promptSnapshot.status,
          thinkingLevel: this.inner.agent.state?.thinkingLevel ?? "off",
          extensionStatuses: this.getExtensionStatuses(),
          extensionWidgets: this.getExtensionWidgets(),
          routedModel: this.getRoutedModel(),
          cacheWarming: this.getCacheWarming(),
        };
      }

      case "set_model": {
        const { provider, modelId } = command as { provider: string; modelId: string };
        // As pi's /model, which refreshes before listing: re-read models.json even for a known id,
        // so reselecting a model applies a saved edit of it (#1273). Like the TUI, a failed or
        // timed-out refresh leaves the cached definitions in use.
        await this.inner.modelRuntime.refresh({
          allowNetwork: false,
          providers: [provider],
          signal: AbortSignal.timeout(MODEL_REFRESH_TIMEOUT_MS),
        }).catch(() => undefined);
        const model = this.inner.modelRuntime.getModel(provider, modelId);
        if (!model) {
          throw this.chatOnly && findDeferredModel(this.inner.modelRuntime as ModelRuntime, provider, modelId)
            ? chatOnlyExtensionModelError(provider, modelId)
            : new Error(`Model not found: ${provider}/${modelId}`);
        }
        const previous = this.inner.model;
        // Reselecting an unchanged model writes nothing.
        if (isDeepStrictEqual(previous, model)) return { id: model.id, provider: model.provider };
        const sameId = previous?.provider === model.provider && previous.id === model.id;
        const thinkingLevel = this.inner.agent.state?.thinkingLevel;
        await this.inner.setModel(model);
        // A reselect to apply an edit is not a new model choice: keep the level (clamped by the SDK).
        if (sameId && thinkingLevel) this.inner.setThinkingLevel(thinkingLevel);
        invalidateModelsCache();
        invalidateSessionListCache();
        return { id: model.id, provider: model.provider };
      }

      case "fork": {
        if (this.inner.isBashRunning) {
          throw new Error("Cannot fork while a shell command is running");
        }
        this.refuseForkOfSideChat();
        // Forking copies finished entries from disk into a new file and never
        // touches this AgentSession, so a running source keeps its run. Only an
        // idle source is shut down, because the browser moves to the child.
        const keepSource = this.isSessionRunningForReplacement();
        return this.withSessionReplacement("fork", async () => {
          const entryId = command.entryId as string;
          const sessionManager = this.inner.sessionManager;
          const currentSessionFile = this.inner.sessionFile;

          if (!sessionManager.isPersisted()) return { cancelled: true };
          if (!currentSessionFile) throw new Error("Persisted session is missing a session file");

          const entry = sessionManager.getEntry(entryId);
          if (!entry) throw new Error("Invalid entry ID for forking");

          const { newSessionId } = this.writeForkedSession(entry.parentId ?? null);
          if (!keepSource) await this.shutdownAfterSessionReplacement("fork");
          return { cancelled: false, newSessionId };
        });
      }

      case "fork_branch": {
        if (this.inner.isBashRunning) {
          throw new Error("Cannot fork while a shell command is running");
        }
        this.refuseForkOfSideChat();
        const entryId = command.entryId as string;
        const sessionManager = this.inner.sessionManager;
        const currentSessionFile = this.inner.sessionFile;
        if (!sessionManager.isPersisted()) return { cancelled: true };
        if (!currentSessionFile) throw new Error("Persisted session is missing a session file");
        if (!sessionManager.getEntry(entryId)) throw new Error("Invalid entry ID for forking");
        if (!existsSync(currentSessionFile)) throw new Error(UNSAVED_SESSION_FORK_ERROR);

        const sessionDir = sessionManager.getSessionDir();
        const sourceManager = SessionManager.open(currentSessionFile, sessionDir);
        const forkedPath = sourceManager.createBranchedSession(entryId);
        if (!forkedPath) throw new Error("Failed to create forked session");

        const newSessionId = SessionManager.open(forkedPath, sessionDir).getSessionId();
        cacheSessionPath(newSessionId, forkedPath);
        invalidateSessionListCache();
        return { cancelled: false, newSessionId };
      }

      case "clone": {
        if (this.isSessionRunningForReplacement()) {
          throw new Error("Cannot clone while the session is running");
        }
        this.refuseForkOfSideChat();
        const sessionManager = this.inner.sessionManager;
        const currentSessionFile = this.inner.sessionFile;
        const leafId = typeof command.leafId === "string" ? command.leafId
          : this.inner.getActiveEntries ? (await this.inner.getActiveEntries()).leafId
          : sessionManager.getLeafId();
        const branchHasAssistant = leafId && sessionManager.getBranch(leafId).some(
          (entry) => entry.type === "message" && entry.message.role === "assistant",
        );

        if (!currentSessionFile || !existsSync(currentSessionFile)) return { cancelled: true };
        if (!leafId || !branchHasAssistant) return { cancelled: true };

        return this.withSessionReplacement("clone", async () => {
          const sessionDir = sessionManager.getSessionDir();
          const sourceManager = SessionManager.open(currentSessionFile, sessionDir);
          const clonedPath = sourceManager.createBranchedSession(leafId);
          if (!clonedPath || !existsSync(clonedPath)) throw new Error("Failed to clone current session branch");

          const newSessionId = SessionManager.open(clonedPath, sessionDir).getSessionId();
          cacheSessionPath(newSessionId, clonedPath);
          invalidateSessionListCache();
          await this.shutdownAfterSessionReplacement("clone");
          return { cancelled: false, newSessionId };
        });
      }

      case "navigate_tree": {
        if (this.inner.isBashRunning) {
          throw new Error("Cannot navigate while a shell command is running");
        }
        // `summarize` asks pi to summarize the branch being left onto the target (pi's
        // "Summarize branch?" in /tree); the request blocks until the summary is written,
        // and abort_branch_summary answers it with { cancelled: true, aborted: true }.
        return this.navigateTreeKeepingToolSelection(command.targetId as string, {
          ...(command.summarize === true ? { summarize: true } : {}),
          ...(typeof command.customInstructions === "string" && command.customInstructions.trim()
            ? { customInstructions: command.customInstructions.trim() }
            : {}),
        });
      }

      case "abort_branch_summary": {
        this.inner.abortBranchSummary?.();
        return null;
      }

      case "set_thinking_level": {
        // 0.86: setThinkingLevel clamps to getAvailableThinkingLevels() and
        // DeepSeek-compat models include their mapped levels in that list —
        // no manual state force-back needed anymore.
        this.inner.setThinkingLevel(command.level as string);
        invalidateSessionListCache();
        return null;
      }

      case "compact": {
        try {
          return await this.withFinalIdleReset(() =>
            (this.compactWithoutContinuation ?? this.inner.compact.bind(this.inner))(command.customInstructions as string | undefined)
          );
        } finally {
          invalidateSessionListCache();
        }
      }

      case "set_session_name": {
        const name = (command.name as string | undefined)?.trim();
        if (!name) throw new Error("Session name cannot be empty");
        // The CLI engine answers only after the child wrote the name; awaiting
        // it keeps the list refresh from republishing the old name and makes a
        // rejected rename reach the caller instead of looking successful.
        await this.inner.setSessionName(name);
        invalidateSessionListCache();
        return null;
      }

      case "get_session_stats": {
        return {
          ...this.inner.getSessionStats(),
          sessionName: this.inner.sessionManager.getSessionName(),
          costBreakdown: getUsageCostBreakdown(this.inner.sessionManager.getEntries() as unknown as SessionEntry[]),
          cacheWarming: this.getCacheWarming(),
        };
      }

      case "get_last_assistant_text": {
        return { text: this.inner.getLastAssistantText() ?? "" };
      }

      case "set_auto_compaction": {
        this.inner.setAutoCompactionEnabled(command.enabled as boolean);
        return null;
      }

      case "clear_queue": {
        // Full clear only: pi has no single-item dequeue, and clear+requeue
        // races against the agent loop pulling messages mid-flight. Prompts
        // parked during compaction come back too, as the TUI's clearAllQueues().
        const cleared = await this.inner.clearQueue();
        const pending = this.pendingQueueRecall;
        this.pendingQueueRecall = { steering: [], followUp: [] };
        const recalled = this.recallParkedPrompts();
        this.emitQueueUpdate();
        return {
          steering: [...pending.steering, ...cleared.steering, ...recalled.steering],
          followUp: [...pending.followUp, ...cleared.followUp, ...recalled.followUp],
          ...(recalled.images ? { images: recalled.images } : {}),
        };
      }

      case "steer": {
        // Legacy queue commands also use prompt admission for file-bearing
        // submissions: steer()/followUp() always expand templates in the SDK.
        if (splitAttachedFiles(command.message as string).files.length > 0) {
          await this.send({ ...command, type: "prompt", streamingBehavior: "steer" });
          return null;
        }
        const steerImages = command.images as Array<{ type: "image"; data: string; mimeType: string }> | undefined;
        await this.inner.steer(command.message as string, steerImages?.length ? steerImages : undefined);
        return null;
      }

      case "follow_up": {
        if (splitAttachedFiles(command.message as string).files.length > 0) {
          await this.send({ ...command, type: "prompt", streamingBehavior: "followUp" });
          return null;
        }
        const followImages = command.images as Array<{ type: "image"; data: string; mimeType: string }> | undefined;
        await this.inner.followUp(command.message as string, followImages?.length ? followImages : undefined);
        return null;
      }

      case "get_tools": {
        // The CLI engine's list comes from the child's real state: refresh
        // before answering so the picker never shows a stale universe.
        await this.inner.refreshTools?.();
        // A hidden tool is withdrawn: pi ignores it when setting the active tools. A chat
        // never lists the coding tools it blocks.
        const all: ToolInfo[] = this.inner.getAllTools().filter((t) => (
          t.exposure !== "hidden" && !(this.chatWorkspace && chatBlockedToolNames(this.chatFolder).has(t.name))
        ));
        const active = new Set<string>(this.inner.getActiveToolNames());
        // The definition's description is not always what the model gets: `prepareLoadout`
        // hooks rewrite the declared ones (codemode lists its nested tools and the MCP types).
        const declared = new Map((this.inner.agent.state?.tools ?? []).map((t) => [t.name, t.description]));
        // Active and callable, but requests leave the declaration out: codemode's "only" mode
        // does this to active `direct` tools. The set is private to pi 0.99's AgentSession.
        const hiddenDeclarations: unknown = Reflect.get(this.inner, "_hiddenDeclarations");
        const hidden = hiddenDeclarations instanceof Set ? hiddenDeclarations : new Set<unknown>();
        return all.map((t) => ({
          ...t,
          description: declared.get(t.name) ?? t.description,
          active: active.has(t.name),
          declarationHidden: hidden.has(t.name),
        }));
      }

      case "get_commands": {
        const commands: SlashCommandInfo[] = [];
        for (const registered of this.inner.extensionRunner.getRegisteredCommands()) {
          commands.push({
            name: registered.invocationName,
            description: registered.description,
            source: "extension",
            sourceInfo: registered.sourceInfo,
          });
        }
        for (const template of this.inner.promptTemplates) {
          commands.push({
            name: template.name,
            description: template.description,
            source: "prompt",
            sourceInfo: template.sourceInfo,
          });
        }
        for (const skill of this.inner.resourceLoader.getSkills().skills) {
          commands.push({
            name: `skill:${skill.name}`,
            description: skill.description,
            source: "skill",
            sourceInfo: skill.sourceInfo,
          });
        }
        return { commands };
      }

      case "set_tools": {
        if (this.chatWorkspace || this.chatUnlocked) {
          throw new Error("Chats have no tools. Open a project to change the tool preset.");
        }
        if (this.sideChat) throw new Error("Side chat tools are fixed when it is forked");
        const toolNames = command.toolNames as string[];
        await this.setActiveToolSelection(toolNames);
        return null;
      }

      case "reload": {
        // A reload invalidates the extension ctx the running turn still holds,
        // and the turn dies at its next extension hook (#1172). pi refuses too.
        if (this.isSessionRunningForReplacement()) {
          throw new Error("Wait for the current response to finish before reloading.");
        }
        if (this.extensionUiAbortController.signal.aborted) {
          this.extensionUiAbortController = new AbortController();
        }
        const activeToolNames = this.inner.getActiveToolNames();
        await this.waitForExtensionsBound();
        this.extensionStatuses.clear();
        this.resetExtensionWidgetsForReload();
        this.syncProjectTrust();
        await this.inner.reload();
        this.reportReloadIssues();
        // pi rebuilds from the tools active before, then extensions adjust them as they start
        // again; carry that result so a tool one switched off during reload stays off.
        await this.setActiveToolSelection(activeToolNames);
        if (typeof this.inner.bindExtensions !== "function") {
          this.inner.extensionRunner.setUIContext?.(this.createExtensionUiContext(), EXTENSION_MODE);
        }
        invalidateModelsCache();
        // /reload is how an edited extension is picked up; the provider lists' runtime follows.
        invalidateModelRuntimeWithExtensions();
        return { success: true };
      }

      case "abort_compaction": {
        this.stopRequested = true;
        await this.inner.abortCompaction();
        return null;
      }

      case "extension_ui_response": {
        this.resolveExtensionUiResponse(command as ExtensionUiResponse);
        return null;
      }

      case "extension_ui_input": {
        this.handleExtensionUiInput(command.id as string, command.data as string);
        return null;
      }

      case "set_auto_retry": {
        this.inner.setAutoRetryEnabled(command.enabled as boolean);
        return null;
      }

      case "set_steering_mode": {
        this.inner.setSteeringMode?.(command.mode as "all" | "one-at-a-time");
        return null;
      }

      case "set_follow_up_mode": {
        this.inner.setFollowUpMode?.(command.mode as "all" | "one-at-a-time");
        return null;
      }

      case "bash": {
        if (this.chatWorkspace) {
          throw new Error("Shell commands are unavailable in chats. Open a project to run one.");
        }
        // isRunning(), the one definition of busy, rather than a second list of flags that can
        // drift from it (it also covers a manual compaction's queued work).
        if (this.isRunning()) {
          throw new Error("Cannot run a shell command while the session is busy");
        }
        const execution = this.inner.executeBash(
          command.command as string,
          undefined,
          {
            excludeFromContext: command.excludeFromContext as boolean | undefined,
            operations: createProjectCommandBashOperations({
              shellPath: this.inner.settingsManager.getShellPath(),
            }),
          },
        );
        notifyRunningChange();
        try {
          const result = await execution;
          this.persistBashOnlySession();
          return result;
        } finally {
          this.resetIdleTimer();
          invalidateSessionListCache();
          // executeBash emits no start/end SDK events (only output deltas);
          // keep the running-events stream in sync from the RPC boundary.
          notifyRunningChange();
        }
      }

      case "abort_bash": {
        this.stopRequested = true;
        this.composerQueue.pause();
        this.forceShutdownOnIdle = true;
        this.resetIdleTimer();
        await this.inner.abortBash();
        return null;
      }

        default:
          throw new Error(`Unsupported command: ${type}`);
      }
    } finally {
      if (tracksMutation) this.activeMutatingCommands = Math.max(0, this.activeMutatingCommands - 1);
      this.checkExtensionShutdown();
    }
  }

  /**
   * Once, as closing starts and before extensions hear session_shutdown: the
   * MCP host's own handler runs after every other extension's, and one that
   * never returns would leave its records behind (lib/mcp-host.ts).
   */
  private disposeMcpHost(): void {
    if (this.mcpHostDisposed) return;
    this.mcpHostDisposed = true;
    try {
      this.mcpHost?.dispose();
    } catch (error) {
      console.error("[pi-web] MCP host dispose failed:", error instanceof Error ? error.message : error);
    }
  }

  /** Transport failure is terminal, not a successful agent completion. */
  handleProcessExit(code: number | null, signal?: string | null): void {
    if (!this.isAlive()) return;
    this.composerQueue.pause();
    this.agentRunNeedsCompletion = false;
    this.emit({ type: "session_process_exit", code, signal: signal ?? null });
    this.destroy();
    invalidateSessionListCache();
    notifyRunningChange();
  }

  async forceStop(expectedInstanceId: unknown): Promise<void> {
    if (expectedInstanceId !== this.instanceId || !this.isAlive()) {
      throw new Error("Session process changed; refusing to terminate a replacement");
    }
    if (!this.stopRequested || !this.terminateProcess) {
      throw new Error("Request Stop before forcing this session process to terminate");
    }
    this.composerQueue.pause();
    await this.terminateProcess();
  }

  destroy(): void {
    if (!this._alive) return;
    this._alive = false;
    this.composerQueue.dispose();
    if (!this.lifecycleAbort.signal.aborted) this.lifecycleAbort.abort(new Error("AgentSessionWrapper destroyed"));
    this.closingAt ??= Date.now();
    this.disposeMcpHost();
    // Tell attached SSE listeners to drop this instance so the browser
    // EventSource errors and reconnects instead of staying OPEN on a dead wrapper.
    if (!this.extensionShutdownRequested) this.emit({ type: "session_shutdown" });
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleDeadlineAt = null;
    if (this.inner.isBashRunning) void Promise.resolve(this.inner.abortBash()).catch(() => {});
    this.unsubscribe?.();
    this.cancelExtensionUi();
    this.pendingUiResponses.clear();
    this.pendingUiRequests.clear();
    this.activeToolEvents.clear();
    this.clearExtensionWidgets(false);

    const finishDispose = () => {
      try {
        this.inner.dispose();
      } finally {
        this.onDestroyCallback?.();
        // Here rather than in the registry's onDestroy callback, which a replacement swaps out.
        recordSessionClosed(this);
        if (this.extensionShutdownRequested) {
          invalidateSessionPathCache(this.sessionId);
          if (this.sessionFile) invalidateSessionManagerCache(this.sessionFile);
          invalidateSessionListCache();
          this.extensionShutdownComplete = true;
          this.emit({ type: "session_ended", sessionId: this.sessionId });
        }
        this.resolveDisposed();
      }
    };

    // Always emit session_shutdown before dispose, even when callers skip
    // shutdown() (process exit, direct destroy). Await when possible so
    // extension MCP children can reap before the runner is invalidated.
    if (this.sessionShutdownEmitted) {
      finishDispose();
      return;
    }

    this.sessionShutdownEmitted = true;
    const emit = this.inner.extensionRunner?.emit;
    if (typeof emit !== "function") {
      finishDispose();
      return;
    }

    void this.emitSessionShutdown(emit)
      .catch((error) => {
        console.error(
          "[pi-web] session_shutdown before dispose failed:",
          error instanceof Error ? error.message : error,
        );
      })
      .finally(finishDispose);
  }

  async shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    if (!this._alive) return;
    // Closing starts before the first await, so a request that arrives while
    // extensions shut down starts a fresh wrapper instead of prompting this one.
    this.closing = true;
    if (!this.lifecycleAbort.signal.aborted) this.lifecycleAbort.abort(new Error("AgentSessionWrapper shutting down"));
    this.closingAt ??= Date.now();

    this.shutdownPromise = (async () => {
      try {
        try {
          // A session_start handler waiting on a dialog would hold the binding as long as nobody
          // answers it, and idle cleanup runs when nobody is there (#1678): it gets the cancelled
          // answer destroy() gives. Whatever else holds the binding gets the hooks' deadline.
          if (this.extensionBindingPromise && !this.extensionsBound) {
            this.cancelExtensionUi();
            if (await this.raceShutdownDeadline(this.waitForExtensionsBound()) === "timeout") {
              console.warn(
                `[pi-web] extensions did not finish session_start for session ${this.sessionId} within ${SESSION_SHUTDOWN_DEADLINE_MS} ms; shutting it down anyway`,
              );
            }
          }
        } catch (error) {
          console.error(
            "[pi-web] extension binding failed before session shutdown:",
            error instanceof Error ? error.message : error,
          );
        }
        // After binding, so the host's session_start has run and finds nothing to record later.
        this.disposeMcpHost();
        if (!this.sessionShutdownEmitted) {
          this.sessionShutdownEmitted = true;
          const emit = this.inner.extensionRunner?.emit;
          if (typeof emit === "function") await this.emitSessionShutdown(emit);
        }
      } finally {
        this.destroy();
      }
    })();
    return this.shutdownPromise;
  }

  /**
   * Gives extensions at most SESSION_SHUTDOWN_DEADLINE_MS to handle
   * session_shutdown, then returns so the SDK session is disposed and
   * unregistered anyway. Closing an MCP connection has no upper bound: it waits
   * for a token refresh in flight and for a stdio child whose daemonized
   * grandchild may never close stdout.
   */
  private async emitSessionShutdown(
    emit: NonNullable<AgentSessionLike["extensionRunner"]["emit"]>,
  ): Promise<void> {
    // A synchronous throw becomes a rejection, and a rejection that arrives
    // after the deadline is still handled by the race.
    const handled = (async () => {
      await emit.call(this.inner.extensionRunner, { type: "session_shutdown", reason: "quit" });
    })();
    if (await this.raceShutdownDeadline(handled) === "timeout") {
      console.warn(
        `[pi-web] extensions did not finish session_shutdown for session ${this.sessionId} within ${SESSION_SHUTDOWN_DEADLINE_MS} ms; disposing it anyway`,
      );
    }
  }

  /** `work`, or "timeout" once SESSION_SHUTDOWN_DEADLINE_MS has passed; a later rejection of `work` stays handled. */
  private async raceShutdownDeadline(work: Promise<unknown>): Promise<"done" | "timeout"> {
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"timeout">((resolve) => {
      deadlineTimer = setTimeout(() => resolve("timeout"), SESSION_SHUTDOWN_DEADLINE_MS);
      // A quitting process must not wait for an extension's cleanup.
      deadlineTimer.unref?.();
    });
    try {
      return await Promise.race([work.then(() => "done" as const), deadline]);
    } finally {
      clearTimeout(deadlineTimer);
    }
  }

  /** Every open extension dialog and custom overlay gets the answer a closed one gets. */
  private cancelExtensionUi(): void {
    for (const pending of Array.from(this.pendingUiResponses.values())) pending.cancel();
    for (const id of Array.from(this.activeCustomUis.keys())) this.closeCustomUi(id, undefined);
  }

  private resolveExtensionUiResponse(response: ExtensionUiResponse): void {
    const pending = this.pendingUiResponses.get(response.id);
    if (!pending) return;
    pending.resolve(response);
  }

  /**
   * RPC-engine bridge: a dialog raised by an extension inside the pi child.
   * Reuses the pending-UI maps, so a late SSE subscriber sees the dialog on
   * replay and Stop cancels it, exactly like an in-process extension dialog;
   * the caller (lib/pi-rpc/core.ts) returns the response to the child. A
   * timeout or abort resolves with `cancelled` so the child never blocks.
   */
  relayExternalUiRequest(request: {
    id: string;
    method: "select" | "confirm" | "input" | "editor";
    timeout?: number;
    [key: string]: unknown;
  }): Promise<ExtensionUiResponse> {
    const stopSignal = this.extensionUiAbortController.signal;
    if (stopSignal.aborted || !this.isAlive()) {
      return Promise.resolve({ type: "extension_ui_response", id: request.id, cancelled: true });
    }
    const cancelled = (): ExtensionUiResponse => ({ type: "extension_ui_response", id: request.id, cancelled: true });
    // The child enforces its own timeout (it auto-resolves with a default),
    // so the local one only bounds the stale replay window: give it slack.
    const timeout = typeof request.timeout === "number" && request.timeout > 0 ? request.timeout + 2_000 : undefined;

    const fullRequest = {
      type: "extension_ui_request",
      ...request,
      ...(timeout ? { timeout, expiresAt: Date.now() + timeout } : {}),
    } as AgentEvent;

    return new Promise<ExtensionUiResponse>((resolve) => {
      let settled = false;
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timeoutId) clearTimeout(timeoutId);
        stopSignal.removeEventListener("abort", onAbort);
        this.pendingUiRequests.delete(request.id);
        this.pendingUiResponses.delete(request.id);
        if (this.isAlive()) this.emit({ type: "extension_ui_closed", id: request.id });
      };
      const settle = (value: ExtensionUiResponse) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(stopSignal.aborted ? cancelled() : value);
      };
      const onAbort = () => settle(cancelled());

      if (timeout) timeoutId = setTimeout(() => settle(cancelled()), timeout);
      stopSignal.addEventListener("abort", onAbort, { once: true });

      this.pendingUiRequests.set(request.id, fullRequest);
      this.pendingUiResponses.set(request.id, {
        resolve: (response) => settle(response),
        cancel: () => settle(cancelled()),
      });
      this.emit(fullRequest);
      // A dialog the child raises is as blocking as an in-process one, and the
      // user may be away from the screen: same push, same filtering.
      this.notifyAttentionNeeded(fullRequest as unknown as ExtensionUiRequestBody);
    });
  }

  /**
   * RPC-engine bridge: fire-and-forget UI from the child's extensions
   * (notify / setStatus / setWidget / setTitle / set_editor_text). The record
   * is emitted as-is — the wire shape is the same family as the in-process
   * events — while status and widget maps stay in sync for `get_state`.
   */
  relayExternalUiEvent(event: AgentEvent & { method?: string }): void {
    if (!this.isAlive()) return;
    switch (event.method) {
      case "setStatus": {
        const key = event.statusKey;
        if (typeof key === "string") {
          const text = event.statusText;
          if (typeof text === "string") this.extensionStatuses.set(key, text);
          else this.extensionStatuses.delete(key);
        }
        break;
      }
      case "setWidget": {
        const key = event.widgetKey;
        if (typeof key === "string") {
          this.extensionWidgetGenerations.set(key, (this.extensionWidgetGenerations.get(key) ?? 0) + 1);
          const lines = event.widgetLines;
          if (Array.isArray(lines) && lines.every((line) => typeof line === "string")) {
            this.extensionWidgets.set(key, {
              key,
              lines,
              placement: event.widgetPlacement === "belowEditor" ? "belowEditor" : "aboveEditor",
            });
          } else {
            this.extensionWidgets.delete(key);
          }
        }
        break;
      }
      default:
        // notify / setTitle / set_editor_text: stateless, the event carries everything.
        break;
    }
    this.emit(event);
  }

  private getRoutedModel(): RoutedModelInfo | undefined {
    const routed = this.inner.routedModel;
    if (!routed) return undefined;
    return {
      provider: routed.model.provider,
      id: routed.model.id,
      ...(routed.thinkingLevel ? { thinkingLevel: routed.thinkingLevel } : {}),
    };
  }

  private async readSystemPromptSnapshot(): Promise<{ status: "recorded" | "configured" | "none" | "unknown"; text: string }> {
    try {
      const snapshot = this.inner.getActiveEntries
        ? await this.inner.getActiveEntries({ timeoutMs: 10_000 })
        : { entries: this.inner.sessionManager.getEntries(), leafId: this.inner.sessionManager.getLeafId() };
      const replayed = extractActiveSystemPrompt(snapshot.entries as Parameters<typeof extractActiveSystemPrompt>[0], snapshot.leafId);
      // Recorded CLI composition takes precedence, even for custom bases.
      if (replayed.recorded) return { status: "recorded", text: replayed.text };
      if (this.exactSystemPrompt) return { status: "configured", text: this.exactSystemPrompt() };
      return { status: "none", text: "" };
    } catch {
      // Liveness polling must still work if prompt inspection is unavailable.
      return { status: "unknown", text: "" };
    }
  }

  private getCacheWarming(): CacheWarmingInfo | undefined {
    // Structural fakes and pre-0.86 sessions have no cache warming to report.
    const mode = this.inner.settingsManager?.getCacheWarmingMode?.();
    if (!mode) return undefined;
    const status = this.inner.cacheWarmingStatus;
    return {
      mode,
      ...(status ? { status: structuredClone(status) } : {}),
    };
  }

  private getExtensionStatuses(): Array<{ key: string; text: string }> {
    return Array.from(this.extensionStatuses, ([key, text]) => ({ key, text }));
  }

  private getExtensionWidgets(): ExtensionWidgetItem[] {
    return Array.from(this.extensionWidgets.values());
  }

  private nextExtensionWidgetGeneration(key: string): number {
    const generation = (this.extensionWidgetGenerations.get(key) ?? 0) + 1;
    this.extensionWidgetGenerations.set(key, generation);
    return generation;
  }

  private disposeExtensionWidgetComponent(component: unknown): void {
    if (!component || (typeof component !== "object" && typeof component !== "function")) return;
    const dispose = (component as { dispose?: unknown }).dispose;
    if (typeof dispose !== "function") return;
    try {
      dispose.call(component);
    } catch {
      // Ignore dispose errors from extension widgets.
    }
  }

  private emitExtensionWidgetClear(key: string): void {
    this.emit({
      type: "extension_ui_request",
      id: randomUUID(),
      method: "setWidget",
      widgetKey: key,
      widgetLines: undefined,
      widgetPlacement: undefined,
    } as ExtensionUiRequest as AgentEvent);
  }

  private clearExtensionWidget(key: string, emitClear = true): number {
    const generation = this.nextExtensionWidgetGeneration(key);

    const active = this.activeExtensionWidgets.get(key);
    this.activeExtensionWidgets.delete(key);
    this.extensionWidgets.delete(key);
    if (active) this.disposeExtensionWidgetComponent(active.component);
    if (this.extensionWidgetGenerations.get(key) !== generation) return generation;
    if (emitClear) this.emitExtensionWidgetClear(key);
    return generation;
  }

  private clearExtensionWidgets(emitClear: boolean): void {
    const keys = new Set([
      ...this.extensionWidgets.keys(),
      ...this.activeExtensionWidgets.keys(),
    ]);
    for (const key of keys) this.clearExtensionWidget(key, emitClear);
  }

  private resetExtensionWidgetsForReload(): void {
    this.extensionWidgetsResetting = true;
    try {
      const factoryKeys = [...this.activeExtensionWidgets.keys()];
      for (const key of factoryKeys) this.clearExtensionWidget(key);
      // Keep the existing array-widget reload behavior: snapshots are reset and
      // the next extension session_start repopulates them.
      this.extensionWidgets.clear();
    } finally {
      this.extensionWidgetsResetting = false;
    }
  }

  private emitExtensionWidgetError(key: string, error: unknown): void {
    this.emit({
      type: "extension_error",
      extensionPath: `extension-widget:${key}`,
      event: "setWidget",
      error: error instanceof Error ? error.message : String(error),
    });
  }

  private failExtensionWidget(
    key: string,
    generation: number,
    error: unknown,
    clearEmitted: boolean,
    component?: unknown,
  ): void {
    if (this.extensionWidgetGenerations.get(key) !== generation) {
      this.disposeExtensionWidgetComponent(component);
      return;
    }

    const active = this.activeExtensionWidgets.get(key);
    let shouldEmitClear = !clearEmitted;
    if (active?.generation === generation) {
      shouldEmitClear = active.rendered || !active.clearEmitted;
      this.activeExtensionWidgets.delete(key);
      this.disposeExtensionWidgetComponent(active.component);
    } else {
      this.disposeExtensionWidgetComponent(component);
    }
    if (this.extensionWidgetGenerations.get(key) !== generation) {
      this.emitExtensionWidgetError(key, error);
      return;
    }
    this.extensionWidgets.delete(key);
    if (shouldEmitClear) this.emitExtensionWidgetClear(key);
    this.emitExtensionWidgetError(key, error);
  }

  private renderExtensionWidget(active: ActiveExtensionWidget): void {
    if (
      this.activeExtensionWidgets.get(active.key) !== active
      || this.extensionWidgetGenerations.get(active.key) !== active.generation
    ) return;

    let lines: unknown;
    try {
      lines = active.component.render(DEFAULT_CUSTOM_UI_COLUMNS);
    } catch (error) {
      this.failExtensionWidget(active.key, active.generation, error, active.clearEmitted);
      return;
    }
    if (!Array.isArray(lines) || !lines.every((line) => typeof line === "string")) {
      this.failExtensionWidget(
        active.key,
        active.generation,
        new Error("Extension widget render must return string[]"),
        active.clearEmitted,
      );
      return;
    }
    if (
      this.activeExtensionWidgets.get(active.key) !== active
      || this.extensionWidgetGenerations.get(active.key) !== active.generation
    ) return;

    const widgetLines = lines as string[];
    this.extensionWidgets.set(active.key, {
      key: active.key,
      lines: widgetLines,
      placement: active.placement,
    });
    active.rendered = true;
    this.emit({
      type: "extension_ui_request",
      id: randomUUID(),
      method: "setWidget",
      widgetKey: active.key,
      widgetLines,
      widgetPlacement: active.placement,
    } as ExtensionUiRequest as AgentEvent);
  }

  private setExtensionWidgetFactory(
    key: string,
    factory: ExtensionWidgetFactory,
    options?: { placement?: "aboveEditor" | "belowEditor" },
  ): void {
    const hadPrevious = this.extensionWidgets.has(key) || this.activeExtensionWidgets.has(key);
    const generation = this.clearExtensionWidget(key, hadPrevious);
    if (this.extensionWidgetGenerations.get(key) !== generation) return;
    const tui = createHeadlessCustomUiTui(() => {
      const active = this.activeExtensionWidgets.get(key);
      if (active?.generation === generation) this.renderExtensionWidget(active);
    }, DEFAULT_CUSTOM_UI_COLUMNS);

    let component: unknown;
    try {
      component = factory(tui, extensionUiTheme());
    } catch (error) {
      this.failExtensionWidget(key, generation, error, hadPrevious);
      return;
    }
    if (this.extensionWidgetGenerations.get(key) !== generation) {
      this.disposeExtensionWidgetComponent(component);
      return;
    }
    if (
      !component
      || (typeof component !== "object" && typeof component !== "function")
      || typeof (component as { render?: unknown }).render !== "function"
    ) {
      this.failExtensionWidget(
        key,
        generation,
        new Error("Extension widget factory must return a component with render(width)"),
        hadPrevious,
        component,
      );
      return;
    }

    const active: ActiveExtensionWidget = {
      key,
      component: component as ExtensionWidgetComponent,
      placement: options?.placement ?? "aboveEditor",
      generation,
      clearEmitted: hadPrevious,
      rendered: false,
    };
    this.activeExtensionWidgets.set(key, active);
    this.renderExtensionWidget(active);
  }

  private getCustomUiWidth(options: unknown): number {
    if (!options || typeof options !== "object") return DEFAULT_CUSTOM_UI_COLUMNS;
    const overlayOptions = (options as { overlayOptions?: unknown }).overlayOptions;
    const resolved = typeof overlayOptions === "function" ? overlayOptions() : overlayOptions;
    if (!resolved || typeof resolved !== "object") return DEFAULT_CUSTOM_UI_COLUMNS;
    const width = (resolved as { width?: unknown }).width;
    return typeof width === "number" && Number.isFinite(width)
      ? Math.max(40, Math.min(140, Math.round(width)))
      : 92;
  }

  private emitCustomUiRender(id: string, custom: ActiveCustomUi): void {
    let lines: string[];
    try {
      lines = custom.component.render(custom.width);
    } catch (error) {
      lines = [`Extension custom UI render failed: ${error instanceof Error ? error.message : String(error)}`];
    }
    const event = {
      type: "extension_ui_request",
      id,
      method: "custom",
      lines,
    } as ExtensionUiRequest as AgentEvent;
    this.pendingUiRequests.set(id, event);
    this.emit(event);
  }

  private closeCustomUi(id: string, value: unknown): void {
    const custom = this.activeCustomUis.get(id);
    if (!custom || custom.settled) return;
    custom.settled = true;
    this.activeCustomUis.delete(id);
    this.pendingUiRequests.delete(id);
    try {
      custom.component.dispose?.();
    } catch {
      // Ignore dispose errors from extension UI components.
    }
    this.emit({
      type: "extension_ui_request",
      id,
      method: "custom",
      lines: [],
      closed: true,
    } as ExtensionUiRequest as AgentEvent);
    custom.resolve(value);
  }

  private handleExtensionUiInput(id: string, data: string): void {
    const custom = this.activeCustomUis.get(id);
    if (!custom || typeof data !== "string") return;
    try {
      custom.component.handleInput?.(data);
      if (this.activeCustomUis.has(id)) this.emitCustomUiRender(id, custom);
    } catch (error) {
      this.closeCustomUi(id, undefined);
      this.emit({
        type: "extension_error",
        extensionPath: `custom-ui:${id}`,
        event: "custom_ui_input",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private requestExtensionCustomUi<T>(
    factory: unknown,
    options?: unknown,
  ): Promise<T> {
    if (typeof factory !== "function") return Promise.resolve(undefined as T);
    if (!this._alive) return Promise.reject(closedSessionUiError());

    const stopSignal = this.extensionUiAbortController.signal;
    if (stopSignal.aborted) return Promise.reject(stopSignal.reason);

    const id = randomUUID();
    const width = this.getCustomUiWidth(options);

    return new Promise<T>((resolve, reject) => {
      let completed = false;
      const tui = createHeadlessCustomUiTui(
        () => {
          const custom = this.activeCustomUis.get(id);
          if (custom) this.emitCustomUiRender(id, custom);
        },
        width,
      );
      const finish = (value: T) => {
        if (completed) return;
        completed = true;
        stopSignal.removeEventListener("abort", onStop);
        if (stopSignal.aborted) reject(stopSignal.reason);
        else resolve(value);
      };
      const done = (value: T) => {
        if (this.activeCustomUis.has(id)) {
          this.closeCustomUi(id, value);
        } else {
          finish(value);
        }
      };
      const onStop = () => done(undefined as T);
      stopSignal.addEventListener("abort", onStop, { once: true });

      Promise.resolve()
        .then(() => completed ? undefined : factory(tui, extensionUiTheme(), CUSTOM_UI_KEYBINDINGS, done))
        .then((component) => {
          if (completed) {
            try {
              (component as CustomUiComponent | undefined)?.dispose?.();
            } catch {
              // Ignore dispose errors from a component completed before mounting.
            }
            return;
          }
          if (!component || typeof component !== "object" || typeof (component as CustomUiComponent).render !== "function") {
            finish(undefined as T);
            return;
          }
          const custom: ActiveCustomUi = {
            component: component as CustomUiComponent,
            width,
            resolve: (value) => finish(value as T),
            settled: false,
          };
          this.activeCustomUis.set(id, custom);
          this.emitCustomUiRender(id, custom);
          // Once per dialog: it re-renders on every keypress and redraw.
          this.notifyAttentionNeeded({ method: "custom" });
        })
        .catch((error) => {
          if (completed) return;
          this.emit({
            type: "extension_error",
            extensionPath: `custom-ui:${id}`,
            event: "custom_ui",
            error: error instanceof Error ? error.message : String(error),
          });
          finish(undefined as T);
        });
    });
  }

  private requestExtensionUi<T>(
    request: ExtensionUiRequestBody,
    defaultValue: T,
    parseResponse: (response: ExtensionUiResponse) => T,
    rawTimeout?: number,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) return Promise.resolve(defaultValue);
    // As pi's TUI (`opts.timeout > 0`, counted down in seconds): only a positive number is a
    // deadline, and a huge one (Infinity, Number.MAX_SAFE_INTEGER) waits for the person.
    const timeout = typeof rawTimeout === "number" && rawTimeout > 0 && Number.isFinite(rawTimeout) ? rawTimeout : undefined;
    // Past destroy() nobody can answer: a session_start the shutdown deadline cut short goes on,
    // and is refused at once, as after Stop. A cancelled answer would let a handler that asks
    // until it is answered spin the server forever.
    if (!this._alive) return Promise.reject(closedSessionUiError());
    const stopSignal = this.extensionUiAbortController.signal;
    if (stopSignal.aborted) return Promise.reject(stopSignal.reason);
    const abortSignal = signal ? AbortSignal.any([signal, stopSignal]) : stopSignal;

    const id = randomUUID();
    const deadline = Date.now() + (timeout ?? 0);
    const fullRequest = {
      type: "extension_ui_request",
      id,
      ...request,
      ...(timeout ? { timeout, expiresAt: deadline } : {}),
    };

    return new Promise((resolve, reject) => {
      let settled = false;
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timeoutId) clearTimeout(timeoutId);
        abortSignal.removeEventListener("abort", onAbort);
        this.pendingUiRequests.delete(id);
        this.pendingUiResponses.delete(id);
        this.emit({ type: "extension_ui_closed", id });
      };
      const settle = (value: T) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (stopSignal.aborted) reject(stopSignal.reason);
        else resolve(value);
      };
      const onAbort = () => settle(defaultValue);

      // setTimeout fires after 1 ms past 2^31 - 1 ms, so a long deadline is waited in steps.
      const armTimeout = () => {
        const left = deadline - Date.now();
        timeoutId = left <= MAX_TIMER_MS
          ? setTimeout(() => settle(defaultValue), Math.max(0, left))
          : setTimeout(armTimeout, MAX_TIMER_MS);
      };
      if (timeout) armTimeout();
      abortSignal.addEventListener("abort", onAbort, { once: true });

      this.pendingUiRequests.set(id, fullRequest as AgentEvent);
      this.pendingUiResponses.set(id, {
        resolve: (response) => settle(parseResponse(response)),
        cancel: () => settle(defaultValue),
      });
      this.emit(fullRequest as AgentEvent);
      this.notifyAttentionNeeded(request);
    });
  }

  private createExtensionUiContext(): ExtensionUiContextLike {
    return {
      select: (title, options, opts) => this.requestExtensionUi(
        { method: "select", title, options },
        undefined,
        (response) => "value" in response ? response.value : undefined,
        opts?.timeout,
        opts?.signal,
      ),
      confirm: (title, message, opts) => this.requestExtensionUi(
        { method: "confirm", title, message },
        false,
        (response) => "confirmed" in response ? response.confirmed : false,
        opts?.timeout,
        opts?.signal,
      ),
      input: (title, placeholder, opts) => this.requestExtensionUi(
        { method: "input", title, ...(placeholder !== undefined ? { placeholder } : {}) },
        undefined,
        (response) => "value" in response ? response.value : undefined,
        opts?.timeout,
        opts?.signal,
      ),
      editor: (title, prefill, opts) => this.requestExtensionUi(
        { method: "editor", title, ...(prefill !== undefined ? { prefill } : {}) },
        undefined,
        (response) => "value" in response ? response.value : undefined,
        opts?.timeout,
        opts?.signal,
      ),
      notify: (message, type) => {
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "notify",
          message,
          notifyType: type,
        } as ExtensionUiRequest as AgentEvent);
      },
      onTerminalInput: () => () => {},
      setStatus: (key, text) => {
        if (text === undefined) this.extensionStatuses.delete(key);
        else this.extensionStatuses.set(key, text);
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "setStatus",
          statusKey: key,
          statusText: text,
        } as ExtensionUiRequest as AgentEvent);
      },
      setWorkingMessage: () => {},
      setWorkingVisible: () => {},
      setWorkingIndicator: () => {},
      setHiddenThinkingLabel: () => {},
      setWidget: (key, content, options) => {
        if (!this._alive || this.extensionWidgetsResetting) return;
        if (typeof content === "function") {
          this.setExtensionWidgetFactory(
            key,
            content as unknown as ExtensionWidgetFactory,
            options,
          );
          return;
        }
        if (content !== undefined && !Array.isArray(content)) return;
        if (content === undefined) {
          this.clearExtensionWidget(key);
          return;
        }
        const generation = this.activeExtensionWidgets.has(key)
          ? this.clearExtensionWidget(key)
          : this.nextExtensionWidgetGeneration(key);
        if (this.extensionWidgetGenerations.get(key) !== generation) return;
        this.extensionWidgets.set(key, {
          key,
          lines: content,
          placement: options?.placement ?? "aboveEditor",
        });
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "setWidget",
          widgetKey: key,
          widgetLines: content,
          widgetPlacement: options?.placement,
        } as ExtensionUiRequest as AgentEvent);
      },
      setFooter: () => {},
      setHeader: () => {},
      setTitle: (title) => {
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "setTitle",
          title,
        } as ExtensionUiRequest as AgentEvent);
      },
      custom: <T = unknown>(factory: unknown, options?: unknown) => this.requestExtensionCustomUi<T>(factory, options),
      // pi's RPC mode has no paste and sends set_editor_text; its TUI inserts at the
      // caret. The page is the TUI's editor here, so it gets an event of its own.
      pasteToEditor: (text) => {
        this.emit({ type: "editor_paste", text });
      },
      setEditorText: (text) => {
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "set_editor_text",
          text,
        } as ExtensionUiRequest as AgentEvent);
      },
      getEditorText: () => "",
      addAutocompleteProvider: () => {},
      setEditorComponent: () => {},
      getEditorComponent: () => undefined,
      get theme() { return extensionUiTheme(); },
      getAllThemes: () => [],
      getTheme: () => undefined,
      setTheme: () => ({ success: false, error: `Theme switching is not supported in ${PRODUCT_NAME} extension UI yet` }),
      getToolsExpanded: () => false,
      setToolsExpanded: () => {},
    };
  }

  private writeForkedSession(targetLeafId: string | null): { newSessionId: string; newSessionFile: string } {
    return writeForkedSession(this.inner, targetLeafId);
  }

  private createExtensionCommandContextActions(): ExtensionCommandContextActionsLike {
    const { newSession, fork, switchSession } = createSessionReplacementActions({
      inner: this.inner,
      cwd: this.cwd,
      emit: (event) => this.emit(event as unknown as AgentEvent),
      startSession: startRpcSession,
    });
    return {
      waitForIdle: async () => {
        const agent = this.inner.agent as { waitForIdle?: () => Promise<void> };
        await agent.waitForIdle?.();
      },
      newSession,
      fork,
      navigateTree: (targetId, options) => this.navigateTreeKeepingToolSelection(targetId, options ?? {}),
      switchSession,
      reload: async () => {
        // As pi's TUI: a command runs inside its own prompt, so the pending
        // prompt does not count; only a streaming or compacting turn does.
        const busy = this.inner.isStreaming
          ? "Wait for the current response to finish before reloading."
          : this.inner.isCompacting
            ? "Wait for compaction to finish before reloading."
            : null;
        if (busy) {
          this.emit({
            type: "extension_ui_request",
            id: randomUUID(),
            method: "notify",
            notifyType: "warning",
            message: busy,
          } as ExtensionUiRequest as AgentEvent);
          return;
        }
        this.extensionStatuses.clear();
        this.resetExtensionWidgetsForReload();
        this.syncProjectTrust();
        await this.inner.reload({
          beforeSessionStart: () => {
            this.inner.extensionRunner.setUIContext?.(this.createExtensionUiContext(), EXTENSION_MODE);
          },
        });
        this.reportReloadIssues();
        // As the `reload` command: the provider lists' runtime follows.
        invalidateModelRuntimeWithExtensions();
      },
    };
  }

  /** A startup issue found once the wrapper exists (the model it could not restore); none for a subagent or side chat. */
  addStartupIssue(issue: StartupIssue): void {
    if (this.startupNotices) this.notifyIssue(issue);
  }

  /** Tells the streams open now; a session's own wrapper keeps the notice for the ones opened later. */
  private notifyIssue(issue: StartupIssue): void {
    const notice = {
      type: "extension_ui_request",
      id: randomUUID(),
      method: "notify",
      notifyType: issue.type,
      message: issue.message,
    } as ExtensionUiRequest as AgentEvent;
    if (this.startupNotices && this.startupNotices.length < STARTUP_NOTICE_LIMIT) this.startupNotices.push(notice);
    this.emit(notice);
  }

  /**
   * pi's TUI lists `[Extension issues]` again after `/reload`: an edited extension that broke says
   * so to every stream on the session, and they replace the startup notices later streams get.
   */
  private reportReloadIssues(): void {
    let issues: StartupIssue[];
    try {
      issues = collectStartupIssues({ extensions: this.inner.resourceLoader?.getExtensions?.() });
    } catch {
      return; // The reload itself went through; its report is best effort.
    }
    for (const issue of issues) console.warn(`[pi-web] session ${this.sessionId} reload: ${issue.message}`);
    if (this.startupNotices) this.startupNotices.length = 0;
    for (const issue of limitStartupNotices(issues)) this.notifyIssue(issue);
  }

  private syncProjectTrust(): void {
    const status = getProjectTrustStatus(this.cwd, getAgentDir());
    this.inner.settingsManager.setProjectTrusted(status.trusted);
  }
}

// ============================================================================
// Session registry
// ============================================================================

declare global {
  var __piSessions: Map<string, AgentSessionWrapper> | undefined;
  var __piStartLocks: Map<string, Promise<{ session: AgentSessionWrapper; realSessionId: string }>> | undefined;
  /** Debug panel: the id a `__new__…`/`__recreate__…` start registered its wrapper under, while its lock is held. */
  var __piStartRegisteredIds: Map<string, string> | undefined;
  var __piStartingSessionCwds: Map<string, number> | undefined;
  var __piChildExitWaits: Map<string, Promise<void>> | undefined;
}

function getRegistry(): Map<string, AgentSessionWrapper> {
  if (!globalThis.__piSessions) {
    globalThis.__piSessions = new Map();
    const destroy = () => globalThis.__piSessions?.forEach((session) => session.destroy());
    const shutdown = () => {
      const sessions = Array.from(globalThis.__piSessions?.values() ?? []);
      void Promise.allSettled(sessions.map((session) => session.shutdown()));
    };
    // Node cannot await work from an exit handler; direct destruction starts
    // extension cleanup synchronously as a final best effort.
    process.once("exit", destroy);
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  }
  return globalThis.__piSessions;
}

/**
 * Each session id's wrapper starts and last close, for the debug panel: a wrapper reaped and
 * rebuilt reads apart from one that stayed up. On globalThis, as the registry, so a hot reload
 * keeps it; bounded, oldest first, never dropping an id that still has a wrapper.
 */
const SESSION_LIFECYCLE_KEY = Symbol.for("pi-web:session-lifecycle");
const SESSION_LIFECYCLE_LIMIT = 1000;

function readSessionLifecycles(): Map<string, DebugSessionLifecycle> | null {
  const existing = (globalThis as Record<PropertyKey, unknown>)[SESSION_LIFECYCLE_KEY];
  return existing instanceof Map ? existing as Map<string, DebugSessionLifecycle> : null;
}

// Bookkeeping only: a failure here must never keep a wrapper from starting.
function recordSessionStart(sessionId: string): void {
  try {
    let lifecycles = readSessionLifecycles();
    if (!lifecycles) {
      lifecycles = new Map();
      (globalThis as Record<PropertyKey, unknown>)[SESSION_LIFECYCLE_KEY] = lifecycles;
    }
    const now = Date.now();
    const previous = lifecycles.get(sessionId);
    lifecycles.delete(sessionId);
    lifecycles.set(sessionId, {
      starts: (typeof previous?.starts === "number" ? previous.starts : 0) + 1,
      firstStartedAt: typeof previous?.firstStartedAt === "number" ? previous.firstStartedAt : now,
      lastStartedAt: now,
      lastClosedAt: typeof previous?.lastClosedAt === "number" ? previous.lastClosedAt : null,
    });
    const sessions = globalThis.__piSessions;
    for (const id of lifecycles.keys()) {
      if (lifecycles.size <= SESSION_LIFECYCLE_LIMIT) break;
      if (id !== sessionId && !sessions?.has(id)) lifecycles.delete(id);
    }
  } catch {
    // The panel shows no history for this id.
  }
}

// Called from finishDispose(): it must never throw past resolveDisposed().
function recordSessionClosed(wrapper: { readonly sessionId: string }): void {
  try {
    const lifecycle = readSessionLifecycles()?.get(wrapper.sessionId);
    if (lifecycle) lifecycle.lastClosedAt = Date.now();
  } catch {
    // The panel shows no close time for this id.
  }
}

function registerRpcWrapper(wrapper: AgentSessionWrapper): void {
  const registry = getRegistry();
  const sessionId = wrapper.sessionId;
  if (wrapper.sessionFile) cacheSessionPath(sessionId, wrapper.sessionFile);
  // A closing wrapper reports itself dead while extensions shut down, so the
  // next request registers a replacement under the same id. Finishing later,
  // the closing wrapper must not unregister that replacement.
  wrapper.onDestroy(() => {
    if (registry.get(sessionId) !== wrapper) return;
    registry.delete(sessionId);
    // A destroyed wrapper leaves the running set (idle shutdown, branch
    // switch, fork/clone replacement); push the new set so sidebars clear
    // its spinner instead of waiting for the next broadcast.
    notifyRunningChange();
    // Its child may still be in its exit grace; later host appends and
    // replacement starts for this id wait for the real exit.
    recordChildExitWait(sessionId, wrapper);
  });
  // A wrapper registered before a hot reload still unregisters by id alone.
  const previous = registry.get(sessionId);
  if (previous && previous !== wrapper && typeof previous.onDestroy === "function") {
    previous.onDestroy(() => {});
  }
  recordSessionStart(sessionId);
  registry.set(sessionId, wrapper);
  wrapper.onUnwatched(scheduleIdleSessionCap);
  wrapper.start();
  wrapper.beginExtensionBinding();
  enforceIdleSessionCap();
}

let idleSessionCapTimer: ReturnType<typeof setTimeout> | null = null;

/** Re-check the cap once a session that just lost its last listener is past the grace period. */
function scheduleIdleSessionCap(): void {
  if (idleSessionCapTimer) clearTimeout(idleSessionCapTimer);
  idleSessionCapTimer = setTimeout(() => {
    idleSessionCapTimer = null;
    enforceIdleSessionCap();
  }, IDLE_SESSION_CAP_GRACE_MS + 1_000);
  idleSessionCapTimer.unref?.();
}

/**
 * Shut down the oldest unwatched idle wrappers beyond the cap in
 * lib/idle-session-cap.ts. PI_WEB_IDLE_TIMEOUT_MS=0 asks to keep sessions
 * loaded, so it turns the cap off too. Returns the ids shut down.
 */
export function enforceIdleSessionCap(now: number = Date.now(), limits?: IdleSessionCapLimits): string[] {
  if (SESSION_IDLE_TIMEOUT_MS === 0) return [];
  const registry = getRegistry();
  const candidates: IdleSessionCandidate[] = [];
  const wrappers = new Map<string, AgentSessionWrapper>();
  for (const [key, wrapper] of registry) {
    // A wrapper registered before a hot reload may lack the method.
    const candidate = typeof wrapper.idleCapCandidate === "function" ? wrapper.idleCapCandidate(now) : null;
    if (!candidate) continue;
    candidates.push({ ...candidate, id: key });
    wrappers.set(key, wrapper);
  }
  const evicted: string[] = [];
  for (const id of selectIdleSessionsToEvict(candidates, limits)) {
    const wrapper = wrappers.get(id)!;
    evicted.push(id);
    void wrapper.shutdown().catch((error) => {
      console.error("[pi-web] failed to shut down capped idle session:", error instanceof Error ? error.message : error);
    });
  }
  return evicted;
}

// The builtin subagent controller is gone (M4): sessions run on the pi CLI
// child, where the pi-subagents package spawns its own children natively.
// Legacy subagent-child session files still carry their marker (the session
// routes read it); there is no live run behind them to steer or abort.
export function getSubagentRun(_sessionId: string): undefined {
  void _sessionId;
  return undefined;
}

export async function steerSubagent(_sessionId: string, _message: string): Promise<undefined> {
  void _sessionId; void _message;
  return undefined;
}

export async function abortSubagent(_sessionId: string): Promise<void> {
  void _sessionId;
}

function getLocks(): Map<string, Promise<{ session: AgentSessionWrapper; realSessionId: string }>> {
  if (!globalThis.__piStartLocks) globalThis.__piStartLocks = new Map();
  return globalThis.__piStartLocks;
}

// Bookkeeping for getRpcStartingSessionIds() only: a failure here must never fail a start.
function recordStartRegisteredId(startKey: string, realSessionId: string): void {
  try {
    if (startKey === realSessionId) return;
    if (!(globalThis.__piStartRegisteredIds instanceof Map)) globalThis.__piStartRegisteredIds = new Map();
    globalThis.__piStartRegisteredIds.set(startKey, realSessionId);
  } catch {
    // The panel counts this start as starting until its lock goes.
  }
}

function forgetStartRegisteredId(startKey: string): void {
  try {
    const registered = globalThis.__piStartRegisteredIds;
    if (registered instanceof Map) registered.delete(startKey);
  } catch {
    // Nothing reads a key whose lock is gone.
  }
}

const CLOSING_SESSION_WAIT_MARGIN_MS = 1_000;
const closingSessionWaits = new WeakMap<AgentSessionWrapper, { done: boolean; promise: Promise<void> }>();

/**
 * The wait for a wrapper of `sessionId` that is shutting down, or null when there is none
 * left to wait for. Until it is disposed the closing wrapper still owns the session: an
 * extension's session_shutdown may append to the file, which a replacement opened earlier
 * would branch away from, and dispose() releases provider resources (a Codex websocket) by
 * session id, which the replacement shares. The wait is bounded so a shutdown stuck in
 * extension binding cannot keep the session from starting again. One wait per closing
 * wrapper: its bound runs from the first caller and later callers share it, so a
 * shutdown still binding extensions can be overtaken only after its CLI exits.
 */
function closingRpcSessionWait(sessionId: string): Promise<void> | null {
  const closing = getRegistry().get(sessionId);
  // A wrapper from before a hot reload may lack waitUntilDisposed.
  if (!closing || closing.isAlive() || typeof closing.waitUntilDisposed !== "function") return null;
  let wait = closingSessionWaits.get(closing);
  if (!wait) {
    const entry = { done: false, promise: Promise.resolve() };
    entry.promise = closing.waitUntilDisposed(SESSION_SHUTDOWN_DEADLINE_MS + CLOSING_SESSION_WAIT_MARGIN_MS)
      .then(async (disposed) => {
        // Even if wrapper disposal times out, a live CLI is still a writer.
        // Never overtake it. An exit timeout rejects and remains fail-closed.
        await closing.inner.waitForChildExit?.();
        if (!disposed) console.warn(`[pi-web] session ${sessionId} is still disposing; its child has exited`);
        entry.done = true;
      });
    closingSessionWaits.set(closing, entry);
    wait = entry;
  }
  return wait.done ? null : wait.promise;
}

/** Live child-exit waits for wrappers already destroyed (globalThis: survives hot reload). */
function getChildExitWaits(): Map<string, Promise<void>> {
  globalThis.__piChildExitWaits ??= new Map();
  return globalThis.__piChildExitWaits;
}

/**
 * Remember a destroyed wrapper's child exit under its session id. A disposed
 * wrapper is not an exited process — dispose fire-and-forgets the child's
 * close (its grace kill can take seconds) — so any host-side append or
 * replacement spawn for that id must first await the real exit this records.
 */
function recordChildExitWait(sessionId: string, wrapper: AgentSessionWrapper): void {
  const waitForChildExit = wrapper.inner.waitForChildExit;
  if (typeof waitForChildExit !== "function") return;
  let wait: Promise<void>;
  try {
    wait = waitForChildExit.call(wrapper.inner);
  } catch (error) {
    wait = Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
  // The recorded wait is awaited by callers that must not proceed beside a
  // live writer; nobody else observes it, so it must not surface as an
  // unhandled rejection when no caller is waiting.
  void wait.catch(() => undefined);
  const exits = getChildExitWaits();
  exits.set(sessionId, wait);
  void wait.then(
    () => { if (exits.get(sessionId) === wait) exits.delete(sessionId); },
    () => { /* Fail closed: a timeout does not prove the writer exited. */ },
  );
}

/**
 * Wait for a destroyed wrapper's child to really be gone, so the host is the
 * session file's only writer. No record means no child this process knows of
 * (a cold open, or one that already exited and was cleaned up). A child that
 * outlives the engine's own wait rejects here, which callers surface instead
 * of appending beside it.
 */
function waitForRecentChildExit(sessionId: string): Promise<void> {
  return getChildExitWaits().get(sessionId) ?? Promise.resolve();
}

/**
 * Append the chat unlock/lock entry through the engine's after-exit writer.
 * The guards that authorize the change (local-only, chat folder, not running,
 * file persisted) have already run in setRpcChatUnlock; the entry lands only
 * once the engine's child process really exited, never beside a live writer
 * and never through a bridge op that could bypass those guards.
 */
async function appendChatUnlockAfterChildExit(
  existing: AgentSessionWrapper,
  unlocked: boolean,
): Promise<void> {
  const inner = existing.inner;
  if (typeof inner.appendChatUnlockAfterExit === "function") {
    await inner.appendChatUnlockAfterExit(unlocked);
    return;
  }
  // Capability absence alone does not prove there is no child.
  await inner.waitForChildExit?.();
  appendChatUnlock(inner.sessionManager, unlocked);
}

function normalizeRpcCwd(cwd: string): string {
  const resolvedCwd = resolve(cwd);
  try {
    return realpathSync(resolvedCwd);
  } catch {
    return resolvedCwd;
  }
}

function getStartingSessionCwds(): Map<string, number> {
  if (!globalThis.__piStartingSessionCwds) globalThis.__piStartingSessionCwds = new Map();
  return globalThis.__piStartingSessionCwds;
}

function trackStartingSession(cwd: string): () => void {
  const startingCwds = getStartingSessionCwds();
  const key = normalizeRpcCwd(cwd);
  startingCwds.set(key, (startingCwds.get(key) ?? 0) + 1);
  return () => {
    const remaining = (startingCwds.get(key) ?? 1) - 1;
    if (remaining > 0) startingCwds.set(key, remaining);
    else startingCwds.delete(key);
  };
}

export function getRpcSession(sessionId: string): AgentSessionWrapper | undefined {
  return getRegistry().get(sessionId);
}

/**
 * The session's wrapper while it is alive, for reads that should come from its in-memory
 * `SessionManager` rather than the file. A closing wrapper is left out: its replacement may
 * already be reading the file.
 */
export function getLiveRpcSession(sessionId: string): AgentSessionWrapper | undefined {
  const rpc = getRpcSession(sessionId);
  return rpc?.isAlive() ? rpc : undefined;
}

/**
 * Each live session keeps its own copy of settings.json. After Settings writes the global file,
 * have them read it again, as pi's `/reload` does, so the change holds in sessions already open.
 * A project's own settings still win, and one session that fails keeps its copy and must not
 * fail the save.
 *
 * The CLI engine: the copy lives in the `pi --mode rpc` child, which has no settings-only
 * reload over RPC (its `reload` restarts extensions too, and is refused while a turn runs).
 * So the file is read again here with the SDK's own project-aware `SettingsManager`, as the
 * in-process path did through the session's manager, and the resolved values are pushed to the
 * child as the commands pi's RPC offers for them (auto-compaction, auto-retry, and the two
 * queue delivery modes). An untrusted project's `.pi/settings.json` is not read, as at start.
 */
export async function reloadLiveSessionSettings(): Promise<void> {
  const agentDir = getAgentDir();
  await Promise.all([...getRegistry().values()].map(async (session) => {
    if (!session.isAlive()) return;
    try {
      const settingsManager = SettingsManager.create(session.cwd, agentDir, {
        projectTrusted: getProjectTrustStatus(session.cwd, agentDir).trusted,
      });
      await settingsManager.reload();
      if (!session.isAlive()) return;
      const inner = session.inner;
      inner.setAutoCompactionEnabled(settingsManager.getCompactionEnabled());
      inner.setAutoRetryEnabled(settingsManager.getRetryEnabled());
      inner.setSteeringMode?.(settingsManager.getSteeringMode());
      inner.setFollowUpMode?.(settingsManager.getFollowUpMode());
    } catch (error) {
      console.error(`[settings] session ${session.sessionId} could not reload its settings:`, error);
    }
  }));
}

/**
 * The sidebar's rename (#1388). A session a wrapper holds is renamed through
 * `AgentSession.setSessionName()`, as pi's `/name`, so the `session_info` entry hangs off the live
 * leaf and extensions get `session_info_changed`; appended to the file from outside, it was a dead
 * branch the running session never saw. Like the `set_session_name` command it does not wait for
 * session_start: handlers are registered at load, and a session_start that never settles (an
 * unanswered dialog) must not hold the rename. A start in flight is awaited (its `SessionManager`
 * has already read the file), as is a wrapper shutting down (its extensions may still append from
 * its leaf). With no wrapper and no start, `writeToDisk` runs synchronously right after that check,
 * so nothing can open the file between the two. Resolves what `writeToDisk` returns, or true.
 */
export async function renameRpcSession(sessionId: string, name: string, writeToDisk: () => boolean): Promise<boolean> {
  for (;;) {
    const wrapper = getRegistry().get(sessionId);
    if (wrapper?.isAlive()) {
      wrapper.inner.setSessionName(name);
      invalidateSessionListCache();
      return true;
    }
    const pending = getLocks().get(sessionId) ?? closingRpcSessionWait(sessionId);
    if (!pending) return writeToDisk();
    await pending.catch(() => undefined);
  }
}

export interface SetRpcSessionToolsResult {
  session: AgentSessionWrapper;
  sessionId: string;
  recreated: boolean;
}

/** Which writer appends the tool pin for a session that must restart. */
export type ToolPinRestartPhase =
  /** The engine's live runtime appends it (a CLI child, single writer). */
  | "engine-live"
  /** The host appends it, but only after the engine's child exited. */
  | "host-after-exit"
  /** An in-process engine: the host appends through the session manager. */
  | "host-manager";

/**
 * The pin's writer for a restart. This asks the engine's PERSISTENCE capability
 * (`canPersistToolPinLive`), never its switching policy: a chat-only session
 * refuses live tool switches but its child still appends the pin itself, and a
 * CLI child whose bridge knows no tool operations can only be written to once
 * it exited.
 */
export function toolPinRestartPhase(
  engine: Pick<AgentSessionLike, "persistToolSelection" | "canPersistToolPinLive">,
): ToolPinRestartPhase {
  if (typeof engine.persistToolSelection !== "function") return "host-manager";
  return engine.canPersistToolPinLive?.() === true ? "engine-live" : "host-after-exit";
}

/**
 * Persist a normal session's tool selection and rebuild when resource policy changes.
 * An undefined requestedToolNames returns the session to pi's configured defaults:
 * the pin is retracted and the session is rebuilt, because the loadout that
 * settings.json defaultTools resolves to is only known once pi builds the session.
 */
export function setRpcSessionTools(
  sessionId: string,
  sessionFile: string | undefined,
  requestedToolNames: unknown,
): Promise<SetRpcSessionToolsResult> {
  return withSessionWriterLock(sessionId, () => setRpcSessionToolsLocked(sessionId, sessionFile, requestedToolNames));
}

async function setRpcSessionToolsLocked(
  sessionId: string,
  sessionFile: string | undefined,
  requestedToolNames: unknown,
): Promise<SetRpcSessionToolsResult> {
  const toolNames = requestedToolNames === undefined
    ? undefined
    : validateSessionToolSelection(requestedToolNames);
  const existing = getRpcSession(sessionId);

  if (!existing?.isAlive()) {
    if (!sessionFile) throw new Error("Session not found");
    // A wrapper still closing, or a start already under way, owns the file: wait for it and
    // apply the selection to whatever it left, or a start that opened the file first would
    // come up without the selection while this call reported success.
    const pending = closingRpcSessionWait(sessionId) ?? getLocks().get(sessionId);
    if (pending) {
      await pending;
      return setRpcSessionToolsLocked(sessionId, sessionFile, requestedToolNames);
    }
    // A just-destroyed wrapper's child may still be exiting; the pin is only
    // the host's to write once that process is really gone.
    await waitForRecentChildExit(sessionId);
    if (!existsSync(sessionFile)) {
      invalidateSessionPathCache(sessionId);
      invalidateSessionListCache();
      throw Object.assign(new Error("Session not found"), { status: 404 });
    }
    const manager = SessionManager.open(sessionFile, undefined);
    if (isChatWorkspacePath(manager.getCwd())) {
      throw new Error("Chats have no tools. Open a project to change the tool preset.");
    }
    if (readSubagentSessionResources(manager.getEntries() as unknown as SessionEntry[])) {
      throw new Error("Subagent tool selection is fixed by its profile");
    }
    if (hasSideMetadata(manager.getEntries() as unknown as SessionEntry[])) {
      throw new Error("Side chat tools are fixed when it is forked");
    }
    if (toolNames === undefined) appendClearedSessionToolSelection(manager);
    else appendSessionToolSelection(manager, toolNames);
    invalidateSessionListCache();
    const started = await startRpcSessionLocked(sessionId, sessionFile, undefined);
    return { session: started.session, sessionId: started.realSessionId, recreated: false };
  }

  if (existing.isRunning()) throw new Error("Cannot change tools while the session is running");
  if (existing.isChat()) {
    throw new Error("Chats have no tools. Open a project to change the tool preset.");
  }
  if (readSubagentSessionResources(existing.inner.sessionManager.getEntries() as unknown as SessionEntry[])) {
    throw new Error("Subagent tool selection is fixed by its profile");
  }
  if (hasSideMetadata(existing.inner.sessionManager.getEntries() as unknown as SessionEntry[])) {
    throw new Error("Side chat tools are fixed when it is forked");
  }

  const hasCurrentResourcePolicy = typeof existing.isChatOnly === "function"
    && typeof existing.setActiveToolSelection === "function";
  const crossesChatOnlyBoundary = toolNames === undefined
    || !hasCurrentResourcePolicy
    || existing.isChatOnly() !== (toolNames.length === 0);
  // The pi CLI engine switches tools live through the bridge when its probe
  // succeeded; otherwise (old bridge asset, or a protocol failure) a
  // same-boundary pin change must respawn the child for the new selection.
  // Chat-only sessions always restart here (their spawn flags differ), even
  // though their bridge does answer tool operations.
  const needsRestart = crossesChatOnlyBoundary
    || (typeof existing.canLiveSwitchTools === "function" && !existing.canLiveSwitchTools());

  if (toolNames !== undefined && !needsRestart) {
    // Live path: one engine transaction (apply + confirm + pin) when present.
    await existing.applyToolSelectionWithPin(toolNames);
    invalidateSessionListCache();
    return { session: existing, sessionId, recreated: false };
  }

  // Which writer owns the pin on the restart path, and when. This is the
  // engine's PERSISTENCE capability, not its switching policy: a chat-only
  // session cannot switch live but its child still appends the pin itself.
  const pinPhase = toolPinRestartPhase(existing.inner);

  if (pinPhase !== "host-after-exit") {
    // The live child appends the pin itself (single writer) or this is an
    // in-process engine's own manager: write before the restart.
    await existing.persistToolSelection(toolNames);
    invalidateSessionListCache();
  }

  const persistedFile = existing.sessionFile && existsSync(existing.sessionFile)
    ? existing.sessionFile
    : undefined;
  const sessionCwd = existing.cwd;
  // The deferred model it was about to switch to, while a session_start dialog held the switch
  // (#1678): the shutdown below ends that session_start without it. A wrapper from before a hot
  // reload may lack startupModel().
  const { model, thinkingLevel: currentThinkingLevel } = typeof existing.startupModel === "function"
    ? existing.startupModel()
    : { model: existing.inner.model, thinkingLevel: existing.inner.agent.state?.thinkingLevel };
  await existing.shutdown();

  if (pinPhase === "host-after-exit") {
    // The engine cannot write the pin while its child lives (no tool ops in the
    // bridge): the host appends it, and only now that the child exited.
    await existing.persistToolSelection(toolNames);
    invalidateSessionListCache();
  }

  if (persistedFile) {
    const started = await startRpcSessionLocked(sessionId, persistedFile, undefined);
    return { session: started.session, sessionId: started.realSessionId, recreated: true };
  }

  const started = await startRpcSessionLocked(`__recreate__${randomUUID()}`, "", sessionCwd, {
    ...(toolNames !== undefined ? { toolNames } : {}),
    ...(model ? { initialModel: { provider: model.provider, modelId: model.id } } : {}),
    allowInitialModelFallback: true,
    ...(currentThinkingLevel && THINKING_LEVEL_NAMES.has(currentThinkingLevel as ThinkingLevel)
      ? { thinkingLevel: currentThinkingLevel as ThinkingLevel }
      : {}),
  });
  return { session: started.session, sessionId: started.realSessionId, recreated: true };
}

/**
 * Let one chat use the user's computer (a shell, files anywhere), or take that back. The
 * choice is a session entry, so it outlives the process; the session restarts to apply it.
 * Only a chat with a folder that has been saved can be unlocked, and never on a server other
 * machines can reach.
 */
export function setRpcChatUnlock(
  sessionId: string,
  sessionFile: string | undefined,
  unlocked: boolean,
): Promise<SetRpcSessionToolsResult> {
  return withSessionWriterLock(sessionId, () => setRpcChatUnlockLocked(sessionId, sessionFile, unlocked));
}

async function setRpcChatUnlockLocked(
  sessionId: string,
  sessionFile: string | undefined,
  unlocked: boolean,
): Promise<SetRpcSessionToolsResult> {
  if (unlocked && isNetworkExposedServer()) {
    throw new Error("A chat cannot use this computer while the server is open to other machines.");
  }
  const existing = getRpcSession(sessionId);

  if (!existing?.isAlive()) {
    if (!sessionFile) throw new Error("Session not found");
    const pending = closingRpcSessionWait(sessionId) ?? getLocks().get(sessionId);
    if (pending) {
      await pending;
      return setRpcChatUnlockLocked(sessionId, sessionFile, unlocked);
    }
    // No wrapper is alive, but a just-destroyed one may still have a child in
    // its exit grace: the host may only append once that process is really
    // gone (a disposed wrapper is not an exited child).
    await waitForRecentChildExit(sessionId);
    const manager = SessionManager.open(sessionFile, undefined);
    if (!isChatFolderPath(manager.getCwd())) throw new Error("Only a chat with its own folder can use the computer.");
    appendChatUnlock(manager, unlocked);
    invalidateSessionListCache();
    const started = await startRpcSessionLocked(sessionId, sessionFile, undefined);
    return { session: started.session, sessionId: started.realSessionId, recreated: false };
  }

  if (existing.isRunning()) throw new Error("Wait for the chat to finish first");
  if (!isChatFolderPath(existing.cwd)) throw new Error("Only a chat with its own folder can use the computer.");
  if (existing.isChatUnlocked() === unlocked) return { session: existing, sessionId, recreated: false };
  const persistedFile = existing.sessionFile && existsSync(existing.sessionFile)
    ? existing.sessionFile
    : undefined;
  // pi writes a session out only once it has an assistant message; an entry added before
  // that would be lost with the restart.
  if (!persistedFile) throw new Error("Send a message first, then this chat can use the computer.");
  // The entry is host-written, and only after the child the shutdown just
  // stopped has really exited: while it lives, the child is the file's writer
  // (its exit can flush for seconds after the wrapper is disposed).
  await existing.shutdown();
  await appendChatUnlockAfterChildExit(existing, unlocked);
  invalidateSessionListCache();
  const started = await startRpcSessionLocked(sessionId, persistedFile, undefined);
  return { session: started.session, sessionId: started.realSessionId, recreated: true };
}

function runtimeMessageText(entry: SessionMessageEntry): string {
  if (entry.message.role === "bashExecution") return "";
  const content = entry.message.content;
  if (typeof content === "string") return content;
  return content
    .map((block) => block.type === "text" ? block.text : "")
    .filter(Boolean)
    .join(" ");
}

function runtimeMessageActivityMs(entry: SessionMessageEntry): number | undefined {
  if (entry.message.role !== "user" && entry.message.role !== "assistant") return undefined;
  if (typeof entry.message.timestamp === "number") return entry.message.timestamp;
  const timestamp = new Date(entry.timestamp).getTime();
  return Number.isNaN(timestamp) ? undefined : timestamp;
}

/**
 * A subagent's status as the session list and viewer show it. Only this process can finish a
 * run, so a running wrapper or the live run map decides; a persisted `running` / `queued` with
 * neither was left by a process that stopped mid-run and reads as `interrupted`, as
 * `get_subagent_result` reports it. Applied per response, never to the cached scan.
 */
export function subagentDisplayStatus(sessionId: string, persisted: SubagentSessionStatus): SubagentSessionStatus {
  // The builtin controller is gone (M4): a live run is a running wrapper (a
  // legacy subagent-child file reopened as an ordinary session); everything
  // else settles through the orphan rule — no in-process run map exists.
  if (getRegistry().get(sessionId)?.isRunning()) return "running";
  return settleOrphanedSubagentStatus(persisted);
}

export function withSubagentDisplayStatus(sessions: SessionInfo[]): SessionInfo[] {
  return sessions.map((session) => {
    const relation = session.relation;
    if (relation?.kind !== "subagent") return session;
    const status = subagentDisplayStatus(session.id, relation.status);
    return status === relation.status ? session : { ...session, relation: { ...relation, status } };
  });
}

/**
 * Return live sessions that should be visible in the session list. Pi delays
 * the first JSONL flush until an assistant message exists, so an accepted new
 * prompt must temporarily be described from its in-memory SessionManager.
 */
export function getRpcSessionInfos(options: { includeTransient?: boolean } = {}): SessionInfo[] {
  const sessions: SessionInfo[] = [];
  for (const session of getRegistry().values()) {
    if (typeof session.isAlive !== "function" || !session.isAlive()) continue;

    const manager = session.inner?.sessionManager;
    if (!manager) continue;
    const header = manager.getHeader();
    const entries = manager.getEntries() as unknown as Array<
      { type: string; timestamp: string } | SessionMessageEntry
    >;
    const messages = entries.filter((entry): entry is SessionMessageEntry => entry.type === "message");
    const firstUserMessage = messages.find((entry) => entry.message.role === "user");
    const pendingPrompt = session.getPendingPromptPreview?.();
    const sessionFile = manager.getSessionFile() ?? session.sessionFile;
    const persisted = Boolean(sessionFile && existsSync(sessionFile));
    const subagent = readSubagentRun(entries as unknown as SessionEntry[], header?.id ?? session.sessionId, sessionFile ?? "");
    const side = subagent ? null : readSideRelation(entries as unknown as SessionEntry[]);

    // An ensure_session call creates an idle, empty runtime while the composer
    // loads commands. Show submitted prompts even before the SDK records them.
    if (!persisted && !options.includeTransient && (!session.isRunning() || (!firstUserMessage && !pendingPrompt))) continue;

    const created = header?.timestamp
      ?? entries[0]?.timestamp
      ?? new Date().toISOString();
    const headerTimestamp = new Date(created).getTime();
    let lastActivityMs = pendingPrompt?.timestamp ?? (Number.isNaN(headerTimestamp) ? Date.now() : headerTimestamp);
    for (const message of messages) {
      const activityMs = runtimeMessageActivityMs(message);
      if (activityMs !== undefined) lastActivityMs = Math.max(lastActivityMs, activityMs);
    }

    sessions.push({
      path: sessionFile ?? "",
      id: header?.id ?? session.sessionId,
      cwd: header?.cwd ?? session.cwd,
      name: manager.getSessionName(),
      created,
      modified: new Date(lastActivityMs).toISOString(),
      messageCount: messages.length,
      firstMessage: (firstUserMessage
        ? userImageDisplayText(runtimeMessageText(firstUserMessage), userMessageImageCount("content" in firstUserMessage.message ? firstUserMessage.message.content : undefined))
        : pendingPrompt?.text) || "(no messages)",
      ...(subagent ? {
        parentSessionId: subagent.parentSessionId,
        relation: {
          kind: "subagent" as const,
          parentSessionId: subagent.parentSessionId,
          profile: subagent.profile,
          description: subagent.description,
          status: session.isRunning() ? "running" as const : subagent.status,
        },
      } : side ? {
        parentSessionId: side.parentSessionId,
        relation: { kind: "side" as const, ...side },
      } : {}),
      transient: !persisted,
    });
  }
  return sessions;
}

export function hasBusyRpcSessionForCwd(cwd: string): boolean {
  const targetCwd = normalizeRpcCwd(cwd);
  if (getStartingSessionCwds().has(targetCwd)) return true;
  return Array.from(getRegistry().values()).some(
    (session) => normalizeRpcCwd(session.cwd) === targetCwd && session.isRunning(),
  );
}

export async function destroyRpcSessionsForCwd(cwd: string): Promise<number> {
  const targetCwd = normalizeRpcCwd(cwd);
  const sessions = Array.from(getRegistry().values()).filter(
    (session) => normalizeRpcCwd(session.cwd) === targetCwd,
  );
  await Promise.all(sessions.map((session) => session.shutdown()));
  return sessions.length;
}

declare global {
  var __piRunningListeners: Set<(ids: string[]) => void> | undefined;
}

function getRunningListeners(): Set<(ids: string[]) => void> {
  if (!globalThis.__piRunningListeners) globalThis.__piRunningListeners = new Set();
  return globalThis.__piRunningListeners;
}

export function subscribeRunningSessions(listener: (ids: string[]) => void): () => void {
  const listeners = getRunningListeners();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

let lastRunningSnapshot = "";

/**
 * Recompute the running-session-id set and, if it changed since the last
 * notification, broadcast it to subscribers.
 */
export function notifyRunningChange(): void {
  const listeners = getRunningListeners();
  if (listeners.size === 0) {
    // A future subscriber receives its own initial snapshot. Clear this one so
    // its first state transition cannot match stale state from an old listener.
    lastRunningSnapshot = "";
    return;
  }
  const ids = getRunningRpcSessionIds();
  // List changes (including an unpersisted prompt appearing/disappearing)
  // must reach every window even when the running id set stays unchanged.
  const snapshot = JSON.stringify({ ids: [...ids].sort(), version: getSessionListVersion() });
  if (snapshot === lastRunningSnapshot) return;
  lastRunningSnapshot = snapshot;
  for (const listener of listeners) {
    try { listener(ids); } catch { /* ignore listener errors */ }
  }
}

export function getRunningRpcSessionIds(): string[] {
  const ids = new Set<string>();
  for (const [sessionId, session] of getRegistry()) {
    if (session.isRunning()) ids.add(session.sessionId || sessionId);
  }
  return [...ids];
}

/** Live sessions for the Tasks page; sub-agent runs are reported by their parent. */
export function getRpcTaskSnapshots(): AgentTaskSnapshot[] {
  const snapshots = new Map<string, AgentTaskSnapshot>();
  for (const [sessionId, session] of getRegistry()) {
    if (!session.isAlive() || session.hasSuppressedCompletionNotifications()) continue;
    // A wrapper created before a hot reload (kept on globalThis) predates this method.
    if (typeof session.getTaskSnapshot !== "function") continue;
    const snapshot = session.getTaskSnapshot();
    snapshots.set(session.sessionId || sessionId, { ...snapshot, sessionId: session.sessionId || sessionId });
  }
  for (const [sessionId, lastRun] of recentRunOutcomes()) {
    if (snapshots.has(sessionId)) continue;
    snapshots.set(sessionId, { sessionId, running: false, runStartedAt: null, activity: null, waiting: [], lastRun });
  }
  return [...snapshots.values()];
}

/**
 * The running sessions parked on an extension's dialog, a subset of
 * getRunningRpcSessionIds(): same poll, so the sidebar can tell a run that needs
 * a person from one that is still working.
 */
export function getAwaitingInputRpcSessionIds(): string[] {
  const ids = new Set<string>();
  for (const [sessionId, session] of getRegistry()) {
    if (session.isAwaitingInput()) ids.add(session.sessionId || sessionId);
  }
  return [...ids];
}

/** One registered wrapper as the debug panel reads it (lib/debug-snapshot.ts). */
export interface RpcSessionDebugEntry {
  snapshot: DebugWrapperSnapshot;
  /** Matches liveness providers registered by file; never sent to the browser. */
  sessionFile: string | null;
  /** The MCP host's state; read for the session the panel shows only. */
  readMcp(): DebugMcpHost | null;
}

type MaybeStaleWrapper = Partial<Pick<AgentSessionWrapper, "isAlive" | "isRunning" | "getDebugSnapshot" | "getMcpDebugSnapshot">>;

/** A wrapper built before a hot reload has no getDebugSnapshot(): only state and running are known. */
function staleWrapperSnapshot(sessionId: string, wrapper: MaybeStaleWrapper): DebugWrapperSnapshot {
  let alive = false;
  let running = false;
  try { alive = typeof wrapper.isAlive === "function" && wrapper.isAlive() === true; } catch { /* unknown: closing */ }
  try { running = typeof wrapper.isRunning === "function" && wrapper.isRunning() === true; } catch { /* unknown: idle */ }
  return {
    sessionId,
    state: alive ? "alive" : "closing",
    stale: true,
    subagent: false,
    chatOnly: false,
    createdAt: null,
    startedAt: null,
    closingAt: null,
    extensions: "none",
    run: {
      running,
      streaming: false,
      promptRunning: false,
      pendingPrompts: 0,
      bashRunning: false,
      compacting: false,
      retrying: false,
      queuedMessages: 0,
      waitingForMcp: false,
      runningTools: 0,
      mutatingCommands: 0,
      replacement: null,
    },
    idle: { timeoutMs: SESSION_IDLE_TIMEOUT_MS, nextCheckAt: null, lastResetAt: null, forcedByStop: false },
    awaitingInput: false,
    pendingUiRequests: 0,
    customUis: 0,
    eventListeners: 0,
    lastEvent: null,
    lastCommand: null,
  };
}

/**
 * Every registered wrapper, closing ones included, for the debug panel. Reads the registry
 * global itself (getRegistry() installs process handlers) and only reads each wrapper: one
 * that fails to describe itself is listed as stale rather than failing the rest.
 */
export function getRpcSessionDebugSnapshots(): RpcSessionDebugEntry[] {
  const registry = globalThis.__piSessions;
  if (!(registry instanceof Map)) return [];
  const entries: RpcSessionDebugEntry[] = [];
  for (const [key, session] of registry) {
    const wrapper = session as MaybeStaleWrapper & { readonly sessionFile?: unknown };
    let snapshot: DebugWrapperSnapshot;
    try {
      snapshot = typeof wrapper.getDebugSnapshot === "function"
        ? wrapper.getDebugSnapshot()
        : staleWrapperSnapshot(key, wrapper);
    } catch {
      snapshot = staleWrapperSnapshot(key, wrapper);
    }
    if (!snapshot.sessionId) snapshot = { ...snapshot, sessionId: key };
    let sessionFile: string | null = null;
    try {
      sessionFile = typeof wrapper.sessionFile === "string" && wrapper.sessionFile ? wrapper.sessionFile : null;
    } catch { /* matched by id only */ }
    entries.push({
      snapshot,
      sessionFile,
      readMcp: () => typeof wrapper.getMcpDebugSnapshot === "function" ? wrapper.getMcpDebugSnapshot() : null,
    });
  }
  return entries;
}

/** The start and close history of a session id; null when no wrapper was started for it. */
export function getRpcSessionLifecycle(sessionId: string): DebugSessionLifecycle | null {
  const lifecycle = readSessionLifecycles()?.get(sessionId);
  if (!lifecycle || typeof lifecycle.starts !== "number") return null;
  return {
    starts: lifecycle.starts,
    firstStartedAt: lifecycle.firstStartedAt,
    lastStartedAt: lifecycle.lastStartedAt,
    lastClosedAt: lifecycle.lastClosedAt ?? null,
  };
}

/**
 * The startRpcSession() calls under way with no alive wrapper yet: a lock outlives the
 * wrapper's registration while a deferred model is switched to. `__new__…` and
 * `__recreate__…` keys name a start whose id pi has not chosen yet; once its wrapper is
 * registered, the key is looked up under that id.
 */
export function getRpcStartingSessionIds(): string[] {
  const locks = globalThis.__piStartLocks;
  if (!(locks instanceof Map)) return [];
  const sessions = globalThis.__piSessions;
  const registered = globalThis.__piStartRegisteredIds;
  const ids: string[] = [];
  for (const key of locks.keys()) {
    const registeredId = registered instanceof Map ? registered.get(key) : undefined;
    const id = typeof registeredId === "string" && registeredId ? registeredId : key;
    const wrapper = sessions instanceof Map ? sessions.get(id) as MaybeStaleWrapper | undefined : undefined;
    let alive = false;
    try { alive = typeof wrapper?.isAlive === "function" && wrapper.isAlive() === true; } catch { /* starting */ }
    if (!alive) ids.push(key);
  }
  return ids;
}

export function getCompletionNotificationSuppressedRpcSessionIds(): string[] {
  const ids = new Set<string>();
  for (const [sessionId, session] of getRegistry()) {
    if (session.isRunning() && session.hasSuppressedCompletionNotifications()) {
      ids.add(session.sessionId || sessionId);
    }
  }
  return [...ids];
}

/**
 * Get or create an AgentSession for the given session.
 * For new sessions (sessionFile === ""), pi generates its own id.
 * New sessions resolve enabledModels before construction so the initial model,
 * thinking pin, and SDK scopedModels share one settings snapshot.
 * Pass options.toolNames to pre-configure active tools (empty = all disabled).
 */
export function startRpcSession(
  sessionId: string,
  sessionFile: string,
  cwd: string | undefined,
  options: RpcSessionStartOptions = {},
): Promise<{ session: AgentSessionWrapper; realSessionId: string }> {
  return withSessionWriterLock(sessionId, () => startRpcSessionLocked(sessionId, sessionFile, cwd, options));
}

async function startRpcSessionLocked(
  sessionId: string,
  sessionFile: string,
  cwd: string | undefined,
  options: RpcSessionStartOptions = {},
): Promise<{ session: AgentSessionWrapper; realSessionId: string }> {
  const { initialModel, thinkingLevel } = options;
  void (options as { allowInitialModelFallback?: boolean }).allowInitialModelFallback;
  const requestedToolNames = options.toolNames === undefined
    ? undefined
    : validateSessionToolSelection(options.toolNames);
  const registry = getRegistry();
  const locks = getLocks();

  const existing = registry.get(sessionId);
  if (existing?.isAlive()) return { session: existing, realSessionId: sessionId };

  const inflight = locks.get(sessionId);
  if (inflight) return inflight;

  const closingWait = closingRpcSessionWait(sessionId);
  if (closingWait) {
    // Concurrent starts share this lock, then the one start that follows it.
    const waiting: Promise<{ session: AgentSessionWrapper; realSessionId: string }> = closingWait.finally(() => {
      // Deferred promise callback: the lock is installed before cleanup runs.
      if (locks.get(sessionId) === waiting) locks.delete(sessionId);
    }).then(() => startRpcSessionLocked(sessionId, sessionFile, cwd, options));
    locks.set(sessionId, waiting);
    return waiting;
  }

  // A wrapper destroyed a moment ago (idle eviction, restart) leaves a child
  // in its exit grace; opening or appending to the file before that process is
  // really gone would race its final flush (and a replacement spawn would
  // overlap two children on one file). The wait holds the start lock (the
  // closingWait shape above): a start that arrives while the child is dying
  // shares this one instead of racing beside it. No record means no child this
  // process knows of, and the original synchronous path is kept.
  const childExitGate = getChildExitWaits().get(sessionId);
  if (childExitGate) {
    const gated: Promise<{ session: AgentSessionWrapper; realSessionId: string }> = childExitGate.finally(() => {
      if (locks.get(sessionId) === gated) locks.delete(sessionId);
    }).then(() => startRpcSessionLocked(sessionId, sessionFile, cwd, options));
    locks.set(sessionId, gated);
    return gated;
  }

  let sessionManager: SessionManager;
  if (sessionFile) {
    // A shutdown hook can delete the file while this start waits for disposal.
    // SDK open() creates a fresh session for a missing path, so check after that wait.
    if (!existsSync(sessionFile)) {
      invalidateSessionPathCache(sessionId);
      invalidateSessionListCache();
      throw Object.assign(new Error("Session not found"), { status: 404 });
    }
    sessionManager = SessionManager.open(sessionFile, undefined);
  } else {
    if (!cwd) throw new Error("cwd is required for a new session");
    // A new chat is requested with the chat root; it gets a folder of its own.
    sessionManager = SessionManager.create(
      isChatRootPath(cwd) ? await createChatFolder() : cwd,
      undefined,
      options.parentSession ? { parentSession: options.parentSession } : undefined,
    );
  }
  const sessionCwd = sessionManager.getCwd();
  const sessionEntries = sessionManager.getEntries() as unknown as SessionEntry[];
  const chatWorkspace = isChatWorkspacePath(sessionCwd);
  const chatFolder = isChatFolderPath(sessionCwd);
  if (chatWorkspace) await ensureChatCwd(sessionCwd);
  // Unlocking lets a chat use the computer, so it is a local choice: a server that other
  // machines can reach never honours it.
  const chatUnlocked = chatFolder
    && !isNetworkExposedServer()
    && readChatUnlocked(sessionEntries);
  // The builtin subagent system is gone (the pi-subagents package runs its
  // own children inside the CLI child); legacy subagent-child session files
  // open as ordinary sessions. The marker reader stays for the session routes.
  const persistedToolNames = readSessionToolSelection(sessionEntries);
  // A chat has no tool preset to pick: it loads what a project session loads, and the
  // chat policy extension withholds the coding tools (lib/chat-workspace-policy.ts).
  const pinnedToolNames = chatWorkspace
    ? undefined
    : persistedToolNames ?? requestedToolNames;
  if (!chatWorkspace && persistedToolNames === undefined && requestedToolNames !== undefined) {
    appendSessionToolSelection(sessionManager, requestedToolNames);
  }
  const sessionPolicy = deriveSessionPolicy({
    chatWorkspace,
    chatUnlocked,
    chatOnly: pinnedToolNames?.length === 0,
  });
  const chatOnly = sessionPolicy.kind === "chat-only";
  // A side chat (ADR 0007) starts as a normal session, or as Chat only, with fewer tools.
  // A chat folder never holds one.
  const isSideChat = !chatWorkspace && hasSideMetadata(sessionEntries);
  if (isSideChat && !readSideRelation(sessionEntries)) throw new Error("Invalid side chat metadata");
  const sideChatTools = isSideChat && !chatOnly;
  const selectedToolNames = sideChatTools
    ? sideToolNames(pinnedToolNames, sessionManager.getBranch().flatMap((entry) => (
        entry.type === "message" && entry.message.role === "system" ? [entry.message] : []
      )))
    : pinnedToolNames;
  const finishStartingSession = trackStartingSession(sessionCwd);
  const starting = (async () => {
    // The CLI engine: every session runs on a `pi --mode rpc` child (M4:
    // the in-process path is gone; the pi-subagents package spawns its own
    // children inside the CLI child).
    {
      if (chatWorkspace) {
        const chatFilesEnabled = chatWorkspace && !isNetworkExposedServer();
        // A new chat starts on the model and reasoning level picked in
        // Settings › Chats (an explicit pick for this session still wins);
        // the factory resolves the model against the child's own catalog,
        // falling back to its default when unconfigured (mirrors the
        // in-process hasConfiguredAuth guard).
        const branch = sessionManager.getBranch();
        const chatHasMessages = branch.some((entry) => entry.type === "message" && entry.message.role !== "system");
        const chatSettings = !chatHasMessages ? readChatSettings() : null;
        const chatInitialModel = initialModel ?? chatSettings?.model ?? undefined;
        const chatThinking = thinkingLevel ?? chatSettings?.thinkingLevel ?? undefined;
        const started = await startCliRpcSessionFromManager(sessionManager, {
          sessionId,
          executable: resolvePiExecutable(),
          chatWorkspace: {
            folder: chatFolder,
            unlocked: chatUnlocked,
            filesEnabled: chatFilesEnabled,
            systemPrompt: chatWorkspacePrompt(chatFilesEnabled, { folder: chatFolder, unlocked: chatUnlocked }),
          },
          ...(chatInitialModel ? { initialModel: chatInitialModel } : {}),
          ...(chatThinking ? { thinkingLevel: chatThinking } : {}),
          onAgentRunComplete: pushRunOutcome,
          onAttentionNeeded: pushAttentionNeeded,
          registerWrapper: (wrapper, realSessionId) => {
            registerRpcWrapper(wrapper);
            recordStartRegisteredId(sessionId, realSessionId);
          },
        }, undefined);
        return { session: started.wrapper, realSessionId: started.realSessionId };
      }
      // A chat-only pin sends the exact prompt built from the session cwd's
      // context files (the same material the in-process extension reads).
      let chatOnlyExactPrompt: string | undefined;
      if (chatOnly) {
        const offline = await createAgentSessionServices({
          cwd: sessionCwd,
          agentDir: getAgentDir(),
          // Nothing here runs a model, but the app's runtime keeps a default one
          // (with Google AI Ultra) from being built around the exclusion.
          modelRuntime: await createAppModelRuntime({ authPath: join(getAgentDir(), "auth.json"), modelsPath: join(getAgentDir(), "models.json") }),
          ...(projectTrustReloadOptions(sessionCwd, getAgentDir())
            ? { resourceLoaderReloadOptions: projectTrustReloadOptions(sessionCwd, getAgentDir()) }
            : {}),
        });
        chatOnlyExactPrompt = contextFilesSystemPrompt(
          offline.resourceLoader.getAgentsFiles().agentsFiles,
        );
      }
      const started = await startCliRpcSessionFromManager(sessionManager, {
        sessionId,
        executable: resolvePiExecutable(),
        ...(chatOnlyExactPrompt !== undefined ? { chatOnlyExactPrompt, chatOnly: true } : {}),
        ...(initialModel ? { initialModel } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(isSideChat ? { sideChat: true, suppressCompletionNotifications: true } : {}),
        onAgentRunComplete: pushRunOutcome,
        onAttentionNeeded: pushAttentionNeeded,
        registerWrapper: (wrapper, realSessionId) => {
          registerRpcWrapper(wrapper);
          recordStartRegisteredId(sessionId, realSessionId);
        },
      }, selectedToolNames);
      return { session: started.wrapper, realSessionId: started.realSessionId };
    }

  })().finally(() => {
    locks.delete(sessionId);
    forgetStartRegisteredId(sessionId);
    finishStartingSession();
  });

  locks.set(sessionId, starting);
  return starting;
}
