/**
 * roster / released 成员查询契约（0.19 S3）。
 * W1-4 纯移动自 types.ts（L1336-1458），零行为变更。
 */

import type { Usage } from '@vessel-agent/core';
import type {
  AgentRole,
  MemberMembership,
  MemberPresence,
  MemberState,
  MemberVisibility,
} from './member.js';

/**
 * roster add（0.19 S3）：把 Agent 绑定到 Team 并恢复 present。
 * 不 spawn、不新建 session；保留 current_body / body_history。
 * 这是继 `attachOwner` 之后第二条人力 `left → present` 路径。
 */
export interface ReinstateInput {
  /** agent id | 当前 Binding session | 唯一 name */
  to: string;
  /** 目标 Team；unbound Agent 在此写入 */
  team_id: string;
  /** 可见性判定；缺省 DEFAULT_OWNER */
  from?: string;
}

/** 关闭参数 */
export interface CloseInput {
  member?: string;
  to?: string;
}

/** 批量关闭（成员 id / session id） */
export interface CloseBatchInput {
  members: string[];
}

/** 列表过滤；viewer 用于 private 可见性判定 */
export interface ListFilter {
  viewer?: string;
  visibility?: MemberVisibility;
  state?: MemberState | readonly MemberState[];
  parentId?: string;
}

/**
 * 历史视图（已释放成员）可选字段白名单（0.53）。
 *
 * 这是**只读**视图：`agent list` 默认仍然看不到已释放成员，只有显式
 * `includeReleases: true` 才走到这里。字段可枚举是为了控制稠稀：默认只给
 * 「谁、什么状态、什么时候没的」，要 session / 成本再点名要。
 */
export const RELEASED_MEMBER_FIELDS = [
  'name',
  'role',
  'state',
  'membership',
  'presence',
  'closed_at',
  'close_reason',
  'session_id',
  'cost',
] as const;

/** 历史视图字段名 */
export type ReleasedMemberField = (typeof RELEASED_MEMBER_FIELDS)[number];

/** 缺省精简集：够判断「哪个成员、什么状态、何时释放」，不含 session / 用量 */
export const RELEASED_MEMBER_DEFAULT_FIELDS: readonly ReleasedMemberField[] = [
  'name',
  'state',
  'membership',
  'closed_at',
];

/** 历史视图默认上限；超过就截断并标 `truncated` */
export const RELEASED_MEMBER_LIMIT_DEFAULT = 20;

/** 历史视图上限硬顶：再大的 limit 一律钳到这里（不报错，只截断） */
export const RELEASED_MEMBER_LIMIT_MAX = 200;

/**
 * 历史视图查询。
 *
 * `viewer` 与 `ListFilter.viewer` 同一口径（private 成员只对 owner 可见）；
 * 缺省 = 管理面口径之外没有查看者，private 记录不可见（fail-closed）。
 */
export interface ReleasedMembersQuery {
  viewer?: string;
  /**
   * 只列出该 Team 的已释放成员。成员环境下由工具填成调用者所属 Team（不传就等于把
   * 别的 Team 的历史也交出去）；root owner 不传 = 租户级历史。
   */
  teamId?: string;
  /** 返回条数；缺省 20，缺省以下原样生效，超过 200 钳到 200 */
  limit?: number;
  /** 返回字段；缺省 `RELEASED_MEMBER_DEFAULT_FIELDS` */
  fields?: readonly ReleasedMemberField[];
}

/**
 * 历史视图里的一条已释放成员。
 *
 * 每个字段都可能缺省：`fields` 决定出现哪些键，而记录里没有的事实（例如回收路径
 * 没有落 `close_reason` 的旧数据）**不补默认值**——宁缺勿造。
 */
export interface ReleasedMemberView {
  name?: string;
  role?: AgentRole;
  state?: MemberState;
  membership?: MemberMembership;
  presence?: MemberPresence;
  closed_at?: number;
  close_reason?: string;
  session_id?: string;
  /**
   * 该成员记录里保存的 token 用量（`usage`）。成员记录**没有货币成本字段**，
   * 这里也不编造 `total_cost`；要真实成本得去 run 记录里另算。
   */
  cost?: Usage;
}

/** 历史视图结果；`truncated` 是「被上限截掉了」的显式信号，不是错误 */
export interface ReleasedMembersPage {
  members: ReleasedMemberView[];
  /** 本次生效的上限（钳过之后的值） */
  limit: number;
  /** 命中总数（截断之前） */
  total: number;
  /** 实际返回条数 */
  returned: number;
  truncated: boolean;
  /** 本次实际生效的字段集（便于调用方知道自己少要了什么） */
  fields: ReleasedMemberField[];
}
