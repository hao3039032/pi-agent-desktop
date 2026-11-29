import { NextResponse } from "next/server";
import { isDesktopBootstrapRequest } from "@/lib/desktop-web-auth";
import { readUpdateAvailability } from "@/lib/distro/update-proxy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Whether the LW update route can authenticate, for the settings card.
 *
 * The card may not offer a route the shell would refuse, and the native side
 * cannot read `models.json`, so this reports the same verdict the credential
 * channel uses — as a reason only. No key, address or file content is
 * serialized, which is why the normal desktop token is enough here: the
 * per-launch internal token is only required where the key itself is handed
 * over (`/api/desktop/update-credentials`).
 */
export async function GET(request: Request) {
  if (!isDesktopBootstrapRequest(request)) {
    return new NextResponse("Not the desktop shell", {
      status: 403,
      headers: { "Cache-Control": "no-store" },
    });
  }

  return NextResponse.json(readUpdateAvailability(), {
    headers: { "Cache-Control": "no-store", Pragma: "no-cache" },
  });
}
