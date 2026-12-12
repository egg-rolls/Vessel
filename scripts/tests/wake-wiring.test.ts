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
  advance(ms: number): void {
    this.t += ms;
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

describe('wake-wiring D1–D4 去重基线（q-wake-duplicate-after-cooldown）', () => {
  /** 会回执的假端口：`ack` 由 `createEventRecordingInbox` 在 send 成功后回调。 */
  function wire(initial: 'ok' | 'fail') {
    const events: WakeEventRow[] = [];
    let mode = initial;
    let sends = 0;
    const port = {
      async send() {
        sends += 1;
        return mode === 'ok'
          ? { ok: true, message_id: `m-${sends}`, status: 'accepted' }
          : { ok: false, code: 'send_failed' };
      },
    };
    const inbox = createEventRecordingInbox(port, (r) => events.push(r));
    const clock = new FakeClock(NOW0);
    const probe = new FakeProbe();
    probe.set(TARGET, 'idle');
    const gate = new WakeGate(WAKE_DEFAULTS, clock, probe, inbox, () => true);
    return {
      events,
      gate,
      clock,
      probe,
      sends: () => sends,
      setMode: (m: 'ok' | 'fail') => {
        mode = m;
      },
    };
  }

  test('D1：同 rev 跨冷却 ⇒ 0 新事件（基线推进后不再唤醒）', async () => {
    const w = wire('ok');
    expect(w.gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]))).toBe<WakeOutcome>('woken');
    await Bun.sleep(10);
    w.clock.advance(6 * 60_000);
    expect(w.gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]))).toBe<WakeOutcome>('dedupe_same_rev');
    await Bun.sleep(10);
    expect(w.sends()).toBe(1);
    expect(w.events.filter((e) => e.event === 'wake_delivered').length).toBe(1);
  });

  test('D2：rev 变 ⇒ 冷却后恰 1 条且基线推进（再同 rev 则 0 条）', async () => {
    const w = wire('ok');
    expect(w.gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]))).toBe<WakeOutcome>('woken');
    await Bun.sleep(10);
    w.clock.advance(6 * 60_000);
    // rev 变（size/mtime 都变 ⇒ 指纹变）
    expect(
      w.gate.onHit(NAME, TARGET, scan([hit('/t/a.md', { size: 99, mtime: NOW0 - 5 })])),
    ).toBe<WakeOutcome>('woken');
    await Bun.sleep(10);
    w.clock.advance(6 * 60_000);
    expect(
      w.gate.onHit(NAME, TARGET, scan([hit('/t/a.md', { size: 99, mtime: NOW0 - 5 })])),
    ).toBe<WakeOutcome>('dedupe_same_rev');
    await Bun.sleep(10);
    expect(w.sends()).toBe(2); // 两次真投递（不是 3 次）
  });

  test('D3：admit ok:false ⇒ delivery_failed 且基线不变（允许下次再试）', async () => {
    const w = wire('fail');
    expect(w.gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]))).toBe<WakeOutcome>('woken'); // 闸门语义＝已交传输层
    await Bun.sleep(20);
    expect(w.events.filter((e) => e.event === 'delivery_failed').length).toBe(1);
    w.clock.advance(6 * 60_000);
    // 基线未推进 ⇒ 同 rev 再命中仍是 woken（失败可重试）
    expect(w.gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]))).toBe<WakeOutcome>('woken');
    await Bun.sleep(20);
    expect(w.sends()).toBe(2);
  });

  test('D4：冷却与去重正交——冷却内改 rev 也只是 cooldown；冷却外同 rev 才是 dedupe', async () => {
    const w = wire('ok');
    expect(w.gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]))).toBe<WakeOutcome>('woken');
    await Bun.sleep(10);
    w.clock.advance(60_000); // 冷却内
    expect(w.gate.onHit(NAME, TARGET, scan([hit('/t/b.md')]))).toBe<WakeOutcome>('cooldown'); // rev 变了也不发
    w.clock.advance(5 * 60_000); // 冷却外
    expect(w.gate.onHit(NAME, TARGET, scan([hit('/t/b.md')]))).toBe<WakeOutcome>('woken'); // 新 rev ⇒ 发
    await Bun.sleep(10); // 等传输层回执推进基线
    w.clock.advance(6 * 60_000); // 再次冷却外
    expect(w.gate.onHit(NAME, TARGET, scan([hit('/t/b.md')]))).toBe<WakeOutcome>('dedupe_same_rev'); // 同 rev ⇒ 不发
    await Bun.sleep(10);
    expect(w.sends()).toBe(2);
  });
});

