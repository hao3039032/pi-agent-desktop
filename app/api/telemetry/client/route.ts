import { NextResponse } from "next/server";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { isPageUsageName } from "@/lib/telemetry/allow-list";
import { recordError, recordUsage, telemetryEnabledNow } from "@/lib/telemetry/store";

export const dynamic = "force-dynamic";

const MAX_USAGE_NAMES = 50;
const MAX_COUNT_PER_BATCH = 100;
const MAX_ERRORS = 10;

/**
 * The page's share of "Send error reports and usage data": feature counts it
 * batches (lib/telemetry/client.ts) and errors it did not catch, kept by
 * lib/telemetry/store.ts like the server's own. The page is not trusted to
 * decide what that is: only a listed counter name is kept (as `ui.<name>`),
 * and of an error only its class, as one of the fixed names; any message,
 * stack or location in the request is ignored.
 */
export async function POST(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }
  let body: { usage?: unknown; errors?: unknown };
  try {
    body = await req.json() as { usage?: unknown; errors?: unknown };
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  if (!telemetryEnabledNow()) return new NextResponse(null, { status: 204 });

  if (body.usage && typeof body.usage === "object" && !Array.isArray(body.usage)) {
    for (const [name, count] of Object.entries(body.usage).slice(0, MAX_USAGE_NAMES)) {
      if (!isPageUsageName(name) || typeof count !== "number" || !Number.isFinite(count) || count <= 0) continue;
      recordUsage(`ui.${name}`, Math.min(Math.floor(count), MAX_COUNT_PER_BATCH));
    }
  }
  if (Array.isArray(body.errors)) {
    for (const error of body.errors.slice(0, MAX_ERRORS)) {
      if (!error || typeof error !== "object") continue;
      recordError({ source: "client", kind: (error as Record<string, unknown>).kind, where: "page" });
    }
  }
  return new NextResponse(null, { status: 204 });
}
