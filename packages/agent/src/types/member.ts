/**
 * 成员状态 / 可见性 / Binding / 持久化记录契约。
 * W1-4 纯移动自 types.ts（L34-231），零行为变更。
 */

import type { Usage } from '@vessel-agent/core';

/** 成员状态（终态：completed / failed / cancelled / closed） */
export type MemberState =
  | 'created'
  | 'idle'
  | 'running'
  | 'waiting_permission'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'closed'
  | 'stale';

/** 成员可见性；private 仅 owner 可见 */
export type MemberVisibility = 'private' | 'team' | 'tenant';

/**
 * 成员角色（v3 持久化；0.28 收窄为两值）：
 * - `member`：Team 成员；owner = self，必须有 Team，team 可见。`main` 也是 member；
 * - `temporary`：临时成员；owner = 雇佣者（缺省 `human`），parent 缺省 owner，Team 可选。
 *
 * 0.27 的 `single`（无 Team 的独立 agent）已删除：所有 agent 都属于某个 Team。
 * 存量快照里的 `role:'single'` 在读取时降级为 `member`（见 `snapshot.ts`）。
 */
export type AgentRole = 'member' | 'temporary';

/** 进程内存在性：live 表示 engine 在当前进程可用，gone 表示需要 resume（不持久化） */
export type MemberPresence = 'live' | 'gone';

/** 成员归属：present 在册，left 已关闭（持久化） */
export type MemberMembership = 'present' | 'left';

/** Binding 轮换相位（不持久化；S2 rotate 使用） */
export type MemberRotation = 'stable' | 'rotating';

/** Binding 指针：body_id ≡ session_id，epoch 由 current_body 派生 */
export interface BindingPointer {
  session_id: string;
  epoch: number;
  started_at: number;
}

/** body_history 上限；超出时丢弃最旧条目 */
export const MAX_BINDING_HISTORY = 20;

/** 已退役 Binding 的历史条目；只追加，有界（最多 20 条） */
export interface BindingHistoryEntry extends BindingPointer {
  retired_at: number;
}

/**
 * 硬错误闸（0.55）：这具 body 为什么不再自动接单（进程内状态，不落盘）。
 *
 * 只在**不可重试的 provider 硬错误**之后写（`toErrorEnvelope` 的 category=provider 且
 * retryable=false、`classifyProviderRetry` 也不允许重发）：上下文超限 / 认证 / 余额 /
 * 模型不存在这一类错误的共同点是「同一份请求再发一次必然再失败」，自动链路每多发一次
 * 就多烧一次钱、并在 Team 里重复同一条失败。
 *
 * 闸落下后 body 照旧收消息（落 durable inbox + pending/hold 保留），只是不再开新 run；
 * 解闸只有一条显式动作（人类投递 / interrupt / 换新 body），见 `AgentService` 的
 * `unblockBodies`。字段与 budget 的 `blocked` 同义：**不接活，不是不存在**。
 */
export interface BodyBlocked {
  /** 稳定错误码（`toErrorEnvelope().error_code`，如 `provider_context_overflow`） */
  code: string;
  /** 单行原因（已折行 + 截断；原样来自 provider 的错误文本） */
  reason: string;
  /** 闸落下时刻（epoch ms） */
  at: number;
}

/** ExecutionUnit 的对外状态（`body_id ≡ session_id`） */
export interface ExecutionUnitStatus {
  session_id: string;
  epoch: number;
  state: 'idle' | 'running' | 'waiting_permission' | 'closed';
  primary: boolean;
  created_at: number;
  last_active_at: number;
  /** 0.55 additive：硬错误闸的现场（缺省 = 这具 body 能接活） */
  blocked?: BodyBlocked;
}

/** 持久化的 Binding 记录（v4 唯一真相） */
export interface PersistedBindingRecord {
  body_id: string;
  epoch: number;
  created_at: number;
  last_active_at: number;
  retired_at?: number;
  primary?: boolean;
}

/** 成员对外状态（E1 冻结形状；新字段 additive） */
export interface MemberStatus {
  id: string;
  session_id: string;
  name?: string;
  /** 创建链成员 id（q-member-depth D-1：永久/临时同口径；与 owner 正交） */
  parent_id?: string;
  /**
   * 树深度（depth-color D1 additive）：parent 链解析的服务端真值（根 = 0）。
   * 单一事实源 = `registry.ts#memberDepths`；旧快照 / 老 gateway 缺省时消费方回落。
   */
  depth?: number;
  /** 成员角色（v3；由持久化记录派生） */
  role: AgentRole;
  /**
   * 归属 / private 可见性 principal（v3 写入总有：member = self，
   * temporary = 雇佣者，缺省 `human`）。DTO 保留可选以兼容旧 wire。
   */
  owner?: string;
  visibility: MemberVisibility;
  state: MemberState;
  current_tool?: string;
  last_seen?: number;
  usage?: Usage;
  /**
   * 显式模型 pin（model-registry A+B 用户批准，只读 additive）：仅 record.model
   * 有值（显式 pin）时出现；缺省 = 跟随节点默认，不写键。不是 live body 正在用的
   * 模型（那由 system_context.model 表达）；写路径仍只走 agents.create/update。
   */
  model?: string;
  /**
   * 显式 thinking 档位 pin（q-thinking-agent-level-b2，只读 additive，照 model pin 先例）：
   * 仅 record.thinkingLevel 有值（显式 concrete 档 off/low/medium/high）时出现；
   * 缺省 / auto = 跟随默认链（runtimeDefault > settings.default_level），不写键。
   * 写路径走 agents.create/update（thinking_level）；插件经宿主端口读同一记录。
   */
  thinking_level?: string;
  /**
   * AP-1 R5：成员自身 cwd 快照（create 时显式选中 Team 的 workspace；只读外露）。
   * 缺省＝未设置（工具退回 agent.cwd / process.cwd）。**不在此派生**。
   */
  cwd?: string;
  /** AP-1 R5：显式工作区绑定（只读外露）；缺省＝未绑定。 */
  active_workspace?: string;
  /** 进程内 presence（DTO 派生，不落盘） */
  presence?: MemberPresence;
  /** 归属（DTO 派生，持久化在 PersistedAgentRecord） */
  membership?: MemberMembership;
  /** 当前 Binding 的 epoch（由 current_body 派生） */
  epoch?: number;
  /** 所属 Team（0.19 S3；unbound 时缺省） */
  team_id?: string;
  /** 已退役 Binding 历史（0.19 S6 additive；≤20，当前 Binding 不在其中） */
  body_history?: BindingHistoryEntry[];
  /** 0.27 additive：live ExecutionUnit 状态；`session_id` 仍表示 primary binding */
  bodies?: ExecutionUnitStatus[];
  /**
   * `create` / `hire` 专用：同名成员已存在，本次没有新建，返回的是它。
   * 只在复用出现时存在；正常创建不带这个字段。
   */
  reused?: boolean;
}

