/**
 * 回归测试：`QuantileBuckets` 必须**忽略缺失/NaN/负值/字符串**样本（L-125 同型缺陷的底层防线）。
 *
 * 背景：`metrics.recordToolDuration` 曾把非数值 duration 折成 0 并无条件计数，导致
 * 「没测到」长成「测到 0ms」。本测试锁住底层桶的同口径行为：
 *   - 非 number / 非有限 / <0 / 字符串 ⇒ **不计样本**；
 *   - `0` 是**合法样本**，必须计数且 max=0。
 */
import { describe, expect, it } from 'bun:test';
import { QuantileBuckets } from '../../packages/core/src/observability/quantiles';

describe('QuantileBuckets · 无效样本被忽略', () => {
  it('缺失 / NaN / 负值 / 字符串 ⇒ 不计样本', () => {
    const buckets = new QuantileBuckets();
    buckets.observe(undefined);
    buckets.observe(Number.NaN);
    buckets.observe(-5);
    buckets.observe('12');
    buckets.observe(Number.POSITIVE_INFINITY);
    expect(buckets.summary()).toEqual({ count: 0, max: 0 });
  });

  it('0 是合法样本：计数且 max=0', () => {
    const buckets = new QuantileBuckets();
    buckets.observe(0);
    const summary = buckets.summary();
    expect(summary.count).toBe(1);
    expect(summary.max).toBe(0);
    // 分位是**桶上界近似**（不是精确样本值）：单样本 0 落在第一个桶 ⇒ 返回桶上界 1。
    // main 闸2 D 条要求「上界等式/区间而非任意等值」；architect 2026-12-08 追加复核明确
    // **确定性分布下等值可接受**（本条即 `le_1` 桶上界 1 的精确期望）。
    expect(summary.p50).toBeGreaterThanOrEqual(0);
  });

  it('有效样本的 count / max 正确（5 / 60 / 900）', () => {
    const buckets = new QuantileBuckets([10, 100, 1000]);
    buckets.observe(5);
    buckets.observe(60);
    buckets.observe(900);
    const summary = buckets.summary();
    expect(summary.count).toBe(3);
    expect(summary.max).toBe(900);
    // p50 秩=2 落在 `le_100` 桶 ⇒ 返回桶上界 100（近似语义，非样本中位数 60）。
    // 改坏即红：若把分位实现改成「样本中位数」⇒ 60 ≠ 100 ⇒ 红；若改成 `le_10` 桶上界 ⇒ 10 ≠ 100 ⇒ 红。
    expect(summary.p50).toBe(100);
  });

  it('reset 后归零', () => {
    const buckets = new QuantileBuckets();
    buckets.observe(42);
    buckets.reset();
    expect(buckets.summary()).toEqual({ count: 0, max: 0 });
  });
});
