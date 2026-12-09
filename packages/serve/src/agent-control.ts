/**
 * canonical `agents.create|update|close` 的结构化控制面端口（0.25）。
 *
 * `packages/serve` 不依赖 `@vessel-agent/agent`（分包方向不可倒置）：
 * app 侧把 AgentService 适配成此结构接口注入，gateway 与（后续的）owner
 * 端点共用同一套 handler，不做二次生命周期逻辑。
 *
 * 所有方法都是批量的：单条调用 = 单元素数组；结果与输入同序，
 * 单条失败不影响其它条目（与 `AgentService.new` / `close` 的批量语义一致）。
 *
 * @module @vessel-agent/serve
 */

import type { RunTrigger } from '@vessel-agent/core';

/** 成员可见性（与 packages/agent 的 MemberVisibility 同值）。 */
export type AgentVisibilityLike = 'private' | 'team' | 'tenant';

/** 成员角色（与 packages/agent 的 AgentRole 同值）；转换只经 `agents.update`。 */
export type AgentRoleLike = 'member' | 'temporary';

/** 成员状态机值（含只读 legacy `stale`）。 */
export type AgentStateLike =
  | 'created'
  | 'idle'
  | 'running'
  | 'waiting_permission'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'closed'
  | 'stale';

/** 成员对外状态（MemberStatus 的结构化子集；未知字段忽略）。 */
export interface AgentStatusLike {
  id: string;
  session_id: string;
  name?: string;
  parent_id?: string;
  /**
   * 树深度（depth-color D1 additive）：parent 链服务端真值（根 = 0）。
   * 旧快照 / 老适配器缺省时 publicMember 回落 0（字段早已下发，值不再是假 0）。
   */
  depth?: number;
  /** v3 成员角色；旧快照可能缺省。 */
  role?: AgentRoleLike;
  /** 归属 principal；缺省 = peer（无 owner） */
  owner?: string;
  visibility: AgentVisibilityLike;
  state: AgentStateLike;
  presence?: 'live' | 'gone';
  membership?: 'present' | 'left';
  team_id?: string;
  /** 成员自身 cwd 根（create 时显式选中 Team 的 workspace 快照；缺省=未设）。 */
  cwd?: string;
  /** 显式工作区绑定（缺省=未绑定）。 */
  active_workspace?: string | null;
  epoch?: number;
  current_tool?: string;
  last_seen?: number;
  /** 显式模型 pin（只读 additive，model-registry A+B）；缺省 = 跟随节点默认。 */
  model?: string;
  /** 显式 thinking 档位（只读 additive，q-thinking-agent-level-b2）；缺省 = 跟随默认链。 */
  thinking_level?: string;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    total_cost?: number;
  };
  body_history?: Array<{
    session_id: string;
    epoch: number;
    started_at: number;
    retired_at: number;
  }>;
  /**
   * 0.55 additive：这具 body 的硬错误闸（缺省 = 能接活）。
   *
   * 与 `MemberStatus.bodies[].blocked` 是**同一个对象**、同一个名字、同一个形状：闸是
   * body 维度的事实，但「这个成员跑不动了、因为什么」是看列表的人唯一要知道的一句，
   * 所以在这里提到顶层，省得每个消费方都去翻 bodies 数组。缺省时**不写这个键**
   * （不是 `blocked: null`）—— 「没有闸」和「闸的字段解析失败」不能长得一样。
   */
  blocked?: { code: string; reason: string; at: number };
}

