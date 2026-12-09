/**
 * run 级孤儿收口扫（q-zombie-runs-finalize-hardening · M-2）。
 *
 * ## 为什么需要（决定性缺口·根因报告 §1.2）
 *
 * 既有收口 `session-liveness.reconcileStaleSessions` 是**会话级**的：只扫
 * `SessionState.status === 'running'` 的会话、只收口该会话的 `last_run_id`。
 * 生产 190 个僵死 run 的形态恰恰是 **`status=running` 的 RunRecord 挂在
 * `status=cancelled` ＋ `last_run_id=None` 的会话下** ⇒ 会话态闸直接跳过、即便走到
 * run 维度也找不到那一条 ⇒ **永不被收口**。
 *
 * 本模块把收口下沉到 **run 维度**：扫 `RunRecordStore` 里 `status=running` 的记录本身，
 * **不论会话态、不论是不是 `last_run_id`**，逐条判死、落终态。
 *
 * ## 判死（主判据＝lease·与 resume-guard v2 同口径）
 *
 * 对每条 running run（取其 `session_id` / `run_id`）：
 * 1. **SessionLease**（`inspectSessionLease`）＋**run 写锁**（`inspectSessionLock('run')`）
 *    ＋**session 写锁**（`inspectSessionLock('session')`）：**任一 `live` / `unparseable`
 *    ⇒ 跳过**（真在飞 / 写入中 ⇒ 保守放行，绝不误伤）。写侧比读侧更保守：
 *    resume-guard v2 把 lease `unparseable` 归入「lease 不可得」走时间兜底，这里则一律跳过
 *    （`unparseable` 只在 `SESSION_LOCK_UNPARSEABLE_GRACE_MS` 宽限内出现，过后
 *    `inspectSessionLease` 自己就会返回 `stale`，所以不会永久挡死）。
 * 2. **lease `stale` ⇒ 判死**（主判据：进程级证据，与状态/时间无关）。
 * 3. **lease `absent`（不可得：memory / 0.34 前 / 未接 lease）⇒ 时间兜底**：
 *    `updated_at` age > 24h 或 `created_at` age > 7d ⇒ 判死；否则跳过。
 *    **时间只兜底、不作主判据**（main 裁：`updated_at` 不感知状态翻转，「复活」run 的
 *    `updated_at` 可以很老）。
 *
 * 判活口径全部来自 `lease-service` / `session-lock` 的只读探针，本模块不引入第二套
 * pid / TTL 判据，也不自造 tenantDir 解析（由调用方注入）。
 *
 * ## 终态（main 裁·硬）
 *
 * - 终态＝`failed` ＋ `error_envelope{code:process_lost, category:internal, phase:run,
 *   retryable:false}`（**不可 resume**：`isResumableStatus` 只接受 `running|interrupted`）。
 * - **永不写 `interrupted` 补僵死**（`interrupted` 只保留既有安全点 / 优雅中断语义）。
 * - 若该 `run_id` 尚无终态事件（`run.failed` / `run.completed` / `run.cancelled`）⇒ 追加一条
 *   `run.failed`（与 `session-liveness` 的 process_lost 事件同形）并同步 `event_cursor`；
 *   已有终态事件 ⇒ 只同步游标，不重复追加。
 *
 * ## 幂等（main 裁·硬·三条）
 *
 * ① 已终态行不改写：写前（**run 锁内**）`load` 重读，`status !== 'running'` ⇒ 跳过；
 * ② `usage` 不二次累加：新记录由重读到的记录展开，`usage` 逐字保留；
 * ③ `error_envelope` 首次写入为准：已有 envelope ⇒ 不覆盖（`error` 同口径）。
 * ⇒ 同一 run 连续收口两次，第二次零改动（状态行 / usage / envelope 逐字节不变）。
 *
 * ## 护栏（有界·可关）
 *
 * - 检测**不用** `RunRecordStore.list()`（本身全量读盘，`limit` 在全扫后才应用，
 *   `MAX_LIMIT=200` 会让计数失真）：改用 M-4 同款**有界目录 sweep**——文件名模式预筛
 *   （`*.json` 且非点文件，atomic-write 的 `.<name>.<uuid>.tmp` 天然排除）＋内存滚动游标
 *   ＋ `maxRecords` / `timeoutMs` 上限。一轮扫完才从头再来，部分 sweep 的账不作数。
 * - 判死探针按批并发（只读）；**落终态串行**（写 + 事件 append 有界，最坏超出时间预算
 *   不超过一批）。
 * - 单 run 失败只记日志、绝不阻断其它 run 与本轮 sweep。
 * - 全部可调项走 `VESSEL_STALE_RUN_RECONCILE_*` env（与 M-4 的 `VESSEL_STALE_RUN_*` 同族）。
 *   **默认关闭**：开启即会把存量僵死 run 落终态＝状态面生产写，属 ops/用户授权范畴
 *   （存量清理须快照 / dry-run）；代码能力先就绪，由 canary / ops 显式开启。
 *   `VESSEL_STALE_RUN_RECONCILE_DRY_RUN=1` ⇒ 只判死、只记日志、**零写**（不取锁、不
 *   append、不 save），供 ops 先数候选。
 *
 * @module vessel/run/orphan-run-reconciler
 */

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type ErrorEnvelope,
  forEachBounded,
  type Logger,
  type RunRecord,
  type RunRecordStore,
  type SessionEventLogPort,
} from '../../packages/core/src/index';
import { logEvent } from '../../packages/serve/src/log-event';
import {
  acquireSessionLock,
  inspectSessionLock,
  SessionLockedError,
} from '../session/session-lock';
import { inspectSessionLease } from './lease-service';