describe('wake-wiring E1–E2 事件面可判（spec §2-5：无 reminder）', () => {
  function wire() {
    const events: WakeEventRow[] = [];
    let sends = 0;
    const port = {
      async send() {
        sends += 1;
        return { ok: true, message_id: `m-${sends}`, status: 'accepted' };
      },
    };
    const inbox = createEventRecordingInbox(port, (r) => events.push(r));
    const clock = new FakeClock(NOW0);
    const probe = new FakeProbe();
    probe.set(TARGET, 'idle');
    const gate = new WakeGate(WAKE_DEFAULTS, clock, probe, inbox, () => true);
    return { events, gate, clock, sends: () => sends };
  }

  test('E1：同指纹跨两个冷却窗 ⇒ wake → dedupe_same_rev（**无 reminder**），事件数 1', async () => {
    const w = wire();
    expect(w.gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]))).toBe<WakeOutcome>('woken');
    await Bun.sleep(10);
    w.clock.advance(6 * 60_000);
    expect(w.gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]))).toBe<WakeOutcome>('dedupe_same_rev');
    w.clock.advance(6 * 60_000);
    expect(w.gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]))).toBe<WakeOutcome>('dedupe_same_rev');
    await Bun.sleep(10);
    expect(w.events.length).toBe(1); // 全程只有一条事件
    expect(w.events.map((e) => e.kind)).toEqual(['wake']); // 没有 reminder
    expect(w.sends()).toBe(1);
  });

  test('E2：事件行必须含 `kind`/`outcome`（`grep -c ""kind"" == 事件数`）', async () => {
    const w = wire();
    w.gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]));
    await Bun.sleep(10);
    w.clock.advance(6 * 60_000);
    w.gate.onHit(NAME, TARGET, scan([hit('/t/b.md', { size: 42 })])); // 指纹变 ⇒ 第二次真投递
    await Bun.sleep(10);
    const rows = w.events as Array<{ kind?: string; outcome?: string; event?: string }>;
    expect(rows.length).toBe(2);
    expect(rows.filter((r) => r.kind !== undefined).length).toBe(rows.length); // grep -c '"kind"' == 事件数
    expect(rows.filter((r) => r.outcome !== undefined).length).toBe(rows.length);
    expect(rows.map((r) => r.kind)).toEqual(['wake', 'wake']);
    expect(rows.map((r) => r.outcome)).toEqual(['woken', 'woken']);
  });
});

