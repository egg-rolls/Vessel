/**
 * P0 `p0-multi-body-rotate-guard` · **A5 两源对平**（`body_history` × `sessions.list`）判据测试。
 *
 * 事故形状（用户报障 2026-12-13，PM 取证）：
 * - `epoch 54` created `…:46.600Z` / retired `…:08.605Z`；`epoch 55` created `…:47.421Z`
 *   ⇒ **55 在 54 退休前 21s 已建**（两具同时活着）；
 * - epoch 序列 `…50, 51, 54, 55`（52/53 缺失）⇒ 有「建了没落 history」的中间态。
 *
 * 本文件锁死「对平脚本能把这三种事实判出来」：并存（正 overlap）、epoch 缺口、单侧条目；
 * 并给一条干净数据（零重叠、连续 epoch）证明不误报。
 *
 * @module scripts/tests/p0-body-parity.test
 */
import { describe, expect, it } from 'bun:test';
import {
  buildParityReport,
  hardMismatches,
  historyRows,
  sessionRows,
} from '../../scripts/body-parity';

const T = (iso: string): number => Date.parse(iso);

function agentsFixture(): unknown {
  return {
    members: [
      {
        id: 'main',
        bodies: [{ session_id: 's-55', epoch: 55, started_at: T('2026-12-13T06:29:47.421Z') }],
        body_history: [
          {
            session_id: 's-50',
            epoch: 50,
            started_at: T('2026-12-13T05:00:00.000Z'),
            retired_at: T('2026-12-13T05:10:00.000Z'),
          },
          {
            session_id: 's-51',
            epoch: 51,
            started_at: T('2026-12-13T05:10:05.000Z'),
            retired_at: T('2026-12-13T06:29:46.000Z'),
          },
          // 52/53 缺失（建了没落 history）
          {
            session_id: 's-54',
            epoch: 54,
            started_at: T('2026-12-13T06:29:46.600Z'),
            retired_at: T('2026-12-13T06:30:08.605Z'),
          },
        ],
      },
    ],
  };
}

function sessionsFixture(): unknown {
  return {
    sessions: [
      { session_id: 's-50', agent_id: 'main', created_at: T('2026-12-13T05:00:00.000Z') },
      { session_id: 's-51', agent_id: 'main', created_at: T('2026-12-13T05:10:05.000Z') },
      { session_id: 's-54', agent_id: 'main', created_at: T('2026-12-13T06:29:46.600Z') },
      { session_id: 's-55', agent_id: 'main', created_at: T('2026-12-13T06:29:47.421Z') },
      // sessions 侧还有一具 history 里没有的（另一种不一致）
      { session_id: 's-99', agent_id: 'main', created_at: T('2026-12-13T06:31:00.000Z') },
    ],
  };
}

describe('A5 两源对平（body_history × sessions.list）', () => {
  it('事故数据：判出并存（+21s 重叠）、epoch 缺口 52/53、单侧条目', () => {
    const report = buildParityReport(historyRows(agentsFixture()), sessionRows(sessionsFixture()));
    const problems = hardMismatches(report);
    // 并存：54 退休(…08.605) 晚于 55 创建(…47.421) ⇒ overlap_ms > 0
    const overlap = report.overlaps.find((row) => row.from_epoch === 54 && row.to_epoch === 55);
    expect(overlap?.overlap_ms).toBe(T('2026-12-13T06:30:08.605Z') - T('2026-12-13T06:29:47.421Z'));
    expect(overlap?.overlap_ms).toBeGreaterThan(20_000);
    // 缺口：52/53（以及 0..49 那些从未存在的低 epoch —— 只看 >=50 这段业务相关区间）
    const gap = report.epoch_gaps.find((row) => row.member_id === 'main');
    expect(gap?.missing).toContain(52);
    expect(gap?.missing).toContain(53);
    // 单侧：s-99 只在 sessions（不是硬差异），history 侧没有单侧缺失
    expect(report.rows.some((row) => row.verdict === 'sessions_only')).toBe(true);
    expect(report.rows.filter((row) => row.verdict === 'history_only')).toHaveLength(0);
    // 硬差异必须有内容（口径：并存 + 缺口）
    expect(problems.some((line) => line.startsWith('coexist'))).toBe(true);
    expect(problems.some((line) => line.startsWith('epoch_gap'))).toBe(true);
  });

  it('干净数据：连续 epoch、无重叠 ⇒ 零硬差异（不误报）', () => {
    const clean = {
      members: [
        {
          id: 'm',
          bodies: [{ session_id: 'b3', epoch: 3, started_at: T('2026-12-13T03:00:00.000Z') }],
          body_history: [
            {
              session_id: 'b1',
              epoch: 1,
              started_at: T('2026-12-13T01:00:00.000Z'),
              retired_at: T('2026-12-13T02:00:00.000Z'),
            },
            {
              session_id: 'b2',
              epoch: 2,
              started_at: T('2026-12-13T02:00:01.000Z'),
              retired_at: T('2026-12-13T02:59:59.000Z'),
            },
          ],
        },
      ],
    };
    const sessions = {
      sessions: [
        { session_id: 'b1', agent_id: 'm' },
        { session_id: 'b2', agent_id: 'm' },
        { session_id: 'b3', agent_id: 'm' },
      ],
    };
    const report = buildParityReport(historyRows(clean), sessionRows(sessions));
    expect(report.epoch_gaps).toEqual([]);
    expect(hardMismatches(report)).toEqual([]);
    expect(report.overlaps.every((row) => row.overlap_ms <= 0)).toBe(true);
  });

  it('history 有、sessions 没有 ⇒ 硬差异（history_only 必须报）', () => {
    const agents = {
      members: [
        {
          id: 'm2',
          bodies: [],
          body_history: [
            {
              session_id: 'ghost',
              epoch: 1,
              started_at: T('2026-12-13T01:00:00.000Z'),
              retired_at: T('2026-12-13T02:00:00.000Z'),
            },
          ],
        },
      ],
    };
    const report = buildParityReport(historyRows(agents), sessionRows({ sessions: [] }));
    expect(report.rows.some((row) => row.verdict === 'history_only')).toBe(true);
    expect(hardMismatches(report).some((line) => line.startsWith('history_only'))).toBe(true);
  });
});
