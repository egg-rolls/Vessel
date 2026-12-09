/**
 * Team / Federation 契约（0.19 S3）：记录 / IO / 端口 / 错误。
 * W1-4 纯移动自 types.ts（L2220-2756），零行为变更。
 */

import type { TeamPolicy } from '@vessel-agent/config';
import type { MessageRef, RunTrigger } from '@vessel-agent/core';
import type { AgentInboxDelivery } from '../inbox.js';
import type { BudgetOverrideInput, BudgetOverview, BudgetStatusInput } from './budget.js';
import type { AgentRecallSkip } from './lifecycle.js';
import type {
  AgentRole,
  BindingHistoryEntry,
  BodyBlocked,
  MemberMembership,
  MemberPresence,
  MemberState,
  MemberVisibility,
} from './member.js';
import type { SendResult } from './results.js';

// ─── Team（0.19 S3）────────────────────────────────────────────

/** Team 元数据（`<dataDir>/teams/<tenant>/<team_id>/team.json`） */
export interface TeamRecord {
  v: 1;
  /** slug(workspace basename)；创建后不可变 */
  team_id: string;
  name: string;
  /** 归一化绝对路径；Team 的唯一 workspace 来源 */
  workspace: string;
  /** 自由文本：这个 Team 是什么、找谁、怎么用（0.21 additive） */
  description?: string;
  /** S3 只存不执行 */
  policy: Record<string, unknown>;
  created_at: number;
  /** S10.3 additive：归档时间（epoch ms）；存在即只读。0.51 起 `vessel prune` 会把
   * 「已归档 team 下的 agent + 该 team 记录」当成可移除对象清掉（用户裁决：归档 = 等待移除），
   * 所以「无删除路径」不再成立；但除 prune 之外没有任何代码会改它。 */
  archived_at?: number;
  /** 0.27 additive：冻结期间拒绝该 Team 的所有创建 / 自动创建 / reinstate */
  spawn_frozen?: boolean;
}

/**
 * 创建 Team（S10.3）。
 *
 * workspace 已属于某个 Team 时幂等返回既有 Team，绝不覆盖 name / policy；
 * 不 spawn 成员，空 Team 合法。
 */
export interface TeamCreateInput {
  workspace: string;
  name?: string;
  description?: string;
  policy?: Record<string, unknown>;
}

/** 更新补丁：缺省（undefined）保留字段，`null` 清除可选项，policy 整体替换 */
export type TeamUpdatePatch = {
  name?: string;
  description?: string | null;
  policy?: Record<string, unknown>;
};

export interface TeamUpdateInput extends TeamUpdatePatch {
  team_id: string;
}

export interface TeamArchiveInput {
  team_id: string;
}

/** 配置声明（全局配置；tenant overlay 不开放） */
export interface TeamDeclaration {
  name?: string;
  workspace: string;
  description?: string;
  policy?: Record<string, unknown>;
}

export type TeamSystemEvent =
  | 'join'
  | 'leave'
  | 'archive'
  | 'budget_override'
  | 'create'
  /** 旧日志只读值；新代码不再写 `'fork'`。 */
  | 'fork'
  | 'retract';

/** 只追加团队日志的一行 */
export interface TeamLogEntry {
  message_id: string;
  team_id: string;
  /** 'system' | owner id | 成员 agent id | 'human' */
  from: string;
  /** 投递目标 agent id（无 @ 时为空） */
  to: string[];
  /** 结构化 agent id；与正文里的 @ 无关 */
  mentions: string[];
  content: string;
  ts: number;
  kind: 'post' | 'mention' | 'system' | 'reply';
  system_event?: TeamSystemEvent;
  /** 撤回 tombstone 指向的目标 message_id；只在 `system_event:'retract'` 上出现 */
  retracted_message_id?: string;
  /** 会话分组（0.19 S4；系统消息缺省） */
  conversation_id?: string;
  /** 跨节点来源 / 目标地址（0.21 additive；只在 federation 入站日志出现） */
  federation?: TeamLogFederation;
  /**
   * 附件引用（0.52 additive）：与 `TeamPostInput.refs` 同一形状，**只有路径与元信息**
   * （不存正文 / base64）。只在非空时写；旧日志没有该键 → 读成 `undefined`。
   * 系统行（join / leave / retract 等）永不带 refs。
   */
  refs?: MessageRef[];
}

