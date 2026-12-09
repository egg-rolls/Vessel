/**
 * run 终态收口（**源头 proactive** 与 **反应式 reconcile** 共用的唯一落库实现）。
 *
 * ## 为什么有这个模块（q-zombie-orphan-origin-prevention · R-12 修序②）
 *
 * 根因报告（`docs/dev/reports/q-zombie-runs-root-cause-backend-arch-lead.md` §1.2）坐实的
 * 僵死形态是「**run 记录停在 `running`，会话面已经是 `cancelled` / 无 `last_run_id`**」。
 * 反应式兜底（M-2 `src/run/orphan-run-reconciler.ts`）能扫掉存量，但**源头仍在产生**：
 *
 * 1. **close 路径先释放租约、后让在飞 run 落终态**。`AgentService.disposeAgentBodies`
 *    只 `runtime.cancel()`（抛 abort，不 await），紧接着 `disposeEntry` → `EU.dispose`
 *    → `releaseLeases()`。`release` 会把 SessionLease 的 `fence` **+1**
 *    （`src/run/lease-service.ts` release 注释与实现）。在飞 run 随后 unwind 进
 *    `finalizeFailure` / `finalizeRun` 的 failed/cancelled/interrupted 分支，那些分支
 *    用 `writeRunRecord(..., bestEffort = true)` 落终态，而 `RunJournal.saveCheckpoint`
 *    的 fencing 闸判 `record.fencing_token < fenceOf('session', ...)` ⇒ 命中
 *    **`stale_fence`，且 `bestEffort` 把它静默吞掉**（不写盘、不抛错）。结果：
 *    RunRecord 永停 `running`，会话面照旧落终态 ⇒ 背离，且**零错误可见**。
 *    （机制由 `scripts/tests/zombie-origin-prevention.test.ts` 的 fencing 组逐字锁住。）
 * 2. 在飞 run 若卡在**在途工具**（工具从不被 abort 打断），只发 abort 也永远等不到
 *    终态 ⇒ 同一个背离。
 *
 * 本模块因此提供两件事：
 *
 * - {@link settleRunningRecordAsLost}：把一条 `running` 记录落成 `failed` ＋
 *   `error_envelope{process_lost}`（**不可 resume**）的唯一实现 —— M-2 与源头收口
 *   共用同一份「幂等三约束」代码，不写第二套。
 * - {@link settleAbandonedRun}（源头 proactive）：**只在明确的 abandon 点**（agent
 *   close / body dispose —— 会话/成员被关掉、run 被抛下）被调用，把该 body 在飞 run
 *   的记录收口。**没有定时器、没有全量扫**：不 cancel/close 的在飞 run 永远不会走到
 *   这里（负控由调用点结构保证，函数内再加锁内复查与归属校验兜住并发）。
 *
 * ## 终态（main 裁·硬）
 *
 * - `failed` ＋ `error_envelope{code:process_lost, category:internal, phase:run,
 *   retryable:false}`。`isResumableStatus` 只接受 `running|interrupted` ⇒ 本终态**不可
 *   resume**。
 * - **永不写 `interrupted` 补僵死**：`interrupted` 是安全点暂停 / 优雅中断的语义，只由
 *   core 的 `finalizeRun` 在生产路径写。本模块只写 `failed`。
 *
 * ## 幂等（main 裁·三条·逐条落在代码里）
 *
 * ① **不改写已终态行**：写前在 **run 写锁内** `load` 重读，`status !== 'running'` ⇒ 原样
 *   返回 `already_terminal`（零写）；
 * ② **不二次累加 usage**：新记录整体**展开重读到的记录**（`{...fresh}`），`usage` /
 *    `iteration` / `fencing_token` / `metadata` 逐字保留；
 * ③ **`error_envelope` 首次写入为准**：`fresh.error_envelope ?? processLostEnvelope()`
 *    （`error` 同口径），已有 envelope ⇒ 一个字都不改。
 *
 * ⇒ 同一 run 连续收口两次，第二次零改动（记录字节 / usage / envelope 完全不变、事件
 * 不重复追加）。`M-2` 的反应式扫再叠一层也是零改动（同一份实现）。
 *
 * ## 并发（fail-closed）
 *
 * 收口前抢 **run 写锁**（`kind: 'run'`，与 resume 同一把）：抢不到 ⇒ `busy`，不猜、不写。
 * 另外两道可选护栏：
 * - `expect_session_id`：记录上的 `session_id` 与调用方声明的会话不一致 ⇒ `mismatch`
 *   （防止拿着 A 会话的 close 去收 B 会话的 run）；
 * - `fencing_token` ＋ `fenceOf`：`fenceOf('session', ...)` 已经越过调用方手里的 token
 *   ⇒ `superseded`（别人接管了这条会话 ⇒ 那条 run 归别人管，绝不越权收口）。
 *
 * @module vessel/run/run-settlement
 */