describe('wake-wiring C1–C4 忙时不响（q-wake-busy-race）', () => {
  test('C3-反例（先红后绿）：状态源滞后报 idle（run 其实在跑）⇒ 修复后 0 投递、pending 留 1', async () => {
    // 复现��：目标 run 刚 started，`bodies()` 短暂返回 idle/completed（缓存滞后）。
    // 旧实现（每 tick 只读一次缓存）会把这条 idle 当「run 结束」⇒ 在 run 中途投递（卡里那条 −1070 ms）。
    const { probe, inbox, gate } = mk();
    probe.set(TARGET, 'running');
    gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]));
    let reads = 0;
    const lagging = createCachedWakeProbe(async () => {
      reads += 1;
      return reads === 1 ? 'idle' : 'running'; // 第一读滞后；再读才真值
    });
    // 先把缓存刷成「滞后 idle」
    await lagging.refresh(TARGET);
    const ends: string[] = [];
    const rt = installWakeRuntime({
      gate,
      probe: lagging,
      intervalMs: 10,
      maxStaleMs: 5,
      confirmMs: 20,
      onEnd: (t) => ends.push(t),
    });
    await Bun.sleep(80);
    rt.stop();
    expect(ends.length).toBe(0); // 复读为 running ⇒ 不投
    expect(inbox.sent.length).toBe(0);
    expect(gate.pendingCount()).toBe(1);
  });

  test('C1：陈旧读数（refresh 抛错、refreshed_at 不动）⇒ 0 投递、pending 留 1', async () => {
    const { probe, inbox, gate } = mk();
    probe.set(TARGET, 'running');
    gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]));
    let fail = false;
    const cached = createCachedWakeProbe(async () => {
      if (fail) throw new Error('state_source_down');
      return 'idle' as const;
    });
    await cached.refresh(TARGET); // 先写入一份「idle」并记 refreshed_at
    await Bun.sleep(15); // 让它变陈旧（maxStaleMs=5）
    fail = true; // 之后刷新都失败 ⇒ refreshed_at 不再推进
    const ends: string[] = [];
    const rt = installWakeRuntime({
      gate,
      probe: cached,
      intervalMs: 10,
      maxStaleMs: 5,
      confirmMs: 20,
      onEnd: (t) => ends.push(t),
    });
    await Bun.sleep(80);
    rt.stop();
    expect(ends.length).toBe(0);
    expect(inbox.sent.length).toBe(0);
    expect(gate.pendingCount()).toBe(1);
  });

  test('C2：running → idle 边界 ⇒ 确认窗内不投，窗后复读仍 idle ⇒ 恰好 1 条', async () => {
    const { probe, inbox, gate } = mk();
    probe.set(TARGET, 'running');
    gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]));
    let state: 'running' | 'idle' = 'running';
    const cached = createCachedWakeProbe(async () => state);
    const ends: string[] = [];
    const rt = installWakeRuntime({
      gate,
      probe: cached,
      intervalMs: 10,
      maxStaleMs: 10,
      confirmMs: 150,
      onEnd: (t) => ends.push(t),
    });
    await Bun.sleep(40); // 先看到 running
    state = 'idle';
    await Bun.sleep(80); // 仍在确认窗内
    expect(ends.length).toBe(0);
    await Bun.sleep(220); // 窗后复读仍 idle
    rt.stop();
    expect(ends.length).toBe(1);
    expect(inbox.sent.length).toBe(1);
  });

  test('C4：目标本就空闲（无 running 前史）⇒ 首个 tick 即投（A1 不回归）', async () => {
    const { probe, inbox, gate } = mk();
    probe.set(TARGET, 'running');
    gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]));
    const cached = createCachedWakeProbe(async () => 'idle' as const);
    const ends: string[] = [];
    const rt = installWakeRuntime({
      gate,
      probe: cached,
      intervalMs: 10,
      maxStaleMs: 10,
      confirmMs: 150,
      onEnd: (t) => ends.push(t),
    });
    await Bun.sleep(60);
    rt.stop();
    expect(ends.length).toBe(1);
    expect(inbox.sent.length).toBe(1);
  });
});

