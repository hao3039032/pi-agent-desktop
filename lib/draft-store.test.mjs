import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const storage = new Map();
const windowListeners = new Map();
globalThis.window = {
  localStorage: {
    get length() { return storage.size; },
    key(index) { return [...storage.keys()][index] ?? null; },
    getItem(key) { return storage.get(key) ?? null; },
    setItem(key, value) { storage.set(key, value); },
    removeItem(key) { storage.delete(key); },
  },
  addEventListener(type, handler) {
    const list = windowListeners.get(type) ?? [];
    list.push(handler);
    windowListeners.set(type, list);
  },
  removeEventListener(type, handler) {
    const list = windowListeners.get(type) ?? [];
    const index = list.indexOf(handler);
    if (index !== -1) list.splice(index, 1);
  },
};
// The browser has already applied the change to the shared localStorage
// before it fires `storage`; mirror that first (another window's write, or
// its removal), except for an event from another storage area.
const dispatchStorage = (event) => {
  if ((!event.storageArea || event.storageArea === window.localStorage) && event.key != null) {
    if (event.newValue === null) storage.delete(event.key);
    else storage.set(event.key, event.newValue);
  }
  for (const handler of [...(windowListeners.get("storage") ?? [])]) handler(event);
};

const {
  clearDraft,
  flushDrafts,
  getDraft,
  listParkedNewSessionDrafts,
  parkedNewSessionDraftKey,
  restoreDraftSubmission,
  rekeyDraft,
  setDraft,
  subscribeParkedDrafts,
} = await createJiti(import.meta.url, { tsconfigPaths: true })
  .import("./draft-store.ts");

const flushMicrotasks = () => new Promise((resolve) => queueMicrotask(resolve));
/** One draft per storage key since upstream 0.8.9 (`pi-chat-draft-v2:<key>`). */
const storedKeyOf = (key) => `pi-chat-draft-v2:${key}`;
/** The value another window wrote for one draft key. */
const stored = (draft, at = Date.now()) => JSON.stringify({ ...draft, at });

after(() => {
  delete globalThis.window;
});

test("the persistence cap keeps the most recently edited drafts", async () => {
  for (let index = 0; index < 41; index++) {
    setDraft(`session-${index}`, { value: `draft-${index}`, images: [] });
  }
  setDraft("session-0", { value: "edited-most-recently", images: [] });

  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(storage.size, 40);
  const reloaded = await newTab();
  assert.equal(reloaded.getDraft("session-0")?.value, "edited-most-recently");
  assert.equal(reloaded.getDraft("session-1"), null);
});

test("one malformed stored entry cannot switch the persistence cap off", () => {
  const prefix = "pi-chat-draft-v2:";
  // Start from a known key set: other tests leave their drafts in storage.
  for (const key of [...storage.keys()]) {
    if (key.startsWith(prefix)) storage.delete(key);
  }
  // An unreadable entry under the draft prefix: the trim reads every key's
  // `at`, and the old unguarded JSON.parse threw out of the whole trim, so no
  // key was ever evicted again (the cap stayed off until storage filled).
  const malformedKey = `${prefix}trim-malformed`;
  storage.set(malformedKey, "{not json");

  for (let index = 0; index < 41; index++) {
    setDraft(`trim-${index}`, { value: `draft-${index}`, images: [] });
  }
  // flushDrafts swallows a storage failure, so a throw here would not escape:
  // the assertion is that the cap still ran.
  flushDrafts();

  const storedDraftKeys = [...storage.keys()].filter((key) => key.startsWith(prefix));
  assert.equal(storedDraftKeys.length, 40, "trim still evicted down to the cap");
  assert.equal(storage.has(malformedKey), false, "the oldest (unreadable, at 0) went first");

  for (const key of [...storage.keys()]) {
    if (key.startsWith(prefix)) storage.delete(key);
  }
  for (let index = 0; index < 41; index++) clearDraft(`trim-${index}`);
  flushDrafts();
  for (const key of [...storage.keys()]) {
    if (key.startsWith(prefix)) storage.delete(key);
  }
});

