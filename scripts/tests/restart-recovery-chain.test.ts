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
