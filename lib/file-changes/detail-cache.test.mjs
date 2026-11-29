import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

// The change-detail cache: singleflight (one request per question even when
// several surfaces ask at once), a bounded LRU (entries and bytes), a 404
// that names what is missing as an answer, and the invalidation the session's
// list refresh triggers — of the answers and of the requests in flight.
// Everything is fetched through a stubbed window.fetch, so no server is
// involved.

import {
  CHANGE_DETAIL_TIMEOUT,
  changeDetailKey,
  fetchChangeDetail,
  getCachedChangeDetail,
  invalidateChangeDetailsForSession,
  resetChangeDetailCacheForTests,
  subscribeChangeDetailInvalidation,
} from "./detail-cache.ts";

const intent = (sessionId, anchorEntryId, leafId = null) => ({ sessionId, anchorEntryId, leafId });
const detailBody = (path, contents = "after\n", anchorEntryId = "a1") => {
  const absolutePath = path.startsWith("/") ? path : `/repo/${path}`;
  const name = absolutePath.split("/").pop();
  return {
    path: absolutePath,
    status: "modified",
    anchorEntryId,
    fileDiff: { name, hunks: [] },
    flags: [],
    added: 1,
    removed: 0,
    steps: [],
    turnFlags: [],
    source: "captured",
    before: { name, state: "captured", hash: "x", contents: "before\n" },
    afterText: contents,
  };
};
const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const nextTurn = () => new Promise((resolve) => setTimeout(resolve, 0));

const requests = [];

/** A fetch stub the test holds by hand: each call is queued with a release function. */
function gatedFetch() {
  const calls = [];
  globalThis.fetch = (url, options) => new Promise((resolve, reject) => {
    options?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
    calls.push({ url: String(url), release: (response) => resolve(response) });
  });
  return calls;
}

function installFetch() {
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    const parsed = new URL(url, "http://local");
    return jsonResponse(detailBody(parsed.searchParams.get("path") ?? "a.txt", undefined, parsed.searchParams.get("anchor") ?? "a1"));
  };
}

beforeEach(() => {
  resetChangeDetailCacheForTests();
  requests.length = 0;
  installFetch();
});

test("the same question is singleflighted: concurrent callers share one request", async () => {
  const calls = gatedFetch();
  const one = fetchChangeDetail(intent("s1", "a1"), "/repo/a.txt");
  const two = fetchChangeDetail(intent("s1", "a1"), "/repo/a.txt");
  await nextTurn();
  assert.equal(calls.length, 1, "the stubbed fetch was called once for both callers");
  calls[0].release(jsonResponse(detailBody("a.txt")));
  const [first, second] = await Promise.all([one, two]);
  assert.equal(first.detail.path, "/repo/a.txt");
  assert.equal(second, first, "both callers get the same answer object");
  // And the settled answer is cached: a later ask makes no request.
  const third = await fetchChangeDetail(intent("s1", "a1"), "/repo/a.txt");
  assert.equal(calls.length, 1, "the cached answer made no request");
  assert.equal(third, first, "the cached answer is the same object");
});

test("a different leaf, anchor or path is a different question", () => {
  const key = changeDetailKey(intent("s1", "a1", "leaf-1"), "/repo/a.txt");
  assert.notEqual(key, changeDetailKey(intent("s1", "a1", "leaf-2"), "/repo/a.txt"), "the branch leaf is part of the question");
  assert.notEqual(key, changeDetailKey(intent("s1", "a2", "leaf-1"), "/repo/a.txt"), "the anchor is part of the question");
  assert.notEqual(key, changeDetailKey(intent("s1", "a1", "leaf-1"), "/repo/b.txt"), "the path is part of the question");
  assert.notEqual(key, changeDetailKey(intent("s2", "a1", "leaf-1"), "/repo/a.txt"), "the session is part of the question");
});

