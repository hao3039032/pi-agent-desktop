import { NextResponse } from "next/server";
import { buildSessionChangeSource } from "@/lib/file-changes/session-source";
import { FileChangesPoolError } from "@/lib/file-changes/diff-pool";
import { branchStateOf, computeTurnChangeStats } from "@/lib/file-changes/turn-changes";

/**
 * GET /api/sessions/[id]/file-changes/stats?anchor=<entryId>[&leaf=<leafId>][&priority=latest|visible]
 * — computes exact +/- line counts for ONE displayed turn of the session's
 * active branch inside the bounded diff worker pool (without building
 * FileDiffMetadata). Never computes the entire session's history in one call,
 * never serves file contents, and honours request abort signals so switching
 * sessions cancels queued work.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const url = new URL(req.url);
    const anchor = url.searchParams.get("anchor")?.trim() ?? "";
    if (!anchor) {
      return NextResponse.json({ error: "anchor is required" }, { status: 400 });
    }
    const rawPriority = url.searchParams.get("priority");
    const priority = rawPriority === "visible" ? "visible" : "latest";
    const leaf = url.searchParams.get("leaf");
    const resolved = await buildSessionChangeSource(id, { leafId: leaf === null ? undefined : leaf });
    if (!resolved) return NextResponse.json({ error: "Session not found" }, { status: 404 });
    const branch = branchStateOf(resolved.source);
    if (branch === "unknown-leaf") {
      return NextResponse.json({ error: "The branch position is not an entry of this session", code: "unknown-leaf" }, { status: 404 });
    }
    if (branch === "empty") {
      return NextResponse.json({ error: "No change recorded for this turn", code: "branch-empty" }, { status: 404 });
    }
    const stats = await computeTurnChangeStats(resolved.source, anchor, {
      priority,
      signal: req.signal,
    });
    if (!stats) {
      return NextResponse.json({ error: "No change recorded for this turn", code: "not-recorded" }, { status: 404 });
    }
    return NextResponse.json(stats, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if ((error as { name?: unknown })?.name === "AbortError") {
      return new NextResponse(null, { status: 499 });
    }
    if (error instanceof FileChangesPoolError && error.retryable) {
      return NextResponse.json(
        { error: error.message, code: error.code, retryable: true },
        { status: 503, headers: { "Cache-Control": "no-store" } },
      );
    }
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}