/** 崩溃 run 的统一错误文本（与 `session-liveness` 的 process_lost 收口同字）。 */
const RUN_LOST_ERROR = 'run lost: owning process exited before completion';

/** 会话终态事件名（既有事件面，不新增；与 `session-liveness` 同集）。 */
const TERMINAL_EVENT_TYPES: ReadonlySet<string> = new Set([
  'run.completed',
  'run.failed',
  'run.cancelled',
]);

/**
 * 缺省护栏 / 阈值（**卡与就绪包里要写的可调项单源**）。
 *
 * - `intervalMs` 60s：周期（与 M-4 巡检同量级；两者互不依赖，各扫各的）。
 * - `maxRecords` 1000 / `timeoutMs` 2000：每周期读盘上限与时间预算（同 M-4：NTFS +
 *   杀软下约 2.5ms/文件，16 路一批；到点即停并保留游标，下周期续扫）。
 * - `updatedAfterMs` 24h：**仅 lease 不可得时**的时间兜底（不采 1h：run JSON 低频落盘，
 *   1h 会误伤长时在飞 / 等授权 run）。
 * - `createdAfterMs` 7d：同上（长任务 `created_at` 老 ≠ 死）。
 */
export const ORPHAN_RUN_RECONCILE_DEFAULTS = {
  intervalMs: 60_000,
  maxRecords: 1000,
  timeoutMs: 2_000,
  updatedAfterMs: 24 * 60 * 60 * 1000,
  createdAfterMs: 7 * 24 * 60 * 60 * 1000,
} as const;

/** 全部可调项的 env 名（与 M-4 同族；不改配置文件面）。 */
const ENV_KEYS = {
  enabled: 'VESSEL_STALE_RUN_RECONCILE',
  dryRun: 'VESSEL_STALE_RUN_RECONCILE_DRY_RUN',
  intervalMs: 'VESSEL_STALE_RUN_RECONCILE_INTERVAL_MS',
  maxRecords: 'VESSEL_STALE_RUN_RECONCILE_MAX_RECORDS',
  timeoutMs: 'VESSEL_STALE_RUN_RECONCILE_TIMEOUT_MS',
  updatedAfterMs: 'VESSEL_STALE_RUN_RECONCILE_UPDATED_AFTER_MS',
  createdAfterMs: 'VESSEL_STALE_RUN_RECONCILE_CREATED_AFTER_MS',
} as const;

/** 读盘的并发度（与 M-4 / core `file-backend` 同一取值）。 */
const READ_CONCURRENCY = 16;

/** 一批的记录数：超时检查 / 落终态串行的粒度（最坏超出预算 ≤ 一批）。 */
const READ_BATCH = 16;

