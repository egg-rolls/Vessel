/**
 * run 级**只读**巡检（q-zombie-runs-finalize-hardening · M-4）。
 *
 * 目的：让「僵死 run 面」先可观测——统计 `status=running` 且时间戳超阈值的 run，
 * 按 agent / day 聚合成**结构化告警**，为 M-2 / M-1 提供判据与验收基线。
 *
 * ## 零写（硬纪律）
 *
 * 全模块只有两个读调用：`readdir` 与 `readFile`。不写任何 run 记录、不改 session 状态、
 * 不持写锁 / data-lock、不建任何文件（含游标），因此**不阻塞** resume 与写入路径。
 * 告警走既有结构化日志中枢（`logEvent` → core log-hub），**不新增告警通道**。
 *
 * ## 判据与硬约束
 *
 * - 判据固定 `status=running`；两档阈值：`updated_at` age > 1h 与 `created_at` age > 7d
 *   （诊断口径，缺省值见 {@link STALE_RUN_INSPECT_DEFAULTS}）。
 * - **`updated_at` 不感知状态翻转**（外部写者翻转 status 而不动 `updated_at` ⇒「复活」run 的
 *   `updated_at` 可以很老）。所以时间口径**只作观测/兜底，不是主判据**（主判据＝lease）；
 *   告警里 `basis=time` 显式标注这一点，避免被读成「已确认僵死」。
 * - 判据已固定 `status=running` ⇒ `by_status` 恒为 `{running: n}`，故**不输出**（纯冗余）。
 * - 告警**不含** `run_id` / `session_id` / token / 凭据 / 目录路径；`by_agent` / `by_day`
 *   各截断到 8 个键（其余并入 `other`），单行有界。
 *
 * ## 成本护栏（生产 `runs/` 9631 个文件）
 *
 * 1. **不得每周期全量读取**。`FileRunRecordStore.list()` 本身就是全量读盘（`limit` 在全扫之后
 *    才应用，且 `MAX_LIMIT=200` 会让计数失真）⇒ 本模块**不用** store 端口，自己按目录扫。
 * 2. **预筛＝文件名模式**：`*.json` 且非点文件（atomic-write 的 temp 名为
 *    `.{basename}.{uuid}.tmp`，点开头且 `.tmp` 结尾，天然排除；rename 原子 ⇒ 不会读到半个文件）。
 *    **mtime / 大小不能作排除预筛**：status 在文件内容里；且因 `updated_at` 不感知翻转，
 *    「刚被重写（mtime 新）但 `updated_at` 仍老」的复活 run 正是要抓的对象，mtime 排除会漏。
 *    `runs/` 无索引、文件名（`<run_id>.json`）不含状态 ⇒ 内容必须读，护栏只能落在分片 + 上限 + 超时。
 * 3. **分片**：内存滚动游标（不落盘）。每周期最多读 `maxRecords`（N）条、到 `timeoutMs`（T）
 *    即停并保留游标，下周期续扫；**一轮扫完才判定告警**（部分 sweep 的计数必然低估 ⇒ 不发）。
 * 4. 每周期成本上界＝`min(N, T)`；超时按 16 路一批检查，超出上界 ≤ 一批（16 个文件）。
 *
 * @module vessel/run/stale-run-inspector
 */

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { forEachBounded } from '../../packages/core/src/index';
import { logEvent } from '../../packages/serve/src/log-event';

/** 巡检档位：`updated` = `updated_at` 超阈值；`created` = `created_at` 超阈值。 */
type StaleTier = 'updated' | 'created';

const TIERS: readonly StaleTier[] = ['updated', 'created'];

/**
 * 缺省护栏 / 阈值（**卡与就绪包里要写的可调项单源**）。
 *
 * - `intervalMs` 60s：周期；首轮也在 interval 之后起（不抢启动 IO）。
 * - `maxRecords` 1000：每周期最多读多少条记录（硬上限）。
 * - `timeoutMs` 2000：每周期时间预算（到点即停，游标保留）；配 0 = 不设时间预算（只受 N 约束）。
 *   N 与 T 谁先到谁生效——生产 NTFS + 杀软下实测 16 路约 2.5ms/文件（core `file-backend`
 *   startup-obs 读数：344 壳 5.0s → 0.86s），T 会先到；无杀软 / 热缓存（约 0.2ms/文件）则 N 先到。
 * - `updatedAfterMs` 1h / `createdAfterMs` 7d：诊断口径的两档阈值。
 * - `alertMinIntervalMs` 15min：告警硬限频；`alertRepeatMs` 6h：状态未变时的重复心跳。
 */
