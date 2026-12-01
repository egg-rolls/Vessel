/**
 * thinking agent 级端口桥（q-thinking-agent-level-b2，C1 用户裁选项 A）。
 *
 * 宿主知识住 src/：agent 记录是 thinking 档位唯一持久事实（PersistedAgentRecord.
 * thinkingLevel，照 model pin）；插件经 ThinkingAgentPort 读/写同一记录，不持有
 * 任何档位副本（sessionLevels 易失 Map 已退役）。照抄 team-log-bridge 晚绑定范式：
 * install 时插件拿 thinkingAgentPort（形状守卫），wiring 后 bindThinkingAgentService
 * 接上真实 AgentService；shutdown 断链。
 *
 * 读：identify（agent id / session id 同口径解析）→ MemberStatus.thinking_level；
 * 未绑定 / 无记录 ⇒ undefined（插件回落默认链，零回归）。
 * 写：service.update 同一闸（枚举校验 / auto 清除 / closed 拒绝）；未绑定 ⇒ fail-loud。
 *
 * thinkingLevelError：枚举校验单源 = 插件 isLevel（agent 包不 import 插件，经此桥
 * 注入 AgentServiceOptions.thinkingLevelError，照 modelRefError 注入范式）。
 *
 * @module vessel/thinking-agent-bridge
 */

import type { AgentService } from '../../packages/agent/src/index';
import {
  isLevel,
  type ThinkingAgentPort,
} from '../../plugins/context/thinking-intensity/src/index';

let bound: AgentService | undefined;

/** wiring 后接上真实 service（agent-assembly 调用，bindTeamLogService 同位）。 */
export function bindThinkingAgentService(service: AgentService): void {
  bound = service;
}

/** 进程收口断链（shutdown-sequence 调用）。 */
export function unbindThinkingAgent(): void {
  bound = undefined;
}

/** 注入插件 install 的端口（plugin-config 写进 thinking-intensity 安装配置）。 */
export const thinkingAgentPort: ThinkingAgentPort = {
  async levelFor(agentOrSessionId: string): Promise<string | undefined> {
    if (bound === undefined) return undefined;
    const status = await bound.identify(agentOrSessionId);
    return status?.thinking_level;
  },
  async setLevel(agentOrSessionId: string, level): Promise<void> {
    if (bound === undefined) {
      throw new Error('thinking agent port is not wired (agent service unavailable)');
    }
    // 与 agents.update 同一服务闸：枚举校验 / 'auto' 清除 / member_closed 拒绝。
    await bound.update({ id: agentOrSessionId, thinkingLevel: level });
  },
};

/** 枚举校验（AgentServiceOptions.thinkingLevelError 注入面；单源 = 插件 isLevel）。 */
export function thinkingLevelError(level: string): string | undefined {
  return isLevel(level) ? undefined : 'must be auto | off | low | medium | high';
}