test("a 404 that names what is missing is an answer and is cached; a failure is not", async () => {
  let asked = 0;
  globalThis.fetch = async () => {
    asked += 1;
    const status = asked === 1 ? 404 : 200;
    const body = status === 404
      ? { error: "No change recorded for this turn and path", code: "not-recorded" }
      : detailBody("a.txt");
    return jsonResponse(body, status);
  };
  const missing = await fetchChangeDetail(intent("s1", "a1"), "/repo/a.txt");
  assert.equal(missing.detail, null);
  assert.equal(missing.missing, "not-recorded");
  // The 404 was cached: the repeat makes no request.
  const again = await fetchChangeDetail(intent("s1", "a1"), "/repo/a.txt");
  assert.equal(asked, 1, "the repeat was answered from the cache");
  assert.equal(again.missing, "not-recorded");
  // The off-branch codes map distinctly.
  globalThis.fetch = async () => jsonResponse(
    { error: "The branch position is not an entry of this session", code: "unknown-leaf" },
    404,
  );
  const offBranch = await fetchChangeDetail(intent("s1", "a2"), "/repo/a.txt");
  assert.equal(offBranch.missing, "off-branch");
  // A failure rejects and is not cached: the next call asks again and succeeds.
  let fail = true;
  globalThis.fetch = async () => (fail ? new Response("oops", { status: 500 }) : jsonResponse(detailBody("a.txt", undefined, "a3")));
  await assert.rejects(fetchChangeDetail(intent("s1", "a3"), "/repo/a.txt"), /HTTP 500/);
  fail = false;
  const fresh = await fetchChangeDetail(intent("s1", "a3"), "/repo/a.txt");
  assert.equal(fresh.detail.path, "/repo/a.txt");
});

test("a 404 without a code (the session is gone) is a failure, never a cached answer", async () => {
  let asked = 0;
  globalThis.fetch = async () => {
    asked += 1;
    return asked === 1
      ? jsonResponse({ error: "Session not found" }, 404)
      : jsonResponse({ error: "No change recorded for this turn and path", code: "not-recorded" }, 404);
  };
  await assert.rejects(fetchChangeDetail(intent("s1", "a1"), "/repo/a.txt"), /Session not found/);
  assert.equal(getCachedChangeDetail(intent("s1", "a1"), "/repo/a.txt"), undefined, "nothing was cached for the missing session");
  const answered = await fetchChangeDetail(intent("s1", "a1"), "/repo/a.txt");
  assert.equal(answered.missing, "not-recorded", "the next ask was made and answered on its own");
  assert.equal(asked, 2);
});

test("a refused path drops the session's earlier answers and is not cached", async () => {
  await fetchChangeDetail(intent("s1", "a1"), "/repo/a.txt");
  assert.ok(getCachedChangeDetail(intent("s1", "a1"), "/repo/a.txt"));
  globalThis.fetch = async () => jsonResponse({ error: "Access denied" }, 403);
  await assert.rejects(fetchChangeDetail(intent("s1", "a1"), "/repo/secret.env"), /Access denied/);
  assert.equal(getCachedChangeDetail(intent("s1", "a1"), "/repo/secret.env"), undefined, "the refusal is not cached");
  assert.equal(getCachedChangeDetail(intent("s1", "a1"), "/repo/a.txt"), undefined, "the session's earlier answers are not trusted after its authorization moved");
});

test("a refusal also fails the session's other requests without restarting them or accepting late answers", async () => {
  const calls = gatedFetch();
  const refused = fetchChangeDetail(intent("s1", "a1"), "/repo/a.txt");
  const other = fetchChangeDetail(intent("s1", "a2"), "/repo/b.txt");
  await nextTurn();
  assert.equal(calls.length, 2);
  calls[0].release(jsonResponse({ error: "Access denied" }, 403));
  await assert.rejects(refused, /Access denied/);
  await assert.rejects(other, /Access denied/);
  assert.equal(calls.length, 2, "authorization failure did not start a retry loop");
  calls[1].release(jsonResponse(detailBody("b.txt", "stale\n", "a2")));
  await nextTurn();
  assert.equal(getCachedChangeDetail(intent("s1", "a1"), "/repo/a.txt"), undefined, "the refused answer was not cached");
  assert.equal(getCachedChangeDetail(intent("s1", "a2"), "/repo/b.txt"), undefined, "the other late answer did not settle either");
});

