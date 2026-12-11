/**
 * 订阅静音镜像桥（q-sub-unify-p2 M2，设计 §4.3，D-1）。
 *
 * 四生产者静音闸里 bus takeStored / peer report 是**同步**口，注册表是异步文件态——
 * 本桥持一份进程级同步镜像（session → muted 键集合），照抄 agent-events-bridge
 * 晚绑定范式：插件 install 经 install config 拿到 subscriptionMutePort，store 的
 * onState 观察口每次 load/save/mutate/adopt 后 refresh 镜像；attach 把插件 store
 * 实例交给桥（RPC 控制面复用同一 store，per-session 串行链单写者）。
 *
 * 新鲜度：doc-sub hook 每 run BeforeLlm load 即 refresh；装配完成后
 * warmSubscriptionMuteMirror 逐成员 load（覆盖重启后首 run 前窗口）；
 * subscribe remove/add 同进程即时 refresh。**空镜像 = on（fail-open，零回归方向）**：
 * 最坏静音延迟一 run，绝不阻塞未静音。
 *
 * 闸点全部 session 键：hook/bus/bash 的 session 即当前 primary body session，
 * per-agent 语义经 P1 MemberPointer 收养机制天然成立（adopt 迁移状态 + 清旧镜像）。
 *
 * @module vessel/subscription-mute-bridge
 */

import {
  mutedKeysOf,
  type SubscribeToolDeps,
  type SubscriptionMutePort,
  type SubscriptionStore,
} from '@vessel-agent/doc-subscription';
import type { AgentService } from '../../packages/agent/src/index';

/** session → muted 键集合（只记 muted=true 条目；无条目 = 默认开，D3） */
const mirror = new Map<string, ReadonlySet<string>>();
/**
 * session → **已启用**键集合（q-runtime-notice-subscription-scoping）。
 *
 * 与 `mirror` 同一份 `state.subscriptions` 派生（`muted !== true` 即启用），
 * 供通知投递闸做**正向**查询（「这个会话订阅了 bus:config 吗」）——
 * 与 `isSubscriptionMuted` 同源，不产生第二份订阅真相。
 */
const enabledMirror = new Map<string, ReadonlySet<string>>();
let attachedStore: SubscriptionStore | undefined;
/** 控制面工具 deps（q-subscription-control）：与 store 同实例同批 attach；缺省 = 旧装配。 */
let attachedControl: SubscribeToolDeps | undefined;

/**
 * 注入插件 install 的端口（plugin-config 写进 doc-subscription 安装配置）。
 * refresh 整段替换该 session 的键集合（幂等）；空集合删键（镜像不留空壳）。
 * control（additive 可选）：工具面同一份 deps，RPC add/remove/catalog 复用。
 */
export const subscriptionMutePort: SubscriptionMutePort = {
  refresh(state): void {
    const keys = mutedKeysOf(state);
    if (keys.length === 0) mirror.delete(state.session_id);
    else mirror.set(state.session_id, new Set(keys));
    // 正向面：同一份 state 派生「启用的键」（muted !== true），整段替换（幂等）。
    const enabled = Object.entries(state.subscriptions)
      .filter(([, entry]) => entry.muted !== true)
      .map(([key]) => key);
    if (enabled.length === 0) enabledMirror.delete(state.session_id);
    else enabledMirror.set(state.session_id, new Set(enabled));
  },
  attach(store, control): void {
    attachedStore = store;
    attachedControl = control;
  },
};

/**
 * 同步静音查询（四生产者闸点唯一入口）。key = 注册表条目键
 * （`inbox:*` / `bash-job:*` / `bus:<scope>` / `agent:<child>`）。
 * 镜像无该 session / 无该键 ⇒ false（default-on，fail-open）。
 */
export function isSubscriptionMuted(sessionId: string, key: string): boolean {
  return mirror.get(sessionId)?.has(key) === true;
}

/**
 * 正向订阅查询（q-runtime-notice-subscription-scoping）：该会话是否**启用**了该键。
 *
 * fail-closed 语义与 `isSubscriptionMuted` 的 fail-open 相反且**刻意如此**：静音面
 * 默认开（静音延迟一 run 不影响送达），投递面默认**不投递**（未订阅就不该收到环境/
 * 配置类通知）。镜像为空（插件未装/尚未 warm）⇒ false。
 */
export function isSubscriptionEnabled(sessionId: string, key: string): boolean {
  return enabledMirror.get(sessionId)?.has(key) === true;
}

/** 桥 attached 的 store 实例（RPC 控制面复用同一写者；undefined = 插件未装） */
export function attachedSubscriptionStore(): SubscriptionStore | undefined {
  return attachedStore;
}

/** 桥 attached 的控制面工具 deps（q-subscription-control；undefined = 旧装配/插件未装） */
export function attachedSubscriptionControl(): SubscribeToolDeps | undefined {
  return attachedControl;
}

/**
 * 装配 warm（bindAgentEventsService 同位调用）：逐成员当前 primary session load
 * 状态入镜像（load 的 onState 观察口即 refresh）。best-effort：单成员失败不打断
 * 其它，整体失败只留空镜像（fail-open，hook 每 run 兜底 refresh）。
 */
export async function warmSubscriptionMuteMirror(service: AgentService): Promise<void> {
  const store = attachedStore;
  if (store === undefined) return;
  try {
    const members = await service.list();
    for (const member of members) {
      if (member.session_id === undefined) continue;
      try {
        await store.load(member.session_id);
      } catch {
        // 单成员状态损坏不打断其它（load 本身已防御，双保险）。
      }
    }
  } catch {
    // service.list 失败 ⇒ 空镜像（fail-open）。
  }
}

/** 进程收口断链（shutdown-sequence 调用，unbindAgentEventsService 同位）。 */
export function unbindSubscriptionMute(): void {
  mirror.clear();
  attachedStore = undefined;
  attachedControl = undefined;
}
