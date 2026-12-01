/**
 * 死主退场 listener（q-subscription-lifecycle B3，设计 §6）。
 *
 * 订阅者死（成员 closed）是最大垃圾类（probe 实测 77.5%）：close 事件只改注册态，
 * 订阅态/指针永滞；死体永不 run ⇒ 层①观察 prune 够不着。本 listener 在 close 事件
 * 到达时完成退场：**订阅者是死者自己 ⇒ affected session 经 MemberPointer O(1) 定位，
 * 零扫描真事件驱动**（main 意见「事件驱动非轮询」在此类完全满足）。
 *
 * 复用 friend-edges 同范式（port.subscribe + sessionOf + store 串行链，best-effort
 * 失败隔离）；零新事件种类——agent-events-bridge 全事件转发，agent.closed（显式 close
 * + idle_ttl 回收 reclaimAgent）已达插件端口，零桥改动。
 *
 * rejoin 双核守卫（删前重核，防竞态误删）：
 * ① 注册态仍 closed（port.registryStateOf；rejoin 复活 ⇒ alive ⇒ 跳；读失败/undefined/
 *    private fail-closed ⇒ 跳——宁保留）；
 * ② 指针仍指向该 session（port.sessionOf 核当前 primary + store 链内重核；rotate 迁移 ⇒ 跳）。
 *
 * 安全守卫 = 单活跃 body 不变量（close 时成员无活体 ⇒ 无并发写者，与收养同守卫）。
 * rejoin 复活后订阅态已失 = 全新开始（有意取舍，设计 §6：可 re-subscribe；friend 边不重建）。
 * private fail-closed 不动：private 成员注册态读 ⇒ undefined ⇒ 不退场（宁保留，残留归 S6）。
 */

import type { AgentEventsPort } from './friend-edges.js';
import type { SubscriptionStore } from './store.js';

/**
 * 注册死主退场 listener。返回 unsubscribe（dispose 调用）。
 * 失败 best-effort：单成员退场失败不打断事件流（残留无害——存量经授权清理批脱痂）。
 */
export function registerLifecycleListener(
  store: SubscriptionStore,
  port: AgentEventsPort,
): () => void {
  return port.subscribe((event) => {
    if (event.type !== 'agent.closed') return;
    const memberId = event.agent_id;
    if (memberId === undefined || memberId === '') return;
    void (async () => {
      try {
        // O(1) 定位：死者自己的订阅态经成员指针直读（无指针 = 非成员 session / 已清理 ⇒ 无事）。
        const pointer = await store.readMemberPointer(memberId);
        if (pointer === undefined) return;
        // 双核守卫①：注册态仍 closed。port 无注册态读方法（旧装配）⇒ 无判据零回归；
        // alive（rejoin 复活）/ missing（异常）/ undefined（读失败 / private）⇒ fail-closed 跳。
        if (port.registryStateOf === undefined) return;
        const registry = await port.registryStateOf(memberId);
        if (registry !== 'closed') return;
        // 双核守卫②：当前 primary session 仍即指针所指（rotate 迁移 / 指针滞后 ⇒ 跳）。
        const current = await port.sessionOf(memberId);
        if (current !== pointer.session_id) return;
        // 链内重核指针 + 删态文件 + 删指针（store 单源；镜像清空同收养口径）。
        await store.deleteSessionState(memberId, pointer.session_id);
      } catch {
        // best-effort：单成员退场失败不打断事件流（friend-edges 同范式）。
      }
    })();
  });
}
