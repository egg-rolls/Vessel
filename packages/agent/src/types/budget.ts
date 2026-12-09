/**
 * 会话预算契约（0.19 S4）：维度 / 边 / 状态 / 端口。
 * W1-4 纯移动自 types.ts（L610-770），零行为变更。
 */

import type { Usage } from '@vessel-agent/core';

// ─── Conversation budget（0.19 S4）──────────────────────────────

export type BudgetDimension = 'hops' | 'turns' | 'tokens' | 'wall_clock' | 'cycle';

export type BudgetBlockReason =
  | 'budget_exceeded'
  | 'cycle_detected'
  | 'budget_unavailable'
  | 'conversation_team_mismatch';

/** 有向边计数（环检测用；最多 32 条，按 last_ts 淘汰）。`count` 是最近一个 cooldown 窗口内的次数。 */
export interface ConversationBudgetEdge {
  from: string;
  to: string;
  count: number;
  last_ts: number;
  /** 冷却截止时间；未触发时缺省 */
  blocked_until?: number;
}

/** 一条 conversation 的预算视图；不含正文 */
export interface ConversationBudgetStatus {
  conversation_id: string;
  team_id?: string;
  created_at: number;
  last_activity: number;
  hops: number;
  turns: number;
  total_tokens: number;
  wall_clock_ms: number;
  edges: ConversationBudgetEdge[];
  overrides: Partial<
    Record<BudgetDimension, { max: number; by: 'human'; via: 'cli' | 'api'; at: number }>
  >;
  blocked?: { dimension: BudgetDimension; reason: BudgetBlockReason; at: number };
}

/** 投递 / turn 的预算判定结果 */
export type BudgetCheckResult =
  | { ok: true }
  | {
      ok: false;
      dimension: BudgetDimension;
      reason: BudgetBlockReason;
      current: number;
      max: number | null;
      retry_after_ts?: number;
    };

/** 80% 预警（进程内待发布）；service 经端口取走 */
export interface BudgetWarning {
  conversation_id: string;
  team_id?: string;
  dimension: Exclude<BudgetDimension, 'cycle'>;
  current: number;
  max: number;
  threshold: number;
}

/** receiver-side turn 被挡时持久化的 blocked 状态 */
export interface BudgetTurnBlockedInput {
  conversation_id: string;
  team_id?: string;
  dimension: BudgetDimension;
  reason: BudgetBlockReason;
}

export interface BudgetDeliveryInput {
  conversation_id: string;
  team_id?: string;
  /** true 表示 team_id 是显式 origin 声明；跨 Team 回复不设，沿用已存 origin */
  origin_explicit?: boolean;
  from: string;
  to: string;
  message_id?: string;
  /**
   * 检查模式（0.41）：
   * - delivery（缺省）：完整检查并计数 hop / edge / last_activity；
   * - read_only：只查 blocked / cycle / limits，不计数、不落库（message_id urgent）；
   * - wake：inbox 的 wake 投递模式用的口径 —— 只查 cycle（以及显式 origin 的
   *   team 一致性），不计 hop / wall-clock / turns / tokens、不改 last_activity。
   *   **第一遍只读检查（edge='check'）不 ensure 新 conversation、不落记录**；
   *   真的投出去那一遍（edge='bump'）会 ensure 一条 conversation 记录并计一条边
   *   —— 让 wake 触发的 run 有可追溯的会话归属（q-zombie-runs M-3，additive）。
   */
  mode?: 'delivery' | 'read_only' | 'wake';
  /**
   * cycle 边处理（0.41）：
   * - bump（缺省）：检查并计数；
   * - check：只检查；
   * - skip：同一 run 已计过该边时整体跳过。
   */
  edge?: 'bump' | 'check' | 'skip';
}

export interface BudgetTurnInput {
  conversation_id: string;
  team_id?: string;
  agent_id: string;
  session_id: string;
  message_id: string;
}

export interface BudgetTurnStartedInput {
  conversation_id: string;
  team_id?: string;
  agent_id: string;
  message_id: string;
}

export interface BudgetTurnFinishedInput {
  conversation_id: string;
  team_id?: string;
  agent_id: string;
  message_id: string;
  usage?: Usage;
}

export interface BudgetStatusInput {
  team_id: string;
  conversation_id?: string;
}

export interface BudgetOverrideInput {
  team_id: string;
  conversation_id: string;
  dimension: BudgetDimension;
  /** null = 清除人工 override，回到 team policy */
  max: number | null;
  /** 审计来源；缺省 api（canonical 入口），owner / CLI 传 cli */
  via?: 'cli' | 'api';
}

export interface BudgetOverrideResult {
  conversation_id: string;
  dimension: BudgetDimension;
  previous_max: number | null;
  max: number | null;
  status: ConversationBudgetStatus;
}

/** AgentService.budget 的统一返回；按 action 区分 */
export type BudgetOverview =
  | { action: 'status'; team_id: string; conversations: ConversationBudgetStatus[] }
  | ({ action: 'override'; team_id: string } & BudgetOverrideResult);

/** 预算状态存储 / 判定端口；文件实现由 wiring 构造 */
export interface ConversationBudgetPort {
  checkDelivery(input: BudgetDeliveryInput): BudgetCheckResult;
  canStartTurn(input: BudgetTurnInput): BudgetCheckResult;
  noteTurnStarted(input: BudgetTurnStartedInput): void;
  noteTurnFinished(input: BudgetTurnFinishedInput): void;
  status(input: BudgetStatusInput): ConversationBudgetStatus[];
  override(input: BudgetOverrideInput): BudgetOverrideResult;
  /** 清除该会话的接收侧 hold；返回需要重新 pump 的 agent id */
  release(conversationId: string): string[];
  /** 可选：service 发布预警 / 记账 receiver-side hold（实现可按需提供） */
  takeWarnings?(conversationId: string): BudgetWarning[];
  noteHold?(conversationId: string, agentId: string): void;
  clearHold?(conversationId: string, agentId: string): void;
  noteTurnBlocked?(input: BudgetTurnBlockedInput): void;
  flush(): Promise<void>;
}
