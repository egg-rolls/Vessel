/**
 * 组 2「相邻字段顶替」三条（architect 口径）。
 *
 * 顶替＝A 字段的值被 B 字段的值填上（例：`tool_calls` 拿了 `iterations`）。
 * 这类缺陷用「字符串包含」断言抓不到——`includes('1')` 会命中 `10`，`includes('3')`
 * 会命中 `13`。所以本文件所有断言**一律按 key 取值**（`Object.hasOwn` ＋ `===`），
 * 并且刻意构造**两个候选值互不相等**的输入：值相同时，顶替与否结果一致，永远测不出来。
 *
 * 覆盖：
 *   1. 正交输入 `tool_calls=3, iterations=1` ⇒ 各落各位、不互相顶替。
 *   2. 一个 absent、一个有值 ⇒ 有值者不缺省、缺省者**不出现**（且不落成 null 以外的值）。
 *   3. 相邻字段对：`total_tokens` ⊄ `input_tokens`／`cache_read` ⊄ `cache_creation`／
 *      `tool_calls` ⊄ `tool_calls_count`（含 `10` vs `1` 的子串陷阱用例）。
 *
 * @module scripts/tests/usage-log-adjacent-fields.test
 */

import { describe, expect, test } from 'bun:test';
import { hasKey, openHarness, runCycle, valueAtKey } from './usage-log-test-helpers';

const USAGE = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 };

describe('1) 正交输入：两个候选值必须不同，否则永远测不出顶替', () => {
  test('tool_calls=3 / iterations=1 ⇒ tool_calls 落 3，且 iterations 不出现', async () => {
    const h = await openHarness();
    try {
      const row = await runCycle(h, {
        run_id: 'adj-1',
        model: 'minimax/MiniMax-M4',
        usage: USAGE,
        // 两值刻意不同：3 ≠ 1。若实现拿 iterations 顶替，取值会变成 1。
        extra: { tool_calls: 3, iterations: 1 },
      });
      expect(valueAtKey(row, 'tool_calls')).toBe(3);
      expect(valueAtKey(row, 'tool_calls')).not.toBe(1);
      expect(hasKey(row, 'iterations')).toBe(false);
    } finally {
      await h.close();
    }
  });

  test('子串陷阱：tool_calls=10 而 iterations=1 ⇒ 必须是 10（includes("1") 会假绿）', async () => {
    const h = await openHarness();
    try {
      const row = await runCycle(h, {
        run_id: 'adj-10',
        model: 'minimax/MiniMax-M4',
        usage: USAGE,
        extra: { tool_calls: 10, iterations: 1 },
      });
      expect(valueAtKey(row, 'tool_calls')).toBe(10);
      expect(String(valueAtKey(row, 'tool_calls'))).not.toBe('1');
      // 陷阱自证（这不是断言产品行为，是断言**这种断言方式不可靠**）：
      // `"tool_calls":1` 是 `"tool_calls":10` 的前缀，子串检查对两者都返回 true——
      // 换句话说，用 includes 写这条测试，即使实现退化成 1 也照样绿。故本文件一律按 key。
      const json = JSON.stringify(row);
      expect(json.includes('"tool_calls":10')).toBe(true);
      expect(json.includes('"tool_calls":1')).toBe(true); // ← 假阳性来源本身
    } finally {
      await h.close();
    }
  });
});

