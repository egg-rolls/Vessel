/**
 * agent 事件晚绑定桥（q-sub-unify-p1 M6）。
 *
 * 插件 install 早于 AgentService wiring：好友边 listener 在 install 时注册到本桥，
 * wiring 完成后装配调 bindAgentEventsService 把真实 service 接上（pending listener
 * 即刻 fan-out）。sessionOf 取成员**当前 primary body** 的 session
 *（service.list 的 session_id 即 primary binding，lead 裁定 M6 语义；
 * 注意 peerParentSessionOf 是「父」session 口，不适用）。
 *
 * 不新增事件种类：只转发 AgentService.subscribe 的现态事件流。
 *
 * @module vessel/agent-events-bridge
 */

import type { AgentRegistryState, FriendSpawnEvent } from '@vessel-agent/doc-subscription';
import type { AgentService } from '../../packages/agent/src/index';

type Listener = (event: FriendSpawnEvent) => void;

const listeners = new Set<Listener>();
let service: AgentService | undefined;
let unsubscribe: (() => void) | undefined;

/** wiring 完成后绑定真实 service（重复绑定先断旧链）。 */
export function bindAgentEventsService(next: AgentService): void {
  unsubscribe?.();
  service = next;
  unsubscribe = next.subscribe((event) => {
    for (const listener of [...listeners]) {
      try {
        listener(event as unknown as FriendSpawnEvent);
      } catch {
        // 单 listener 失败不打断其它（现态 emitForSession 隔离先例）。
      }
    }
  });
}

/**
 * 只读：当前绑定的 `AgentService`（未绑定 ⇒ undefined）。
 * q-subscription-wake-wiring：`agentInbox` 端口复用它，**不新增绑定点**（绑定点只在
 * `agent-assembly.ts`，本卡禁碰）；也不新增任何 RPC。
 */
export function currentAgentService(): AgentService | undefined {
  return service;
}

/** 进程收口断链（shutdown-sequence 调用）。 */
export function unbindAgentEventsService(): void {
  unsubscribe?.();
  unsubscribe = undefined;
  service = undefined;
}

/**
 * 注入插件 install 的端口（plugin-config 写进 doc-subscription 安装配置）。
 * subscribe 先于绑定也有效（listener 入集合，绑定时 fan-out）。
 */
export const agentEventsPort = {
  subscribe(cb: Listener): () => void {
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  },
  async sessionOf(memberId: string): Promise<string | undefined> {
    if (service === undefined) return undefined;
    const members = await service.list();
    return members.find((member) => member.id === memberId)?.session_id;
  },
  /**
   * 注册态读（q-subscription-lifecycle B3 N2，设计 §6.1；晚绑定同 sessionOf 范式）：
   * closed/alive/missing；undefined = 未绑定 / 读失败 / private fail-closed（不判死）。
   *
   * 走 service.identify（registry 直查，O(1)，记录永不删 ⇒ 无记录 = **确证**缺失）；
   * 可见性与 list/sessionOf 同闸：private 记录 ⇒ undefined（fail-closed 不动——
   * 不判死、不外泄 private 状态）。读失败（throw）⇒ undefined（读错误 ≠ 缺失）。
   * 消费方注意：只对**本机** agent_id 调用（远端联邦地址本机 registry 必然无记录，
   * 判 missing 会误杀远端订阅——evaluateTargetDeath 已按 isLocalAgentTarget 前置闸）。
   */
  async registryStateOf(memberId: string): Promise<AgentRegistryState | undefined> {
    if (service === undefined) return undefined;
    try {
      const status = await service.identify(memberId);
      if (status === undefined) return 'missing';
      if (status.visibility === 'private') return undefined;
      return status.state === 'closed' ? 'closed' : 'alive';
    } catch {
      return undefined;
    }
  },
};
