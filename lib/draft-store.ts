import { APP_PREF_KEYS, getPrefJson } from "./app-prefs";
import { CHAT_ATTACHMENT_MAX_FILES, splitMessageForComposer } from "./chat-attachments";
import {
  MAX_ATTACHED_IMAGES,
  isBase64ImageWithinLimits,
} from "./image-attachments";

export interface ChatDraftImage {
  data: string;
  mimeType: string;
}

/** A text file attached in a chat composer (see lib/chat-attachments.ts). */
export interface ChatDraftFile {
  id: string;
  name: string;
  size: number;
  text: string;
}

export interface ChatDraft {
  value: string;
  images: ChatDraftImage[];
  /**
   * Attached text files. Kept for the life of the page only: a file can be 256 KB, which
   * would not fit the localStorage budget the drafts share, so they never reach storage.
   */
  files?: ChatDraftFile[];
}

const drafts = new Map<string, ChatDraft>();
const MAX_PERSISTED_IMAGE_BYTES = 400_000; // approx decoded size via base64 length
const MAX_PERSISTED_DRAFTS = 40;
const PARKED_NEW_SESSION_PREFIX = "parked-new:";

/** The draft key a cwd's not-yet-sent composer is parked under when the user
 *  switches away without submitting. Shared by AppShell's rekey paths and the
 *  sidebar's parked-draft rows so the spelling can never drift. */
export function parkedNewSessionDraftKey(cwd: string): string {
  return `${PARKED_NEW_SESSION_PREFIX}${cwd}`;
}

export interface ParkedNewSessionDraft {
  cwd: string;
  draft: ChatDraft;
}

const STORAGE_PREFIX = "pi-chat-draft-v2:";
/** Keys with local changes not yet written to storage. A `storage` event
 *  (another window's write or delete) must never overwrite or drop these:
 *  this window's user-visible state is newer than anything in storage for
 *  them. A pending key absent from `drafts` is a delete not yet written. */
const pending = new Set<string>();
let migrated = false;
let persistTimer: ReturnType<typeof setTimeout> | null = null;

function cloneDraft(draft: ChatDraft): ChatDraft {
  return {
    value: draft.value,
    images: draft.images.map((image) => ({ ...image })),
    ...(draft.files?.length ? { files: draft.files.map((file) => ({ ...file })) } : {}),
  };
}

function isEmptyDraft(draft: ChatDraft): boolean {
  return !draft.value && draft.images.length === 0 && !draft.files?.length;
}

function imagePersistable(image: ChatDraftImage): boolean {
  // base64 length ≈ 4/3 of bytes; keep a conservative cap so localStorage stays usable.
  return typeof image?.data === "string" && typeof image.mimeType === "string" && image.data.length * 0.75 <= MAX_PERSISTED_IMAGE_BYTES;
}

function storedFields(draft: ChatDraft): ChatDraft {
  return { value: draft.value, images: draft.images.filter(imagePersistable) };
}

/** Parse one stored entry. Shared by the lazy read in `getDraft()`, the
 *  sidebar's parked listing and the cross-window `storage` listener, so all
 *  three read the exact same shape (and the same image-size cap). Returns
 *  null for malformed entries — arrays and primitives included — and for
 *  empty ones. */
function readStoredDraft(value: unknown): ChatDraft | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const draft = value as ChatDraft;
  if (typeof draft.value !== "string" || !Array.isArray(draft.images)) return null;
  if (isEmptyDraft(draft)) return null;
  return storedFields({
    value: draft.value,
    images: draft.images
      .filter((image) => image && typeof image.data === "string" && typeof image.mimeType === "string")
      .map((image) => ({ data: image.data, mimeType: image.mimeType })),
  });
}

/** True when the draft carries data storage cannot represent (attached
 *  text files live only for the page's lifetime; oversized images are
 *  filtered out on every persist). For such keys the in-memory copy is the
 *  only copy, so cross-window sync must never overwrite or delete it. */
function hasMemoryOnlyData(draft: ChatDraft): boolean {
  return Boolean(draft.files?.length) || draft.images.some((image) => !imagePersistable(image));
}

