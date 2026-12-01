import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import type { SqlDatabase } from './database.js';
import type { LiveHub } from './live.js';
import type { ObjectStorage } from './object-storage.js';
import { OwnerScheduleClock } from './owner-schedule-clock.js';
import { finishLiveClose } from './shutdown.js';
import {
  DOCUMENT_PREVIEW_MIME_TYPES,
  isPreviewableMimeType,
  PREVIEW_DEFAULT_TIMEOUT_MS,
  PREVIEW_MAX_CONCURRENCY,
  PREVIEW_MAX_QUEUED_JOBS,
  PREVIEW_WORKER_MAX_QUEUE,
  PREVIEW_WORKER_MAX_QUEUED_BYTES,
  PREVIEW_WORKER_SCRIPT,
  RASTER_PREVIEW_MIME_TYPES,
  rgbaToThumbHash,
  sanitizeSvgForPreview,
} from './object-preview-script.js';

export { isPreviewableMimeType, rgbaToThumbHash, sanitizeSvgForPreview };

const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const BOUNDARY_PROBE_TIMEOUT_MS = 2_000;
const DEFAULT_RETRY_BASE_MS = 1_000;
const DEFAULT_RETRY_MAX_MS = 30_000;
const PREVIEWABLE_MIME_LIST = [...RASTER_PREVIEW_MIME_TYPES, ...DOCUMENT_PREVIEW_MIME_TYPES];
// Node's child_process injects NODE_V8_COVERAGE even when `env: {}` is passed;
// clear the environment explicitly inside the boundary before launching Node.
const CLEAR_ENV_PREFIX = ['/usr/bin/env', '-i'] as const;

export interface PreviewExecutionBoundary {
  readonly kind: 'unshare' | 'bwrap' | 'sandbox-exec';
  readonly command: string;
  readonly prefixArgs: readonly string[];
}

export interface ObjectPreviewInput {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly title: string;
}

export interface ObjectPreviewResult {
  readonly width: number;
  readonly height: number;
  readonly thumbhash: string;
  readonly preview?: {
    readonly bytes: Uint8Array;
    readonly mimeType: 'image/webp';
  };
}

let cachedBoundary: PreviewExecutionBoundary | null | undefined;
let warnedMissingBoundary = false;

