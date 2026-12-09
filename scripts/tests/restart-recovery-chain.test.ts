/**
 * 回归测试：stop/restart 恢复链④同名常量消歧＋②就绪进度可见（源码级锁）。
 * 改坏即红：把 supervisor 常量改回 DEFAULT_STOP_TIMEOUT_MS ⇒ 第一组红；
 * 删掉 waitForReady 的进度 notice ⇒ 第二组红。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CLI_STOP_TIMEOUT_MS, DEFAULT_STOP_TIMEOUT_MS } from '../../src/cli/args';

const supervisor = readFileSync(
  join(import.meta.dir, '../../src/gateway/node-supervisor.ts'),
  'utf8',
);

describe('④ 同名 DEFAULT_STOP_TIMEOUT_MS 消歧', () => {
  it('CLI 侧改名 CLI_STOP_TIMEOUT_MS（旧名保留为别名·值不变）', () => {
    expect(CLI_STOP_TIMEOUT_MS).toBe(10_000);
    expect(DEFAULT_STOP_TIMEOUT_MS).toBe(CLI_STOP_TIMEOUT_MS);
  });
  it('supervisor 侧用 SUPERVISOR_STOP_TIMEOUT_MS，不再裸用 DEFAULT_STOP_TIMEOUT_MS', () => {
    expect(supervisor.includes('SUPERVISOR_STOP_TIMEOUT_MS')).toBe(true);
    expect(/(?<!SUPERVISOR_)DEFAULT_STOP_TIMEOUT_MS/.test(supervisor)).toBe(false);
  });
});

describe('② 就绪进度可见', () => {
  it('waitForReady 含 5s 节流进度 notice（phase＋elapsed）', () => {
    expect(supervisor.includes('[node-supervisor] waiting ready')).toBe(true);
    expect(supervisor.includes('phase=${phase}')).toBe(true);
    expect(supervisor.includes('lastNoticeAt')).toBe(true);
  });
});

describe('③ 退避拒因投影（闸≠延迟）', () => {
  it('backoff 拒因明写 GATE/not a scheduled delay＋backoffMaxMs 语义', () => {
    const scheduler = readFileSync(
      join(import.meta.dir, '../../src/gateway/respawn-scheduler.ts'),
      'utf8',
    );
    expect(scheduler.includes('respawn backoff GATE (not a scheduled delay)')).toBe(true);
    expect(scheduler.includes('not an auto-retry timer')).toBe(true);
  });
});

describe('① 端口先释放（server.stop 顺序）', () => {
  it('native stopListening 在 auth.flush 之前', () => {
    const server = readFileSync(
      join(import.meta.dir, '../../packages/serve/src/platform/server.ts'),
      'utf8',
    );
    const stopIdx = server.indexOf('const earlyStopPromise = server.stop(true);');
    const flushIdx = server.indexOf("runShutdownStep(emit, 'platform.auth.flush'");
    expect(stopIdx).toBeGreaterThan(-1);
    expect(flushIdx).toBeGreaterThan(-1);
    expect(stopIdx).toBeLessThan(flushIdx);
  });
});

describe('② additive 相位字段（frontend-ux 消费·零新 RPC）', () => {
  it('SupervisedNodeInfo 含 supervisor_phase/readiness_elapsed_s，notice 同步写入', () => {
    expect(supervisor.includes("supervisor_phase?: 'spawn' | 'pid-record' | 'health'")).toBe(true);
    expect(supervisor.includes('readiness_elapsed_s?: number')).toBe(true);
    expect(supervisor.includes('info.supervisor_phase = phase;')).toBe(true);
    expect(supervisor.includes('info.readiness_elapsed_s =')).toBe(true);
  });
});
