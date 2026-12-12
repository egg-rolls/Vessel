/**
 * q-eval-harness-v1 · **step 1 `record` 的仓内测试（E1 录制可复现）**
 *
 * 覆盖：
 * - **E1a** 同一输入连续构造两次 ⇒ `decisions[]`／`state[]`／`messages[]` 与配置 hash **逐项相等**
 *   （`env.recorded_at` 例外，比较时被排除）。
 * - **E1b** 配置脱敏：敏感键值落 `<redacted>`、`env.redactions` 记键路径、hash 稳定（不泄密）。
 * - **E1c** 入库的真 fixture（`scripts/tests/fixtures/w4-run-normal/fixture.json`）可读、字段自洽、
 *   `state[]`／`decisions[]` 升序（replay 的前提）。
 */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import {
  buildFixture,
  comparablePart,
  type RecordInput,
  readFixture,
  redactConfig,
  stableStringify,
} from '../eval/fixture';

const SESSION = 'sess-eval-1';
const input = (over: Partial<RecordInput> = {}): RecordInput => ({
  name: 'eval-fixture-1',
  sessionStatus: {
    session_id: SESSION,
    state: 'completed',
    run: {
      run_id: 'run-eval-1',
      status: 'completed',
      started_at: 1_000,
      completed_at: 2_500,
    },
    messages: [
      { role: 'user', text: '把 card-1 收一下' },
      {
        role: 'assistant',
        text: '好的',
        tool_calls: [
          { name: 'bash', input: { command: 'ls tasks' }, result: { ok: true, lines: 3 } },
        ],
      },
    ],
  },
  wakeEvents: {
    events: [
      {
        ts: 3_000,
        event: 'wake_delivered',
        kind: 'wake',
        outcome: 'woken',
        id: 'card-1',
        target: SESSION,
        message_id: 'm-1',
      },
      { ts: 1_500, event: 'wake_state_unknown', target: SESSION, reason: 'raw=paused' } as never,
    ],
  },
  config: {
    state_dir: '/tmp/x',
    cooldown_ms: 300_000,
    api_token: 'sk-should-not-leak',
    nested: { password: 'p', keep: 1 },
  },
  env: { boot_commit: 'deadbeef', node_version: 'v-test', tz: 'UTC' },
  now: 10_000,
  ...over,
});

describe('E1 录制可复现（record）', () => {
  test('E1a：同一输入两次 ⇒ decisions/state/messages 与 config hash 逐项相等（recorded_at 除外）', () => {
    const a = buildFixture(input());
    const b = buildFixture(input({ now: 99_999 })); // 只有录制时刻不同
    expect(comparablePart(a)).toBe(comparablePart(b));
    // 逐项显式断言（不只看整串）：排序稳定、内容相等
    expect(a.decisions).toEqual(b.decisions);
    expect(a.state).toEqual(b.state);
    expect(a.messages).toEqual(b.messages);
    expect(a.config.hash).toBe(b.config.hash);
    // 排序：decisions/state 升序（replay 的前提）
    expect(a.decisions.map((d) => d.ts)).toEqual([1_500, 3_000]);
    expect(a.state.map((s) => s.ts)).toEqual([1_000, 2_500]);
    // run 结束时刻来自会话原文 `completed_at` → fixture 的 `ended_at`
    expect(a.run.ended_at).toBe(2_500);
    expect(a.run.started_at).toBe(1_000);
  });

  test('E1b：配置脱敏——敏感键落 <redacted>、redactions 记键路径、hash 稳定且不含明文', () => {
    const f = buildFixture(input());
    const redactedJson = JSON.stringify(f.config.redacted);
    expect(redactedJson).not.toContain('sk-should-not-leak');
    expect(redactedJson).not.toContain('"p"');
    expect(f.config.redacted.api_token).toBe('<redacted>');
    expect(f.env.redactions).toContain('api_token');
    expect(f.env.redactions).toContain('nested.password');
    // hash 对同配置稳定、对改动敏感
    const again = buildFixture(input());
    expect(again.config.hash).toBe(f.config.hash);
    const changed = buildFixture(input({ config: { ...input().config, cooldown_ms: 1 } }));
    expect(changed.config.hash).not.toBe(f.config.hash);
    // 脱敏函数本身：键路径排序稳定
    expect(redactConfig({ b: { token: 'x' }, a: { secret: 'y' } }).keys).toEqual([
      'a.secret',
      'b.token',
    ]);
  });

  test('E1c：入库的真 fixture 可读且自洽（state/decisions 升序、run 字段齐）', () => {
    const file = join(import.meta.dir, 'fixtures', 'w4-run-normal', 'fixture.json');
    const f = readFixture(file);
    expect(f.version).toBe(1);
    expect(f.run.session_id.length).toBeGreaterThan(0);
    expect(f.run.run_id.length).toBeGreaterThan(0);
    expect(typeof f.run.started_at).toBe('number');
    expect(f.state.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < f.state.length; i += 1)
      expect(f.state[i]!.ts).toBeGreaterThanOrEqual(f.state[i - 1]!.ts);
    for (let i = 1; i < f.decisions.length; i += 1) {
      expect(f.decisions[i]!.ts).toBeGreaterThanOrEqual(f.decisions[i - 1]!.ts);
    }
    expect(typeof f.config.hash).toBe('string');
    expect(f.config.hash.length).toBe(64);
    expect(stableStringify({ b: 1, a: 2 })).toBe(stableStringify({ a: 2, b: 1 })); // 规范化稳定
  });
});
