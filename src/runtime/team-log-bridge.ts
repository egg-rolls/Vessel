/**
 * team-log 源端口桥（q-sub-unify-p2 M6，设计 §1.1 / §8 P2 项 4）。
 *
 * 宿主知识住 src/：日志路径 teamLogPath(dataDir, tenantId, teamId)（team-store 写端
 * 同口径）+ 成员 team 归属校验（service.identify）。照抄 agent-events-bridge 晚绑定
 * 范式：install 时插件拿 teamLogPort（形状守卫），wiring 后 bindTeamLogService 接上
 * 真实 service / dataDir / tenantId；shutdown 断链。
 *
 * canRead **fail-closed**：未绑定 / identify 失败 / team 不符 ⇒ false（只订本 team；
 * 跨 team / 跨 node 读取 P3 再议）。缺省端口 ⇒ 插件无观察不可订（零回归）。
 *
 * @module vessel/team-log-bridge
 */

import type { AgentService } from '../../packages/agent/src/index';
import { teamLogPath } from '../../packages/agent/src/team-store';
import type { TeamLogPort } from '../../plugins/context/doc-subscription/src/team-log';

let bound: { service: AgentService; dataDir: string; tenantId: string } | undefined;

/** wiring 后接上真实 service（agent-assembly 调用，bindAgentEventsService 同位）。 */
export function bindTeamLogService(service: AgentService, dataDir: string, tenantId: string): void {
  bound = { service, dataDir, tenantId };
}

/** 进程收口断链（shutdown-sequence 调用）。 */
export function unbindTeamLog(): void {
  bound = undefined;
}

/** 注入插件 install 的端口（plugin-config 写进 doc-subscription 安装配置）。 */
export const teamLogPort: TeamLogPort = {
  pathFor(teamId: string): string | undefined {
    if (bound === undefined) return undefined;
    return teamLogPath(bound.dataDir, bound.tenantId, teamId);
  },
  async canRead(teamId: string, sessionId: string): Promise<boolean> {
    if (bound === undefined) return false;
    try {
      const status = await bound.service.identify(sessionId);
      return status !== undefined && status.team_id === teamId;
    } catch {
      return false;
    }
  },
};
