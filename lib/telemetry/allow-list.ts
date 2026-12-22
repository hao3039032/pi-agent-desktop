/**
 * The whole vocabulary of a telemetry report in this fork (LW): how many
 * times a listed feature was used, and how many times an error of a listed
 * class happened at a listed place. Nothing else fits. No message, cause,
 * stack, path, route, title or any other text that a person, a provider or a
 * page chose can be stored, loaded or sent, because every value that enters
 * the store, the file or a request passes through a `to…` function here, and
 * each answers a value from one of the lists below or the neutral one.
 *
 * No Node imports: the page bundles this module too (lib/telemetry/client.ts).
 * A new counter, error class or place is added to these lists on purpose, and
 * lib/telemetry/allow-list.test.mjs checks that the names the app counts with
 * are all listed.
 */

// ── Feature counters ──

/**
 * Agent commands a person chose to run, counted as `cmd.<type>`. The list the
 * session wrapper counts with (lib/rpc-manager.ts); status reads and dialog
 * plumbing are left out.
 */
export const COUNTED_COMMAND_TYPES: ReadonlySet<string> = new Set([
  "prompt", "steer", "follow_up", "abort", "bash", "compact", "fork", "fork_branch", "clone",
  "navigate_tree", "set_model", "set_thinking_level", "set_tools", "set_session_name", "reload",
  "set_auto_compaction", "set_auto_retry",
]);

/** Counted by the server itself: startup, the agent routes, the scheduler. */
const SERVER_USAGE_NAMES: ReadonlySet<string> = new Set([
  "app.start",
  "session.new.project",
  "session.new.chat",
  "relay.prompt",
  "scheduled.run.auto",
  "scheduled.run.manual",
]);

/** The workspace pages and Settings sections the page counts opening of. */
export const PAGE_VIEWS: readonly string[] = ["tasks", "scheduled", "artifacts"];
export const SETTINGS_SECTIONS: readonly string[] = ["general", "appearance", "models", "skills", "plugins", "mcp"];

/** What the page counts (lib/telemetry/client.ts); the server keeps each as `ui.<name>`. */
const PAGE_USAGE_NAMES: ReadonlySet<string> = new Set([
  "app.open",
  "panel.right",
  ...PAGE_VIEWS.map((view) => `page.${view}`),
  ...SETTINGS_SECTIONS.map((section) => `settings.${section}`),
]);

/** Every counter a stored day may hold, and so a report may carry. */
export const STORED_USAGE_NAMES: ReadonlySet<string> = new Set([
  ...SERVER_USAGE_NAMES,
  ...[...COUNTED_COMMAND_TYPES].map((type) => `cmd.${type}`),
  ...[...PAGE_USAGE_NAMES].map((name) => `ui.${name}`),
]);

/** A name the page may count (`trackUsage`); anything else is not counted. */
export function isPageUsageName(name: unknown): name is string {
  return typeof name === "string" && PAGE_USAGE_NAMES.has(name);
}

/** A counter the server may count (`recordUsage`), a stored day may hold and a report may carry; anything else is not. */
export function isStoredUsageName(name: unknown): name is string {
  return typeof name === "string" && STORED_USAGE_NAMES.has(name);
}


// ── Errors ──

/**
 * The error classes a report may name: JavaScript's own, Node's system errors
 * and the DOMException names a page or a fetch can throw. Any other class
 * (an app's or a provider's own, or a `name` that was overwritten) counts as
 * "Error"; a thrown value that is not an error as "NonError".
 */
export const ERROR_KINDS: ReadonlySet<string> = new Set([
  "Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError", "EvalError", "URIError", "AggregateError",
  "SystemError",
  "AbortError", "TimeoutError", "NetworkError", "SecurityError", "QuotaExceededError", "InvalidStateError",
  "NotSupportedError", "DataCloneError", "UnknownError",
  "NonError",
]);

/** The class name of a thrown value, or a stored one: one of ERROR_KINDS, never anything else. */
export function toErrorKind(value: unknown): string {
  return typeof value === "string" && ERROR_KINDS.has(value) ? value : "Error";
}

/**
 * Where an error happened, as the app names it. The server's own are the
 * process hooks in instrumentation-node.ts and the kind of route Next was
 * serving (instrumentation.ts); the page's are all "page". Anything else is
 * "other": a route pattern, a request path or a page location is never kept.
 */
export const ERROR_SITES: ReadonlySet<string> = new Set([
  "uncaught", "unhandled-rejection", "route", "render", "action", "middleware", "page", "other",
]);

/** One of ERROR_SITES, "other" for anything that is not listed. */
export function toErrorSite(value: unknown): string {
  return typeof value === "string" && ERROR_SITES.has(value) ? value : "other";
}

/** When it happened, as this app writes it (an ISO timestamp); anything else is left out. */
export function toTimestamp(value: unknown): string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) ? value : "";
}

/** Every error class and place a report may name, for a check that the vocabulary stays closed. */
export const ERROR_KIND_LIST: readonly string[] = [...ERROR_KINDS];
export const ERROR_SITE_LIST: readonly string[] = [...ERROR_SITES];
