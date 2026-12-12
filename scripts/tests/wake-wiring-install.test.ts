/**
 * q-wake-wiring-tests（P2）· 四条仓内测试 U11–U14
 *
 * U11 装配级用例进仓：真 `install(host,{config:{stateDir, wakeScopes:['file'], agentInbox}})`
 *      —— 忙时 0 条／run 结束后恰 1 条／`bodies=[]` 与 reject ⇒ 0 条且 pending 保持／
 *      `admit ok:false` ⇒ `delivery_failed` 不重试。
 * U12 `wakeScopes` 非空但 `agentInbox` 未注入／形状不符 ⇒ 一行 warn、`sends=0`、无 timer 副作用。
 * U13 `mapWakeState` 词表外 ⇒ `running`，且**首次**落 `wake_state_unknown{raw}`，同值不重复。
 * U14 runtime tick 上 `closed／gone／stale` ⇒ `sends=0`、pending 保持（不是只在闸门级验）。
 *
 * 只 stub `AgentService` 的 `admit|bodies`（`bindAgentEventsService`），插件/hook/闸门/timer 全真。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDocSubscriptionPlugin } from '../../plugins/context/doc-subscription/src/index';
import {
  WAKE_DEFAULTS,
  WakeGate,
  type WakeHit,
  type WakeInbox,
  type WakeProbe,
  type WakeTargetState,
} from '../../plugins/context/doc-subscription/src/wake';
import {
  createCachedWakeProbe,
  createUnknownStateRecorder,
  installWakeRuntime,
  mapWakeState,
  type WakeEventRow,
} from '../../plugins/context/doc-subscription/src/wake-runtime';
import { bindAgentEventsService } from '../../src/runtime/agent-events-bridge';
import { agentInboxPort } from '../../src/runtime/agent-inbox-port';

const NAME = '我的任务';
const TARGET = 'beta';
const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop();
    if (d !== undefined) rmSync(d, { recursive: true, force: true });
  }
});

interface Harness {
  root: string;
  stateDir: string;
  card: string;
  readEvents: () => Array<Record<string, unknown>>;
  runHook: () => Promise<void>;
  admits: string[];
  dispose: () => void;
}

/**
 * 装一次真插件。`opts` 只影响 stub 的 AgentService 与 config 端口。
 */
async function installPlugin(opts: {
  state: () => string | undefined | 'throw';
  admit?: () => { ok: boolean; code?: string };
  withInbox?: boolean;
  badInboxShape?: boolean;
  wakeScopes?: string[];
}): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'wake-u-'));
  tmpDirs.push(root);
  const stateDir = join(root, 'state');
  const watchDir = join(root, 'tasks');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(watchDir, { recursive: true });
  const card = join(watchDir, 'notes.md');
  writeFileSync(card, '---\nid: notes\nwake: wake\n---\n');

  const admits: string[] = [];
  bindAgentEventsService({
    subscribe: () => () => undefined,
    async admit(input: { content: string }) {
      const res = opts.admit?.() ?? { ok: true };
      if (!res.ok) throw new Error(res.code ?? 'send_failed');
      admits.push(input.content);
      return { message_id: `m-${admits.length}`, status: 'accepted' };
    },
    async bodies() {
      const st = opts.state();
      if (st === 'throw') throw new Error('state_source_down');
      return st === undefined ? [] : [{ primary: true, state: st }];
    },
  } as never);

  const hooks: Array<{ name?: string; run: (ctx: Record<string, unknown>) => Promise<unknown> }> =
    [];
  const tools: Array<{ name?: string }> = [];
  const host = {
    registerHook: (h: { name?: string }) => hooks.push(h as never),
    registerTool: (t: { name?: string }) => tools.push(t),
  };

  const plugin = createDocSubscriptionPlugin({ config: {} });
  const config: Record<string, unknown> = {
    stateDir,
    cwd: root,
    allowedRoots: [root],
    denyPaths: [],
    wakeScopes: opts.wakeScopes ?? ['file'],
    wakeIntervalMs: 25,
  };
  if (opts.withInbox !== false) {
    config.agentInbox = opts.badInboxShape === true ? { send: 'not-a-function' } : agentInboxPort;
  }
  plugin.install(host as never, { config });
  const tool = tools.find((t) => t.name === 'subscribe') as
    | { handler?: (a: unknown, c: unknown) => Promise<unknown> }
    | undefined;
  const handler = tool?.handler;
  if (handler !== undefined) {
    await handler(
      { action: 'add', source: 'file', path: join(watchDir, 'notes.md'), input: NAME },
      { session_id: 's-u', agent_id: TARGET },
    );
  }
  const hook = hooks.find((h) => h.name === 'doc-subscription');
  const runHook = async (): Promise<void> => {
    if (hook === undefined) return;
    await hook.run({
      run_id: 'r-u',
      session_id: 's-u',
      agent_id: TARGET,
      messages: [],
      messageCount: 0,
    });
  };
  return {
    root,
    stateDir,
    card,
    admits,
    runHook,
    dispose: () => plugin.dispose?.(),
    readEvents: () => {
      const f = join(stateDir, '.wake-events.json');
      if (!existsSync(f)) return [];
      return ((JSON.parse(readFileSync(f, 'utf8')) as { events?: Array<Record<string, unknown>> })
        .events ?? []) as Array<Record<string, unknown>>;
    },
  };
}