function boundaryCandidates(): readonly PreviewExecutionBoundary[] {
  if (process.platform === 'linux') {
    return [
      { kind: 'unshare', command: 'unshare', prefixArgs: ['--user', '--net', '--'] },
      {
        kind: 'bwrap',
        command: 'bwrap',
        prefixArgs: ['--unshare-net', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--die-with-parent', '--'],
      },
    ];
  }
  if (process.platform === 'darwin') {
    return [
      {
        kind: 'sandbox-exec',
        command: 'sandbox-exec',
        prefixArgs: ['-p', '(version 1)(allow default)(deny network*)', '--'],
      },
    ];
  }
  return [];
}

/**
 * Probe and cache a verified OS network-denied execution boundary for preview
 * decoding. Returns `null` when none works so decoding fails closed instead of
 * inheriting the server process's network permissions.
 */
export function detectNetworkDeniedBoundary(
  bypassCache = false,
): PreviewExecutionBoundary | null {
  if (!bypassCache && cachedBoundary !== undefined) return cachedBoundary;
  for (const candidate of boundaryCandidates()) {
    const probe = spawnSync(
      candidate.command,
      [...candidate.prefixArgs, ...CLEAR_ENV_PREFIX, process.execPath, '--version'],
      {
        env: {},
        stdio: 'ignore',
        timeout: BOUNDARY_PROBE_TIMEOUT_MS,
      },
    );
    if (!probe.error && probe.status === 0) {
      if (!bypassCache) cachedBoundary = candidate;
      return candidate;
    }
  }
  if (!bypassCache) cachedBoundary = null;
  return null;
}

/** Build the exact command and argv used to run a script inside the network-denied boundary. */
export function buildPreviewBoundaryCommand(
  boundary: PreviewExecutionBoundary,
  script: string,
  extraArgs: readonly string[] = [],
): { command: string; args: string[] } {
  return {
    command: boundary.command,
    args: [
      ...boundary.prefixArgs,
      ...CLEAR_ENV_PREFIX,
      process.execPath,
      '--input-type=module',
      '--eval',
      script,
      ...extraArgs,
    ],
  };
}

type ObjectPreviewOutcome =
  | { readonly status: 'ok'; readonly result: ObjectPreviewResult }
  | { readonly status: 'invalid-input'; readonly error: string }
  | {
      readonly status: 'retryable';
      readonly reason:
        | 'timeout'
        | 'spawn-error'
        | 'queue-full'
        | 'boundary-unavailable'
        | 'closed'
        | 'worker-exit';
    };

interface QueuedTask {
  readonly input: ObjectPreviewInput;
  readonly resolve: (value: ObjectPreviewOutcome) => void;
}

export interface ObjectPreviewWorkerOptions {
  readonly concurrency?: number;
  readonly timeoutMs?: number;
  readonly maxQueueSize?: number;
  readonly maxQueuedBytes?: number;
  readonly boundary?: PreviewExecutionBoundary | null;
}

/**
 * Bounded pool of isolated, empty-env, OS-network-denied child processes for
 * raster and document preview + ThumbHash generation.
 */
export class ObjectPreviewWorker {
  readonly #maxConcurrency: number;
  readonly #timeoutMs: number;
  readonly #maxQueueSize: number;
  readonly #maxQueuedBytes: number;
  readonly #boundaryOverride?: PreviewExecutionBoundary | null;
  readonly #queue: QueuedTask[] = [];
  readonly #activeChildren = new Set<ChildProcess>();
  #queuedBytes = 0;
  #running = 0;
  #closed = false;

  constructor(options: ObjectPreviewWorkerOptions = {}) {
    this.#maxConcurrency = Math.min(
      PREVIEW_MAX_CONCURRENCY,
      Math.max(1, options.concurrency ?? PREVIEW_MAX_CONCURRENCY),
    );
    this.#timeoutMs = Math.max(1, options.timeoutMs ?? PREVIEW_DEFAULT_TIMEOUT_MS);
    this.#maxQueueSize = Math.max(0, options.maxQueueSize ?? PREVIEW_WORKER_MAX_QUEUE);
    this.#maxQueuedBytes = Math.max(0, options.maxQueuedBytes ?? PREVIEW_WORKER_MAX_QUEUED_BYTES);
    if ('boundary' in options) {
      this.#boundaryOverride = options.boundary;
    }
  }

  #resolveBoundary(): PreviewExecutionBoundary | null {
    if (this.#boundaryOverride !== undefined) return this.#boundaryOverride;
    const detected = detectNetworkDeniedBoundary();
    if (!detected && !warnedMissingBoundary) {
      warnedMissingBoundary = true;
      console.warn(
        '[object-preview] OS network-denied execution boundary unavailable; preview decoding disabled (fail-closed)',
      );
    }
    return detected;
  }

  async generate(input: ObjectPreviewInput): Promise<ObjectPreviewResult | null> {
    const outcome = await this.generateOutcome(input);
    return outcome.status === 'ok' ? outcome.result : null;
  }

  /**
   * Decode a preview and distinguish terminal invalid-input errors from
   * retryable operational failures (timeout, spawn error, queue pressure,
   * unavailable boundary, or unexpected worker exit).
   */
  generateOutcome(input: ObjectPreviewInput): Promise<ObjectPreviewOutcome> {
    if (this.#closed) {
      return Promise.resolve({ status: 'retryable', reason: 'closed' });
    }
    if (!isPreviewableMimeType(input.mimeType) || !input.bytes.byteLength) {
      return Promise.resolve({ status: 'invalid-input', error: 'unsupported or empty preview input' });
    }
    if (!this.#resolveBoundary()) {
      return Promise.resolve({ status: 'retryable', reason: 'boundary-unavailable' });
    }
    if (
      this.#running >= this.#maxConcurrency &&
      (this.#queue.length >= this.#maxQueueSize ||
        this.#queuedBytes + input.bytes.byteLength > this.#maxQueuedBytes)
    ) {
      return Promise.resolve({ status: 'retryable', reason: 'queue-full' });
    }
    return new Promise((resolve) => {
      this.#queue.push({ input, resolve });
      this.#queuedBytes += input.bytes.byteLength;
      this.#pump();
    });
  }

  #pump(): void {
    while (!this.#closed && this.#running < this.#maxConcurrency && this.#queue.length > 0) {
      const task = this.#queue.shift()!;
      this.#queuedBytes = Math.max(0, this.#queuedBytes - task.input.bytes.byteLength);
      this.#running += 1;
      void this.#runTask(task).finally(() => {
        this.#running -= 1;
        this.#pump();
      });
    }
  }

  async #runTask(task: QueuedTask): Promise<void> {
    if (this.#closed) {
      task.resolve({ status: 'retryable', reason: 'closed' });
      return;
    }
    const boundary = this.#resolveBoundary();
    if (!boundary) {
      task.resolve({ status: 'retryable', reason: 'boundary-unavailable' });
      return;
    }
    const { command, args } = buildPreviewBoundaryCommand(boundary, PREVIEW_WORKER_SCRIPT, [
      import.meta.url,
    ]);
    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        env: {},
        stdio: ['pipe', 'pipe', 'ignore'],
      });
    } catch {
      task.resolve({ status: 'retryable', reason: 'spawn-error' });
      return;
    }
    this.#activeChildren.add(child);

    let settled = false;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const finish = (value: ObjectPreviewOutcome) => {
      if (settled) return;
      settled = true;
      this.#activeChildren.delete(child);
      if (child.exitCode === null && !child.killed) {
        try {
          child.kill('SIGKILL');
        } catch {
          // Child already exited.
        }
      }
      resolveDone();
      task.resolve(value);
    };

    const deadline = finishLiveClose(
      done,
      () => finish({ status: 'retryable', reason: 'timeout' }),
      this.#timeoutMs,
      true,
    );
    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        finish({ status: 'retryable', reason: 'worker-exit' });
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.once('error', () => finish({ status: 'retryable', reason: 'spawn-error' }));
    child.stdin?.once('error', () => undefined);
    child.once('close', (code) => {
      if (settled) return;
      if (stdoutBytes < 4) {
        finish({ status: 'retryable', reason: 'worker-exit' });
        return;
      }
      try {
        const raw = Buffer.concat(stdoutChunks);
        const headerLen = raw.readUInt32BE(0);
        if (4 + headerLen > raw.byteLength) {
          finish({ status: 'retryable', reason: 'worker-exit' });
          return;
        }
        const header = JSON.parse(raw.subarray(4, 4 + headerLen).toString('utf8')) as {
          ok?: boolean;
          width?: number;
          height?: number;
          thumbhash?: string;
          previewMimeType?: 'image/webp';
          error?: string;
        };
        if (header.ok === false) {
          finish({
            status: 'invalid-input',
            error: typeof header.error === 'string' ? header.error : 'preview decode failed',
          });
          return;
        }
        if (
          code !== 0 ||
          header.ok !== true ||
          typeof header.width !== 'number' ||
          typeof header.height !== 'number' ||
          typeof header.thumbhash !== 'string'
        ) {
          finish({ status: 'retryable', reason: 'worker-exit' });
          return;
        }
        const previewSlice = raw.subarray(4 + headerLen);
        finish({
          status: 'ok',
          result: {
            width: header.width,
            height: header.height,
            thumbhash: header.thumbhash,
            ...(header.previewMimeType === 'image/webp' && previewSlice.byteLength > 0
              ? {
                  preview: {
                    bytes: new Uint8Array(previewSlice),
                    mimeType: 'image/webp' as const,
                  },
                }
              : {}),
          },
        });
      } catch {
        finish({ status: 'retryable', reason: 'worker-exit' });
      }
    });

    try {
      const headerBuf = Buffer.from(
        JSON.stringify({ mimeType: task.input.mimeType, title: task.input.title }),
        'utf8',
      );
      const lenBuf = Buffer.allocUnsafe(4);
      lenBuf.writeUInt32BE(headerBuf.byteLength, 0);
      child.stdin?.write(lenBuf);
      child.stdin?.write(headerBuf);
      child.stdin?.end(task.input.bytes);
    } catch {
      finish({ status: 'retryable', reason: 'worker-exit' });
    }
    await deadline;
  }

  async close(): Promise<void> {
    this.#closed = true;
    while (this.#queue.length > 0) {
      this.#queue.shift()!.resolve({ status: 'retryable', reason: 'closed' });
    }
    this.#queuedBytes = 0;
    const children = [...this.#activeChildren];
    this.#activeChildren.clear();
    for (const child of children) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore already-exited child.
      }
    }
  }
}

