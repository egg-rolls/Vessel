/**
 * The heavy half of the plugin: read the session timelines, fold them into
 * request records and run summaries, aggregate, and report how much of the data
 * that answer actually covers.
 *
 * It lives in its own module for one reason: it is what runs **inside the worker
 * thread** (worker.ts). Reading and parsing hundreds of megabytes of NDJSON
 * blocks whatever thread it happens on, so on the main thread it would freeze the
 * host's event loop; here it is off to the side and the host only ever sees the
 * finished DTO.
 *
 * The same class is also the documented **fallback** path: some embedders cannot
 * spawn a worker (single-threaded runtime, restricted sandbox, load failure), and
 * a plugin that answers slowly with correct numbers is better than one that
 * crashes. worker-client.ts decides which path to use and says so in
 * SourceCoverage.worker.
 *
 * State kept here: the event store (its per-session cache is the whole point of
 * "second request reads zero bytes") and the run-index memo. The main thread
 * keeps none of it.
 */
import {
  buildRecords,
  buildRunSummaries,
  type LeaderboardResult,
  type LogsParams,
  type LogsResult,
  leaderboardRuns,
  listLogs,
  repriceRuns,
  type SourceCoverage,
  type SummaryResult,
  summarizeRuns,
} from './aggregate.js';
import {
  EventStore,
  type IndexedSession,
  type RunSummary,
  readUsageIndex,
  type SessionFile,
  type SessionScan,
  type Settings,
  scanSessions,
  sourceSignature,
  writeUsageIndex,
} from './store.js';

/** What the Logs page asks for: a page of request rows inside an optional range. */
export interface LogsQuery {
  kind: 'logs';
  params: LogsParams;
  /** Reader lower bound (the resolved start of the range). */
  cutoff?: number;
  /** Reader upper bound hint; the record filter itself is in LogsParams. */
  until?: number;
}

export interface SummaryQuery {
  kind: 'summary';
  now: number;
  days?: number;
}

export interface LeaderboardQuery {
  kind: 'leaderboard';
  now: number;
  days?: number;
}

export type UsageQuery = LogsQuery | SummaryQuery | LeaderboardQuery;

export type UsageResult =
  | { kind: 'summary'; dto: SummaryResult }
  | { kind: 'leaderboard'; dto: LeaderboardResult }
  | { kind: 'logs'; dto: LogsResult };

/** One answer plus the coverage/metrics that explain how it was produced. */
export interface QueryOutcome {
  result: UsageResult;
  source: SourceCoverage;
}

/** How long a freshly read/built run set is reused without re-fingerprinting. */
const INDEX_MEMO_MS = 1_500;

interface RunSnapshot {
  runs: RunSummary[];
  source: SourceCoverage;
}

/**
 * How long the worker may sit idle before it is torn down.
 *
 * The caches die with the thread, and the persistent index makes a restart cheap
 * (one stat sweep when nothing changed), so an idle window is pure memory
 * savings. Five minutes is long enough that a user paging through Logs keeps the
 * warm worker, short enough that an idle desktop gets its ~100 MiB back.
 */
export const WORKER_IDLE_MS = 5 * 60_000;

export class QueryRuntime {
  readonly store = new EventStore();
  /** Runs behind the last run snapshot (diagnostics: the worker reply carries it). */
  lastRunCount = 0;
  private settings: Settings = { prices: {} };
  private dataDir: string | undefined;
  private memo: { at: number; signature: string; snapshot: RunSnapshot } | undefined;
  private indexWarningLogged = false;

  /** Point the runtime at a data dir and a price table (plugin.activate). */
  init(dataDir: string, settings: Settings): void {
    if (this.dataDir !== dataDir) {
      // A different data dir means different timelines: the cache and the index
      // memo describe sessions that are no longer the ones behind this path.
      this.store.reset();
      this.memo = undefined;
    }
    this.dataDir = dataDir;
    this.settings = settings;
  }

  /** Drop every cache (plugin.deactivate / a fresh activation). */
  reset(): void {
    this.store.reset();
    this.memo = undefined;
  }

