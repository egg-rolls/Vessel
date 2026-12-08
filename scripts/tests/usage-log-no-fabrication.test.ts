/**
 * 组 1「编造字段」三条互补断言（architect 口径·单条都不够）。
 *
 * (a) 每行 JSON **key 集合与字段清单全等**（多/少都 FAIL）——防"多写一个字段"。
 * (b) 清单每个字段**回读 payload 源码的指定行**，断言字段名字面量出现在那里
 *     ——防"把编造字段同时补进清单"这种绕过 (a) 的手法。
 * (c) `finish_reason` 值域：**从源端类型解析**枚举，写出值必须 ∈ 枚举 或 显式 null
 *     ——防"编造一个枚举外的完成原因"。
 *
 * 三条缺一不可：(a) 管形状、(b) 管来源、(c) 管取值。
 *
 * @module scripts/tests/usage-log-no-fabrication.test
 */

import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ALL_FIELDS,
  BASE_FIELDS,
  CONDITIONAL_FIELDS,
  FINISH_REASON_SOURCE,
  type FieldSpec,
  PAYLOAD_SOURCE,
} from './usage-log-field-manifest';
import { openBare, openHarness, readRows, runCycle } from './usage-log-test-helpers';

const ROOT = join(import.meta.dir, '..', '..');

const keysOf = (specs: readonly FieldSpec[]): string[] => specs.map((s) => s.key).sort();

async function readSourceLines(relative: string): Promise<string[]> {
  return (await readFile(join(ROOT, relative), 'utf8')).split('\n');
}

/** 断言两个集合全等并给出人类可读的差集（缺/多分别列出）。 */
function expectSameKeySet(actual: string[], expected: string[], label: string): void {
  const missing = expected.filter((k) => !actual.includes(k));
  const extra = actual.filter((k) => !expected.includes(k));
  expect({ label, missing, extra }).toEqual({ label, missing: [], extra: [] });
  expect(actual).toEqual(expected);
}

describe('(a) 行 key 集合与字段清单全等', () => {
  test('run 行（单模型）＝ BASE 清单', async () => {
    const h = await openHarness();
    try {
      const row = await runCycle(h, {
        run_id: 'a-run',
        model: 'minimax/MiniMax-M4',
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      });
      expectSameKeySet(Object.keys(row).sort(), keysOf(BASE_FIELDS), 'run');
    } finally {
      await h.close();
    }
  });

  test('run 行（多模型）＝ BASE ＋ models/model_mixed', async () => {
    const h = await openHarness();
    try {
      const sessionId = 's-mixed';
      h.events.publish({
        type: 'run.started',
        run_id: 'a-mixed',
        data: { run_id: 'a-mixed', session_id: sessionId },
        ts: Date.now(),
      });
      for (const model of ['minimax/MiniMax-M4', 'dashscope/qwen4-max']) {
        h.events.publish({
          type: 'llm.request',
          run_id: 'a-mixed',
          data: { run_id: 'a-mixed', session_id: sessionId, model },
          ts: Date.now(),
        });
      }
      h.events.publish({
        type: 'run.completed',
        run_id: 'a-mixed',
        data: { run_id: 'a-mixed', session_id: sessionId },
        ts: Date.now(),
      });
      await h.usage.flush();
      const row = (await readRows(h.dir)).find((r) => r.run_id === 'a-mixed');
      expect(row).toBeDefined();
      const expected = [...keysOf(BASE_FIELDS), 'model_mixed', 'models'].sort();
      expectSameKeySet(Object.keys(row ?? {}).sort(), expected, 'run-mixed');
    } finally {
      await h.close();
    }
  });

  test('compaction 行＝ BASE ＋ chunk_index/chunk_total/chunk_phase（且**无** models）', async () => {
    const b = await openBare();
    try {
      b.hooks.noteCompaction({
        session_id: 's-c',
        model: 'minimax/MiniMax-M4',
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      });
      await b.writer.flush();
      const [row] = await readRows(b.dir);
      expect(row).toBeDefined();
      const expected = [...keysOf(BASE_FIELDS), 'chunk_index', 'chunk_phase', 'chunk_total'].sort();
      expectSameKeySet(Object.keys(row ?? {}).sort(), expected, 'compaction');
      expect(Object.hasOwn(row ?? {}, 'models')).toBe(false);
    } finally {
      await b.close();
    }
  });

  test('title 行＝ BASE 清单（无 chunk_*／无 models）', async () => {
    const b = await openBare();
    try {
      b.hooks.noteTitle({
        session_id: 's-t',
        model: 'minimax/MiniMax-M4',
        usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
        finish_reason: 'stop',
      });
      await b.writer.flush();
      const [row] = await readRows(b.dir);
      expect(row).toBeDefined();
      expectSameKeySet(Object.keys(row ?? {}).sort(), keysOf(BASE_FIELDS), 'title');
    } finally {
      await b.close();
    }
  });
});

