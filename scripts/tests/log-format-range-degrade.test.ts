/**
 * 卡 `timeline-range-coverage-gap` · **A4 取证格式**回归断言。
 *
 * 判别力：修前 `session_id` 走 `inferKind()`（`*_id ⇒ 'id'`）⇒ 被 `renderId()` 压成
 * `头4…尾6`（`log-format.ts:601-604`、`ID_HEAD=4/ID_TAIL=6`），`grep` 出来的行无法定位到
 * 具体会话；本测试直接对渲染结果断言**36 字符完整 id 出现且无省略号**。
 * 反向断言：**其它**事件的 id 仍然短化（证明没有把整层短化关掉）。
 */
import { describe, expect, test } from 'bun:test';
import { EVENT_FIELDS, formatEventLine } from '../../packages/core/src/log-format';

const SESSION_ID = '27a6b4c1-5f3d-4a2b-9c8e-1b2f3a4b5c6d'; // 36 字符
const OTHER_ID = 'connection-8c1f0e2d-4a3b-4c5d-8e9f-0a1b2c3d4e5f';

describe('A4 静态防线：字段表里 session_id 的 kind 必须是 id_full', () => {
  test('防止未来把它改回 id（改回 ⇒ 渲染又被短化，取证不可复验）', () => {
    const specs = EVENT_FIELDS['timeline range read degraded'] ?? [];
    const spec = specs.find((row) => row.key === 'session_id');
    expect(spec?.kind).toBe('id_full');
    // 反向：别的 id 字段不许跟着变成 id_full（白名单只有这一条）。
    const shortable = Object.entries(EVENT_FIELDS)
      .filter(([event]) => event !== 'timeline range read degraded')
      .flatMap(([, rows]) => rows)
      .filter((row) => row.key === 'session_id' && row.kind === 'id_full');
    expect(shortable).toHaveLength(0);
  });
});

describe('A4 范围读降级行必须含完整 session_id', () => {
  test('渲染后可 grep 到 36 字符 id，且不出现省略号', () => {
    const line = formatEventLine('timeline range read degraded', {
      session_id: SESSION_ID,
      since_seq: 43320,
      limit: 1000,
      reason: 'coverage_gap',
      probe_bytes: 420_249,
      line_bytes_max: 66382,
      wal_bytes: 4_509_286,
      block_count: 23,
      names_empty: false,
      error:
        'timeline_range_undecidable: coverage_gap: seq 44241 在窗口 (43320, 44322] 内既无记录也未声明为洞',
    });
    expect(line).toContain('session_id=27a6b4c1-5f3d-4a2b-9c8e-1b2f3a4b5c6d');
    expect(line.includes('…')).toBe(false);
    // grep 式断言：生产上就是这么复查的
    expect(new RegExp(`session_id=${SESSION_ID}`).test(line)).toBe(true);
    console.log('A4_LINE', line);
  });

  test('反向：其它事件的 id 仍然短化（没有关掉整层短化）', () => {
    const line = formatEventLine('gateway.ws.closed', {
      conn_id: OTHER_ID,
      code: 1000,
    });
    expect(line.includes('…')).toBe(true);
    expect(line).not.toContain(OTHER_ID);
  });
});