  /** Answer one query. Never throws for a "no data" case; throws only on bugs/IO.
   *
   * `deadline` (absolute ms) is the cooperative budget: the read loops stop
   * opening new sessions at that instant and answer with the complete session
   * units read so far, flagged through the existing coverage fields
   * (`files_truncated` / `truncated`). Truncation is always at a session
   * boundary — never half a record. Omitted means "no cooperative deadline"
   * (the byte/memory caps still apply).
   */
  async query(query: UsageQuery, deadline?: number): Promise<QueryOutcome> {
    if (this.dataDir === undefined) throw new Error('plugin is not activated');
    const started = Date.now();
    if (query.kind === 'logs') return this.logs(query, started, deadline);
    const scan = await scanSessions(this.dataDir);
    const snapshot = await this.loadRuns(scan, deadline);
    const withMetrics = (source: SourceCoverage): SourceCoverage => ({
      ...source,
      ...degradationOf({
        dirs: scan.dirs,
        legacy: scan.legacy,
        readable: scan.files.length,
      }),
      duration_ms: Date.now() - started,
    });
    if (query.kind === 'summary') {
      return {
        result: { kind: 'summary', dto: summarizeRuns(snapshot.runs, query.now, query.days) },
        source: withMetrics(snapshot.source),
      };
    }
    return {
      result: {
        kind: 'leaderboard',
        dto: leaderboardRuns(snapshot.runs, query.now, query.days),
      },
      source: withMetrics(snapshot.source),
    };
  }

  /** Logs: per-request rows, so this is the path that has to read events. */
  private async logs(query: LogsQuery, started: number, deadline?: number): Promise<QueryOutcome> {
    const dataDir = this.dataDir as string;
    const peeksBefore = this.store.firstLinePeeks;
    const loaded = await this.store.loadEvents(dataDir, {
      ...(query.cutoff !== undefined ? { cutoff: query.cutoff } : {}),
      ...(query.until !== undefined ? { until: query.until } : {}),
      ...(deadline !== undefined ? { deadline } : {}),
    });
    const records = buildRecords(loaded.events, this.settings);
    const dto = listLogs(records, query.params);
    return {
      result: { kind: 'logs', dto },
      source: {
        ...coverageOf(loaded),
        ...degradationOf({
          dirs: loaded.dirs_total,
          legacy: loaded.legacy_files,
          readable: loaded.files_total,
        }),
        peeked: this.store.firstLinePeeks - peeksBefore,
        duration_ms: Date.now() - started,
      },
    };
  }

