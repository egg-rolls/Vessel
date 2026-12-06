/**
 * Main-thread side of the worker: lifecycle, queueing and the fallback.
 *
 * Responsibilities, in the order they matter:
 *
 * 1. **Off the event loop.** A query is posted to worker.ts and awaited; the main
 *    thread does no parsing, so it stays responsive while a few hundred
 *    milliseconds of NDJSON are read elsewhere.
 * 2. **One heavy job per queue.** Queries that share state are serialised
 *    through a promise chain and answered in order: `summary`/`leaderboard`
 *    share the run-index memo (one queue), `logs` reads the event store (its
 *    own queue). The two queues run concurrently — a cold run-index rebuild
 *    must not starve the Logs page behind it. Inside one queue a request for a
 *    range that was just read answers from cache.
 * 3. **An active deadline, ahead of the host's.** The host kills the whole
 *    plugin process when `plugin.rpc` does not answer within 10 s
 *    (PLUGIN_TIMEOUTS.rpc), and every kill throws the caches away — a cold
 *    rebuild that cannot finish inside that window would loop forever. Each
 *    query therefore carries its own QUERY_TIMEOUT_MS budget and answers with
 *    an explicit UsageQueryTimeoutError *before* the host's deadline: the RPC
 *    fails loudly, the process (and the worker) stay alive, and the abandoned
 *    job may still finish and persist the index, so the next attempt is warm.
 * 4. **Lazy and self-limiting.** The thread starts on the first query and exits
 *    after WORKER_IDLE_MS of silence, or when the plugin deactivates.
 * 5. **Honest degradation.** If the thread cannot start (embedders that forbid
 *    workers, a broken environment) or dies mid-query, the same QueryRuntime code
 *    runs on the main thread instead. Slower and blocking, but correct — and the
 *    answer says which path produced it (SourceCoverage.worker). A timeout is
 *    NOT a dead worker: it never falls back (that would re-run the same heavy
 *    job on the main thread and blow the host's deadline too).
 */
import { Worker } from 'node:worker_threads';
import { type QueryOutcome, QueryRuntime, type UsageQuery, WORKER_IDLE_MS } from './query.js';
import type { Settings } from './store.js';

interface WorkerReply {
  id: number;
  ok: boolean;
  outcome?: QueryOutcome;
  error?: string;
  worker?: boolean;
  /** Run count behind the answer (diagnostics; feeds the timeout message). */
  runs?: number;
}

export interface WorkerAnswer {
  outcome: QueryOutcome;
  /** True when the worker thread produced this answer. */
  worker: boolean;
}

/**
 * The active budget for one worker round-trip (init + gate wait + query).
 *
 * Sits deliberately between two deadlines: the frontend's slow-state threshold
 * (8 s — "still counting… N s" must appear first) and the host's hard
 * `plugin.rpc` kill (10 s — exceeding it SIGTERMs the whole plugin process and
 * throws the caches away, a restart loop while the corpus is cold). 8.5 s
 * answers with an explicit error state before the host's timer fires.
 *
 * This is the *backstop*: the worker itself truncates cooperatively at a
 * session boundary slightly earlier (QUERY_DEADLINE_MS) and returns partial
 * data with honest coverage, so a slow corpus normally yields numbers, not an
 * error. The backstop only fires when the worker cannot even answer that.
 */
export const QUERY_TIMEOUT_MS = 8_500;

/**
 * The worker's cooperative deadline: stop opening new sessions at this point
 * and answer with what complete session units have been read (partial data +
 * `files_truncated` coverage). 7.5 s leaves a second of margin for the fold,
 * the IPC hop and the client backstop above.
 */
export const QUERY_DEADLINE_MS = 7_500;

/** A handshake that never answers means the worker module did not load. */
const HANDSHAKE_TIMEOUT_MS = 5_000;

/**
 * A query that outlived its active budget. Distinct from a worker failure: the
 * worker is alive and may still finish the job, so the caller must surface this
 * as an explicit error state — never fall back to the main-thread runtime.
 */
export class UsageQueryTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageQueryTimeoutError';
  }
}

/** A start that failed once may be retried; a process that forbids workers is final. */
const MAX_START_FAILURES = 2;

