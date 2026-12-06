/**
 * ask 配置块（capability-approval M5；YAML `ask:`）。
 *
 * 目前唯一键＝`ask.agent_answer.enabled`（YAML `ask.agent_answer.enabled`）：
 * 非授权类 ask 的「直接上级 agent 应答」总开关。**缺省 false（关）**——关闭时
 * 行为＝M4 现态（全部 ask 只能人类答）。开启后仍受服务端权威校验约束
 * （仅 role='member' 的直接下级提问、仅 non_authority、审计写失败不应答）。
 *
 * 安全口径（设计 §5/§8 + main 一七六批裁）：
 * - 该键入 `DEFAULT_NEVER_AUTO_APPROVE` 安全地板（src/config/permission-defaults.ts）；
 * - 该键为 capability-approval **A 档精确键**（capability-approval.ts）——agent 写路径
 *   （vessel set_config / config.set）硬拒、永不进审批通道；开启只能由人类直接编辑配置文件。
 *
 * @module @vessel-agent/config/types/ask
 */

/** `ask.agent_answer` 子块。 */
export interface AskAgentAnswerConfig {
  /**
   * 非授权类 ask 允许直接上级 agent 应答（M5）。**缺省 false**。
   * 关闭＝M4 现态（全部人类）；开启不放宽任何授权类（A 档）ask 的人类闸。
   */
  enabled?: boolean;
}

/** ask 配置块（YAML `ask:`）。 */
export interface AskConfig {
  /** 非授权类 ask 的上级 agent 应答开关（YAML `agent_answer`）。 */
  agentAnswer?: AskAgentAnswerConfig;
}
