/**
 * 回归测试：restart 启动期竞态合并（恢复链方向②·arch-lead 裁）。
 * 改坏即红：删掉 coalesce 前置块 ⇒ 断言红；把 coalesced 回执去掉 ⇒ 红。
 * 行为级（一次意图⇒至多一轮 drain+spawn）归 canary 窗。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const source = readFileSync(
  join(import.meta.dir, '../../src/cli/commands/fleet/restart-command.ts'),
  'utf8',
);

describe('restart --self · 在飞编排者合并', () => {
  it('coalesce 前置块在写 handoff 之前，且四条件齐（未陈旧/有 pid/存活）', () => {
    const coalesceIdx = source.indexOf('const inflight = await readSelfRestartHandoff(dataDir);');
    const writeIdx = source.indexOf('await writeSelfRestartHandoff(dataDir, handoff);');
    expect(coalesceIdx).toBeGreaterThan(-1);
    expect(writeIdx).toBeGreaterThan(-1);
    expect(coalesceIdx).toBeLessThan(writeIdx);
    expect(source.includes('!isSelfRestartHandoffStale(inflight)')).toBe(true);
    expect(source.includes('isProcessAlive(inflight.orchestrator_pid)')).toBe(true);
  });
  it('合并时不 spawn 第二编排者·回执 coalesced:true', () => {
    const block = source.slice(
      source.indexOf('const inflight = await readSelfRestartHandoff(dataDir);'),
      source.indexOf('const handoff: SelfRestartHandoff = {'),
    );
    expect(block.includes('return 0;')).toBe(true);
    expect(block.includes('coalesced: true')).toBe(true);
    expect(block.includes('spawnDetachedClean')).toBe(false);
  });
});