test("trimming a storage-only parked draft notifies subscribers so a memoized sidebar drops it", async () => {
  const prefix = "pi-chat-draft-v2:";
  for (const key of [...storage.keys()]) {
    if (key.startsWith(prefix)) storage.delete(key);
  }
  const parkedCwd = "/tmp/evicted-parked-project";
  const parkedStorageKey = `${prefix}${parkedNewSessionDraftKey(parkedCwd)}`;
  // Seeded in storage only (never mirrored into memory), with an older `at`.
  storage.set(parkedStorageKey, JSON.stringify({ value: "old parked draft", images: [], at: 1 }));
  assert.equal(listParkedNewSessionDrafts().some((entry) => entry.cwd === parkedCwd), true);

  let notifications = 0;
  const unsubscribe = subscribeParkedDrafts(() => { notifications += 1; });
  try {
    for (let index = 0; index < 40; index++) {
      setDraft(`trim-notify-${index}`, { value: `draft-${index}`, images: [] });
    }
    flushDrafts();
    await new Promise((resolve) => queueMicrotask(resolve));

    assert.equal(storage.has(parkedStorageKey), false, "oldest storage-only parked draft was evicted");
    assert.equal(notifications, 1, "parked subscribers were notified so memoized lists recompute");
    assert.equal(listParkedNewSessionDrafts().some((entry) => entry.cwd === parkedCwd), false);
  } finally {
    unsubscribe();
    for (let index = 0; index < 40; index++) clearDraft(`trim-notify-${index}`);
    flushDrafts();
    for (const key of [...storage.keys()]) {
      if (key.startsWith(prefix)) storage.delete(key);
    }
  }
});

const file = (id, name, text) => ({ id, name, size: text.length, text });

test("attached files belong to the draft they were attached in and never reach storage", async () => {
  setDraft("chat-a", { value: "", images: [], files: [file("f1", "notes.md", "SECRET A")] });
  assert.equal(getDraft("chat-b"), null);
  assert.deepEqual(getDraft("chat-a").files.map((f) => f.name), ["notes.md"]);
  // A draft holding only a file is not empty.
  setDraft("chat-a", { value: "", images: [], files: [file("f1", "notes.md", "SECRET A")] });
  assert.ok(getDraft("chat-a"));
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal([...storage.values()].some(raw => raw.includes("SECRET A")), false);
  clearDraft("chat-a");
  assert.equal(getDraft("chat-a"), null);
});

test("a submission restored with file markup comes back as attachments, not text", () => {
  const message = 'look\n\n<attached_file name="a.txt">\nBODY\n</attached_file>';
  const restored = restoreDraftSubmission("chat-r", message);
  assert.equal(restored.value, "look");
  assert.deepEqual(restored.files.map((f) => [f.name, f.text]), [["a.txt", "BODY"]]);
  clearDraft("chat-r");
});

test("parkedNewSessionDraftKey spells the key every surface shares", () => {
  assert.equal(parkedNewSessionDraftKey("/home/me/proj"), "parked-new:/home/me/proj");
  // Windows-style paths keep their colons; the cwd is never parsed back out.
  assert.equal(parkedNewSessionDraftKey("C:\\work\\proj"), "parked-new:C:\\work\\proj");
});

test("listParkedNewSessionDrafts enumerates only parked keys with cloned drafts", () => {
  setDraft(parkedNewSessionDraftKey("/p/a"), { value: "a", images: [] });
  setDraft(parkedNewSessionDraftKey("/p/b"), { value: "b", images: [] });
  setDraft("new:id-1:/p/c", { value: "active", images: [] });
  setDraft("session-9", { value: "not parked", images: [] });

  const listed = listParkedNewSessionDrafts().filter((entry) => entry.cwd.startsWith("/p/"));
  assert.deepEqual(listed.map((entry) => entry.cwd).sort(), ["/p/a", "/p/b"]);
  assert.equal(listed.every((entry) => entry.draft.value === entry.cwd.slice(3)), true);

  // Cloned: mutating the returned draft cannot touch the store.
  const first = listed.find((entry) => entry.cwd === "/p/a");
  first.draft.value = "mutated";
  assert.equal(getDraft(parkedNewSessionDraftKey("/p/a")).value, "a");

  clearDraft(parkedNewSessionDraftKey("/p/a"));
  clearDraft(parkedNewSessionDraftKey("/p/b"));
  clearDraft("new:id-1:/p/c");
  clearDraft("session-9");
  flushDrafts();
  assert.deepEqual(listParkedNewSessionDrafts().filter((entry) => entry.cwd.startsWith("/p/")), []);
});

