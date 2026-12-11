import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const display = await jiti.import("../lib/message-display.ts");
const { buildSessionContext } = await jiti.import("../lib/session-reader.ts");
const { listSessionChanges, turnChangeDetail } = await jiti.import("../lib/file-changes/turn-changes.ts");
const source = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
// Execute the component's ACTUAL rendering loop, not a copy of its ordering
// algorithm. Leaf components are inert descriptors so no browser, model or
// the application's installed SDK state is needed.
const helpers = source.slice(source.indexOf("function hasFinalAssistantAnswer("), source.indexOf("function getUserInputText("));
const loopStart = source.indexOf("const rendered: ReactNode[] = [];");
const loopEnd = source.indexOf("const { startIndex } = getVisibleRenderWindow(", loopStart);
assert.ok(loopStart >= 0 && loopEnd > loopStart, "render loop boundaries must exist");
// The loop folds runs of tool-only steps through pushToolSteps / turnItems,
// defined just above it (lib/tool-step-groups.ts supplies the grouping itself).
const stepHelpers = source.indexOf("const pushToolSteps = ");
assert.ok(stepHelpers >= 0 && stepHelpers < loopStart, "tool-step helpers must precede the loop");
const loop = source.slice(stepHelpers, loopEnd);
const toolSteps = await jiti.import("../lib/tool-step-groups.ts");
const turnImages = await jiti.import("../lib/turn-result-images.ts");
assert.ok(loop.includes("idx = endIdx"));
const compiled = ts.transpile(helpers + loop + "\nreturn rendered;", {
  target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React,
});
const text = (value) => ({ role: "assistant", content: [{ type: "text", text: value }] });
const tool = (name) => ({ role: "assistant", content: [{ type: "text", text: "working" }, { type: "toolCall", toolCallId: name, toolName: name, input: {} }] });
const result = (name) => ({ role: "toolResult", toolCallId: name, content: [] });
const user = { role: "user", content: "request" };
const notice = (customType = "subagent-notify") => ({ role: "custom", customType, display: false, content: "worker completed" });
const live = tool("NEW-live-tool");

function render(messages, overrides = {}) {
  const keys = messages.map((_, i) => `entry-${i}`);
  // As the component computes it: anchors plus the extension messages that opened a run, with
  // the open tail (a run is under way in this harness).
  const turnAnchors = display.getTurnAnchors(messages, { openTail: true });
  const R = { createElement: (type, props, ...children) => type === "MessageView"
    ? { kind: "live", key: props.key, message: props.message }
    : { type, key: props?.key, props, children } };
  const env = {
    React: R, messages, messageKeys: keys, entryIds: keys, turnAnchors,
    streamState: { isStreaming: true, streamingMessage: live }, agentRunning: true,
    lastAnchorIdx: messages.findLastIndex((_, i) => turnAnchors[i]),
    ...display,
    getFinalSplit: (message) => {
      const split = display.splitFinalAssistantBlocks(message);
      return { ...split, answerMessage: split.answerBlocks.length ? { ...message, content: split.answerBlocks } : null,
        processMessage: { ...message, content: split.processBlocks } };
    },
    renderMessage: (idx, options = {}) => ({ kind: "history", idx, key: options.keyPrefix ? `${options.keyPrefix}-${keys[idx]}` : keys[idx], options, message: options.messageOverride ?? messages[idx] }),
    messageKeySessionId: "test-session", collectTurnResultImages: () => [], toolResultsMap: new Map(),
    customGeneratedImage: () => false, pendingSearchScroll: null, searchBlock: null,
    visibleRefIndexByMessage: new Map(), messageRefs: { current: [] },
    TurnImageOwner: "TurnImageOwner", ProcessDetailsGroup: "ProcessDetailsGroup",
    ToolStepGroup: "ToolStepGroup", TurnResultImages: "TurnResultImages", ...toolSteps,
    TurnImageTargetContext: { Provider: "ImageContext" }, MessageView: "MessageView",
    getTurnWrittenFiles: () => [], turnChangesByAnchor: new Map(), messageCwd: "/sandbox", t: (s) => s,
    hasStreamingContent: true, modelNames: {}, openFile: () => {}, onOpenSession: () => {},
    sessionChanges: null,
    ...overrides,
  };
  return new Function(...Object.keys(env), compiled)(...Object.values(env));
}
function flatten(nodes) {
  return nodes.flatMap((node) => node?.kind ? [node] : flatten(node?.children?.flat(Infinity).filter(Boolean) ?? []));
}