/** `agents.create` 的单个条目（workspace 由 handler 从 team_id 解析后填入）。 */
export interface AgentCreateLikeInput {
  /**
   * 0.28（D10）：本地装配层直接调用时指定 agent id。
   *
   * 仅进程内适配器使用（`local-run-adapter`）：把 agent id 定成已有的会话 id，
   * 使 `create` 生成的唯一 body 恰好就是那个会话，避免「agent 自带一具 body +
   * 会话再建一具」的双 body（CONTRACT-0.28 §1 要求恰好一具）。
   * **不进 gateway 的 `agents.create` schema**：远端仍由服务生成 id。
   */
  id?: string;
  /** 输入判别（不落盘）：peer 无 owner 且绑定 team；contractor 归属调用者。缺省 = 旧行为。 */
  kind?: 'peer' | 'contractor';
  /** peer / 成员派生路径：按已存在 Team 绑定；peer 必填。 */
  team_id?: string;
  /**
   * 显式工作区绑定（main 裁；owner 传输特权）：这具 body 的工具在哪个目录跑。
   * 写时三项校验在 agent service（绝对路径／存在且是目录／不落在主 checkout）。
   */
  active_workspace?: string;
  name?: string;
  /** q-session-naming：首会话显式标题（同 create/hire 工具口径；缺省由 service 决定）。 */
  title?: string;
  /**
   * 灰度A（main 裁 a·additive 可选参数）：spawn 时声明首会话投射模式
   * （`placeholder`/`passthrough`）。词表/父收窄校验在 agent 层
   * `declareSessionProjection`；缺省＝placeholder（旧行为不变）。
   */
  projection_mode?: string;
  model?: string;
  /** 显式 thinking 档位（q-thinking-agent-level-b2）；auto/缺省 = 跟随默认链，不物化。 */
  thinking_level?: string;
  system_prompt?: string;
  /** team_id 解析出的 workspace；缺省 = AgentService 的默认 workspace 规则。 */
  workspace?: string;
  visibility?: AgentVisibilityLike;
  /**
   * 发送者 / 所有者身份。只由合成 owner principal 填入（root owner id）；
   * gateway 不传，沿用 AgentService 的 `DEFAULT_OWNER`。
   */
  owner?: string;
  /**
   * 调用者 id：写入 `agent.spawned` 审计事件；q-member-depth D-1 起若为本机在册
   * 成员，peer 创建自动派生落盘 parentId（创建链），不再仅审计。
   */
  spawnedBy?: string;
  /** 同 `owner`，合成 owner 创建的成员与 owner 建立父子关系。 */
  parent_id?: string;
  /**
   * CREATE-0.39：来源 session。传了即以该 session 的稳定 transcript 为新
   * agent 的种子；不传 = 冷建。源 agent / 源 session 零改动。
   */
  from_session_id?: string;
  /** 仅 `from_session_id` 存在时合法；缺省 copy，compact 必须显式。 */
  seed?: AgentCreateSeedLike;
  /** 仅 `from_session_id` 存在时合法；`sessions.get().messages` 下标。 */
  keep_messages?: number;
  /**
   * q-hire-prompt：可选启动任务（与 rotate 的 startup_prompt 语义对齐）。
   * 非空时创建提交后立即作为首条 user message 投递并触发首轮 run；缺省 = 创建后 idle。
   */
  startup_prompt?: string;
  /**
   * q-error-e3 §3.7（仅内部装配，不暴露为 RPC 参数）：RPC 触发的 run correlation。
   * 只带 startup_prompt 的 create 填；app 适配器透传进 deliverStartupPrompt → admit。
   */
  triggered_by?: RunTrigger;
}

/** CREATE-0.39：种子方式；缺省 copy，compact 必须显式。 */
export type AgentCreateSeedLike = 'copy' | 'compact';

/** `agents.list` 的过滤条件；viewer 用于 private 可见性。 */
export interface AgentListLikeInput {
  viewer?: string;
  visibility?: AgentVisibilityLike;
  state?: AgentStateLike | readonly AgentStateLike[];
  parent_id?: string;
}

/** `agents.send` 的单个条目（strict send：不 resume）。 */
export interface AgentSendLikeInput {
  to: string;
  /** `interrupt + message_id` 时可为空：正文取自 inbox 里的既有消息。 */
  content: string;
  conversation_id?: string;
  /** 合成 owner principal 的 agent id；缺省由 app 适配器使用 DEFAULT_OWNER。 */
  from?: string;
  /** 0.32-D：打断当前 run，并把本次消息 / message_id 指定的 inbox 消息优先投递。 */
  interrupt?: boolean;
  /** 0.41：只 append inbox + 摘要唤醒，不抢占、不产生普通 run；与 interrupt 互斥。 */
  notify?: boolean;
  message_id?: string;
  /**
   * q-error-e2 §3.7（仅内部装配，不暴露为 RPC 参数）：RPC 触发的 run correlation。
   * 普通 send 透传进 admit → run.started；notify（wake）随 inbox 条目落盘，
   * 队头直投 / 重启恢复原样带回（q-wakedelivery-triggered-by）。interrupt 不带
   * （重投既有消息时由条目自带的 correlation 带回）。与 SendInput 同口径。
   */
  triggered_by?: RunTrigger;
}