  /**
   * Run summaries for summary/leaderboard: the persisted index when it still
   * describes the sessions on disk, otherwise a rebuild — **per session**.
   *
   * The index is a cache, not the truth: each session row group is trusted only
   * when its `(size, mtime)` stamp equals the timeline's right now. Anything else
   * - missing file, older version, corrupt line, a newly appended session, a
   * deleted session - is re-read from that session only, and the rest of the rows
   * are carried over untouched. That is what keeps a query bounded: after the
   * first build, a query reads the sessions that moved (typically one, <= its own
   * timeline), not the whole corpus.
   *
   * A rebuild that had to **partially read a session** (tail truncation) is
   * **not** persisted, so short rows can never masquerade as complete later.
   * A rebuild the deadline stopped **between sessions** persists a **merge**:
   * the complete rows it read, the carried-over rows whose stamps still match,
   * **and the previous index's rows for every on-disk session it did not reach**
   * (kept at their old stamps, so the next query re-reads the ones that moved).
   * A truncated sweep therefore never regresses the persisted index — it can
   * only add to it — and an empty sweep can never overwrite a `runs > 0` index
   * (the empty-index → empty-cache → empty-again loop). That is how a cold
   * corpus converges to a full answer instead of truncating forever *or*
   * starving the pages with a confident zero.
   *
   * Two cold-start guarantees close the loop's remaining entry point — a first
   * query with **no usable previous index** on a slow disk:
   * - the **newest stale session is always read to completion** even when the
   *   deadline expired before the first read (minimum-read guarantee, K >= 1,
   *   newest-first), so a first query answers with recent data, not a zero;
   * - a sweep that completed **no session read** never persists an index,
   *   whatever the previous index held, and an **incomplete sweep that found no
   *   runs** never seeds an empty index on a cold start (an empty write would
   *   become the next query's cache and restart the loop from scratch).
   */
  private async loadRuns(scan: SessionScan, deadline?: number): Promise<RunSnapshot> {
    const dataDir = this.dataDir as string;
    const signature = sourceSignature(scan.sources);

    const memo = this.memo;
    const fresh =
      memo !== undefined && memo.signature === signature && Date.now() - memo.at < INDEX_MEMO_MS;
    if (fresh && memo !== undefined) {
      // A truncated snapshot is reused ONLY by a caller whose cooperative
      // budget has already expired (a sibling queued behind the sweep that
      // produced it — it cannot do better than the rows just read). A caller
      // with a live budget falls through and retries the sessions not reached,
      // which is how a cold corpus converges to a full answer.
      const expiredBudget = deadline !== undefined && Date.now() >= deadline;
      if (memo.snapshot.source.files_truncated !== true || expiredBudget) {
        // Answered from memory: this call touched no event byte. The rest of the
        // coverage is structural (how many sessions the snapshot accounts for),
        // so it stays true; `bytes_read` does not.
        this.lastRunCount = memo.snapshot.runs.length;
        return { runs: memo.snapshot.runs, source: { ...memo.snapshot.source, bytes_read: 0 } };
      }
    }

    const indexed = await readUsageIndex(dataDir);
    const previous = new Map<string, IndexedSession>(
      (indexed?.sessions ?? []).map((session) => [session.id, session]),
    );

    // Reuse everything whose stamp still matches; re-read the rest. Sessions in
    // the index that are gone simply do not appear in `scan.files`, which is how
    // a deleted session leaves the totals.
    const merged: IndexedSession[] = [];
    const stale: SessionFile[] = [];
    for (const file of scan.files) {
      const old = previous.get(file.id);
      if (old !== undefined && old.size === file.size && old.mtime === Math.floor(file.mtimeMs)) {
        merged.push(old);
        continue;
      }
      stale.push(file);
    }

    let bytesRead = 0;
    let partial = 0;
    let timedOut = false;
    const refreshed = new Set<string>();
    // Cold-start minimum-read guarantee: the **newest** stale session is always
    // read to completion, even when the deadline already expired before the
    // sweep opened its first file (queue wait behind an abandoned job, a slow
    // stat sweep on a big corpus). A first query must answer with the most
    // recent data — never with a confident zero produced by a budget that ran
    // out before any read. `stale` is newest-mtime-first (scanSessions order),
    // so the floor is exactly "the newest K, K >= 1".
    //
    // K adapts to the measured throughput in the only direction that is safe:
    // while the budget is live the loop reads as many newest-first sessions as
    // fit (bytes read / elapsed time decides naturally, re-checked per session);
    // once the budget is spent the floor keeps exactly one guaranteed read. The
    // floor's overshoot is bounded by a single session read — the same bound the
    // cooperative design already accepts for the in-flight session — so the
    // 8.5 s client backstop still answers before the host's 10 s kill.
    const MIN_NEWEST_READS = 1;
    for (const file of stale) {
      // Cooperative deadline: stop opening sessions at this instant. Everything
      // merged so far is a set of *complete* units (carried-over index rows plus
      // whole sessions read); the sessions not reached are reported through
      // files_truncated below — never half a record, never a silent drop.
      if (deadline !== undefined && Date.now() >= deadline && refreshed.size >= MIN_NEWEST_READS) {
        timedOut = true;
        break;
      }
      const read = await this.store.readSession(file);
      bytesRead += read.bytes_read;
      if (read.partial) partial += 1;
      const runs = repriceRuns(
        buildRunSummaries(buildRecords(read.events, this.settings)),
        this.settings,
      );
      merged.push({ id: file.id, size: file.size, mtime: Math.floor(file.mtimeMs), runs });
      refreshed.add(file.id);
    }

    // A deadline that stopped the sweep must not drop what the previous index
    // already knew about sessions still on disk: every stale session the sweep
    // did not reach keeps its old rows **at their old (size, mtime) stamps**.
    // An unchanged file's rows are still exact; a changed file's old stamps do
    // not match, so the next query with a live budget re-reads it. The persisted
    // index is then a merge that never regresses over the previous one for
    // on-disk sessions — a truncated sweep can only add coverage, never empty it.
    let carriedForward = 0;
    if (timedOut) {
      for (const file of stale) {
        if (refreshed.has(file.id)) continue;
        const old = previous.get(file.id);
        if (old !== undefined) {
          merged.push(old);
          carriedForward += 1;
        }
      }
    }

    const runs: RunSummary[] = [];
    for (const session of merged) {
      for (const run of session.runs) runs.push(run);
    }
    this.lastRunCount = runs.length;

    const complete = partial === 0 && !timedOut;
    // Coverage stays honest about what is *fresh*: carried-forward rows describe
    // the previous index's stamps, not this call's read, so they do not count
    // toward files_read (they are still served, and files_truncated says so).
    const freshFiles = merged.length - carriedForward;
    const snapshot: RunSnapshot = {
      runs,
      source: {
        truncated: !complete,
        files_truncated: timedOut,
        partial_files: partial,
        files_read: timedOut ? freshFiles : scan.files.length,
        files_in_window: scan.files.length,
        files_total: scan.files.length,
        bytes_read: bytesRead,
        peeked: 0,
      },
    };
    // Persist the *complete session rows* even when the deadline stopped the
    // sweep early: every persisted row carries its own (size, mtime) stamp, so
    // the next query reuses these sessions and reads only the ones not reached
    // — a cold corpus converges to a full answer on the second query instead of
    // truncating at the same fraction forever. What must NEVER be persisted is
    // a per-session partial read (tail truncation): those rows are short, and
    // a stamp would hide that. Missing sessions cannot masquerade as complete:
    // absent stamps are re-read by the next call.
    //
    // Hard guard: an empty result must never overwrite an index that has runs.
    // The carry-forward above already makes a truncated sweep a merge, but this
    // is the belt-and-braces floor against the production incident (a budget-
    // exhausted sweep persisted runs:0 over runs:7682, and every later query
    // then read the empty index as its cache and stayed empty): with no rows to
    // write and rows on disk, keep the file — the next query re-reads the
    // sessions from the timelines, which are the source of truth.
    const previousRuns = indexed?.header.runs ?? 0;
    const wouldEmptyExisting = runs.length === 0 && previousRuns > 0;
    // Cold-start guard, independent of the previous index: a sweep that
    // completed **no session read at all** must not persist anything, even when
    // the previous index is absent or empty (previousRuns === 0). Writing an
    // empty index here would become the next query's "cache" and restart the
    // empty-answer loop from a cold start — the production incident's starting
    // point. The minimum-read guarantee above makes this unreachable in the
    // normal path; the guard keeps it unreachable by construction.
    const zeroReads = stale.length > 0 && refreshed.size === 0;
    // An incomplete sweep that found no runs must not seed an empty index either
    // (cold start, previousRuns === 0): the floor read may legitimately land on a
    // session without usage, and persisting runs:0 there would hand the next
    // query an empty "cache" again. A *complete* sweep finding nothing is an
    // honest empty corpus and may initialize the index.
    const emptyIncomplete = runs.length === 0 && !complete;
    if (
      partial === 0 &&
      stale.length > 0 &&
      !wouldEmptyExisting &&
      !zeroReads &&
      !emptyIncomplete
    ) {
      try {
        await writeUsageIndex(dataDir, merged, scan.sources);
      } catch (error) {
        // The index is an optimisation: failing to write it must not fail the RPC.
        if (!this.indexWarningLogged) {
          this.indexWarningLogged = true;
          const reason = error instanceof Error ? error.message : String(error);
          process.stderr.write(`[usage] usage index not written: ${reason}\n`);
        }
      }
    } else if (wouldEmptyExisting && !this.indexWarningLogged) {
      this.indexWarningLogged = true;
      process.stderr.write(
        `[usage] usage index kept: an empty sweep must not overwrite ${previousRuns} indexed runs\n`,
      );
    } else if (zeroReads && !this.indexWarningLogged) {
      this.indexWarningLogged = true;
      process.stderr.write(
        '[usage] usage index not written: the sweep completed no session read (budget exhausted before the first file); the existing index is kept\n',
      );
    } else if (emptyIncomplete && !this.indexWarningLogged) {
      this.indexWarningLogged = true;
      process.stderr.write(
        '[usage] usage index not written: an incomplete sweep found no runs; no empty index is seeded on a cold start\n',
      );
    }
    // Memoize even a deadline-truncated snapshot: a sibling query queued behind
    // this one (its budget already spent) reuses these rows instead of starting
    // a sweep it cannot finish; a later query with a live budget retries the
    // sessions not reached (see the memo gate above).
    this.memo = { at: Date.now(), signature, snapshot };
    return snapshot;
  }
}