/** `reconcile.failed` 的 error 文本上限（脱敏后仍保留可诊断性）。 */
const ERROR_TEXT_MAX = 120;

/**
 * 脱敏：路径 / 文件名 / run_id 一律替换为 `[redacted]`。
 *
 * 与 M-4 `run.stale.inspect.failed` 的 `error` 脱敏同口径（`stale-run-inspector.describeError`；
 * 那边的实现是模块私有的，这里留一份等价副本，避免为一个正则改动已合入模块的导出面）。
 * 保留 errno `code` 前缀（如 `ENOENT:`）以便诊断。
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

/** 僵死 run 的终态 envelope（main 裁：不可 resume）。 */
function processLostEnvelope(): ErrorEnvelope {
  return { error_code: 'process_lost', category: 'internal', phase: 'run', retryable: false };
}

/** 判死依据（可观测：写进日志与就绪包读数）。 */
type DeathBasis = 'lease_stale' | 'updated_at_stale' | 'created_at_stale';

/** 判死结论 */
type Verdict =
  | { dead: true; basis: DeathBasis }
  | {
      dead: false;
      reason:
        | 'no_identity'
        | 'lease_live'
        | 'lease_unparseable'
        | 'run_lock_live'
        | 'run_lock_unparseable'
        | 'session_lock_live'
        | 'session_lock_unparseable'
        | 'lease_absent_recent';
    };

/** 解析后的护栏 / 阈值 */
interface OrphanRunReconcileSettings {
  enabled: boolean;
  dryRun: boolean;
  intervalMs: number;
  maxRecords: number;
  timeoutMs: number;
  updatedAfterMs: number;
  createdAfterMs: number;
}

/** 只取判据要用的字段（内容预筛：不是 run 记录 / 非 running 一律不进判死路径）。 */
interface RunRecordHead {
  run_id: string;
  session_id: string;
  status: string;
  created_at: number;
  updated_at: number;
}

/** 一轮 sweep 的游标与账（**不落盘**） */
interface Sweep {
  index: number;
  names: readonly string[];
  cursor: number;
  /** 本次 sweep 累计读过的记录数（含非 running；一轮扫完归零） */
  scanned: number;
  /** 形状非法 / 读失败 */
  skipped: number;
}

/** 一轮（一个 cycle）的读数 */
export interface OrphanRunReconcileCycle {
  sweep: number;
  /** 本次 sweep 累计已读记录数（含非 running；部分 sweep 下 < total） */
  scanned: number;
  running: number;
  live: number;
  recent: number;
  /** 判死并**成功落终态**的 run 数（dry-run 下恒为 0） */
  finalized: number;
  /** 判死但被 dry-run / 写失败挡下的数量（dry-run 下＝候选数） */
  candidates: number;
  errors: number;
  partial: boolean;
  durationMs: number;
  total: number;
  dryRun: boolean;
}

/** 收口装配项 */
export interface OrphanRunReconcilerOptions {
  /** run 记录目录（`<data_dir>/runs`）；只读扫 + 经 store 写 */
  dir: string;
  /** lease / 锁根目录（`tenantPaths.root`） */
  tenantDir: string;
  /** run 记录 store（`load` 锁内重读 / `save` 落终态）；与 EU 同一实例 */
  runStore: RunRecordStore;
  /** 会话事件写口；缺省时不追加 `run.failed`（只落 RunRecord 终态） */
  eventLog?: SessionEventLogPort;
  logger: Logger;
  /** env 覆盖（缺省 `process.env`） */
  env?: Record<string, string | undefined>;
  /** 时钟；测试注入固定 NOW */
  now?: () => number;
  /** 主机名；缺省 `os.hostname()`（由探针内部取） */
  hostname?: string;
  /** pid 存活探测；锁与租约共用同一份 */
  isPidAlive?: (pid: number) => boolean;
}

/** 收口句柄 */
export interface OrphanRunReconcilerHandle {
  /** 停表；在飞的一轮跑完不再起新一轮（幂等） */
  stop(): void;
  /** 立即跑一轮（启动 sweep 已自动跑过一次）；返回本轮读数 */
  runCycle(): Promise<OrphanRunReconcileCycle>;
}