/** `agents.dispatch` 的单个条目。 */
export interface AgentDispatchLikeInput {
  to: string;
  content: string;
  conversation_id?: string;
  /** CREATE-0.39：resume 失败后是否自动创建。 */
  allow_auto_create?: boolean;
  from?: string;
  /**
   * q-error-e3 §3.7（仅内部装配，不暴露为 RPC 参数）：RPC 触发的 run correlation。
   * dispatch 恒 work-only；app 适配器透传进 admit（E2 同款 additive）。
   */
  triggered_by?: RunTrigger;
}

/** `agents.update` 的单个条目。 */
export interface AgentUpdateLikeInput {
  agent_id: string;
  name?: string;
  model?: string;
  /** 显式 thinking 档位；'auto' = 清除回落默认链；live 读下一请求生效（非 next_body）。 */
  thinking_level?: string;
  system_prompt?: string;
  /** 目标角色；缺省 = 不转换。 */
  role?: AgentRoleLike;
  /** wire 的 `team_id`；转换目标 Team（缺省语义由服务按目标角色决定）。 */
  teamId?: string;
  /** 转换发起者：`principal.agent_id ?? 'human'`；只随角色 / Team 转换发送。 */
  from?: string;
  /** 显式工作区绑定（main 裁；owner 传输特权）：字符串＝绑定，`null`＝清除；缺省＝不改。 */
  active_workspace?: string | null;
  /** 动态改上级（q-agents-update-parent-id·main 裁）：新 parent 成员 id；owner 同步；缺省＝不改。 */
  parent_id?: string;
}

/** 成功条目：create / update 返回成员状态；update 额外带变化字段。 */
export interface AgentLifecycleOkLike {
  ok: true;
  agent: AgentStatusLike;
  /** 只有 update 会带：实际变化的字段名。 */
  changed?: string[];
  /** 只有 model / system_prompt 实际变化时出现。
   * q-model-live-switch P2（D-A=a）：model 变更即时重生 ⇒ 'respawned'；
   * 无活体 / 重生失败 / system_prompt 变更仍 'next_body'。 */
  applies_to?: 'next_body' | 'respawned';
  /** model 即时重生失败的原因（fail-loud；pin 已落盘，下一具 body 用新值）。 */
  respawn_error?: string;
  /** 即时重生成功时的新 primary body session id。 */
  respawned_session_id?: string;
}

/** close 成功条目：批量契约统一带 `agent`，并保留关闭结果字段。 */
export interface AgentCloseOkLike {
  ok: true;
  agent: AgentStatusLike;
  agent_id: string;
  closed: true;
}

/** 失败条目：稳定 code + 人读 message。 */
export interface AgentLifecycleFailLike {
  ok: false;
  code: string;
  error: string;
  /** Stage 3 conflict payload：当前 active run */
  run_id?: string;
  /** Stage 3 conflict payload：目标 Session */
  session_id?: string;
  /** Stage 3 conflict payload：当前有效 SessionLease 的 fencingToken（无则 null） */
  lease_token?: number | null;
  /** Stage 3 conflict payload：当前 binding epoch */
  epoch?: number;
}

export type AgentLifecycleItemLike = AgentLifecycleOkLike | AgentLifecycleFailLike;
export type AgentCloseItemLike = AgentCloseOkLike | AgentLifecycleFailLike;

export interface AgentLifecycleBatchResultLike {
  results: AgentLifecycleItemLike[];
}

export interface AgentCloseBatchResultLike {
  results: AgentCloseItemLike[];
}