test("a successful body that resolves after invalidation is never returned to the old caller", async () => {
  let asks = 0;
  let resolveOld;
  globalThis.fetch = async () => {
    asks += 1;
    if (asks === 1) return { ok: true, status: 200, json: () => new Promise((resolve) => { resolveOld = resolve; }) };
    return jsonResponse(detailBody("a.txt", "fresh\n"));
  };
  const waiting = fetchChangeDetail(intent("s1", "a1"), "/repo/a.txt");
  await nextTurn();
  invalidateChangeDetailsForSession("s1");
  const afterRefresh = fetchChangeDetail(intent("s1", "a1"), "/repo/a.txt");
  resolveOld(detailBody("a.txt", "stale-before-invalidation\n"));
  const [oldAnswer, freshAnswer] = await Promise.all([waiting, afterRefresh]);
  assert.equal(oldAnswer.detail.afterText, "fresh\n", "the old caller waited on/joined fresh instead of returning stale");
  assert.equal(freshAnswer.detail.afterText, "fresh\n");
  assert.equal(getCachedChangeDetail(intent("s1", "a1"), "/repo/a.txt").detail.afterText, "fresh\n");
  assert.equal(asks, 2);
});

test("a late 404 after invalidation also waits for the fresh answer", async () => {
  let asks = 0;
  let resolveOld;
  globalThis.fetch = async () => {
    asks += 1;
    if (asks === 1) return { ok: true, status: 200, json: () => new Promise((resolve) => { resolveOld = resolve; }) };
    return jsonResponse(detailBody("a.txt", "captured meanwhile\n"));
  };
  const waiting = fetchChangeDetail(intent("s1", "a1"), "/repo/a.txt");
  await nextTurn();
  invalidateChangeDetailsForSession("s1");
  const fresh = fetchChangeDetail(intent("s1", "a1"), "/repo/a.txt");
  resolveOld({ code: "not-recorded" });
  const [oldAnswer, freshAnswer] = await Promise.all([waiting, fresh]);
  assert.equal(oldAnswer.missing, undefined);
  assert.equal(oldAnswer.detail.afterText, "captured meanwhile\n");
  assert.equal(freshAnswer.detail.afterText, "captured meanwhile\n");
  assert.equal(asks, 2);
});

test("body timeout is a coded failure and never becomes a successful empty object", async () => {
  globalThis.__PI_WEB_FILE_CHANGE_DEADLINE_MS__ = 10;
  try {
    let signal;
    globalThis.fetch = async (_url, options) => {
      signal = options?.signal ?? undefined;
      return {
        ok: true,
        status: 200,
        json: () => new Promise((_, reject) => {
          signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
        }),
      };
    };
    await assert.rejects(fetchChangeDetail(intent("s1", "a1"), "/repo/a.txt"), (error) => {
      assert.equal(error.code, CHANGE_DETAIL_TIMEOUT);
      return true;
    });
    assert.equal(getCachedChangeDetail(intent("s1", "a1"), "/repo/a.txt"), undefined, "no empty detail was cached");
  } finally {
    delete globalThis.__PI_WEB_FILE_CHANGE_DEADLINE_MS__;
  }
});

test("successful JSON failures and mismatched/incomplete shapes reject and do not enter the cache", async () => {
  const cases = [
    () => ({ ok: true, status: 200, json: () => Promise.reject(new SyntaxError("truncated JSON")) }),
    () => ({ ok: true, status: 200, json: () => Promise.resolve({}) }),
    () => jsonResponse(detailBody("other.txt")),
    () => jsonResponse(detailBody("a.txt", undefined, "another-anchor")),
  ];
  for (const [index, respond] of cases.entries()) {
    globalThis.fetch = async () => respond();
    await assert.rejects(fetchChangeDetail(intent("s1", `invalid-${index}`), `/repo/a.txt`), (error) => {
      assert.equal(error.code, "pi-web:change-detail-invalid-response");
      return true;
    });
    assert.equal(getCachedChangeDetail(intent("s1", `invalid-${index}`), `/repo/a.txt`), undefined);
  }
});

