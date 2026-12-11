import { NextResponse } from "next/server";
import { buildSessionChangeSource } from "@/lib/file-changes/session-source";
import { listSessionChanges } from "@/lib/file-changes/turn-changes";

/**
 * GET /api/sessions/[id]/file-changes — lightweight metadata list of every
 * displayed turn of the session's active branch with the files it changed and
 * their status. Reads zero blob contents, runs zero diffs, and performs zero
 * expensive legacy patch parses; line counts are requested lazily per turn via
 * `/file-changes/stats` and full diffs on click via `/file-changes/detail`.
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