/** Compare a local draft against a stored copy using exactly what storage
 *  can represent: the projection every window persists. Comparing the raw
 *  local images would flag every oversized image as a remote change, and
 *  comparing lengths only (the old bug) missed same-count content swaps. */
function persistedProjectionEquals(local: ChatDraft, remote: ChatDraft): boolean {
  if (local.value !== remote.value) return false;
  const persistable = local.images.filter(imagePersistable);
  if (persistable.length !== remote.images.length) return false;
  return persistable.every((image, index) =>
    image.data === remote.images[index].data && image.mimeType === remote.images[index].mimeType);
}

function migrateDrafts(storage: Storage): void {
  if (migrated) return;
  const legacy = getPrefJson<Record<string, ChatDraft>>(APP_PREF_KEYS.chatDrafts);
  if (legacy) {
    let at = 0;
    for (const [key, draft] of Object.entries(legacy)) {
      const target = STORAGE_PREFIX + key;
      if (typeof draft?.value !== "string" || !Array.isArray(draft.images) || storage.getItem(target) !== null) continue;
      storage.setItem(target, JSON.stringify({ ...storedFields(draft), at: ++at }));
    }
    storage.removeItem(APP_PREF_KEYS.chatDrafts);
  }
  migrated = true;
}

function trimStoredDrafts(storage: Storage): void {
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key?.startsWith(STORAGE_PREFIX)) keys.push(key);
  }
  if (keys.length <= MAX_PERSISTED_DRAFTS) return;
  // One unreadable entry must not throw out of the whole trim: it is the only
  // cleaner, so a throw would leave the quota off for good (as the other
  // readers here isolate a malformed entry).
  const storedAt = (key: string): number => {
    try {
      return JSON.parse(storage.getItem(key) ?? "null")?.at ?? 0;
    } catch {
      return 0;
    }
  };
  const oldestFirst = keys.map(key => ({ key, at: storedAt(key) }))
    .sort((a, b) => a.at - b.at);
  for (const { key } of oldestFirst.slice(0, keys.length - MAX_PERSISTED_DRAFTS)) {
    storage.removeItem(key);
    // Notify subscribers if a storage-only parked draft was evicted so a
    // memoized sidebar list drops the row instead of pinning a ghost entry.
    notifyParkedKeyChanged(key.slice(STORAGE_PREFIX.length));
  }
}

/** Write every pending key: a draft this window holds, or the removal of one
 *  it dropped. A key whose write throws stays pending and is retried by the
 *  next save; the other drafts can still fit. Only the changed keys are
 *  written, so two windows editing different drafts never overwrite one
 *  another. No-op without a window. */
function writePendingDrafts(): void {
  if (typeof window === "undefined") return;
  const storage = window.localStorage;
  migrateDrafts(storage);
  const now = Date.now();
  const count = pending.size;
  let index = 0;
  for (const changed of pending) {
    const draft = drafts.get(changed);
    const target = STORAGE_PREFIX + changed;
    try {
      if (draft) {
        // Preserve edit order within a single debounced batch.
        const at = now + index++ / count;
        storage.setItem(target, JSON.stringify({ ...storedFields(draft), at }));
      } else {
        storage.removeItem(target);
      }
      pending.delete(changed);
    } catch {
      // Retry this key on the next save; other drafts can still fit.
    }
  }
  trimStoredDrafts(storage);
}

function schedulePersist(key: string): void {
  if (typeof window === "undefined") return;
  pending.delete(key);
  pending.add(key);
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    try {
      writePendingDrafts();
    } catch {
      // Storage may be full or unavailable. Keep unsaved edits in memory.
    }
  }, 250);
}

/** Cancel the debounced persist and write every pending key to localStorage
 *  synchronously. Used on `pagehide`, where a 250ms timer would never fire.
 *  A key whose write fails stays pending (protected against another
 *  window's deletes) and is retried by the next save. No-op without a window. */
export function flushDrafts(): void {
  if (typeof window === "undefined") return;
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (pending.size === 0) return;
  try {
    writePendingDrafts();
  } catch {
    // Storage may be full or unavailable. Keep unsaved edits in memory.
  }
}

