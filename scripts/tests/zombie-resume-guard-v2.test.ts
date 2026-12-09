/**
 * 回归测试：resume-guard v2 时间兜底（q-zombie-runs-resume-guard·main 闸2 硬要求）。
 * v1＝lease 主判据（live 放行/stale 拒）＋envelope.retryable=false 拒；v2 补 lease 不可得
 * （absent/unparseable）时 updated_at>24h 拒／created_at>7d 拒。行为级单测（注入 lease 态＋时钟）。
 * 零写：deps 只有只读探针＋时钟，无 save/acquire（闸纯拒绝）。
 */
import { describe, expect, it } from 'bun:test';
import type { RunRecord } from '../../packages/core/src/index';
import type { LeaseInspection } from '../../src/run/lease-service';
import {
  assertResumableRun,
  RESUME_GUARD_CREATED_AT_STALE_MS,
  RESUME_GUARD_UPDATED_AT_STALE_MS,
  type ResumeGuardDeps,
  RunStaleNotResumableError,
} from '../../src/run/resume-guard';

const NOW = 1_796_650_400_000; // 固定 NOW_MS（与卡对账凭证同口径）
const H = 3_600_000;
const D = 24 * H;

function record(over: Partial<RunRecord> = {}): RunRecord {
  return {
    run_id: 'run-1',
    session_id: 'sess-1',
    status: 'running',
    created_at: NOW - 2 * H,
    updated_at: NOW - 2 * H,
    ...over,
  } as RunRecord;
}

function deps(state: LeaseInspection['state'], now: () => number = () => NOW): ResumeGuardDeps {
  return { inspectSessionLease: async () => ({ state }) as LeaseInspection, now };
}

async function expectReject(rec: RunRecord, d: ResumeGuardDeps, criterion: string): Promise<void> {
  try {
    await assertResumableRun(rec, d);
    throw new Error('expected RunStaleNotResumableError');
  } catch (e) {
    expect(e).toBeInstanceOf(RunStaleNotResumableError);
    expect((e as RunStaleNotResumableError).reason).toContain(criterion);
  }
}

describe('判据 A · envelope.retryable=false 先判（与 lease 无关）', () => {
  it('retryable=false ⇒ 拒（即便 lease live）', async () => {
    const rec = record({
      error_envelope: { error_code: 'process_lost', retryable: false } as never,
    });
    await expectReject(rec, deps('live'), 'error_envelope.retryable=false');
  });
  it('retryable=true / envelope 缺失 ⇒ 不因 A 拒', async () => {
    await assertResumableRun(
      record({ error_envelope: { retryable: true } as never }),
      deps('live'),
    );
    await assertResumableRun(record(), deps('live'));
  });
});

describe('判据 B · lease 主判据', () => {
  it('lease live ⇒ 一律放行（updated_at 很老也不误杀·验项7）', async () => {
    await assertResumableRun(record({ updated_at: NOW - 100 * D }), deps('live'));
    await assertResumableRun(record({ updated_at: NOW - 2 * H }), deps('live'));
  });
  it('lease stale ⇒ 拒（running）', async () => {
    await expectReject(record(), deps('stale'), 'criterion=lease_not_live');
  });
  it('lease stale ⇒ 拒（interrupted·堵补成 interrupted 仍可 resume 漏洞）', async () => {
    await expectReject(
      record({ status: 'interrupted' }),
      deps('stale'),
      'criterion=lease_not_live',
    );
  });
});

describe('判据 C · v2 时间兜底（lease 不可得 absent/unparseable）', () => {
  it('absent + updated_at>24h ⇒ 拒 updated_at_stale（含阈值＋实测）', async () => {
    const rec = record({ updated_at: NOW - 25 * H });
    await expectReject(rec, deps('absent'), 'criterion=updated_at_stale');
    try {
      await assertResumableRun(rec, deps('absent'));
    } catch (e) {
      const r = (e as RunStaleNotResumableError).reason;
      expect(r).toContain(`threshold_ms=${RESUME_GUARD_UPDATED_AT_STALE_MS}`);
      expect(r).toContain('updated_at_age_ms=');
      expect(r).toContain('lease_state=absent');
    }
  });
  it('absent + updated_at 23h ⇒ 放行（未超 24h）', async () => {
    await assertResumableRun(record({ updated_at: NOW - 23 * H }), deps('absent'));
  });
  it('absent + updated_at 25h ⇒ 拒', async () => {
    await expectReject(record({ updated_at: NOW - 25 * H }), deps('absent'), 'updated_at_stale');
  });
  it('absent + updated fresh + created_at>7d ⇒ 拒 created_at_stale', async () => {
    const rec = record({ updated_at: NOW - 1 * H, created_at: NOW - 8 * D });
    await expectReject(rec, deps('absent'), 'criterion=created_at_stale');
  });
  it('absent + created_at 8d + updated fresh ⇒ 拒（验项配套）', async () => {
    await expectReject(
      record({ updated_at: NOW - 1 * H, created_at: NOW - 8 * D }),
      deps('absent'),
      'created_at_stale',
    );
  });
  it('absent + updated<24h + created<7d ⇒ 放行（v1 fail-open 保留）', async () => {
    await assertResumableRun(
      record({ updated_at: NOW - 2 * H, created_at: NOW - 2 * D }),
      deps('absent'),
    );
  });
  it('unparseable + updated_at>24h ⇒ 拒（v2 把 unparseable 归入不可得）', async () => {
    await expectReject(
      record({ updated_at: NOW - 25 * H }),
      deps('unparseable'),
      'updated_at_stale',
    );
  });
  it('unparseable + updated fresh ⇒ 放行', async () => {
    await assertResumableRun(record({ updated_at: NOW - 2 * H }), deps('unparseable'));
  });
  it('interrupted + absent + updated>24h ⇒ 拒（验项8 同型）', async () => {
    await expectReject(
      record({ status: 'interrupted', updated_at: NOW - 25 * H }),
      deps('absent'),
      'updated_at_stale',
    );
  });
  it('created_at 缺失 ⇒ 不因 created 兜底拒（updated fresh 放行）', async () => {
    const rec = record({ updated_at: NOW - 1 * H });
    delete (rec as { created_at?: number }).created_at;
    await assertResumableRun(rec, deps('absent'));
  });
});

describe('阈值常量（main 裁示）', () => {
  it('updated_at 24h / created_at 7d', () => {
    expect(RESUME_GUARD_UPDATED_AT_STALE_MS).toBe(24 * H);
    expect(RESUME_GUARD_CREATED_AT_STALE_MS).toBe(7 * D);
  });
});