/** `agents.send` 成功条目：strict send 已入队（work / urgent）。 */
export interface AgentSendQueuedOkLike {
  ok: true;
  queued: true;
  message_id: string;
  state: AgentStateLike;
}

/**
 * `agents.send` 成功条目：notify 已 append（0.41）。`resolved_to` /
 * `conversation_id` 在 serve 适配层缺省（`SendResult` 不携带），按可选处理。
 */
export interface AgentSendNotifiedOkLike {
  ok: true;
  notified: true;
  message_id: string;
  resolved_to?: string;
  conversation_id?: string;
  wake: boolean;
  resolution: 'live' | 'gone';
}

/**
 * `agents.send` 成功条目（q-drain-presence-strict-reject，D4 additive）：正文已落
 * durable inbox 但**无 run、未接单**（deferred）——不谎报 queued。reason / retry_after_ms
 * 与 AdmitResult 同口径随带；调用方不要重发（恢复链路接管）。
 */
export interface AgentSendDeferredOkLike {
  ok: true;
  deferred: true;
  message_id: string;
  state: AgentStateLike;
  reason?: string;
  retry_after_ms?: number;
}

export type AgentSendOkLike =
  | AgentSendQueuedOkLike
  | AgentSendNotifiedOkLike
  | AgentSendDeferredOkLike;

export type AgentSendItemLike = AgentSendOkLike | AgentLifecycleFailLike;

export interface AgentSendBatchResultLike {
  results: AgentSendItemLike[];
}

/** `agents.dispatch` 成功条目：统一 dispatch 的结果（resolution 为 live/resumed/rotating/created）。 */
export interface AgentDispatchOkLike {
  ok: true;
  status: 'queued';
  message_id: string;
  resolved_to: string;
  resolution: 'live' | 'resumed' | 'rotating' | 'created';
  conversation_id?: string;
}

export type AgentDispatchItemLike = AgentDispatchOkLike | AgentLifecycleFailLike;

export interface AgentDispatchBatchResultLike {
  results: AgentDispatchItemLike[];
}

/** `sessions.create` 的输入（CONTRACT-0.39 §2.1）。 */
export interface SessionCreateLikeInput {
  /** 无来源时必填；有来源时可省（由源推断），两者不一致 → invalid_params。 */
  agent_id?: string;
  /** 来源 session；必须是该 agent 当前 primary。 */
  from_session_id?: string;
  /** 仅 `from_session_id` 存在时合法；缺省 copy。 */
  seed?: AgentCreateSeedLike;
  /** 仅 `from_session_id` 存在时合法；`sessions.get().messages` 下标。 */
  keep_messages?: number;
  /** 新 session 首条输入；给了才起 run。 */
  startup_prompt?: string;
  /**
   * Additive (title_source): human name for the new session. Stored as
   * title_source: 'manual' so automatic naming never overwrites it.
   */
  title?: string;
  /** 缺省 conversation；仅 `from_session_id` 存在时合法。 */
  mode?: 'conversation' | 'both';
  /** mode=both 时必填。 */
  files?: { ref: string; paths: string[] };
  /**
   * 0.53 U1（ADR-104 §8.3，additive）：新会话的上下文投射模式。
   *
   * 缺省 = `placeholder`（用户口径；`passthrough` 是手动 opt-in 的逃生门）。
   * 校验 / 拒绝码收口在 agent 层：`projection_declaration_invalid` /
   * `projection_mode_unavailable` / `projection_mode_not_allowed`。
   */
  projection_mode?: string;
  /**
   * q-error-e3 §3.7（仅内部装配，不暴露为 RPC 参数）：RPC 触发的 run correlation。
   * 只带 startup_prompt 的 sessions.create 填；透传进 admit（缺省不变）。
   */
  triggered_by?: RunTrigger;
}

/** `sessions.create` 的结果（CONTRACT-0.39 §2.3）；无来源时省略 source / seed / counts。 */
export interface SessionCreateLikeResult {
  agent_id: string;
  session_id: string;
  /** Additive: echoed only when the request named the session. */
  title?: string;
  source_session_id?: string;
  seed?: AgentCreateSeedLike;
  keep_messages?: number;
  keep_projected?: number;
  copied_messages?: number;
  primary: true;
  /** 仅 mode=both（文件回滚由入口层执行）。 */
  files_restored?: number;
  files_skipped?: number;
}