export const STALE_RUN_INSPECT_DEFAULTS = {
  intervalMs: 60_000,
  maxRecords: 1000,
  timeoutMs: 2_000,
  updatedAfterMs: 3_600_000,
  createdAfterMs: 604_800_000,
  alertMinIntervalMs: 900_000,
  alertRepeatMs: 21_600_000,
} as const;

/** 全部可调项的 env 名（不改配置文件面：新增 config key 要动 validator / 能力审批＝生产配置面）。 */
const ENV_KEYS = {
  enabled: 'VESSEL_STALE_RUN_INSPECT',
  intervalMs: 'VESSEL_STALE_RUN_INTERVAL_MS',
  maxRecords: 'VESSEL_STALE_RUN_MAX_RECORDS',
  timeoutMs: 'VESSEL_STALE_RUN_TIMEOUT_MS',
  updatedAfterMs: 'VESSEL_STALE_RUN_UPDATED_AFTER_MS',
  createdAfterMs: 'VESSEL_STALE_RUN_CREATED_AFTER_MS',
  alertMinIntervalMs: 'VESSEL_STALE_RUN_ALERT_MIN_INTERVAL_MS',
  alertRepeatMs: 'VESSEL_STALE_RUN_ALERT_REPEAT_MS',
} as const;

/** 读盘的并发度（与 core `file-backend` 的 sweep 同一取值：再高没有增量收益）。 */
const READ_CONCURRENCY = 16;

/** 超时检查的粒度：一批读完再查一次时钟 ⇒ 超出上界 ≤ 一批。 */
const READ_BATCH = 16;

/** `by_agent` / `by_day` 各保留的键数（其余并入 `other`），保证单行有界。 */
const AGGREGATE_KEY_CAP = 8;

/** 解析后的护栏 / 阈值 */
interface StaleRunInspectSettings {
  enabled: boolean;
  intervalMs: number;
  maxRecords: number;
  timeoutMs: number;
  updatedAfterMs: number;
  createdAfterMs: number;
  alertMinIntervalMs: number;
  alertRepeatMs: number;
}

/** 一档的聚合账（只在内存里活一轮 sweep） */
interface TierAggregate {
  count: number;
  oldestAgeMs: number;
  byAgent: Map<string, number>;
  byDay: Map<string, number>;
}

/** 一轮全量 sweep 的游标与账（**不落盘**） */
interface Sweep {
  index: number;
  names: readonly string[];
  cursor: number;
  reads: number;
  skipped: number;
  /** 各周期实际花掉的读盘时间累计（成本观测用） */
  activeMs: number;
  tiers: Record<StaleTier, TierAggregate>;
}

/** 每档的告警去重 / 限频状态 */
interface TierAlertState {
  signature: string;
  lastEmitAt: number;
  lastCount: number;
}

/** 只取判据要用的 4 个字段（不碰 usage / error / metadata ⇒ 不可能带出 token 或凭据）。 */
interface RunRecordLike {
  status: string;
  agent_id?: string;
  created_at: number;
  updated_at: number;
}

/** 巡检装配项 */
export interface StaleRunInspectorOptions {
  /** run 记录目录（`<data_dir>/runs`）；**只读** */
  dir: string;
  /** env 覆盖（缺省 `process.env`）；node 子进程继承父进程 env（node-supervisor 透传） */
  env?: Record<string, string | undefined>;
}

/** 巡检句柄 */
export interface StaleRunInspectorHandle {
  /** 停表；已在飞的一趟读完后不再发任何事件（幂等） */
  stop(): void;
}

/** 同进程同目录只装一个巡检（多 runtime 装配同一 `runs/` 时不重复告警）。 */
const activeDirs = new Set<string>();

