/**
 * 复活闸（q-zombie-runs-resume-guard v1）。
 *
 * 在「被授权的 resume」执行**之前**做一次**只读**判定：写者已死、记录停在
 * `interrupted` 的僵尸 run 不再被外部复活——闸在 `ExecutionUnit.resumeRun`
 * 取 session lease / 写 RunRecord 之前就拒掉（零写）。
 *
 * 判据（按序）：
 *   A（独立、先判，与 lease 状态无关）`record.error_envelope?.retryable === false` ⇒ 拒。
 *     严格 `=== false`：envelope 缺失 / 非对象 / `retryable` 缺失或非布尔一律**不拒**。
 *     v1 只认顶层 `error_envelope`（`metadata.error_meta` 等变体留第二版）。
 *   B（主判据）`inspectSessionLease(tenantDir, record.session_id)`：
 *     `stale` ⇒ 拒；`live` / `unparseable` ⇒ 放行；`absent` ⇒ 放行
 *     （v1：lease 不可得时不拒，第二版再接时间兜底）。
 *
 * 判活口径全部来自 `inspectSessionLease`（与 session-liveness / prune-wiring 同一份
 * 实现），本模块不引入第二套时间 / pid 判据，也不自造 tenantDir 解析（由调用方注入）。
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

/** 闸的外部依赖：只有只读租约探针（对 `inspectSessionLease` 的薄封装）。 */
export interface ResumeGuardDeps {
  inspectSessionLease(sessionId: string): Promise<LeaseInspection>;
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

  // 判据 B：写者是否还活着，只问租约探针（live / unparseable 视为活；absent 不拒）。
  const lease = await deps.inspectSessionLease(record.session_id);
  if (lease.state === 'stale') {
    throw new RunStaleNotResumableError(
      record.run_id,
      record.session_id,
      'session lease state=stale',
    );
  }
}
