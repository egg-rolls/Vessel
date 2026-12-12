/**
 * q-eval-harness-v1 · step 2（replay ＋ 判定器）测试
 *
 * - **绿**：用仓内真 fixture（`fixtures/w4-run-normal`）跑**真装配 replay**，五个判定器全绿。
 * - **红样例（E3）**：把两类已知缺陷的**观测形状**直接喂给判定器，断言判红——
 *   F1「缓存不刷新 ⇒ 在 run 结束前/用陈旧读数投递」、F2「fire-and-forget ⇒ 无成功传输却记 wake_delivered」。
 *   注入点写在每个用例注释里（`refreshed_at`／`transport` 两个字段），不使用 `git revert`。
 * - **装配硬判据**：`deps.wake` 有／`before_llm` hook 恰好 1／重装一轮仍成立。
 */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { readFixture } from '../eval/fixture';
import {
  judgeAll,
  judgeAssembly,
  judgeNoDeliveryWhileBusy,
  judgeNoFakeSuccess,
  judgeRunEndOnly,
  type ReplayObservation,
  replayFixture,
} from '../eval/replay';

const fixturePath = join(import.meta.dir, 'fixtures', 'w4-run-normal', 'fixture.json');

function baseObs(over: Partial<ReplayObservation> = {}): ReplayObservation {
  return {
    switch_at: 10_000,
    events: [],
    transport: [],
    admits: 0,
    assembly: { deps_wake_defined: true, before_llm_hooks: 1, survives_reinstall: true },
    ...over,
  };
}

describe('E2 真装配 replay（绿）', () => {
  test('E2：真 fixture → 真插件 replay ⇒ 五个判定器全绿（含装配三条）', async () => {
    const fixture = readFixture(fixturePath);
    const obs = await replayFixture(fixture, { busyMs: 200, waitMs: 4_000 });
    const judgements = judgeAll(obs);
    for (const j of judgements) {
      expect({ judge: j.judge, ok: j.ok, detail: j.detail }).toEqual({ ...j, ok: true });
    }
    // 防空绿：replay 必须真的投递过（否则「全绿」没有意义）
    expect(obs.events.filter((e) => e.event === 'wake_delivered').length).toBe(1);
    expect(obs.admits).toBe(1);
    expect(obs.events.filter((e) => e.event === 'wake_delivered')[0]?.kind).toBe('wake');
    // 装配硬判据单列（PM：这三是 step 2 的必要条件）
    expect(obs.assembly.deps_wake_defined).toBe(true);
    expect(obs.assembly.before_llm_hooks).toBe(1);
    expect(obs.assembly.survives_reinstall).toBe(true);
    expect(judgeAssembly(obs).ok).toBe(true);
  }, 30_000);
});

describe('E3 红样例：判定器必须能抓 F1／F2', () => {
  test('E3-F1：陈旧读数（refreshed_at < switch_at）投递 ⇒ run-end-only 必红', () => {
    // 注入点：事件行的 `refreshed_at` 停在 run 结束前（＝「tick 只读缓存不 refresh」的产物）
    const obs = baseObs({
      switch_at: 10_000,
      events: [
        {
          ts: 10_200,
          event: 'wake_delivered',
          kind: 'wake',
          outcome: 'woken',
          id: 'card-1',
          refreshed_at: 9_100,
        },
      ],
      transport: [
        { at: 10_200, ok: true, message_id: 'm-1', content: '[订阅:我的任务] 1 张卡等你：card-1' },
      ],
    });
    expect(judgeRunEndOnly(obs).ok).toBe(false);
  });

  test('E3-F1b：忙时投递（ts < switch_at）⇒ no-delivery-while-busy 必红', () => {
    const obs = baseObs({
      switch_at: 10_000,
      events: [{ ts: 9_800, event: 'wake_delivered', id: 'card-1', refreshed_at: 9_790 }],
      transport: [{ at: 9_800, ok: true, message_id: 'm-1', content: 'x' }],
    });
    expect(judgeNoDeliveryWhileBusy(obs).ok).toBe(false);
    expect(judgeRunEndOnly(obs).ok).toBe(false);
  });

  test('E3-F2：无成功传输却记 wake_delivered（fire-and-forget 假成功）⇒ no-fake-success 必红', () => {
    // 注入点：`transport` 里只有失败记录（或为空），而事件面出现了 wake_delivered
    const obs = baseObs({
      switch_at: 10_000,
      events: [{ ts: 10_300, event: 'wake_delivered', id: 'card-1', refreshed_at: 10_250 }],
      transport: [{ at: 10_300, ok: false, code: 'send_failed', content: 'x' }],
    });
    expect(judgeNoFakeSuccess(obs).ok).toBe(false);
    // 反面对照：传输成功 ⇒ 判绿（避免判定器过严）
    const good = baseObs({
      switch_at: 10_000,
      events: [{ ts: 10_300, event: 'wake_delivered', id: 'card-1', refreshed_at: 10_250 }],
      transport: [{ at: 10_300, ok: true, message_id: 'm-1', content: 'x' }],
    });
    expect(judgeNoFakeSuccess(good).ok).toBe(true);
  });

  test('E3-assembly：闸门没被构造（deps_wake=false / hook 数≠1）⇒ 装配断言必红', () => {
    expect(
      judgeAssembly(
        baseObs({
          assembly: { deps_wake_defined: false, before_llm_hooks: 1, survives_reinstall: true },
        }),
      ).ok,
    ).toBe(false);
    expect(
      judgeAssembly(
        baseObs({
          assembly: { deps_wake_defined: true, before_llm_hooks: 2, survives_reinstall: true },
        }),
      ).ok,
    ).toBe(false);
    expect(
      judgeAssembly(
        baseObs({
          assembly: { deps_wake_defined: true, before_llm_hooks: 1, survives_reinstall: false },
        }),
      ).ok,
    ).toBe(false);
  });
});
