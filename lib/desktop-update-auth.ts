/**
 * The server half of the desktop update credential channel.
 *
 * The shell generates a fresh random token on every launch, hands it to this
 * process through the environment and never exposes it to the webview, IPC, a
 * log line or a disk file. `GET /api/desktop/update-credentials` requires it
 * together with the normal desktop token, so the trusted WebView (which can
 * read the desktop token through `get_desktop_api_token`) still cannot read the
 * saved LW key in plain text — only another real process is refused by the
 * missing token, and this is not a boundary against arbitrary local code that
 * already runs with this user's rights.
 *
 * The token is removed from `process.env` when it is captured, before any
 * agent, MCP or terminal child can inherit it, and kept on `globalThis` so a
 * hot reload of this module neither loses it nor re-reads an environment
 * variable that no longer exists.
 */

import { createHash, timingSafeEqual } from "node:crypto";

export const DESKTOP_UPDATE_TOKEN_ENV = "PI_DESKTOP_UPDATE_TOKEN";
export const DESKTOP_UPDATE_TOKEN_HEADER = "x-pi-desktop-update-token";

const STORE_KEY = "__piDesktopUpdateToken";

type UpdateTokenStore = { token: string | null };

function store(): UpdateTokenStore {
  const scope = globalThis as typeof globalThis & { [STORE_KEY]?: UpdateTokenStore };
  scope[STORE_KEY] ??= { token: null };
  return scope[STORE_KEY];
}

/**
 * Move the token out of the environment into process memory.
 *
 * Idempotent: the second call (a hot reload) finds no variable and keeps what
 * the first call captured. A missing or too-short value stays absent, so the
 * route fails closed — a development server has no bypass.
 */
export function captureDesktopUpdateToken(
  env: NodeJS.ProcessEnv = process.env,
): void {
  const raw = env[DESKTOP_UPDATE_TOKEN_ENV];
  if (raw === undefined) return;
  delete env[DESKTOP_UPDATE_TOKEN_ENV];
  const token = raw.trim();
  store().token = token.length >= 32 ? token : null;
}

/** The captured token, or null when this process was not started by the shell. */
export function getDesktopUpdateToken(): string | null {
  return store().token;
}

/** Test seam: forget the captured token. */
export function resetDesktopUpdateTokenForTest(): void {
  store().token = null;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Whether the request carries this launch's internal token.
 *
 * Compared as digests so the comparison is length-independent and constant
 * time, and so a prefix of the real token never matches.
 */
export function isDesktopUpdateRequestAuthorized(
  request: Request,
  expectedToken: string | null = getDesktopUpdateToken(),
): boolean {
  const expected = expectedToken?.trim();
  const provided = request.headers.get(DESKTOP_UPDATE_TOKEN_HEADER)?.trim();
  if (!expected || expected.length < 32 || !provided) return false;
  return timingSafeEqual(digest(expected), digest(provided));
}
