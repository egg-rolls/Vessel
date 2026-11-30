/**
 * peer 停止通知源 facade（q-sub-unify-p2 M4，设计 §3 / §4.3 / D-4，D-2 落生产者旁）。
 *
 * peer 通知属 **agent 源隐式实例**（agent:<child> 条目 muted，★D5 统一 agent 词）——
 * 本 facade 是 agent 源在 peer 生产者侧的契约适配面，与插件 agentSource（活动订阅）
 * 同词不同投递路径。契约适配，内部机器原样：peer-notices router 仍直调
 * buildPeerNotice（router 不改道）；format 纯委托 buildPeerNotice + formatNoticeLine
 * （现态 bus→hook 管线同口径；★D5 已统一 agent 词，[runtime] 方括号 legacy 按 errata
 * P2 过渡保留、P4 迁移裸 scope 词）。
 *
 * @module vessel/peer-source
 */

import type {
  NoticeBudget,
  NoticePayload,
  Observation,
  SourceModule,
  TargetResolution,
} from '@vessel-agent/core';
import {
  agentSubscriptionKey,
  isValidAgentTarget,
} from '../../plugins/context/doc-subscription/src/agent';
import { formatNoticeLine } from '../runtime/runtime-notice-hook';
import { buildPeerNotice, type PeerStopChange } from './peer-notices';

/**
 * peer 源 facade：resolveTarget 按 agent 目标语法（键 agent:<child>）；
 * detect 无拉观察（固定推送，2s 窗 router 是事实承载）；format 委托现态两函数。
 */
export const peerSource: SourceModule<unknown, unknown, PeerStopChange> = {
  source: 'agent',
  resolveTarget(input: string): TargetResolution {
    const target = input.trim();
    if (!isValidAgentTarget(target)) return { ok: false, error: 'invalid_target' };
    return { ok: true, key: agentSubscriptionKey(target), target };
  },
  async detect(): Promise<Observation | undefined> {
    // 固定推送源：无拉观察（report/flush 2s 窗是事实承载，registry 不解释）。
    return undefined;
  },
  cursor: { kind: 'signature' },
  format(changes: readonly PeerStopChange[], _budget: NoticeBudget): NoticePayload {
    const notice = buildPeerNotice(changes);
    return { scope: notice.scope, content: formatNoticeLine(notice) };
  },
  delivery: 'ambient',
};

/** 装配期断言（模块加载即跑，非测试形态）：facade 契约不变量（P1 sources.ts 同范式）。 */
for (const mod of [peerSource]) {
  if (
    typeof mod.resolveTarget !== 'function' ||
    typeof mod.detect !== 'function' ||
    typeof mod.format !== 'function'
  ) {
    throw new Error(`source-module invariant: ${mod.source} missing contract methods`);
  }
  if (mod.delivery !== 'ambient') {
    throw new Error(`source-module invariant: ${mod.source} must be ambient (peer notice)`);
  }
}