/** `sessions.restart`：同一 session 换 binding（epoch+1）。 */
export interface SessionRestartLikeInput {
  session_id: string;
  startup_prompt?: string;
}

export interface SessionRestartLikeResult {
  agent_id: string;
  session_id: string;
  from_epoch: number;
  epoch: number;
}

/** `sessions.activate`：把 primary / bindingHistory 中的 session 切回 primary。 */
export interface SessionActivateLikeInput {
  session_id: string;
  startup_prompt?: string;
  /**
   * q-error-e3 §3.7（仅内部装配，不暴露为 RPC 参数）：RPC 触发的 run correlation。
   * 只带 startup_prompt 的 sessions.activate 填；透传进 admit（缺省不变）。
   */
  triggered_by?: RunTrigger;
}

export interface SessionActivateLikeResult {
  agent_id: string;
  session_id: string;
  previous_session_id: string;
  epoch: number;
  /** 目标本来就是当前 primary 时为 true。 */
  noop: boolean;
}

/**
 * `sessions.create{mode:'both'}` 的 git restore 入口；必须在切换 session 之前调用。
 * 未注入 = git restore 不可用（`not_supported`）。
 */
export interface SessionRestoreFilesLikeInput {
  agent_id: string;
  session_id: string;
  files: { ref: string; paths: string[] };
}

export interface SessionRestoreFilesLikeResult {
  files_restored: number;
  files_skipped: number;
}

/**
 * 注册 ref 校验失败的结构化形状（q-error-e2 §3.6）。
 * 与 packages/agent 的 ModelRefErrorInfo 同形（结构类型兼容，分包方向不倒置）：
 * wiring 直接透传 ModelRefError 字段，不再拼 string。
 */
export interface ModelRefErrorLike {
  /** 稳定领域码（当前唯一 'unknown_ref'） */
  code: string;
  /** 未命中的 ref 原文 */
  ref: string;
  /** 人读错误文案（不含候选拼接） */
  message: string;
  /** 注册 ref 候选；非 ModelRefError 兜底时缺省 */
  candidates?: string[];
}

/**
 * 注入的 Agent 生命周期控制面；`tenantId` 决定 canonical RPC 的 tenant 作用域。
 * 未注入 / tenant 不匹配时 `agents.create|update|close` 返回 `not_found`。
 */
