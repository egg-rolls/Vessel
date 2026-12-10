/**
 * 回归测试：R-29 渲染稳定性契约（`q-render-stability-contract`）。
 *
 * ADR＝docs/dev/plans/ADR-draft-r29-render-stability.md（外层 989c5f25 定稿·已过闸）；
 * 评审＝adr-review-r29-r33-r34-r35-architect-2026-12-09.md（0ecfa2ba）。
 *
 * 契约（写渲染层，不要求数据层结构共享）：
 * - 稳定业务 key（含确定性派生身份；禁随机/生成时刻/数组位置分量）；
 * - 选中/展开态外置按 id；焦点靠**不重挂载**保。
 *
 * 四条硬门（钉「revalidate 前后帧」，ADR §3）：
 * - G1 testid 集合不变（同内容 revalidate；真实数据增长只许**新增**，不许既有 id 消失）；
 * - G2 锚点元素 getBoundingClientRect().top 差值 0（允许 scroll anchoring 调 scrollTop）；
 * - G3 document.activeElement 的 testid 相同；
 * - G4 展开/选中保持（aria-pressed 集合相同）。
 *
 * 负控（ADR §3·architect §5③：入仓常设、与四硬门同跑、每次证分辨力）：
 * 故意 key=数组下标（harness renderIndexKeyStrip，修复前行为复制品）⇒ 前置新快照场景
 * G1/G3/G4 至少一条 FAIL。同内容重建场景负控应 PASS（下标 key 在无重排时不裂）——
 * 证明断言不是恒假、分辨力来自「前置/重排」这一真实失效模式。
 *
 * 诚实界（R-5 框架语义）：
 * - happy-dom **无布局引擎**：getBoundingClientRect().top 恒 0 ⇒ G2 的 rect 断言在
 *   本 harness 里是平凡真；G2 的分辨力由**锚点 DOM 节点同一性**承载（重挂载 ⇒ 新节点
 *   ⇒ FAIL）。真实浏览器里的视口位置/scroll anchoring 终判在 canary 行为级窗（webui7）。
 * - 本文件是 .tsx：根 tsc include 只收 scripts/**\/*.ts ⇒ 不进根 typecheck；
 *   harness（apps/web/src/testing/render-stability-harness.tsx）进 apps/web typecheck。
 *   判真靠门 6 `bun test scripts/tests` 真实运行。
 * - happy-dom 全局注册/注销严格限定在本文件 beforeAll/afterAll（bun test 同进程跑全部
 *   测试文件，不得把 DOM/fetch 全局漏给其它 serve 域测试）。
 *
 * @module scripts/tests/r29-render-stability.test
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';

// ---- 动态导入（必须在 happy-dom 全局注册之后：i18n/react-dom 模块级读 DOM 全局）----
type Harness = typeof import('../../apps/web/src/testing/render-stability-harness');
type SnapKeyFn = (snap: Snapshot) => string;
let harness: Harness;
let compositionSnapKey: SnapKeyFn;

/** 与 gateway/types SessionCompositionSnapshot 结构兼容的最小快照（测试本地定义，
 *  避免把 apps/web 类型图拉进根 tsc 程序）。 */
interface Snapshot {
  at?: number;
  run_id?: string;
  attempt?: number;
  total_tokens: number;
  message_count: number;
  context_max?: number;
  components: Record<string, { tokens: number; count: number; share: number }>;
}

function mkSnap(runId: string, at: number, attempt?: number): Snapshot {
  return {
    run_id: runId,
    at,
    ...(attempt !== undefined ? { attempt } : {}),
    total_tokens: 1000,
    message_count: 10,
    context_max: 2000,
    components: {
      system_prompt: { tokens: 400, count: 1, share: 0.4 },
      user_history: { tokens: 300, count: 5, share: 0.3 },
      assistant_body: { tokens: 200, count: 3, share: 0.2 },
      overhead: { tokens: 100, count: 1, share: 0.1 },
    },
  };
}