/** `teams.get` 一页：窗口按文件顺序升序，`hasMore` 表示窗口之前是否还有日志。 */
export interface TeamLogReadWindow {
  entries: TeamLogEntry[];
  hasMore: boolean;
}

/** 跨节点报文在 Team 日志上的结构化回信地址。 */
export interface TeamLogFederation {
  /** `<principal>@<node_id>:<team_id>` */
  from_addr: string;
  /** `<principal>@<node_id>:<team_id>` */
  to_addr: string;
  conversation_id: string;
  hop: number;
}

/** roster 条目（由 Agent 记录派生，不单独持久化） */
export interface TeamMemberSummary {
  agent_id: string;
  name?: string;
  session_id: string;
  /** 所属 Team（unbound 时缺省） */
  team_id?: string;
  /**
   * 树深度（depth-color D1 additive）：与 `MemberStatus.depth` 同值透传
   * （parent 链服务端真值，根 = 0）；roster 反查档的 depth 源。
   */
  depth?: number;
  membership: MemberMembership;
  presence: MemberPresence;
  /** 成员角色（roster 只展示 member / temporary） */
  role: AgentRole;
  /** 归属 principal（member = self，temporary = 雇佣者） */
  owner?: string;
  visibility: MemberVisibility;
  state: MemberState;
  epoch: number;
  /** 最后活跃时间（0.21 additive；epoch ms） */
  last_seen?: number;
  /** 显式模型 pin（只读 additive，model-registry A+B）；缺省 = 跟随节点默认。 */
  model?: string;
  /** 已退役 Binding 历史（0.19 S6 additive；可选，旧数据缺失不报错） */
  body_history?: BindingHistoryEntry[];
  /**
   * 0.55 additive：硬错误闸（与 `MemberStatus.bodies[].blocked` 同一份事实）。
   *
   * roster 是 Team 侧唯一「看成员状态」的入口，`bodies` 不进 roster；缺了这一格，
   * 团队视角只能看到 `state=failed` 而看不到「因为什么跑不动」，于是会把消息继续投进去。
   */
  blocked?: BodyBlocked;
  /**
   * 好友边标记（q-sub-unify-p1 M6，additive）：viewer 与该成员有 friend 边时 true。
   * 缺省不落字段（无好友 / 无投影 port 时输出逐字不变，零回归）。
   * canView ∧ friend 双过滤：canView 由 rosterFor 管道保证，friend 由投影 port 提供。
   */
  friend?: boolean;
}

export interface TeamSummary {
  team_id: string;
  name: string;
  workspace: string;
  /** 0.21 additive */
  description?: string;
  policy: Record<string, unknown>;
  member_count: number;
  /** present && presence === 'live' 的成员数；从 roster 派生，不持久化 */
  online_count: number;
  created_at: number;
  /** S10.3 additive：归档时间（epoch ms）；存在即只读 */
  archived_at?: number;
  /** 0.27 additive：Team 冻结状态（只读回显） */
  spawn_frozen?: boolean;
}

export interface TeamDetail {
  team: TeamSummary;
  members: TeamMemberSummary[];
  messages: TeamLogEntry[];
  /**
   * 本次返回窗口之前是否还有日志。由有界回扫计算；旧传输缺省视为 false。
   * 客户端只应在带 `before` 的响应上更新翻页状态，轮询尾页不覆盖。
   */
  messages_has_more?: boolean;
}

export interface TeamDelivery {
  agent_id: string;
  status: 'queued' | 'rejected' | 'error';
  message_id?: string;
  resolution?: 'live' | 'resumed' | 'rotating' | 'created';
  code?: string;
  reason?: string;
}

