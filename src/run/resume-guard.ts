/**
 * 复活闸（q-zombie-runs-resume-guard v2）。
 *
 * 在「被授权的 resume」执行**之前**做一次**只读**判定：写者已死、记录停在
 * `interrupted` 的僵尸 run 不再被外部复活——闸在 `ExecutionUnit.resumeRun`
 * 取 session lease / 写 RunRecord 之前就拒掉（零写）。
 *
 * 判据（按序）：
 *   A（独立、先判，与 lease 状态无关）`record.error_envelope?.retryable === false` ⇒ 拒。
 *     严格 `=== false`：envelope 缺失 / 非对象 / `retryable` 缺失或非布尔一律**不拒**。
 *     v1 只认顶层 `error_envelope`（`metadata.error_meta` 等变体留后续）。
 *   B（主判据）`inspectSessionLease(tenantDir, record.session_id)`：
 *     `live` ⇒ 一律放行（不因时间误杀在飞）；`stale` ⇒ 拒（进程级证据·与状态无关）。
 *   C（v2 时间兜底·main 闸2 硬要求）lease **不可得**（`absent` / `unparseable` /
 *     tenantDir 不可得）⇒ `updated_at` age > 24h 拒；`created_at` age > 7d 拒；否则放行。
 *     闭掉 v1「lease 不可得无条件放行」面。**时间只作 lease 不可得时兜底，非主判据**
 *     （updated_at 不感知状态翻转⇒复活 run 的 updated_at 可以很老，main 硬约束）。
 *
 * 判活口径全部来自 `inspectSessionLease`（与 session-liveness / prune-wiring 同一份
 * 实现），本模块不引入第二套 pid 判据，也不自造 tenantDir 解析（由调用方注入）。
 *
 * **零写**：只读 RunRecord + 只读租约探针；不 acquire / renew / release / save，
 * 不建租约文件，不写 RunRecord。
 *
 * @module vessel/resume-guard
 */

import type { RunRecord } from '../../packages/core/src/index';
import { inspectSessionLease, type LeaseInspection } from './lease-service';

/** 稳定错误码（RPC `legacy_code` / REST `errorJson` 的 code 共用同一串） */
export const RUN_STALE_NOT_RESUMABLE = 'run_stale_not_resumable';

/**
 * v2 时间兜底阈值（main 裁示·仅 lease 不可得时生效·非主判据）。
 * - updated_at 24h（不采 1h：run JSON 低频落盘，1h 会误伤长时在飞/等授权 run＝能力回退）。
 * - created_at 7d（长任务 created_at 老≠死，仅 lease 不可得时兜底）。
 */
export const RESUME_GUARD_UPDATED_AT_STALE_MS = 24 * 60 * 60 * 1000;
export const RESUME_GUARD_CREATED_AT_STALE_MS = 7 * 24 * 60 * 60 * 1000;

/** 闸拒绝：带稳定 `code`，由 RPC / REST 边界映射成结构化错误。 */
export class RunStaleNotResumableError extends Error {
  readonly code = RUN_STALE_NOT_RESUMABLE;
  readonly runId: string;
  readonly sessionId: string;
  readonly reason: string;

  constructor(runId: string, sessionId: string, reason: string) {
    super(`${RUN_STALE_NOT_RESUMABLE}: run ${runId} (session ${sessionId}) — ${reason}`);
    this.name = 'RunStaleNotResumableError';
    this.runId = runId;
    this.sessionId = sessionId;
    this.reason = reason;
  }
}

/** 闸的外部依赖：只读租约探针（对 `inspectSessionLease` 的薄封装）＋可选时钟（v2 时间兜底测试注入）。 */
export interface ResumeGuardDeps {
  inspectSessionLease(sessionId: string): Promise<LeaseInspection>;
  /** v2 时间兜底用时钟；缺省 Date.now（测试可注入固定 NOW_MS）。 */
  now?: () => number;
}

/**
 * resume 闸的只读探针注入（对 `inspectSessionLease` 的薄封装）。
 *
 * tenantDir 取 `tenantPaths.root`——与 session-liveness（`ctx.tenantDir`）/
 * prune-wiring（`ctx.tenantPaths.root`）同源，不自造路径解析；取不到时按
 * 「lease 不可得」处理（v1 = `absent` = 放行），判据 A 不受影响。
 *
 * 网络面（cli.ts durable adapter）与本地面（local-rpc-surface.ts durable adapter）
 * 共用这一份，避免两套 fail-open 口径。
 */
export function createResumeGuardDeps(tenantDir: string | undefined): ResumeGuardDeps {
  return {
    inspectSessionLease: async (sessionId) =>
      tenantDir === undefined ? { state: 'absent' } : inspectSessionLease(tenantDir, sessionId),
  };
}

/**
 * 断言该 run 可被 resume；不可 resume 时抛 `RunStaleNotResumableError`。
 *
 * @param record 只读加载到的 RunRecord（记录不存在时由调用方直接跳过本闸）
 * @param deps 只读探针注入
 */
export async function assertResumableRun(record: RunRecord, deps: ResumeGuardDeps): Promise<void> {
  // 判据 A：先判，且与 lease 状态无关——终态 envelope 明确不可重试的 run 不再复活。
  const envelope = record.error_envelope;
  if (envelope?.retryable === false) {
    throw new RunStaleNotResumableError(
      record.run_id,
      record.session_id,
      `error_envelope.retryable=false (error_code=${envelope.error_code})`,
    );
  }

  // 判据 B：写者是否还活着，只问租约探针。
  const lease = await deps.inspectSessionLease(record.session_id);
  // live ⇒ 一律放行（不得因时间阈值误杀在飞 run·main 裁·验项7）。
  if (lease.state === 'live') return;
  // stale（非 live·进程级证据）⇒ 拒（主判据·与状态无关·interrupted 同样拒）。
  if (lease.state === 'stale') {
    throw new RunStaleNotResumableError(
      record.run_id,
      record.session_id,
      'criterion=lease_not_live lease_state=stale',
    );
  }
  // v2（main 闸2 硬要求）：lease 不可得（absent / unparseable / tenantDir 不可得）⇒
  // 时间兜底（闭掉 v1 这个 fail-open 面）。updated_at>24h 拒；created_at>7d 拒；否则放行。
  // 硬约束：updated_at 不感知状态翻转⇒时间只作 lease 不可得时的兜底，非主判据。
  const now = (deps.now ?? Date.now)();
  const updatedAgeMs = now - record.updated_at;
  if (updatedAgeMs > RESUME_GUARD_UPDATED_AT_STALE_MS) {
    throw new RunStaleNotResumableError(
      record.run_id,
      record.session_id,
      `criterion=updated_at_stale lease_state=${lease.state} ` +
        `threshold_ms=${RESUME_GUARD_UPDATED_AT_STALE_MS} updated_at_age_ms=${updatedAgeMs}`,
    );
  }
  if (record.created_at !== undefined) {
    const createdAgeMs = now - record.created_at;
    if (createdAgeMs > RESUME_GUARD_CREATED_AT_STALE_MS) {
      throw new RunStaleNotResumableError(
        record.run_id,
        record.session_id,
        `criterion=created_at_stale lease_state=${lease.state} ` +
          `threshold_ms=${RESUME_GUARD_CREATED_AT_STALE_MS} created_at_age_ms=${createdAgeMs}`,
      );
    }
  }
  // lease 不可得且未超时间兜底 ⇒ 放行（v1 fail-open 保留：memory / 0.34 前 / 未接 lease）。
}
