/**
 * 解开批量 `agents.create|update|close` 的逐条结果。
 *
 * UI 每次只发一条；`results[0].ok === false` 必须按失败处理，
 * 不能把批量响应当成成功，也不能吞掉服务端 error。
 */
import type { AgentBatchResponse, AgentRespawnMeta, AgentSummary } from './types';

export class AgentActionResultError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AgentActionResultError';
  }
}

/** 空响应 / 失败条目都抛错；成功返回该条 agent。
 *
 * q-model-live-switch M3 additive：update 成功条目的 entry 级 respawn 元数据
 * （applies_to / respawn_error / respawned_session_id）合并进返回值（仅存在时携带，
 * create / close / 旧 gateway 无此字段 ⇒ 返回形状与旧版一致，其余 caller 零影响）。
 */
export function unwrapAgentResult(body: AgentBatchResponse): AgentSummary {
  const first = body?.results?.[0];
  if (!first) {
    throw new AgentActionResultError('invalid_response', 'agents.* returned no results');
  }
  if (!first.ok) {
    throw new AgentActionResultError(
      first.code ?? 'internal',
      first.error ?? 'Agent action failed',
    );
  }
  const meta: AgentRespawnMeta = {};
  if (first.applies_to !== undefined) meta.applies_to = first.applies_to;
  if (first.respawn_error !== undefined) meta.respawn_error = first.respawn_error;
  if (first.respawned_session_id !== undefined) {
    meta.respawned_session_id = first.respawned_session_id;
  }
  return { ...(first.agent ?? {}), ...meta };
}
