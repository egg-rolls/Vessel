/**
 * `q-frontend-realtime-roster` 的**纯函数口径**机检：
 * - `resolveEventStreamHealth`：事件流健康度 → 轮询基线（fail-closed 的核心判据）；
 * - `shouldShowFirstFrameSkeleton`：首屏骨架（R2：正文未就绪时不许只剩 ask 卡）。
 *
 * 这两个是「判定」而不是「渲染」，所以钉在这里；渲染侧证据（同一组件真挂进 DOM）在
 * `TEMP/evidence/20261213T-realtime-roster/` 的另一份 harness 输出里，回执里会标注
 * 哪部分是替代证据。
 *
 * @module scripts/tests/frontend-realtime-roster.test
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';

type Health = typeof import('../../apps/web/src/state/event-stream-health');
type FirstFrame = typeof import('../../apps/web/src/domains/chat/first-frame');
let H: Health;
let F: FirstFrame;

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' });
  H = await import('../../apps/web/src/state/event-stream-health');
  F = await import('../../apps/web/src/domains/chat/first-frame');
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

const NOW = 1_797_000_000_000;

describe('事件流健康度 → 轮询基线', () => {
  test('连接 open + 订阅成功 + 刚有帧 ⇒ live，基线 = 5 min（≥5 min 的卡面下限）', () => {
    const state = H.resolveEventStreamHealth({
      connectionState: 'open',
      outcome: { ok: true, at: NOW - 1_000 },
      lastFrameAt: NOW - 500,
      now: NOW,
    });
    console.log('[health/live] %o', state);
    expect(state.health).toBe('live');
    expect(state.pollMs).toBe(H.LIVE_BASELINE_POLL_MS);
    expect(state.pollMs).toBeGreaterThanOrEqual(300_000);
  });

  test('订阅被拒（forbidden）⇒ degraded，基线落到 5–10 s（fail-closed，不许挂 5 min）', () => {
    const state = H.resolveEventStreamHealth({
      connectionState: 'open',
      outcome: { ok: false, at: NOW - 1_000, code: 'forbidden' },
      lastFrameAt: NOW - 500,
      now: NOW,
    });
    console.log('[health/forbidden] %o', state);
    expect(state.health).toBe('degraded');
    expect(state.reason).toBe('subscribe_refused');
    expect(state.pollMs).toBeGreaterThanOrEqual(5_000);
    expect(state.pollMs).toBeLessThanOrEqual(10_000);
  });

  test('订阅成功但游标不前进（长静默）⇒ degraded', () => {
    const state = H.resolveEventStreamHealth({
      connectionState: 'open',
      outcome: { ok: true, at: NOW - 600_000 },
      lastFrameAt: NOW - 600_000,
      now: NOW,
    });
    console.log('[health/silent] %o', state);
    expect(state.health).toBe('degraded');
    expect(state.reason).toBe('silent');
    expect(state.pollMs).toBe(H.DEGRADED_POLL_MS);
  });

  test('断线 ⇒ degraded（连接都不在，事件一定不会来）', () => {
    const state = H.resolveEventStreamHealth({
      connectionState: 'closed',
      outcome: { ok: true, at: NOW - 1_000 },
      lastFrameAt: NOW - 500,
      now: NOW,
    });
    console.log('[health/closed] %o', state);
    expect(state.health).toBe('degraded');
    expect(state.reason).toBe('disconnected');
  });

  test('还没收到过任何帧、也还没订阅 ⇒ degraded（宁可多读）', () => {
    const state = H.resolveEventStreamHealth({
      connectionState: 'open',
      outcome: null,
      lastFrameAt: 0,
      now: NOW,
    });
    console.log('[health/cold] %o', state);
    expect(state.health).toBe('degraded');
    expect(state.reason).toBe('silent');
  });
});

describe('首屏骨架（R2）', () => {
  const base = {
    hydrating: false,
    detailLoaded: false,
    hasTranscript: false,
    itemCount: 0,
    hydrateError: undefined as string | undefined,
    timedOut: false,
  };

  test('detail 还没到 + 没有任何条目 ⇒ 挂骨架（正是「先只有 ask 卡」的那一瞬）', () => {
    const show = F.shouldShowFirstFrameSkeleton(base);
    console.log('[first-frame/empty] show=%s', String(show));
    expect(show).toBe(true);
  });

  test('已经在取历史 ⇒ 挂骨架', () => {
    expect(F.shouldShowFirstFrameSkeleton({ ...base, hydrating: true, detailLoaded: true })).toBe(
      true,
    );
  });

  test('已经有内容 ⇒ 不换屏（重连闪烁防线）', () => {
    expect(F.shouldShowFirstFrameSkeleton({ ...base, detailLoaded: true, itemCount: 3 })).toBe(
      false,
    );
    expect(
      F.shouldShowFirstFrameSkeleton({ ...base, detailLoaded: true, hasTranscript: true }),
    ).toBe(false);
  });

  test('出错 ⇒ 交给 ErrorState，不挂骨架', () => {
    expect(F.shouldShowFirstFrameSkeleton({ ...base, hydrateError: 'boom' })).toBe(false);
  });

  test('超时 ⇒ 放行到 EmptyState（真·空会话不许一直转圈）', () => {
    expect(F.shouldShowFirstFrameSkeleton({ ...base, timedOut: true })).toBe(false);
    expect(F.FIRST_FRAME_SKELETON_TIMEOUT_MS).toBeGreaterThan(0);
  });
});