function emptyTier(): TierAggregate {
  return { count: 0, oldestAgeMs: 0, byAgent: new Map(), byDay: new Map() };
}

function positiveInt(raw: string | undefined, fallback: number, min: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.floor(parsed));
}

function isDisabled(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const value = raw.trim().toLowerCase();
  return value === 'off' || value === '0' || value === 'false' || value === 'no';
}

function resolveSettings(env: Record<string, string | undefined>): StaleRunInspectSettings {
  const defaults = STALE_RUN_INSPECT_DEFAULTS;
  return {
    enabled: !isDisabled(env[ENV_KEYS.enabled]),
    // 下限 1s：防手滑把周期配成忙等
    intervalMs: positiveInt(env[ENV_KEYS.intervalMs], defaults.intervalMs, 1_000),
    maxRecords: positiveInt(env[ENV_KEYS.maxRecords], defaults.maxRecords, 1),
    timeoutMs: positiveInt(env[ENV_KEYS.timeoutMs], defaults.timeoutMs, 0),
    updatedAfterMs: positiveInt(env[ENV_KEYS.updatedAfterMs], defaults.updatedAfterMs, 1),
    createdAfterMs: positiveInt(env[ENV_KEYS.createdAfterMs], defaults.createdAfterMs, 1),
    alertMinIntervalMs: positiveInt(
      env[ENV_KEYS.alertMinIntervalMs],
      defaults.alertMinIntervalMs,
      0,
    ),
    alertRepeatMs: positiveInt(env[ENV_KEYS.alertRepeatMs], defaults.alertRepeatMs, 0),
  };
}

/** 形状非法 / 损坏一律当作「不是 run 记录」（与 `FileRunRecordStore.load` 的宽松语义一致）。 */
function asRunRecordLike(value: unknown): RunRecordLike | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.status !== 'string') return undefined;
  const createdAt = record.created_at;
  const updatedAt = record.updated_at;
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) return undefined;
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) return undefined;
  const agentId = record.agent_id;
  return {
    status: record.status,
    created_at: createdAt,
    updated_at: updatedAt,
    ...(typeof agentId === 'string' && agentId !== '' ? { agent_id: agentId } : {}),
  };
}

/** `by_day` 的键：UTC 日期（`created_at` 口径，见模块头「判据与硬约束」）。 */
function dayKey(timestamp: number): string {
  const at = new Date(timestamp);
  const iso = Number.isNaN(at.getTime()) ? '' : at.toISOString();
  return iso === '' ? 'unknown' : iso.slice(0, 10);
}

function addToTier(tier: TierAggregate, agent: string, day: string, ageMs: number): void {
  tier.count += 1;
  if (ageMs > tier.oldestAgeMs) tier.oldestAgeMs = ageMs;
  tier.byAgent.set(agent, (tier.byAgent.get(agent) ?? 0) + 1);
  tier.byDay.set(day, (tier.byDay.get(day) ?? 0) + 1);
}

/** 取前 `cap` 个键（计数降序、同值键名升序 ⇒ 稳定），其余并入 `other`。 */
function topEntries(source: Map<string, number>, cap: number): Record<string, number> {
  const sorted = [...source.entries()].sort(
    (left, right) => right[1] - left[1] || (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0),
  );
  const out: Record<string, number> = {};
  let other = 0;
  for (const [index, entry] of sorted.entries()) {
    if (index < cap) out[entry[0]] = entry[1];
    else other += entry[1];
  }
  if (other > 0) out.other = other;
  return out;
}

function roundHours(ageMs: number): number {
  return Math.round((ageMs / 3_600_000) * 10) / 10;
}

/** `inspect.failed` 的 error 文本上限（脱敏后仍保留可诊断性）。 */
const ERROR_TEXT_MAX = 120;
/**
 * 脱敏：路径 / 文件名 / run_id 一律替换为 `[redacted]`。
 *
 * `run.stale.inspect.failed` 的 `error` 是本模块唯一可能带目录路径与 `<run_id>.json`
 * 全路径的字段（readdir / readFile 失败的 message 通常含路径）——与「告警不含
 * run_id / session_id / token / 凭据 / 目录路径」的自述不符，故在此统一脱敏
 * （M-7）。保留 errno `code` 前缀（如 `ENOENT:`）以便诊断。
 */
