/**
 * 回归测试：provider 超时**双层语义**（用户裁 2026-12-09 根治 120s 硬切）。
 * 改坏即红：把「按 chunk 重置」删掉 ⇒ 长流用例红；把总时限删掉 ⇒ 挂死用例红。
 */
import { describe, expect, it } from 'bun:test';
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  ProviderTimeoutError,
  resolveTimeoutMs,
  withTimeout,
} from '../../plugins/provider/openai/src/timeout';

const okResponse = { content: 'ok' } as never;

function streamingProvider(chunkEveryMs: number, chunks: number) {
  return {
    chat: async (req: { on_chunk?: (c: unknown) => void }) => {
      for (let i = 0; i < chunks; i += 1) {
        await new Promise((r) => setTimeout(r, chunkEveryMs));
        req.on_chunk?.({ delta: 'x' });
      }
      return okResponse;
    },
  } as never;
}

describe('withTimeout · 空闲按 chunk 重置', () => {
  it('长流（总时长 > 空闲阈值）只要持续有 chunk 就通过', async () => {
    const wrapped = withTimeout(streamingProvider(20, 12), 5000, 60);
    const res = await wrapped.chat({ on_chunk: () => {} } as never);
    expect(res).toBe(okResponse);
  });

  it('无 chunk 的空闲 ⇒ idle 超时（phase=idle）', async () => {
    const silent = { chat: () => new Promise(() => {}) } as never;
    const wrapped = withTimeout(silent, 5000, 40);
    await expect(wrapped.chat({} as never)).rejects.toBeInstanceOf(ProviderTimeoutError);
    try {
      await wrapped.chat({} as never);
    } catch (e) {
      expect((e as ProviderTimeoutError).phase).toBe('idle');
    }
  });

  it('持续有 chunk 但超过总时限 ⇒ total 超时（防真挂死）', async () => {
    const wrapped = withTimeout(streamingProvider(10, 1000), 80, 500);
    try {
      await wrapped.chat({ on_chunk: () => {} } as never);
      throw new Error('should have timed out');
    } catch (e) {
      expect((e as ProviderTimeoutError).phase).toBe('total');
    }
  });
});

describe('resolveTimeoutMs · 缺省与关闭', () => {
  it('缺省总时限已放宽（不再是 120s）', () => {
    expect(DEFAULT_TIMEOUT_MS).toBeGreaterThan(120_000);
    expect(DEFAULT_IDLE_TIMEOUT_MS).toBe(120_000);
    expect(resolveTimeoutMs(undefined)).toBe(DEFAULT_TIMEOUT_MS);
  });
  it('非法值回落缺省；<=0 关闭', () => {
    expect(resolveTimeoutMs('abc')).toBe(DEFAULT_TIMEOUT_MS);
    expect(resolveTimeoutMs(Number.NaN)).toBe(DEFAULT_TIMEOUT_MS);
    expect(resolveTimeoutMs(0)).toBe(0);
    expect(resolveTimeoutMs(-1)).toBe(0);
  });
});