import {
  type ErrorEnvelope,
  type LeaseKind,
  type Logger,
  type RunRecord,
  type RunRecordStore,
  type SessionEventLogPort,
} from '../../packages/core/src/index';
import { acquireSessionLock, SessionLockedError } from '../session/session-lock';

/** 崩死 run 的统一错误文本（与 `session-liveness` / M-2 收口同字）。 */
export const RUN_LOST_ERROR = 'run lost: owning process exited before completion';

/** 会话终态事件名（既有事件面，不新增；与 `session-liveness` 同集）。 */
export const TERMINAL_RUN_EVENT_TYPES: ReadonlySet<string> = new Set([
  'run.completed',
  'run.failed',
  'run.cancelled',
]);

/** 僵死 run 的终态 envelope（main 裁：`failed` ＋ `process_lost` ⇒ 不可 resume）。 */
export function processLostEnvelope(): ErrorEnvelope {
  return { error_code: 'process_lost', category: 'internal', phase: 'run', retryable: false };
}

/** 落终态所需的写口（M-2 与源头收口共用）。 */
export interface RunSettlementContext {
  /** run 记录 store（锁内重读 / 落终态）；与 EU 同一实例 */
  runStore: RunRecordStore;
  /** 会话事件写口；缺省时只落 RunRecord 终态（不追加事件） */
  eventLog?: SessionEventLogPort;
  logger: Logger;
  /** 时钟；测试注入固定 NOW */
  now?: () => number;
}

/** `settleRunningRecordAsLost` 的产物 */
export interface SettledRunningRecord {
  /** 准备落库的终态记录（调用方负责 save；usage / envelope 已按幂等三约束处理） */
  record: RunRecord;
  /** 本次是否追加了 `run.failed` 事件 */
  appended: boolean;
  /** 同步后的 `event_cursor`（事件面不可用时为记录原值） */
  cursor?: number;
}

/**
 * 把一条 `running` 记录算成终态记录（**不做锁 / 不做重读 / 不落库**）。
 *
 * 为什么只算不写：M-2 的收口已经持有 run 锁并在锁内重读过记录（还做了一次判死复查），
 * 源头收口同样在锁内 —— 落库的锁语义留给调用方，本函数只保证「终态形状 + 事件 +
 * 游标 + 幂等三约束」这一份口径不出现第二套实现。
 */