for (const customType of ["subagent-notify", "subagent-notification", "pi-web:subagent-notification", "extension_debug"]) {
  test(`stream stays after completed history (${customType})`, () => {
    const messages = [user, text("OLD-final"), notice(customType), tool("read"), result("read"), tool("codemode"), result("codemode")];
    const nodes = flatten(render(messages));
    assert.equal(nodes.at(-1).kind, "live", "a live tool cannot appear above earlier notifications or tools");
    assert.equal(nodes.filter((n) => n.kind === "live").length, 1);
    assert.ok(nodes.find((n) => n.idx === 2), "hidden custom notice is not dropped from history");
    assert.ok(nodes.find((n) => n.idx === 5), "completed codemode message remains before the live tool");
    const indices = nodes.filter((n) => n.kind === "history").map((n) => n.idx);
    assert.deepEqual(indices, [...indices].sort((a, b) => a - b));
  });
}
test("multiple package wakes form separate turns; stable history keys survive deltas", () => {
  const messages = [user, text("first"), notice(), tool("read"), result("read"), notice(), tool("codemode"), result("codemode")];
  assert.equal(display.isMessageGroupAnchor(notice()), true);
  assert.equal(display.isMessageGroupAnchor(notice("extension_debug")), false);
  const first = flatten(render(messages));
  const second = flatten(render(messages));
  assert.deepEqual(first.filter((n) => n.kind === "history").map((n) => n.key), second.filter((n) => n.kind === "history").map((n) => n.key));
  assert.equal(second.at(-1).kind, "live");
});
for (const running of [true, false]) {
  for (const captured of [true, false]) {
    test(`${running ? "running" : "finished"} tool-only turn keeps one ${captured ? "captured delete" : "written-file"} card`, () => {
      const step = { role: "assistant", content: [{ type: "toolCall", toolCallId: "write-1", toolName: "write", input: { path: "a.txt", content: "hello" } }] };
      const messages = [user, step, result("write-1")];
      const files = captured ? [] : [{ filePath: "/sandbox/a.txt" }];
      const changes = [{ path: "gone.txt", source: "legacy", status: "deleted" }];
      const nodes = flatten(render(messages, {
        agentRunning: running,
        streamState: { isStreaming: running, streamingMessage: running ? live : null },
        getTurnWrittenFiles: () => files,
        turnChangesByAnchor: new Map(captured ? [["entry-0", { changes }]] : []),
        sessionChanges: { list: { store: { prunedAt: 1 } } },
      }));
      const cards = nodes.filter((node) => node.options?.changesOnly);
      assert.equal(cards.length, 1, "the flat live branch must not bypass the turn card");
      assert.deepEqual(cards[0].options.writtenFiles, files);
      assert.deepEqual(cards[0].options.turnChanges, captured ? changes : undefined);
      assert.equal(cards[0].options.turnAnchorEntryId, "entry-0");
      assert.equal(cards[0].options.turnLeafId, "entry-2");
      assert.equal(cards[0].options.turnHistoryNote, captured ? "fileChange.historyPruned" : undefined);
      if (running) {
        assert.equal(nodes.at(-1).kind, "live", "stream remains newer than the card");
        assert.notEqual(cards[0].key, nodes.find((node) => node.idx === 1 && !node.options.changesOnly).key);
        assert.equal(cards[0].options.attachRef, false, "the separate card must not replace the step's ref");
      }
    });
  }
}

