/**
 * bash 异步作业结果源 facade（q-sub-unify-p2 M4，设计 §3 / §4.3 / D10，D-2 落生产者旁）。
 *
 * 契约适配，内部机器原样：deliverAsyncNotice / sink / hook 仍走现态收口链
 * （不改道）；bash 通知正文在作业完成时按现态口径组装（[runtime] bash job … 头行 +
 * 明细 + 头尾预览，出口闸裁切），本 facade 的 format 是该**已组装通知文本**的
 * 预算内透传（不新建格式函数、不重写组装机器——P2 线格式逐字保留，P4 才统一）。
 *
 * 键空间 `bash-job:*` 与插件 implicit.ts 同口径（源级单条目，target 恒 '*'；
 * 字面量副本——插件不反向依赖自身以外的生产者层，P1 friend-edges 同范式）。
 *
 * @module vessel/bash-source
 */

import type {
  NoticeBudget,
  NoticePayload,
  Observation,
  SourceModule,
  TargetResolution,
} from '@vessel-agent/core';

/**
 * bash-job 源 facade：detect 无拉观察（固定推送，announced 旗标族是事实承载）；
 * format 透传现态已组装通知文本（delivery wake —— 唯一 wake 族固定推送源）。
 */
export const bashJobSource: SourceModule<unknown, unknown, string> = {
  source: 'bash-job',
  resolveTarget(input: string): TargetResolution {
    const target = input.trim();
    if (target !== '*') return { ok: false, error: 'invalid_target' };
    return { ok: true, key: 'bash-job:*', target };
  },
  async detect(): Promise<Observation | undefined> {
    // 固定推送源：无拉观察（完成收口 + announced 旗标是事实承载，registry 不解释）。
    return undefined;
  },
  cursor: { kind: 'flag' },
  format(changes: readonly string[], _budget: NoticeBudget): NoticePayload {
    // 现态通知文本已在完成收口过出口闸（≤16k token）；此处按行预算透传拼接。
    return { scope: 'bash-job', content: changes.join('\n') };
  },
  delivery: 'wake',
};

/** 装配期断言（模块加载即跑，非测试形态）：facade 契约不变量（P1 sources.ts 同范式）。 */
for (const mod of [bashJobSource]) {
  if (
    typeof mod.resolveTarget !== 'function' ||
    typeof mod.detect !== 'function' ||
    typeof mod.format !== 'function'
  ) {
    throw new Error(`source-module invariant: ${mod.source} missing contract methods`);
  }
  if (mod.delivery !== 'wake') {
    throw new Error(`source-module invariant: ${mod.source} must be wake (fixed push)`);
  }
}