test("listParkedNewSessionDrafts lists parked keys only storage holds and hides unwritten deletes", () => {
  // Another window's parked draft: in storage, never read into this window.
  const remoteKey = parkedNewSessionDraftKey("/p/remote");
  storage.set(storedKeyOf(remoteKey), stored({ value: "from window B", images: [] }));
  const localKey = parkedNewSessionDraftKey("/p/local");
  setDraft(localKey, { value: "typed here", images: [] });
  flushDrafts();
  const values = (cwd) => listParkedNewSessionDrafts().find((entry) => entry.cwd === cwd)?.draft.value;
  assert.equal(values("/p/remote"), "from window B", "a parked draft in storage is listed");
  assert.equal(values("/p/local"), "typed here");

  // The memory copy is fresher than storage: an unsaved edit is what is listed.
  setDraft(localKey, { value: "edited, unsaved", images: [] });
  assert.equal(values("/p/local"), "edited, unsaved");

  // Deleted locally, not yet written: the row is gone even though storage
  // still holds the key, or the sidebar would keep showing a draft the user
  // just discarded until the 250ms save.
  clearDraft(localKey);
  assert.equal(values("/p/local"), undefined);
  assert.equal(storage.has(storedKeyOf(localKey)), true, "the removal is still pending");

  flushDrafts();
  assert.equal(storage.has(storedKeyOf(localKey)), false);
  storage.delete(storedKeyOf(remoteKey));
});

test("subscribeParkedDrafts notifies on parked-key changes only, debounced per microtask", async () => {
  const calls = [];
  const unsubscribe = subscribeParkedDrafts(() => calls.push(Date.now()));
  assert.equal(windowListeners.get("storage")?.length >= 1, true);

  // Active-key keystrokes never notify.
  setDraft("new:id-1:/p/c", { value: "typing", images: [] });
  await flushMicrotasks();
  assert.equal(calls.length, 0);

  // Parked add, edit and remove each notify…
  const parkedKey = parkedNewSessionDraftKey("/p/sub");
  setDraft(parkedKey, { value: "one", images: [] });
  setDraft(parkedKey, { value: "two", images: [] });
  await flushMicrotasks();
  assert.equal(calls.length, 1, "one debounced notification for both writes");
  clearDraft(parkedKey);
  await flushMicrotasks();
  assert.equal(calls.length, 2);

  // …and an empty-draft write that removes the key counts as change.
  setDraft(parkedKey, { value: "back", images: [] });
  await flushMicrotasks();
  assert.equal(calls.length, 3);
  setDraft(parkedKey, { value: "", images: [] });
  await flushMicrotasks();
  assert.equal(calls.length, 4);
  assert.equal(getDraft(parkedKey), null);

  // A discard of a parked key this window never read (its row comes from
  // storage) still notifies, or the sidebar would keep the row.
  storage.set(storedKeyOf(parkedKey), stored({ value: "other window's", images: [] }));
  clearDraft(parkedKey);
  await flushMicrotasks();
  assert.equal(calls.length, 5);
  flushDrafts();

  // Unsubscribed: no further notifications.
  unsubscribe();
  setDraft(parkedKey, { value: "silent", images: [] });
  await flushMicrotasks();
  assert.equal(calls.length, 5);
  clearDraft(parkedKey);
  flushDrafts();
  clearDraft("new:id-1:/p/c");
  flushDrafts();
});

