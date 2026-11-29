/**
 * bus 通知源 facade（q-sub-unify-p2 M4，设计 §3 / §4.3，D-2 落生产者旁）。
 *
 * 契约适配，内部机器原样：runtime-notice-hook 仍直调 takeStored / formatNotices
 * （hook 不改道）；本 facade 纯委托同一批现态函数。bus 是固定推送源——detect 无
 * 拉观察（返回 undefined，推送事实由 takeStored 游标族承载）；format 委托
 * formatNotices（[runtime] 线格式 P2 逐字保留，P4 才统一）。
 *
 * 键空间 `bus:<scope>` 复用插件 implicit.ts 单源（src→plugins 方向合法）。
 * peer 词不入 bus 源（peer 属 agent 源隐式实例，D-4）。
 *
 * @module vessel/bus-source
 */

import type {
  NoticeBudget,
  NoticePayload,
  Observation,
  SourceModule,
  TargetResolution,
} from '@vessel-agent/core';
import {
  busSubscriptionKey,
  isValidBusScope,
} from '../../plugins/context/doc-subscription/src/implicit';
import { type FormattableNotice, formatNotices } from './runtime-notice-hook';

/**
 * bus 源 facade：resolveTarget 按 scope 词表（config/permission/tools/mcp/update）；
 * format 委托 formatNotices（预算 maxLines 同 hook 口径）。
 */
export const busSource: SourceModule<unknown, unknown, FormattableNotice> = {
  source: 'bus',
  resolveTarget(input: string): TargetResolution {
    const target = input.trim();
    if (!isValidBusScope(target)) return { ok: false, error: 'invalid_target' };
    return { ok: true, key: busSubscriptionKey(target), target };
  },
  async detect(): Promise<Observation | undefined> {
    // 固定推送源：无拉观察（takeStored 游标族是事实承载，registry 不解释）。
    return undefined;
  },
  cursor: { kind: 'count' },
  format(changes: readonly FormattableNotice[], budget: NoticeBudget): NoticePayload {
    return { scope: 'bus', content: formatNotices(changes, budget.maxLines) };
  },
  delivery: 'ambient',
};

/** 装配期断言（模块加载即跑，非测试形态）：facade 契约不变量（P1 sources.ts 同范式）。 */
for (const mod of [busSource]) {
  if (
    typeof mod.resolveTarget !== 'function' ||
    typeof mod.detect !== 'function' ||
    typeof mod.format !== 'function'
  ) {
    throw new Error(`source-module invariant: ${mod.source} missing contract methods`);
  }
  if (mod.delivery !== 'ambient') {
    throw new Error(`source-module invariant: ${mod.source} must be ambient (notice hook)`);
  }
}
