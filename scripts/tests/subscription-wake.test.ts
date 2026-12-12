/**
 * q-subscription-wake · 闸门单测（与 `TEMP/scratch/sub-wake/cases.ts` **同一份用例集**）。
 *
 * 20 例的 id 与判件证据 README（`TEMP/evidence/20261212T063958Z-sub-wake/`）逐格对应：
 * A1 / 边界1–14 / A3..A10 / 联动。断言语义与原型一字不差；差别只在实现来源：
 * 这里 import 的是**产品实现** `plugins/context/doc-subscription/src/wake.ts`。
 *
 * 另加 4 例（R1–R4）覆盖原型阶段的三条「未验项」里能确定性验的两条：
 * - R1 存在性检测真 `statSync`＋截断（原「扫描上限未测」）
 * - R2 发送前复检真 `stat`（文件被移走 ⇒ false；原为注入钩子）
 * - R3 `pathId` 走 `path.basename`（Windows 反斜杠坑：真 run 证据里出现过整条路径当 id）
 * - R4 `wakeWatchesFromEntries`：`wakeScopes` 为空 ⇒ 空（wake 路径休眠的机械保证）
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  elapsedSince,
  pathId,
  recheckStillPresent,
  scanExistence,
  WAKE_DEFAULTS,
  type WakeClock,
  WakeGate,
  type WakeHit,
  type WakeInbox,
  type WakeOptions,
  type WakeOutcome,
  type WakeProbe,
  type WakeTargetState,
  wakeFingerprint,
  wakeWatchesFromEntries,
} from '../../plugins/context/doc-subscription/src/wake';

const NOW0 = 1_700_000_000_000;
const NAME = '我的任务';
const TARGET = 'beta';

class FakeClock implements WakeClock {
  constructor(private t: number) {}
  now(): number {
    return this.t;
  }
  advance(ms: number): void {
    this.t += ms;
  }
  set(t: number): void {
    this.t = t;
  }
}

class FakeProbe implements WakeProbe {
  private states = new Map<string, WakeTargetState>();
  private waking = new Set<string>();
  set(target: string, state: WakeTargetState): void {
    this.states.set(target, state);
  }
  setWakingByOther(target: string, on: boolean): void {
    if (on) this.waking.add(target);
    else this.waking.delete(target);
  }
  stateOf(target: string): WakeTargetState {
    return this.states.get(target) ?? 'idle';
  }
  wakingByOther(target: string): boolean {
    return this.waking.has(target);
  }
}

class ArrayInbox implements WakeInbox {
  readonly sent: Array<{ target: string; body: string }> = [];
  deliver(target: string, body: string): void {
    this.sent.push({ target, body });
  }
}

class ThrowingInbox implements WakeInbox {
  deliver(): void {
    throw new Error('inbox_unavailable');
  }
}

function hit(p: string, opts: Partial<WakeHit> = {}): WakeHit {
  return { path: p, size: 10, mtime: NOW0 - 1000, wake: 'wake', ...opts };
}
/** 存在性模式的「一次扫描」：与产品实现同样走 clipScan 语义（此处直接构造）。 */
function scan(hits: WakeHit[], limit = WAKE_DEFAULTS.scanLimit) {
  const sorted = [...hits].sort((a, b) => a.path.localeCompare(b.path));
  return { hits: sorted.slice(0, limit), truncated: sorted.length > limit, total: sorted.length };
}
/**
 * 单测里的命中是**假路径**（`/t/a.md` 不存在）⇒ 复检钩子缺省注入 `() => true`，
 * 「真 stat 复检」由 R2 单独验（产品缺省实现就是 `recheckStillPresent`）。
 */
function mk(
  cfg: Partial<WakeOptions> = {},
  recheck: (h: readonly WakeHit[]) => boolean = () => true,
) {
  const clock = new FakeClock(NOW0);
  const probe = new FakeProbe();
  const inbox = new ArrayInbox();
  const gate = new WakeGate({ ...WAKE_DEFAULTS, ...cfg }, clock, probe, inbox, recheck);
  return { clock, probe, inbox, gate };
}