type ParkedDraftsListener = () => void;
const parkedListeners = new Set<ParkedDraftsListener>();
let parkedNotifyQueued = false;

function scheduleParkedNotify(): void {
  if (parkedNotifyQueued) return;
  parkedNotifyQueued = true;
  queueMicrotask(() => {
    parkedNotifyQueued = false;
    for (const listener of [...parkedListeners]) listener();
  });
}

/** Notify parked-draft subscribers when a `parked-new:*` key appears, changes
 *  or disappears. Active `new:<id>:<cwd>` keystrokes never notify — the
 *  sidebar row for them shows parked content only. */
function notifyParkedKeyChanged(key: string): void {
  if (!key.startsWith(PARKED_NEW_SESSION_PREFIX)) return;
  if (parkedListeners.size === 0) return;
  scheduleParkedNotify();
}

let storageListenerInstalled = false;
function installParkedStorageListener(): void {
  if (storageListenerInstalled || typeof window === "undefined") return;
  storageListenerInstalled = true;
  window.addEventListener("storage", (event: StorageEvent) => {
    // One draft per storage key; only parked keys are mirrored (an active
    // `new:<id>:<cwd>` key belongs to the window that is typing into it).
    if (!event.key?.startsWith(STORAGE_PREFIX + PARKED_NEW_SESSION_PREFIX)) return;
    if (event.storageArea && event.storageArea !== window.localStorage) return;
    const key = event.key.slice(STORAGE_PREFIX.length);
    // Unsaved local edits — a delete not yet written included — always win
    // over whatever the other window wrote or removed.
    if (pending.has(key)) return;
    const local = drafts.get(key);
    // The in-memory copy is the only copy when storage cannot represent the
    // draft (files, oversized images): never overwrite or drop it.
    if (local && hasMemoryOnlyData(local)) return;
    if (event.newValue !== null) {
      let remote: ChatDraft | null;
      try {
        remote = readStoredDraft(JSON.parse(event.newValue));
      } catch {
        return; // malformed entry: keep this window's state untouched
      }
      // Not a draft (a primitive, an array, an empty entry): nothing to sync.
      if (!remote) return;
      if (local && persistedProjectionEquals(local, remote)) return;
      drafts.set(key, remote);
    } else {
      // A parked key the other window dropped disappears here too, or this
      // window's next edit of it would resurrect it.
      drafts.delete(key);
    }
    // Mirroring never writes storage back, so two windows cannot ping-pong.
    scheduleParkedNotify();
  });
}

/** Subscribe to parked-draft changes (microtask-debounced). Notifications are
 *  coalesced per microtask; read the current list via
 *  listParkedNewSessionDrafts() inside the listener. Installing the first
 *  listener also watches `storage`: parked keys another window wrote, updated
 *  or deleted are mirrored here — except keys with unsaved local edits or
 *  memory-only data (files, oversized images), whose in-memory copy always
 *  wins. */
export function subscribeParkedDrafts(listener: ParkedDraftsListener): () => void {
  parkedListeners.add(listener);
  installParkedStorageListener();
  return () => {
    parkedListeners.delete(listener);
  };
}

/** Every parked new-session draft this browser can see: the copies this
 *  window holds in memory (edits not yet written included, and the only copy
 *  of files or an oversized image) plus the entries in storage — the ones
 *  other windows wrote — in storage order. A key this window deleted but has
 *  not written yet is not listed. Drafts are cloned; callers cannot mutate
 *  the store. */
