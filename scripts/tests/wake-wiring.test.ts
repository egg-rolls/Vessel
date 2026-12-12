/**
 * q-subscription-wake-wiring · 装配层单测（F5·PM 指定第 7 个文件）。
 *
 * 覆盖 PM 要求的五项：
 * ①状态映射六条（`mapWakeState`／`WAKE_STATE_TABLE`，且 `'unknown'` 不得进 `WakeTargetState`）
 * ②tick **先 refresh 后判**（F1 正路＋F1 负控：refresh 恒 unknown ⇒ onRunEnded 0／inbox 0）
 * ③未知 ⇒ busy fail-closed
 * ④`stop()` 后 `active()===false` 且 tick 不再增长
 * ⑤投递失败 ⇒ 事件面 `delivery_failed`、不重试、未绑定也记
 *
 * 闸门本体（20 例＋14 边界）在 `subscription-wake.test.ts`，本文件只测**装配**。
 */
import { describe, expect, test } from 'bun:test';
import {
  WAKE_DEFAULTS,
  WakeGate,
  type WakeHit,
  type WakeInbox,
  type WakeOutcome,
  type WakeProbe,
  type WakeTargetState,
} from '../../plugins/context/doc-subscription/src/wake';
import {
  createCachedWakeProbe,
  createEventRecordingInbox,
  installWakeRuntime,
  mapWakeState,
  WAKE_STATE_TABLE,
  type WakeEventRow,
} from '../../plugins/context/doc-subscription/src/wake-runtime';

const NOW0 = 1_700_000_000_000;
const NAME = '我的任务';
const TARGET = 'beta';

class FakeClock {
  constructor(private t: number) {}
  now(): number {
    return this.t;
  }
}
class FakeProbe implements WakeProbe {
  private states = new Map<string, WakeTargetState>();
  set(target: string, state: WakeTargetState): void {
    this.states.set(target, state);
  }
  stateOf(target: string): WakeTargetState {
    return this.states.get(target) ?? 'idle';
  }
  wakingByOther(): boolean {
    return false;
  }
}
class ArrayInbox implements WakeInbox {
  readonly sent: Array<{ target: string; body: string }> = [];
  deliver(target: string, body: string): void {
    this.sent.push({ target, body });
  }
}
function hit(p: string, opts: Partial<WakeHit> = {}): WakeHit {
  return { path: p, size: 10, mtime: NOW0 - 1000, wake: 'wake', ...opts };
}
function scan(hits: WakeHit[]) {
  const sorted = [...hits].sort((a, b) => a.path.localeCompare(b.path));
  return { hits: sorted, truncated: false, total: sorted.length };
}
function mk() {
  const clock = new FakeClock(NOW0);
  const probe = new FakeProbe();
  const inbox = new ArrayInbox();
  const gate = new WakeGate({ ...WAKE_DEFAULTS }, clock, probe, inbox, () => true);
  return { clock, probe, inbox, gate };
}

describe('wake-wiring ① 状态映射表', () => {
  test('六条＋词表外；`unknown` 绝不进 WakeTargetState', () => {
    expect(mapWakeState('idle')).toBe<WakeTargetState>('idle');
    expect(mapWakeState('running')).toBe<WakeTargetState>('running');
    expect(mapWakeState('waiting_permission')).toBe<WakeTargetState>('waiting_permission');
    expect(mapWakeState('closed')).toBe<WakeTargetState>('closed');
    expect(mapWakeState('completed')).toBe<WakeTargetState>('completed');
    expect(mapWakeState('gone')).toBe<WakeTargetState>('gone');
    // 未知与词表外 ⇒ busy
    expect(mapWakeState('unknown')).toBe<WakeTargetState>('running');
    expect(mapWakeState('something_new')).toBe<WakeTargetState>('running');
    // 映射结果里不存在 'unknown' 这个闸门态（PM 硬线：不许新增枚举值）
    expect(Object.values(WAKE_STATE_TABLE)).not.toContain('unknown' as never);
    const allowed = [
      'idle',
      'running',
      'waiting_permission',
      'completed',
      'stale',
      'closed',
      'gone',
      'queued',
    ];
    for (const v of Object.values(WAKE_STATE_TABLE)) expect(allowed).toContain(v as string);
  });
});