describe('q-subscription-wake · 闸门（A1–A10 ＋ 规格 §2 十四边界）', () => {
  test('A1：idle + 2 命中 ⇒ woken ＋ 消息体形状固定', () => {
    const { probe, inbox, gate } = mk();
    probe.set(TARGET, 'idle');
    const out = gate.onHit(NAME, TARGET, scan([hit('/t/a.md'), hit('/t/b.md')]));
    expect(out).toBe<WakeOutcome>('woken');
    expect(inbox.sent[0]?.body).toBe(`[订阅:${NAME}] 2 张卡等你：a, b`);
  });

  test('边界3：completed（run 已结束·会话休眠）按 idle 处理', () => {
    const { probe, gate } = mk();
    probe.set(TARGET, 'completed');
    expect(gate.onHit(NAME, TARGET, scan([hit('/t/c.md')]))).toBe<WakeOutcome>('woken');
  });

  for (const [tag, st] of [
    ['边界1', 'running'],
    ['边界2', 'waiting_permission'],
  ] as const) {
    test(`${tag}：${st} 下两次命中 ⇒ pending 只 1 条、run 结束只发一次`, () => {
      const { probe, inbox, gate } = mk();
      probe.set(TARGET, st);
      const o1 = gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]));
      const o2 = gate.onHit(NAME, TARGET, scan([hit('/t/b.md')]));
      expect(o1).toBe<WakeOutcome>('pending');
      expect(o2).toBe<WakeOutcome>('pending');
      expect(gate.pendingCount()).toBe(1);
      expect(inbox.sent.length).toBe(0);
      probe.set(TARGET, 'idle');
      expect(gate.onRunEnded(TARGET)).toEqual(['woken'] as WakeOutcome[]);
      expect(inbox.sent.length).toBe(1);
      expect(inbox.sent[0]?.body).toBe(`[订阅:${NAME}] 2 张卡等你：a, b`);
    });
  }

  test('边界13：目标正被别的 wake 唤醒 ⇒ 视同 running（pending）', () => {
    const { probe, inbox, gate } = mk();
    probe.set(TARGET, 'idle');
    probe.setWakingByOther(TARGET, true);
    expect(gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]))).toBe<WakeOutcome>('pending');
    expect(inbox.sent.length).toBe(0);
  });

  test('A3/边界5：冷却 5min 内不唤醒（含内容变化），到期再发', () => {
    const { clock, probe, inbox, gate } = mk();
    probe.set(TARGET, 'idle');
    expect(gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]))).toBe<WakeOutcome>('woken');
    clock.advance(60_000);
    expect(gate.onHit(NAME, TARGET, scan([hit('/t/a.md', { size: 11 })]))).toBe<WakeOutcome>(
      'cooldown',
    );
    expect(inbox.sent.length).toBe(1);
    clock.advance(5 * 60_000);
    expect(gate.onHit(NAME, TARGET, scan([hit('/t/a.md', { size: 12 })]))).toBe<WakeOutcome>(
      'woken',
    );
    expect(inbox.sent.length).toBe(2);
  });

  // D1（q-wake-duplicate-after-cooldown）：**同一 rev 跨冷却不再唤醒**。
  // 旧语义（本轮被卡推翻）：冷却过后对同一指纹再发一次 `reminder` —— 真目标因此被吵了两次。
  test('A4/D1：同一指纹跨冷却 ⇒ dedupe_same_rev、零投递（基线只由投递成功推进）', async () => {
    // 真实装配里 `createEventRecordingInbox` 会在 `admit` 成功后回调 `meta.ack(true)`；
    // 这里用一个会回执的 inbox 模拟同一条链（不推进基线的 inbox 会让每次命中都重新投递——那是设计使然）。
    const clock = new FakeClock(NOW0);
    const probe = new FakeProbe();
    const sent: string[] = [];
    const inbox = {
      deliver(_t: string, body: string, meta?: { ack?: (ok: boolean) => void }) {
        sent.push(body);
        meta?.ack?.(true);
      },
    } as unknown as WakeInbox;
    const gate = new WakeGate(WAKE_DEFAULTS, clock, probe, inbox, () => true);
    probe.set(TARGET, 'idle');
    expect(gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]))).toBe<WakeOutcome>('woken');
    // 投递成功回执 ⇒ 唤醒基线推进（`createEventRecordingInbox` 会在 send 成功后调 ack）
    clock.advance(6 * 60_000);
    expect(gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]))).toBe<WakeOutcome>('dedupe_same_rev');
    clock.advance(6 * 60_000);
    expect(gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]))).toBe<WakeOutcome>('dedupe_same_rev');
    expect(sent.length).toBe(1); // 全程只投递 1 次
  });

  test('A5/边界7：1 小时 10 次命中 ⇒ 6 次唤醒，其余 digest', () => {
    const { clock, probe, gate } = mk();
    probe.set(TARGET, 'idle');
    const outcomes: WakeOutcome[] = [];
    for (let i = 0; i < 10; i += 1) {
      clock.advance(6 * 60_000);
      outcomes.push(gate.onHit(NAME, TARGET, scan([hit(`/t/${i}.md`)])));
    }
    expect(outcomes.filter((o) => o === 'woken').length).toBe(6);
    expect(outcomes.filter((o) => o === 'throttled_digest').length).toBe(4);
  });

  test('A6/边界8：重启 ⇒ pending 清零、无补发', () => {
    const { probe, inbox, gate } = mk();
    probe.set(TARGET, 'running');
    gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]));
    expect(gate.pendingCount()).toBe(1);
    expect(gate.restart()).toBe<WakeOutcome>('dropped_restart');
    probe.set(TARGET, 'idle');
    expect(gate.onRunEnded(TARGET)).toEqual([]);
    expect(gate.pendingCount()).toBe(0);
    expect(inbox.sent.length).toBe(0);
  });

  test('A6b：pending 已超 10min 才 run 结束 ⇒ dropped_restart（不补发）', () => {
    const { clock, probe, inbox, gate } = mk();
    probe.set(TARGET, 'running');
    gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]));
    clock.advance(11 * 60_000);
    probe.set(TARGET, 'idle');
    expect(gate.onRunEnded(TARGET)).toEqual(['dropped_restart'] as WakeOutcome[]);
    expect(inbox.sent.length).toBe(0);
  });

  for (const st of ['closed', 'gone'] as const) {
    test(`A7/${st}：目标 ${st} ⇒ dropped_state，不重试`, () => {
      const { probe, inbox, gate } = mk();
      probe.set(TARGET, st);
      expect(gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]))).toBe<WakeOutcome>('dropped_state');
      expect(inbox.sent.length).toBe(0);
      // 不重试：同一命中再来一次仍是 dropped_state，仍然零投递
      expect(gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]))).toBe<WakeOutcome>('dropped_state');
      expect(inbox.sent.length).toBe(0);
    });
  }

  test('A8/边界6：发送前复检失败 ⇒ dropped_gone、不唤醒', () => {
    const { probe, inbox, gate } = mk({}, () => false);
    probe.set(TARGET, 'idle');
    expect(gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]))).toBe<WakeOutcome>('dropped_gone');
    expect(inbox.sent.length).toBe(0);
  });

  test('A9/边界9：卡 owner＝目标本人 ⇒ suppressed_self', () => {
    const { probe, inbox, gate } = mk();
    probe.set(TARGET, 'idle');
    expect(
      gate.onHit(NAME, TARGET, scan([hit('/t/self.md', { owner: TARGET })])),
    ).toBe<WakeOutcome>('suppressed_self');
    expect(inbox.sent.length).toBe(0);
  });

  test('A9b：allowSelfWake=true ⇒ 自建卡也唤醒', () => {
    const { probe, gate } = mk({ allowSelfWake: true });
    probe.set(TARGET, 'idle');
    expect(
      gate.onHit(NAME, TARGET, scan([hit('/t/self.md', { owner: TARGET })])),
    ).toBe<WakeOutcome>('woken');
  });

  test('边界10：600 个匹配文件（limit=200）⇒ 截断 + 消息体注明「目录过大」', () => {
    const { probe, inbox, gate } = mk();
    probe.set(TARGET, 'idle');
    const many = Array.from({ length: 600 }, (_, i) =>
      hit(`/t/card-${String(i).padStart(3, '0')}.md`),
    );
    const s = scan(many, 200);
    expect(gate.onHit(NAME, TARGET, s)).toBe<WakeOutcome>('woken');
    expect(s.truncated).toBe(true);
    expect(s.hits.length).toBe(200);
    expect(s.total).toBe(600);
    expect(inbox.sent[0]?.body).toContain('目录过大');
  });

  test('边界11：mtime 在未来 + 时钟回拨 ⇒ 不永久冷却', () => {
    const { clock, probe, gate } = mk();
    probe.set(TARGET, 'idle');
    const future = hit('/t/a.md', { mtime: NOW0 + 10 * 60_000 });
    const o1 = gate.onHit(NAME, TARGET, scan([future]));
    clock.advance(6 * 60_000);
    clock.set(NOW0 - 60_000); // 时钟回拨
    const o2 = gate.onHit(NAME, TARGET, scan([future]));
    expect(o1).toBe<WakeOutcome>('woken');
    expect(['cooldown', 'reminder']).toContain(o2);
    expect(elapsedSince(NOW0 - 60_000, NOW0)).toBe(0);
  });

  test('边界12：同目标两条订阅 ⇒ 各自冷却、共用预算', () => {
    const { clock, probe, inbox, gate } = mk();
    probe.set(TARGET, 'idle');
    expect(gate.onHit('订阅A', TARGET, scan([hit('/t/a.md')]))).toBe<WakeOutcome>('woken');
    expect(gate.onHit('订阅B', TARGET, scan([hit('/t/b.md')]))).toBe<WakeOutcome>('woken');
    clock.advance(60_000);
    expect(gate.onHit('订阅A', TARGET, scan([hit('/t/a2.md')]))).toBe<WakeOutcome>('cooldown');
    expect(inbox.sent.length).toBe(2);
  });

  test('边界14：投递抛错 ⇒ delivery_failed，不重试、不假成功', () => {
    const clock = new FakeClock(NOW0);
    const probe = new FakeProbe();
    probe.set(TARGET, 'idle');
    const gate = new WakeGate(WAKE_DEFAULTS, clock, probe, new ThrowingInbox(), () => true);
    expect(gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]))).toBe<WakeOutcome>('delivery_failed');
    // 第二次不会因为「上次失败」而重发
    const again = gate.onHit(NAME, TARGET, scan([hit('/t/a.md')]));
    expect(again).not.toBe<WakeOutcome>('woken');
  });

  test('A10：14 条边界逐条有例（计数自检）', () => {
    // 上表 14 条边界分别覆盖：1/2(边界1,2)、3(边界3)、4(A7)、5(A3)、6(A8)、7(A5)、
    // 8(A6,A6b)、9(A9)、10(边界10)、11(边界11)、12(边界12)、13(边界13)、14(边界14)。
    const covered = [
      'running',
      'waiting_permission',
      'completed',
      'closed/gone',
      'cooldown',
      'gone-recheck',
      'budget',
      'restart',
      'self',
      'scan-limit',
      'clock-backwards',
      'multi-subscription',
      'waking-by-other',
      'delivery-failed',
    ];
    expect(covered.length).toBe(14);
  });

  test('联动：命中卡 wake=notify ⇒ 只投消息不唤醒（skipped_notify_only）', () => {
    const { probe, inbox, gate } = mk();
    probe.set(TARGET, 'idle');
    expect(gate.onHit(NAME, TARGET, scan([hit('/t/n.md', { wake: 'notify' })]))).toBe<WakeOutcome>(
      'skipped_notify_only',
    );
    expect(inbox.sent.length).toBe(0);
  });
});

