/**
 * `q-inbox-notice-card-removal` 的机检验收（A1 / A2 / A4 ＋ A5 变异负控）。
 *
 * 判据在**生产函数** `buildTranscriptItems`，渲染走**生产组件**（harness 同树 React 实例）。
 * 断言不接受「代码里删了」：A1 的红/绿由**同一份 harness** 在「预告卡开关开」与
 * 「开关关（缺省）」两种输入上分别渲染给出 —— 开的时候必须能看见那句文案（分辨力），
 * 关的时候必须为 0（本单效果）。
 *
 * @module scripts/tests/inbox-notice-card-removal.test
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';

type Harness = typeof import('../../apps/web/src/testing/inbox-notice-harness');
let H: Harness;

// 文案按 locale 取（harness 默认 en）：两种语言都认，否则断言会因为语言而假红
const NOTICE_ZH = '将在当前一轮结束后执行';
const NOTICE_EN = 'will run after the current turn';
const BODY = '请把 board 的 delivery_missing 从 3 降到 0，并回我两条证据指针。';
const FROM = 'ops-metrics-lead';
const QUEUED_AT = 1_797_000_000_000;

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' });
  // 动态导入必须在 happy-dom 全局注册之后（react-dom / i18n 模块级读 DOM 全局）
  H = await import('../../apps/web/src/testing/inbox-notice-harness');
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

describe('q-inbox-notice-card-removal', () => {
  test('A1 缺省（messageVisibility.system=false）⇒ 预告卡 0 命中，且同屏其它通知卡照常渲染', () => {
    const items = H.buildItems(
      H.busyDelivery({
        messageId: 'm1',
        body: BODY,
        from: FROM,
        queuedAt: QUEUED_AT,
        withOtherNotice: true,
      }),
    );
    const noticeItems = items.filter(
      (i) => i.kind === 'notice' && i.event.type === 'agent.inbox.pending',
    );
    const html = H.renderItemsHtml(items);
    // 原文落盘（审阅者不用信断言话术，直接看两段计数）
    console.log(
      '[A1] items=%d notice_items=%d html_len=%d occurrences=%d',
      items.length,
      noticeItems.length,
      html.length,
      H.countOccurrences(html, NOTICE_ZH) + H.countOccurrences(html, NOTICE_EN),
    );
    // 对照项：同一次渲染里 `context.pressure` 那条通知卡必须还在
    // （否则 A1 的「0 命中」可能只是「什么都没画」——这一条把假绿挡掉）。
    const otherNotice =
      H.countOccurrences(html, '上下文水位') + H.countOccurrences(html, 'context at');
    console.log('[A1] html_len=%d other_notice=%d', html.length, otherNotice);
    expect(otherNotice).toBe(1);
    expect(html.length).toBeGreaterThan(0);
    expect(noticeItems.length).toBe(0);
    expect(H.countOccurrences(html, NOTICE_ZH) + H.countOccurrences(html, NOTICE_EN)).toBe(0);
  });

  test('A5 变异负控：同一输入把开关打开（system=true）⇒ 预告卡必须出现（分辨力证明）', () => {
    const items = H.buildItems(
      H.busyDelivery({
        messageId: 'm1',
        body: BODY,
        from: FROM,
        queuedAt: QUEUED_AT,
        notice: true,
      }),
    );
    const html = H.renderItemsHtml(items);
    const hits = H.countOccurrences(html, NOTICE_ZH) + H.countOccurrences(html, NOTICE_EN);
    console.log('[A5] occurrences=%d html_head=%s', hits, html.slice(0, 240));
    expect(hits).toBe(1);
  });

  test('A2 第二轮：消息本体作为本轮输入出现且只出现一次，预告卡仍为 0', () => {
    const items = H.buildItems(
      H.deliveredRun({ messageId: 'm1', body: BODY, from: FROM, queuedAt: QUEUED_AT }),
    );
    const html = H.renderItemsHtml(items);
    const noticeItems = items.filter(
      (i) => i.kind === 'notice' && i.event.type === 'agent.inbox.pending',
    );
    const bodyInItems = items.filter((i) => 'text' in i && String(i.text).includes(BODY)).length;
    const bodyInHtml = H.countOccurrences(html, BODY);
    // 一张 AgentMessageCard 在 DOM 里有**两个槽**含正文：折叠态 summary 与展开体
    // （`<details>` 的 children 恒在 DOM 里，与是否展开无关）。所以「只出现一次」在渲染层
    // 的口径是「**只有一张卡**」：`<details` 出现 1 次 + 正文命中 2 次（同卡两槽）。
    // 出现第二张卡（= 重复）时这两个数会同时破。
    const cardCount = H.countOccurrences(html, '<details');
    console.log(
      '[A2] items=%d notice_items=%d body_in_items=%d body_in_html=%d cards=%d notice_text=%d',
      items.length,
      noticeItems.length,
      bodyInItems,
      bodyInHtml,
      cardCount,
      H.countOccurrences(html, NOTICE_ZH) + H.countOccurrences(html, NOTICE_EN),
    );
    expect(bodyInItems).toBe(1);
    expect(cardCount).toBe(1);
    expect(bodyInHtml).toBe(2);
    expect(noticeItems.length).toBe(0);
    expect(H.countOccurrences(html, NOTICE_ZH) + H.countOccurrences(html, NOTICE_EN)).toBe(0);
  });

  test('A4 用户自发消息的待处理条带行照旧渲染（本单不碰）', () => {
    const html = H.renderStripRowHtml({
      id: 'strip-1',
      input: '我发的这句话在条带上照旧可见',
      submittedAt: QUEUED_AT,
      cancelling: false,
    });
    console.log(
      '[A4] strip_html_len=%d has_body=%s',
      html.length,
      String(html.includes('我发的这句话在条带上照旧可见')),
    );
    expect(html.includes('我发的这句话在条带上照旧可见')).toBe(true);
  });
});
