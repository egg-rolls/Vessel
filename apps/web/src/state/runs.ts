/** 运行列表的纯选择器（Live / Durable 分 tab，不做跨源合并）。 */
import type { DurableRunSummary, RunStatus } from '../gateway/types';

export type RunStatusFilter =
  | 'all'
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

export const RUN_PAGE_SIZE = 100;

export function isCancellableRun(status: string): boolean {
  return status === 'queued' || status === 'running';
}

/**
 * durable run 的「恢复运行」条件（后端 `isResumableStatus` = running | interrupted；
 * running 恢复会返回 conflict，所以 UI 只对 interrupted 提供动作）。
 */
export function isResumableRun(status: string): boolean {
  return status === 'interrupted';
}

export function sortLiveRuns(runs: readonly RunStatus[]): RunStatus[] {
  return [...runs].sort(
    (a, b) => (b.started_at ?? 0) - (a.started_at ?? 0) || b.run_id.localeCompare(a.run_id),
  );
}

export function sortDurableRuns(runs: readonly DurableRunSummary[]): DurableRunSummary[] {
  return [...runs].sort((a, b) => b.updated_at - a.updated_at || b.run_id.localeCompare(a.run_id));
}

export interface RunFilter {
  query?: string;
  status?: RunStatusFilter;
  sessionId?: string;
  /** 0.27：按 agent 维度过滤（`session_id` 是 body，`agent_id` 是 agent）。 */
  agentId?: string;
}

function matchesStatus(status: string, filter: RunStatusFilter): boolean {
  return filter === 'all' || status === filter;
}

/** live `RunStatus` 0.27 起带 `agent_id`；旧 gateway 缺失时按 `session_id` 反查兜底。 */
export function runAgentId(run: Pick<RunStatus, 'agent_id' | 'session_id'>): string | undefined {
  return run.agent_id ?? run.session_id;
}

export function filterLiveRuns(
  runs: readonly RunStatus[],
  { query = '', status = 'all', sessionId, agentId }: RunFilter = {},
): RunStatus[] {
  const needle = query.trim().toLowerCase();
  return runs.filter((run) => {
    if (!matchesStatus(run.status, status)) return false;
    if (sessionId && run.session_id !== sessionId) return false;
    if (agentId && runAgentId(run) !== agentId) return false;
    if (!needle) return true;
    return [run.run_id, run.session_id, run.output, run.error].some((value) =>
      (value ?? '').toLowerCase().includes(needle),
    );
  });
}

export function filterDurableRuns(
  runs: readonly DurableRunSummary[],
  { query = '', status = 'all', sessionId, agentId }: RunFilter = {},
): DurableRunSummary[] {
  const needle = query.trim().toLowerCase();
  return runs.filter((run) => {
    if (!matchesStatus(run.status, status)) return false;
    if (sessionId && run.session_id !== sessionId) return false;
    if (agentId && runAgentId(run) !== agentId) return false;
    if (!needle) return true;
    return [run.run_id, run.session_id, run.agent_id, run.preview].some((value) =>
      (value ?? '').toLowerCase().includes(needle),
    );
  });
}

export function takeRuns<T>(
  list: readonly T[],
  limit: number,
): { shown: T[]; hiddenCount: number } {
  if (limit <= 0) return { shown: [], hiddenCount: list.length };
  if (limit >= list.length) return { shown: list.slice(), hiddenCount: 0 };
  return { shown: list.slice(0, limit), hiddenCount: list.length - limit };
}

/** 恢复冲突：后端用 conflict + legacy_code=run_already_running 表达「已在恢复」。 */
export function isAlreadyResumedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown }).code;
  return (
    code === 'conflict' || message.includes('run_already_running') || message.includes('conflict')
  );
}

/** 运行耗时（缺失时返回 undefined）。 */
export function runDurationMs(
  run: Pick<RunStatus, 'started_at' | 'completed_at'>,
): number | undefined {
  if (run.started_at === undefined || run.completed_at === undefined) return undefined;
  return Math.max(0, run.completed_at - run.started_at);
}

// ── q-run-ui-optimistic 批1：run 动作态乐观 overlay（reuse pending-sends 模式）──
// run 是服务端实体（客户端只请求状态转移），overlay 落 runStore 薄 pending 层，
// 不造第二份 run 列表副本（宪法 15.5 / L-030）；键 = 服务端 run_id，无第二 seq
// （ADR-105 R7）；内存 only 不持久化，刷新即空；无超时 sweep（用户裁定保全）。

/** 在途转移 overlay：只记「客户端已发起、服务端未确认」的动作，不复制 run 数据。 */
export interface RunPendingTransition {
  kind: 'cancel' | 'resume';
  /** 发起时的服务端 status（回滚参照；真相恒以 revalidate 结果为准）。 */
  priorStatus: string;
  startedAt: number;
}

export type RunPendingMap = Record<string, RunPendingTransition>;

/**
 * 展示位置单源（类比 pending-placement.surfaceOf）：有 overlay 显在途预期态
 * （cancelling/resuming，非终态宣称），否则显服务端 status。
 * RunsTable / RunDetailPage 的 StatusChip 只调它，别处不另写判据。
 */
export function effectiveRunStatus(
  run: { run_id: string; status: string },
  pending: RunPendingMap | undefined,
): { status: string; pending?: 'cancelling' | 'resuming' } {
  const transition = pending?.[run.run_id];
  if (transition === undefined) return { status: run.status };
  const inFlight = transition.kind === 'cancel' ? 'cancelling' : 'resuming';
  return { status: inFlight, pending: inFlight };
}

const TERMINAL_RUN_STATUSES = new Set(['completed', 'failed', 'cancelled', 'interrupted']);
/** resume 的收口态：running=目标已反映；completed/failed/cancelled=未跑先终。
 * interrupted 是 resume 的发起前态（仍在途），**不**收口。 */
const RESUME_SETTLED_STATUSES = new Set(['running', 'completed', 'failed', 'cancelled']);

/**
 * reconcile（服务端真相摘除，只删不增）：目标已反映（cancel→终态 / resume→running）
 * 或 run 已不在列表 ⇒ 摘对应 overlay；在途（queued/running 的 cancel、interrupted 的
 * resume）保留。在途 overlay 收口只有两条来路：本函数 / RPC 明确失败 clearTransition。
 */
export function reconcileTransitions(
  pending: RunPendingMap,
  runs: readonly { run_id: string; status: string }[],
  kind: RunPendingTransition['kind'],
): RunPendingMap {
  const statusById = new Map(runs.map((run) => [run.run_id, run.status]));
  let changed = false;
  const next: RunPendingMap = {};
  for (const [runId, transition] of Object.entries(pending)) {
    if (transition.kind !== kind) {
      next[runId] = transition;
      continue;
    }
    const status = statusById.get(runId);
    const settled =
      status === undefined ||
      (kind === 'resume'
        ? RESUME_SETTLED_STATUSES.has(status)
        : TERMINAL_RUN_STATUSES.has(status));
    if (settled) {
      changed = true;
      continue;
    }
    next[runId] = transition;
  }
  return changed ? next : pending;
}