/** 同进程同目录只装一个（多 runtime 装配同一 `runs/` 时不重复收口）。 */
const activeDirs = new Set<string>();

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

function isEnabledFlag(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const value = raw.trim().toLowerCase();
  return value === '1' || value === 'on' || value === 'true' || value === 'yes';
}

function resolveSettings(env: Record<string, string | undefined>): OrphanRunReconcileSettings {
  const defaults = ORPHAN_RUN_RECONCILE_DEFAULTS;
  return {
    // **默认关闭**（见模块头「护栏」）：开启＝状态面生产写（存量僵死 run 会被收口）。
    enabled: isEnabledFlag(env[ENV_KEYS.enabled]) && !isDisabled(env[ENV_KEYS.enabled]),
    dryRun: isEnabledFlag(env[ENV_KEYS.dryRun]),
    // 下限 1s：防手滑把周期配成忙等
    intervalMs: positiveInt(env[ENV_KEYS.intervalMs], defaults.intervalMs, 1_000),
    maxRecords: positiveInt(env[ENV_KEYS.maxRecords], defaults.maxRecords, 1),
    timeoutMs: positiveInt(env[ENV_KEYS.timeoutMs], defaults.timeoutMs, 0),
    updatedAfterMs: positiveInt(env[ENV_KEYS.updatedAfterMs], defaults.updatedAfterMs, 1),
    createdAfterMs: positiveInt(env[ENV_KEYS.createdAfterMs], defaults.createdAfterMs, 1),
  };
}

/** 形状非法 / 损坏一律当作「不是 run 记录」（与 `FileRunRecordStore.load` 的宽松语义一致）。 */
function asRunRecordHead(value: unknown): RunRecordHead | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.status !== 'string') return undefined;
  const runId = record.run_id;
  const sessionId = record.session_id;
  const createdAt = record.created_at;
  const updatedAt = record.updated_at;
  if (typeof runId !== 'string' || runId === '') return undefined;
  if (typeof sessionId !== 'string' || sessionId === '') return undefined;
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) return undefined;
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) return undefined;
  return {
    run_id: runId,
    session_id: sessionId,
    status: record.status,
    created_at: createdAt,
    updated_at: updatedAt,
  };
}

/**
 * 启动周期收口（node / CLI 层装配一次）。
 *
 * 返回 `undefined` = 未装配：未显式开启（`VESSEL_STALE_RUN_RECONCILE` 缺省关闭）、
 * 目录为空串、或同进程同目录已装过一个。启动时**先同步跑一轮**（有界：受
 * `maxRecords` / `timeoutMs` 约束；一轮扫不完的由后续周期续扫），随后按 `intervalMs` 起周期。
 * 定时器 `.unref()` ⇒ 不挂住 headless / smoke / 一次性 CLI。
 */