export function listParkedNewSessionDrafts(): ParkedNewSessionDraft[] {
  const result: ParkedNewSessionDraft[] = [];
  const listed = new Set<string>();
  for (const [key, draft] of drafts) {
    if (!key.startsWith(PARKED_NEW_SESSION_PREFIX)) continue;
    listed.add(key);
    result.push({ cwd: key.slice(PARKED_NEW_SESSION_PREFIX.length), draft: cloneDraft(draft) });
  }
  if (typeof window === "undefined") return result;
  const storedPrefix = STORAGE_PREFIX + PARKED_NEW_SESSION_PREFIX;
  try {
    const storage = window.localStorage;
    migrateDrafts(storage);
    for (let i = 0; i < storage.length; i++) {
      const storedKey = storage.key(i);
      if (!storedKey?.startsWith(storedPrefix)) continue;
      const key = storedKey.slice(STORAGE_PREFIX.length);
      // Held in memory (listed above, fresher) or a delete not yet written.
      if (listed.has(key) || pending.has(key)) continue;
      // One unreadable entry must not hide the drafts stored after it.
      let parsed: ChatDraft | null = null;
      try {
        parsed = readStoredDraft(JSON.parse(storage.getItem(storedKey) ?? "null"));
      } catch {
        continue;
      }
      if (!parsed) continue;
      listed.add(key);
      result.push({ cwd: key.slice(PARKED_NEW_SESSION_PREFIX.length), draft: cloneDraft(parsed) });
    }
  } catch {
    // Storage unavailable: the drafts read so far are listed.
  }
  return result;
}

export function getDraft(key: string): ChatDraft | null {
  const current = drafts.get(key);
  if (current) return cloneDraft(current);
  if (pending.has(key) || typeof window === "undefined") return null;

  let saved: ChatDraft | null = null;
  try {
    const storage = window.localStorage;
    migrateDrafts(storage);
    saved = readStoredDraft(JSON.parse(storage.getItem(STORAGE_PREFIX + key) ?? "null"));
  } catch {
    // A failed migration leaves the original snapshot readable.
    saved = readStoredDraft(getPrefJson<Record<string, ChatDraft>>(APP_PREF_KEYS.chatDrafts)?.[key]);
  }
  if (!saved) return null;
  drafts.set(key, saved);
  return cloneDraft(saved);
}

export function setDraft(key: string, draft: ChatDraft): void {
  if (isEmptyDraft(draft)) {
    drafts.delete(key);
    notifyParkedKeyChanged(key);
    schedulePersist(key);
    return;
  }
  drafts.set(key, cloneDraft(draft));
  notifyParkedKeyChanged(key);
  schedulePersist(key);
}

export function clearDraft(key: string): void {
  drafts.delete(key);
  notifyParkedKeyChanged(key);
  schedulePersist(key);
}

export function mergeRestoredSubmissionText(submitted: string, current: string): string {
  if (!submitted.trim()) return current;
  if (!current.trim()) return submitted;
  return `${submitted}\n\n${current}`;
}

export function mergeRestoredSubmissionDraft(
  submittedText: string,
  submittedImages: ChatDraftImage[] | undefined,
  currentText: string,
  currentImages: ChatDraftImage[],
  submittedFiles: ChatDraftFile[] | undefined = undefined,
  currentFiles: ChatDraftFile[] | undefined = undefined,
): ChatDraft {
  const images = [...(submittedImages ?? []), ...currentImages]
    .filter(isBase64ImageWithinLimits)
    .slice(0, MAX_ATTACHED_IMAGES)
    .map(({ data, mimeType }) => ({ data, mimeType }));
  const files = [...(submittedFiles ?? []), ...(currentFiles ?? [])]
    .filter((file, index, all) => all.findIndex((other) => other.id === file.id) === index)
    .slice(0, CHAT_ATTACHMENT_MAX_FILES)
    .map((file) => ({ ...file }));

  return {
    value: mergeRestoredSubmissionText(submittedText, currentText),
    images,
    ...(files.length ? { files } : {}),
  };
}

export function restoreDraftSubmission(
  key: string,
  text: string,
  images?: ChatDraftImage[],
  files?: ChatDraftFile[],
): ChatDraft {
  const current = getDraft(key) ?? { value: "", images: [] };
  // A submission that carried attached files comes back as attachments, not as markup.
  const split = splitMessageForComposer(text);
  const restored = mergeRestoredSubmissionDraft(
    split.text,
    images,
    current.value,
    current.images,
    [...(files ?? []), ...split.files],
    current.files,
  );
  setDraft(key, restored);
  return restored;
}

/** True when two drafts carry identical content: the text, the images in
 *  order and the page-lifetime files. Used to tell this page's own parked
 *  snapshot from one another window wrote or changed. */
