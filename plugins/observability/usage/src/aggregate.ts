/**
 * Aggregation for the Usage plugin.
 *
 * Pure functions: persisted events + settings in, JSON DTOs out. No file I/O
 * and no host objects. Missing counters stay `undefined` (never `0`), because
 * "provider did not report cache" and "cache was zero" must render
 * differently. Costs follow the same rule: a model without a configured price
 * has no cost, so the UI can show `—` instead of a misleading `$0`.
 *
 * @module @vessel-agent/plugin-usage
 */

import { isRecord, type RawEvent, type RunSummary, type Settings } from './store.js';

const COST_DIVISOR = 1_000_000;

/**
 * How much of the data a result actually covers, plus how it was produced.
 *
 * Two different incompletenesses are reported apart, because the honest sentence
 * for each is different:
 *
 * - `files_truncated` — some session timeline in the range was not read at all
 *   (the reader only does that when the per-call budget, the session cap or a
 *   read error forces it, or when retention evicted a session that was never
 *   read): runs are missing;
 * - `partial_files` — that many counted sessions were only read partially (their
 *   timeline is bigger than the per-file cap, or retention dropped them): their
 *   runs are counted but some of their events may be missing. This is what the
 *   *memory* bound produces (`maxRetainedBytesTotal`), and it cannot be tuned
 *   away, only reported.
 *
 * `truncated` stays as `files_truncated || partial_files > 0`. Sessions outside
 * the selected range are **not** truncation: the user asked for that range.
 *
 * The metrics at the end are for observation, not for correctness: they say which
 * path answered (`worker`), how much I/O it cost (`bytes_read`, `peeked`) and how
 * long it took (`duration_ms`), so "why was that page slow" can be answered from
 * the response instead of a profiler.
 */
export interface SourceCoverage {
  truncated: boolean;
  /** Session timelines in the range that contributed nothing. */
  files_truncated?: boolean;
  /** Counted session timelines that were only partially read (per-file cap or memory bound). */
  partial_files?: number;
  /** Session timelines counted (read from disk or answered by the index). */
  files_read: number;
  /** Session timelines inside the selected range (`mtime >= cutoff`). */
  files_in_window?: number;
  /** Session timelines present in `<dataDir>/sessions`. */
  files_total: number;
  /** Event bytes this call actually read from disk (0 when cached or indexed). */
  bytes_read?: number;
  /** First-line peeks this call performed (`until` ranges only). */
  peeked?: number;
  /** Wall time spent producing this DTO. */
  duration_ms?: number;
  /** `true` when a worker thread produced the result, `false` on the fallback. */
  worker?: boolean;
  /**
   * 0.56: there are session directories, but not one of them has a timeline this
   * plugin can read (pre-0.54 sessions only carry `events.ndjson`, which Vessel
   * cannot parse any more). "No readable source" means *these numbers cannot be
   * computed*, not "you have no usage" — the pages must say so.
   */
  source_retired?: boolean;
  /**
   * 0.56: session directories on disk that carry no readable timeline
   * (`events.ndjson` only). Their usage is **not** in any total; this is the
   * count of what is missing, so a partial view can name the gap instead of
   * looking complete.
   */
  unreadable_sessions?: number;
}

/** One request (or failed run) as shown in Logs. */
export interface UsageRecord {
  id: string;
  ts: number;
  run_id: string;
  session_id?: string;
  model: string;
  status: 'ok' | 'failed';
  prompt_tokens?: number;
  completion_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  duration_ms?: number;
  cost?: number;
  /** The response's model has no configured price entry. */
  unpriced?: boolean;
  /**
   * Stage 1 ③: did the provider report the **cache write** side?
   *
   * `false` = the response carried no `cache_creation_input_tokens` (field
   * absent, or no usage at all) — which is **not** the same as "reported 0".
   * Only `llm.response` records carry it; a failed run has no response, and a
   * record **without** the key means "unknown" (never folded into `false`).
   */
  cache_creation_reported?: boolean;
  /** Failed runs only: true when the run died with an unanswered llm.request. */
  in_flight?: boolean;
}

/** Token/request totals shared by Summary totals and per-day rows. */
export interface Totals {
  requests: number;
  prompt_tokens: number;
  completion_tokens: number;
  cache_read_tokens?: number;
  cache_creation_tokens?: number;
  failed_runs: number;
}

export interface DayBucket extends Totals {
  date: string;
  cost?: number;
  /** Rows in this bucket whose model has no configured price. */
  unpriced_requests: number;
}

export interface ModelBucket {
  model: string;
  requests: number;
  prompt_tokens: number;
  completion_tokens: number;
  cache_read_tokens?: number;
  cache_creation_tokens?: number;
  cost?: number;
}

/**
 * One day × model cell of the Summary page: a `ModelBucket` scoped to a single
 * calendar day, carrying the same `unpriced_requests` caveat as `DayBucket` so
 * the cost reading stays consistent at every level (`cost` sums priced rows
 * only; this counts the rows it excludes).
 *
 * Failed runs stay out of these cells exactly as they stay out of `by_model`
 * (a failed run has no counters); they remain visible in `by_day.failed_runs`
 * and `totals.failed_runs`.
 */
