import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import ts from 'typescript';
import { BASH_STOP_REQUEST_TIMEOUT_MS, CLI_CONTROL_TIMEOUT_MS, STOP_REQUEST_TIMEOUT_MS } from '../lib/agent-command-timeouts.ts';
const source = ts.createSourceFile('hook.tsx', readFileSync(new URL('./useAgentSession.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function compile(name) {
  function find(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === name) return node.initializer.arguments[0];
    return ts.forEachChild(node, find);
  }
  return new Script(ts.transpileModule(find(source).getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText);
}
const abortScript = compile('handleAbort');
const abortRuntimeScript = compile('abortSessionRuntime');
const abortCompactionScript = compile('handleAbortCompaction');
const eventScript = compile('handleAgentEvent');
class AgentCommandError extends Error { constructor(message) { super(message); this.instanceId = 'instance-1'; } }
function harness() {
  const state = { pending: false, notices: [], forced: null, sends: 0, settled: 0, reconciles: 0 };
  const globals = {
    sessionIdRef: { current: 's1' }, sessionGenerationRef: { current: 1 }, stopRequestRef: { current: null }, bashRunningRef: { current: false }, pendingPromptSubmissionRef: { current: null },
    streamLifecycleVersionRef: { current: 0 },
    endedSessionRef: { current: null }, onSessionEnded() {}, eventConnectionRef: { current: null }, deleteSessionViewSnapshot() {},
    // Stop hands pi's recalled queue texts back to the composer (opts.chatInputRef).
    opts: {}, setQueuedMessages() {},
    sdkAgentActiveRef: { current: true }, rpcPromptPendingRef: { current: true }, optimisticUserMessageKeyRef: { current: 'message' }, promptPreparingRef: { current: null }, setPromptPreparing() {},
    setStopPending(v) { state.pending = v; }, setForceStopTarget(v) { state.forced = v; },
    setBashRunning() {}, setPendingBash() {}, setIsCompacting() {}, setSummarizationRetry() {},
    settleUiStage() { state.settled++; }, loadSession() {}, closeEvents() { state.closed = true; },
    setContextUsage(v) { state.usage = v; },
    addNotice(v) { state.notices.push(v); }, t: (key, args) => key + JSON.stringify(args ?? {}),
    reconcileAgentState() { state.reconciles++; },
    AbortSignal, AgentCommandError, BASH_STOP_REQUEST_TIMEOUT_MS, STOP_REQUEST_TIMEOUT_MS,
    sendAgentCommand(sid, command) { state.sends++; state.command = command.type; state.sid = sid; return new Promise((resolve, reject) => { state.resolve = resolve; state.reject = reject; }); },
  };
  globals.abortSessionRuntime = abortRuntimeScript.runInNewContext(globals);
  return { state, globals, abort: abortScript.runInNewContext(globals), abortCompaction: abortCompactionScript.runInNewContext(globals), event: eventScript.runInNewContext(globals) };
}
test('Stop is visibly pending, deduplicated, and failure offers an instance-bound confirmation', async () => {
  const h = harness();
  const pending = h.abort();
  assert.equal(h.state.pending, true);
  await h.abort();
  assert.equal(h.state.sends, 1);
  h.state.reject(new AgentCommandError('timeout'));
  await pending;
  assert.equal(h.state.pending, false);
  assert.match(h.state.notices[0].message, /stopFailed.*timeout/);
  assert.equal(h.state.forced.instanceId, 'instance-1');
});
test('Stop hands the queue texts the server recalled back to the composer and clears the local queues', async () => {
  const h = harness(); const prepended = []; const queues = [];
  h.globals.opts.chatInputRef = { current: { prependText(text) { prepended.push(text); } } };
  h.globals.setQueuedMessages = (update) => queues.push(update({ steering: ['old'], followUp: [], pending: [{ id: 'p' }] }));
  const pending = h.abort();
  h.state.resolve({ steering: ['first', 'second'], followUp: ['third'] });
  await pending;
  assert.deepEqual(prepended, ['first\n\nsecond\n\nthird']);
  // Objects made inside the vm context have another Object.prototype: compare by value.
  assert.equal(JSON.stringify(queues), JSON.stringify([{ steering: [], followUp: [], pending: [{ id: 'p' }] }]), 'the outbox rows stay');
  assert.equal(h.state.reconciles, 1);
  assert.equal(h.state.notices.length, 0);
});
test('Stop waits for both CLI RPC steps before the browser deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness(); const restored = [];
  assert.ok(STOP_REQUEST_TIMEOUT_MS > 2 * CLI_CONTROL_TIMEOUT_MS);
  assert.ok(BASH_STOP_REQUEST_TIMEOUT_MS > CLI_CONTROL_TIMEOUT_MS);
  h.globals.AbortSignal = { timeout(ms) {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('HTTP Stop deadline')), ms);
    return controller.signal;
  } };
  h.globals.opts.chatInputRef = { current: { prependText(text) { restored.push(text); } } };
  h.globals.sendAgentCommand = (_sid, _command, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    // clear_queue and abort each reply in 20 seconds, below their 30-second deadlines.
    setTimeout(() => setTimeout(() => resolve({ steering: ['retained text'], followUp: [] }), 20_000), 20_000);
  });
  const pending = h.abort();
  t.mock.timers.tick(20_000);
  t.mock.timers.tick(15_001);
  await Promise.resolve();
  assert.equal(h.state.pending, true, 'the old 35-second timeout must not abandon a valid two-step Stop');
  t.mock.timers.tick(4_999);
  await pending;
  assert.deepEqual(restored, ['retained text']);
  assert.equal(h.state.notices.length, 0);
});

