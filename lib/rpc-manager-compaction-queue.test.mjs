import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");

const COMPACTING_REFUSAL =
  "Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.";

const nextTurn = async () => {
  // The flush goes through the prompt admission chain, one submission after another.
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

/**
 * A compacting SDK session that refuses prompts the way `AgentSession.prompt()`
 * does, with the queue, event and prompt surfaces the wrapper touches. `promptImpl`
 * is swapped per phase of a test: refusal while compacting, a recorder for the flush.
 */
function makeInner(manager, promptImpl) {
  const listeners = new Set();
  const inner = {
    sessionId: manager.getSessionId(),
    sessionFile: manager.getSessionFile(),
    sessionManager: manager,
    isStreaming: false,
    isCompacting: true,
    isBashRunning: false,
    autoCompactionEnabled: true,
    autoRetryEnabled: true,
    pendingMessageCount: 0,
    model: undefined,
    systemPrompt: "",
    agent: { state: {} },
    extensionRunner: {},
    steering: [],
    followUp: [],
    prompt: (message, options) => promptImpl(message, options),
    getSteeringMessages: () => [...inner.steering],
    getFollowUpMessages: () => [...inner.followUp],
    clearQueue: () => {
      const steering = inner.steering;
      const followUp = inner.followUp;
      inner.steering = [];
      inner.followUp = [];
      return { steering: [...steering], followUp: [...followUp] };
    },
    getContextUsage: () => undefined,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {},
  };
  inner.emit = (event) => {
    for (const listener of [...listeners]) listener(event);
  };
  return inner;
}

/** The SDK's refusal during compaction; a registered extension command still runs. */
function refuseDuringCompaction(registeredCommand) {
  return (message, options) => {
    if (message.startsWith("/") && message.slice(1).split(" ")[0] === registeredCommand) {
      options?.preflightResult?.("handled");
      return Promise.resolve();
    }
    return Promise.reject(new Error(COMPACTING_REFUSAL));
  };
}

/** The flush's side: record the call, answer the disposition, resolve (or refuse). */
function recordDeliveries(calls, { fail = false, dispositions = [] } = {}) {
  return (message, options) => {
    const disposition = dispositions[calls.length] ?? (calls.length === 0 ? "started" : "queued");
    calls.push({
      message,
      streamingBehavior: options?.streamingBehavior,
      images: options?.images,
      source: options?.source,
      disposition,
    });
    // A refusal (no model, no API key) rejects before preflight, as the SDK's does.
    if (fail) return Promise.reject(new Error("Model not found: p/m"));
    options?.preflightResult?.(disposition);
    return Promise.resolve();
  };
}

async function makeSessionDir(prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  return { root, sessionDir };
}

// The fork's state also carries its composer outbox (pending, pendingVersion); these tests read pi's two queues.
const piQueues = ({ steering, followUp }) => ({ steering, followUp });

test("prompts sent while compaction runs park and flush FIFO at compaction end", async (t) => {
  const { root, sessionDir } = await makeSessionDir("pi-web-compact-queue-");
  const manager = SessionManager.create(root, sessionDir);
  const inner = makeInner(manager, refuseDuringCompaction("mcp"));
  const wrapper = new AgentSessionWrapper(inner);
  const events = [];
  wrapper.onEvent((event) => events.push(event));
  wrapper.start();
  t.after(async () => {
    wrapper.destroy();
    await rm(root, { recursive: true, force: true });
  });

  // Both submissions are accepted and acked as queued (the composer clears and
  // shows a queue row; the message is not a sent one until the flush delivers it).
  assert.deepEqual(await wrapper.send({ type: "prompt", message: "first" }), { queued: true });
  assert.deepEqual(await wrapper.send({ type: "prompt", message: "second", streamingBehavior: "steer" }), { queued: true });

  let state = await wrapper.send({ type: "get_state" });
  // A plain parked prompt is a steer row (the TUI parks Enter as steer), in arrival order.
  assert.deepEqual(piQueues(state.queuedMessages), { steering: ["first", "second"], followUp: [] });
  assert.equal(state.isCompacting, true);
  // Parked prompts keep their admission outstanding: the wrapper is not idle.
  assert.equal(state.isPromptRunning, true);
  assert.equal(wrapper.isRunning(), true);
  assert.ok(events.some((event) => event.type === "queue_update"
    && event.steering?.join() === "first,second" && event.followUp?.length === 0));

  // An extension command typed during compaction runs instead of parking, and
  // is not acked as queued: it is a handled command, not a queued message.
  assert.deepEqual(await wrapper.send({ type: "prompt", message: "/mcp now" }), null);
  state = await wrapper.send({ type: "get_state" });
  assert.deepEqual(piQueues(state.queuedMessages), { steering: ["first", "second"], followUp: [] });

  // Only the delivery that started a run completes its client's prompt (the
  // extension command above already emitted its own prompt_done).
  const promptDoneBefore = events.filter((event) => event.type === "prompt_done").length;
  const deliveries = [];
  inner.prompt = recordDeliveries(deliveries);
  inner.isCompacting = false;
  inner.emit({ type: "compaction_end" });
  await nextTurn();

  // FIFO, each with a streamingBehavior so the SDK decides start-or-join: the
  // plain parked prompt goes out as a steer of whatever run is left.
  assert.deepEqual(deliveries.map(({ message, streamingBehavior, source }) => ({ message, streamingBehavior, source })), [
    { message: "first", streamingBehavior: "steer", source: "rpc" },
    { message: "second", streamingBehavior: "steer", source: "rpc" },
  ]);
  // Only the delivery that started a run completes its client's prompt.
  assert.equal(
    events.filter((event) => event.type === "prompt_done").length - promptDoneBefore,
    1,
  );

  state = await wrapper.send({ type: "get_state" });
  assert.deepEqual(piQueues(state.queuedMessages), { steering: [], followUp: [] });
  assert.equal(state.isPromptRunning, false);
  assert.ok(events.some((event) => event.type === "queue_update"
    && event.steering?.length === 0 && event.followUp?.length === 0));
});

test("recall returns parked prompts to the input and settles their admissions", async (t) => {
  const { root, sessionDir } = await makeSessionDir("pi-web-compact-recall-");
  const manager = SessionManager.create(root, sessionDir);
  const deliveries = [];
  const inner = makeInner(manager, refuseDuringCompaction("mcp"));
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.start();
  t.after(async () => {
    wrapper.destroy();
    await rm(root, { recursive: true, force: true });
  });

  const events = [];
  wrapper.onEvent((event) => events.push(event));
  await wrapper.send({ type: "prompt", message: "first" });
  await wrapper.send({ type: "prompt", message: "second", streamingBehavior: "followUp" });

  inner.prompt = recordDeliveries(deliveries);
  const cleared = await wrapper.send({ type: "clear_queue" });
  assert.deepEqual(cleared, { steering: ["first"], followUp: ["second"] });
  // The plain prompt's client is released: nothing ran.
  assert.ok(events.some((event) => event.type === "prompt_done" && event.aborted === true));

  const state = await wrapper.send({ type: "get_state" });
  assert.deepEqual(piQueues(state.queuedMessages), { steering: [], followUp: [] });
  assert.equal(state.isPromptRunning, false);
  inner.isCompacting = false;
  inner.emit({ type: "compaction_end" });
  await nextTurn();
  assert.deepEqual(deliveries, []);
});

test("clear_queue returns pi's own queue beside the parked prompts", async (t) => {
  const { root, sessionDir } = await makeSessionDir("pi-web-compact-clear-");
  const manager = SessionManager.create(root, sessionDir);
  const inner = makeInner(manager, refuseDuringCompaction("mcp"));
  inner.steering = ["sdk-steer"];
  inner.followUp = ["sdk-follow-up"];
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.start();
  t.after(async () => {
    wrapper.destroy();
    await rm(root, { recursive: true, force: true });
  });

  await wrapper.send({ type: "prompt", message: "parked" });
  const cleared = await wrapper.send({ type: "clear_queue" });
  assert.deepEqual(cleared, { steering: ["sdk-steer", "parked"], followUp: ["sdk-follow-up"] });

  const state = await wrapper.send({ type: "get_state" });
  assert.deepEqual(piQueues(state.queuedMessages), { steering: [], followUp: [] });
});

test("Stop awaits CLI clear, holds parked prompts across compaction_end, and preserves recall after abort failure", async (t) => {
  const { RpcAgentSession } = await jiti.import("./pi-rpc/session.ts");
  const { root, sessionDir } = await makeSessionDir("pi-web-stop-cli-clear-");
  const manager = SessionManager.create(root, sessionDir);
  const inner = makeInner(manager, refuseDuringCompaction("mcp"));
  const calls = [];
  let answerClear;
  let clearFails = true;
  const cli = new RpcAgentSession({
    client: {
      onEvent: () => () => {}, onUi: () => () => {}, onProcessExit: () => () => {},
      command(type) {
        calls.push(type);
        if (type === "clear_queue") {
          if (clearFails) return Promise.reject(new Error("clear failed"));
          return new Promise(resolve => { answerClear = resolve; });
        }
        throw new Error(`unexpected ${type}`);
      },
      close: async () => 0,
    },
    initialState: { sessionId: manager.getSessionId(), steeringQueue: [], followUpQueue: [] },
  });
  inner.clearQueue = () => cli.clearQueue();
  let abortFails = true;
  inner.abort = async () => { calls.push("abort"); if (abortFails) throw new Error("abort failed"); };
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.start();
  t.after(async () => { wrapper.destroy(); cli.dispose(); await rm(root, { recursive: true, force: true }); });
  await wrapper.send({ type: "prompt", message: "parked" });

  await assert.rejects(wrapper.send({ type: "abort" }), /clear failed/);
  assert.deepEqual(calls, ["clear_queue"], "a refused clear is not silently treated as success");
  assert.deepEqual(piQueues((await wrapper.send({ type: "get_state" })).queuedMessages), { steering: ["parked"], followUp: [] });

  clearFails = false;
  const stopping = wrapper.send({ type: "abort" });
  const failedStop = assert.rejects(stopping, /abort failed/);
  await nextTurn();
  const deliveries = [];
  inner.prompt = recordDeliveries(deliveries);
  inner.isCompacting = false;
  inner.emit({ type: "compaction_end" });
  await nextTurn();
  assert.deepEqual(deliveries, [], "Stop owns the parked queue while clear is awaiting a reply");
  answerClear({ steering: ["CLI-only message"], followUp: [] });
  await failedStop;
  assert.deepEqual(piQueues((await wrapper.send({ type: "get_state" })).queuedMessages), { steering: ["CLI-only message", "parked"], followUp: [] });

  abortFails = false;
  const retry = wrapper.send({ type: "abort" });
  await nextTurn();
  answerClear({ steering: [], followUp: [] });
  assert.deepEqual(await retry, { steering: ["CLI-only message", "parked"], followUp: [] }, "retry recovers the exact receipt from the previous successful clear");
  assert.deepEqual(piQueues((await wrapper.send({ type: "get_state" })).queuedMessages), { steering: [], followUp: [] });
  assert.deepEqual(deliveries, []);
});

for (const failure of ["clear", "abort"]) for (const hasParked of [false, true]) {
  test(`failed ${failure} with ${hasParked ? "existing" : "no"} parked prompts does not pause future compaction messages`, async (t) => {
    const { root, sessionDir } = await makeSessionDir("pi-web-stop-future-queue-");
    const manager = SessionManager.create(root, sessionDir);
    const inner = makeInner(manager, refuseDuringCompaction("mcp"));
    const wrapper = new AgentSessionWrapper(inner);
    wrapper.start();
    t.after(async () => { wrapper.destroy(); await rm(root, { recursive: true, force: true }); });
    if (hasParked) await wrapper.send({ type: "prompt", message: "protected old prompt" });
    inner.clearQueue = async () => {
      if (failure === "clear") throw new Error("clear failed");
      return { steering: ["CLI receipt"], followUp: [] };
    };
    inner.abort = async () => { throw new Error("abort failed"); };
    await assert.rejects(wrapper.send({ type: "abort" }), new RegExp(`${failure} failed`));
    const deliveries = [];
    inner.prompt = recordDeliveries(deliveries);
    inner.isCompacting = false;
    inner.emit({ type: "compaction_end" });
    await nextTurn();
    assert.deepEqual(deliveries, [], "a failed Stop never delivers the messages it protected");

    // Another run can start without requiring a second Stop or Recall first.
    await wrapper.send({ type: "prompt", message: "new run" });
    inner.emit({ type: "agent_start" });
    inner.isCompacting = true;
    inner.prompt = refuseDuringCompaction("mcp");
    await wrapper.send({ type: "prompt", message: "new parked prompt" });
    inner.prompt = recordDeliveries(deliveries);
    inner.isCompacting = false;
    inner.emit({ type: "compaction_end" });
    await nextTurn();
    assert.deepEqual(deliveries.map(({ message }) => message), ["new run", "new parked prompt"]);
    const held = hasParked ? ["protected old prompt"] : [];
    const receipt = failure === "abort" ? ["CLI receipt"] : [];
    assert.deepEqual(piQueues((await wrapper.send({ type: "get_state" })).queuedMessages), { steering: [...receipt, ...held], followUp: [] });
    inner.clearQueue = async () => { throw new Error("recall failed"); };
    await assert.rejects(wrapper.send({ type: "clear_queue" }), /recall failed/);
    assert.deepEqual(piQueues((await wrapper.send({ type: "get_state" })).queuedMessages), { steering: [...receipt, ...held], followUp: [] });
    inner.clearQueue = async () => ({ steering: [], followUp: [] });
    assert.deepEqual(await wrapper.send({ type: "clear_queue" }), { steering: [...receipt, ...held], followUp: [] });
  });
}

test("a failed flush puts the prompt back in the queue and reports the error", async (t) => {
  const { root, sessionDir } = await makeSessionDir("pi-web-compact-flushfail-");
  const manager = SessionManager.create(root, sessionDir);
  const inner = makeInner(manager, refuseDuringCompaction("mcp"));
  const wrapper = new AgentSessionWrapper(inner);
  const events = [];
  wrapper.onEvent((event) => events.push(event));
  wrapper.start();
  t.after(async () => {
    wrapper.destroy();
    await rm(root, { recursive: true, force: true });
  });

  await wrapper.send({ type: "prompt", message: "doomed" });
  inner.prompt = recordDeliveries([], { fail: true });
  inner.isCompacting = false;
  inner.emit({ type: "compaction_end" });
  await nextTurn();

  const state = await wrapper.send({ type: "get_state" });
  // Back in the queue for Recall or the next compaction end, but no longer
  // admitted: the session can go idle.
  assert.deepEqual(piQueues(state.queuedMessages), { steering: ["doomed"], followUp: [] });
  assert.equal(state.isPromptRunning, false);
  assert.equal(wrapper.isRunning(), false);
  assert.ok(events.some((event) => event.type === "prompt_error" && event.errorMessage === "Model not found: p/m"));
  // The plain prompt's client is released even though the delivery failed.
  assert.ok(events.some((event) => event.type === "prompt_done"));
});

test("parked prompts carry their images through the flush", async (t) => {
  const { root, sessionDir } = await makeSessionDir("pi-web-compact-images-");
  const manager = SessionManager.create(root, sessionDir);
  const inner = makeInner(manager, refuseDuringCompaction("mcp"));
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.start();
  t.after(async () => {
    wrapper.destroy();
    await rm(root, { recursive: true, force: true });
  });

  const images = [{ type: "image", data: "aGk=", mimeType: "image/png" }];
  await wrapper.send({ type: "prompt", message: "look", images });
  const deliveries = [];
  inner.prompt = recordDeliveries(deliveries);
  inner.isCompacting = false;
  inner.emit({ type: "compaction_end" });
  await nextTurn();

  assert.equal(deliveries.length, 1);
  assert.deepEqual(deliveries[0].images, images);
  assert.equal(deliveries[0].disposition, "started");
});

test("Recall gives parked prompts' images back with their texts", async (t) => {
  const { root, sessionDir } = await makeSessionDir("pi-web-compact-recall-images-");
  const manager = SessionManager.create(root, sessionDir);
  const inner = makeInner(manager, refuseDuringCompaction("mcp"));
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.start();
  t.after(async () => {
    wrapper.destroy();
    await rm(root, { recursive: true, force: true });
  });

  await wrapper.send({ type: "prompt", message: "look", images: [{ type: "image", data: "aGk=", mimeType: "image/png" }] });
  assert.deepEqual(await wrapper.send({ type: "clear_queue" }), {
    steering: ["look"],
    followUp: [],
    images: [{ data: "aGk=", mimeType: "image/png" }],
  });
});
