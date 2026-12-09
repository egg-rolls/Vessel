/**
 * 回归测试：provider 配置键族补齐（q-provider-idle-timeout-forwarding·main 裁 P1 本周内·修序 b→a）。
 * gap b：idleTimeoutMs 注册（ProviderConfig 字段＋unknown-keys 已知键＋core wiring 转发 idle_timeout_ms）
 *        ⇒ 用户设 provider.idle_timeout_ms 不再被 loader fail-loud 拒（能力缺失补齐·非 startup-block）。
 * gap a：readBareTotalTimeoutMs 读 camel timeoutMs（loader 归一后权威键）＋snake 兜底⇒裸 fallback 总时限配置可达。
 * 行为级（idle:0 静默流不切／3000 则 3s 切·真流）归 canary S6；本回归认键注册＋解析＋转发源码锁。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  findUnknownKeys,
  KNOWN_BLOCK_KEYS,
} from '../../packages/config/src/validator/unknown-keys';
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  resolveTimeoutMs,
} from '../../plugins/provider/openai/src/timeout';

const wiringSource = readFileSync(
  join(import.meta.dir, '../../src/runtime/model-registry-wiring.ts'),
  'utf8',
);
const modelsTypes = readFileSync(
  join(import.meta.dir, '../../packages/config/src/types/models.ts'),
  'utf8',
);
const pluginIndex = readFileSync(
  join(import.meta.dir, '../../plugins/provider/openai/src/index.ts'),
  'utf8',
);

describe('gap b · idleTimeoutMs 键注册（不再 fail-loud 拒）', () => {
  it('KNOWN_BLOCK_KEYS.provider 含 idleTimeoutMs', () => {
    expect(KNOWN_BLOCK_KEYS.provider).toContain('idleTimeoutMs');
    expect(KNOWN_BLOCK_KEYS.provider).toContain('timeoutMs'); // 既有键不变
  });
  it('provider 配置带 idleTimeoutMs ⇒ findUnknownKeys 无未知键（不阻断启动）', () => {
    const provider = { name: 'openai', timeoutMs: 10000, idleTimeoutMs: 0 };
    expect(findUnknownKeys(provider, [...(KNOWN_BLOCK_KEYS.provider ?? [])])).toEqual([]);
  });
  it('idleTimeoutMs:3000 同样无未知键', () => {
    const provider = { name: 'openai', idleTimeoutMs: 3000 };
    expect(findUnknownKeys(provider, [...(KNOWN_BLOCK_KEYS.provider ?? [])])).toEqual([]);
  });
  it('ProviderConfig 类型含 idleTimeoutMs?: number', () => {
    expect(modelsTypes.includes('idleTimeoutMs?: number;')).toBe(true);
  });
  it('core wiring buildInstance params 转发 idle_timeout_ms（源 config.provider?.idleTimeoutMs）', () => {
    expect(wiringSource.includes('idle_timeout_ms: config.provider?.idleTimeoutMs')).toBe(true);
  });
  it('插件读 idle_timeout_ms ?? idleTimeoutMs（转发即生效·既有逻辑不变）', () => {
    expect(pluginIndex.includes('config.idle_timeout_ms ?? config.idleTimeoutMs')).toBe(true);
  });
});

describe('idle 解析口径（resolveTimeoutMs·转发后插件用）', () => {
  it('idle_timeout_ms:0 ⇒ 0（关闭空闲超时·静默流不被 120s 切）', () => {
    expect(resolveTimeoutMs(0, DEFAULT_IDLE_TIMEOUT_MS)).toBe(0);
  });
  it('idle_timeout_ms:3000 ⇒ 3000（3s 切）', () => {
    expect(resolveTimeoutMs(3000, DEFAULT_IDLE_TIMEOUT_MS)).toBe(3000);
  });
  it('缺省 undefined ⇒ DEFAULT_IDLE_TIMEOUT_MS=120s（根治缺省不变）', () => {
    expect(resolveTimeoutMs(undefined, DEFAULT_IDLE_TIMEOUT_MS)).toBe(120_000);
    expect(DEFAULT_IDLE_TIMEOUT_MS).toBe(120_000);
  });
  it('非法（NaN/字符串）⇒ 缺省 120s（不冒充）', () => {
    expect(resolveTimeoutMs(Number.NaN, DEFAULT_IDLE_TIMEOUT_MS)).toBe(120_000);
    expect(resolveTimeoutMs('3000', DEFAULT_IDLE_TIMEOUT_MS)).toBe(120_000);
  });
});

describe('gap a · readBareTotalTimeoutMs 读 camel timeoutMs（键方言修）', () => {
  it('读 provider?.timeoutMs（camel 权威）＋snake timeout_ms 兜底兼容', () => {
    expect(wiringSource.includes('provider?.timeoutMs ?? provider?.timeout_ms')).toBe(true);
  });
  it('不再单读 snake timeout_ms（旧 inert 根因已除）', () => {
    // 旧码 `?.timeout_ms;` 单读 snake 已替换为 camel 优先＋snake 兜底。
    expect(wiringSource.includes('const raw = provider?.timeoutMs ?? provider?.timeout_ms;')).toBe(
      true,
    );
  });
  it('裸 fallback 总时限缺省 30min 兜底保留（不永久挂）', () => {
    expect(wiringSource.includes('return 1_800_000;')).toBe(true);
  });
  it('总时限解析：timeoutMs:3000 ⇒ 3000（3s 切）／0 ⇒ 0（关闭）／缺省 ⇒ 30min', () => {
    expect(resolveTimeoutMs(3000, 1_800_000)).toBe(3000);
    expect(resolveTimeoutMs(0, 1_800_000)).toBe(0);
    expect(resolveTimeoutMs(undefined, 1_800_000)).toBe(1_800_000);
  });
});