/**
 * The source's state, shared by both read paths (see `SourceCoverage`).
 *
 * The degradation probe: "there are session directories, but not one of them has
 * a timeline I can read" is **not** "you have no usage". Pre-0.54 sessions (only
 * `events.ndjson`) are exactly that case — Vessel cannot parse them any more —
 * and they are counted so the pages can say what is missing instead of rendering
 * a confident zero.
 *
 * `dirs` = session directories on disk, `readable` = how many have a timeline,
 * `legacy` = how many are pre-0.54 leftovers.
 */
export function degradationOf(counts: {
  dirs: number;
  legacy: number;
  readable: number;
}): Pick<SourceCoverage, 'source_retired' | 'unreadable_sessions'> {
  const retired = counts.readable === 0 && counts.dirs > 0;
  return {
    ...(retired ? { source_retired: true } : {}),
    ...(counts.legacy > 0 ? { unreadable_sessions: counts.legacy } : {}),
  };
}

/** Reader coverage in the DTO shape, without the metrics. */
export function coverageOf(loaded: {
  truncated: boolean;
  files_truncated: boolean;
  partial_files: number;
  files_covered: number;
  files_in_window: number;
  files_total: number;
  bytes_read: number;
}): SourceCoverage {
  return {
    truncated: loaded.truncated,
    files_truncated: loaded.files_truncated,
    partial_files: loaded.partial_files,
    files_read: loaded.files_covered,
    files_in_window: loaded.files_in_window,
    files_total: loaded.files_total,
    bytes_read: loaded.bytes_read,
  };
}
