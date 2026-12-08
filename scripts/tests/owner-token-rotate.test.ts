/**
 * 回归测试：`resolveOwnerTokenRotateMs` 六分支（M3-2／main 闸2 必修①同型）。
 *
 * 背景：旧实现 `Number(env ?? '')` 在**未设**时得 0 ⇒ 误命中「禁用」分支，默认轮换失效。
 * 断言口径（若把逻辑改坏，此断言必红）：
 *   - unset / 空串 / 非法 / 负数 ⇒ **600000**（默认 10min）；
 *   - 显式 `'0'` ⇒ **0**（禁用）；
 *   - 正数 ⇒ `max(60000, value)`（下限 60s）。
 */
import { describe, expect, it } from 'bun:test';
import { resolveOwnerTokenRotateMs } from '../../src/agent/agent-owner-server';

describe('resolveOwnerTokenRotateMs', () => {
  it('未设 ⇒ 600000（不得因 undefined 折成 0）', () => {
    expect(resolveOwnerTokenRotateMs(undefined)).toBe(600_000);
  });

  it('空串/空白 ⇒ 600000', () => {
    expect(resolveOwnerTokenRotateMs('')).toBe(600_000);
    expect(resolveOwnerTokenRotateMs('   ')).toBe(600_000);
  });

  it('非法/负值 ⇒ 600000', () => {
    expect(resolveOwnerTokenRotateMs('abc')).toBe(600_000);
    expect(resolveOwnerTokenRotateMs('-5')).toBe(600_000);
    expect(resolveOwnerTokenRotateMs('NaN')).toBe(600_000);
  });

  it('显式 "0" ⇒ 0（唯一禁用入口）', () => {
    expect(resolveOwnerTokenRotateMs('0')).toBe(0);
  });

  it('正数低于下限 ⇒ 抬到 60000', () => {
    expect(resolveOwnerTokenRotateMs('30000')).toBe(60_000);
    expect(resolveOwnerTokenRotateMs('1')).toBe(60_000);
  });

  it('正数高于下限 ⇒ 原值', () => {
    expect(resolveOwnerTokenRotateMs('60000')).toBe(60_000);
    expect(resolveOwnerTokenRotateMs('120000')).toBe(120_000);
  });
});
