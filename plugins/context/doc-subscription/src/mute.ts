/**
 * 静音镜像端口（q-sub-unify-p2 M1/M2，设计 §4.3，D-1）。
 *
 * 四生产者的静音闸里 bus takeStored / peer report 是**同步**口，而注册表是
 * 异步文件态——装配层持一份进程级同步镜像（src/runtime/subscription-mute-bridge），
 * 本端口是插件写镜像的唯一入口（install config 注入，agentEvents 同范式）：
 * - `refresh(state)`：store load/mutate/save/adopt 后调，整段替换该 session 的
 *   muted 键集合（幂等；只读 state 不写盘）。
 * - `attach(store)`：把本实例 store 交给镜像桥（RPC 控制面复用同一 store，
 *   per-session 串行链单写者，无第二实例竞态）。
 *
 * 缺省端口（裸宿主 / 旧装配）⇒ 镜像恒空 ⇒ isMuted 恒 false（fail-open，
 * 空镜像=on，零回归方向）。插件不 import src/（依赖方向 src→plugins→core）。
 */

import type { SessionSubscriptionState, SubscriptionStore } from './store.js';

/** 装配注入的静音镜像端口（形状守卫见 index.ts isSubscriptionMutePort） */
export interface SubscriptionMutePort {
  /** 整段替换该 session 的 muted 键集合（store 观察口回调） */
  refresh(state: SessionSubscriptionState): void;
  /** 注册本实例 store（RPC 控制面复用同一实例） */
  attach(store: SubscriptionStore): void;
}

/** 提取状态里全部 muted=true 条目的键（镜像内容；无条目 = 默认开，D3） */
export function mutedKeysOf(state: SessionSubscriptionState): string[] {
  const keys: string[] = [];
  for (const [key, entry] of Object.entries(state.subscriptions)) {
    if (entry.muted === true) keys.push(key);
  }
  return keys;
}