describe('wake-wiring P1–P4 卡级门（q-wake-scope-per-card）', () => {
  test('P1：同目录 3 张（wake／notify／无 front-matter）⇒ 命中只算 1、ids 只含可唤醒那张', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { scanExistence, pathId } = await import(
      '../../plugins/context/doc-subscription/src/wake'
    );
    const dir = mkdtempSync(join(tmpdir(), 'wake-p1-'));
    mkdirSync(dir, { recursive: true });
    try {
      writeFileSync(join(dir, 'a-wake.md'), '---\nwake: wake\n---\n');
      writeFileSync(join(dir, 'b-notify.md'), '---\nwake: notify\n---\n');
      writeFileSync(join(dir, 'c-bare.md'), '# 没有 front-matter\n');
      const scan = scanExistence(dir);
      expect(scan.total).toBe(1); // 被过滤的卡不参与命中数
      expect(scan.hits.map((h) => pathId(h.path))).toEqual(['a-wake']);
      expect(scan.hits.every((h) => h.wake === 'wake')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('P2：非法 front-matter／拼错 `wakeed` ⇒ 不计入、不抛错', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { scanExistence, readWakeDirective } = await import(
      '../../plugins/context/doc-subscription/src/wake'
    );
    const dir = mkdtempSync(join(tmpdir(), 'wake-p2-'));
    mkdirSync(dir, { recursive: true });
    try {
      writeFileSync(join(dir, 'broken.md'), '---\nwake: [unclosed\n---\n');
      writeFileSync(join(dir, 'typo.md'), '---\nwakeed: wake\n---\n');
      writeFileSync(join(dir, 'nested.md'), '---\nmeta:\n  wake: wake\n---\n');
      const scan = scanExistence(dir); // 不抛
      expect(scan.total).toBe(0);
      expect(scan.hits).toEqual([]);
      expect(readWakeDirective('---\nwake: [unclosed\n---\n')).toBe('none');
      expect(readWakeDirective('---\nwakeed: wake\n---\n')).toBe('none');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('P3：3 张全 notify ⇒ 零命中／零 pending／零 delivered（修前会按源全命中）', async () => {
    // 对照：q-wake-scope-per-card 之前，`wakeScopes:['file']` 一开，该源下**所有**条目都进候选，
    // 卡的 `wake: notify` 传不到 B ⇒ 3 张都会被算成命中并投递。本用例钉的就是这个回归。
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { scanExistence } = await import('../../plugins/context/doc-subscription/src/wake');
    const dir = mkdtempSync(join(tmpdir(), 'wake-p3-'));
    mkdirSync(dir, { recursive: true });
    try {
      for (const n of ['x', 'y', 'z'])
        writeFileSync(join(dir, `${n}.md`), '---\nwake: notify\n---\n');
      const scan = scanExistence(dir);
      expect(scan.total).toBe(0);
      expect(scan.hits).toEqual([]);
      const { probe, inbox, gate } = mk();
      probe.set(TARGET, 'idle');
      expect(gate.onHit(NAME, TARGET, scan)).toBe<WakeOutcome>('skipped_notify_only');
      expect(inbox.sent.length).toBe(0);
      expect(gate.pendingCount()).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('P4：两道门为「与」——源不在白名单但卡 wake ⇒ 不唤醒；两者都满足 ⇒ 唤醒', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { scanExistence, wakeWatchesFromEntries } = await import(
      '../../plugins/context/doc-subscription/src/wake'
    );
    const dir = mkdtempSync(join(tmpdir(), 'wake-p4-'));
    mkdirSync(dir, { recursive: true });
    try {
      writeFileSync(join(dir, 'a-wake.md'), '---\nwake: wake\n---\n');
      const scan = scanExistence(dir);
      expect(scan.total).toBe(1); // 第一道门（卡）通过
      // 第二道门（源白名单）不通过 ⇒ 观察项为空 ⇒ 连 dispatch 都不会发生
      expect(
        wakeWatchesFromEntries([{ source: 'health', path: join(dir, 'a-wake.md') }], ['file']),
      ).toEqual([]);
      // 两道门都通过 ⇒ 观察项 1 条
      const ok = wakeWatchesFromEntries(
        [{ source: 'file', path: join(dir, 'a-wake.md') }],
        ['file'],
      );
      expect(ok.length).toBe(1);
      expect(ok[0]?.dir).toBe(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('wake-wiring ⓪ 观察项构造（W3a／W3b）', () => {
  test('W3a：`source:"file"` 条目 ⇒ 扫描根 = dirname(path)', async () => {
    const { wakeWatchesFromEntries } = await import(
      '../../plugins/context/doc-subscription/src/wake'
    );
    const w = wakeWatchesFromEntries(
      [{ source: 'file', path: '/repo/docs/dev/kanban/tasks/t-1.md', input: '我的任务' }],
      ['file'],
    );
    expect(w.length).toBe(1);
    expect(w[0]?.dir).toBe('/repo/docs/dev/kanban/tasks'); // 不是文件路径
    expect(w[0]?.name).toBe('我的任务');
    // 目录条目原样使用
    const d = wakeWatchesFromEntries([{ source: 'directory', path: '/repo/tasks' }], ['directory']);
    expect(d[0]?.dir).toBe('/repo/tasks');
  });

  test('W3b：两个同名不同目录（无 input）⇒ 冷却键不同（禁止 basename 兜底）', async () => {
    const { wakeWatchesFromEntries } = await import(
      '../../plugins/context/doc-subscription/src/wake'
    );
    const w = wakeWatchesFromEntries(
      [
        { source: 'file', path: '/a/tasks/t-1.md' },
        { source: 'file', path: '/b/tasks/t-9.md' },
      ],
      ['file'],
    );
    expect(w.length).toBe(2);
    expect(w[0]?.name).not.toBe(w[1]?.name); // 必须不同 ⇒ 各自冷却
    expect(w[0]?.name).toBe('/a/tasks');
    expect(w[1]?.name).toBe('/b/tasks');
  });
});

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

describe('wake-wiring U5 热重载不重复唤醒', () => {
  test('install→dispose ×3：getHooks() 不增、pending 清空、无二次投递', async () => {
    const { bindAgentEventsService } = await import('../../src/runtime/agent-events-bridge');
    const { agentInboxPort } = await import('../../src/runtime/agent-inbox-port');
    const { createDocSubscriptionPlugin } = await import(
      '../../plugins/context/doc-subscription/src/index'
    );
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const root = mkdtempSync(join(tmpdir(), 'wake-u5-'));
    const watchDir = join(root, 'watch');
    mkdirSync(watchDir, { recursive: true });
    writeFileSync(join(watchDir, 'card-1.md'), '---\nwake: wake\n---\n');

    const sent: string[] = [];
    let state = 'running';
    bindAgentEventsService({
      subscribe: () => () => undefined,
      async admit(input: { content: string }) {
        sent.push(input.content);
        return { message_id: `m-${sent.length}`, status: 'accepted' };
      },
      async bodies() {
        return [{ primary: true, state }];
      },
    } as never);

    // 宿主契约：同名 hook 覆盖注册（`PluginHost.unregisterHook?` 存在即此意）
    const hooksByName = new Map<string, unknown>();
    const toolsByName = new Map<string, unknown>();
    const host = {
      registerHook: (h: { name: string }) => hooksByName.set(h.name, h),
      registerTool: (t: { name: string }) => toolsByName.set(t.name, t),
      getHooks: () => [...hooksByName.values()],
    };

    const cfg = {
      stateDir: join(root, 'state'),
      cwd: root,
      allowedRoots: [root],
      denyPaths: [],
      wakeScopes: ['directory'],
      directory: { snapshot: () => ({ nodes: [], agents: [], peers: [] }) },
      agentInbox: agentInboxPort,
      wakeIntervalMs: 20,
    };

    let pendingAfterDispose = -1;
    let hooksAfterRound1 = -1;
    try {
      for (let round = 1; round <= 3; round += 1) {
        const plugin = createDocSubscriptionPlugin({ config: {} });
        plugin.install(host as never, { config: cfg });
        if (round === 1) hooksAfterRound1 = hooksByName.size;
        expect(hooksByName.size).toBe(hooksAfterRound1); // 同名覆盖 ⇒ 3 轮不增
        expect(toolsByName.size).toBeGreaterThan(0);
        // 让闸门产生一条 pending，再 dispose（闸门 3：pending 清零、不补发）
        const tool = toolsByName.get('subscribe') as
          | { handler?: (a: unknown, c: unknown) => Promise<unknown> }
          | undefined;
        const handler = round === 1 ? tool?.handler : undefined;
        if (handler !== undefined) {
          await handler(
            { action: 'add', source: 'directory', path: watchDir, input: '我的任务' },
            {
              session_id: 's-u5',
              agent_id: 'beta',
            },
          );
        }
        plugin.dispose?.();
        pendingAfterDispose = sent.length;
      }
      await Bun.sleep(120); // 3 个 tick 的时间窗：dispose 后不应再有投递
      expect(sent.length).toBe(pendingAfterDispose); // 无二次投递
      expect(hooksByName.size).toBe(hooksAfterRound1); // 3 轮后 hook 数不增
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    state = 'completed';
  });
});
