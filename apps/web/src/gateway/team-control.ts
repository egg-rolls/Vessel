/**
 * 单节点 Team 控制面（0.24 Web IA）。
 *
 * 当前 WS 节点直接复用 `GatewayClient`（结构满足本接口）；额外节点用同一形状的
 * HTTP 适配器。token 每次调用时解析，只进 Authorization 头，不进返回值 / 日志。
 * 写操作（create / update / archive）落在节点自己，必须人类 token。
 */
import { unwrapAgentResult } from './agent-result';
import type { AttachmentListParams, AttachmentListResult } from './node/attachments';
import { projectionEnvelopeOf } from './node/sessions';
import { fetchNodeRpc, type NodeConfig, type NodeProxyRoute } from './nodes';
import type {
  AgentBatchResponse,
  AgentCreateInput,
  AgentSummary,
  AgentUpdateInput,
  MessageRef,
  SessionCreateInput,
  SessionCreateResult,
  SessionDetail,
  SessionProjectionEnvelope,
  SessionViewExtra,
  SubscriptionAddResult,
  SubscriptionCatalogResult,
  SubscriptionListResult,
  SubscriptionMuteResult,
  SubscriptionRemoveResult,
  TeamCreateInput,
  TeamDetail,
  TeamPostResult,
  TeamRecallDeliveryResult,
  TeamRetractResult,
  TeamSummary,
  TeamUpdateInput,
} from './types';

export interface TeamControl {
  listTeams(): Promise<TeamSummary[]>;
  getTeam(
    teamId: string,
    opts?: { limit?: number; members_limit?: number; before?: string },
  ): Promise<TeamDetail>;
  postTeam(input: {
    team_id: string;
    content: string;
    mentions?: string[];
    /**
     * 附件引用（0.52，additive）：只有路径与种类，随 @ 投递写成成员侧 core
     * `Message.refs`；不传 = 无引用，旧 gateway 忽略未知键。
     */
    refs?: MessageRef[];
  }): Promise<TeamPostResult>;
  createTeam(input: TeamCreateInput): Promise<TeamSummary>;
  updateTeam(input: TeamUpdateInput): Promise<TeamSummary>;
  archiveTeam(teamId: string): Promise<TeamSummary>;
  /**
   * 删除（wire 仍叫 retract）：追加 tombstone（append-only），目标消息由 UI 隐藏；
   * 服务端同时级联真删各成员 inbox 里的那一份。
   */
  retractTeam(input: { team_id: string; message_id: string }): Promise<TeamRetractResult>;
  /**
   * 编辑的级联收口：只消费该消息投进各成员 inbox 的那一份（不写 tombstone、不改日志）。
   * 旧 gateway 没有该方法时报错，调用方按失败处理。
   */
  recallTeamDelivery(input: {
    team_id: string;
    message_id: string;
  }): Promise<TeamRecallDeliveryResult>;
  /**
   * 0.52：附件引用弹层的目录浏览（节点侧只读 `attachments.list`）。
   *
   * 与页面无关：会话页用当前节点的 `GatewayClient`，团队页用这个控制面 —— 列的是
   * **团队所在那台节点**的目录。旧 gateway 没有这个方法时插件弹层降级成粘贴路径。
   */
  listAttachments(params?: AttachmentListParams): Promise<AttachmentListResult>;
  /** 0.27：冻结 / 解冻成员创建闸门。 */
  setSpawnFrozen(teamId: string, frozen: boolean): Promise<TeamSummary>;
  getSession(
    sessionId: string,
    opts?: { message_limit?: number; before?: string },
  ): Promise<SessionDetail & SessionProjectionEnvelope & SessionViewExtra>;
  /** canonical `agents.list`；管理面 token 会额外返回成员记录。 */
  listAgents(): Promise<AgentSummary[]>;
  /** 0.25：Agent CRUD（与 Teams 共用同一节点的控制面）。 */
  createAgent(input: AgentCreateInput): Promise<AgentSummary>;
  updateAgent(input: AgentUpdateInput): Promise<AgentSummary>;
  closeAgent(agentId: string): Promise<AgentSummary>;
  /** 0.39：为成员新建 session（无来源 + startup_prompt；旧 session 保留只读）。 */
  createSession(input: SessionCreateInput): Promise<SessionCreateResult>;
  /**
   * subscription.* 控制面（q-subscription-control B4）：订阅注册表观察与代操作。
   * 旧 gateway 无 add/remove/catalog 时报 method_not_found / not_supported，
   * 调用方按失败降级（远端管理面候 P3，不预支）。
   */
  listSubscriptions(agentId?: string): Promise<SubscriptionListResult>;
  muteSubscription(
    agentId: string,
    source: string,
    target?: string,
  ): Promise<SubscriptionMuteResult>;
  unmuteSubscription(
    agentId: string,
    source: string,
    target?: string,
  ): Promise<SubscriptionMuteResult>;
  addSubscription(agentId: string, source: string, target: string): Promise<SubscriptionAddResult>;
  removeSubscription(
    agentId: string,
    source: string,
    target: string,
  ): Promise<SubscriptionRemoveResult>;
  subscriptionCatalog(): Promise<SubscriptionCatalogResult>;
}