export interface DayModelBucket extends ModelBucket {
  date: string;
  /** Rows in this bucket whose model has no configured price. */
  unpriced_requests: number;
}

export type CacheUnavailableReason =
  | 'no-requests'
  | 'no-cache-fields'
  | 'zero-denominator'
  | 'prompt-not-inclusive'
  | 'write-not-reported';

export interface SummaryResult {
  has_data: boolean;
  totals: Totals;
  by_day: DayBucket[];
  by_model: ModelBucket[];
  /**
   * Day × model detail: one cell per (day, model) that has requests, sorted by
   * `date` ascending then `model` lexicographic. Absent when no run in the
   * range has requests — the same "missing stays absent" rule as `input_share`
   * and `cache_creation_tokens`.
   */
  by_day_model?: DayModelBucket[];
  input_share?: number;
  input_share_unavailable?: CacheUnavailableReason;
  prefix_health?: number;
  prefix_health_unavailable?: CacheUnavailableReason;
  /** Sum of priced rows only; absent when no row had a configured price. */
  cost?: number;
  /** Rows excluded from `cost` because their model has no price. */
  unpriced_requests: number;
  /**
   * Stage 1 ③: answered requests whose response reported **no** cache write
   * side (`cache_creation_input_tokens` absent, or no usage at all).
   */
  cache_write_unreported_requests: number;
  /**
   * Stage 1 ③ (gate1 M-1): answered requests whose write-side marker is
   * **missing** — "unknown", never counted as unreported and never silently
   * read as reported. `cache_write_marked_share` is its complement.
   */
  cache_write_unknown_requests: number;
  /** Share of answered requests in `cache_write_unreported_requests`; absent when there are no requests. */
  cache_write_unreported_share?: number;
  /** Share of answered requests whose write-side marker is known (`1 − unknown`); absent when there are no requests. */
  cache_write_marked_share?: number;
  /**
   * Stage 1 ③: `Σ max(0, prompt − cache_read − cache_creation)` — the same
   * `nonCached` term `costFor` prices. Absent when there are no requests.
   */
  fresh_tokens?: number;
  /**
   * Stage 1 ③ — the **linkage** flag: `true` ⇒ `fresh_tokens` silently absorbs
   * an unreported write side (billed at the input rate), so fresh is an
   * over-estimate and the write cost an under-estimate. Read the two together;
   * a `fresh_tokens` without this flag is the honest case.
   */
  fresh_includes_unreported_write: boolean;
  /**
   * Stage 1 ③ (gate1 M-1): `true` ⇒ some answered requests have **no** write-side
   * marker at all, so `fresh_tokens` is built on incomplete coverage — read it
   * together with `cache_write_marked_share` before trusting the number.
   */
  fresh_includes_unknown_write: boolean;
  /** Trace coverage behind these numbers; see `SourceCoverage`. */
  source?: SourceCoverage;
}

export interface LogItem {
  id: string;
  ts: number;
  run_id: string;
  session_id?: string;
  model: string;
  status: 'ok' | 'failed';
  prompt_tokens?: number;
  completion_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  /** Stage 1 ③: `false` = provider did not report the cache write side (≠ "reported 0"). */
  cache_creation_reported?: boolean;
  duration_ms?: number;
  cost?: number;
}

export interface LogsParams {
  limit: number;
  before_ts?: number;
  before_id?: string;
  session_id?: string;
  model?: string;
  status?: 'ok' | 'failed';
  /**
   * Range bounds on `record.ts`, half-open `[since, until)`. `since` is
   * inclusive so consecutive ranges partition without overlap or gap — a record
   * at exactly `until` belongs to the next range, not to both.
   */
  since?: number;
  until?: number;
}

export interface LogsResult {
  items: LogItem[];
  next_cursor: { before_ts: number; before_id: string } | null;
  /** Trace coverage behind this page; see `SourceCoverage`. */
  source?: SourceCoverage;
}

