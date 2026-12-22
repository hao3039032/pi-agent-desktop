import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { defaultAgentDir as getAgentDir } from "../agent-dir";
import { writePrivateFileAtomicSync } from "../atomic-file";
import { getPiWebSettingsPath } from "../artifact-settings";
import { isStoredUsageName, toErrorKind, toErrorSite, toTimestamp } from "./allow-list";
import { errorKindOf } from "./error-value";
import { isTelemetryEnabled, isTestOrCiRun } from "./settings";

/**
 * Error counts and feature counts, kept per local day in
 * `<agentDir>/pi-web/telemetry.json` until the uploader sends a finished day
 * (lib/telemetry/uploader.ts). Nothing is recorded while the switch is off, and
 * turning it off deletes what was waiting.
 *
 * What a day may hold is fixed by lib/telemetry/allow-list.ts: listed counters
 * with numbers, and errors as a listed class at a listed place with a count.
 * No other text is stored, and none is read back: a file is loaded through the
 * same functions that write it (toReportDay), so an edited or older file cannot
 * add any.
 */

/** 2: no message, cause or stack in an error record (this fork). A file of any other version is not read for its days. */
export const TELEMETRY_FILE_VERSION = 2;
export const MAX_USAGE_KEYS_PER_DAY = 300;
export const MAX_USAGE_COUNT = 1_000_000;
export const MAX_ERRORS_PER_DAY = 100;
export const MAX_KEPT_DAYS = 14;

export type TelemetryErrorSource = "server" | "client";

export interface TelemetryErrorRecord {
  source: TelemetryErrorSource;
  /** One of ERROR_KINDS (lib/telemetry/allow-list.ts): the error's class, "Error" for any class that is not listed. */
  kind: string;
  /** One of ERROR_SITES: where it happened, as the app names it. */
  where: string;
  count: number;
  firstAt: string;
  lastAt: string;
}

export interface TelemetryDay {
  usage: Record<string, number>;
  errors: TelemetryErrorRecord[];
}

export interface TelemetryFile {
  version: number;
  installId: string;
  days: Record<string, TelemetryDay>;
}

/** What a caller knows about an error; `toErrorKind` and `toErrorSite` make each a fixed value. */
export interface TelemetryErrorInput {
  source: TelemetryErrorSource;
  kind?: unknown;
  where?: unknown;
}