export interface AgentControlLike {
  readonly tenantId: string;
  /** 批量创建；条目并行，结果与输入同序。 */
  create(inputs: AgentCreateLikeInput[]): Promise<AgentLifecycleBatchResultLike>;
  /** 批量更新；条目并行，结果与输入同序。 */
  update(inputs: AgentUpdateLikeInput[]): Promise<AgentLifecycleBatchResultLike>;
  /** 批量关闭；条目并行，结果与输入同序。 */
  close(agentIds: string[], caller?: { agentId?: string }): Promise<AgentCloseBatchResultLike>;
  /** 按成员 id / 当前 Binding session 查找（忽略可见性）；未知返回 undefined。 */
  get(agentId: string): Promise<AgentStatusLike | undefined>;
  /** 成员列表；viewer 决定 private 可见性。 */
  list(input?: AgentListLikeInput): Promise<AgentStatusLike[]>;
  /**
   * 按 dispatch 的寻址规则（id / 当前 Binding session / 唯一 present name）解析目标。
   * 未知或同名歧义返回 undefined；只用于 team-scoped token 的作用域校验。
   */
  resolve(target: string): Promise<AgentStatusLike | undefined>;
  /** 批量 strict send（不 resume）；条目并行，结果与输入同序。 */
  send(inputs: AgentSendLikeInput[]): Promise<AgentSendBatchResultLike>;
  /** 批量 dispatch；条目并行，结果与输入同序。 */
  dispatch(inputs: AgentDispatchLikeInput[]): Promise<AgentDispatchBatchResultLike>;
  /**
   * 只读 inbox 视图（`agents.inbox`）。**不改状态**：不消费、不 hold / unhold。
   * `messageIds` 非空时才带 `text`（点某条 peek 正文用），RPC 层限制一次 ≤10 条。
   */
  inbox?(
    agentId: string,
    options?: AgentInboxLikeOptions,
  ): AgentInboxLikeResult | Promise<AgentInboxLikeResult>;
  /**
   * 撤回待处理输入（`agents.recall`，0.53）：把消息从「将执行」集合里拿走。
   *
   * human 源 = 真删（inbox discard）；agent 源 = unhold 留档。入参 `discard: true` 时
   * **不看来源一律真删**（additive，「移除」语义）。未实现（缺省）时 RPC 回
   * `not_supported`。**不给条目加 run id**：取消只按 message id 反查，run 是执行侧的一次
   * 尝试，不该写进消息。
   */
  recall?(input: AgentRecallLikeInput): AgentRecallLikeResult | Promise<AgentRecallLikeResult>;
  /**
   * 认领待处理输入（`agents.claim`，0.51）：**「这条我已经拿到了，别再投给我」**。
   *
   * 与 `recall` 的区别只在「拿走之后留什么」：recall 真删（human 源）/ 留档（agent 源），
   * claim 一律**消费**（标 consumed + 解 hold）—— 条目不再投递、不再出现在 `agents.inbox`
   * 里，下一次 append 裁剪时清掉。**不可逆**（没有 unclaim），所以前端只把它放在
   * 「已经看到正文」的入口上。未实现（缺省）时 RPC 回 `not_supported`。
   */
  claim?(input: AgentClaimLikeInput): AgentClaimLikeResult | Promise<AgentClaimLikeResult>;
  /**
   * 0.51（可选）：该成员的**真实**工具面（`tools.list{agent_id}` 的唯一数据源）。
   *
   * **可选**是硬口径：老适配器 / 老注入没有它时，`tools.list{agent_id}` 退化成节点口径
   * （同一个 `{ tools }` 形状），谁都不会因此炸；不传 `agent_id` 的口径在任何情况下不受
   * 影响。有透传但答不出（未知成员 / 老执行内核）返回 `undefined` ⇒ RPC 报 `not_found`，
   * 不静默给空列表。数据来自执行内核的真实注册路径 —— 这里只透传，不自己拼工具清单。
   */
  toolSurface?(
    agentId: string,
  ): AgentToolEntryLike[] | undefined | Promise<AgentToolEntryLike[] | undefined>;
  /**
   * 通用成员级工具（当前只有 `inbox`）：所有成员共有、与具体成员无关的工具描述符。
   *
   * 工具权限统一规范（additive，可选）：节点口径清单（`tools.list` /
   * `capabilities.list` / `nodeInfo.capabilities.tools`）与 `permissions.setToolPolicy`
   * 的存在性校验经此把通用成员工具纳入同一份权限面。老适配器没实现时退回纯全局
   * 工具口径，形状不变。数据来自执行内核的真实注册路径 —— 这里只透传。
   */
  commonToolSurface?(): AgentToolEntryLike[] | undefined;
  /**
   * `sessions.create`（CREATE-0.39）：同 agent 新 session，成为唯一 primary。
   * 失败以 AgentError 形状（`code` + `message`）reject，RPC 层统一映射。
   */
  createSession(input: SessionCreateLikeInput): Promise<SessionCreateLikeResult>;
  /** `sessions.restart`（CREATE-0.39）：同一 session 原地换 binding（epoch+1）。 */
  restartSession(input: SessionRestartLikeInput): Promise<SessionRestartLikeResult>;
  /** `sessions.activate`（CREATE-0.39）：把保留 session 切回 primary。 */
  activateSession(input: SessionActivateLikeInput): Promise<SessionActivateLikeResult>;
  /**
   * `sessions.create{mode:'both'}` 的文件回滚端口（asm 注入）：必须在切换 session
   * 前执行；未注入 = git restore 不可用。
   */
  restoreFiles?(input: SessionRestoreFilesLikeInput): Promise<SessionRestoreFilesLikeResult>;
}

