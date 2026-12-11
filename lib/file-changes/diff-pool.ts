/**
 * Bounded worker_threads pool for file-changes line counting and full diff
 * parsing. Isolates CPU-heavy jsdiff / @pierre/diffs computation and snapshot
 * blob reads from the Next/Node server main thread.
 *
 * Guarantees:
 * - Bounded small worker pool (lazy-spawned, reused, idle-reaped, unref'd when idle).
 * - Strict priority queue: detail requests always preempt visible/latest stats.
 * - Bounded queue: detail may evict the lowest-priority queued stats job; stats
 *   rejects with a retryable `queue-full` error when saturated.
 * - Singleflight deduplication by stable content/version key, with priority
 *   promotion when a higher-priority caller joins a queued job.
 * - Reference-counted AbortSignal cancellation: aborting all waiters of a queued
 *   job removes it before it ever touches a worker.
 * - Hard wall-clock timeout: terminates a wedged worker and rejects with a
 *   retryable `worker-timeout` error so the pool recovers cleanly.
 * - Content-hash + compare-version caches (stats + bounded-char detail) that
 *   verify blob presence without reading bytes and never cache transient errors.
 */
import crypto from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import type { FileDiffMetadata } from "@pierre/diffs";
import { DIFF_COMPARE_VERSION, DIFF_TIMEOUT_MS } from "./diff-core.mjs";
import { hasChangeBlob } from "./store";
import type { ChangeStatsStatus, NetChangeFlag, NetChangeStatus } from "./types";

export const DIFF_PRIORITY_DETAIL = 0;
export const DIFF_PRIORITY_STATS_LATEST = 1;
export const DIFF_PRIORITY_STATS_VISIBLE = 2;

export type DiffPriority =
  | typeof DIFF_PRIORITY_DETAIL
  | typeof DIFF_PRIORITY_STATS_LATEST
  | typeof DIFF_PRIORITY_STATS_VISIBLE;

export type FileChangesPoolErrorCode = "queue-full" | "worker-timeout" | "worker-crashed" | "pool-shutdown";

export class FileChangesPoolError extends Error {
  readonly code: FileChangesPoolErrorCode;
  readonly retryable: boolean;

  constructor(code: FileChangesPoolErrorCode, message: string, retryable = true) {
    super(message);
    this.name = "FileChangesPoolError";
    this.code = code;
    this.retryable = retryable;
  }
}

function makeAbortError(): Error {
  return Object.assign(new Error("The diff request was aborted"), { name: "AbortError" });
}

export interface CapturedStatsRequest {
  agentDir?: string;
  status: NetChangeStatus;
  beforeHash?: string;
  afterHash?: string;
  /** Optional inline text override for in-memory unit tests without a disk store. */
  beforeText?: string | null;
  afterText?: string | null;
  timeoutMs?: number;
}

export interface CapturedStatsResult {
  status: NetChangeStatus;
  statsStatus: ChangeStatsStatus;
  added: number | null;
  removed: number | null;
  flags: NetChangeFlag[];
}

export interface LegacyStatsRequest {
  patch: string;
}

export interface LegacyStatsResult {
  added: number;
  removed: number;
}

export interface CapturedDetailRequest {
  agentDir?: string;
  name: string;
  status: NetChangeStatus;
  mode: "diff" | "snapshot-only";
  beforeHash?: string;
  afterHash?: string;
  beforeText?: string | null;
  afterText?: string | null;
  timeoutMs?: number;
}

export interface CapturedDetailResult {
  status: NetChangeStatus;
  added: number;
  removed: number;
  flags: NetChangeFlag[];
  fileDiff?: FileDiffMetadata;
  beforeText?: string;
  afterText?: string;
}

export interface LegacyDetailRequest {
  patch: string;
  singlePatch: boolean;
}

export interface LegacyDetailResult {
  added: number;
  removed: number;
  fileDiff?: FileDiffMetadata;
}

export interface DiffPoolOptions {
  maxWorkers?: number;
  maxQueueSize?: number;
  statsTimeoutMs?: number;
  detailTimeoutMs?: number;
  idleTimeoutMs?: number;
  statsCacheLimit?: number;
  detailCacheLimit?: number;
  detailCacheChars?: number;
  workerPath?: string;
  /** Optional blob existence check override (defaults to fs.existsSync via store). */
  hasBlob?: (hash: string, agentDir?: string) => boolean;
}