interface PendingEntry {
  resolve: (value: WorkerReply) => void;
  reject: (error: Error) => void;
  /** Deadline timer (null once it fired or the reply arrived). */
  timer: ReturnType<typeof setTimeout> | null;
  /**
   * The caller was already rejected by the active timeout, but the worker may
   * still be working on this message. The entry stays until the late reply (or
   * the worker's death) so the worker-free gate knows when it is safe to post
   * the next query.
   */
  abandoned: boolean;
}

export class WorkerQueryClient {
  /** Main-thread runtime, used when no worker is available. */
  readonly fallback = new QueryRuntime();
  private worker: Worker | null = null;
  private starting: Promise<Worker> | null = null;
  private readonly pending = new Map<number, PendingEntry>();
  private sequence = 0;
  /**
   * One promise chain per shared-state group: `runs` (summary/leaderboard, the
   * run-index memo) and `logs` (the event store). The chains are independent,
   * so a cold index rebuild cannot starve the Logs page behind it.
   */
  private readonly chains = new Map<string, Promise<unknown>>();
  private startFailures = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private lastInit: { dataDir: string; settings: Settings } | null = null;
  /**
   * Resolves when no abandoned (timed-out but possibly still running) job is
   * left inside the worker. A new query waits on it so two heavy jobs never
   * thrash the worker's store/memo at once.
   */
  private workerFree: Promise<void> = Promise.resolve();
  private releaseWorker: (() => void) | null = null;

  /**  when the next query will go to a worker (diagnostics + probe). */
  get usingWorker(): boolean {
    return this.worker !== null && this.startFailures < MAX_START_FAILURES;
  }

  /** How many queries this client has answered from the worker. */
  get workerQueries(): number {
    return this.workerRuns;
  }

  private workerRuns = 0;
  /** Runs behind the last successful answer (0 = never answered; diagnostics). */
  private lastKnownRuns = 0;

  private readonly idleMs: number;
  private readonly queryTimeoutMs: number;
  private readonly spawn: () => Worker;

  /**
   * `spawn` is injectable so a test (and a host that wants a preloaded worker)
   * can replace the thread factory; the default is this module's sibling
   * worker.ts. Making it a parameter is also how the fallback path is tested:
   * a factory that throws is exactly "this environment cannot spawn workers".
   * `queryTimeoutMs` is injectable for the same reason: a probe can force the
   * active-timeout path without a corpus that really takes eight seconds.
   */
  constructor(options: { idleMs?: number; queryTimeoutMs?: number; spawn?: () => Worker } = {}) {
    this.idleMs = options.idleMs === undefined ? WORKER_IDLE_MS : options.idleMs;
    this.queryTimeoutMs =
      options.queryTimeoutMs === undefined ? QUERY_TIMEOUT_MS : options.queryTimeoutMs;
    this.spawn =
      options.spawn === undefined
        ? () => new Worker(new URL('./worker.ts', import.meta.url), { name: 'usage-worker' })
        : options.spawn;
  }

  async query(
    query: UsageQuery,
    init: { dataDir: string; settings: Settings },
  ): Promise<WorkerAnswer> {
    if (this.startFailures >= MAX_START_FAILURES) {
      return this.local(query, init);
    }
    try {
      const outcome = await this.enqueue(query, init);
      this.workerRuns += 1;
      return { outcome, worker: true };
    } catch (error) {
      // An active timeout is an explicit answer, not a dead worker: the worker
      // is alive and may still finish (and persist) the job. Falling back would
      // re-run the same heavy work on the main thread and blow the host's 10 s
      // deadline too — surface the error state instead.
      if (error instanceof UsageQueryTimeoutError) throw error;
      // A dead worker must not cost a request: answer it here and stop trying.
      return this.local(query, init);
    }
  }

  /** Graceful shutdown (plugin.deactivate / process exit). */
  async terminate(): Promise<void> {
    this.clearIdle();
    const worker = this.worker;
    this.worker = null;
    this.starting = null;
    this.failPending(new Error('worker terminated'));
    this.releaseIfFree();
    if (worker === null) return;
    try {
      await worker.terminate();
    } catch {
      // Already gone.
    }
  }

