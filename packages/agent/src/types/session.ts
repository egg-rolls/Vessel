/**
 * 会话创建 / 重启 / 激活契约（CREATE-0.39）。
 * W1-4 纯移动自 types.ts（L1240-1335），零行为变更。
 */

import type { RunTrigger } from '@vessel-agent/core';

/** CREATE-0.39：种子方式；缺省 copy，compact 必须显式 */
export type CreateSeed = 'copy' | 'compact';

/** `sessions.create`：无来源 = 空 session；有来源 = 复制 / 压缩前缀 */
export interface SessionCreateInput {
  /** 无来源时必填；有来源时可省（由源推断），两者不一致 → invalid_params */
  agent_id?: string;
  /** 来源 session；必须是该 agent 当前 primary */
  from_session_id?: string;
  seed?: CreateSeed;
  /** `sessions.get().messages` 下标；缺省全量 */
  keep_messages?: number;
  startup_prompt?: string;
  /**
   * Additive: human title for the new session (rotate naming). Written to the new
   * shell as title_source: 'manual'. Omitted: the built-in agent tool's rotate
   * defaults to the member name (q-session-naming); RPC sessions.create without
   * a title keeps the derived title until automatic naming fills one in.
   */
  title?: string;
  /** conversation（缺省）/ both（同时做文件回滚；agent 层只透传） */
  mode?: 'conversation' | 'both';
  files?: { ref: string; paths: string[] };
  /**
   * q-error-e3 §3.7（仅内部装配，不暴露为 RPC 参数）：RPC 触发的 run correlation。
   * 只带 startup_prompt 的 sessions.create 填；透传进 admit（缺省不变）。
   */
  triggered_by?: RunTrigger;
}

/**
 * `sessions.create` 的内部选项（不是 wire 字段）。
 *
 * `allowActiveRun` 只给两个内部调用方：内置 `agent` 工具的 rotate 动作（工具在
 * 调用者自身的 active run 内执行，必须能换体）与 q-model-live-switch P2 的
 * model 变更即时重生（`AgentService.respawnForModelChange`，用户裁 D-A=a）。
 * RPC sessions.create 路径不传，仍按契约返回 `conflict` + `run_in_progress`。
 */
export interface SessionCreateInternalOptions {
  allowActiveRun?: boolean;
}

export interface SessionCreateResult {
  agent_id: string;
  session_id: string;
  /**
   * Additive: echoed back when a title was requested or defaulted
   * (title_source: manual).
   */
  title?: string;
  /** 无来源时缺省 */
  source_session_id?: string;
  seed?: CreateSeed;
  keep_messages?: number;
  keep_projected?: number;
  copied_messages?: number;
  /** 新 session 恒为 primary */
  primary: true;
  /** 仅 mode=both（文件回滚由入口层执行） */
  files_restored?: number;
  files_skipped?: number;
}

/** `sessions.restart`：同一 session 换 binding（epoch+1） */
export interface SessionRestartInput {
  session_id: string;
  /** 换体后首条输入；给了才起 run */
  startup_prompt?: string;
}

export interface SessionRestartResult {
  agent_id: string;
  session_id: string;
  from_epoch: number;
  epoch: number;
}

/** `sessions.activate`：把 current primary 或 bindingHistory 中的 session 切回 primary */
export interface SessionActivateInput {
  session_id: string;
  startup_prompt?: string;
  /**
   * q-error-e3 §3.7（仅内部装配，不暴露为 RPC 参数）：RPC 触发的 run correlation。
   * 只带 startup_prompt 的 sessions.activate 填；透传进 admit（缺省不变）。
   */
  triggered_by?: RunTrigger;
}

export interface SessionActivateResult {
  agent_id: string;
  session_id: string;
  previous_session_id: string;
  epoch: number;
  /** 目标本来就是当前 primary 时为 true */
  noop: boolean;
}
