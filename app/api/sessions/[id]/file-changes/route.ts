import { NextResponse } from "next/server";
import { buildSessionChangeSource } from "@/lib/file-changes/session-source";
import { listSessionChanges } from "@/lib/file-changes/turn-changes";

/**
 * GET /api/sessions/[id]/file-changes — every displayed turn of the session's
 * active branch with the files it changed, as the capture recorded them
 * (before/after snapshots) or, for turns it never saw, as the transcript's
 * own account. Numbers come from the same @pierre/diffs parse the viewer
 * renders. Read-only: blobs are never addressed here, only through a turn
 * and a path the detail route authorizes.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const url = new URL(req.url);
  const { id } = await params;
  try {
    const leaf = url.searchParams.get("leaf");
    const resolved = await buildSessionChangeSource(id, { leafId: leaf === null ? undefined : leaf });
    if (!resolved) return NextResponse.json({ error: "Session not found" }, { status: 404 });
    const list = listSessionChanges(resolved.source);
    if (resolved.prunedAt) list.store.prunedAt = resolved.prunedAt;
    return NextResponse.json(list, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}