export function localDayKey(at: Date = new Date()): string {
  const year = at.getFullYear();
  const month = String(at.getMonth() + 1).padStart(2, "0");
  const day = String(at.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function emptyTelemetryFile(installId: string = randomUUID()): TelemetryFile {
  return { version: TELEMETRY_FILE_VERSION, installId, days: {} };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A day as this build keeps it and a report carries it: only listed counters
 * with numbers, only errors of a listed class at a listed place, only the
 * fields a record has. Used for a stored file and for the report alike, so
 * nothing can enter a report that did not pass here.
 */
export function toReportDay(value: unknown): TelemetryDay {
  if (!isRecord(value)) return { usage: {}, errors: [] };
  const usage: Record<string, number> = {};
  if (isRecord(value.usage)) {
    for (const [name, count] of Object.entries(value.usage)) {
      if (!isStoredUsageName(name) || typeof count !== "number" || !Number.isFinite(count) || count <= 0) continue;
      if (!(name in usage) && Object.keys(usage).length >= MAX_USAGE_KEYS_PER_DAY) continue;
      usage[name] = Math.min(Math.floor(count), MAX_USAGE_COUNT);
    }
  }
  const errors = Array.isArray(value.errors)
    ? value.errors.slice(0, MAX_ERRORS_PER_DAY).flatMap((error): TelemetryErrorRecord[] => {
      if (
        !isRecord(error)
        || (error.source !== "server" && error.source !== "client")
        || typeof error.count !== "number"
        || !Number.isFinite(error.count)
        || error.count <= 0
      ) return [];
      return [{
        source: error.source,
        kind: toErrorKind(error.kind),
        where: toErrorSite(error.where),
        count: Math.min(Math.floor(error.count), MAX_USAGE_COUNT),
        firstAt: toTimestamp(error.firstAt),
        lastAt: toTimestamp(error.lastAt),
      }];
    })
    : [];
  return { usage, errors };
}

/**
 * Whatever of a stored file this build keeps. Only a file this build wrote
 * (`version`) is read for its days: one left by an older build kept message
 * lines and stack frames, so its days are dropped. The install id is kept.
 */
export function parseTelemetryFile(raw: unknown): TelemetryFile {
  const installId = isRecord(raw) && typeof raw.installId === "string" && UUID_PATTERN.test(raw.installId)
    ? raw.installId
    : randomUUID();
  const file = emptyTelemetryFile(installId);
  if (!isRecord(raw) || raw.version !== TELEMETRY_FILE_VERSION || !isRecord(raw.days)) return file;
  for (const [day, value] of Object.entries(raw.days)) {
    if (!DAY_PATTERN.test(day) || !isRecord(value)) continue;
    file.days[day] = toReportDay(value);
  }
  return file;
}

function dayOf(file: TelemetryFile, day: string): TelemetryDay {
  let record = file.days[day];
  if (!record) {
    record = { usage: {}, errors: [] };
    file.days[day] = record;
  }
  return record;
}

export function addUsage(file: TelemetryFile, day: string, name: string, count = 1): boolean {
  if (!isStoredUsageName(name) || !Number.isFinite(count) || count <= 0) return false;
  const record = dayOf(file, day);
  if (!(name in record.usage) && Object.keys(record.usage).length >= MAX_USAGE_KEYS_PER_DAY) return false;
  record.usage[name] = Math.min((record.usage[name] ?? 0) + Math.floor(count), MAX_USAGE_COUNT);
  return true;
}

/** Records an error; the same class at the same place only counts up. */
export function addError(
  file: TelemetryFile,
  day: string,
  error: TelemetryErrorInput,
  at: Date = new Date(),
): boolean {
  const record = dayOf(file, day);
  const kind = toErrorKind(error.kind);
  const where = toErrorSite(error.where);
  const existing = record.errors.find((item) => item.source === error.source && item.kind === kind && item.where === where);
  const iso = at.toISOString();
  if (existing) {
    existing.count = Math.min(existing.count + 1, MAX_USAGE_COUNT);
    existing.lastAt = iso;
    return true;
  }
  if (record.errors.length >= MAX_ERRORS_PER_DAY) return false;
  record.errors.push({ source: error.source, kind, where, count: 1, firstAt: iso, lastAt: iso });
  return true;
}

/** Drops days older than the newest `MAX_KEPT_DAYS`, so an offline machine never grows the file. */
export function pruneDays(file: TelemetryFile, keep = MAX_KEPT_DAYS): void {
  const days = Object.keys(file.days).sort();
  for (const day of days.slice(0, Math.max(0, days.length - keep))) delete file.days[day];
}

export function finishedDays(file: TelemetryFile, today: string): string[] {
  return Object.keys(file.days).filter((day) => day < today).sort();
}

// ── Runtime: one store per server process (globalThis survives dev hot reload) ──

interface TelemetryRuntime {
  path: string;
  settingsPath: string;
  file: TelemetryFile | null;
  /** Whether a report file is on disk; nothing creates one until something is recorded. */
  exists: boolean;
  /** The file is there but could not be read this run (busy, locked): nothing is written over it. */
  unreadable: boolean;
  dirty: boolean;
  flushTimer: ReturnType<typeof setTimeout> | null;
  enabledCache: { value: boolean; at: number } | null;
}

const FLUSH_DELAY_MS = 15_000;
const ENABLED_CACHE_MS = 10_000;

type TelemetryGlobal = typeof globalThis & { __piTelemetry?: TelemetryRuntime };

export function getTelemetryPath(agentDir = getAgentDir()): string {
  return join(agentDir, "pi-web", "telemetry.json");
}

function runtime(): TelemetryRuntime {
  const global = globalThis as TelemetryGlobal;
  if (!global.__piTelemetry) {
    global.__piTelemetry = {
      path: getTelemetryPath(),
      settingsPath: getPiWebSettingsPath(),
      file: null,
      exists: false,
      unreadable: false,
      dirty: false,
      flushTimer: null,
      enabledCache: null,
    };
  }
  return global.__piTelemetry;
}

/** For tests: point the store at other files and forget what it holds. */
export function resetTelemetryRuntime(paths?: { path: string; settingsPath: string }): void {
  const state = runtime();
  if (state.flushTimer) clearTimeout(state.flushTimer);
  Object.assign(state, {
    path: paths?.path ?? getTelemetryPath(),
    settingsPath: paths?.settingsPath ?? getPiWebSettingsPath(),
    file: null,
    exists: false,
    unreadable: false,
    dirty: false,
    flushTimer: null,
    enabledCache: null,
  });
}

export function telemetryEnabledNow(): boolean {
  const state = runtime();
  const now = Date.now();
  if (state.enabledCache && now - state.enabledCache.at < ENABLED_CACHE_MS) return state.enabledCache.value;
  const value = isTelemetryEnabled(state.settingsPath);
  state.enabledCache = { value, at: now };
  return value;
}

export function forgetTelemetryEnabledCache(): void {
  runtime().enabledCache = null;
}

export function loadTelemetryFile(): TelemetryFile {
  const state = runtime();
  if (state.file) return state.file;
  let raw: unknown = null;
  let exists = false;
  let unreadable = false;
  try {
    if (existsSync(state.path)) {
      exists = true;
      raw = JSON.parse(readFileSync(state.path, "utf8"));
    }
  } catch (error) {
    // A file that cannot be parsed is not one this build wrote. One that cannot be read at all (busy, locked,
    // no permission) is a file this run knows nothing about: it is left alone, nothing is written over it.
    unreadable = !(error instanceof SyntaxError);
    raw = null;
  }
  const file = parseTelemetryFile(raw);
  state.file = file;
  state.exists = exists;
  state.unreadable = unreadable;
  // A missing file is written once something is recorded. One that is there but does not read back as this build
  // writes it (an older build's, one that cannot be parsed, one that was edited) holds what is no longer kept, so
  // the next flush rewrites it without that. The comparison never throws: a file that cannot even be serialized
  // for it is not a normal one, and is rewritten too.
  state.dirty = false;
  if (exists && !unreadable) {
    try {
      state.dirty = JSON.stringify(file) !== JSON.stringify(raw);
    } catch {
      state.dirty = true;
    }
  }
  return file;
}

export function flushTelemetry(): void {
  const state = runtime();
  if (state.flushTimer) {
    clearTimeout(state.flushTimer);
    state.flushTimer = null;
  }
  if (!state.file || !state.dirty || state.unreadable) return;
  try {
    mkdirSync(dirname(state.path), { recursive: true });
    writePrivateFileAtomicSync(state.path, JSON.stringify(state.file));
    state.dirty = false;
    state.exists = true;
  } catch {
    // Telemetry never breaks the app; the next change tries again.
  }
}

function markDirty(): void {
  const state = runtime();
  state.dirty = true;
  if (state.flushTimer) return;
  state.flushTimer = setTimeout(() => {
    state.flushTimer = null;
    flushTelemetry();
  }, FLUSH_DELAY_MS);
  state.flushTimer.unref?.();
}

/** Counts one use of a listed feature today. A no-op while the switch is off, and for a name that is not listed. */
export function recordUsage(name: string, count = 1): void {
  try {
    if (!isStoredUsageName(name) || !telemetryEnabledNow()) return;
    if (addUsage(loadTelemetryFile(), localDayKey(), name, count)) markDirty();
  } catch {
    // Never let counting break the feature it counts.
  }
}

/** Counts an error of a listed class at a listed place. A no-op while the switch is off; no text is taken from `input`. */
export function recordError(input: TelemetryErrorInput): void {
  try {
    if (!telemetryEnabledNow()) return;
    if (addError(loadTelemetryFile(), localDayKey(), input)) markDirty();
  } catch {
    // Reporting an error must not raise another one.
  }
}

/** Counts a value the app did not catch: its class (lib/telemetry/error-value.ts) and nothing of it. */
export function recordErrorValue(source: TelemetryErrorSource, error: unknown, where?: unknown): void {
  recordError({ source, kind: errorKindOf(error), where });
}

/** The switch was turned off: nothing waiting is ever sent, and a file that held some no longer does. The install id stays. */
export function clearPendingTelemetry(): void {
  const state = runtime();
  const file = loadTelemetryFile();
  if (Object.keys(file.days).length === 0) return;
  file.days = {};
  // Only a file that is there is rewritten; a machine without one gets none.
  state.dirty = state.exists;
  flushTelemetry();
}

/**
 * At server start, before anything is recorded: a report file that is not the
 * one this build would write (an older build's, or one that cannot be parsed)
 * is rewritten now, same install id and no days. A missing file stays missing,
 * and so does one that cannot be read right now. The switch makes no
 * difference: a file from an older build holds what this build no longer
 * keeps, whether or not it would ever be sent, and whether the environment
 * turned telemetry off or not. Only a test run or CI (isTestOrCiRun, judged
 * on its own) leaves the file alone, since those must not touch a real agent
 * directory; even then the file reads back without its days on a machine that
 * is on later (parseTelemetryFile). Never throws.
 */
export function clearTelemetryFromOlderBuilds(): void {
  try {
    if (isTestOrCiRun()) return;
    loadTelemetryFile();
    flushTelemetry();
  } catch {
    // Telemetry never breaks startup.
  }
}

/** For the uploader: removes days the server acknowledged. */
export function removeTelemetryDays(days: string[]): void {
  const file = loadTelemetryFile();
  for (const day of days) delete file.days[day];
  markDirty();
  flushTelemetry();
}