export interface ObjectPreviewTrigger {
  schedule(job: ObjectPreviewJob): void;
  drain(): Promise<void>;
  close(): Promise<void>;
}

/** Metadata-only preview job; object bytes are fetched only after worker admission. */
export interface ObjectPreviewJob {
  readonly objectId: string;
  readonly ownerId: string;
  readonly mimeType: string;
  readonly title: string;
  readonly kind: 'media' | 'artifact';
}

export interface PreviewObjectStore {
  storePreviewObject(
    ownerId: string,
    bytes: Uint8Array,
    mimeType: 'image/webp',
    title: string,
    kind: 'media' | 'artifact',
  ): Promise<{ objectId: string } | null>;
}

export interface ObjectPreviewSchedulerOptions {
  readonly concurrency?: number;
  readonly maxQueueSize?: number;
  readonly recoverOnStart?: boolean;
  readonly retryBaseMs?: number;
  readonly retryMaxMs?: number;
}

/**
 * Off-critical-path coordinator connecting ObjectService uploads to the isolated
 * ObjectPreviewWorker. Queues object IDs only (bounded), recovers pending
 * uploads from durable `objects` state on startup and after queue overflow with
 * exponential backoff on transient failures, records terminal decode failures
 * durably (`preview_failed_at`) so corrupt inputs never starve newer uploads,
 * fetches bytes strictly after a worker slot is available, stamps preview
 * metadata onto `objects`, and bumps already-posted referencing messages.
 */