describe('(b) 每个字段名都出现在 payload 源码的指定行', () => {
  test(`清单共 ${ALL_FIELDS.length} 个字段，行号可用且逐行命中字面量`, async () => {
    const lines = await readSourceLines(PAYLOAD_SOURCE);
    const maxLine = Math.max(...ALL_FIELDS.map((f) => f.line));
    // 行号超出文件 ⇒ 清单已过期（防止"改了 payload 但没同步清单"后测试仍绿）
    expect(lines.length).toBeGreaterThanOrEqual(maxLine);

    const misses: Array<{ key: string; line: number; text: string }> = [];
    const blank: number[] = [];
    for (const field of ALL_FIELDS) {
      const text = lines[field.line - 1] ?? '';
      if (text.trim() === '') blank.push(field.line);
      if (!text.includes(field.key))
        misses.push({ key: field.key, line: field.line, text: text.trim() });
    }
    expect(blank).toEqual([]);
    expect(misses).toEqual([]);
  });

  test('清单覆盖运行时实际出现的全部键（多出来的键也会被抓）', async () => {
    const h = await openHarness();
    try {
      const row = await runCycle(h, {
        run_id: 'b-run',
        model: 'minimax/MiniMax-M4',
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
      const manifest = new Set(ALL_FIELDS.map((f) => f.key));
      const unknown = Object.keys(row).filter((k) => !manifest.has(k));
      expect(unknown).toEqual([]);
    } finally {
      await h.close();
    }
  });

  test('条件字段在清单里但**不是** BASE（防"顺手当常驻字段"）', () => {
    const base = new Set(BASE_FIELDS.map((f) => f.key));
    for (const field of CONDITIONAL_FIELDS) expect(base.has(field.key)).toBe(false);
  });
});

describe('(c) finish_reason 值域＝源端枚举 ∪ null', () => {
  /** 从 `provider.ts` 的 `export type FinishReason = ...` 解析字面量集合。 */
  async function parseFinishReasonEnum(): Promise<string[]> {
    const lines = await readSourceLines(FINISH_REASON_SOURCE);
    const decl = lines.find((l) => l.includes('export type FinishReason'));
    expect(decl).toBeDefined();
    const quoted = [...(decl ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1] ?? '');
    return [...new Set(quoted)].sort();
  }

  test('枚举可解析且非空（防空集合导致"永不失败"的假绿）', async () => {
    const allowed = await parseFinishReasonEnum();
    expect(allowed.length).toBeGreaterThan(0);
    expect(allowed).toContain('stop');
  });

  test('run 行：缺失 ⇒ null；显式给值 ⇒ 原样且在枚举内', async () => {
    const allowed = new Set(await parseFinishReasonEnum());
    const h = await openHarness();
    try {
      const absent = await runCycle(h, {
        run_id: 'c-absent',
        model: 'minimax/MiniMax-M4',
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
      expect(absent.finish_reason).toBeNull();

      const given = await runCycle(h, {
        run_id: 'c-length',
        model: 'minimax/MiniMax-M4',
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        extra: { finish_reason: 'length' },
      });
      expect(given.finish_reason).toBe('length');
      expect(allowed.has(String(given.finish_reason))).toBe(true);
    } finally {
      await h.close();
    }
  });

  test('所有落盘行的非 null finish_reason 都在枚举内', async () => {
    const allowed = new Set(await parseFinishReasonEnum());
    const h = await openHarness();
    try {
      // 混合形态：run（缺失）／run（给值）／title（真实响应值）／compaction（缺省）
      await runCycle(h, {
        run_id: 'c-mix-1',
        model: 'minimax/MiniMax-M4',
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
      await runCycle(h, {
        run_id: 'c-mix-2',
        model: 'minimax/MiniMax-M4',
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        extra: { finish_reason: 'tool_calls' },
      });
      h.usage.hooks.noteTitle({
        session_id: 's-c',
        model: 'minimax/MiniMax-M4',
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
        finish_reason: 'stop',
      });
      h.usage.hooks.noteCompaction({
        session_id: 's-c',
        model: 'minimax/MiniMax-M4',
        usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
      });
      await h.usage.flush();

      const rows = await readRows(h.dir);
      expect(rows.length).toBe(4);
      const bad = rows
        .map((r) => r.finish_reason)
        .filter((v) => v !== null && v !== undefined && !allowed.has(String(v)));
      expect(bad).toEqual([]);
      // 显式不出现"测到了 unknown"这种兜底串
      expect(rows.some((r) => r.finish_reason === 'unknown')).toBe(false);
    } finally {
      await h.close();
    }
  });
});