export async function settleRunningRecordAsLost(
  record: RunRecord,
  ctx: RunSettlementContext,
): Promise<SettledRunningRecord> {
  const now = ctx.now ?? Date.now;
  let cursor = record.event_cursor;
  let appended = false;

  if (ctx.eventLog !== undefined) {
    try {
      const records = await ctx.eventLog.read(record.session_id);
      const hasTerminal = records.some(
        (entry) => entry.run_id === record.run_id && TERMINAL_RUN_EVENT_TYPES.has(entry.type),
      );
      if (hasTerminal) {
        cursor = records.reduce((max, entry) => Math.max(max, entry.seq), 0);
      } else {
        const ts = now();
        const envelope = processLostEnvelope();
        const added = await ctx.eventLog.append({
          session_id: record.session_id,
          run_id: record.run_id,
          ts,
          type: 'run.failed',
          data: {
            run_id: record.run_id,
            session_id: record.session_id,
            error: RUN_LOST_ERROR,
            duration_ms: Math.max(0, ts - record.created_at),
            error_code: envelope.error_code,
            category: envelope.category,
            phase: envelope.phase,
            retryable: envelope.retryable,
          },
        });
        cursor = added.seq;
        appended = true;
      }
    } catch (error) {
      // 事件面是 best-effort 审计：读/写失败不阻断终态落库（否则一条坏时间线永久挡死收口）。
      ctx.logger.warn('run settlement: event append failed', {
        run_id: record.run_id,
        session_id: record.session_id,
        error: errorText(error),
      });
    }
  }

  return {
    record: {
      ...record,
      status: 'failed',
      // ② usage / iteration / fencing / metadata 逐字保留（展开即保留，不重算）。
      error: record.error ?? RUN_LOST_ERROR,
      // ③ 首次写入为准：已有 envelope 不覆盖。
      error_envelope: record.error_envelope ?? processLostEnvelope(),
      updated_at: now(),
      ...(cursor !== undefined ? { event_cursor: cursor } : {}),
    },
    appended,
    ...(cursor !== undefined ? { cursor } : {}),
  };
}

/** 源头收口的输参（调用方＝明确的 abandon 点：agent close / body dispose）。 */
export interface AbandonRunSettlementInput {
  run_id: string;
  /** 被关掉的那具 body 的会话（归属校验用；与记录不一致 ⇒ 拒绝收口） */
  session_id?: string;
  /** 为什么抛下它（只进日志 / 审计，不影响终态形状） */
  reason: string;
  /** 调用方此刻持有的 SessionLease fencing token；给了就做「是否已被接管」判定 */
  fencing_token?: number;
}

/** 源头收口的结论 */
export type AbandonRunSettlementOutcome =
  /** 本次写了终态 */
  | 'settled'
  /** 记录已是终态（含既有 `interrupted` 安全点）⇒ 零改动 */
  | 'already_terminal'
  /** 记录不存在 / 身份不完整 */
  | 'missing'
  /** 抢不到 run 写锁（别的写者正在处理）⇒ 本轮放行 */
  | 'busy'
  /** 记录不属于声明的那条会话 ⇒ 拒绝（fail-closed） */
  | 'mismatch'
  /** 会话租约 fence 已被别人推过 ⇒ 已被接管，不越权 */
  | 'superseded'
  /** 写失败（已记日志） */
  | 'error';

/** 源头收口的上下文（＝落终态写口 ＋ 租约/锁根 ＋ 可选 fence 读口）。 */
export interface AbandonRunSettlementContext extends RunSettlementContext {
  /** lease / 锁根目录（`tenantPaths.root`） */
  tenantDir: string;
  /** 租约 fence 读口；缺省＝不做「已被接管」判定 */
  fenceOf?: (kind: LeaseKind, key: string) => Promise<number>;
  /** 主机名 / pid 探针（锁判活用；缺省由 session-lock 自行取） */
  hostname?: string;
  isPidAlive?: (pid: number) => boolean;
}

/** 源头收口的结果对象（比字符串多带落库后的记录，便于调用方记日志）。 */
export interface AbandonRunSettlementResult {
  outcome: AbandonRunSettlementOutcome;
  run_id: string;
  session_id?: string;
  record?: RunRecord;
  /** `outcome = 'error'` 时的脱敏文本 */
  error?: string;
}

/**
 * 源头收口：把**被抛下的在飞 run**（close / dispose 的 body 上的 active run）落终态。
 *
 * 调用纪律（本模块不自己判定「该不该收口」，由调用点负责）：
 * 只在 agent close / body dispose 这类**明确的 abandon 点**调，且只针对**那具 body 的
 * active run id**。没有 cancel/close 的在飞 run 不会出现在这里。
 *
 * 内部仍然 fail-closed：run 写锁内重读 → 只改 `running` → 归属校验 → fence 校验 →
 * 落 `failed` ＋ `process_lost`（幂等三约束见模块头）。
 */