export interface DiffPoolDiagnostics {
  activeWorkers: number;
  busyWorkers: number;
  queuedCount: number;
  inflightCount: number;
  statsCacheSize: number;
  detailCacheSize: number;
  cancelledQueuedCount: number;
  completedCount: number;
}

interface Waiter<T> {
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface PoolJob<T = unknown> {
  id: number;
  key: string | null;
  priority: DiffPriority;
  seq: number;
  timeoutMs: number;
  payload: Record<string, unknown>;
  state: "queued" | "running" | "settled";
  waiters: Set<Waiter<T>>;
  onResult?: (value: T) => void;
}

interface WorkerSlot {
  worker: Worker;
  busyJob: PoolJob | null;
  jobTimer: ReturnType<typeof setTimeout> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  terminating: boolean;
}

/**
 * Resolves `lib/file-changes/diff-worker.mjs` across Next dev, webpack
 * standalone, Tauri packaged server, Windows, and node:test/jiti.
 * Uses a runtime path (never a static `new URL(..., import.meta.url)` inside
 * `new Worker(...)`) so Webpack does not try to re-bundle the worker.
 */
export function resolveDiffWorkerPath(): string {
  const file = "diff-worker.mjs";
  const candidates = [
    join(process.cwd(), "lib", "file-changes", file),
    join(process.cwd(), "resources", "server", "lib", "file-changes", file),
  ];
  try {
    const relative = fileURLToPath(new URL("./diff-worker.mjs", import.meta.url));
    if (!candidates.includes(relative)) candidates.push(relative);
  } catch {
    // Bundled server chunks may not map import.meta.url back to source files.
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`file-changes diff worker not found: ${file} (looked at ${candidates.join(", ")})`);
}

function hashTextKey(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function capturedStatsCacheKey(req: CapturedStatsRequest): string | null {
  if (req.beforeText !== undefined || req.afterText !== undefined) return null;
  if (!req.agentDir) return null;
  if (!req.beforeHash && !req.afterHash) return null;
  return JSON.stringify([
    "cs",
    DIFF_COMPARE_VERSION,
    req.agentDir,
    req.status,
    req.beforeHash ?? "",
    req.afterHash ?? "",
  ]);
}

function capturedDetailCacheKey(req: CapturedDetailRequest): string | null {
  if (req.beforeText !== undefined || req.afterText !== undefined) return null;
  if (!req.agentDir) return null;
  if (!req.beforeHash && !req.afterHash) return null;
  return JSON.stringify([
    "cd",
    DIFF_COMPARE_VERSION,
    req.agentDir,
    req.mode,
    req.name,
    req.status,
    req.beforeHash ?? "",
    req.afterHash ?? "",
  ]);
}

function estimateDetailChars(result: CapturedDetailResult | LegacyDetailResult): number {
  let chars = 0;
  if ("beforeText" in result && result.beforeText) chars += result.beforeText.length;
  if ("afterText" in result && result.afterText) chars += result.afterText.length;
  if (result.fileDiff) {
    chars += (result.fileDiff.additionCharacterCount ?? 0) + (result.fileDiff.deletionCharacterCount ?? 0);
  }
  return chars;
}

export class FileChangesDiffPool {
  private readonly maxWorkers: number;
  private readonly maxQueueSize: number;
  private readonly statsTimeoutMs: number;
  private readonly detailTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly statsCacheLimit: number;
  private readonly detailCacheLimit: number;
  private readonly detailCacheChars: number;
  private readonly customWorkerPath?: string;
  private readonly checkBlob: (hash: string, agentDir?: string) => boolean;

  private readonly workers = new Set<WorkerSlot>();
  private readonly queue: PoolJob[] = [];
  private readonly inflight = new Map<string, PoolJob>();
  private readonly statsCache = new Map<string, { value: CapturedStatsResult | LegacyStatsResult; hashes: string[]; agentDir?: string }>();
  private readonly detailCache = new Map<string, { value: CapturedDetailResult | LegacyDetailResult; chars: number; hashes: string[]; agentDir?: string }>();
  private detailCachedChars = 0;
  private nextJobId = 1;
  private nextSeq = 1;
  private cancelledQueuedCount = 0;
  private completedCount = 0;
  private disposed = false;

  constructor(options: DiffPoolOptions = {}) {
    this.maxWorkers = Math.max(1, options.maxWorkers ?? 2);
    this.maxQueueSize = Math.max(1, options.maxQueueSize ?? 64);
    this.statsTimeoutMs = Math.max(50, options.statsTimeoutMs ?? 2_500);
    this.detailTimeoutMs = Math.max(50, options.detailTimeoutMs ?? 5_000);
    this.idleTimeoutMs = Math.max(100, options.idleTimeoutMs ?? 60_000);
    this.statsCacheLimit = Math.max(1, options.statsCacheLimit ?? 2_000);
    this.detailCacheLimit = Math.max(1, options.detailCacheLimit ?? 64);
    this.detailCacheChars = Math.max(1024, options.detailCacheChars ?? 8 * 1024 * 1024);
    this.customWorkerPath = options.workerPath;
    this.checkBlob = options.hasBlob ?? ((hash, agentDir) => hasChangeBlob(hash, agentDir));
  }

  private hashesStillPresent(hashes: string[], agentDir?: string): boolean {
    if (hashes.length === 0) return true;
    for (const hash of hashes) {
      if (!this.checkBlob(hash, agentDir)) return false;
    }
    return true;
  }

  private getStatsCached<T extends CapturedStatsResult | LegacyStatsResult>(key: string | null): T | undefined {
    if (!key) return undefined;
    const hit = this.statsCache.get(key);
    if (!hit) return undefined;
    if (!this.hashesStillPresent(hit.hashes, hit.agentDir)) {
      this.statsCache.delete(key);
      return undefined;
    }
    // LRU touch
    this.statsCache.delete(key);
    this.statsCache.set(key, hit);
    return hit.value as T;
  }

  private setStatsCached(key: string | null, value: CapturedStatsResult | LegacyStatsResult, hashes: string[], agentDir?: string): void {
    if (!key) return;
    this.statsCache.delete(key);
    this.statsCache.set(key, { value, hashes, agentDir });
    while (this.statsCache.size > this.statsCacheLimit) {
      const oldest = this.statsCache.keys().next().value as string | undefined;
      if (!oldest) break;
      this.statsCache.delete(oldest);
    }
  }

  private getDetailCached<T extends CapturedDetailResult | LegacyDetailResult>(key: string | null): T | undefined {
    if (!key) return undefined;
    const hit = this.detailCache.get(key);
    if (!hit) return undefined;
    if (!this.hashesStillPresent(hit.hashes, hit.agentDir)) {
      this.detailCachedChars -= hit.chars;
      this.detailCache.delete(key);
      return undefined;
    }
    this.detailCache.delete(key);
    this.detailCache.set(key, hit);
    return hit.value as T;
  }

  private setDetailCached(key: string | null, value: CapturedDetailResult | LegacyDetailResult, hashes: string[], agentDir?: string): void {
    if (!key) return;
    const chars = estimateDetailChars(value);
    if (chars > this.detailCacheChars) return;
    const prev = this.detailCache.get(key);
    if (prev) {
      this.detailCachedChars -= prev.chars;
      this.detailCache.delete(key);
    }
    this.detailCache.set(key, { value, chars, hashes, agentDir });
    this.detailCachedChars += chars;
    while (this.detailCache.size > this.detailCacheLimit || this.detailCachedChars > this.detailCacheChars) {
      const oldest = this.detailCache.keys().next().value as string | undefined;
      if (!oldest) break;
      const entry = this.detailCache.get(oldest);
      if (entry) this.detailCachedChars -= entry.chars;
      this.detailCache.delete(oldest);
    }
  }

  computeCapturedStats(
    req: CapturedStatsRequest,
    options: { priority?: DiffPriority; signal?: AbortSignal } = {},
  ): Promise<CapturedStatsResult> {
    if (options.signal?.aborted) return Promise.reject(makeAbortError());
    const cacheKey = capturedStatsCacheKey(req);
    const cached = this.getStatsCached<CapturedStatsResult>(cacheKey);
    if (cached) return Promise.resolve({ ...cached, flags: [...cached.flags] });

    const priority = options.priority ?? DIFF_PRIORITY_STATS_LATEST;
    const hashes = [req.beforeHash, req.afterHash].filter((hash): hash is string => Boolean(hash));
    return this.enqueue<CapturedStatsResult>({
      key: cacheKey,
      priority,
      timeoutMs: this.statsTimeoutMs,
      signal: options.signal,
      payload: {
        type: "stats-captured",
        agentDir: req.agentDir,
        status: req.status,
        beforeHash: req.beforeHash,
        afterHash: req.afterHash,
        beforeText: req.beforeText,
        afterText: req.afterText,
        timeoutMs: req.timeoutMs ?? DIFF_TIMEOUT_MS,
      },
      onResult: (result) => {
        if (!result.flags.includes("snapshot-expired") && !result.flags.includes("diff-deferred")) {
          this.setStatsCached(cacheKey, result, hashes, req.agentDir);
        }
      },
    });
  }

  computeLegacyStats(
    req: LegacyStatsRequest,
    options: { priority?: DiffPriority; signal?: AbortSignal } = {},
  ): Promise<LegacyStatsResult> {
    if (options.signal?.aborted) return Promise.reject(makeAbortError());
    const cacheKey = JSON.stringify(["ls", DIFF_COMPARE_VERSION, hashTextKey(req.patch)]);
    const cached = this.getStatsCached<LegacyStatsResult>(cacheKey);
    if (cached) return Promise.resolve({ ...cached });

    return this.enqueue<LegacyStatsResult>({
      key: cacheKey,
      priority: options.priority ?? DIFF_PRIORITY_STATS_LATEST,
      timeoutMs: this.statsTimeoutMs,
      signal: options.signal,
      payload: {
        type: "stats-legacy",
        patch: req.patch,
      },
      onResult: (result) => {
        this.setStatsCached(cacheKey, result, []);
      },
    });
  }

  computeCapturedDetail(
    req: CapturedDetailRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<CapturedDetailResult> {
    if (options.signal?.aborted) return Promise.reject(makeAbortError());
    const cacheKey = capturedDetailCacheKey(req);
    const cached = this.getDetailCached<CapturedDetailResult>(cacheKey);
    if (cached) return Promise.resolve({ ...cached, flags: [...cached.flags] });

    const hashes = [req.beforeHash, req.afterHash].filter((hash): hash is string => Boolean(hash));
    const statsKey = req.mode === "diff"
      ? capturedStatsCacheKey({
        agentDir: req.agentDir,
        status: req.status,
        beforeHash: req.beforeHash,
        afterHash: req.afterHash,
        beforeText: req.beforeText,
        afterText: req.afterText,
      })
      : null;

    return this.enqueue<CapturedDetailResult>({
      key: cacheKey,
      priority: DIFF_PRIORITY_DETAIL,
      timeoutMs: this.detailTimeoutMs,
      signal: options.signal,
      payload: {
        type: "detail-captured",
        agentDir: req.agentDir,
        name: req.name,
        status: req.status,
        mode: req.mode,
        beforeHash: req.beforeHash,
        afterHash: req.afterHash,
        beforeText: req.beforeText,
        afterText: req.afterText,
        timeoutMs: req.timeoutMs ?? DIFF_TIMEOUT_MS,
      },
      onResult: (result) => {
        if (!result.flags.includes("snapshot-expired") && !result.flags.includes("diff-deferred")) {
          this.setDetailCached(cacheKey, result, hashes, req.agentDir);
          if (statsKey) {
            const isUnavailable = result.status === "unavailable" || result.flags.includes("diff-too-complex");
            this.setStatsCached(
              statsKey,
              {
                status: result.status,
                statsStatus: isUnavailable ? "unavailable" : "ready",
                added: isUnavailable ? null : result.added,
                removed: isUnavailable ? null : result.removed,
                flags: [...result.flags],
              },
              hashes,
              req.agentDir,
            );
          }
        }
      },
    });
  }

  computeLegacyDetail(
    req: LegacyDetailRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<LegacyDetailResult> {
    if (options.signal?.aborted) return Promise.reject(makeAbortError());
    const patchHash = hashTextKey(req.patch);
    const cacheKey = JSON.stringify(["ld", DIFF_COMPARE_VERSION, req.singlePatch ? 1 : 0, patchHash]);
    const cached = this.getDetailCached<LegacyDetailResult>(cacheKey);
    if (cached) return Promise.resolve({ ...cached });

    const statsKey = JSON.stringify(["ls", DIFF_COMPARE_VERSION, patchHash]);
    return this.enqueue<LegacyDetailResult>({
      key: cacheKey,
      priority: DIFF_PRIORITY_DETAIL,
      timeoutMs: this.detailTimeoutMs,
      signal: options.signal,
      payload: {
        type: "detail-legacy",
        patch: req.patch,
        singlePatch: req.singlePatch,
      },
      onResult: (result) => {
        this.setDetailCached(cacheKey, result, []);
        this.setStatsCached(statsKey, { added: result.added, removed: result.removed }, []);
      },
    });
  }

  private enqueue<T>(spec: {
    key: string | null;
    priority: DiffPriority;
    timeoutMs: number;
    signal?: AbortSignal;
    payload: Record<string, unknown>;
    onResult?: (value: T) => void;
  }): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new FileChangesPoolError("pool-shutdown", "Diff worker pool has been shut down", false));
    }
    if (spec.signal?.aborted) return Promise.reject(makeAbortError());

    const existing = spec.key ? (this.inflight.get(spec.key) as PoolJob<T> | undefined) : undefined;
    if (existing && existing.state !== "settled") {
      if (existing.state === "queued" && spec.priority < existing.priority) {
        existing.priority = spec.priority;
        this.sortQueue();
      }
      return this.attachWaiter(existing, spec.signal);
    }

    if (this.queue.length >= this.maxQueueSize) {
      if (spec.priority === DIFF_PRIORITY_DETAIL) {
        const victimIndex = this.findEvictableStatsIndex();
        if (victimIndex === -1) {
          return Promise.reject(new FileChangesPoolError("queue-full", "Diff worker queue is full", true));
        }
        const [victim] = this.queue.splice(victimIndex, 1);
        this.settleJobError(victim, new FileChangesPoolError("queue-full", "Evicted by higher-priority diff detail request", true));
      } else {
        return Promise.reject(new FileChangesPoolError("queue-full", "Diff worker queue is full", true));
      }
    }

    const job: PoolJob<T> = {
      id: this.nextJobId++,
      key: spec.key,
      priority: spec.priority,
      seq: this.nextSeq++,
      timeoutMs: spec.timeoutMs,
      payload: spec.payload,
      state: "queued",
      waiters: new Set(),
      onResult: spec.onResult,
    };

    const promise = this.attachWaiter(job, spec.signal);
    if (spec.key) this.inflight.set(spec.key, job as PoolJob);
    this.queue.push(job as PoolJob);
    this.sortQueue();
    this.drain();
    return promise;
  }

  private attachWaiter<T>(job: PoolJob<T>, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const waiter: Waiter<T> = { resolve, reject, signal };
      if (signal) {
        const onAbort = () => {
          this.removeWaiter(job, waiter);
          reject(makeAbortError());
        };
        waiter.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      job.waiters.add(waiter);
    });
  }