test("subscribeParkedDrafts reads parked keys another window persisted", async () => {
  const calls = [];
  const unsubscribe = subscribeParkedDrafts(() => calls.push(calls.length));
  await flushMicrotasks();
  assert.equal(calls.length, 0);

  // Another window wrote a parked draft under its own storage key.
  const sharedKey = parkedNewSessionDraftKey("/shared/proj");
  const fromB = stored({ value: "from window B", images: [] });
  dispatchStorage({ key: storedKeyOf(sharedKey), newValue: fromB });
  await flushMicrotasks();
  assert.equal(calls.length, 1);
  assert.deepEqual(
    listParkedNewSessionDrafts().filter((entry) => entry.cwd === "/shared/proj").map((entry) => [entry.cwd, entry.draft.value]),
    [["/shared/proj", "from window B"]],
  );

  // This window's fresher copy is never overwritten by a later cross-write.
  // (The local edit itself notifies once — calls goes 1 → 2.)
  setDraft(sharedKey, { value: "local edit", images: [] });
  await flushMicrotasks();
  assert.equal(calls.length, 2);
  dispatchStorage({ key: storedKeyOf(sharedKey), newValue: fromB });
  await flushMicrotasks();
  assert.equal(calls.length, 2, "a cross-write of a key with an unsaved edit stays silent");
  assert.equal(getDraft(sharedKey).value, "local edit");

  // Unrelated storage keys are ignored entirely: another preference, the
  // legacy single-blob key, and an active `new:<id>:<cwd>` draft another
  // window is typing in (it belongs to that window).
  dispatchStorage({ key: "pi-theme", newValue: "dark" });
  dispatchStorage({ key: "pi-chat-drafts-v1", newValue: "{}" });
  dispatchStorage({ key: storedKeyOf("new:id-7:/shared/proj"), newValue: stored({ value: "typing elsewhere", images: [] }) });
  await flushMicrotasks();
  assert.equal(calls.length, 2);

  clearDraft(sharedKey);
  unsubscribe();
});

const withParkedListener = async () => {
  const calls = [];
  const unsubscribe = subscribeParkedDrafts(() => calls.push(calls.length));
  await flushMicrotasks();
  return { calls, unsubscribe, done: () => unsubscribe() };
};

test("remote parked updates and deletes sync once the local copy is committed", async () => {
  const parkedKey = parkedNewSessionDraftKey("/sync/proj");
  const storedKey = storedKeyOf(parkedKey);
  const { calls, done } = await withParkedListener();

  // Local committed copy (flushDrafts writes it and clears the pending flag).
  setDraft(parkedKey, { value: "v1", images: [] });
  flushDrafts();
  await flushMicrotasks();
  const baselineCalls = calls.length;

  // Remote update wins while the local copy is clean.
  dispatchStorage({ key: storedKey, newValue: stored({ value: "v2 from B", images: [] }) });
  await flushMicrotasks();
  assert.equal(getDraft(parkedKey).value, "v2 from B");
  assert.equal(calls.length, baselineCalls + 1, "the update notifies subscribers");

  // Remote delete removes the committed copy…
  dispatchStorage({ key: storedKey, newValue: null });
  await flushMicrotasks();
  assert.equal(getDraft(parkedKey), null);
  assert.equal(calls.length, baselineCalls + 2, "the delete notifies subscribers");

  // …and a later save of an unrelated active key writes only that key, so
  // nothing can resurrect it.
  setDraft("new:id-1:/sync/proj", { value: "active typing", images: [] });
  flushDrafts();
  assert.equal(storage.has(storedKey), false, "the deleted parked key is not resurrected");
  assert.equal(JSON.parse(storage.get(storedKeyOf("new:id-1:/sync/proj"))).value, "active typing");
  assert.equal(listParkedNewSessionDrafts().some((entry) => entry.cwd === "/sync/proj"), false);
  clearDraft("new:id-1:/sync/proj");
  flushDrafts();
  done();
});

test("unsaved local parked edits survive remote updates and deletes", async () => {
  const parkedKey = parkedNewSessionDraftKey("/dirty/proj");
  const storedKey = storedKeyOf(parkedKey);
  const { calls, done } = await withParkedListener();

  setDraft(parkedKey, { value: "local", images: [] });
  await flushMicrotasks();
  const baselineCalls = calls.length;

  // Remote update while the local edit is still unsaved: local wins.
  dispatchStorage({ key: storedKey, newValue: stored({ value: "remote", images: [] }) });
  await flushMicrotasks();
  assert.equal(getDraft(parkedKey).value, "local");
  assert.equal(calls.length, baselineCalls, "a pending key does not churn");

  // Remote delete while unsaved: the draft must not vanish under the user.
  dispatchStorage({ key: storedKey, newValue: null });
  await flushMicrotasks();
  assert.equal(getDraft(parkedKey)?.value, "local");

  // Once committed, the same delete syncs.
  flushDrafts();
  dispatchStorage({ key: storedKey, newValue: null });
  await flushMicrotasks();
  assert.equal(getDraft(parkedKey), null);
  done();
});