export async function settleAbandonedRun(
  input: AbandonRunSettlementInput,
  ctx: AbandonRunSettlementContext,
): Promise<AbandonRunSettlementResult> {
  const runId = input.run_id;
  const now = ctx.now ?? Date.now;
  const withSession = (result: AbandonRunSettlementResult): AbandonRunSettlementResult =>
    input.session_id === undefined ? result : { ...result, session_id: input.session_id };

  if (runId.trim() === '') return withSession({ outcome: 'missing', run_id: runId });

  let lock: Awaited<ReturnType<typeof acquireSessionLock>> | undefined;
  try {
    lock = await acquireSessionLock({
      tenantDir: ctx.tenantDir,
      kind: 'run',
      id: runId,
      ...(ctx.hostname !== undefined ? { hostname: ctx.hostname } : {}),
      ...(ctx.isPidAlive !== undefined ? { isPidAlive: ctx.isPidAlive } : {}),
    });
  } catch (error) {
    // 抢不到 run 锁＝有别的写者（resume / 另一实例 / 正常收口）正在处理 ⇒ 不猜、不写。
    if (error instanceof SessionLockedError) {
      return withSession({ outcome: 'busy', run_id: runId });
    }
    return withSession({
      outcome: 'error',
      run_id: runId,
      error: errorText(error),
    });
  }

  try {
    const fresh = await ctx.runStore.load(runId);
    if (fresh === null) return withSession({ outcome: 'missing', run_id: runId });
    // ① 不改写已终态行（含既有 interrupted 安全点语义）。
    if (fresh.status !== 'running') {
      return withSession({ outcome: 'already_terminal', run_id: runId, record: fresh });
    }
    if (fresh.session_id === undefined || fresh.session_id === '') {
      return withSession({ outcome: 'missing', run_id: runId });
    }
    // 归属校验：拿 A 会话的 close 绝不去收 B 会话的 run。
    if (input.session_id !== undefined && input.session_id !== fresh.session_id) {
      return withSession({ outcome: 'mismatch', run_id: runId, record: fresh });
    }
    // 「已被接管」判定：别人把会话 lease 的 fence 推过了我们手里的 token ⇒ 这条会话
    // 已经不归这具（正在关的）body 管，那条 run 由新持有者负责，本模块收手。
    if (
      input.fencing_token !== undefined &&
      ctx.fenceOf !== undefined &&
      input.fencing_token > 0
    ) {
      try {
        const current = await ctx.fenceOf('session', fresh.session_id);
        if (current > input.fencing_token) {
          return withSession({ outcome: 'superseded', run_id: runId, record: fresh });
        }
      } catch (error) {
        // fence 读不出来 ⇒ fail-closed（宁可不收，也不越权改写别人的活跃 run）。
        return withSession({
          outcome: 'error',
          run_id: runId,
          record: fresh,
          error: errorText(error),
        });
      }
    }

    const settled = await settleRunningRecordAsLost(fresh, { ...ctx, now });
    await ctx.runStore.save(settled.record);
    ctx.logger.warn('run settlement: abandoned run finalized', {
      run_id: runId,
      session_id: fresh.session_id,
      reason: input.reason,
      status: 'failed',
      error_code: 'process_lost',
      appended_event: settled.appended,
      ...(settled.cursor !== undefined ? { event_cursor: settled.cursor } : {}),
    });
    return withSession({ outcome: 'settled', run_id: runId, record: settled.record });
  } catch (error) {
    return withSession({ outcome: 'error', run_id: runId, error: errorText(error) });
  } finally {
    await lock.release();
  }
}

/**
 * 装配层用：把上下文固化成 **AgentService 端口**形状的回调。
 *
 * 端口形状刻意窄（只有 run_id / session_id / reason / fencing_token）：`packages/agent`
 * 不认识本模块（包不能反向依赖 app 层），也不知道租约 / 锁的路径 —— 这些全部由 app
 * 装配层注入。
 */
export function createAbandonRunSettlement(
  ctx: AbandonRunSettlementContext,
): (input: AbandonRunSettlementInput) => Promise<AbandonRunSettlementResult> {
  return (input) => settleAbandonedRun(input, ctx);
}

/** 错误文本（不脱敏 path / id —— 本模块的日志是本地运维面，与 M-2 的 warn 同口径）。 */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
