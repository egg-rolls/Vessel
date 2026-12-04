/**
 * Agent 域方法：agents.tree / agents.list / canonical CRUD。
 *
 * 从 `client.ts` 拆出（S1）；行为与原单文件一致。
 */

import { unwrapAgentResult } from '../agent-result';
import type {
  AgentBatchResponse,
  AgentCreateInput,
  AgentInboxResponse,
  AgentSendEntry,
  AgentSendResponse,
  AgentSummary,
  AgentsTreeResponse,
  AgentUpdateInput,
} from '../types';
import { RunsClient } from './runs';

export abstract class AgentsClient extends RunsClient {
  listAgentsTree(
    params: { session_id?: string; state?: string } = {},
  ): Promise<AgentsTreeResponse> {
    return this.rpc<AgentsTreeResponse>('agents.tree', params);
  }

  /** canonical `agents.list`；管理面 token 会额外返回成员记录。 */
  async listAgents(): Promise<AgentSummary[]> {
    const body = await this.rpc<{ agents?: AgentSummary[] }>('agents.list', {});
    return Array.isArray(body?.agents) ? body.agents : [];
  }

  /**
   * 只读 inbox 视图（0.52 待处理条带）。`messageIds` 非空时结果带 `text`
   * （一次 ≤10 条；服务端不改任何状态）。
   */
  inbox(params: {
    agent_id: string;
    include_held?: boolean;
    message_ids?: string[];
  }): Promise<AgentInboxResponse> {
    return this.rpc<AgentInboxResponse>('agents.inbox', params);
  }

  /**
   * 打断插入：把既有 inbox 消息按 urgent 重投（`message_id` + `interrupt`）。
   *
   * 语义是「打断当前 run 并把这条插到队首」——服务端 `sendInterrupt` 取消该 body 的
   * active run 后按「这条 → 旧 urgent → 旧队列原顺序」重排（只增不减，其余 queued 消息
   * 保全、相对序不变）。**interrupt-only，无置顶 / 持久优先级**：插入只对本次投递生效。
   * 失败 code 由调用方映射文案。目标须为本机成员 id（地址 / human / 跨节点 → unsupported_delivery）。
   */
  async interruptInboxMessage(agentId: string, messageId: string): Promise<AgentSendEntry> {
    const body = await this.rpc<AgentSendResponse>('agents.send', {
      messages: [{ to: agentId, message_id: messageId, interrupt: true }],
    });
    const entry = body?.results?.[0];
    return entry ?? { ok: false, code: 'internal', error: 'empty result' };
  }

  // ── Agent CRUD（0.25；canonical `agents.create|update|close`）──
  // update 的 model 即时 respawn 生效（q-model-live-switch D-A=a：有活体 ⇒ 重生新 body；
  // 无活体 / 重生失败 ⇒ 下一具 body，respawn_error fail-loud）；system_prompt 从下一个
  // Body 生效，name 立即生效。与 types/agents.ts AgentSummary 注释同口径。

  async createAgent(input: AgentCreateInput): Promise<AgentSummary> {
    return unwrapAgentResult(
      await this.rpc<AgentBatchResponse>('agents.create', { agents: [input] }),
    );
  }

  /**
   * 成功返回值携 entry 级 respawn 元数据（M3 additive，经 unwrapAgentResult 合并）：
   * applies_to:'respawned' = 即时生效；'next_body' / 缺省 = 下一具 body；
   * respawn_error 存在 ⇒ 重生失败（pin 已落盘），调用方须 fail-loud 呈现。
   */
  async updateAgent(input: AgentUpdateInput): Promise<AgentSummary> {
    return unwrapAgentResult(
      await this.rpc<AgentBatchResponse>('agents.update', { agents: [input] }),
    );
  }

  async closeAgent(agentId: string): Promise<AgentSummary> {
    return unwrapAgentResult(
      await this.rpc<AgentBatchResponse>('agents.close', { agents: [{ agent_id: agentId }] }),
    );
  }
}