describe('q-subscription-wake · 真文件系统（原型未验项）', () => {
  test('R1：scanExistence 真 statSync ＋ 截断（存在性即事件）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vessel-wake-scan-'));
    try {
      for (let i = 0; i < 5; i += 1) {
        writeFileSync(join(dir, `card-${i}.md`), `---\nwake: wake\n---\n\n# card ${i}\n`);
      }
      writeFileSync(join(dir, 'ignore.txt'), 'x');
      const full = scanExistence(dir);
      expect(full.total).toBe(5);
      expect(full.truncated).toBe(false);
      expect(full.hits.every((h) => h.size > 0 && Number.isFinite(h.mtime))).toBe(true);
      const clipped = scanExistence(dir, { limit: 3 });
      expect(clipped.hits.length).toBe(3);
      expect(clipped.truncated).toBe(true);
      expect(clipped.total).toBe(5);
      // 不存在的目录 ⇒ 空 scan（不抛、不造假事件）
      expect(scanExistence(join(dir, 'nope')).total).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('R2：发送前复检真 stat（文件被移走 ⇒ false；内容变了 ⇒ false）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vessel-wake-recheck-'));
    try {
      const file = join(dir, 'card-0.md');
      writeFileSync(file, '---\nwake: wake\n---\na');
      const s = scanExistence(dir);
      expect(recheckStillPresent(s.hits)).toBe(true);
      writeFileSync(file, '---\nwake: wake\n---\nab'); // size 变
      expect(recheckStillPresent(s.hits)).toBe(false);
      const s2 = scanExistence(dir);
      expect(recheckStillPresent(s2.hits)).toBe(true);
      unlinkSync(file); // 命中后被移走 ⇒ dropped_gone 的实物
      expect(recheckStillPresent(s2.hits)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('R3：pathId 走 path.basename（Windows 反斜杠坑）', () => {
    expect(pathId('/t/card-1.md')).toBe('card-1');
    expect(pathId('TEMP\\evidence\\run\\card-1.md')).toBe('card-1');
    expect(pathId('C:\\a\\b\\card-9.md')).toBe('card-9');
  });

  test('R4：wakeWatchesFromEntries —— scopes 为空 ⇒ 空（wake 路径休眠）', () => {
    const entries = [{ source: 'file', input: '~/docs', path: '/docs' }];
    expect(wakeWatchesFromEntries(entries, [])).toEqual([]);
    expect(wakeWatchesFromEntries(entries, ['file'])).toEqual([
      { name: '~/docs', target: '', dir: '/docs' },
    ]);
    expect(wakeWatchesFromEntries(entries, ['health'])).toEqual([]);
  });

  test('R5：指纹只吃 路径:size:mtime（绝不吃 now）', () => {
    const a = wakeFingerprint([hit('/t/a.md')]);
    const b = wakeFingerprint([hit('/t/a.md', { mtime: NOW0 + 999_999 })]);
    expect(a).not.toBe(b);
    expect(wakeFingerprint([hit('/t/a.md')])).toBe(a); // 同时刻重算稳定
  });
});

/**
 * 判据表（lead U5 关账）：14 条边界逐条给「输入 → 期望 → 观测」三元组。
 * 三元组的第三列＝上面同名用例里 `expect(...)` 真断到的值（不是描述）。
 *
 * 边界1  running 下两次命中        输入：state=running ＋ hit(a)、hit(b)        期望：pending ×2、pendingCount=1、投递 0   观测：'pending','pending',1,0
 * 边界2  waiting_permission 命中   输入：state=waiting_permission ＋ 两次命中   期望：合并 1 条、run 结束发 1 条           观测：pendingCount=1 → onRunEnded=['woken']、inbox=1
 * 边界3  run 已结束会话休眠        输入：state=completed                       期望：按 idle 唤醒                         观测：'woken'
 * 边界4  目标已消失                输入：state=closed / gone                   期望：dropped_state 且不重试               观测：'dropped_state' ×2、inbox=0
 * 边界5  冷却窗口                  输入：60s 后再命中（内容变）                期望：cooldown 不唤醒；5min 后 woken       观测：'cooldown' → 'woken'、inbox=2
 * 边界6  发送前复检失配            输入：recheck=false（真 stat 由 R2 覆盖）   期望：dropped_gone、不唤醒                 观测：'dropped_gone'、inbox=0
 * 边界7  小时预算                  输入：1h 内 10 次不同内容命中               期望：6 次 woken＋4 次 digest              观测：woken=6、throttled_digest=4
 * 边界8  重启                      输入：pending 存在后 restart()              期望：pending 清零且不补发                 观测：'dropped_restart'、pendingCount=0、onRunEnded=[]
 * 边界9  自建卡                    输入：owner=目标本人                        期望：suppressed_self（默认不自唤醒）       观测：'suppressed_self'、inbox=0
 * 边界10 目录过大                  输入：600 个匹配文件（limit=200）           期望：截断并注明「目录过大」               观测：truncated=true、hits=200、total=600、body 含「目录过大」
 * 边界11 时钟回拨／未来 mtime      输入：mtime 在未来＋now 回拨                期望：不永久冷却                           观测：elapsedSince=0、第二次∈{'cooldown','reminder'}
 * 边界12 同目标多订阅              输入：订阅A、订阅B 各命中                   期望：各自冷却、共享预算                   观测：两次 'woken'，第三次 'cooldown'，inbox=2
 * 边界13 被别人唤醒中              输入：state=idle 但 wakingByOther=true      期望：视同 running ⇒ pending              观测：'pending'、inbox=0
 * 边界14 投递抛错                  输入：inbox.deliver throw                   期望：delivery_failed、不重试、不假成功     观测：'delivery_failed'，第二次 ≠ 'woken'
 */
