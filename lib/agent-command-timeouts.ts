/** Shared by the browser request and the CLI adapter: one control RPC may wait this long. */
export const CLI_CONTROL_TIMEOUT_MS = 30_000;

/** Stop clears the CLI queue before aborting; the HTTP deadline must cover both RPCs plus delivery. */
export const STOP_REQUEST_TIMEOUT_MS = 2 * CLI_CONTROL_TIMEOUT_MS + 5_000;

/** A shell Stop has no queue-clear step. */
export const BASH_STOP_REQUEST_TIMEOUT_MS = CLI_CONTROL_TIMEOUT_MS + 5_000;