function draftsEqual(a: ChatDraft, b: ChatDraft): boolean {
  if (a.value !== b.value || a.images.length !== b.images.length) return false;
  const imagesEqual = a.images.every((image, index) =>
    image.data === b.images[index].data && image.mimeType === b.images[index].mimeType);
  if (!imagesEqual) return false;
  const aFiles = a.files ?? [];
  const bFiles = b.files ?? [];
  if (aFiles.length !== bFiles.length) return false;
  return aFiles.every((file, index) => {
    const other = bFiles[index];
    return file.id === other.id && file.name === other.name
      && file.size === other.size && file.text === other.text;
  });
}

/** What one `pagehide` moved out of the mounted composer, for the bfcache
 *  round trip `unparkDraftAfterPageRestore()` undoes — and for nothing else. */
export interface PageHideDraftPark {
  activeKey: string;
  parkedKey: string;
  /** What this page's composer displays. */
  own: ChatDraft;
  /** What the parked slot held right after the park: `own` merged into any
   *  draft another window had left there. */
  parked: ChatDraft;
}

/** Park the mounted composer's draft under its cwd for a close, reload or
 *  bfcache round trip, and describe that park. A blank composer parks nothing,
 *  so a draft another window left in that cwd is never attributed to this page.
 *  An occupied slot keeps the merge `rekeyDraft()` already performs: the whole
 *  text has to sit under `parked-new:<cwd>`, which is what a reload reads. */
export function parkDraftForPageHide(activeKey: string, cwd: string): PageHideDraftPark | null {
  const own = getDraft(activeKey);
  if (!own) return null;
  const parkedKey = parkedNewSessionDraftKey(cwd);
  rekeyDraft(activeKey, parkedKey);
  const parked = getDraft(parkedKey);
  return parked ? { activeKey, parkedKey, own, parked } : null;
}

/** Undo a `parkDraftForPageHide()` after a bfcache restore. Returns the draft
 *  that now sits under the active key — the caller has to show it in the
 *  composer, because a draft no composer displays is overwritten by the next
 *  keystroke — or null when nothing moved.
 *
 *  A parked slot still holding exactly what the park left belongs to this page:
 *  it moves back as one draft (`own` plus whatever the slot already had), the
 *  same single copy a reload restores. A slot another window rewrote or deleted
 *  while this page was frozen belongs to that window now, so it is left where
 *  its sidebar row shows it and this page's own text goes back under its active
 *  key instead — the composer keeps what it displays, nothing is fused twice,
 *  and neither side loses text. */
export function unparkDraftAfterPageRestore(
  park: PageHideDraftPark,
  currentActiveKey: string | null,
): ChatDraft | null {
  if (currentActiveKey !== park.activeKey) return null;
  const active = getDraft(park.activeKey);
  // The key holds a draft this page did not leave there: not ours to replace.
  if (active && !draftsEqual(active, park.own)) return null;
  const parked = getDraft(park.parkedKey);
  if (parked && draftsEqual(parked, park.parked)) {
    clearDraft(park.parkedKey);
    setDraft(park.activeKey, parked);
    return parked;
  }
  if (!active) setDraft(park.activeKey, park.own);
  return park.own;
}

export function rekeyDraft(
  previousKey: string,
  nextKey: string,
  currentDraft?: ChatDraft,
): ChatDraft | null {
  if (previousKey === nextKey) return currentDraft ? cloneDraft(currentDraft) : getDraft(nextKey);

  const storedPrevious = getDraft(previousKey);
  const previous = currentDraft && !isEmptyDraft(currentDraft)
    ? cloneDraft(currentDraft)
    : (storedPrevious ?? (currentDraft ? cloneDraft(currentDraft) : null));
  const next = getDraft(nextKey);
  clearDraft(previousKey);
  if (!previous) return next;

  const merged = next
    ? mergeRestoredSubmissionDraft(next.value, next.images, previous.value, previous.images, next.files, previous.files)
    : previous;
  setDraft(nextKey, merged);
  return cloneDraft(merged);
}