/**
 * 快照持久化记录（v5）。
 *
 * `bodies[]` 是唯一真相；`current_body` / `body_history` 保留为旧数据的兼容视图。
 * 与 MemberStatus 分离：system_prompt 等配置不进对外 DTO；model 例外——显式 pin
 * 经 MemberStatus.model 只读外露（model-registry A+B 用户批准），供 UI 预填。
 * presence / rotation 不持久化（进程内可重建）。
 */
export interface PersistedAgentRecord {
  id: string;
  /** 第一具 Binding 的 session（兼容旧数据） */
  session_id: string;
  name?: string;
  /** 创建链成员 id（q-member-depth D-1 持久化：member 的 spawnedBy 在册即落盘；旧快照无值） */
  parent_id?: string;
  /** 成员角色（v3 写入必填；v1 / v2 读取时按 owner 推断） */
  role: AgentRole;
  /** 归属 principal（v3 写入必填：member = self，temporary = 雇佣者） */
  owner: string;
  visibility: MemberVisibility;
  /** 最后已知 engine 状态（重启后按 membership 重置） */
  state: MemberState;
  membership: MemberMembership;
  /** 所属 Team（0.19 S3；unbound 时缺省） */
  team_id?: string;
  /** 显式 pin；缺省跟随当前 config（v5 起只在用户显式指定时落库） */
  model?: string;
  /**
   * 显式 thinking 档位（q-thinking-agent-level-b2 additive 裸键，照 model pin 先例）：
   * 只存用户显式指定的 concrete 档（off/low/medium/high）；auto/缺省不写键 =
   * 跟随默认链（L-004 不物化）。agent 级单源——会话经 agent 绑定派生，无会话级副本
   *（thinking-intensity 插件 sessionLevels 易失 Map 已退役）。旧快照无此键 = 未设。
   */
  thinkingLevel?: string;
  system_prompt?: string;
  /**
   * 0.51：成员 cwd 快照（create 时显式选中 Team 的基础路径；additive，旧快照忽略未知键）。
   *
   * 落盘而不是每次从 Team 重算：Team.workspace 创建后不可改，快照与重算等价，但它能
   * 在 Team 文件丢失 / 迁移时保住「这具 body 当初在哪跑」这个事实。
   */
  cwd?: string;
  /** 显式工作区绑定（additive；旧二进制忽略未知键 ⇒ 缺省即「未绑定」） */
  active_workspace?: string;
  /** 兼容视图：primary binding 指针（v4 以 `bodies[]` 为真相） */
  current_body?: BindingPointer;
  /** 已退役 Binding 的历史（只追加，最多 20 条；当前 Binding 不在其中） */
  body_history?: BindingHistoryEntry[];
  /** 0.27：全部 Binding（含已退役，退役保留 ≤50）；唯一真相 */
  bodies?: PersistedBindingRecord[];
  /** 0.27：primary binding 的 body_id */
  primary_body_id?: string;
  /** 创建来源 agent（持久化键 `source_agent_id`；旧 `forked_from` 不识别） */
  source_agent_id?: string;
  current_tool?: string;
  last_seen?: number;
  usage?: Usage;
  /**
   * 0.53：释放时刻（additive；`close` 与空闲回收都写）。
   *
   * 历史视图（`agent list` + `includeReleases`）要按「什么时候没的」排序与展示，而
   * 已释放成员的 `last_seen` 只表示最后一次活动，不是释放时刻。旧快照没有这个键 =
   * 释放时刻未知（视图里不补默认值），不影响任何其它路径。
   */
  closed_at?: number;
  /** 0.53：释放原因（additive；`closed` = 显式 close，`idle_ttl` = 空闲回收） */
  close_reason?: string;
  /**
   * q-agent-self-close-deferred（additive；旧快照无此键 = 无待关意图，零迁移）：
   * self-close 在调用者 active run 内受理时落盘的「待真 close」意图。实际 close 延迟到
   * 本轮收口后执行；进程在 defer 窗口内 restart 时，启动对账据此恢复（无活轮即真 close，
   * auto-resume 续轮则重新 arm 轮末钩子）。真 close 完成即清除此键。
   */
  pending_close?: true;
}
