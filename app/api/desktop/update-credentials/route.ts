import { NextResponse } from "next/server";
import { isDesktopBootstrapRequest } from "@/lib/desktop-web-auth";
import { isDesktopUpdateRequestAuthorized } from "@/lib/desktop-update-auth";
import {
  UpdateCredentialError,
  readUpdateProxyCredential,
} from "@/lib/distro/update-proxy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The saved LW key, for the native shell's `lw` update route only.
 *
 * Three checks, all required:
 * 1. `isDesktopBootstrapRequest` — this computer, the desktop token and no
 *    relay mark. A LAN client, a Tailscale login or a relay-replayed phone
 *    request is refused even if it somehow carries both tokens (`proxy.ts`
 *    refuses those before this handler too).
 * 2. This launch's internal token, which the trusted WebView cannot read. That
 *    is the difference between "the desktop UI" and "the shell process": only
 *    the shell may see the key in plain text.
 *
 * The answer is minimal and never cached. A request without the internal token
 * fails closed — a development server has no bypass.
 */
export async function GET(request: Request) {
  if (!isDesktopBootstrapRequest(request)) {
    return new NextResponse("Not the desktop shell", {
      status: 403,
      headers: { "Cache-Control": "no-store" },
    });
  }
  if (!isDesktopUpdateRequestAuthorized(request)) {
    return new NextResponse("Not the desktop update channel", {
      status: 403,
      headers: { "Cache-Control": "no-store" },
    });
  }

  try {
    const credential = readUpdateProxyCredential();
    return NextResponse.json(credential, {
      headers: { "Cache-Control": "no-store", Pragma: "no-cache" },
    });
  } catch (error) {
    const reason = error instanceof UpdateCredentialError ? error.reason : "unreadable";
    return NextResponse.json(
      { reason },
      { status: 409, headers: { "Cache-Control": "no-store" } },
    );
  }
}
