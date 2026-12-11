import { NextResponse } from "next/server";
import path from "path";
import { getAllowedFileRoots, isFilePathAllowed } from "@/lib/file-access";
import { isCredentialPath } from "@/lib/credential-paths";
import { isFilePathReferencedByEntries } from "@/lib/session-file-references-core";
import { hasParentDirectorySegment } from "@/lib/path-security";
import { buildSessionChangeSource } from "@/lib/file-changes/session-source";
import { FileChangesPoolError } from "@/lib/file-changes/diff-pool";
import { branchStateOf, computeTurnChangeDetailAsync } from "@/lib/file-changes/turn-changes";

/**
 * GET /api/sessions/[id]/file-changes/detail?anchor=<entryId>&path=<absolute>
 * — one path's change in one displayed turn, with the parsed diff the viewer
 * shows, computed at highest priority in the bounded diff worker pool.
 * Authorization mirrors /api/files: the path must be inside the allowed roots
 * or be a file the session itself names, never a `..` path, and never a
 * credential store. The anchor must be a turn of the session's active branch;
 * a record is only served for a path a record of that turn names, so no blob
 * can be reached by id alone.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const url = new URL(req.url);
    const anchor = url.searchParams.get("anchor")?.trim() ?? "";
    const requestedPath = url.searchParams.get("path")?.trim() ?? "";
    if (!anchor || !requestedPath) {
      return NextResponse.json({ error: "anchor and path are required" }, { status: 400 });
    }
    if (hasParentDirectorySegment(requestedPath)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }
    const targetPath = path.resolve(requestedPath);
    if (isCredentialPath(targetPath)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }
    // The tab names the branch leaf it was opened on; the detail stays on
    // that branch after the conversation navigated elsewhere.
    const leaf = url.searchParams.get("leaf");
    const resolved = await buildSessionChangeSource(id, { leafId: leaf === null ? undefined : leaf });
    if (!resolved) return NextResponse.json({ error: "Session not found" }, { status: 404 });
    const branch = branchStateOf(resolved.source);
    if (branch === "unknown-leaf") {
      return NextResponse.json({ error: "The branch position is not an entry of this session", code: "unknown-leaf" }, { status: 404 });
    }
    const allowedRoots = await getAllowedFileRoots();
    const referenced = isFilePathReferencedByEntries(targetPath, resolved.source.entries);
    if (!referenced && !isFilePathAllowed(targetPath, allowedRoots)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }
    const detail = await computeTurnChangeDetailAsync(resolved.source, anchor, targetPath, {
      signal: req.signal,
    });
    if (!detail) {
      // Not a turn of this branch, or no record of this path in it: both are
      // "nothing recorded here", never another branch's change.
      return NextResponse.json({ error: "No change recorded for this turn and path", code: branch === "empty" ? "branch-empty" : "not-recorded" }, { status: 404 });
    }
    return NextResponse.json(detail, { headers: { "Cache-Control": "no-store" } });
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