describe('wake-wiring ② tick 先 refresh 后判（F1）', () => {
  test('F1 正路：tick 内 refresh 被调（>0）且 completed 时 onRunEnded 恰好一次', async () => {
    const { probe, inbox, gate } = mk();
    probe.set(TARGET, 'running');
    gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]));
    expect(gate.pendingCount()).toBe(1);

    let stateCalls = 0;
    const cached = createCachedWakeProbe(async () => {
      stateCalls += 1;
      return 'completed' as const;
    });
    const ends: string[] = [];
    const rt = installWakeRuntime({
      gate,
      probe: cached,
      intervalMs: 5,
      onEnd: (t) => ends.push(t),
    });
    await Bun.sleep(40);
    rt.stop();

    expect(stateCalls).toBeGreaterThan(0); // 旧版恒 0＝死锁
    expect(ends.length).toBe(1);
    expect(inbox.sent.length).toBe(1);
    expect(gate.pendingCount()).toBe(0);
  });

  test('F1 负控：refresh 恒 unknown ⇒ onRunEnded 零次、inbox 零条、pending 仍 1', async () => {
    const { probe, inbox, gate } = mk();
    probe.set(TARGET, 'running');
    gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]));

    const unknownProbe = createCachedWakeProbe(async () => 'unknown' as never);
    const ends: string[] = [];
    const rt = installWakeRuntime({
      gate,
      probe: unknownProbe,
      intervalMs: 5,
      onEnd: (t) => ends.push(t),
    });
    await Bun.sleep(40);
    rt.stop();

    expect(ends.length).toBe(0);
    expect(inbox.sent.length).toBe(0);
    expect(gate.pendingCount()).toBe(1);
    expect(unknownProbe.stateOf(TARGET)).toBe<WakeTargetState>('running'); // 未知 ⇒ busy
  });
});

describe('wake-wiring ③ 未知 ⇒ busy fail-closed', () => {
  test('未 refresh／抛错 ⇒ stateOf=running；refresh 后按真值', async () => {
    const fresh = createCachedWakeProbe(async () => 'idle' as const);
    expect(fresh.stateOf('never')).toBe<WakeTargetState>('running');

    const throwing = createCachedWakeProbe(async () => {
      throw new Error('state_source_down');
    });
    await throwing.refresh(TARGET);
    expect(throwing.stateOf(TARGET)).toBe<WakeTargetState>('running');

    await fresh.refresh(TARGET);
    expect(fresh.stateOf(TARGET)).toBe<WakeTargetState>('idle');
  });
});

describe('wake-wiring ④ stop() 无泄漏', () => {
  test('stop() 后 active()===false 且 ticks 不再增长', async () => {
    const { probe, gate } = mk();
    const rt = installWakeRuntime({ gate, probe, intervalMs: 5 });
    await Bun.sleep(20);
    expect(rt.active()).toBe(true);
    rt.stop();
    expect(rt.active()).toBe(false);
    const frozen = rt.ticks();
    await Bun.sleep(20);
    expect(rt.ticks()).toBe(frozen);
  });
});

describe('wake-wiring ⑤ 投递失败 ⇒ 事件面 delivery_failed（F2）', () => {
  test('send 恒失败 ⇒ 一条 delivery_failed、无重试第二次', async () => {
    const events: WakeEventRow[] = [];
    let sends = 0;
    const failing = {
      async send() {
        sends += 1;
        return { ok: false, code: 'send_failed' };
      },
    };
    const inbox = createEventRecordingInbox(failing, (row) => events.push(row));
    const clock = new FakeClock(NOW0);
    const probe = new FakeProbe();
    probe.set(TARGET, 'idle');
    const gate = new WakeGate(WAKE_DEFAULTS, clock, probe, inbox, () => true);

    // 闸门 `woken` ＝「已交传输层」，落地失败由事件面记（语义见 wake-runtime.ts 注释）
    expect(gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]))).toBe<WakeOutcome>('woken');
    await Bun.sleep(20);
    expect(sends).toBe(1);
    expect(events.length).toBe(1);
    expect(events[0]?.event).toBe<WakeEventRow['event']>('delivery_failed');
    expect(events[0]?.channel).toBe('inbox');

    // 冷却窗内第二次命中：不重试、不再发
    gate.onHit(NAME, TARGET, scan([hit('/t/b.md')]));
    await Bun.sleep(20);
    expect(sends).toBe(1);
    expect(events.length).toBe(1);
  });

  test('端口未绑定 ⇒ 同步抛（闸门记 delivery_failed）＋事件 agent_inbox_unbound', () => {
    const events: WakeEventRow[] = [];
    const inbox = createEventRecordingInbox(undefined, (row) => events.push(row));
    const clock = new FakeClock(NOW0);
    const probe = new FakeProbe();
    probe.set(TARGET, 'idle');
    const gate = new WakeGate(WAKE_DEFAULTS, clock, probe, inbox, () => true);
    expect(gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]))).toBe<WakeOutcome>('delivery_failed');
    expect(events[0]?.event).toBe<WakeEventRow['event']>('delivery_failed');
    expect(events[0]?.reason).toBe('agent_inbox_unbound');
  });

  test('成功 ⇒ 一条 wake_delivered 且带 message_id', async () => {
    const events: WakeEventRow[] = [];
    const ok = {
      async send() {
        return { ok: true, message_id: 'm-42', status: 'accepted' };
      },
    };
    const inbox = createEventRecordingInbox(ok, (row) => events.push(row));
    const clock = new FakeClock(NOW0);
    const probe = new FakeProbe();
    probe.set(TARGET, 'idle');
    const gate = new WakeGate(WAKE_DEFAULTS, clock, probe, inbox, () => true);
    gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]));
    await Bun.sleep(20);
    expect(events.length).toBe(1);
    expect(events[0]?.event).toBe<WakeEventRow['event']>('wake_delivered');
    expect(events[0]?.message_id).toBe('m-42');
    expect(events[0]?.id).toBe('a');
  });
});
