import { createHmac } from "node:crypto";
import { type NextRequest, NextResponse } from "next/server";
import { isDesktopApiRequestAllowed } from "./desktop-api-auth.ts";
import { takeDesktopApiToken } from "./desktop-server-token.ts";
import { isLoopbackRequest } from "./remote-access.ts";
import { createWebSessionToken, isValidWebSessionToken } from "./web-auth.ts";

export const DESKTOP_SESSION_COOKIE = "pi_desktop_session";

/**
 * Whether this HTTP server was started by the desktop shell, which sets the token env.
 * Read through `takeDesktopApiToken()`: the first read anywhere moves the token
 * out of `process.env` into one holder for the process, so a direct env read
 * here would see nothing after `isDesktopApiRequestAllowed()` ran.
 */
export function isDesktopServerProcess(): boolean {
  const token = takeDesktopApiToken();
  return Boolean(token && token.length >= 32);
}

function desktopSessionKey(): string | undefined {
  const token = takeDesktopApiToken();
  if (!token || token.length < 32) return undefined;
  // Domain-separated: neither the API token nor a browser cookie is a desktop cookie.
  return createHmac("sha256", token).update("pi-desktop-web-session-v1").digest("hex");
}

/**
 * The native window's bootstrap (`/api/desktop/auth`): the per-process token
 * authenticates it. `isLoopbackRequest`, not `isLocalRequest`: with "Allow
 * network access" the server binds beyond loopback, and the WebView's own call
 * must still pass (a LAN peer without the token fails `isDesktopApiRequestAllowed`).
 */
export function isDesktopBootstrapRequest(request: Request): boolean {
  return isLoopbackRequest(request) && isDesktopApiRequestAllowed(request);
}

/** The WebView's own cookie, keyed by the desktop token; the same loopback reading as the bootstrap. */
export function isDesktopWebSession(request: NextRequest): boolean {
  const key = desktopSessionKey();
  return Boolean(key) && isLoopbackRequest(request)
    && isValidWebSessionToken(request.cookies.get(DESKTOP_SESSION_COOKIE)?.value, key);
}

/** Only call after token authorization; never issue this cookie for a browser password. */
export function desktopSessionResponse(body: unknown): NextResponse {
  const key = desktopSessionKey();
  if (!key) throw new Error("Desktop authorization unavailable");
  const response = NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });
  response.cookies.set({
    name: DESKTOP_SESSION_COOKIE,
    value: createWebSessionToken(key),
    httpOnly: true,
    sameSite: "strict",
    path: "/",
    // The desktop server is HTTP loopback. No Max-Age: this is a session cookie,
    // and a new desktop process token invalidates it at the next cold start.
    secure: false,
  });
  return response;
}