test("authorization invalidation notifies mounted subscribers once and does not refresh automatically", async () => {
  const reasons = [];
  const unsubscribe = subscribeChangeDetailInvalidation("s1", (reason) => reasons.push(reason));
  let asks = 0;
  globalThis.fetch = async () => {
    asks += 1;
    return asks === 1 ? jsonResponse(detailBody("a.txt")) : jsonResponse({ error: "Access denied" }, 403);
  };
  await fetchChangeDetail(intent("s1", "a1"), "/repo/a.txt");
  invalidateChangeDetailsForSession("s1");
  await assert.rejects(fetchChangeDetail(intent("s1", "a1"), "/repo/a.txt"), /Access denied/);
  assert.deepEqual(reasons, ["refresh", "authorization"]);
  assert.equal(asks, 2, "only the explicit post-invalidation ask happened");
  unsubscribe();
});

test("the deadline marks the timeout and nothing is cached for it", async () => {
  globalThis.__PI_WEB_FILE_CHANGE_DEADLINE_MS__ = 5;
  try {
    globalThis.fetch = (url, options) => new Promise((_, reject) => {
      // Never answers on its own: only the deadline's abort ends it.
      options?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
    });
    const attempt = fetchChangeDetail(intent("s1", "a1"), "/repo/a.txt");
    await assert.rejects(attempt, (error) => {
      assert.equal(error.code, CHANGE_DETAIL_TIMEOUT, "the timeout is marked with its code");
      assert.match(error.message, /timed out after 5ms/);
      return true;
    });
    assert.equal(getCachedChangeDetail(intent("s1", "a1"), "/repo/a.txt"), undefined, "the timeout left nothing cached");
    // A retry after the deadline is a fresh attempt.
    installFetch();
    const retried = await fetchChangeDetail(intent("s1", "a1"), "/repo/a.txt");
    assert.equal(retried.detail.path, "/repo/a.txt");
  } finally {
    delete globalThis.__PI_WEB_FILE_CHANGE_DEADLINE_MS__;
  }
});

test("the cache is bounded by entries: the entry used longest ago leaves first", async () => {
  for (let i = 0; i < 20; i++) {
    await fetchChangeDetail(intent("s1", `anchor-${i}`), `/repo/file-${i}.txt`);
  }
  // 20 asked, the limit is 16: the four oldest are gone, the rest stay.
  assert.equal(getCachedChangeDetail(intent("s1", "anchor-0"), "/repo/file-0.txt"), undefined, "the oldest entry left");
  assert.equal(getCachedChangeDetail(intent("s1", "anchor-3"), "/repo/file-3.txt"), undefined, "the fourth-oldest entry left");
  assert.ok(getCachedChangeDetail(intent("s1", "anchor-4"), "/repo/file-4.txt"), "the fifth-oldest entry is still there");
  assert.ok(getCachedChangeDetail(intent("s1", "anchor-19"), "/repo/file-19.txt"), "the newest entry stays");
  // A read refreshes recency: anchor-10 is read, then new entries push the
  // untouched ones out while it survives.
  const keep = getCachedChangeDetail(intent("s1", "anchor-10"), "/repo/file-10.txt");
  assert.ok(keep, "anchor-10 is still cached before the churn");
  for (let i = 20; i < 25; i++) {
    await fetchChangeDetail(intent("s1", `anchor-${i}`), `/repo/file-${i}.txt`);
  }
  assert.ok(getCachedChangeDetail(intent("s1", "anchor-10"), "/repo/file-10.txt"), "the entry that was read survives longer than untouched ones");
  assert.equal(getCachedChangeDetail(intent("s1", "anchor-5"), "/repo/file-5.txt"), undefined, "an untouched entry of the same age left instead");
});

