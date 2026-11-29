/**
 * 安全点暂停专用错误（restart-native-semantics §11.1 收口裁决，q-restart-p2a）。
 *
 * 边界暂停**不是** abort：loop 在 durable 安全点之后、下一请求之前检查暂停旗标，
 * 命中即 throw 本错误 → EU catch 识别 → finalizeRun `{status:'interrupted',
 * reason:'safepoint'}` + `run.paused` 事实事件。不触发 AbortSignal，不走
 * run.failed / isUserCancelled 记账——与 lease-lost / headless-timeout 的
 * reason 审计天然分清。
 *
 * 两条到达路径共用本类（reject 形状统一，settleHandle 识别口径单一）：
 * - `kind:'tool_batch'`：loop 顶部检查点命中（上一工具批已完整落盘）；
 * - `kind:'llm_cancelled'`：软截止取消在途 LLM 流（reason 'safepoint_llm_cancel'，
 *   无世界副作用），EU 把 provider abort 错误规范化为本类再抛。
 *
 * @module @vessel-agent/core/runtime
 */

import type { SafePointBoundary } from '../types/session.js';

export class SafePointPauseError extends Error {
  /** 暂停边界事实（arm boundary 标记同源；in_flight_tools 恒空）。 */
  readonly boundary: SafePointBoundary;

  constructor(boundary: SafePointBoundary) {
    super(`safepoint pause (${boundary.kind})`);
    this.name = 'SafePointPauseError';
    this.boundary = boundary;
  }
}
