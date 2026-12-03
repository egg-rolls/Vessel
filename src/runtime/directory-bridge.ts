/**
 * directory 源端口桥（F3 D1，第五显式源；team-log-bridge 同型）。
 *
 * 宿主知识住 src/：组合现成宿主知识面（零新 wire）——
 * - nodes：loadNodeRegistry(dataDir)（nodes.json 注册表；缺失 ⇒ synthesizeImplicitNode，
 *   catalog 同口径）；
 * - agents：service.list({ viewer })（registry.canView 过滤 private，与 catalog agent()
 *   包装同一事实源，v1.1 §6.5）+ **membership==='present' 过滤**（roster 语义：
 *   removed = present→left 转移〔member release/reclaim〕，非 session state→closed；
 *   closed-session-but-membership-present 成员正确留 roster——architect 会签④精度注记）；
 * - peers：liveConfig().federation.peers 配置公开面投影（只 node_id/team_id，无凭据值；
 *   FederationPeerConfig 无 principal 字段，不造值，v1.1 §6.1）。
 *
 * 事实边界（①双源红线）：membership/topology **不含 liveness** —— 快照无
 * reachability/version/started_at/presence/state 字段；进程活否归 health 源。
 *
 * 晚绑定范式（agent-events-bridge / team-log-bridge 同型）：install 时插件拿
 * directoryPort（形状守卫），wiring 后 bindDirectoryService 接上真实 service /
 * dataDir / liveConfig；shutdown 断链。
 *
 * snapshot **fail-closed**：未绑定 / identify 失败（session 不可识别）/ 宿主读失败 ⇒
 * undefined（无观察零回归）；viewer 可见性过滤不放宽（private 成员永不出现）。
 *
 * @module vessel/directory-bridge
 */

import type { DirectoryPort, MembershipSnapshot } from '@vessel-agent/doc-subscription';
import type { AgentService } from '../../packages/agent/src/index';
import type { VesselConfig } from '../../packages/config/src/index';
import { loadNodeRegistry, synthesizeImplicitNode } from '../gateway/node-registry';

let bound: { service: AgentService; dataDir: string; liveConfig: () => VesselConfig } | undefined;

/** wiring 后接上真实 service / dataDir / 活配置（agent-assembly 调用，bindTeamLogService 同位）。 */
export function bindDirectoryService(
  service: AgentService,
  dataDir: string,
  liveConfig: () => VesselConfig,
): void {
  bound = { service, dataDir, liveConfig };
}

/** 进程收口断链（shutdown-sequence 调用）。 */
export function unbindDirectory(): void {
  bound = undefined;
}

/** 注入插件 install 的端口（plugin-config 写进 doc-subscription 安装配置）。 */
export const directoryPort: DirectoryPort = {
  async snapshot(sessionId: string): Promise<MembershipSnapshot | undefined> {
    if (bound === undefined) return undefined;
    try {
      // viewer 解析 fail-closed：session 不可识别 ⇒ 无观察（不放宽可见性）。
      const viewer = await bound.service.identify(sessionId);
      if (viewer === undefined) return undefined;
      const config = bound.liveConfig();
      // nodes 注册表（缺失 ⇒ 隐式单节点合成，catalog 同口径；读失败 ⇒ 整体无观察）。
      const load = await loadNodeRegistry(bound.dataDir);
      const entries =
        load.kind === 'ready'
          ? load.registry.nodes
          : [await synthesizeImplicitNode({ config, dataDir: bound.dataDir })];
      const nodes = entries.map((entry) => ({ node_id: entry.node_id, name: entry.name }));
      // roster 成员面：canView 过滤（private 永不出现）+ present 过滤（left ⇒ removed）。
      const members = await bound.service.list({ viewer: viewer.id });
      const agents = members
        .filter((member) => member.membership === 'present')
        .map((member) => ({
          agent_id: member.id,
          ...(member.team_id !== undefined ? { team_id: member.team_id } : {}),
          ...(member.role !== undefined ? { role: member.role } : {}),
        }));
      // federation.peers 配置公开面（静态投影，零探测；跨舰队 live directory phase2 不入）。
      const peers = (config.federation?.peers ?? []).map((peer) => ({
        node_id: peer.nodeId,
        team_id: peer.teamId,
      }));
      return { nodes, agents, peers };
    } catch {
      // benign: 宿主读失败 ⇒ 无观察（fail-closed，不阻断其它源）。
      return undefined;
    }
  },
};
