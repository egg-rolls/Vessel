/**
 * subscription feature（q-sub-unify-p2 M7；q-subscription-control B3 additive）。
 *
 * 收集器使两表面共消费同一份（jobs 同范式）：注册表唯一真相源是 doc-subscription
 * 插件 store（静音镜像桥 attach 的同一实例，per-session 串行链单写者）；serve 只出
 * 形状与稳定码。缺省端口时方法返回 not_supported。模型本地订阅走 subscribe 工具，
 * 本面只控制面（UI / vessel op=rpc）。
 *
 * catalog 宿主知识经 AssemblyContext 惰性注入（ADR-107 决策 4：handler 调用期读
 * liveConfig / 晚绑定端口，register 不定格活值）：dataDir=nodes.json 注册表所在；
 * agent/teams=canView 过滤的候选目录读面。
 */

import { createSubscriptionRpcPort } from '../../runtime/subscription-rpc-port';
import type { AssemblyFeature } from '../feature';

export const subscriptionFeature: AssemblyFeature = {
  id: 'subscription',
  phase: 'dispatcher',
  register(ctx) {
    return {
      dispatcher: {
        subscription: createSubscriptionRpcPort({
          dataDir: ctx.dataDir,
          liveConfig: () => ctx.liveConfig.current,
          agent: () => ctx.agent.current,
          teams: () => ctx.teams?.current,
        }),
      },
    };
  },
};