test("malformed entries and other storage areas never touch local drafts", async () => {
  const parkedKey = parkedNewSessionDraftKey("/odd/proj");
  const storedKey = storedKeyOf(parkedKey);
  const { done } = await withParkedListener();
  setDraft(parkedKey, { value: "keep", images: [] });
  flushDrafts();

  // Malformed JSON, a number, an array and an object without a draft are
  // ignored: only a well-formed draft or a real removal (null) changes anything.
  dispatchStorage({ key: storedKey, newValue: "{not json" });
  dispatchStorage({ key: storedKey, newValue: "42" });
  dispatchStorage({ key: storedKey, newValue: "[]" });
  dispatchStorage({ key: storedKey, newValue: "{}" });
  // Another origin's storage area must not leak into this one — not even a removal.
  dispatchStorage({ key: storedKey, newValue: null, storageArea: { getItem: () => null } });
  await flushMicrotasks();
  assert.equal(getDraft(parkedKey)?.value, "keep");

  // An entry with the wrong shape is skipped without breaking anything.
  dispatchStorage({
    key: storedKeyOf(parkedNewSessionDraftKey("/odd/broken")),
    newValue: JSON.stringify({ value: 42, images: [] }),
  });
  await flushMicrotasks();
  assert.equal(getDraft(parkedKey).value, "keep");
  assert.equal(listParkedNewSessionDrafts().some((entry) => entry.cwd === "/odd/broken"), false);
  clearDraft(parkedKey);
  flushDrafts();
  done();
});

test("listParkedNewSessionDrafts skips stored parked entries that are not drafts", () => {
  const prefix = storedKeyOf(parkedNewSessionDraftKey(""));
  storage.set(`${prefix}/arr/proj`, "[]");
  storage.set(`${prefix}/num/proj`, "42");
  storage.set(`${prefix}/bad/proj`, "{not json");
  storage.set(`${prefix}/shape/proj`, JSON.stringify({ value: 7, images: [] }));
  storage.set(`${prefix}/empty/proj`, JSON.stringify({ value: "", images: [], at: 1 }));
  storage.set(`${prefix}/ok/proj`, stored({ value: "fine", images: [] }));
  const cwds = listParkedNewSessionDrafts().map((entry) => entry.cwd);
  assert.equal(cwds.includes("/ok/proj"), true);
  for (const bad of ["/arr/proj", "/num/proj", "/bad/proj", "/shape/proj", "/empty/proj"]) {
    assert.equal(cwds.includes(bad), false, bad);
  }
  for (const key of [...storage.keys()]) {
    if (key.startsWith(prefix)) storage.delete(key);
  }
});

test("remote image swaps with the same count are adopted, not stuck", async () => {
  const parkedKey = parkedNewSessionDraftKey("/img/proj");
  const storedKey = storedKeyOf(parkedKey);
  const { calls, done } = await withParkedListener();

  setDraft(parkedKey, { value: "hi", images: [{ data: "AAAA", mimeType: "image/png" }] });
  flushDrafts();
  await flushMicrotasks();
  const baselineCalls = calls.length;

  // Same text, same image count, different bytes: the old length-only check
  // mistook this for "no change" and kept the stale image forever.
  dispatchStorage({
    key: storedKey,
    newValue: stored({ value: "hi", images: [{ data: "BBBB", mimeType: "image/png" }] }),
  });
  await flushMicrotasks();
  assert.equal(getDraft(parkedKey).images[0].data, "BBBB");
  assert.equal(calls.length, baselineCalls + 1, "the swap notifies subscribers");

  // An adopted copy is not re-written, and a local save of this key carries
  // the adopted bytes, never the stale ones.
  flushDrafts();
  assert.equal(JSON.parse(storage.get(storedKey)).images[0].data, "BBBB");

  // Identical content (projection-equal) stays silent.
  dispatchStorage({
    key: storedKey,
    newValue: stored({ value: "hi", images: [{ data: "BBBB", mimeType: "image/png" }] }),
  });
  await flushMicrotasks();
  assert.equal(calls.length, baselineCalls + 1, "projection-equal write is silent");
  clearDraft(parkedKey);
  flushDrafts();
  done();
});