test('late Stop failure after switching away and back cannot touch current UI', async () => {
  const h = harness();
  const pending = h.abort();
  h.globals.sessionGenerationRef.current += 2;
  h.state.reject(new AgentCommandError('timeout'));
  await pending;
  assert.equal(h.state.notices.length, 0);
  assert.equal(h.state.forced, null);
});
test('a CLI exit clears the active run and pending Stop, without a success notification', async () => {
  const h = harness();
  const pending = h.abort();
  h.event({ type: 'session_process_exit', code: 3 });
  assert.equal(h.globals.sdkAgentActiveRef.current, false);
  assert.equal(h.globals.rpcPromptPendingRef.current, false);
  assert.equal(h.state.pending, false);
  assert.equal(h.state.settled, 1);
  assert.match(h.state.notices[0].message, /processExited.*3/);
  h.state.reject(new AgentCommandError('closed'));
  await pending;
  assert.equal(h.state.notices.length, 1);
  assert.equal(h.state.forced, null);
});
test('Stop compaction bypasses local submission cancellation and retains server Stop guards', async () => {
  const h = harness(); let cancelled = 0;
  const localSubmission = { dispatched: false, cancel() { cancelled++; } };
  h.globals.pendingPromptSubmissionRef.current = localSubmission;
  h.globals.promptPreparingRef.current = 1;
  const stopping = h.abortCompaction();
  assert.equal(cancelled, 0);
  assert.equal(h.globals.pendingPromptSubmissionRef.current, localSubmission);
  assert.equal(h.globals.promptPreparingRef.current, 1);
  assert.equal(h.state.pending, true);
  assert.equal(h.state.command, 'abort'); assert.equal(h.state.sid, 's1');
  await h.abortCompaction();
  assert.equal(h.state.sends, 1, 'server Stop is deduplicated across repeated clicks');
  h.state.reject(new AgentCommandError('compaction stop failed'));
  await stopping;
  assert.equal(h.state.pending, false);
  assert.match(h.state.notices[0].message, /stopFailed.*compaction stop failed/);
  assert.equal(h.state.forced.instanceId, 'instance-1');
});
test('ordinary Stop still cancels the local pre-dispatch submission without a server abort', async () => {
  const h = harness(); let cancelled = 0;
  h.globals.pendingPromptSubmissionRef.current = {
    dispatched: false,
    cancel() { cancelled++; h.globals.pendingPromptSubmissionRef.current = null; },
  };
  await h.abort();
  assert.equal(cancelled, 1); assert.equal(h.state.sends, 0); assert.equal(h.state.pending, false);
});
test('context usage refresh clears stale percentage and accepts CLI unknown values', () => {
  const h = harness();
  const unknown = { tokens: null, percent: null, contextWindow: 200000 };
  h.event({ type: 'context_usage', contextUsage: unknown });
  assert.equal(h.state.usage, unknown);
  h.event({ type: 'context_usage', contextUsage: null });
  assert.equal(h.state.usage, null);
});