/** revalidate 口径：整份重建对象（新引用、同值），无结构共享。 */
function rebuild(snaps: Snapshot[]): Snapshot[] {
  return snaps.map((s) => ({ ...s, components: { ...s.components } }));
}

// ---- 四硬门帧采集与断言（对真实组件与负控同一套跑）----
interface Frame {
  testids: string[];
  activeTestid: string | null;
  anchorTop: number | null;
  anchorNode: Element | null;
  pressedTicks: string[];
  pressedSegs: string[];
  tickNodes: Map<string, Element>;
}

function capture(container: HTMLElement, anchorTestid: string): Frame {
  const testids = [...container.querySelectorAll('[data-testid]')]
    .map((el) => el.getAttribute('data-testid') ?? '')
    .sort();
  const active = document.activeElement;
  const anchor = container.querySelector(`[data-testid="${anchorTestid}"]`);
  const tickNodes = new Map<string, Element>();
  for (const el of container.querySelectorAll('[data-testid^="si-tick:"]')) {
    tickNodes.set(el.getAttribute('data-testid') ?? '', el);
  }
  return {
    testids,
    activeTestid: active?.getAttribute('data-testid') ?? null,
    anchorTop: anchor?.getBoundingClientRect().top ?? null,
    anchorNode: anchor,
    pressedTicks: [...container.querySelectorAll('[data-testid^="si-tick:"][aria-pressed="true"]')]
      .map((el) => el.getAttribute('data-testid') ?? '')
      .sort(),
    pressedSegs: [...container.querySelectorAll('.si-seg[aria-pressed="true"]')]
      .map((el) => el.getAttribute('aria-label') ?? '')
      .sort(),
    tickNodes,
  };
}

const G1 = (a: Frame, b: Frame) => JSON.stringify(a.testids) === JSON.stringify(b.testids);
const G2 = (a: Frame, b: Frame) =>
  a.anchorTop !== null &&
  b.anchorTop !== null &&
  a.anchorTop - b.anchorTop === 0 &&
  a.anchorNode === b.anchorNode;
const G3 = (a: Frame, b: Frame) => a.activeTestid !== null && a.activeTestid === b.activeTestid;
const G4 = (a: Frame, b: Frame) =>
  JSON.stringify(a.pressedTicks) === JSON.stringify(b.pressedTicks) &&
  JSON.stringify(a.pressedSegs) === JSON.stringify(b.pressedSegs);

function click(el: Element) {
  // act 内点击（harness 与组件同一份 React 实例；离散事件同步提交）。
  harness.actClick(el);
}

function focus(el: HTMLElement) {
  harness.actFocus(el);
}

beforeAll(async () => {
  GlobalRegistrator.register();
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  harness = await import('../../apps/web/src/testing/render-stability-harness');
  const mod = await import('../../apps/web/src/domains/chat/SessionCompositionSection');
  compositionSnapKey = mod.compositionSnapKey as SnapKeyFn;
});

