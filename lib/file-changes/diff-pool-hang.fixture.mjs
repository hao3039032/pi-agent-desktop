// Controlled worker fixture for testing hard timeout termination, crash recovery,
// queue priority preemption, and queued cancellation in lib/file-changes/diff-pool.test.mjs.
// Excluded from desktop packaging because prepare-desktop.mjs skips `*.fixture.mjs`.
import { parentPort } from "node:worker_threads";

if (parentPort) {
  parentPort.on("message", (task) => {
    const marker = typeof task.beforeText === "string" ? task.beforeText : "";
    if (marker === "__HANG__") {
      // Simulate a genuinely wedged synchronous worker thread.
      const sab = new SharedArrayBuffer(4);
      const arr = new Int32Array(sab);
      Atomics.wait(arr, 0, 0, 30_000);
      return;
    }
    if (marker === "__CRASH__") {
      process.exit(2);
    }
    if (marker.startsWith("__DELAY__:")) {
      const [, msText, label] = marker.split(":");
      const ms = Number(msText) || 30;
      setTimeout(() => {
        if (task.type === "detail-captured") {
          parentPort.postMessage({
            id: task.id,
            ok: true,
            result: {
              status: "modified",
              added: 1,
              removed: 1,
              flags: [],
              fileDiff: { name: task.name, hunks: [] },
              beforeText: label ?? "before",
              afterText: task.afterText ?? "after",
            },
          });
        } else {
          parentPort.postMessage({
            id: task.id,
            ok: true,
            result: {
              status: "modified",
              statsStatus: "ready",
              added: Number(task.afterText) || 1,
              removed: 0,
              flags: [],
            },
          });
        }
      }, ms);
      return;
    }
    parentPort.postMessage({
      id: task.id,
      ok: true,
      result: task.type === "detail-captured"
        ? { status: "modified", added: 2, removed: 1, flags: [], fileDiff: { name: task.name, hunks: [] }, beforeText: "a\n", afterText: "b\n" }
        : { status: "modified", statsStatus: "ready", added: 2, removed: 1, flags: [] },
    });
  });
}
