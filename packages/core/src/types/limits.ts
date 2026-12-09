/**
 * Limits 类型定义（camelCase，ADR-019）
 * @module @vessel-agent/core/limits
 */

import type { Usage } from './provider.js';

/** 使用量限制 */
export interface UsageLimits {
  requestLimit?: number;
  inputTokensLimit?: number;
  outputTokensLimit?: number;
  totalCostLimit?: number;
}

/** 命中的使用量 / 终止上限 key */
export type LimitBlockKey =
  | 'request_limit'
  | 'input_tokens_limit'
  | 'output_tokens_limit'
  | 'total_cost_limit'
  | 'max_iterations'
  | 'max_runtime';

/** 命中的使用量上限（冻结形状：事件与 error envelope 共用） */
export interface LimitBlock {
  scope: 'run';
  key: LimitBlockKey;
  current: number;
  max: number;
  /** 配置来源，例如 `limits.inputTokensLimit` */
  source: string;
  /** 一句可执行建议 */
  hint: string;
  retryable: false;
}

/**
 * 预警形状（0.15 E2）：已到阈值、未到硬上限的限制。
 * 与 `LimitBlock` 不同，不带 `retryable`——预警不改变执行。
 */
export interface LimitWarning {
  scope: 'run';
  key: LimitBlockKey;
  current: number;
  max: number;
  /** 配置来源，例如 `limits.inputTokensLimit` */
  source: string;
  /** 触发预警的比例（0.31 起 0.9） */
  threshold: number;
  /** 一句可执行建议 */
  hint: string;
}

/** 终止策略（字段均可选；缺省表示不设该上限） */
export interface TerminationPolicy {
  maxIterations?: number;
  maxRuntimeSeconds?: number;
}

/** 使用量统计 */
export interface UsageStats {
  /**
   * q-usage-log-context-producer-wiring（additive·度量）：本 run 已**实测**的上下文度量。
   *
   * 只由 `tool-calling-loop` 在工具结果过出口闸时写入（每 run 第一次真的过闸才创建）：
   * - `retained_context_tokens`＝Σ`keptTokens`（每次工具结果真正进入上下文的 token；
   *   handler 自裁的行只算 kept，"原件掉了多少"未知 ⇒ 不计入 dropped）；
   * - `tool_truncated_tokens`＝Σ`droppedTokens`（出口闸裁切丢掉的 token）；
   * - `tool_truncations`＝count(`droppedTokens>0`)。
   *
   * **缺省 ≠ 0**：本字段不存在＝本 run 没有任何工具结果过闸（未度量），终态事件
   * `data.context` 的对应三列必须是 `null`，不得用 0 冒充（usage-log 行 schema 里
   * 0 表示「已度量且为零」）。`projection_mode` / `placeholder_cleared_tokens` 由
   * `execution-unit` 在终态按窗口聚合，不落在这里。
   *
   * 度量值一律 `estimateTokens` 估算（与出口闸同一把尺），**不是账单 token**。
   */
  contextUsage?: {
    tool_truncations: number;
    tool_truncated_tokens: number;
    retained_context_tokens: number;
  };
  requestCount: number;
  toolCallsCount: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /**
   * 已计价请求的成本累计（阶段 1 M1）。
   *
   * `null` = 本 run **从未有过任何已计价请求**（没注入价格表 / 该模型未配价 /
   * 还没收到过带 usage 的响应）。它**不是 0**：0 是「算过了，就是 0」。
   * 读侧一律按 `!== null` 判定「有没有金额可展示」，**禁止 `?? 0` 兜底**——
   * 那正是本字段要根除的静默 0。
   */
  totalCost: number | null;
  /**
   * 未计价请求数（该模型没有价格 / 没有注入价格表 / 响应没带 usage）。
   *
   * `> 0` ⇒ `totalCost` 只是**部分和**，`totalCostLimit` **显式不生效**
   * （见 `limits/limit-checker.ts` 的 `comparableCost`）：拿部分和去比上限会把
   * 「还没花到」和「花到了但没算全」混为一谈。
   */
  unpricedRequests: number;
  startTime: number;
  /**
   * 等待用户授权累计的毫秒数（ADR-084 Errata）：人工确认不计入 `max_runtime`。
   * 缺省 / 0 表示没有暂停。
   */
  pausedMs?: number;
  /**
   * 从提示词缓存读取的输入 token 累计（CONTRACT-0.29 §3）。
   * 是 `inputTokens` 的**子集**，禁止再加到 `inputTokens` / `totalTokens` 上。
   * 缺省表示本次 run 没有任何 provider 上报过该字段（≠ 0）。
   */
  cacheReadTokens?: number;
  /**
   * 写入提示词缓存的输入 token 累计（CONTRACT-0.29 §3）。
   * 语义同 `cacheReadTokens`：子集，缺省表示「未上报」而不是 0。
   */
  cacheCreationTokens?: number;
}

/**
 * opt-in 用量计价端口（0.51）。
 *
 * 装配层按用户配置的模型价格实现；缺省不注入 → `totalCost` 保持 `null`（未计价），
 * `totalCostLimit` 显式不生效。价格是用户自己的计价货币，Vessel 不内置价格表。
 */
export interface UsagePricing {
  /**
   * 返回某次 provider 请求的成本；该模型没有配置价格时返回 `undefined`
   * （调用方必须记一次「未计价」，见 `LimitChecker.markUnpriced`）。
   *
   * 实现必须按分项费率计算：非缓存输入 / cache read / cache write / output
   * 各自单价，不能拿累计 token 数直接乘单价。
   */
  costOf(model: string, usage: Usage): number | undefined;
}

/** 限制检查器接口 */
export interface LimitChecker {
  checkLimits(stats: UsageStats, limits: UsageLimits): boolean;
  checkTermination(stats: UsageStats, policy: TerminationPolicy): boolean;
  incrementRequest(stats: UsageStats): void;
  incrementToolCall(stats: UsageStats): void;
  addTokens(stats: UsageStats, input: number, output: number): void;
  addCost(stats: UsageStats, cost: number): void;
  /** 记一次未计价请求（该模型没有价格 / 响应没带 usage）；不产生金额。 */
  markUnpriced(stats: UsageStats): void;
}