export interface TeamPostInput {
  team_id: string;
  content: string;
  /** 结构化 agent id；不从正文解析 */
  mentions?: string[];
  /** 只写进日志的收件人标记（不 dispatch；0.21 federation owner） */
  to?: string[];
  from?: string;
  /** 会话分组；缺省生成，所有 mention 共用（0.19 S4） */
  conversation_id?: string;
  /** 跨节点报文元数据（0.21 additive；日志保留原文，dispatch 前置回信抬头） */
  federation?: TeamLogFederation;
  /**
   * 附件引用（0.52，additive）：只有路径与种类，随 @ 投递写成成员侧的 core
   * `Message.refs`（成员靠 `[refs]` 环境信息行知道该用 `media` 工具按需读）。
   *
   * 同时**写进 Team 日志**（`TeamLogEntry.refs`）并原样回显在 `TeamPostResult.refs`，
   * 时间线据此显示引用 chip；系统行（seed / retract / join 等）不带。
   * 形状由 serve 的 `teams.post` handler 严格校验，这里再归一一次（丢弃坏条目）。
   */
  refs?: MessageRef[];
  /**
   * q-error-e3 §3.7（仅内部装配，不暴露为 RPC 参数）：RPC 触发的 run correlation。
   * teams.post handler 从 ctx 构建；随 @ 投递透传进 dispatch → admit（缺省不变）。
   */
  triggered_by?: RunTrigger;
}

export interface TeamPostResult {
  message_id: string;
  team_id: string;
  kind: 'post' | 'mention' | 'system';
  mentions: string[];
  delivered: TeamDelivery[];
  ts: number;
  /** 本条 post 的会话分组（0.19 S4） */
  conversation_id?: string;
  /** 已写进日志的引用（0.52 additive；无引用时该键不出现），供乐观更新直接用。 */
  refs?: MessageRef[];
}

/** 撤回一条 Team 日志消息：只追加 tombstone，不改写 / 不级联删除。 */
export interface TeamRetractInput {
  team_id: string;
  message_id: string;
  /** 操作者 principal；缺省 `human`（不暴露为 RPC 参数） */
  from?: string;
}

export interface TeamRetractResult {
  /** tombstone 自己的 message_id */
  message_id: string;
  team_id: string;
  retracted_message_id: string;
}

/**
 * 「消费一条 team 消息的 inbox 投递」（编辑按钮用）：不写 tombstone、不改日志，
 * 只把该消息投进各成员收件箱的那一份按 `agents.recall` 同一套收口拿走
 * （human 源真删；已消费 / 正在跑的跳过）。
 */
export interface TeamRecallDeliveryInput {
  team_id: string;
  message_id: string;
}

/** 逐成员的级联结果：`deleted` / `skipped` 与 `agents.recall` 同形（inbox 消息 id）。 */
export interface TeamRecallDeliveryResult {
  team_id: string;
  message_id: string;
  deliveries: {
    agent_id: string;
    deleted: string[];
    skipped: AgentRecallSkip[];
  }[];
}

export interface TeamMembersInput {
  team_id: string;
  action: 'add' | 'remove';
  member: string;
  from?: string;
}

export interface TeamMembersResult {
  team_id: string;
  action: 'add' | 'remove';
  agent_id: string;
  membership: MemberMembership;
}

export interface TeamListOptions {
  viewer?: string;
}

export interface TeamGetOptions {
  viewer?: string;
  /** 最近消息条数；缺省 100，最大 1000 */
  limit?: number;
  /** 稳定游标：返回该 `message_id` 之前、最多 `limit` 条（不含该条）。 */
  before?: string;
  /** roster 条数窗口（0.21）；缺省 20，最大 100；live 优先、last_seen 降序 */
  members_limit?: number;
}

export interface TeamRosterOptions {
  viewer?: string;
}