/**
 * 工具条目（`tools.list` 的 `tools[]`）：节点与成员是同一种形状。
 *
 * 没有 `source` / `surface` 之类第二层字段 —— 0.51 用户裁定「成员用的就是节点有的那一份，
 * 不要区分成员工具面和节点工具面」，那一层连同 `unavailable` 一起删掉了。
 */
export interface AgentToolEntryLike {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  has_permission_check: boolean;
}

/** `agents.inbox` 入参（只读）。 */
export interface AgentInboxLikeOptions {
  /** 缺省 true：连「已排进队列、尚未成为 run input」的 held 一起列出。 */
  includeHeld?: boolean;
  /** 只读正文的 id 列表（≤10）；非空时结果条目带 `text`。 */
  messageIds?: readonly string[];
  /**
   * 只返回归属这个会话的条目（0.53 additive）：等值比较，缺 `session_id` 的老条目永不命中。
   * 条带按 `session_id === 选中会话` 取数，服务端过滤后客户端不再猜归属。
   */
  sessionId?: string;
}

/** `agents.inbox` 结果条目。 */
export interface AgentInboxLikeEntry {
  message_id: string;
  from: string;
  summary: string;
  status: 'unread' | 'held';
  ts: number;
  /** 归属会话（0.53 additive）；缺省 = 老条目 / 非 input 投递 ⇒ 归属未知。 */
  session_id?: string;
  /**
   * 发送方显示名（0.51 additive）：入队时就存下的 `agent:<name>` 的 name 段。
   * 缺省 = 老条目 / 联邦 / 无本机名 ⇒ 前端退化成短 id（**绝不显示裸 UUID**）。
   */
  from_name?: string;
  /** 仅当请求带 `messageIds` 且命中时存在。 */
  text?: string;
}

/** `agents.inbox` 结果。 */
export interface AgentInboxLikeResult {
  /** 这批条目所属的 agent（0.53 additive）：前端据此调 `agents.recall`。 */
  agent_id?: string;
  unread: number;
  pending: number;
  entries: AgentInboxLikeEntry[];
}

/** `agents.recall` 入参（0.53）：按 message id 撤回待处理输入。 */
export interface AgentRecallLikeInput {
  agent_id: string;
  message_ids: readonly string[];
  /**
   * additive（2026-12-09 用户裁）：`true` ⇒ **不分来源一律真删**（「移除」语义）；
   * 缺省 = 旧分档（human 真删 / 其它 unhold 留档）。适配器逐字透传给 service。
   */
  discard?: boolean;
}

/** `agents.recall` 的单条跳过原因。 */
export interface AgentRecallLikeSkip {
  message_id: string;
  reason: 'not_found' | 'consumed' | 'active';
}

/** `agents.recall` 结果（与 inbox 的 discard 口径同形，前端可直接用）。 */
export interface AgentRecallLikeResult {
  deleted: string[];
  skipped: AgentRecallLikeSkip[];
}

/** `agents.claim` 入参（0.51）：按 message id 认领「已经看到正文」的待处理输入。 */
export interface AgentClaimLikeInput {
  agent_id: string;
  message_ids: readonly string[];
}

/**
 * `agents.claim` 的单条跳过原因。
 *
 * 没有 `active` 这一档（recall 有）：一条正在跑的消息在开跑那一刻就已 consumed，落进来
 * 的判据与「已经拿走过」完全相同。
 */
export interface AgentClaimLikeSkip {
  message_id: string;
  /** `pending`：仍在跑的 bash 作业占位（还没结果，不可认领；q-async-bash-viz）。 */
  reason: 'not_found' | 'consumed' | 'pending';
}

/**
 * `agents.claim` 结果：`claimed` = 真的被拿走（→ consumed）的 id，`skipped` = 没拿成的。
 *
 * 与 `agents.recall` 的 `{deleted, skipped}` 同形（条带对两个动作写同一套「本地减法 +
 * 如实报失败」）；差别是出口不可逆：claim 之后这些条目不再投递、不再出现在 `agents.inbox`。
 */
export interface AgentClaimLikeResult {
  claimed: string[];
  skipped: AgentClaimLikeSkip[];
}
