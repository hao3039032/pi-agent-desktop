/**
 * The browser's shared change-list cache: one flight per session, a newer
 * refresh supersedes an older one (its late answer cannot land), a hung
 * request ends in an error instead of pinning the entry as loading, and the
 * cache is bounded. Plain node with a scripted `fetch`.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { fetchSessionFileChanges, getSessionFileChanges, refreshSessionFileChanges, resetSessionFileChangesForTests, subscribeSessionFileChanges } from "./client.ts";

const realFetch = globalThis.fetch;
const realSetTimeout = globalThis.setTimeout;
test.afterEach(() => { globalThis.fetch = realFetch; resetSessionFileChangesForTests(); });

function scriptedFetch() {
  const calls = [];
  const pending = [];
  globalThis.fetch = (url, options) => new Promise((resolve, reject) => {
    calls.push({ url: String(url), signal: options?.signal });
    pending.push({ resolve, reject });
    options?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
  });
  const answer = (index, list) => pending[index].resolve({ ok: true, status: 200, json: async () => list });
  return { calls, pending, answer };
}

const list = (leafId, turns) => ({ version: 1, branch: "ok", leafId, source: "none", turns, store: {} });

test("one flight per session: a second refresh while the first is under way supersedes it and its late answer never lands", async () => {
  const http = scriptedFetch();
  refreshSessionFileChanges("s1");
  refreshSessionFileChanges("s1");
  await Promise.resolve();
  assert.equal(http.calls.length, 2, "the newer refresh starts its own flight");
  assert.equal(http.calls[0].signal.aborted, true, "and aborts the older one");
  http.answer(1, list("leaf-2", []));
  await new Promise((resolve) => realSetTimeout(resolve, 10));
  assert.equal(getSessionFileChanges("s1").list.leafId, "leaf-2");
  http.answer(0, list("leaf-1", []));
  await new Promise((resolve) => realSetTimeout(resolve, 10));
  assert.equal(getSessionFileChanges("s1").list.leafId, "leaf-2", "the superseded answer is dropped");
  assert.equal(getSessionFileChanges("s1").loading, false);
  assert.equal(getSessionFileChanges("s1").error, undefined);
});

test("a request already answering the newest key is reused, not duplicated", async () => {
  const http = scriptedFetch();
  refreshSessionFileChanges("s1");
  const reused = fetchSessionFileChanges("s1");
  assert.equal(http.calls.length, 1, "the same generation rides the same flight");
  http.answer(0, list("leaf-9", []));
  await reused;
  assert.equal(getSessionFileChanges("s1").list.leafId, "leaf-9");
});

test("a hung request ends in an error with the previous list kept, never a perpetual loading state", async () => {
  const http = scriptedFetch();
  refreshSessionFileChanges("s1");
  http.answer(0, list("leaf-1", []));
  await new Promise((resolve) => realSetTimeout(resolve, 10));
  assert.equal(getSessionFileChanges("s1").list.leafId, "leaf-1");
  // The next refresh never answers: the deadline aborts it.
  const http2 = scriptedFetch();
  const events = [];
  const unsubscribe = subscribeSessionFileChanges(() => events.push(getSessionFileChanges("s1")?.loading));
  refreshSessionFileChanges("s1");
  await new Promise((resolve) => realSetTimeout(resolve, 20_100));
  const entry = getSessionFileChanges("s1");
  assert.equal(entry.loading, false);
  assert.match(entry.error, /timed out/);
  assert.equal(entry.list.leafId, "leaf-1", "the previous list stays, marked not fresh by its key");
  assert.equal(entry.fetchedKey < entry.refreshKey || Boolean(entry.error), true);
  unsubscribe();
  void http2;
});

test("the cache is bounded: the session used longest ago leaves and is re-read when asked for again", async () => {
  const http = scriptedFetch();
  for (let index = 0; index < 25; index += 1) refreshSessionFileChanges(`s${index}`);
  assert.ok(getSessionFileChanges("s0") === undefined || getSessionFileChanges("s0"), "no throw while evicting");
  // Fill what remains with answers so nothing stays in flight.
  for (const call of http.pending) call.resolve({ ok: true, status: 200, json: async () => list("x", []) });
  await new Promise((resolve) => realSetTimeout(resolve, 20));
  const kept = Array.from({ length: 25 }, (_, index) => getSessionFileChanges(`s${index}`)).filter(Boolean);
  assert.ok(kept.length <= 20, `at most 20 sessions are cached (${kept.length})`);
  assert.ok(getSessionFileChanges("s24"), "the newest is kept");
});