test("a shell-only custom-message turn opens the captured detail named by its rendered card", () => {
  const messages = [user, { ...text("old answer"), stopReason: "stop" },
    { role: "custom", customType: "watcher", display: true, content: "remove stale output" },
    { role: "assistant", content: [{ type: "toolCall", toolCallId: "delete", toolName: "bash", input: { command: "rm gone.txt" } }] }];
  const entries = messages.map((message, i) => ({ id: `entry-${i}`, parentId: i ? `entry-${i - 1}` : null, type: "message", message }));
  const path = "/sandbox/gone.txt", hash = "a".repeat(64);
  const source = { sessionId: "shell-wake", entries, leafId: "entry-3", cwd: "/sandbox",
    records: [{ sessionId: "shell-wake", file: { updatedAt: 1, runs: {}, records: [{ v: 1, id: "capture", sessionId: "shell-wake", runId: "r", path,
      anchorEntryId: "entry-0", assistantEntryId: "entry-3", toolCallId: "delete", toolName: "bash", kind: "detected", time: 1,
      before: { state: "captured", hash }, after: { state: "absent" } }] } }], readText: () => "old output\n" };
  const list = listSessionChanges(source);
  const cards = flatten(render(messages, { turnChangesByAnchor: new Map(list.turns.map((turn) => [turn.anchorEntryId, turn])) }))
    .filter((node) => node.options?.changesOnly);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].options.turnAnchorEntryId, "entry-2");
  assert.equal(cards[0].options.turnChanges[0].status, "deleted");
  const detail = turnChangeDetail(source, cards[0].options.turnAnchorEntryId, path);
  assert.equal(detail.status, "deleted");
  assert.equal(detail.before.contents, "old output\n");
});

test("a live turn with no changes does not invent a card", () => {
  assert.equal(flatten(render([user, tool("read"), result("read")])).filter((node) => node.options?.changesOnly).length, 0);
});

test("flat live steps and the stream share an external image gallery", () => {
  const images = [{ key: "generated", image: { type: "image", data: "AA==", mimeType: "image/png" } }];
  const tree = render([user, tool("read"), result("read")], { collectTurnResultImages: () => images });
  const gallery = tree.find((node) => node.type === "TurnResultImages");
  assert.ok(gallery, "gallery is outside all folded steps");
  assert.deepEqual(gallery.props.images, images);
  const contexts = tree.filter((node) => node.type === "ImageContext");
  assert.ok(contexts.length >= 3);
  assert.ok(contexts.every((node) => node.props.value === gallery.props.id));
  assert.equal(flatten([contexts.at(-1)])[0].kind, "live");
  assert.ok(tree.indexOf(gallery) > tree.indexOf(contexts[0]), "gallery follows completed steps");
  assert.ok(tree.indexOf(gallery) < tree.indexOf(contexts.at(-1)), "stream remains last");
});

for (const openTail of [true, false]) {
  test(`a generated-image anchor keeps its unique gallery outlet (openTail=${openTail})`, () => {
    const image = { role: "custom", customType: "model-image", display: true, content: "generated", details: { data: "QUJD", mimeType: "image/png" } };
    const messages = [user, { ...text("done"), stopReason: "stop" }, image, notice("hidden-wake")];
    if (!openTail) messages.push(text("next answer"));
    const collected = [];
    render(messages, {
      agentRunning: openTail,
      streamState: { isStreaming: openTail, streamingMessage: openTail ? live : null },
      customGeneratedImage: turnImages.customGeneratedImage,
      collectTurnResultImages: (...args) => {
        const images = turnImages.collectTurnResultImages(...args);
        collected.push(...images);
        return images;
      },
    });
    assert.equal(collected.length, 1, "the anchor's image is neither lost nor duplicated between adjacent galleries");
    assert.equal(collected[0].image.source.data, "QUJD");
  });
}

for (const customType of ["subagent-notify", "subagent-notification", "pi-web:subagent-notification"]) {
  test(`whole-turn pagination stops at ${customType}, including display:false`, () => {
    const entries = [
      { type: "message", message: user },
      { type: "message", message: text("earlier answer") },
      { type: "custom_message", customType, display: false, content: "completed" },
      { type: "message", message: tool("read") },
      { type: "message", message: result("read") },
      { type: "message", message: tool("codemode") },
    ].map((e, i) => ({ ...e, id: `e${i}`, parentId: i ? `e${i - 1}` : null, timestamp: "2026-01-01T00:00:00Z" }));
    const page = buildSessionContext(entries, "e5", { tail: 2, wholeTurns: true });
    assert.deepEqual(page.entryIds, ["e2", "e3", "e4", "e5"]);
    const previous = buildSessionContext(entries, "e2", { tail: 2, wholeTurns: true, excludeLeaf: true });
    assert.deepEqual(previous.entryIds, ["e0", "e1"]);
  });
}