export async function startOrphanRunReconciler(
  options: OrphanRunReconcilerOptions,
): Promise<OrphanRunReconcilerHandle | undefined> {
  const settings = resolveSettings(options.env ?? process.env);
  if (!settings.enabled) return undefined;
  const dir = options.dir;
  if (dir.trim() === '') return undefined;
  if (activeDirs.has(dir)) return undefined;
  activeDirs.add(dir);

  const now = options.now ?? Date.now;
  const probeOptions = {
    now,
    ...(options.hostname !== undefined ? { hostname: options.hostname } : {}),
    ...(options.isPidAlive !== undefined ? { isPidAlive: options.isPidAlive } : {}),
  };

  let stopped = false;
  let running = false;
  let sweep: Sweep | undefined;
  let sweepSeq = 0;
  let cycleSeq = 0;
  let lastFailureEmitAt = 0;

  const beginSweep = async (): Promise<void> => {
    // 只列名字（不 stat、不读内容）；排序只为游标在跨周期之间稳定。
    const entries = await readdir(dir);
    const names = entries.filter((name) => name.endsWith('.json') && !name.startsWith('.')).sort();
    sweepSeq += 1;
    sweep = { index: sweepSeq, names, cursor: 0, scanned: 0, skipped: 0 };
  };

  /**
   * 单条判死（只读探针；不取锁、不写）。
   *
   * `ignoreRunLock`：落终态时我们**自己**持有该 run 的写锁，探针必然读到 `live`
   * ——锁内复查时必须跳过这一项，否则每条判死都会把自己判成「在飞」（保留 lease /
   * session 锁 / 时间兜底三项，仍能挡住并发复活）。
   */
  const judge = async (
    head: RunRecordHead,
    flags: { ignoreRunLock?: boolean } = {},
  ): Promise<Verdict> => {
    if (head.session_id === '' || head.run_id === '') return { dead: false, reason: 'no_identity' };

    // 1) SessionLease：0.34 Stage 3 起 session 级排他在租约上，正常跑着的 run 不持文件锁。
    //    live / unparseable（宽限内写入中）⇒ 保守跳过。
    const lease = await inspectSessionLease(options.tenantDir, head.session_id, probeOptions);
    if (lease.state === 'live') return { dead: false, reason: 'lease_live' };
    if (lease.state === 'unparseable') return { dead: false, reason: 'lease_unparseable' };

    // 2) run / session 写锁（resume 只持 run 锁；旧版运行时持 session 长锁）。
    if (flags.ignoreRunLock !== true) {
      const runLock = await inspectSessionLock(options.tenantDir, 'run', head.run_id, probeOptions);
      if (runLock.state === 'live') return { dead: false, reason: 'run_lock_live' };
      if (runLock.state === 'unparseable') return { dead: false, reason: 'run_lock_unparseable' };
    }
    const sessionLock = await inspectSessionLock(
      options.tenantDir,
      'session',
      head.session_id,
      probeOptions,
    );
    if (sessionLock.state === 'live') return { dead: false, reason: 'session_lock_live' };
    if (sessionLock.state === 'unparseable') {
      return { dead: false, reason: 'session_lock_unparseable' };
    }

    // 3) 主判据：lease stale（记录可解析但不代表活写者：released / 过期 / 同主机死 pid）。
    if (lease.state === 'stale') return { dead: true, basis: 'lease_stale' };

    // 4) lease absent（不可得）⇒ 时间兜底；**时间不作主判据**（updated_at 不感知状态翻转）。
    const nowMs = now();
    if (nowMs - head.updated_at > settings.updatedAfterMs) {
      return { dead: true, basis: 'updated_at_stale' };
    }
    if (nowMs - head.created_at > settings.createdAfterMs) {
      return { dead: true, basis: 'created_at_stale' };
    }
    return { dead: false, reason: 'lease_absent_recent' };
  };

  /**
   * 落终态（串行；锁内重读 + 复查，幂等三约束见模块头）。
   *
   * 返回 `'finalized'`＝本次写了终态；`'skipped'`＝锁内发现已终态 / 已活；`'error'`＝失败。
   */
  const finalize = async (head: RunRecordHead): Promise<'finalized' | 'skipped' | 'error'> => {
    let lock: Awaited<ReturnType<typeof acquireSessionLock>> | undefined;
    try {
      lock = await acquireSessionLock({
        tenantDir: options.tenantDir,
        kind: 'run',
        id: head.run_id,
        ...probeOptions,
      });
    } catch (error) {
      // 抢不到 run 锁＝有别的写者（resume / 另一实例）正在处理 ⇒ 本轮放行，下轮再看。
      if (error instanceof SessionLockedError) return 'skipped';
      throw error;
    }

    try {
      // ① 锁内重读：并发修复 / 正常结束已抢先 ⇒ 不改写已终态行。
      const fresh = await options.runStore.load(head.run_id);
      if (fresh === null || fresh.status !== 'running') return 'skipped';

      // 锁内复查探针：探针到抢锁之间 run 可能又活起来（新 run 只取租约，不挡 run 锁）。
      const recheck = await judge(
        {
          run_id: fresh.run_id,
          session_id: fresh.session_id,
          status: fresh.status,
          created_at: fresh.created_at,
          updated_at: fresh.updated_at,
        },
        { ignoreRunLock: true },
      );
      if (!recheck.dead) return 'skipped';

      // 事件：该 run_id 已有终态事件 ⇒ 只同步游标；否则追加一条 run.failed（best-effort）。
      let cursor = fresh.event_cursor;
      let appended = false;
      if (options.eventLog !== undefined) {
        try {
          const records = await options.eventLog.read(fresh.session_id);
          const hasTerminal = records.some(
            (entry) => entry.run_id === fresh.run_id && TERMINAL_EVENT_TYPES.has(entry.type),
          );
          if (hasTerminal) {
            cursor = records.reduce((max, entry) => Math.max(max, entry.seq), 0);
          } else {
            const ts = now();
            const envelope = processLostEnvelope();
            const record = await options.eventLog.append({
              session_id: fresh.session_id,
              run_id: fresh.run_id,
              ts,
              type: 'run.failed',
              data: {
                run_id: fresh.run_id,
                session_id: fresh.session_id,
                error: RUN_LOST_ERROR,
                duration_ms: Math.max(0, ts - fresh.created_at),
                error_code: envelope.error_code,
                category: envelope.category,
                phase: envelope.phase,
                retryable: envelope.retryable,
              },
            });
            cursor = record.seq;
            appended = true;
          }
        } catch (error) {
          // 事件面是 best-effort 审计：读/写失败不阻断终态落库（否则一条坏时间线会永久挡死收口）。
          options.logger.warn('run orphan reconcile: event append failed', {
            run_id: fresh.run_id,
            session_id: fresh.session_id,
            error: describeError(error),
          });
        }
      }

      // ②③ usage 逐字保留（展开重读到的记录）；error / error_envelope 首次写入为准。
      const finalized: RunRecord = {
        ...fresh,
        status: 'failed',
        error: fresh.error ?? RUN_LOST_ERROR,
        error_envelope: fresh.error_envelope ?? processLostEnvelope(),
        updated_at: now(),
        ...(cursor !== undefined ? { event_cursor: cursor } : {}),
      };
      await options.runStore.save(finalized);

      logEvent('warn', 'run.orphan.finalized', {
        run_id: fresh.run_id,
        session_id: fresh.session_id,
        basis: recheck.basis,
        status: 'failed',
        error_code: 'process_lost',
        appended_event: appended,
        ...(cursor !== undefined ? { event_cursor: cursor } : {}),
      });
      return 'finalized';
    } finally {
      await lock.release();
    }
  };

  /** 检测批：并发读 + 并发判死，返回候选（dead）与读数。 */
  const inspectBatch = async (
    batch: readonly string[],
    stats: OrphanRunReconcileCycle,
    current: Sweep,
  ): Promise<Array<{ head: RunRecordHead; basis: DeathBasis }>> => {
    const candidates: Array<{ head: RunRecordHead; basis: DeathBasis }> = [];
    await forEachBounded(batch, READ_CONCURRENCY, async (name) => {
      let head: RunRecordHead | undefined;
      try {
        head = asRunRecordHead(JSON.parse(await readFile(join(dir, name), 'utf8')));
      } catch {
        // 读不到 / 解析失败 / 读到一半被删：一律跳过并计数（不逐文件打日志，避免刷屏）。
        current.skipped += 1;
        return;
      }
      if (head === undefined) {
        current.skipped += 1;
        return;
      }
      if (head.status !== 'running') return;
      stats.running += 1;
      try {
        const verdict = await judge(head);
        if (verdict.dead) candidates.push({ head, basis: verdict.basis });
        else if (verdict.reason === 'no_identity') current.skipped += 1;
        else if (verdict.reason === 'lease_absent_recent') stats.recent += 1;
        else stats.live += 1;
      } catch (error) {
        stats.errors += 1;
        options.logger.warn('run orphan reconcile: probe failed', {
          run_id: head.run_id,
          session_id: head.session_id,
          error: describeError(error),
        });
      }
    });
    return candidates;
  };

  const cycle = async (): Promise<OrphanRunReconcileCycle> => {
    const stats: OrphanRunReconcileCycle = {
      sweep: sweep?.index ?? 0,
      scanned: 0,
      running: 0,
      live: 0,
      recent: 0,
      finalized: 0,
      candidates: 0,
      errors: 0,
      partial: false,
      durationMs: 0,
      total: 0,
      dryRun: settings.dryRun,
    };
    if (stopped || running) return stats;
    running = true;
    cycleSeq += 1;
    const startedAt = performance.now();
    let cycleReads = 0;
    let failure: unknown;
    try {
      if (sweep === undefined) await beginSweep();
      const current = sweep;
      if (current !== undefined) {
        stats.sweep = current.index;
        while (current.cursor < current.names.length) {
          if (stopped) break;
          if (cycleReads >= settings.maxRecords) {
            stats.partial = true;
            break;
          }
          if (settings.timeoutMs > 0 && performance.now() - startedAt >= settings.timeoutMs) {
            stats.partial = true;
            break;
          }
          const size = Math.min(READ_BATCH, settings.maxRecords - cycleReads);
          const batch = current.names.slice(current.cursor, current.cursor + size);
          const candidates = await inspectBatch(batch, stats, current);
          current.cursor += batch.length;
          current.scanned += batch.length;
          cycleReads += batch.length;

          // 落终态**串行**（写 + 事件 append 有界）；最坏超出时间预算 ≤ 这一批。
          for (const candidate of candidates) {
            if (stopped) break;
            // 逐条前查一次时间预算：事件面读整份时间线（O(会话)）是最贵的一步，不能只在
            // 批次边界查。超出即停 ⇒ 本批剩下的候选留到下一轮完整 sweep 再收口（不丢，
            // 记录仍是 running，判据每轮重算）。
            if (settings.timeoutMs > 0 && performance.now() - startedAt >= settings.timeoutMs) {
              stats.partial = true;
              break;
            }
            stats.candidates += 1;
            if (settings.dryRun) {
              logEvent('warn', 'run.orphan.candidate', {
                run_id: candidate.head.run_id,
                session_id: candidate.head.session_id,
                basis: candidate.basis,
                dry_run: true,
              });
              continue;
            }
            try {
              const outcome = await finalize(candidate.head);
              if (outcome === 'finalized') stats.finalized += 1;
            } catch (error) {
              stats.errors += 1;
              options.logger.warn('run orphan reconcile: finalize failed', {
                run_id: candidate.head.run_id,
                session_id: candidate.head.session_id,
                basis: candidate.basis,
                error: describeError(error),
              });
            }
          }
        }
        stats.scanned = current.scanned;
        stats.total = current.names.length;
      }
    } catch (error) {
      // 列目录失败等：丢弃本轮游标，下周期重新开始（绝不半途沿用坏游标）。
      failure = error;
      sweep = undefined;
    } finally {
      running = false;
    }

    stats.durationMs = Math.round(performance.now() - startedAt);

    if (failure !== undefined) {
      const nowMs = Date.now();
      if (lastFailureEmitAt === 0 || nowMs - lastFailureEmitAt >= settings.intervalMs) {
        lastFailureEmitAt = nowMs;
        logEvent('warn', 'run.orphan.reconcile.failed', {
          sweep: sweepSeq,
          error: describeError(failure),
        });
      }
      return stats;
    }

    // 成本 / 覆盖观测：首轮 info（证明已装配），其后 debug（默认不输出，不刷屏）。
    logEvent(cycleSeq === 1 ? 'info' : 'debug', 'run.orphan.reconcile', {
      sweep: stats.sweep,
      cycle_reads: cycleReads,
      scanned: stats.scanned,
      total: stats.total,
      running: stats.running,
      live: stats.live,
      recent: stats.recent,
      candidates: stats.candidates,
      finalized: stats.finalized,
      errors: stats.errors,
      partial: stats.partial,
      dry_run: settings.dryRun,
      duration_ms: stats.durationMs,
      interval_ms: settings.intervalMs,
      max_records: settings.maxRecords,
      timeout_ms: settings.timeoutMs,
    });

    // 一轮扫完 ⇒ 从头再来（下一周期重新列目录，捡到新增的 run 记录）。
    if (sweep !== undefined && sweep.cursor >= sweep.names.length) sweep = undefined;
    return stats;
  };

  // 启动 sweep：同步跑一轮（有界；扫不完的下周期续扫）。失败不阻断启动。
  await cycle();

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
    runCycle: cycle,
  };
}