/** 成员 ExecutionUnit 的 A2A send（agent 工具用）；from 由 session 解析，模型不能伪造 */
export interface TeamAgentSendInput {
  from_session_id: string;
  to: string;
  content: string;
  /** 会话分组；缺省继承调用者当前 turn（0.19 S4） */
  conversation_id?: string;
  /** 0.41：urgent（取消 active 并重投到队首）；与 `delivery: 'wake'` 互斥。 */
  interrupt?: boolean;
  /**
   * 内部投递模式（tool → TeamService，非 wire）：缺省 `input`（消息本体作为下一轮
   * run input）；`wake` = 只追加 inbox unread + 摘要唤醒。wire 上的 `notify: true`
   * 在 tool 边界转成 `wake`，不用布尔在这里二传。
   */
  delivery?: AgentInboxDelivery;
  /** 0.41：与 interrupt 同用时优先投递既有 inbox 消息。 */
  message_id?: string;
  /** 0.41：内部（非 wire、非持久）调用者 session / run。 */
  origin_session_id?: string;
  origin_run_id?: string;
  /** 0.41：内部（非 wire、非持久）一次 messages 数组的 wake 边计数 key。 */
  batch_key?: string;
  /**
   * 块 P2 additive（内部透传，不扩 wire）：附件引用，与 `DispatchInput.refs` 同一形状
   * （只有路径与元信息）。只支持本机成员投递路（主 dispatch + Team 日志 mention）；
   * 地址 / human 无法携带 node-local 路径，显式拒绝（不静默丢）；裸名只在本队解析
   * （q-send-bare-name-own-team），不存在跨节点升级路。
   */
  refs?: MessageRef[];
}

export interface TeamAgentSendResult {
  status: 'queued' | 'rejected' | 'error';
  resolved_to?: string;
  message_id?: string;
  resolution?: 'live' | 'resumed' | 'rotating' | 'created';
  code?: string;
  reason?: string;
  /** 是否写入了同 Team 的 mention 日志 */
  logged: boolean;
  /** 本次 send 的会话分组（0.19 S4） */
  conversation_id?: string;
}

/**
 * 地址归属判定（纯解析，不发网络）。
 *
 * `local_*` 由 Team 层在本机完成投递：判断「是不是本机」只有 app 层知道
 * （`node_id` + 展示名），但投递要用调用者的 agent id 与 Team roster，
 * 只有 Team 层有。所以 port 只回答「指向哪里」，不代做本地投递。
 */
export type FederationAddressPlacement =
  | { kind: 'local_human'; team_id?: string }
  | { kind: 'local_member'; principal: string; team_id: string }
  | {
      kind: 'remote';
      /**
       * q-federation-peer-alias：canonical 全形地址 `<principal>@<node_id>:<team_id>`。
       *
       * 2 段别名（`p@canary`）/ 3 段别名（`p@canary:team`）在这里就已经展开成对端的
       * **全 node_id**，调用方用它上 wire 并回显，**不要**再把别名发出去。缺省
       * （旧装配 / 字面 3 段）表示「输入本身已是全形」，用输入即可。
       */
      resolved_to?: string;
    }
  | {
      kind: 'invalid';
      code: string;
      reason: string;
      /**
       * `unsupported_team_broadcast` 专用：`@<node>:<team>` 里那个 team 段。
       * 调用方（Team 层）可用它附「该 team 的 roster 前 5」这类可操作信息。
       */
      team_id?: string;
    };

/**
 * `resolve` 的解析上下文（q-federation-peer-alias）。
 *
 * **不传 = 沿用旧口径**（2 段恒本机、无别名寻址），所以旧调用方行为逐字不变。
 */
export interface FederationAddressResolveContext {
  /**
   * 本机已存在的 team id 列表（Team 层 `store.list()`）。
   *
   * 2 段的歧义判定需要它：「本机有这个 team」与「peers 里登记了这个别名」同时成立
   * 时必须 fail-loud（`ambiguous_segment`），不取其一。缺省 = 调用方不知情 ⇒ 按今日
   * 「2 段恒本机」处理。
   */
  localTeamIds?: readonly string[];
}

/**
 * 裸 agent 名在可访问节点上的查找结果（0.27）。
 *
 * 候选用**地址**表示而不是 agent id：`team-info` 是脱敏目录（ADR-094 明确不返回
 * agent id / workspace / policy），而且在本方案里地址本来就是精确定位手段 ——
 * `<name>@<node_id>:<team_id>` 可以直接发回去。
 */
export interface FederationAgentCandidate {
  /** 完整地址 `<name>@<node_id>:<team_id>` */
  address: string;
  name: string;
  node_id: string;
  team_id: string;
}

export interface FederationLookupResult {
  candidates: FederationAgentCandidate[];
  /**
   * 预算内没查完（有 peer 超时 / 不可达）。
   *
   * 调用方要据此区分「查完了确实没有」和「没查完」：后者不能报 unknown，
   * 否则离线 peer 会被误报成「这个人不存在」。
   */
  timedOut: boolean;
}