test("memory-only drafts (oversized images, files) survive remote updates and deletes", async () => {
  const big = "A".repeat(600_000); // 450 KB decoded: filtered out of every persist
  const parkedKey = parkedNewSessionDraftKey("/big/proj");
  const storedKey = storedKeyOf(parkedKey);
  const { calls, done } = await withParkedListener();

  setDraft(parkedKey, { value: "hi", images: [{ data: big, mimeType: "image/png" }] });
  flushDrafts();
  await flushMicrotasks();
  const baselineCalls = calls.length;
  // What storage holds lost the image: adopting a remote copy would delete
  // the only one. Both the update…
  dispatchStorage({ key: storedKey, newValue: stored({ value: "hi", images: [] }) });
  await flushMicrotasks();
  assert.equal(getDraft(parkedKey).images.length, 1, "the memory-only image survives a remote update");
  // …and a full remote delete must keep it.
  dispatchStorage({ key: storedKey, newValue: null });
  await flushMicrotasks();
  assert.equal(getDraft(parkedKey).images.length, 1, "the memory-only image survives a remote delete");
  assert.equal(calls.length, baselineCalls, "memory-only keys do not churn");

  // Attached text files never reach storage either — same protection.
  const fileKey = parkedNewSessionDraftKey("/files/proj");
  const fileStoredKey = storedKeyOf(fileKey);
  setDraft(fileKey, { value: "v1", images: [], files: [file("f1", "a.md", "ONLY COPY")] });
  flushDrafts();
  dispatchStorage({ key: fileStoredKey, newValue: stored({ value: "v2 from B", images: [] }) });
  await flushMicrotasks();
  assert.equal(getDraft(fileKey).value, "v1");
  assert.deepEqual(getDraft(fileKey).files.map((f) => f.name), ["a.md"]);
  dispatchStorage({ key: fileStoredKey, newValue: null });
  await flushMicrotasks();
  assert.equal(getDraft(fileKey)?.value, "v1", "the files draft survives a remote delete");

  // Once the draft becomes fully persistable, sync resumes.
  setDraft(parkedKey, { value: "now small", images: [] });
  flushDrafts();
  dispatchStorage({ key: storedKey, newValue: null });
  await flushMicrotasks();
  assert.equal(getDraft(parkedKey), null, "persistable again → delete syncs");
  clearDraft(fileKey);
  flushDrafts();
  done();
});

test("a failed persist (quota) keeps local protection against remote deletes", async () => {
  const parkedKey = parkedNewSessionDraftKey("/quota/proj");
  const storedKey = storedKeyOf(parkedKey);
  const { done } = await withParkedListener();
  const originalSetItem = window.localStorage.setItem;

  setDraft(parkedKey, { value: "local", images: [] });
  // Quota / private mode: the write throws and is swallowed. The key must
  // stay pending, or another window's removal could delete the only copy.
  window.localStorage.setItem = () => { throw new Error("QuotaExceededError"); };
  flushDrafts();
  window.localStorage.setItem = originalSetItem;
  assert.equal(storage.has(storedKey), false);

  dispatchStorage({ key: storedKey, newValue: null });
  await flushMicrotasks();
  assert.equal(getDraft(parkedKey)?.value, "local", "an unpersisted edit survives a remote delete");

  // A successful persist commits the copy; the same delete then syncs.
  flushDrafts();
  assert.equal(JSON.parse(storage.get(storedKey)).value, "local");
  dispatchStorage({ key: storedKey, newValue: null });
  await flushMicrotasks();
  assert.equal(getDraft(parkedKey), null);
  done();
});