export class ObjectPreviewScheduler implements ObjectPreviewTrigger {
  readonly #worker: ObjectPreviewWorker;
  readonly #ownsWorker: boolean;
  readonly #maxConcurrency: number;
  readonly #maxQueueSize: number;
  readonly #retryBaseMs: number;
  readonly #retryMaxMs: number;
  readonly #retryClock: OwnerScheduleClock;
  readonly #queue: ObjectPreviewJob[] = [];
  readonly #queuedIds = new Set<string>();
  readonly #activeIds = new Set<string>();
  readonly #activeTasks = new Set<Promise<void>>();
  #hasDeferred = false;
  #refillTask: Promise<void> | null = null;
  #refillFailures = 0;
  #retryPending = false;
  #retryWait: Promise<void> | null = null;
  #resolveRetryWait: (() => void) | null = null;
  #closed = false;

  constructor(
    private readonly database: SqlDatabase,
    private readonly storage: ObjectStorage | undefined,
    private readonly objects: PreviewObjectStore,
    private readonly live?: LiveHub,
    worker?: ObjectPreviewWorker,
    options: ObjectPreviewSchedulerOptions = {},
  ) {
    this.#maxConcurrency = Math.min(
      PREVIEW_MAX_CONCURRENCY,
      Math.max(1, options.concurrency ?? PREVIEW_MAX_CONCURRENCY),
    );
    this.#maxQueueSize = Math.max(0, options.maxQueueSize ?? PREVIEW_MAX_QUEUED_JOBS);
    this.#retryBaseMs = Math.max(1, options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS);
    this.#retryMaxMs = Math.max(this.#retryBaseMs, options.retryMaxMs ?? DEFAULT_RETRY_MAX_MS);
    this.#worker = worker ?? new ObjectPreviewWorker({ concurrency: this.#maxConcurrency });
    this.#ownsWorker = !worker;
    this.#retryClock = new OwnerScheduleClock(() => {
      this.#retryPending = false;
      this.#finishRetryWait();
      if (!this.#closed) this.#pump();
    });
    if (options.recoverOnStart !== false && this.storage) {
      this.#hasDeferred = true;
      setImmediate(() => {
        if (!this.#closed) this.#pump();
      });
    }
  }

  /** Current number of jobs waiting in the bounded in-memory queue. */
  get queuedCount(): number {
    return this.#queue.length;
  }

  schedule(job: ObjectPreviewJob): void {
    if (this.#closed || !isPreviewableMimeType(job.mimeType)) return;
    if (this.#activeIds.has(job.objectId) || this.#queuedIds.has(job.objectId)) return;
    if (this.#activeIds.size >= this.#maxConcurrency && this.#queue.length >= this.#maxQueueSize) {
      // Keep the in-memory queue strictly bounded; durable `objects` rows with
      // `thumbhash IS NULL AND preview_failed_at IS NULL` are recovered as slots free up.
      this.#hasDeferred = true;
      return;
    }
    this.#queuedIds.add(job.objectId);
    this.#queue.push(job);
    this.#pump();
  }

  #finishRetryWait(): void {
    const resolve = this.#resolveRetryWait;
    this.#resolveRetryWait = null;
    this.#retryWait = null;
    resolve?.();
  }

  #armRetryBackoff(): void {
    if (this.#closed || this.#retryPending) return;
    this.#refillFailures += 1;
    const delayMs = Math.min(
      this.#retryMaxMs,
      this.#retryBaseMs * (2 ** Math.min(this.#refillFailures - 1, 10)),
    );
    this.#retryPending = true;
    this.#retryWait = new Promise<void>((resolve) => {
      this.#resolveRetryWait = resolve;
    });
    this.#retryClock.arm(delayMs);
  }

  async #markTerminalFailure(objectId: string): Promise<void> {
    if (this.#closed) return;
    try {
      await this.database.query(
        `UPDATE objects
         SET preview_failed_at=COALESCE(preview_failed_at, now())
         WHERE id=$1::uuid AND thumbhash IS NULL`,
        [objectId],
      );
    } catch (error) {
      if (!this.#closed) {
        console.warn(
          '[object-preview] failed to record terminal preview failure',
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  #pump(): void {
    while (!this.#closed && this.#activeIds.size < this.#maxConcurrency && this.#queue.length > 0) {
      const job = this.#queue.shift()!;
      this.#queuedIds.delete(job.objectId);
      this.#activeIds.add(job.objectId);
      const task = this.#run(job).finally(() => {
        this.#activeIds.delete(job.objectId);
        this.#activeTasks.delete(task);
        this.#pump();
      });
      this.#activeTasks.add(task);
    }
    if (
      !this.#closed &&
      this.storage &&
      this.#hasDeferred &&
      !this.#refillTask &&
      !this.#retryPending &&
      (this.#activeIds.size < this.#maxConcurrency || this.#queue.length < this.#maxQueueSize)
    ) {
      this.#refillTask = this.#refillFromDurable().finally(() => {
        this.#refillTask = null;
        if (!this.#closed && (this.#queue.length > 0 || (this.#hasDeferred && !this.#retryPending))) {
          this.#pump();
        }
      });
    }
  }

  async #refillFromDurable(): Promise<void> {
    if (this.#closed || !this.storage) return;
    const freeSlots = Math.max(
      this.#maxConcurrency - this.#activeIds.size,
      this.#maxQueueSize - this.#queue.length,
    );
    if (freeSlots <= 0) return;
    const excludedIds = [...this.#activeIds, ...this.#queuedIds];
    try {
      const rows = (
        await this.database.query<{
          id: string;
          owner_id: string;
          mime: string;
          title: string | null;
          kind: 'media' | 'artifact';
        }>(
          `SELECT id::text AS id, owner_id, mime, title, kind
           FROM objects
           WHERE state='ready'
             AND thumbhash IS NULL
             AND preview_failed_at IS NULL
             AND expires_at > now()
             AND key NOT LIKE 'preview/%'
             AND split_part(lower(trim(mime)), ';', 1) = ANY($1::text[])
             AND id::text <> ALL($2::text[])
           ORDER BY created_at ASC, id ASC
           LIMIT $3`,
          [PREVIEWABLE_MIME_LIST, excludedIds, freeSlots + 1],
        )
      ).rows;
      if (this.#closed) return;
      this.#refillFailures = 0;
      const moreWaiting = rows.length > freeSlots;
      this.#hasDeferred = moreWaiting;
      for (const row of rows.slice(0, freeSlots)) {
        if (this.#activeIds.has(row.id) || this.#queuedIds.has(row.id)) continue;
        if (this.#activeIds.size >= this.#maxConcurrency && this.#queue.length >= this.#maxQueueSize) {
          this.#hasDeferred = true;
          break;
        }
        this.#queuedIds.add(row.id);
        this.#queue.push({
          objectId: row.id,
          ownerId: row.owner_id,
          mimeType: row.mime,
          title: row.title ?? 'upload',
          kind: row.kind,
        });
      }
    } catch (error) {
      if (!this.#closed) {
        this.#hasDeferred = true;
        this.#armRetryBackoff();
        console.warn(
          '[object-preview] deferred preview recovery query failed; retrying with backoff',
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  async #run(job: ObjectPreviewJob): Promise<void> {
    // Yield off the upload critical path before touching DB/storage/worker.
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (this.#closed || !this.storage) return;
    try {
      const existing = (
        await this.database.query<{
          key: string;
          state: string;
          thumbhash: string | null;
          preview_object_id: string | null;
          preview_failed_at: Date | null;
        }>(
          `SELECT key,state,thumbhash,preview_object_id::text preview_object_id,preview_failed_at
           FROM objects WHERE id=$1::uuid`,
          [job.objectId],
        )
      ).rows[0];
      if (!existing || existing.state !== 'ready' || existing.preview_failed_at) return;
      const mime = job.mimeType.split(';')[0]!.trim().toLowerCase();
      if (existing.thumbhash && (RASTER_PREVIEW_MIME_TYPES.has(mime) || existing.preview_object_id)) {
        return;
      }

      const bytes = await this.storage.getObject(existing.key);
      if (this.#closed) return;
      if (!bytes?.byteLength) {
        await this.#markTerminalFailure(job.objectId);
        return;
      }

      const outcome: ObjectPreviewOutcome =
        typeof this.#worker.generateOutcome === 'function'
          ? await this.#worker.generateOutcome({
              bytes,
              mimeType: job.mimeType,
              title: job.title,
            })
          : await this.#worker
              .generate({
                bytes,
                mimeType: job.mimeType,
                title: job.title,
              })
              .then((result) =>
                result
                  ? { status: 'ok' as const, result }
                  : { status: 'invalid-input' as const, error: 'preview decode failed' },
              );
      if (this.#closed) return;
      if (outcome.status === 'invalid-input') {
        await this.#markTerminalFailure(job.objectId);
        return;
      }
      if (outcome.status === 'retryable') {
        if (outcome.reason !== 'boundary-unavailable' && outcome.reason !== 'closed') {
          this.#hasDeferred = true;
          this.#armRetryBackoff();
        }
        return;
      }
      const generated = outcome.result;

      let previewObjectId: string | null = null;
      if (generated.preview) {
        const stored = await this.objects.storePreviewObject(
          job.ownerId,
          generated.preview.bytes,
          generated.preview.mimeType,
          `${job.title.slice(0, 180)}.preview.webp`,
          job.kind,
        );
        if (stored && stored.objectId !== job.objectId) {
          previewObjectId = stored.objectId;
        }
      }
      if (this.#closed) return;

      await this.database.query(
        `UPDATE objects
         SET width=COALESCE($2,width),
             height=COALESCE($3,height),
             thumbhash=COALESCE($4,thumbhash),
             preview_object_id=COALESCE($5::uuid,preview_object_id),
             preview_failed_at=NULL
         WHERE id=$1::uuid AND state='ready'`,
        [job.objectId, generated.width, generated.height, generated.thumbhash, previewObjectId],
      );

      // Bump referencing non-deleted room messages so live readers and watermark
      // replay pick up the newly available preview metadata.
      const bumped = await this.database.query<{ id: string; room_id: string }>(
        `UPDATE messages
         SET version=version
         WHERE deleted_at IS NULL
           AND jsonb_typeof(attachments)='array'
           AND EXISTS (
             SELECT 1 FROM jsonb_array_elements(attachments) a
             WHERE a->>'url' LIKE '%/v1/media/' || $1
           )
         RETURNING id, room_id::text room_id`,
        [job.objectId],
      );
      if (this.live) {
        for (const row of bumped.rows) {
          this.live.publish({
            type: 'invalidate',
            roomId: row.room_id,
            reason: 'object-preview',
            messageId: row.id,
          });
        }
      }
    } catch (error) {
      if (!this.#closed) {
        // Transient DB/storage error: leave `preview_failed_at` unset and retry via backoff.
        this.#hasDeferred = true;
        this.#armRetryBackoff();
        console.warn(
          '[object-preview] background preview generation failed; will retry with backoff',
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  async drain(): Promise<void> {
    while (
      this.#activeTasks.size > 0 ||
      this.#refillTask !== null ||
      (!this.#closed && (this.#queue.length > 0 || this.#hasDeferred || this.#retryPending))
    ) {
      if (this.#activeTasks.size === 0 && !this.#refillTask && !this.#retryPending) {
        this.#pump();
      }
      if (this.#refillTask) await this.#refillTask;
      if (this.#activeTasks.size > 0) await Promise.all([...this.#activeTasks]);
      if (!this.#closed && this.#retryPending && this.#retryWait) {
        await this.#retryWait;
      }
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#hasDeferred = false;
    this.#retryPending = false;
    this.#retryClock.stop();
    this.#finishRetryWait();
    this.#queue.length = 0;
    this.#queuedIds.clear();
    if (this.#ownsWorker) {
      await this.#worker.close();
    }
    await this.drain();
  }
}