/**
 * 跨节点发送端口（0.21）。由 app 层注入：`packages/agent` 不依赖 federation
 * client / 配置 / HTTP，只负责判断地址形式、填 `from` 与映射结果。
 */
export interface FederationSendPort {
  /** 本机节点 id；`from` 由 agent 层用 `<caller>@<nodeId>:<team>` 构造。 */
  readonly nodeId: string;
  /**
   * 判定地址指向本机还是远端（0.27）。本机结果由调用方就地投递，绝不出网。
   * 非法地址也在这里判，不发任何请求。
   *
   * `context`（q-federation-peer-alias）只影响 2 段：给了本机 team 清单才能区分
   * 「本机 team」与「peers 别名」，两者都命中时 fail-loud。缺省 = 旧口径。
   */
  resolve(to: string, context?: FederationAddressResolveContext): FederationAddressPlacement;
  /**
   * 在所有可访问节点上按名字找候选人（0.27）。
   *
   * **必须有总预算**：并发打所有 out peer，共用一个 deadline；不是每个 peer 各等
   * 一次超时。预算耗尽时返回已拿到的候选 + `timedOut: true`。
   */
  lookup(principal: string): Promise<FederationLookupResult>;
  send(input: FederationSendRequest): Promise<FederationSendResult>;
}

export interface FederationSendRequest {
  /** 完整地址 `<principal>@<node_id>:<team_id>`，由运行时填写，模型不能伪造 */
  from: string;
  /** 完整地址；模型原样给出，由 app 层解析 */
  to: string;
  content: string;
  conversation_id?: string;
}

export type FederationSendResult =
  | { status: 'queued'; message_id: string }
  | { status: 'rejected' | 'error'; code: string; reason: string };

/** Team 元数据 + 只追加日志的存储端口（文件实现见 team-store.ts） */
export interface TeamBinder {
  ensureForWorkspace(input: {
    workspace: string;
    name?: string;
    description?: string;
    policy?: Record<string, unknown>;
  }): Promise<TeamRecord>;
  /** 自动创建：只读 TeamRecord（workspace）；不存在返回 undefined */
  get(teamId: string): TeamRecord | undefined;
}

export interface TeamStore extends TeamBinder {
  /** 配置声明：只补写缺失的 team.json，不创建 Agent、不覆盖已有字段 */
  seed(declarations: readonly TeamDeclaration[]): Promise<void>;
  /** S10.3：创建 / 幂等复用 workspace 已有的 Team；不 spawn 成员 */
  create(input: TeamCreateInput): Promise<{ record: TeamRecord; deduplicated: boolean }>;
  /** S10.3：更新可变字段；归档 Team 拒绝；先落盘再改内存 */
  update(teamId: string, patch: TeamUpdatePatch): Promise<TeamRecord>;
  /** S10.3：归档（幂等）；先落盘再改内存；roster 检查在 TeamService */
  archive(teamId: string): Promise<TeamRecord>;
  /** 0.27：写 spawn_frozen（true 写入，false 删除字段）；先落盘再改内存 */
  setSpawnFrozen(teamId: string, frozen: boolean): Promise<TeamRecord>;
  get(teamId: string): TeamRecord | undefined;
  /** 解析后的 policy；手改非法预算 warning + 忽略，返回 undefined / 去掉非法子结构 */
  policy(teamId: string): TeamPolicy | undefined;
  list(): TeamRecord[];
  readLog(teamId: string, options?: { limit?: number }): Promise<TeamLogEntry[]>;
  /** 同 `readLog`，但额外返回窗口前是否还有日志（供 `teams.get` 游标翻页）。 */
  readLogWindow(
    teamId: string,
    options?: { limit?: number; before?: string },
  ): Promise<TeamLogReadWindow>;
  /** 串行追加；失败抛出 */
  appendLog(entry: TeamLogEntry): Promise<void>;
  /** 等待串行写链落盘（关闭 / 测试用） */
  flush(): Promise<void>;
}

