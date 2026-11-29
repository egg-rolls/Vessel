/**
 * subscription feature（q-sub-unify-p2 M7）：订阅注册表控制面（subscription.*）。
 *
 * 收集器使两表面共消费同一份（jobs 同范式）：注册表唯一真相源是 doc-subscription
 * 插件 store（静音镜像桥 attach 的同一实例，per-session 串行链单写者）；serve 只出
 * 形状与稳定码。缺省端口时方法返回 not_supported。模型本地订阅走 subscribe 工具，
 * 本面只控制面（UI / vessel op=rpc）。
 */

import { createSubscriptionRpcPort } from '../../runtime/subscription-rpc-port';
import type { AssemblyFeature } from '../feature';

export const subscriptionFeature: AssemblyFeature = {
  id: 'subscription',
  phase: 'dispatcher',
  register() {
    return {
      dispatcher: {
        subscription: createSubscriptionRpcPort(),
      },
    };
  },
};