test("a local delete tombstone resists an older remote write", async () => {
  const parkedKey = parkedNewSessionDraftKey("/tomb/proj");
  const storedKey = storedKeyOf(parkedKey);
  const { done } = await withParkedListener();

  setDraft(parkedKey, { value: "v1", images: [] });
  flushDrafts();
  // Deleted locally, not yet written: the tombstone is pending.
  clearDraft(parkedKey);

  // An older write (sent before the delete) still carries the key — it must
  // not resurrect the deleted draft.
  dispatchStorage({ key: storedKey, newValue: stored({ value: "v1", images: [] }) });
  await flushMicrotasks();
  assert.equal(getDraft(parkedKey), null, "the pending tombstone blocks resurrection");

  // The tombstone is written as the key's removal; it stays gone.
  flushDrafts();
  assert.equal(storage.has(storedKey), false);
  done();
});

test("flushDrafts writes synchronously without waiting for the debounce", () => {
  const key = parkedNewSessionDraftKey("/p/flush");
  setDraft(key, { value: "urgent", images: [] });
  // No 250ms wait: the write is already in storage.
  flushDrafts();
  assert.equal(JSON.parse(storage.get(storedKeyOf(key))).value, "urgent");
  clearDraft(key);
  flushDrafts();
  assert.equal(storage.has(storedKeyOf(key)), false, "a removal is flushed too");

  // Without a window it is a no-op, not a throw (server-side imports).
  const windowRef = globalThis.window;
  delete globalThis.window;
  flushDrafts();
  globalThis.window = windowRef;
});

test("rekeyDraft parks and restores without duplicating the draft", () => {
  const parkedKey = parkedNewSessionDraftKey("/p/rekey");
  const activeKey = "new:id-9:/p/rekey";

  setDraft(activeKey, { value: "composed", images: [] });
  rekeyDraft(activeKey, parkedKey);
  assert.equal(getDraft(activeKey), null);
  assert.equal(getDraft(parkedKey).value, "composed");

  const restored = rekeyDraft(parkedKey, "new:id-10:/p/rekey");
  assert.equal(getDraft(parkedKey), null);
  assert.equal(restored.value, "composed");
  clearDraft("new:id-10:/p/rekey");
  flushDrafts();
});

const newTab = () => createJiti(import.meta.url, { tsconfigPaths: true, moduleCache: false }).import("./draft-store.ts");
const afterSave = () => new Promise(resolve => setTimeout(resolve, 300));

test("tabs can save and clear different sessions without overwriting one another", async () => {
  const a = await newTab();
  const b = await newTab();
  a.getDraft("a");
  b.getDraft("b");
  a.setDraft("a", { value: "first", images: [] });
  await afterSave();
  b.setDraft("b", { value: "second", images: [] });
  await afterSave();
  const refreshed = await newTab();
  assert.equal(refreshed.getDraft("a")?.value, "first");
  assert.equal(refreshed.getDraft("b")?.value, "second");
  a.clearDraft("a");
  await afterSave();
  const remaining = await newTab();
  assert.equal(remaining.getDraft("a"), null);
  assert.equal(remaining.getDraft("b")?.value, "second");
});

test("upgrade restores old drafts and keeps a newer per-session copy", async () => {
  const existing = await newTab();
  existing.setDraft("upgraded", { value: "newer", images: [] });
  await afterSave();
  const image = { data: "YWJj", mimeType: "image/png" };
  storage.set("pi-chat-drafts-v1", JSON.stringify({
    legacy: { value: "old", images: [image] },
    upgraded: { value: "stale", images: [] },
  }));
  const tab = await newTab();
  assert.deepEqual(tab.getDraft("legacy"), { value: "old", images: [image] });
  assert.equal(tab.getDraft("upgraded")?.value, "newer");
  assert.equal(storage.has("pi-chat-drafts-v1"), false);
});

test("a failed migration leaves legacy drafts readable and retries on the next save", async (t) => {
  const raw = JSON.stringify({ retained: { value: "original", images: [] } });
  storage.set("pi-chat-drafts-v1", raw);
  const write = t.mock.method(window.localStorage, "setItem", () => { throw new Error("quota"); });
  const tab = await newTab();
  assert.equal(tab.getDraft("retained")?.value, "original");
  assert.equal(storage.get("pi-chat-drafts-v1"), raw);
  write.mock.restore();
  tab.setDraft("retained", { value: "edited", images: [] });
  await afterSave();
  assert.equal(storage.has("pi-chat-drafts-v1"), false);
  assert.equal((await newTab()).getDraft("retained")?.value, "edited");
});