test("the cache is bounded by size: a huge answer is served but not kept, and the budget evicts the oldest answers", async () => {
  // Both sides of the file at `chars` each: the answer's JSON is about twice
  // that, in characters — the cache's unit.
  const bigDetail = (path, chars, anchorEntryId = "a1") => ({ ...detailBody(path, "x".repeat(chars), anchorEntryId), before: { name: path.split("/").pop(), state: "captured", hash: "y", contents: "x".repeat(chars) } });
  globalThis.fetch = async (url) => {
    const parsed = new URL(url, "http://local");
    return jsonResponse(bigDetail(parsed.searchParams.get("path") ?? "", 1_050_000, parsed.searchParams.get("anchor") ?? "a1"));
  };
  const huge = await fetchChangeDetail(intent("s1", "huge"), "/repo/huge.bin");
  assert.equal(huge.detail.afterText.length, 1_050_000, "the huge answer is served to its caller");
  assert.ok(JSON.stringify(huge.detail).length > 2 * 1024 * 1024, "and its JSON is over the per-entry limit");
  assert.equal(getCachedChangeDetail(intent("s1", "huge"), "/repo/huge.bin"), undefined, "an answer over the entry limit is not kept");
  // Each of these is about 1.7 M characters: under the entry limit, and
  // five of them pass the 8 M budget.
  globalThis.fetch = async (url) => {
    const parsed = new URL(url, "http://local");
    return jsonResponse(bigDetail(parsed.searchParams.get("path") ?? "", 850_000, parsed.searchParams.get("anchor") ?? "a1"));
  };
  for (let i = 0; i < 5; i++) await fetchChangeDetail(intent("s1", `big-${i}`), `/repo/big-${i}.txt`);
  assert.ok(JSON.stringify(getCachedChangeDetail(intent("s1", "big-4"), "/repo/big-4.txt").detail).length > 1_600_000);
  assert.equal(getCachedChangeDetail(intent("s1", "big-0"), "/repo/big-0.txt"), undefined, "the oldest big answer left when the budget was passed");
  assert.ok(getCachedChangeDetail(intent("s1", "big-1"), "/repo/big-1.txt"), "the rest stay within the budget");
  assert.ok(getCachedChangeDetail(intent("s1", "big-4"), "/repo/big-4.txt"));
});

test("a session's list refresh invalidates that session's details only", async () => {
  await fetchChangeDetail(intent("s1", "a1"), "/repo/a.txt");
  await fetchChangeDetail(intent("s2", "a1"), "/repo/a.txt");
  invalidateChangeDetailsForSession("s1");
  assert.equal(getCachedChangeDetail(intent("s1", "a1"), "/repo/a.txt"), undefined, "the refreshed session's details are dropped");
  assert.ok(getCachedChangeDetail(intent("s2", "a1"), "/repo/a.txt"), "another session's details stay");
});

test("a refresh while a request is out supersedes it: a new ask never joins it, its late answer is neither returned nor cached", async () => {
  const calls = gatedFetch();
  const waiting = fetchChangeDetail(intent("s1", "a1"), "/repo/a.txt");
  await nextTurn();
  assert.equal(calls.length, 1);
  invalidateChangeDetailsForSession("s1");
  const afterRefresh = fetchChangeDetail(intent("s1", "a1"), "/repo/a.txt");
  await nextTurn();
  assert.equal(calls.length, 2, "the ask after the refresh started its own request instead of joining the superseded one");
  // The superseded request's answer arrives late: it describes superseded records.
  calls[0].release(jsonResponse(detailBody("a.txt", "stale\n")));
  calls[1].release(jsonResponse(detailBody("a.txt", "fresh\n")));
  const [first, second] = await Promise.all([waiting, afterRefresh]);
  assert.equal(second.detail.afterText, "fresh\n");
  assert.equal(first.detail.afterText, "fresh\n", "the caller still waiting on the superseded request was answered by the fresh one, never by the late stale answer");
  assert.equal(getCachedChangeDetail(intent("s1", "a1"), "/repo/a.txt").detail.afterText, "fresh\n", "only the fresh answer settled into the cache");
  assert.equal(calls.length, 2, "the waiting caller joined the fresh request; no third request was made");
});