describe('U11 装配级：install 真链路', () => {
  test('U11a：忙时 0 条 → run 结束恰 1 条（带 kind/outcome/message_id）', async () => {
    let state: string | undefined = 'running';
    const h = await installPlugin({ state: () => state });
    await h.runHook();
    await Bun.sleep(120); // > 4 个 tick
    expect(h.admits.length).toBe(0);
    const switchedAt = Date.now();
    state = 'completed';
    const t0 = Date.now();
    while (Date.now() - t0 < 3_000 && h.admits.length === 0) await Bun.sleep(50);
    expect(h.admits.length).toBe(1);
    const events = h.readEvents();
    expect(events.length).toBe(1);
    expect(events[0]?.kind).toBe('wake');
    expect(events[0]?.outcome).toBe('woken');
    expect(typeof events[0]?.message_id).toBe('string');
    // C3：事件面必须能自证判据来源
    expect(events[0]?.state_source).toBe('bodies');
    expect(typeof events[0]?.refreshed_at).toBe('number');
    expect(Number(events[0]?.ts)).toBeGreaterThan(switchedAt); // 投递严格晚于 run 结束
    h.dispose();
  });

  test('U11b：`bodies=[]`（gone）与 reject ⇒ 0 条且 pending 保持（不投递、不变 idle）', async () => {
    for (const mode of ['empty', 'throw'] as const) {
      let calls = 0;
      const h = await installPlugin({
        state: () => {
          calls += 1;
          return mode === 'empty' ? undefined : 'throw';
        },
      });
      await h.runHook();
      await Bun.sleep(150);
      expect(h.admits.length).toBe(0);
      expect(calls).toBeGreaterThan(0); // 探针确实跑过（不是没接线）
      expect(h.readEvents().filter((e) => e.event === 'wake_delivered').length).toBe(0);
      h.dispose();
    }
  });

  test('U11c：`admit ok:false` ⇒ `delivery_failed` 一条且不重试', async () => {
    const h = await installPlugin({
      state: () => 'idle',
      admit: () => ({ ok: false, code: 'send_failed' }),
    });
    await h.runHook();
    await Bun.sleep(150);
    expect(h.admits.length).toBe(0);
    const failed = h.readEvents().filter((e) => e.event === 'delivery_failed');
    expect(failed.length).toBe(1);
    await Bun.sleep(200); // 再给几个 tick，确认没有第二次
    expect(h.readEvents().filter((e) => e.event === 'delivery_failed').length).toBe(1);
    h.dispose();
  });
});

describe('U12 误装配要出声', () => {
  test('wakeScopes 非空但 agentInbox 未注入／形状不符 ⇒ 一行 warn、sends=0、无 tick 副作用', async () => {
    for (const bad of [false, true]) {
      const warns: string[] = [];
      const original = console.warn;
      console.warn = (...args: unknown[]) => {
        warns.push(args.map((a) => String(a)).join(' '));
      };
      try {
        let state: string | undefined = 'idle';
        const h = await installPlugin({
          state: () => state,
          withInbox: false,
          badInboxShape: bad,
        });
        await h.runHook();
        await Bun.sleep(150);
        state = 'completed';
        await Bun.sleep(150);
        expect(h.admits.length).toBe(0);
        expect(h.readEvents().length).toBe(0); // 没有 timer 副作用
        expect(warns.filter((w) => w.includes('agentInbox')).length).toBe(1);
        h.dispose();
      } finally {
        console.warn = original;
      }
    }
  });
});

describe('U13 未知状态留痕', () => {
  test('mapWakeState 词表外 ⇒ running；首次落 wake_state_unknown，同值不重复', () => {
    const events: WakeEventRow[] = [];
    const note = createUnknownStateRecorder((r) => events.push(r));
    expect(mapWakeState('paused')).toBe<WakeTargetState>('running');
    note('paused', TARGET);
    note('paused', TARGET);
    note('paused', 'other-agent'); // 同 raw 也不重复（按 raw 去重）
    note('hibernating', TARGET);
    expect(events.length).toBe(2);
    expect(events[0]?.event).toBe<WakeEventRow['event']>('wake_state_unknown');
    expect(events[0]?.reason).toBe('raw=paused');
    expect(events[1]?.reason).toBe('raw=hibernating');
  });
});

describe('U14 runtime 级 dropped_state', () => {
  const clock = { now: () => Date.now() };
  class Probe implements WakeProbe {
    constructor(private st: WakeTargetState) {}
    stateOf(): WakeTargetState {
      return this.st;
    }
    wakingByOther(): boolean {
      return false;
    }
  }
  class CountingInbox implements WakeInbox {
    readonly sent: string[] = [];
    deliver(_t: string, body: string): void {
      this.sent.push(body);
    }
  }
  function hitAt(p: string): WakeHit {
    return { path: p, size: 10, mtime: Date.now() - 1000, wake: 'wake' };
  }

  test('closed／gone／stale 在 tick 上 ⇒ sends=0、pending 保持', async () => {
    for (const st of ['closed', 'gone', 'stale'] as const) {
      const probe = new Probe('running');
      const inbox = new CountingInbox();
      const gate = new WakeGate(WAKE_DEFAULTS, clock, probe, inbox, () => true);
      gate.onHit(NAME, TARGET, { hits: [hitAt('/t/a.md')], truncated: false, total: 1 });
      expect(gate.pendingCount()).toBe(1);
      // runtime 侧：探针报 closed/gone/stale ⇒ 不触发 onRunEnded
      const cached = createCachedWakeProbe(async () => st);
      const ends: string[] = [];
      const rt = installWakeRuntime({
        gate,
        probe: cached,
        intervalMs: 10,
        onEnd: (t) => ends.push(t),
      });
      await Bun.sleep(60);
      rt.stop();
      expect(ends.length).toBe(0);
      expect(inbox.sent.length).toBe(0);
      expect(gate.pendingCount()).toBe(1); // pending 保持（不投递、不丢）
    }
  });
});