describe('2) 一个 absent、一个有值：不缺省、不凭空出现', () => {
  test('只有 iterations=1 ⇒ tool_calls=null（不拿 1 顶上），且 iterations 键不存在', async () => {
    const h = await openHarness();
    try {
      const row = await runCycle(h, {
        run_id: 'adj-2',
        model: 'minimax/MiniMax-M4',
        usage: USAGE,
        extra: { iterations: 1 },
      });
      expect(hasKey(row, 'tool_calls')).toBe(true); // 字段位在（schema 固定）
      expect(valueAtKey(row, 'tool_calls')).toBeNull(); // 但值缺省＝null
      expect(valueAtKey(row, 'tool_calls')).not.toBe(1);
      expect(hasKey(row, 'iterations')).toBe(false);
    } finally {
      await h.close();
    }
  });

  test('只有 tool_calls=3 ⇒ 落 3，不因缺 iterations 而被缺省掉', async () => {
    const h = await openHarness();
    try {
      const row = await runCycle(h, {
        run_id: 'adj-3',
        model: 'minimax/MiniMax-M4',
        usage: USAGE,
        extra: { tool_calls: 3 },
      });
      expect(valueAtKey(row, 'tool_calls')).toBe(3);
      expect(hasKey(row, 'iterations')).toBe(false);
    } finally {
      await h.close();
    }
  });

  test('finish_reason absent ⇒ null；显式 stop ⇒ stop（两态互不污染）', async () => {
    const h = await openHarness();
    try {
      const absent = await runCycle(h, {
        run_id: 'adj-fr-absent',
        model: 'minimax/MiniMax-M4',
        usage: USAGE,
      });
      expect(valueAtKey(absent, 'finish_reason')).toBeNull();

      const given = await runCycle(h, {
        run_id: 'adj-fr-given',
        model: 'minimax/MiniMax-M4',
        usage: USAGE,
        extra: { finish_reason: 'stop' },
      });
      expect(valueAtKey(given, 'finish_reason')).toBe('stop');
      expect(valueAtKey(given, 'finish_reason')).not.toBeNull();
    } finally {
      await h.close();
    }
  });
});

describe('3) 相邻字段对：不得互相顶替', () => {
  test('只有 total_tokens=999 ⇒ input/output 恒 null（total 不顶上）', async () => {
    const h = await openHarness();
    try {
      const row = await runCycle(h, {
        run_id: 'adj-total',
        model: 'minimax/MiniMax-M4',
        usage: { total_tokens: 999 },
      });
      expect(valueAtKey(row, 'total_tokens')).toBe(999);
      expect(valueAtKey(row, 'input_tokens')).toBeNull();
      expect(valueAtKey(row, 'output_tokens')).toBeNull();
      expect(valueAtKey(row, 'input_tokens')).not.toBe(999);
      // 两数不齐 ⇒ 不计价（禁把缺失侧当 0）
      expect(valueAtKey(row, 'pricing')).toBe('unknown');
      expect(valueAtKey(row, 'cost_estimate')).toBeNull();
    } finally {
      await h.close();
    }
  });

  test('cache read=111 / creation=222（不同值）⇒ 不被交换', async () => {
    const h = await openHarness();
    try {
      const row = await runCycle(h, {
        run_id: 'adj-cache',
        model: 'minimax/MiniMax-M4',
        usage: {
          prompt_tokens: 500,
          completion_tokens: 1,
          total_tokens: 501,
          cache_read_input_tokens: 111,
          cache_creation_input_tokens: 222,
        },
      });
      const hits = valueAtKey(row, 'cache_hits') as { read?: number; creation?: number } | null;
      expect(hits?.read).toBe(111);
      expect(hits?.creation).toBe(222);
      expect(hits?.read).not.toBe(222); // 交换即被抓
      expect(hits?.creation).not.toBe(111);
    } finally {
      await h.close();
    }
  });

  test('tool_calls 与 tool_calls_count 同时给（3 与 4）⇒ 取 tool_calls=3，不求和/不取末值', async () => {
    const h = await openHarness();
    try {
      const row = await runCycle(h, {
        run_id: 'adj-count',
        model: 'minimax/MiniMax-M4',
        usage: USAGE,
        extra: { tool_calls: 3, tool_calls_count: 4 },
      });
      expect(valueAtKey(row, 'tool_calls')).toBe(3);
      expect(valueAtKey(row, 'tool_calls')).not.toBe(4);
      expect(valueAtKey(row, 'tool_calls')).not.toBe(7); // 求和即被抓
      expect(hasKey(row, 'tool_calls_count')).toBe(false);
    } finally {
      await h.close();
    }
  });
});