  private async local(
    query: UsageQuery,
    init: { dataDir: string; settings: Settings },
  ): Promise<WorkerAnswer> {
    this.fallback.init(init.dataDir, init.settings);
    // The fallback blocks the main thread, so it gets the same cooperative
    // deadline: truncate at a session boundary and answer with partial data
    // rather than freezing the loop until the host kills the process.
    return {
      outcome: await this.fallback.query(query, Date.now() + QUERY_DEADLINE_MS),
      worker: false,
    };
  }

  /** Serialise per shared-state group (see `chains`); the groups run concurrently. */
  private enqueue(
    query: UsageQuery,
    init: { dataDir: string; settings: Settings },
  ): Promise<QueryOutcome> {
    const key = query.kind === 'logs' ? 'logs' : 'runs';
    // The budget starts at RPC arrival, not at dequeue: the host's 10 s timer
    // also starts when the request was sent, so time spent queued behind
    // another query must count against this query's own deadline.
    const arrivedAt = Date.now();
    const previous = this.chains.get(key) ?? Promise.resolve();
    const run = previous.then(() => this.send(query, init, arrivedAt));
    // Keep the chain alive after a failure; the failure itself is the caller's.
    this.chains.set(
      key,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  private async send(
    query: UsageQuery,
    init: { dataDir: string; settings: Settings },
    arrivedAt: number,
  ): Promise<QueryOutcome> {
    // One deadline for the whole round-trip: a wait on the worker-free gate (a
    // timed-out job may still be running) must not become an unbounded wait of
    // its own — that is exactly the hang the host's SIGTERM used to answer.
    const deadline = arrivedAt + this.queryTimeoutMs;
    const worker = await this.ensureWorker();
    await this.ensureInit(worker, init, deadline, query.kind);
    await this.waitWorkerFree(deadline, query.kind);
    const reply = await this.post(
      worker,
      // The worker truncates cooperatively at this absolute instant (session
      // boundaries, partial data + honest coverage); the client deadline above
      // is only the backstop for a worker that cannot answer at all. A query
      // that dequeued after its cooperative instant gets an index-only partial
      // answer immediately instead of starting a fresh sweep it cannot finish.
      { kind: 'query', query, deadline: arrivedAt + QUERY_DEADLINE_MS },
      { deadline, label: query.kind },
    );
    this.scheduleIdle();
    if (typeof reply.runs === 'number') this.lastKnownRuns = reply.runs;
    if (reply.ok !== true || reply.outcome === undefined) {
      throw new Error(reply.error === undefined ? 'worker query failed' : reply.error);
    }
    return reply.outcome;
  }

  private async ensureWorker(): Promise<Worker> {
    if (this.worker !== null) return this.worker;
    if (this.starting === null) {
      this.starting = this.start();
    }
    const worker = await this.starting;
    this.worker = worker;
    return worker;
  }

  private async start(): Promise<Worker> {
    try {
      const worker = this.spawn();
      worker.on('message', (message: WorkerReply) => {
        const entry = this.pending.get(message.id);
        if (entry === undefined) return;
        this.pending.delete(message.id);
        if (entry.timer !== null) clearTimeout(entry.timer);
        if (entry.abandoned) {
          // The caller already has its timeout error; this late reply only
          // proves the worker is free for the next query. Start the idle
          // countdown now — no successful send will do it for this job.
          this.releaseIfFree();
          this.scheduleIdle();
          return;
        }
        entry.resolve(message);
      });
      worker.on('error', (error: Error) => {
        this.startFailures += 1;
        this.onWorkerGone(error);
      });
      worker.on('exit', (code: number) => {
        if (this.worker === worker) this.startFailures += 1;
        this.onWorkerGone(new Error(`usage worker exited with code ${code}`));
      });
      // A handshake proves the module actually loaded (a bad path or a runtime
      // without worker support fails here, not on the first real query).
      await this.post(worker, { kind: 'ping', id: -1 }, { handshake: true });
      return worker;
    } catch (error) {
      this.startFailures += 1;
      this.starting = null;
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  private async ensureInit(
    worker: Worker,
    init: { dataDir: string; settings: Settings },
    deadline: number,
    label: string,
  ): Promise<void> {
    const last = this.lastInit;
    if (last !== null && last.dataDir === init.dataDir && last.settings === init.settings) return;
    const reply = await this.post(
      worker,
      {
        kind: 'init',
        dataDir: init.dataDir,
        settings: init.settings,
      },
      { deadline, label },
    );
    if (reply.ok !== true) throw new Error('usage worker init failed');
    this.lastInit = init;
  }

  /**
   * The fixed timeout sentence (frontend pattern-matches `usage_query_timeout`
   * and `exceeded local deadline`): which query died, on what budget, over how
   * many runs were last known. `lastKnownRuns` is 0 until the first successful
   * answer — honest "unknown", never an invented count.
   */
  private timeoutMessage(label: string): string {
    return `usage query exceeded local deadline (${this.queryTimeoutMs}ms): ${label} over ${this.lastKnownRuns} runs`;
  }

  private post(
    worker: Worker,
    payload: { kind: string } & Record<string, unknown>,
    options: { handshake?: boolean; deadline?: number; label?: string } = {},
  ): Promise<WorkerReply> {
    const id = this.sequence++;
    const timeoutMs =
      options.handshake === true
        ? HANDSHAKE_TIMEOUT_MS
        : options.deadline === undefined
          ? undefined
          : Math.max(1, options.deadline - Date.now());
    return new Promise<WorkerReply>((resolve, reject) => {
      const entry: PendingEntry = { resolve, reject, timer: null, abandoned: false };
      this.pending.set(id, entry);
      if (timeoutMs !== undefined) {
        entry.timer = setTimeout(() => {
          entry.timer = null;
          if (options.handshake === true) {
            // A handshake that never answers means the module did not load.
            this.pending.delete(id);
            reject(new Error('usage worker did not answer the handshake'));
            return;
          }
          // Active timeout: reject the caller now, ahead of the host's 10 s
          // kill. The entry stays (abandoned) so the late reply releases the
          // worker-free gate; the worker keeps the job and may still persist
          // the index, which is what makes the next attempt warm.
          entry.abandoned = true;
          if (this.releaseWorker === null) {
            this.workerFree = new Promise<void>((resolveFree) => {
              this.releaseWorker = resolveFree;
            });
          }
          reject(new UsageQueryTimeoutError(this.timeoutMessage(options.label ?? 'query')));
        }, timeoutMs);
        // A pending deadline must never keep the process alive on its own.
        entry.timer.unref?.();
      }
      worker.postMessage({ ...payload, id });
    });
  }

  /** Wait until no abandoned job is left in the worker, bounded by the deadline. */
  private async waitWorkerFree(deadline: number, label: string): Promise<void> {
    if (this.releaseWorker === null) return;
    const remaining = Math.max(1, deadline - Date.now());
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new UsageQueryTimeoutError(this.timeoutMessage(label)));
      }, remaining);
      timer.unref?.();
      void this.workerFree.then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /** Release the worker-free gate once no abandoned entry is left pending. */
  private releaseIfFree(): void {
    if (this.releaseWorker === null) return;
    for (const entry of this.pending.values()) {
      if (entry.abandoned) return;
    }
    const release = this.releaseWorker;
    this.releaseWorker = null;
    this.workerFree = Promise.resolve();
    release();
  }

  private onWorkerGone(error: Error): void {
    const worker = this.worker;
    this.worker = null;
    this.starting = null;
    this.lastInit = null;
    this.clearIdle();
    this.failPending(error);
    this.releaseIfFree();
    if (worker !== null) {
      void worker.terminate().catch(() => undefined); // benign: worker 终止尽力而为——进程退出兜底。
    }
  }

  private failPending(error: Error): void {
    for (const entry of this.pending.values()) {
      if (entry.timer !== null) clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  private scheduleIdle(): void {
    this.clearIdle();
    const timer = setTimeout(() => {
      this.idleTimer = null;
      void this.terminate();
    }, this.idleMs);
    // An idle worker must never keep the process alive on its own.
    timer.unref?.();
    this.idleTimer = timer;
  }

  private clearIdle(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }
}