  private removeWaiter<T>(job: PoolJob<T>, waiter: Waiter<T>): void {
    if (!job.waiters.delete(waiter)) return;
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
    }
    if (job.waiters.size === 0 && job.state === "queued") {
      const index = this.queue.indexOf(job as PoolJob);
      if (index !== -1) this.queue.splice(index, 1);
      if (job.key && this.inflight.get(job.key) === (job as PoolJob)) {
        this.inflight.delete(job.key);
      }
      job.state = "settled";
      this.cancelledQueuedCount += 1;
    }
  }

  private findEvictableStatsIndex(): number {
    let bestIndex = -1;
    let worstPriority = DIFF_PRIORITY_DETAIL;
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const candidate = this.queue[i];
      if (candidate.priority > worstPriority) {
        worstPriority = candidate.priority;
        bestIndex = i;
      }
    }
    return bestIndex;
  }

  private sortQueue(): void {
    this.queue.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
  }

  private drain(): void {
    if (this.disposed) return;
    while (this.queue.length > 0) {
      let slot = this.findIdleWorker();
      if (!slot && this.workers.size < this.maxWorkers) {
        try {
          slot = this.spawnWorker();
        } catch (error) {
          const failure = new FileChangesPoolError(
            "worker-crashed",
            error instanceof Error ? error.message : String(error),
            true,
          );
          if (this.workers.size === 0) {
            // No live worker can drain queued work: settle everything cleanly so
            // no job or inflight key is ever orphaned.
            while (this.queue.length > 0) {
              const orphaned = this.queue.shift()!;
              this.settleJobError(orphaned, failure);
            }
          }
          return;
        }
      }
      if (!slot) return;
      const nextJob = this.queue.shift();
      if (!nextJob) return;
      this.dispatch(slot, nextJob);
    }
  }

  private findIdleWorker(): WorkerSlot | undefined {
    for (const slot of this.workers) {
      if (!slot.terminating && slot.busyJob === null) return slot;
    }
    return undefined;
  }

  private spawnWorker(): WorkerSlot {
    const workerPath = this.customWorkerPath ?? resolveDiffWorkerPath();
    if (!existsSync(workerPath)) {
      throw new Error(`file-changes diff worker not found: ${workerPath}`);
    }
    // diff-worker.mjs is plain ESM with no flag requirements; clearing execArgv
    // prevents inheriting parent flags such as `--input-type=module` that Node
    // rejects for file-backed workers.
    const worker = new Worker(pathToFileURL(workerPath), { execArgv: [] });
    const slot: WorkerSlot = {
      worker,
      busyJob: null,
      jobTimer: null,
      idleTimer: null,
      terminating: false,
    };
    this.workers.add(slot);

    worker.on("message", (msg: { id?: number; ok?: boolean; result?: unknown; error?: string }) => {
      const job = slot.busyJob;
      if (!job || msg?.id !== job.id) return;
      this.clearSlotJobTimer(slot);
      slot.busyJob = null;
      if (msg.ok) {
        this.completedCount += 1;
        this.settleJobSuccess(job, msg.result);
      } else {
        this.settleJobError(job, new FileChangesPoolError("worker-crashed", msg.error ?? "Worker task failed", true));
      }
      this.markSlotIdle(slot);
      this.drain();
    });

    worker.on("error", (error) => {
      this.handleWorkerFailure(slot, new FileChangesPoolError("worker-crashed", error instanceof Error ? error.message : String(error), true));
    });

    worker.on("exit", (code) => {
      this.clearSlotJobTimer(slot);
      this.clearSlotIdleTimer(slot);
      if (slot.terminating) {
        this.workers.delete(slot);
        this.drain();
        return;
      }
      this.handleWorkerFailure(slot, new FileChangesPoolError("worker-crashed", `Diff worker exited unexpectedly (${code})`, true));
    });

    return slot;
  }

  private dispatch(slot: WorkerSlot, job: PoolJob): void {
    this.clearSlotIdleTimer(slot);
    slot.busyJob = job;
    job.state = "running";
    slot.worker.ref();

    slot.jobTimer = setTimeout(() => {
      if (slot.busyJob !== job) return;
      this.terminateSlot(slot, new FileChangesPoolError("worker-timeout", `Diff worker timed out after ${job.timeoutMs}ms`, true));
    }, job.timeoutMs);
    slot.jobTimer.unref?.();

    try {
      slot.worker.postMessage({ id: job.id, ...job.payload });
    } catch (error) {
      this.clearSlotJobTimer(slot);
      slot.busyJob = null;
      this.settleJobError(
        job,
        new FileChangesPoolError("worker-crashed", error instanceof Error ? error.message : String(error), true),
      );
      this.markSlotIdle(slot);
    }
  }

  private markSlotIdle(slot: WorkerSlot): void {
    if (slot.terminating || slot.busyJob !== null) return;
    slot.worker.unref();
    this.clearSlotIdleTimer(slot);
    slot.idleTimer = setTimeout(() => {
      if (slot.busyJob !== null || slot.terminating) return;
      slot.terminating = true;
      void slot.worker.terminate().catch(() => {}).finally(() => {
        this.workers.delete(slot);
        this.drain();
      });
    }, this.idleTimeoutMs);
    slot.idleTimer.unref?.();
  }

  private clearSlotJobTimer(slot: WorkerSlot): void {
    if (slot.jobTimer) {
      clearTimeout(slot.jobTimer);
      slot.jobTimer = null;
    }
  }

  private clearSlotIdleTimer(slot: WorkerSlot): void {
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
    }
  }

  private terminateSlot(slot: WorkerSlot, error: Error): void {
    if (slot.terminating) return;
    slot.terminating = true;
    this.clearSlotJobTimer(slot);
    this.clearSlotIdleTimer(slot);
    const job = slot.busyJob;
    slot.busyJob = null;
    if (job) this.settleJobError(job, error);
    // Keep `slot` in `this.workers` until physical termination completes so a
    // replacement worker never overlaps an exiting one beyond `maxWorkers`.
    void slot.worker.terminate().catch(() => {}).finally(() => {
      this.workers.delete(slot);
      this.drain();
    });
  }

  private handleWorkerFailure(slot: WorkerSlot, error: Error): void {
    if (slot.terminating) return;
    slot.terminating = true;
    this.clearSlotJobTimer(slot);
    this.clearSlotIdleTimer(slot);
    const job = slot.busyJob;
    slot.busyJob = null;
    if (job) this.settleJobError(job, error);
    void slot.worker.terminate().catch(() => {}).finally(() => {
      this.workers.delete(slot);
      this.drain();
    });
  }

  private settleJobSuccess<T>(job: PoolJob<T>, value: T): void {
    if (job.state === "settled") return;
    job.state = "settled";
    if (job.key && this.inflight.get(job.key) === (job as PoolJob)) {
      this.inflight.delete(job.key);
    }
    try {
      job.onResult?.(value);
    } catch {
      // Cache write errors must never fail the caller.
    }
    for (const waiter of [...job.waiters]) {
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
      waiter.resolve(value);
    }
    job.waiters.clear();
  }

  private settleJobError(job: PoolJob, error: Error): void {
    if (job.state === "settled") return;
    job.state = "settled";
    if (job.key && this.inflight.get(job.key) === job) {
      this.inflight.delete(job.key);
    }
    for (const waiter of [...job.waiters]) {
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
      waiter.reject(error);
    }
    job.waiters.clear();
  }

  clearCaches(): void {
    this.statsCache.clear();
    this.detailCache.clear();
    this.detailCachedChars = 0;
  }

  getDiagnostics(): DiffPoolDiagnostics {
    let busyWorkers = 0;
    for (const slot of this.workers) {
      if (slot.busyJob !== null) busyWorkers += 1;
    }
    return {
      activeWorkers: this.workers.size,
      busyWorkers,
      queuedCount: this.queue.length,
      inflightCount: this.inflight.size,
      statsCacheSize: this.statsCache.size,
      detailCacheSize: this.detailCache.size,
      cancelledQueuedCount: this.cancelledQueuedCount,
      completedCount: this.completedCount,
    };
  }

  async shutdown(): Promise<void> {
    this.disposed = true;
    const shutdownError = new FileChangesPoolError("pool-shutdown", "Diff worker pool has been shut down", false);
    while (this.queue.length > 0) {
      const job = this.queue.shift()!;
      this.settleJobError(job, shutdownError);
    }
    const terminations: Promise<number>[] = [];
    for (const slot of [...this.workers]) {
      slot.terminating = true;
      this.clearSlotJobTimer(slot);
      this.clearSlotIdleTimer(slot);
      const job = slot.busyJob;
      slot.busyJob = null;
      if (job) this.settleJobError(job, shutdownError);
      terminations.push(slot.worker.terminate());
    }
    this.workers.clear();
    this.inflight.clear();
    this.clearCaches();
    await Promise.allSettled(terminations);
  }
}

const POOL_KEY = Symbol.for("pi-web:file-changes-diff-pool");

export function getFileChangesDiffPool(): FileChangesDiffPool {
  const g = globalThis as unknown as Record<symbol, FileChangesDiffPool | undefined>;
  if (!g[POOL_KEY]) {
    g[POOL_KEY] = new FileChangesDiffPool();
  }
  return g[POOL_KEY]!;
}

export function createFileChangesDiffPool(options: DiffPoolOptions = {}): FileChangesDiffPool {
  return new FileChangesDiffPool(options);
}

export async function shutdownFileChangesDiffPoolForTests(): Promise<void> {
  const g = globalThis as unknown as Record<symbol, FileChangesDiffPool | undefined>;
  const pool = g[POOL_KEY];
  delete g[POOL_KEY];
  if (pool) await pool.shutdown();
}