/** 额外节点的适配器；`resolveToken` 在每次请求时读取该节点自己的凭据。
 * `proxy` 为 G1 plumbing 的代理地址提示（有地址也不代表会走代理：`fetchNodeRpc`
 * 仍要求方法性质为 `read`，性质源未落地前一律直连）。 */
export function createRemoteTeamControl(
  node: NodeConfig,
  resolveToken: () => string | undefined,
  proxy?: NodeProxyRoute,
): TeamControl {
  const call = <T>(method: string, params?: unknown): Promise<T> =>
    fetchNodeRpc<T>(node, method, params, resolveToken(), { proxy });

  return {
    async listTeams() {
      const body = await call<{ teams?: TeamSummary[] }>('teams.list', {});
      return Array.isArray(body?.teams) ? body.teams : [];
    },
    getTeam(teamId, opts) {
      return call<TeamDetail>('teams.get', {
        team_id: teamId,
        ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
        ...(opts?.members_limit !== undefined ? { members_limit: opts.members_limit } : {}),
        ...(opts?.before !== undefined ? { before: opts.before } : {}),
      });
    },
    postTeam(input) {
      return call<TeamPostResult>('teams.post', input);
    },
    createTeam(input) {
      return call<TeamSummary>('teams.create', input);
    },
    updateTeam(input) {
      return call<TeamSummary>('teams.update', input);
    },
    archiveTeam(teamId) {
      return call<TeamSummary>('teams.archive', { team_id: teamId });
    },
    retractTeam(input) {
      return call<TeamRetractResult>('teams.retract', input);
    },
    recallTeamDelivery(input) {
      return call<TeamRecallDeliveryResult>('teams.recall_delivery', input);
    },
    listAttachments(params = {}) {
      return call<AttachmentListResult>('attachments.list', params);
    },
    setSpawnFrozen(teamId, frozen) {
      return call<TeamSummary>('teams.spawnFrozen', { team_id: teamId, frozen });
    },
    async getSession(sessionId, opts) {
      const body = await call<
        { session?: SessionDetail & SessionViewExtra } & SessionProjectionEnvelope
      >('sessions.get', {
        session_id: sessionId,
        ...(opts?.message_limit !== undefined ? { message_limit: opts.message_limit } : {}),
        ...(opts?.before !== undefined ? { before: opts.before } : {}),
      });
      if (!body?.session) throw new Error(`Session not found: ${sessionId}`);
      // ADR-108 批 1：信封顶层三字段显式透出（与 node/sessions.ts 同一提取单源）。
      return { ...body.session, ...projectionEnvelopeOf(body) };
    },
    async listAgents() {
      const body = await call<{ agents?: AgentSummary[] }>('agents.list', {});
      return Array.isArray(body?.agents) ? body.agents : [];
    },
    async createAgent(input) {
      return unwrapAgentResult(
        await call<AgentBatchResponse>('agents.create', { agents: [input] }),
      );
    },
    async updateAgent(input) {
      return unwrapAgentResult(
        await call<AgentBatchResponse>('agents.update', { agents: [input] }),
      );
    },
    async closeAgent(agentId) {
      return unwrapAgentResult(
        await call<AgentBatchResponse>('agents.close', { agents: [{ agent_id: agentId }] }),
      );
    },
    createSession(input) {
      return call<SessionCreateResult>('sessions.create', input);
    },
    listSubscriptions(agentId) {
      return call<SubscriptionListResult>('subscription.list', {
        ...(agentId !== undefined ? { agent_id: agentId } : {}),
      });
    },
    muteSubscription(agentId, source, target) {
      return call<SubscriptionMuteResult>('subscription.mute', {
        agent_id: agentId,
        source,
        ...(target !== undefined ? { target } : {}),
      });
    },
    unmuteSubscription(agentId, source, target) {
      return call<SubscriptionMuteResult>('subscription.unmute', {
        agent_id: agentId,
        source,
        ...(target !== undefined ? { target } : {}),
      });
    },
    addSubscription(agentId, source, target) {
      return call<SubscriptionAddResult>('subscription.add', {
        agent_id: agentId,
        source,
        target,
      });
    },
    removeSubscription(agentId, source, target) {
      return call<SubscriptionRemoveResult>('subscription.remove', {
        agent_id: agentId,
        source,
        target,
      });
    },
    subscriptionCatalog() {
      return call<SubscriptionCatalogResult>('subscription.catalog', {});
    },
  };
}
