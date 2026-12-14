/**
 * A0(b)（`timeline-range-coverage-gap` 的观测前置）：`health.get()` 顶层 additive 字段
 * `timeline_range_read: {hits, degraded}`。
 *
 * 判别力（两条互为防线）：
 * - **注入计数源 ⇒ 字段出现**且值为计数快照（形状 `{hits, degraded}`，都是整数）；
 * - **不注入 ⇒ 字段完全不出现**（与 `rpc_timing` 同行为，逐字旧语法；谁把它改成「总是出现」⇒ 红）。
 *
 * 语义声明（卡面要求写死）：进程内累计、重启归零；`hits+degraded==0` 表示**没发生过范围读**，
 * **不等于「没有降级」**。
 */
import { describe, expect, test } from 'bun:test';
import { createConfigMethods } from '../../packages/serve/src/gateway/methods/config';

function deps(extra: Record<string, unknown>): never {
  return {
    clientCount: () => 0,
    latestSeq: () => 0,
    protocolInfo: { version: 1 },
    nodeInfo: () => ({ pid: 1, started_at: 1, status: 'idle', boot_commit: 'test' }),
    startedAt: 1,
    runtimeSnapshot: () => ({ active_run_id: null, scheduler: {} }),
    methodTable: () => [],
    toolDescriptions: () => [],
    plugins: () => [],
    ...extra,
  } as never;
}

function healthResult(allDeps: unknown): Record<string, unknown> {
  const methods = createConfigMethods(allDeps as never);
  const health = methods.find((method) => method.name === 'health.get');
  return (health as { handler: (input: unknown, ctx: unknown) => Record<string, unknown> }).handler(
    {},
    {},
  ) as Record<string, unknown>;
}

describe('A0(b) health.get 顶层 timeline_range_read', () => {
  test('注入计数源 ⇒ 字段出现且形状为 {hits,degraded}', () => {
    const result = healthResult(deps({ timelineRangeRead: () => ({ hits: 12, degraded: 3 }) }));
    expect(result.timeline_range_read).toEqual({ hits: 12, degraded: 3 });
    // 只增不改：runtime 的 shape 不受影响。
    expect(Object.keys(result.runtime as Record<string, unknown>).sort()).toEqual([
      'active_run_id',
      'scheduler',
    ]);
    console.log('A0_SHAPE', JSON.stringify({ timeline_range_read: result.timeline_range_read }));
  });

  test('不注入 ⇒ 字段完全不出现（逐字旧行为）', () => {
    const result = healthResult(deps({}));
    expect('timeline_range_read' in result).toBe(false);
    expect('rpc_timing' in result).toBe(false);
    console.log('A0_ABSENT', JSON.stringify(Object.keys(result).sort()));
  });
});
