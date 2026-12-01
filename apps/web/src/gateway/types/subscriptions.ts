/**
 * subscription.* 控制面 wire 形状（q-subscription-control B4）。
 *
 * 与 serve `gateway/methods/subscription.ts` 同口径（snake_case）；
 * 旧 gateway 无 add/remove/catalog 时 RPC 报 method_not_found / not_supported，
 * 调用方按失败降级（不预支 P3 联邦端点）。
 */

/** 好友边快照 */
export interface SubscriptionFriendEdge {
  since: number;
  origin: string;
  nick?: string;
}

/** 一条订阅快照 */
export interface SubscriptionEntry {
  key: string;
  source: string;
  target: string;
  muted: boolean;
  origin: string;
  rev: string;
  /** tier 分账（B2 additive，origin 派生：read/edit⇒auto，manual/implicit⇒persistent）；旧 gateway 无此字段。 */
  tier?: 'auto' | 'persistent';
  friend?: SubscriptionFriendEdge;
}

/** 隐式源默认态（lazy default-on：无条目=on） */
export interface SubscriptionImplicitState {
  source: string;
  target: string;
  muted: boolean;
}

/** subscription.list 结果 */
export interface SubscriptionListResult {
  session_id?: string;
  entries: SubscriptionEntry[];
  implicit: SubscriptionImplicitState[];
}

/** subscription.mute/unmute 结果 */
export interface SubscriptionMuteResult {
  key: string;
  muted: boolean;
}

/** subscription.add 结果 */
export interface SubscriptionAddResult {
  key: string;
  source: string;
  target: string;
}

/** subscription.remove 结果（muted=agent friend/implicit 条目写静音保留） */
export interface SubscriptionRemoveResult {
  key: string;
  outcome: 'removed' | 'muted';
}

/** catalog 隐式源行 */
export interface SubscriptionCatalogImplicit {
  source: string;
  target: string;
  default_on: boolean;
}

/** catalog script 池行（D-10：只名+调度摘要，无命令全文） */
export interface SubscriptionCatalogScript {
  name: string;
  scope: string;
  schedule: 'run' | 'request' | 'interval';
  interval_seconds?: number;
  output: 'diff' | 'full';
}

/** catalog health 节点行 */
export interface SubscriptionCatalogNode {
  node_id: string;
  name: string;
}

/** catalog agent 候选行 */
export interface SubscriptionCatalogAgent {
  id: string;
  name?: string;
  role?: string;
  team_id?: string;
  visibility: string;
}

/** catalog team-log 候选行 */
export interface SubscriptionCatalogTeam {
  team_id: string;
  name: string;
}

/** subscription.catalog 结果（L-073 表层有界投影） */
export interface SubscriptionCatalogResult {
  implicit: SubscriptionCatalogImplicit[];
  scripts: SubscriptionCatalogScript[];
  nodes: SubscriptionCatalogNode[];
  agents: SubscriptionCatalogAgent[];
  teams: SubscriptionCatalogTeam[];
  file: { allowed_roots: string[] };
  truncated: boolean;
}