const SENSITIVE_TOKEN =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b[\w.-]+\.(?:json|jsonl|tsv|txt|log|db)\b|[^\s"']*[\\/][^\s"']*/gi;

function describeError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown } | null | undefined)?.code;
  const sanitized = raw.replace(SENSITIVE_TOKEN, '[redacted]').replace(/\s+/g, ' ').trim();
  const head =
    sanitized.length > ERROR_TEXT_MAX ? `${sanitized.slice(0, ERROR_TEXT_MAX)}…` : sanitized;
  return typeof code === 'string' && code !== '' ? `${code}: ${head}` : head;
}

/**
 * 启动周期巡检（node/CLI 层装配一次）。
 *
 * 返回 `undefined` = 未装配：显式关闭（`VESSEL_STALE_RUN_INSPECT=off`）、目录为空串、
 * 或同进程同目录已装过一个。定时器 `.unref()` ⇒ 不挂住 headless / smoke / 一次性 CLI；
 * 首轮在 `intervalMs` 之后才起，不与启动 IO 抢。
 */
export function startStaleRunInspector(
  options: StaleRunInspectorOptions,
): StaleRunInspectorHandle | undefined {
  const settings = resolveSettings(options.env ?? process.env);
  if (!settings.enabled) return undefined;
  const dir = options.dir;
  if (dir.trim() === '') return undefined;
  if (activeDirs.has(dir)) return undefined;
  activeDirs.add(dir);

  let stopped = false;
  let running = false;
  let sweep: Sweep | undefined;
  let sweepSeq = 0;
  let cycleSeq = 0;
  let lastFailureEmitAt = 0;
  const alerts: Record<StaleTier, TierAlertState> = {
    updated: { signature: '', lastEmitAt: 0, lastCount: 0 },
    created: { signature: '', lastEmitAt: 0, lastCount: 0 },
  };

  const beginSweep = async (): Promise<void> => {
    // 只列名字（不 stat、不读内容）；排序只为游标在跨周期之间稳定。
    const entries = await readdir(dir);
    const names = entries.filter((name) => name.endsWith('.json') && !name.startsWith('.')).sort();
    sweepSeq += 1;
    sweep = {
      index: sweepSeq,
      names,
      cursor: 0,
      reads: 0,
      skipped: 0,
      activeMs: 0,
      tiers: { updated: emptyTier(), created: emptyTier() },
    };
  };

  const readOne = async (name: string, current: Sweep): Promise<void> => {
    try {
      const raw = await readFile(join(dir, name), 'utf8');
      const record = asRunRecordLike(JSON.parse(raw));
      if (record === undefined) {
        current.skipped += 1;
        return;
      }
      if (record.status !== 'running') return;
      const now = Date.now();
      const agent = record.agent_id ?? 'unknown';
      const day = dayKey(record.created_at);
      const updatedAge = now - record.updated_at;
      if (updatedAge > settings.updatedAfterMs) {
        addToTier(current.tiers.updated, agent, day, updatedAge);
      }
      const createdAge = now - record.created_at;
      if (createdAge > settings.createdAfterMs) {
        addToTier(current.tiers.created, agent, day, createdAge);
      }
    } catch {
      // 读不到 / 解析失败 / 读到一半被删：一律跳过并计数（不逐文件打日志，避免刷屏）。
      current.skipped += 1;
    }
  };

  /** 一轮扫完 ⇒ 逐档判定告警（去重 + 限频）。 */
  const finalize = (current: Sweep): void => {
    const now = Date.now();
    for (const tier of TIERS) {
      const aggregate = current.tiers[tier];
      const state = alerts[tier];
      if (aggregate.count === 0) {
        // 只在「从有到无」的迁移上发一次 cleared；长期为零不刷。
        if (state.lastCount > 0 && now - state.lastEmitAt >= settings.alertMinIntervalMs) {
          logEvent('info', 'run.stale.cleared', {
            tier,
            basis: 'time',
            count: 0,
            files: current.names.length,
            skipped: current.skipped,
            sweep_ms: current.activeMs,
          });
          state.signature = '';
          state.lastEmitAt = now;
          state.lastCount = 0;
        }
        continue;
      }
      const byAgent = topEntries(aggregate.byAgent, AGGREGATE_KEY_CAP);
      const byDay = topEntries(aggregate.byDay, AGGREGATE_KEY_CAP);
      const signature = JSON.stringify([tier, aggregate.count, byAgent, byDay]);
      const changed = signature !== state.signature;
      const repeatDue = now - state.lastEmitAt >= settings.alertRepeatMs;
      const rateOk = now - state.lastEmitAt >= settings.alertMinIntervalMs;
      // 被限频压住时**不更新**签名 / 时间 ⇒ 这次变化在下一个 sweep 仍会被判定（不丢事件）。
      if (!rateOk || !(changed || repeatDue)) continue;
      logEvent('warn', 'run.stale.detected', {
        tier,
        basis: 'time',
        count: aggregate.count,
        oldest_age_hours: roundHours(aggregate.oldestAgeMs),
        by_agent: byAgent,
        by_day: byDay,
        files: current.names.length,
        skipped: current.skipped,
        sweep_ms: current.activeMs,
      });
      state.signature = signature;
      state.lastEmitAt = now;
      state.lastCount = aggregate.count;
    }
  };

  const cycle = async (): Promise<void> => {
    if (stopped || running) return;
    running = true;
    cycleSeq += 1;
    const startedAt = performance.now();
    let cycleReads = 0;
    let partial = false;
    let failure: unknown;
    try {
      if (sweep === undefined) await beginSweep();
      const current = sweep;
      if (current !== undefined) {
        while (current.cursor < current.names.length) {
          if (cycleReads >= settings.maxRecords) {
            partial = true;
            break;
          }
          if (settings.timeoutMs > 0 && performance.now() - startedAt >= settings.timeoutMs) {
            partial = true;
            break;
          }
          const size = Math.min(READ_BATCH, settings.maxRecords - cycleReads);
          const batch = current.names.slice(current.cursor, current.cursor + size);
          await forEachBounded(batch, READ_CONCURRENCY, (name) => readOne(name, current));
          current.cursor += batch.length;
          current.reads += batch.length;
          cycleReads += batch.length;
        }
      }
    } catch (error) {
      // 列目录失败等：丢弃本轮游标，下周期重新开始（绝不半途沿用坏游标）。
      failure = error;
      sweep = undefined;
    } finally {
      running = false;
    }

    const durationMs = Math.round(performance.now() - startedAt);
    const current = sweep;
    if (current !== undefined) current.activeMs += durationMs;
    if (stopped) return;

    if (failure !== undefined) {
      const now = Date.now();
      if (lastFailureEmitAt === 0 || now - lastFailureEmitAt >= settings.alertMinIntervalMs) {
        lastFailureEmitAt = now;
        logEvent('warn', 'run.stale.inspect.failed', {
          sweep: sweepSeq,
          error: describeError(failure),
        });
      }
      return;
    }

    // 成本 / 覆盖观测：首轮 info（证明巡检已装配），其后 debug（默认不输出，不刷屏）。
    logEvent(cycleSeq === 1 ? 'info' : 'debug', 'run.stale.inspect', {
      sweep: current?.index ?? 0,
      cycle_reads: cycleReads,
      scanned: current?.cursor ?? 0,
      total: current?.names.length ?? 0,
      partial,
      skipped: current?.skipped ?? 0,
      duration_ms: durationMs,
      interval_ms: settings.intervalMs,
      max_records: settings.maxRecords,
      timeout_ms: settings.timeoutMs,
    });

    if (current !== undefined && current.cursor >= current.names.length) {
      finalize(current);
      sweep = undefined;
    }
  };

  const timer = setInterval(() => {
    void cycle();
  }, settings.intervalMs);
  timer.unref();

  return {
    stop(): void {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      activeDirs.delete(dir);
    },
  };
}
