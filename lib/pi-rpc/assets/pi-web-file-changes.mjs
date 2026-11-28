/**
 * The pi-web file-changes capture extension, loaded into every `pi --mode rpc`
 * child the CLI engine spawns (`--extension <this file>`), next to the bridge
 * and the artifacts guide. It is a thin adapter: every hook delegates to the
 * capture engine in lib/file-changes/capture.mjs (plain JS, unit-tested
 * without a pi binary), which writes the sidecar store under
 * `<agentDir>/pi-web/file-changes/`.
 *
 * Why it lives in the child and uses only public lifecycle events:
 * - `tool_call` runs in this process before the tool executes and is awaited,
 *   so the preimage it reads is the file as it was. The host only learns of a
 *   call through an SSE notification, which arrives after execution started —
 *   too late for a preimage.
 * - `tool_result` runs after execution: the postimage. `turn_end` carries the
 *   toolResult entry ids, `tool_call` sees the assistant entry already
 *   persisted, so every record names real entries of the real branch.
 * - It never touches a session file, a tool's arguments or result, the system
 *   prompt, or git's index; a handler that throws would block a tool call
 *   (pi's fail-safe rule), so the engine catches everything and records a flag
 *   instead.
 *
 * Loaded for every session kind (normal, chat-only pin, chat workspace): a
 * session without tools simply records nothing.
 */

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { createFileChangesCapture } from "../../file-changes/capture.mjs";
import { isExplicitWriteToolName, isReadOnlyBuiltin } from "../../file-changes/contract.mjs";

export default function createFileChangesExtension(pi) {
  // The latest event's context stands in when the engine reports a failure
  // outside a hook (a blob write that failed on its own).
  let latestCtx = null;
  const capture = createFileChangesCapture({
    agentDir: () => getAgentDir(),
    log: (line) => console.error(`[pi-web file-changes] ${line}`),
    notify: (message, level) => {
      try {
        latestCtx?.ui?.notify?.(message, level);
      } catch {
        // The notice is best effort.
      }
    },
  });

  // A call that cannot write (read-only built-ins, or a tool whose
  // annotations say so) skips the manifest pass around it. Tools without
  // the read-only hint are bracketed, MCP's default included.
  const mayWrite = (toolName) => {
    if (isReadOnlyBuiltin(toolName) || isExplicitWriteToolName(toolName)) return false;
    try {
      return pi.getAllTools().find((tool) => tool.name === toolName)?.annotations?.readOnlyHint !== true;
    } catch {
      return true;
    }
  };
  // A session without any tool that can write (the chat-only pin) never
  // lists its folder: there is nothing a baseline would help.
  const canWriteAnything = () => {
    try {
      return pi.getActiveTools().some((name) => mayWrite(name) || isExplicitWriteToolName(name));
    } catch {
      return true;
    }
  };
  const withCtx = (handler) => (event, ctx) => {
    latestCtx = ctx;
    return handler(event, ctx);
  };

  pi.on("session_start", withCtx(capture.sessionStart));
  pi.on("before_agent_start", withCtx((event, ctx) => capture.beginRun(event, ctx, { canWrite: canWriteAnything() })));
  pi.on("tool_call", withCtx(capture.beforeToolCall));
  pi.on("tool_result", withCtx((event, ctx) => capture.afterToolCall(event, ctx, { mayWrite: mayWrite(event.toolName) })));
  pi.on("tool_execution_end", withCtx(capture.toolEnded));
  pi.on("turn_end", withCtx(capture.turnEnd));
  pi.on("agent_settled", withCtx(capture.settled));
  pi.on("session_shutdown", withCtx(capture.settled));
}