afterAll(() => {
  delete (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
  GlobalRegistrator.unregister();
});

describe('R-29 渲染稳定契约 · 组成历史条带（真实组件）', () => {
  test('harness 正控（R-5）：真实组件渲染出 N 个身份 tick，点击改选中，focus 改 activeElement', () => {
    const snaps = [mkSnap('r3', 3000), mkSnap('r2', 2000), mkSnap('r1', 1000)];
    const h = harness.renderCompositionSection(snaps);
    try {
      const ticks = h.container.querySelectorAll('[data-testid^="si-tick:"]');
      expect(ticks.length).toBe(3);
      const tick1 = h.container.querySelector(
        `[data-testid="si-tick:${compositionSnapKey(snaps[2] as Snapshot)}"]`,
      ) as HTMLElement;
      expect(tick1).not.toBeNull();
      click(tick1);
      expect(tick1.getAttribute('aria-pressed')).toBe('true');
      focus(tick1);
      expect(document.activeElement).toBe(tick1);
    } finally {
      h.unmount();
    }
  });

  test('场景 A · 同内容 revalidate（整份对象重建）：G1/G2/G3/G4 全 PASS', () => {
    const snaps = [mkSnap('r3', 3000), mkSnap('r2', 2000), mkSnap('r1', 1000)];
    const h = harness.renderCompositionSection(snaps);
    try {
      const key1 = `si-tick:${compositionSnapKey(snaps[2] as Snapshot)}`;
      const tick1 = h.container.querySelector(`[data-testid="${key1}"]`) as HTMLElement;
      click(tick1); // 选中最旧请求 r1（身份钉住）
      focus(tick1);
      const seg = h.container.querySelector('.si-seg') as HTMLElement;
      click(seg); // 展开/高亮一个成分段（hi 态）
      const before = capture(h.container, key1);
      expect(before.pressedTicks).toEqual([key1]);
      expect(before.pressedSegs.length).toBe(1);

      h.rerender(rebuild(snaps)); // revalidate：新引用、同值
      const after = capture(h.container, key1);
      expect(G1(before, after)).toBe(true);
      expect(G2(before, after)).toBe(true);
      expect(G3(before, after)).toBe(true);
      expect(G4(before, after)).toBe(true);
      // 不重挂载的直接证据：选中 tick 是同一个 DOM 节点。
      expect(after.tickNodes.get(key1)).toBe(before.tickNodes.get(key1));
    } finally {
      h.unmount();
    }
  });

  test('场景 B · 新请求前置（真实数据增长）：选中钉住身份、焦点不丢、既有节点不重挂载', () => {
    const snaps = [mkSnap('r3', 3000), mkSnap('r2', 2000), mkSnap('r1', 1000)];
    const h = harness.renderCompositionSection(snaps);
    try {
      const key1 = `si-tick:${compositionSnapKey(snaps[2] as Snapshot)}`;
      const tick1 = h.container.querySelector(`[data-testid="${key1}"]`) as HTMLElement;
      click(tick1);
      focus(tick1);
      const before = capture(h.container, key1);

      const s4 = mkSnap('r4', 4000);
      h.rerender([s4, ...rebuild(snaps)]);
      const after = capture(h.container, key1);
      // G4：选中仍是 r1（下标已从 2 漂到 3，身份不变）。
      expect(after.pressedTicks).toEqual([key1]);
      // G3：焦点仍在 r1 的 tick 上。
      expect(G3(before, after)).toBe(true);
      // G2：锚点节点同一（未重挂载）。
      expect(after.tickNodes.get(key1)).toBe(before.tickNodes.get(key1));
      expect(G2(before, after)).toBe(true);
      // G1（增长口径）：既有 testid 一个不少，新增恰好是新请求的 tick。
      const added = after.testids.filter((id) => !before.testids.includes(id));
      const removed = before.testids.filter((id) => !after.testids.includes(id));
      expect(removed).toEqual([]);
      expect(added).toEqual([`si-tick:${compositionSnapKey(s4)}`]);
    } finally {
      h.unmount();
    }
  });

  test('选中快照跌出 limit 窗口 ⇒ 回落最新，不卡死', () => {
    const snaps = [mkSnap('r3', 3000), mkSnap('r2', 2000), mkSnap('r1', 1000)];
    const h = harness.renderCompositionSection(snaps);
    try {
      const key1 = `si-tick:${compositionSnapKey(snaps[2] as Snapshot)}`;
      click(h.container.querySelector(`[data-testid="${key1}"]`) as HTMLElement);
      // 窗口只剩更新的请求（r1 跌出）⇒ 选中回落 index 0（最新）。
      h.rerender([mkSnap('r5', 5000), mkSnap('r4', 4000)]);
      const pressed = [
        ...h.container.querySelectorAll('[data-testid^="si-tick:"][aria-pressed="true"]'),
      ];
      expect(pressed.length).toBe(1);
      expect(pressed[0]?.getAttribute('data-testid')).toBe(
        `si-tick:${compositionSnapKey(mkSnap('r5', 5000))}`,
      );
    } finally {
      h.unmount();
    }
  });
});

describe('R-29 负控（入仓常设·与四硬门同跑）：key=数组下标 ⇒ 前置场景至少一条 FAIL', () => {
  test('负控 · 前置新请求：G3/G4 至少一条 FAIL（证判据分辨力）', () => {
    const snaps = [mkSnap('r3', 3000), mkSnap('r2', 2000), mkSnap('r1', 1000)];
    const h = harness.renderIndexKeyStrip(snaps);
    try {
      const key1 = `si-tick:${compositionSnapKey(snaps[2] as Snapshot)}`;
      const tick1 = h.container.querySelector(`[data-testid="${key1}"]`) as HTMLElement;
      click(tick1); // 旧行为：选中=下标 2
      focus(tick1);
      const before = capture(h.container, key1);
      expect(before.pressedTicks).toEqual([key1]);

      h.rerender([mkSnap('r4', 4000), ...rebuild(snaps)]);
      const after = capture(h.container, key1);
      const failures = [G1(before, after), G3(before, after), G4(before, after)].filter(
        (pass) => !pass,
      );
      // ADR §3：G1/G3/G4 至少一条必须 FAIL。
      expect(failures.length).toBeGreaterThanOrEqual(1);
      // 具体失效模式：下标 key 前置 ⇒ 全体重挂载 ⇒ 焦点丢（G3）；
      // 下标选中不动 ⇒ 选中漂到 r2（G4）。
      expect(G3(before, after)).toBe(false);
      expect(G4(before, after)).toBe(false);
    } finally {
      h.unmount();
    }
  });

  test('负控 · 同内容重建应 PASS（断言非恒假：分辨力来自前置/重排，不是恒红）', () => {
    const snaps = [mkSnap('r3', 3000), mkSnap('r2', 2000), mkSnap('r1', 1000)];
    const h = harness.renderIndexKeyStrip(snaps);
    try {
      const key1 = `si-tick:${compositionSnapKey(snaps[2] as Snapshot)}`;
      const tick1 = h.container.querySelector(`[data-testid="${key1}"]`) as HTMLElement;
      click(tick1);
      focus(tick1);
      const before = capture(h.container, key1);
      h.rerender(rebuild(snaps));
      const after = capture(h.container, key1);
      expect(G1(before, after)).toBe(true);
      expect(G3(before, after)).toBe(true);
      expect(G4(before, after)).toBe(true);
    } finally {
      h.unmount();
    }
  });
});

describe('R-29 契约锁（源码级·防漂移）', () => {
  test('compositionSnapKey＝业务字段确定性纯函数（同输入同 key；run/attempt/at 区分）', () => {
    const a = mkSnap('r1', 1000);
    expect(compositionSnapKey(a)).toBe(
      compositionSnapKey({ ...a, components: { ...a.components } }),
    );
    expect(compositionSnapKey(mkSnap('r1', 1000))).not.toBe(compositionSnapKey(mkSnap('r2', 1000)));
    expect(compositionSnapKey(mkSnap('r1', 1000, 1))).not.toBe(
      compositionSnapKey(mkSnap('r1', 1000, 2)),
    );
    expect(compositionSnapKey(mkSnap('r1', 1000))).not.toBe(compositionSnapKey(mkSnap('r1', 1001)));
  });

  test('SessionCompositionSection 源码不再含数组下标 key（修复不回潮）', async () => {
    const { readFile } = await import('node:fs/promises');
    const src = await readFile(
      new URL('../../apps/web/src/domains/chat/SessionCompositionSection.tsx', import.meta.url),
      'utf8',
    );
    expect(src).not.toMatch(/key=\{(index|idx|i)\}/);
    expect(src).not.toMatch(/key=\{`\$\{[^`]*\b(index|idx)\b/);
    expect(src).toContain('compositionSnapKey');
  });
});