/** TeamService 事件（指针用途）：绝不含正文。 */
export interface TeamServiceEvent {
  team_id: string;
  /** 日志写入类别，或 roster / spawn 冻结变更 */
  kind: 'post' | 'mention' | 'reply' | 'system' | 'roster' | 'spawn';
  /** 日志写入成功后的 message_id；roster 事件缺省 */
  message_id?: string;
  /** kind === 'spawn' 时的冻结状态 */
  frozen?: boolean;
}

/** Team 能力层（AgentService 之上的 roster / 日志 / 定向投递） */
export interface AgentTeamService {
  readonly tenantId: string;
  /** S10.3：创建 Team（workspace 已有 Team 时幂等复用，返回同一个 TeamSummary） */
  create(input: TeamCreateInput): Promise<TeamSummary>;
  /** S10.3：更新 Team 元数据；归档 Team 抛 team_archived */
  update(input: TeamUpdateInput): Promise<TeamSummary>;
  /** S10.3：归档空 Team；仍有 present 成员时抛 team_not_empty */
  archive(input: TeamArchiveInput): Promise<TeamSummary>;
  /** 0.27：冻结 / 解冻 Team 的 spawn 闸门；返回最新摘要 */
  setSpawnFrozen(teamId: string, frozen: boolean): Promise<TeamSummary>;
  /** 0.27：同步读取冻结状态；Team 不存在视为未冻结 */
  isSpawnFrozen(teamId: string): boolean;
  list(options?: TeamListOptions): Promise<TeamSummary[]>;
  get(teamId: string, options?: TeamGetOptions): Promise<TeamDetail | undefined>;
  roster(teamId: string, options?: TeamRosterOptions): Promise<TeamMemberSummary[]>;
  post(input: TeamPostInput): Promise<TeamPostResult>;
  /** 追加撤回 tombstone；目标必须仍在可读日志窗口内。 */
  retract(input: TeamRetractInput): Promise<TeamRetractResult>;
  /**
   * 消费一条 team 消息的 inbox 投递（编辑按钮）：不写 tombstone、不改日志，
   * 只级联撤回各收件成员 inbox 里的那一份（见 TeamRecallDeliveryInput）。
   */
  recallDelivery(input: TeamRecallDeliveryInput): Promise<TeamRecallDeliveryResult>;
  /** 未知 Team 返回 undefined；业务失败抛 TeamError */
  members(input: TeamMembersInput): Promise<TeamMembersResult | undefined>;
  /** 成员 ExecutionUnit 的 A2A send */
  send(input: TeamAgentSendInput): Promise<TeamAgentSendResult | SendResult>;
  /** 成员 ExecutionUnit 的 list：有 Team 只返回同 Team  roster；无 Team 返回自己的可见成员 */
  listForCaller(sessionId: string): Promise<TeamMemberSummary[]>;
  /** body session -> 成员（含 team_id） */
  identify(sessionId: string): Promise<TeamMemberSummary | undefined>;
  /** conversation 预算状态 / 人工 override（0.19 S4；只由人力入口调用） */
  budget?(input: BudgetStatusInput | BudgetOverrideInput): Promise<BudgetOverview>;
  /** 订阅日志写入 / roster 变更事件（只带指针，不含正文）；返回取消函数 */
  subscribe(listener: (event: TeamServiceEvent) => void): () => void;
  dispose(): void;
}

/** Team 层稳定错误码（RPC / CLI 据此映射） */
export type TeamErrorCode =
  | 'team_not_found'
  | 'team_conversation_not_found'
  | 'team_log_write_failed'
  | 'team_binding_requires_name'
  | 'team_already_in_team'
  | 'team_not_member'
  | 'team_private_member'
  | 'team_no_team'
  | 'team_self_mention'
  | 'team_owner_not_rosterable'
  | 'team_not_empty'
  | 'team_archived'
  | 'unknown_member'
  | 'invalid_input'
  | 'not_visible'
  // 0.38：撤回目标不在可读窗口 / 已被撤回。
  | 'message_not_found'
  | 'conflict';

export class TeamError extends Error {
  readonly code: TeamErrorCode;

  constructor(code: TeamErrorCode, message: string) {
    super(message);
    this.name = 'TeamError';
    this.code = code;
  }
}