test("a superseded request that fails after the refresh restarts instead of failing its caller", async () => {
  const calls = gatedFetch();
  const waiting = fetchChangeDetail(intent("s1", "a1"), "/repo/a.txt");
  await nextTurn();
  invalidateChangeDetailsForSession("s1");
  // The abort of the superseded request reaches the stub as the next error.
  calls[0].release(new Response("gone", { status: 500 }));
  await nextTurn();
  assert.equal(calls.length, 2, "a fresh request took the superseded one's place");
  calls[1].release(jsonResponse(detailBody("a.txt", "retried\n")));
  const answer = await waiting;
  assert.equal(answer.detail.afterText, "retried\n", "the caller saw the fresh answer, not the superseded failure");
});

test("a refresh during a request of another session leaves that request alone", async () => {
  const calls = gatedFetch();
  const other = fetchChangeDetail(intent("s2", "a1"), "/repo/a.txt");
  await nextTurn();
  invalidateChangeDetailsForSession("s1");
  const joined = fetchChangeDetail(intent("s2", "a1"), "/repo/a.txt");
  await nextTurn();
  assert.equal(calls.length, 1, "the other session's request still takes joiners");
  calls[0].release(jsonResponse(detailBody("a.txt", "other\n")));
  assert.equal((await other).detail.afterText, "other\n");
  assert.equal((await joined).detail.afterText, "other\n");
  assert.ok(getCachedChangeDetail(intent("s2", "a1"), "/repo/a.txt"), "the other session's answer was cached");
});

test("a 404 answer of an active turn is dropped by the refresh and asked again", async () => {
  let asked = 0;
  globalThis.fetch = async () => {
    asked += 1;
    return asked === 1
      ? jsonResponse({ error: "No change recorded for this turn and path", code: "not-recorded" }, 404)
      : jsonResponse(detailBody("a.txt", "captured meanwhile\n", "active"));
  };
  const first = await fetchChangeDetail(intent("s1", "active"), "/repo/a.txt");
  assert.equal(first.missing, "not-recorded");
  assert.equal((await fetchChangeDetail(intent("s1", "active"), "/repo/a.txt")).missing, "not-recorded", "still cached before the refresh");
  assert.equal(asked, 1);
  invalidateChangeDetailsForSession("s1");
  const afterRun = await fetchChangeDetail(intent("s1", "active"), "/repo/a.txt");
  assert.equal(asked, 2, "the refresh made the next open ask again");
  assert.equal(afterRun.detail?.afterText, "captured meanwhile\n", "the turn's record, captured meanwhile, is what shows now");
});

test("a reset aborts the requests still out: they neither restart nor settle into the cache", async () => {
  const calls = gatedFetch();
  const waiting = fetchChangeDetail(intent("s1", "a1"), "/repo/a.txt");
  const rejection = assert.rejects(waiting);
  await nextTurn();
  resetChangeDetailCacheForTests();
  await rejection;
  assert.equal(calls.length, 1, "nothing was restarted");
  // The aborted stub call can still be released by hand: nothing may come of it.
  calls[0].release(jsonResponse(detailBody("a.txt", "late\n")));
  await nextTurn();
  assert.equal(getCachedChangeDetail(intent("s1", "a1"), "/repo/a.txt"), undefined, "the late answer of a reset request settled nowhere");
});

test("the request names the session, the anchor, the leaf and the path", async () => {
  await fetchChangeDetail(intent("s1", "a1", "leaf-1"), "/repo/a.txt");
  const url = new URL(requests[0], "http://local");
  assert.equal(url.pathname, "/api/sessions/s1/file-changes/detail");
  assert.equal(url.searchParams.get("anchor"), "a1");
  assert.equal(url.searchParams.get("leaf"), "leaf-1");
  assert.equal(url.searchParams.get("path"), "/repo/a.txt");
});