export interface LeaderboardResult {
  items: ModelBucket[];
  /** Trace coverage behind these rows; see `SourceCoverage`. */
  source?: SourceCoverage;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Attribution of one `llm.request`, most trustworthy source first:
 *
 * 1. `data.model` — the model the request actually used (published by the
 *    runtime, kept by the trace summary). A configured default must never
 *    relabel this: otherwise setting `default_model` once makes every row show
 *    the setting instead of reality.
 * 2. `settings.default_model` — explicit operator configuration.
 * 3. `'unknown'` — never invent a model id.
 *
 * `model` used to be scraped out of the injected Self Card with a regex over
 * `data.messages`. That is gone, and must not come back: the Self Card is only
 * concatenated into the system prompt while the request is assembled
 * (`composeRunSystemPrompt`), it never becomes a message and never rides an
 * event, and the trace stores `llm.request` as its summary with `messages`
 * dropped. So `data.messages` never exists on a persisted event and that parse
 * could not succeed even on old traces. The model name is written into
 * `data.model` by the producer instead.
 */
function modelFor(settings: Settings, hint: string | undefined): string {
  return hint ?? settings.default_model ?? 'unknown';
}

interface CostResult {
  cost?: number;
  /** The response's model has no configured price entry. */
  unpriced: boolean;
}

/**
 * Cost of one response. Cache counters are subsets of `prompt_tokens`; the
 * non-cached slice is clamped at zero so a provider that reports inconsistent
 * counters cannot produce a negative cost. A response without usage has no
 * cost but is not "unpriced" — there was simply nothing to bill.
 */
function costFor(record: UsageRecord, settings: Settings): CostResult {
  if (record.prompt_tokens === undefined && record.completion_tokens === undefined) {
    return { unpriced: false };
  }
  const price = settings.prices[record.model];
  if (price === undefined) return { unpriced: true };

  const prompt = record.prompt_tokens ?? 0;
  const completion = record.completion_tokens ?? 0;
  const read = record.cache_read_input_tokens ?? 0;
  const write = record.cache_creation_input_tokens ?? 0;
  const nonCached = Math.max(0, prompt - read - write);
  return {
    cost:
      (nonCached * price.input_per_1m +
        read * price.cache_read_per_1m +
        write * price.cache_write_per_1m +
        completion * price.output_per_1m) /
      COST_DIVISOR,
    unpriced: false,
  };
}

function recordId(event: RawEvent): string {
  return `${event.run_id}:${event.seq ?? event.line}`;
}

/**
 * Fold per-request records into one entry per run.
 *
 * Requests pair one-to-one with responses (`buildRecords`), so summing those
 * pairs is the usage of the run; `run.completed.usage` is deliberately **not**
 * added on top — a retried run would then be counted twice. Records of a run
 * share a model in practice; the first known one wins, and `unknown` is kept
 * rather than invented when none is known.
 */
export function buildRunSummaries(records: UsageRecord[]): RunSummary[] {
  interface Acc {
    run: RunSummary;
    cacheReadReported: boolean;
    cacheWriteReported: boolean;
  }
  const accs = new Map<string, Acc>();
  const order: string[] = [];

  for (const record of records) {
    let acc = accs.get(record.run_id);
    if (acc === undefined) {
      acc = {
        run: {
          run_id: record.run_id,
          model: record.model,
          ts_start: record.ts,
          ts_end: record.ts,
          requests: 0,
          prompt_tokens: 0,
          completion_tokens: 0,
          unpriced_requests: 0,
          cache_write_unreported_requests: 0,
          cache_write_unknown_requests: 0,
          status: 'ok',
        },
        cacheReadReported: false,
        cacheWriteReported: false,
      };
      accs.set(record.run_id, acc);
      order.push(record.run_id);
    }
    const run = acc.run;
    if (record.session_id !== undefined) run.session_id = record.session_id;
    if (run.model === 'unknown' && record.model !== 'unknown') run.model = record.model;
    run.ts_start = Math.min(run.ts_start, record.ts);
    run.ts_end = Math.max(run.ts_end, record.ts);

    if (record.status === 'failed') {
      run.status = 'failed';
      continue;
    }
    run.requests += 1;
    run.prompt_tokens += record.prompt_tokens ?? 0;
    run.completion_tokens += record.completion_tokens ?? 0;
    if (record.cache_read_input_tokens !== undefined) {
      run.cache_read_input_tokens =
        (run.cache_read_input_tokens ?? 0) + record.cache_read_input_tokens;
      acc.cacheReadReported = true;
    }
    if (record.cache_creation_input_tokens !== undefined) {
      run.cache_creation_input_tokens =
        (run.cache_creation_input_tokens ?? 0) + record.cache_creation_input_tokens;
      acc.cacheWriteReported = true;
    }
    // Stage 1 ③：未上报写侧的请求计数（run 级）。`=== false` 而不是
    // `!== true`：只有 llm.response 记录带这个标记，**缺标记的记录单列「未知」**
    // （闸1 M-1）——既不把「未知」当「未上报」，也不让它静默读成「已上报」。
    if (record.cache_creation_reported === false) {
      run.cache_write_unreported_requests += 1;
    } else if (record.cache_creation_reported === undefined) {
      run.cache_write_unknown_requests += 1;
    }
  }

  // `cost` and `unpriced_requests` are deliberately left to `repriceRuns`: they
  // are a function of the *prices in effect*, not of the events, so they must not
  // be baked into a row that may be persisted and read back under other prices.
  return order.map((runId) => {
    const acc = accs.get(runId);
    const run = acc === undefined ? undefined : acc.run;
    if (acc === undefined || run === undefined) throw new Error('unreachable');
    return run;
  });
}

/**
 * Price every run row with the prices in effect **now**.
 *
 * Token sums are the durable fact (events); a price table is configuration that
 * can change at any time, so a stored `cost` may not be trusted. Cost is a linear
 * function of a run's tokens, so recomputing it from the row is exact — no event
 * has to be re-read — and editing a price takes effect on the next render instead
 * of requiring an index rebuild.
 *
 * `unpriced_requests` counts the run's requests when its model has no price;
 * `cost` stays absent in that case so the UI shows `—`, never `$0`.
 */
export function repriceRuns(runs: RunSummary[], settings: Settings): RunSummary[] {
  return runs.map((run) => {
    const repriced: RunSummary = { ...run };
    delete repriced.cost;
    const price = settings.prices[run.model];
    const hasUsage = run.prompt_tokens > 0 || run.completion_tokens > 0;
    if (price === undefined) {
      repriced.unpriced_requests = hasUsage ? run.requests : 0;
      return repriced;
    }
    repriced.unpriced_requests = 0;
    if (!hasUsage) return repriced;
    const read = run.cache_read_input_tokens ?? 0;
    const write = run.cache_creation_input_tokens ?? 0;
    const nonCached = Math.max(0, run.prompt_tokens - read - write);
    repriced.cost =
      (nonCached * price.input_per_1m +
        read * price.cache_read_per_1m +
        write * price.cache_write_per_1m +
        run.completion_tokens * price.output_per_1m) /
      COST_DIVISOR;
    return repriced;
  });
}

/**
 * Paired totals of a run's `run.completed` / `run.failed` events, keyed by run
 * id. Used to **validate** the pairing (report only — never added to a total).
 */
export interface CompletedUsage {
  run_id: string;
  prompt_tokens?: number;
  completion_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  duration_ms?: number;
  iterations?: number;
}

export function completedUsages(events: RawEvent[]): Map<string, CompletedUsage> {
  const byRun = new Map<string, CompletedUsage>();
  for (const event of events) {
    if (event.type !== 'run.completed') continue;
    const usage = isRecord(event.data.usage) ? event.data.usage : undefined;
    const entry: CompletedUsage = { run_id: event.run_id };
    const prompt = usage === undefined ? undefined : optionalNumber(usage.prompt_tokens);
    const completion = usage === undefined ? undefined : optionalNumber(usage.completion_tokens);
    const cacheRead =
      usage === undefined ? undefined : optionalNumber(usage.cache_read_input_tokens);
    const cacheWrite =
      usage === undefined ? undefined : optionalNumber(usage.cache_creation_input_tokens);
    if (prompt !== undefined) entry.prompt_tokens = prompt;
    if (completion !== undefined) entry.completion_tokens = completion;
    if (cacheRead !== undefined) entry.cache_read_input_tokens = cacheRead;
    if (cacheWrite !== undefined) entry.cache_creation_input_tokens = cacheWrite;
    const duration = optionalNumber(event.data.duration_ms);
    const iterations = optionalNumber(event.data.iterations);
    if (duration !== undefined) entry.duration_ms = duration;
    if (iterations !== undefined) entry.iterations = iterations;
    byRun.set(event.run_id, entry);
  }
  return byRun;
}

/**
 * Fold raw events into one record per `llm.response`, plus one failed record
 * per `run.failed`. `llm.request` supplies the duration of the following
 * response and the model attribution (its `model` field).
 *
 * This pairing is the **single** source of usage: `run.completed.usage` is never
 * added on top (a retried run would be counted twice). A request that never got
 * a response (the run failed) leaves a `failed` record instead of a usage row —
 * visible in Logs, absent from the token totals, because no usage was reported.
 *
 * A failed run is run-level, not an LLM request. It is counted in summary and
 * appears in Logs with `status=failed` and no counters; `in_flight` marks the
 * case where it died with an unanswered `llm.request`.
 */
export function buildRecords(events: RawEvent[], settings: Settings): UsageRecord[] {
  const records: UsageRecord[] = [];
  const pending = new Map<string, { ts: number; model?: string }>();
  const lastHint = new Map<string, string | undefined>();

  for (const event of events) {
    const key = event.run_id;

    if (event.type === 'llm.request') {
      // `data.model` is the only place a persisted event carries the model:
      // the summary keeps it (`{...data}` passthrough) while `messages` — the
      // old Self Card source — is dropped before the trace is written.
      const hint = optionalString(event.data.model);
      pending.set(key, { ts: event.ts, ...(hint !== undefined ? { model: hint } : {}) });
      lastHint.set(key, hint);
      continue;
    }

    if (event.type === 'llm.response') {
      const usage = isRecord(event.data.usage) ? event.data.usage : undefined;
      const request = pending.get(key);
      pending.delete(key);
      const record: UsageRecord = {
        id: recordId(event),
        ts: event.ts,
        run_id: event.run_id,
        model: modelFor(settings, request?.model),
        status: 'ok',
        ...(optionalString(event.data.session_id) !== undefined
          ? { session_id: optionalString(event.data.session_id) }
          : {}),
        ...(usage !== undefined && optionalNumber(usage.prompt_tokens) !== undefined
          ? { prompt_tokens: optionalNumber(usage.prompt_tokens) }
          : {}),
        ...(usage !== undefined && optionalNumber(usage.completion_tokens) !== undefined
          ? { completion_tokens: optionalNumber(usage.completion_tokens) }
          : {}),
        ...(usage !== undefined && optionalNumber(usage.cache_read_input_tokens) !== undefined
          ? { cache_read_input_tokens: optionalNumber(usage.cache_read_input_tokens) }
          : {}),
        ...(usage !== undefined && optionalNumber(usage.cache_creation_input_tokens) !== undefined
          ? { cache_creation_input_tokens: optionalNumber(usage.cache_creation_input_tokens) }
          : {}),
        // Stage 1 ③：写侧**是否上报**（字段存在即上报）。缺字段 / 响应没带 usage
        // 都记 `false` —— 它与「上报为 0」是两回事，报表侧必须能分开（§3 M3）。
        cache_creation_reported:
          usage !== undefined && optionalNumber(usage.cache_creation_input_tokens) !== undefined,
        ...(request !== undefined && event.ts >= request.ts
          ? { duration_ms: event.ts - request.ts }
          : {}),
      };
      const cost = costFor(record, settings);
      if (cost.cost !== undefined) record.cost = cost.cost;
      if (cost.unpriced) record.unpriced = true;
      records.push(record);
      continue;
    }

    if (event.type === 'run.failed') {
      const inFlight = pending.get(key);
      pending.delete(key);
      records.push({
        id: recordId(event),
        ts: event.ts,
        run_id: event.run_id,
        model: modelFor(settings, inFlight?.model ?? lastHint.get(key)),
        status: 'failed',
        ...(optionalString(event.data.session_id) !== undefined
          ? { session_id: optionalString(event.data.session_id) }
          : {}),
        ...(inFlight !== undefined
          ? {
              in_flight: true,
              ...(event.ts >= inFlight.ts ? { duration_ms: event.ts - inFlight.ts } : {}),
            }
          : {}),
      });
    }
  }

  return records;
}

/** Local calendar day key (`YYYY-MM-DD`). */
export function dayKey(ts: number): string {
  const date = new Date(ts);
  const month = `${date.getMonth() + 1}`.padStart(2, '0');
  const day = `${date.getDate()}`.padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

/**
 * Start of the oldest included calendar day. `days: 1` means "today",
 * `days: 3` means today plus the previous two days.
 *
 * This is the single definition of "the selected range": `index.ts` hands it to
 * `EventStore.loadEvents({ cutoff })` so the *reader* only opens files inside
 * the range, and `filterRunsByDays` applies the same instant to the runs it
 * produced. Both sides must use the same number or a run that ends just after
 * midnight would be read but dropped, or kept but never read.
 */
export function daysCutoff(now: number, days: number): number {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - (days - 1));
  return start.getTime();
}

/**
 * `days` -> the instant a reader windows on; `undefined` means "no lower bound"
 * ("all time"). The one place that mapping exists: `summary`, `leaderboard` and
 * `logs` all resolve their range through `cutoffFor` (`resolveLogsRange` calls it
 * for the `days` branch), so the same `days` value can never mean two different
 * instants on two pages.
 */
export function cutoffFor(now: number, days: number | undefined): number | undefined {
  return days === undefined ? undefined : daysCutoff(now, days);
}

/** The three range parameters `logs` accepts, already type-checked by the RPC layer. */
export interface LogsRangeInput {
  days?: number;
  since?: number;
  until?: number;
}

export type LogsRangeError = 'range_conflict' | 'range_inverted';

/**
 * Where a `logs` request looks, or why it cannot be answered.
 *
 * `days` and `since`/`until` are **mutually exclusive**. They are two different
 * ways to name one range, and `days` is relative to `now`: combining them would
 * produce two lower bounds (`daysCutoff(now, days)` and `since`), and then the
 * coverage the reader reports (`files_in_window`, "N of M session timelines in
 * this range") could not be attributed to one of them. Rejecting the request is
 * clearer than silently preferring one.
 *
 * `since` (or `days`) also becomes the reader's `cutoff`, so the *session* window
 * follows the request; `until` can only prune sessions whose first event proves
 * they start after it (see `LoadOptions` in `store.ts`) and is applied per record
 * in `listLogs`.
 */
export type LogsRange =
  | {
      ok: true;
      /** Lower bound handed to the reader; `undefined` = no lower bound. */
      cutoff?: number;
      /** Record-level bounds, half-open `[since, until)`. */
      since?: number;
      until?: number;
    }
  | { ok: false; code: LogsRangeError; message: string };

export function resolveLogsRange(input: LogsRangeInput, now: number): LogsRange {
  const { days, since, until } = input;
  if (days !== undefined && (since !== undefined || until !== undefined)) {
    return {
      ok: false,
      code: 'range_conflict',
      message: 'days cannot be combined with since/until; send one or the other',
    };
  }
  if (since !== undefined && until !== undefined && since >= until) {
    return {
      ok: false,
      code: 'range_inverted',
      message: 'since must be before until',
    };
  }
  if (days !== undefined) {
    const cutoff = cutoffFor(now, days);
    // `days` is always defined here, so the cutoff exists; keep the compiler
    // honest without a non-null assertion.
    return cutoff === undefined ? { ok: true } : { ok: true, cutoff, since: cutoff };
  }
  return {
    ok: true,
    ...(since !== undefined ? { cutoff: since, since } : {}),
    ...(until !== undefined ? { until } : {}),
  };
}

interface Ratios {
  input_share?: number;
  input_share_unavailable?: CacheUnavailableReason;
  prefix_health?: number;
  prefix_health_unavailable?: CacheUnavailableReason;
}

function totalTokens(bucket: Pick<ModelBucket, 'prompt_tokens' | 'completion_tokens'>): number {
  return bucket.prompt_tokens + bucket.completion_tokens;
}

/** Accumulator for run-level totals (mirrors `Counter`, one level up). */
interface RunTotals {
  requests: number;
  promptTokens: number;
  completionTokens: number;
  cacheRead: number;
  cacheReadReported: boolean;
  cacheWrite: number;
  cacheWriteReported: boolean;
  cost: number;
  pricedRuns: number;
  unpricedRequests: number;
  failedRuns: number;
}

function runTotals(): RunTotals {
  return {
    requests: 0,
    promptTokens: 0,
    completionTokens: 0,
    cacheRead: 0,
    cacheReadReported: false,
    cacheWrite: 0,
    cacheWriteReported: false,
    cost: 0,
    pricedRuns: 0,
    unpricedRequests: 0,
    failedRuns: 0,
  };
}

function addRun(target: RunTotals, run: RunSummary): void {
  target.requests += run.requests;
  target.promptTokens += run.prompt_tokens;
  target.completionTokens += run.completion_tokens;
  if (run.cache_read_input_tokens !== undefined) {
    target.cacheReadReported = true;
    target.cacheRead += run.cache_read_input_tokens;
  }
  if (run.cache_creation_input_tokens !== undefined) {
    target.cacheWriteReported = true;
    target.cacheWrite += run.cache_creation_input_tokens;
  }
  if (run.cost !== undefined) {
    target.cost += run.cost;
    target.pricedRuns += 1;
  }
  target.unpricedRequests += run.unpriced_requests;
  if (run.status === 'failed') target.failedRuns += 1;
}

function runTotalsOf(target: RunTotals): Totals {
  return {
    requests: target.requests,
    prompt_tokens: target.promptTokens,
    completion_tokens: target.completionTokens,
    ...(target.cacheReadReported ? { cache_read_tokens: target.cacheRead } : {}),
    ...(target.cacheWriteReported ? { cache_creation_tokens: target.cacheWrite } : {}),
    failed_runs: target.failedRuns,
  };
}

function runCostOf(target: RunTotals): number | undefined {
  return target.pricedRuns > 0 ? target.cost : undefined;
}

/**
 * Range filter for runs: a run belongs to the range its **end** falls in.
 *
 * `ts_end` (not `ts_start`) because the tokens were produced while the run ran
 * and the index only keeps one instant per run; a run ends when its last record
 * is written. The consequence is documented in the module docs: a run that
 * straddles midnight counts, whole, on the day it finished, while `logs` filters
 * each request by its own `ts`.
 */
export function filterRunsByDays(runs: RunSummary[], now: number, days?: number): RunSummary[] {
  const cutoff = cutoffFor(now, days);
  if (cutoff === undefined) return runs;
  return runs.filter((run) => run.ts_end >= cutoff);
}

/**
 * Per-model run accumulators — the single model-bucketing rule, shared by
 * `by_model`, the leaderboard and the day × model detail. A failed run has no
 * counters; it is a row in Logs, not a model's usage.
 */
function modelTotals(runs: RunSummary[]): Map<string, RunTotals> {
  const totals = new Map<string, RunTotals>();
  for (const run of runs) {
    if (run.requests === 0) continue;
    const target = totals.get(run.model) ?? runTotals();
    addRun(target, run);
    totals.set(run.model, target);
  }
  return totals;
}

/** The DTO cell for one model accumulator (field order is part of the shape). */
function modelBucketOf(model: string, target: RunTotals): ModelBucket {
  const cost = runCostOf(target);
  return {
    model,
    requests: target.requests,
    prompt_tokens: target.promptTokens,
    completion_tokens: target.completionTokens,
    ...(target.cacheReadReported ? { cache_read_tokens: target.cacheRead } : {}),
    ...(target.cacheWriteReported ? { cache_creation_tokens: target.cacheWrite } : {}),
    ...(cost !== undefined ? { cost } : {}),
  };
}

function runBuckets(runs: RunSummary[]): ModelBucket[] {
  const buckets: ModelBucket[] = [];
  for (const [model, target] of modelTotals(runs)) {
    buckets.push(modelBucketOf(model, target));
  }
  buckets.sort(
    (a, b) =>
      totalTokens(b) - totalTokens(a) || b.requests - a.requests || a.model.localeCompare(b.model),
  );
  return buckets;
}

function runRatios(runs: RunSummary[]): Ratios {
  const withRequests = runs.filter((run) => run.requests > 0);
  if (withRequests.length === 0) {
    return { input_share_unavailable: 'no-requests', prefix_health_unavailable: 'no-requests' };
  }
  let promptTotal = 0;
  let readTotal = 0;
  let writeTotal = 0;
  let readReported = false;
  let writeReported = false;
  let reportingRuns = 0;
  for (const run of withRequests) {
    // 分子/分母必须同一个总体：只统计**上报了**缓存字段的 run。
    //
    // 注意「上报了」判的是字段存在（!== undefined），不是「命中 > 0」：
    //   - 支持缓存、这次没命中（cache_read_input_tokens: 0）⇒ **必须留在池里**，
    //     分子加 0、分母照加它的 prompt，这才是正确的命中率；
    //   - 端点不支持缓存、根本不报这个字段 ⇒ 踢出统计池，指标标 no-cache-fields
    //     不可用，**不许**当成 0 命中稀释分母（旧 bug 就是把「观测缺失」当成了
    //     「命中 0」）。
    // TUI 的 cache-metrics 同样是先丢弃未上报的请求再累加 prompt。
    const reportsCache =
      run.cache_read_input_tokens !== undefined || run.cache_creation_input_tokens !== undefined;
    if (!reportsCache) continue;
    reportingRuns += 1;
    promptTotal += run.prompt_tokens;
    if (run.cache_read_input_tokens !== undefined) {
      readReported = true;
      readTotal += run.cache_read_input_tokens;
    }
    if (run.cache_creation_input_tokens !== undefined) {
      writeReported = true;
      writeTotal += run.cache_creation_input_tokens;
    }
  }
  if (reportingRuns === 0) {
    return {
      input_share_unavailable: 'no-cache-fields',
      prefix_health_unavailable: 'no-cache-fields',
    };
  }
  // 整批缓存通路未生效：字段都上报了、prompt 也有量，但 read+write 全为 0。
  // 这不是「单次 run 未命中」（那种 run 留在池里、分子加 0 正常算），而是策略/
  // 开关异常的信号，所以标 zero-denominator 不可用，**不输出 0% 命中率**，
  // 避免把「缓存通路没生效」掩盖成一个看起来很正常的 0%。
  if (readTotal + writeTotal === 0) {
    return {
      input_share_unavailable: 'zero-denominator',
      prefix_health_unavailable: 'zero-denominator',
    };
  }

  const result: Ratios = {};
  // input_share = Σ cache_read / Σ prompt_tokens。对 Anthropic 来说 prompt 含
  // cache_creation，所以它是「缓存读在全部输入里的占比」，比 read/(read+fresh)
  // 略低（写入量越大差得越多）；OpenAI 兼容端没有写入概念，两者相等。
  if (!readReported) {
    result.input_share_unavailable = 'no-cache-fields';
  } else if (promptTotal <= 0) {
    result.input_share_unavailable = 'zero-denominator';
  } else if (promptTotal < readTotal + writeTotal) {
    result.input_share_unavailable = 'prompt-not-inclusive';
  } else {
    result.input_share = readTotal / promptTotal;
  }

  if (!readReported) {
    result.prefix_health_unavailable = 'no-cache-fields';
  } else if (!writeReported) {
    result.prefix_health_unavailable = 'write-not-reported';
  } else {
    result.prefix_health = readTotal / (readTotal + writeTotal);
  }
  return result;
}

/**
 * Summary page DTO, aggregated from run summaries.
 *
 * Runs are the unit because that is what the persistent index stores; the
 * per-request records they came from are what `logs` pages through. Totals stay
 * consistent between the two by construction: both are folded from the same
 * `llm.request` ↔ `llm.response` pairing (`buildRecords`), and neither adds
 * `run.completed.usage`.
 */
export function summarizeRuns(runs: RunSummary[], now: number, days?: number): SummaryResult {
  const filtered = filterRunsByDays(runs, now, days);
  const overall = runTotals();
  // One day grouping feeds both day views: `by_day` folds each group into a
  // `DayBucket`, `by_day_model` splits the same group per model. Day assignment
  // is the run-level one (`dayKey(run.ts_end)`, see `filterRunsByDays`).
  //
  // The cells of one day sum to that day's bucket **only for the `requests`,
  // token and `cost` counters, and only over runs with `requests > 0`**. Two
  // gaps are deliberate, not bugs:
  // - `failed_runs` — cells carry no such field, and zero-request / failed runs
  //   are skipped by `modelTotals`; they stay visible in `by_day.failed_runs`
  //   and `totals.failed_runs`.
  // - `unpriced_requests` — a zero-request unpriced run is counted in
  //   `by_day.unpriced_requests` but enters no cell.
  // Do not assert "sum of cells == bucket" across every field on that basis.
  const dayRuns = new Map<string, RunSummary[]>();
  for (const run of filtered) {
    addRun(overall, run);
    const key = dayKey(run.ts_end);
    const group = dayRuns.get(key);
    if (group === undefined) dayRuns.set(key, [run]);
    else group.push(run);
  }

  const byDay: DayBucket[] = [];
  const byDayModel: DayModelBucket[] = [];
  for (const [date, group] of dayRuns) {
    const target = runTotals();
    for (const run of group) addRun(target, run);
    const cost = runCostOf(target);
    byDay.push({
      date,
      ...runTotalsOf(target),
      ...(cost !== undefined ? { cost } : {}),
      unpriced_requests: target.unpricedRequests,
    });
    for (const [model, modelTarget] of modelTotals(group)) {
      byDayModel.push({
        date,
        ...modelBucketOf(model, modelTarget),
        unpriced_requests: modelTarget.unpricedRequests,
      });
    }
  }
  byDay.sort((a, b) => b.date.localeCompare(a.date));
  // Detail rows read oldest-first; within a day, models are lexicographic.
  byDayModel.sort((a, b) => a.date.localeCompare(b.date) || a.model.localeCompare(b.model));

  const ratios = runRatios(filtered);
  const cost = runCostOf(overall);
  // Stage 1 ③：写侧可见性（**只放顶层**，不进 `by_day` / `by_model` 桶——桶级扩展属
  // 阶段 3 报表批）。**分母 = 有请求的 run 的请求数**（`run.requests` 只在非 failed
  // 记录上累加 ⇒ 即**已应答请求数**，与分子同源，share 不会越界；闸1 S-1）；分母为 0
  // 时整组 `_share` / `fresh_tokens` 省略（不写 0、不写 NaN）。未上报与未知分列。
  let writeUnreported = 0;
  let writeUnknown = 0;
  let answeredRequests = 0;
  let freshTokens = 0;
  for (const run of filtered) {
    if (run.requests <= 0) continue;
    answeredRequests += run.requests;
    writeUnreported += run.cache_write_unreported_requests;
    writeUnknown += run.cache_write_unknown_requests;
    // 与 `costFor` 的 `nonCached` 同口径：未上报的写侧自然**并入 fresh**（按 input 计），
    // 这正是 `fresh_includes_unreported_write` 要标注的偏差方向。
    freshTokens += Math.max(
      0,
      run.prompt_tokens -
        (run.cache_read_input_tokens ?? 0) -
        (run.cache_creation_input_tokens ?? 0),
    );
  }
  return {
    has_data: filtered.some((run) => run.requests > 0 || run.status === 'failed'),
    totals: runTotalsOf(overall),
    by_day: byDay,
    by_model: runBuckets(filtered),
    ...(byDayModel.length > 0 ? { by_day_model: byDayModel } : {}),
    ...ratios,
    ...(cost !== undefined ? { cost } : {}),
    unpriced_requests: overall.unpricedRequests,
    cache_write_unreported_requests: writeUnreported,
    cache_write_unknown_requests: writeUnknown,
    ...(answeredRequests > 0
      ? {
          cache_write_unreported_share: writeUnreported / answeredRequests,
          cache_write_marked_share: (answeredRequests - writeUnknown) / answeredRequests,
          fresh_tokens: freshTokens,
        }
      : {}),
    fresh_includes_unreported_write: writeUnreported > 0,
    fresh_includes_unknown_write: writeUnknown > 0,
  };
}

function compareDesc(a: UsageRecord, b: UsageRecord): number {
  if (a.ts !== b.ts) return b.ts - a.ts;
  return b.id.localeCompare(a.id);
}

function afterCursor(
  record: UsageRecord,
  beforeTs: number | undefined,
  beforeId: string | undefined,
): boolean {
  if (beforeTs === undefined) return true;
  if (record.ts !== beforeTs) return record.ts < beforeTs;
  if (beforeId === undefined) return false;
  return record.id.localeCompare(beforeId) < 0;
}

function toLogItem(record: UsageRecord): LogItem {
  return {
    id: record.id,
    ts: record.ts,
    run_id: record.run_id,
    ...(record.session_id !== undefined ? { session_id: record.session_id } : {}),
    model: record.model,
    status: record.status,
    ...(record.prompt_tokens !== undefined ? { prompt_tokens: record.prompt_tokens } : {}),
    ...(record.completion_tokens !== undefined
      ? { completion_tokens: record.completion_tokens }
      : {}),
    ...(record.cache_read_input_tokens !== undefined
      ? { cache_read_input_tokens: record.cache_read_input_tokens }
      : {}),
    ...(record.cache_creation_input_tokens !== undefined
      ? { cache_creation_input_tokens: record.cache_creation_input_tokens }
      : {}),
    ...(record.cache_creation_reported !== undefined
      ? { cache_creation_reported: record.cache_creation_reported }
      : {}),
    ...(record.duration_ms !== undefined ? { duration_ms: record.duration_ms } : {}),
    ...(record.cost !== undefined ? { cost: record.cost } : {}),
  };
}

export function listLogs(records: UsageRecord[], params: LogsParams): LogsResult {
  const matched = records.filter((record) => {
    // A failed run is a run-level row: it has no counters (no response meant no
    // usage was reported), but it must stay **visible** — a failed request that
    // silently disappeared from the log would look like it never happened.
    // `in_flight` still marks the "died with an unanswered llm.request" case.
    if (params.status !== undefined && record.status !== params.status) return false;
    if (params.session_id !== undefined && record.session_id !== params.session_id) return false;
    if (params.model !== undefined && record.model !== params.model) return false;
    // Range first, then the cursor: a page is always a window of the selected
    // range, so "load more" can never step outside it or repeat a row.
    if (params.since !== undefined && record.ts < params.since) return false;
    if (params.until !== undefined && record.ts >= params.until) return false;
    return afterCursor(record, params.before_ts, params.before_id);
  });
  matched.sort(compareDesc);

  const page = matched.slice(0, params.limit);
  const last = page[page.length - 1];
  const next =
    matched.length > params.limit && last !== undefined
      ? { before_ts: last.ts, before_id: last.id }
      : null;

  return { items: page.map(toLogItem), next_cursor: next };
}

/** Leaderboard page DTO: same run summaries, grouped by model. */
export function leaderboardRuns(runs: RunSummary[], now: number, days?: number): LeaderboardResult {
  return { items: runBuckets(filterRunsByDays(runs, now, days)) };
}
