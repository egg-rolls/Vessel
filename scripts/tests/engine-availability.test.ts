/**
 * R-33（P0 止血）三态自愈单测：`EngineAvailability` 纯状态机的行为契约。
 *
 * 修前红（锚 supervisor.ts:129-135）：预算尽即永久 disabled、无自愈路径、状态
 * 只有布尔 disabled。本测试锁四裁点①的硬参数（architect 2026-12-10）：
 *  - 状态序列 running→degraded→suspended，每跳发状态事件（负控：静默跳变 FAIL）；
 *  - suspended 退避 30s→1m→5m→15m→30m cap；
 *  - 30min 滑窗 K≤4（防重启风暴，有界非永久）；
 *  - 快速预算 ≤3/10min 原样保留，任一成功回 running 清零快速预算；
 *  - 两窗正交：suspended 慢退避不占用 fast 预算，恢复后 fast 预算从零计。
 */
import { describe, expect, it } from 'bun:test';
import {
  DEFAULT_SUSPEND_BACKOFF_MS,
  DEFAULT_SUSPEND_MAX_ATTEMPTS,
  DEFAULT_SUSPEND_WINDOW_MS,
  EngineAvailability,
  type EngineAvailabilityEvent,
} from '../../src/tools-engine/availability';

type MachineConfig = {
  restartWindowMs: number;
  maxRestarts: number;
  restartDelayMs: number;
  now: () => number;
  onEvent?: (event: EngineAvailabilityEvent) => void;
  suspendBackoffMs?: readonly number[];
  suspendWindowMs?: number;
  suspendMaxAttempts?: number;
};

function harness(overrides: Partial<MachineConfig> = {}) {
  let t = 1_000_000;
  const events: EngineAvailabilityEvent[] = [];
  const now = () => t;
  const machine = new EngineAvailability({
    restartWindowMs: 10 * 60_000,
    maxRestarts: 3,
    restartDelayMs: 1_000,
    now,
    onEvent: (event: EngineAvailabilityEvent) => events.push(event),
    ...overrides,
  });
  return {
    machine,
    events,
    now,
    advance: (ms: number) => {
      t += ms;
    },
    get t() {
      return t;
    },
  };
}

const KIND = 'start_failed' as const;

describe('EngineAvailability 三态序列与事件', () => {
  it('running→degraded→suspended 每跳发事件（fail-loud 非静默）', () => {
    const h = harness();
    expect(h.machine.current).toBe('degraded');

    // 首次成功启动：静默回 running（不把引导期的初始 degraded 当故障播报）。
    h.machine.noteSuccess();
    expect(h.machine.current).toBe('running');
    expect(h.events).toHaveLength(0);

    // 快速预算 ≤3/10min：前 3 次失败排 fast 重试，第 4 次耗尽进 suspended。
    for (let i = 1; i <= 3; i += 1) {
      expect(h.machine.noteFailure(KIND, `boom-${i}`)).toEqual({
        kind: 'fast_retry',
        delayMs: 1_000,
      });
      expect(h.machine.current).toBe('degraded');
      h.advance(1_000);
    }
    const fourth = h.machine.noteFailure(KIND, 'boom-4');
    expect(fourth.kind).toBe('suspend');
    expect(h.machine.current).toBe('suspended');

    const states = h.events.map((event) => `${event.previous}->${event.state}`);
    // 负控：静默跳变（无事件）即 FAIL。
    expect(states).toEqual(['running->degraded', 'degraded->suspended']);
    expect(h.events[0]?.last_failure?.kind).toBe(KIND);
    expect(h.events[1]?.next_retry_at).toBeGreaterThan(h.t);
  });

  it('suspended 退避曲线 30s→1m→5m→15m→30m cap', () => {
    expect(DEFAULT_SUSPEND_BACKOFF_MS).toEqual([30_000, 60_000, 300_000, 900_000, 1_800_000]);
    const h = harness();
    h.machine.noteSuccess();
    let suspended: ReturnType<typeof h.machine.noteFailure> | undefined;
    for (let i = 0; i < 4; i += 1) {
      h.advance(1_000);
      suspended = h.machine.noteFailure(KIND, `boom-${i}`);
    }
    expect(h.machine.current).toBe('suspended');
    // 进入 suspended 的首次慢重试 = 曲线首档 30s。
    expect(suspended).toEqual({ kind: 'suspend', delayMs: 30_000 });

    const delays: number[] = [];
    for (let attempt = 0; attempt < 6; attempt += 1) {
      // 计时器触发：先记一次慢尝试，再让该次尝试失败（仍在 suspended）。
      h.machine.noteSuspendAttempt();
      h.advance(1_000);
      const decision = h.machine.noteFailure(KIND, `retry-${attempt}`);
      expect(decision.kind).toBe('suspend');
      delays.push(decision.delayMs);
      h.advance(decision.delayMs);
    }
    expect(delays).toEqual([60_000, 300_000, 900_000, 1_800_000, 1_800_000, 1_800_000]);
  });

  it('30min 滑窗 K≤4：窗口内慢尝试达上限后推迟到最老尝试滑出窗口', () => {
    const h = harness({
      suspendWindowMs: 100_000,
      suspendMaxAttempts: 4,
      suspendBackoffMs: [1_000],
    });
    h.machine.noteSuccess();
    for (let i = 0; i < 4; i += 1) {
      h.advance(1_000);
      h.machine.noteFailure(KIND, `boom-${i}`);
    }
    // 快速排满 4 次慢尝试（每次间隔 0，便于触发窗口守卫）。
    for (let i = 0; i < DEFAULT_SUSPEND_MAX_ATTEMPTS; i += 1) {
      h.machine.noteSuspendAttempt();
    }
    h.advance(3);
    const decision = h.machine.noteFailure(KIND, 'retry');
    expect(decision.kind).toBe('suspend');
    // 最老尝试在 window 起点，须等它滑出 100s 窗口，而不是复用 1s 退避。
    expect(decision.delayMs).toBeGreaterThanOrEqual(100_000 - 3);
    // 有界非永久：仍返回 retry 决策（不是「永久停止」）。
    expect(h.machine.current).toBe('suspended');
  });

  it('默认窗口参数：30min 窗 · K=4 · 曲线累计前四次 ≤30min', () => {
    expect(DEFAULT_SUSPEND_WINDOW_MS).toBe(30 * 60_000);
    expect(DEFAULT_SUSPEND_MAX_ATTEMPTS).toBe(4);
    const cumulative = DEFAULT_SUSPEND_BACKOFF_MS.slice(0, 4).reduce((a, b) => a + b, 0);
    expect(cumulative).toBeLessThanOrEqual(DEFAULT_SUSPEND_WINDOW_MS);
  });
});

describe('快速预算与自愈边界', () => {
  it('任一成功回 running 清零快速预算（不累积历史失败）', () => {
    const h = harness();
    h.machine.noteSuccess();
    // 3 次失败（用满 fast 预算）后成功。
    for (let i = 1; i <= 3; i += 1) {
      h.advance(1_000);
      h.machine.noteFailure(KIND, `fail-${i}`);
    }
    h.advance(1_000);
    h.machine.noteSuccess();
    expect(h.machine.current).toBe('running');
    expect(h.machine.snapshot.next_retry_at).toBeUndefined();

    // 预算已清零：再 3 次失败仍 fast_retry（若不清零，第 1 次就会因累计 ≥3 进 suspended）。
    for (let i = 1; i <= 3; i += 1) {
      h.advance(1_000);
      expect(h.machine.noteFailure(KIND, `after-${i}`).kind).toBe('fast_retry');
    }
    h.advance(1_000);
    expect(h.machine.noteFailure(KIND, 'after-4').kind).toBe('suspend');
  });

  it('suspended 慢退避与快速预算正交：慢尝试失败不触发 fast 预算判断', () => {
    const h = harness();
    h.machine.noteSuccess();
    for (let i = 0; i < 4; i += 1) {
      h.advance(1_000);
      h.machine.noteFailure(KIND, `boom-${i}`);
    }
    expect(h.machine.current).toBe('suspended');
    // 大量慢尝试始终留在 suspended（自愈中），不静默永久停。
    for (let i = 0; i < 10; i += 1) {
      h.machine.noteSuspendAttempt();
      h.advance(1_000);
      const decision = h.machine.noteFailure(KIND, 'slow');
      expect(decision.kind).toBe('suspend');
      expect(h.machine.current).toBe('suspended');
      h.advance(decision.delayMs);
    }
  });
});

describe('EngineSupervisor 三态投影（不 spawn）', () => {
  it('未 start 时 status=degraded、disabled=false、transport.active=false、拒绝计入 unavailable_rejections', async () => {
    const { createEngineSupervisor } = await import('../../src/tools-engine/supervisor');
    const ENGINE_ERROR_STUB = 'engine_unavailable';
    const supervisor = createEngineSupervisor({
      entryPath: '/nonexistent/entry.ts',
      rootDir: '/nonexistent',
      dataDir: '/nonexistent',
      onToolCallback: async () => undefined,
      onEngineNotification: () => {},
      onReady: () => {},
    });
    // 三态投影（负控：旧代码无 status() ⇒ 直接 TypeError）。
    expect(supervisor.status()).toEqual({
      state: 'degraded',
      restarts: 0,
      unavailable_rejections: 0,
    });
    // 旧 disabled getter 兼容：未 suspended ⇒ false。
    expect(supervisor.disabled).toBe(false);
    expect(supervisor.transport.active).toBe(false);
    // fail-closed：非 running 一律 engine_unavailable，并累计降级事实。
    await expect(supervisor.transport.request('noop', {})).rejects.toThrow(ENGINE_ERROR_STUB);
    expect(supervisor.status().unavailable_rejections).toBe(1);
    await supervisor.stop();
  });
});

describe('findCoreDisableAttempt（hot-apply 第一闸·纯函数）', () => {
  it('core 从启用置显式关 ⇒ 命中（条目缺省 = 启用）', async () => {
    const { CORE_PLUGINS, findCoreDisableAttempt } = await import('../../src/plugin/core-plugins');
    expect(CORE_PLUGINS).toContain('engine-client');
    expect(CORE_PLUGINS).toContain('basic-tools');
    expect(findCoreDisableAttempt(undefined, [{ name: 'engine-client', enabled: false }])).toEqual({
      plugin: 'engine-client',
    });
    expect(
      findCoreDisableAttempt(
        [{ name: 'basic-tools', enabled: true }],
        [{ name: 'basic-tools', enabled: false }],
      ),
    ).toEqual({ plugin: 'basic-tools' });
  });

  it('负控：重开 core / 关非 core / 条目整体缺省（覆盖层=启用）都不命中', async () => {
    const { findCoreDisableAttempt } = await import('../../src/plugin/core-plugins');
    // 从关改开。
    expect(
      findCoreDisableAttempt(
        [{ name: 'engine-client', enabled: false }],
        [{ name: 'engine-client', enabled: true }],
      ),
    ).toBeUndefined();
    // 关非 core 插件。
    expect(
      findCoreDisableAttempt(
        [{ name: 'engine-client', enabled: true }],
        [
          { name: 'engine-client', enabled: true },
          { name: 'media', enabled: false },
        ],
      ),
    ).toBeUndefined();
    // core 条目从 after 消失 ⇒ 覆盖层语义仍启用，不算 disable。
    expect(findCoreDisableAttempt([{ name: 'engine-client', enabled: true }], [])).toBeUndefined();
    // 前后都关（held）不是 transition。
    expect(
      findCoreDisableAttempt(
        [{ name: 'engine-client', enabled: false }],
        [{ name: 'engine-client', enabled: false }],
      ),
    ).toBeUndefined();
  });
});

describe('health.get additive engine 块（R-33 可见性）', () => {
  async function healthHandler(engineStatus?: () => unknown) {
    const { createConfigMethods } = await import('../../packages/serve/src/gateway/methods/config');
    const deps = {
      defaultTenantId: 't',
      runtimeSnapshot: () => ({}),
      methodTable: () => new Map(),
      toolDescriptions: () => [],
      plugins: () => [],
      pluginHost: () => undefined,
      clientCount: () => 0,
      latestSeq: () => 0,
      protocolInfo: { name: 'vessel.gateway', version: 1, min: 1, features: [] },
      nodeInfo: () => ({
        node_id: 'n',
        name: 'n',
        pid: 1,
        started_at: 0,
        endpoint: '',
        role: 'standalone',
        status: 'idle',
        capabilities: { tools: [], max_concurrency: 1, protocol: 1 },
      }),
      startedAt: 0,
      ...(engineStatus !== undefined ? { engineStatus } : {}),
    };
    const methods = createConfigMethods(deps as never);
    const health = methods.find((method) => method.name === 'health.get');
    if (health === undefined) throw new Error('health.get missing');
    return (health.handler as unknown as () => Record<string, unknown>)();
  }

  it('注入投影 ⇒ engine 块含真实三态（缺省 dep ⇒ 无 engine 块）', async () => {
    const withEngine = await healthHandler(() => ({
      state: 'suspended',
      next_retry_at: 123,
      last_failure: { at: 100, kind: 'exit', message: 'boom' },
      restarts: 2,
      unavailable_rejections: 5,
    }));
    expect(withEngine.engine).toEqual({
      state: 'suspended',
      next_retry_at: 123,
      last_failure: { at: 100, kind: 'exit', message: 'boom' },
      restarts: 2,
      unavailable_rejections: 5,
    });
    const without = await healthHandler();
    expect(without.engine).toBeUndefined();
  });
});

describe('factoryPluginDisplayEnabled 显示真实性（ops e1e9434f）', () => {
  it('无口径的工厂插件（engine-client 恒装配）显示 unknown 而非 false', async () => {
    const { factoryPluginDisplayEnabled } = await import('../../src/plugin/plugin-config');
    // 反例锚 default:return false —— 修后必须 undefined（unknown），绝不恒 false。
    expect(factoryPluginDisplayEnabled({} as never, 'engine-client')).toBeUndefined();
    expect(factoryPluginDisplayEnabled({} as never, 'some-factory-plugin')).toBeUndefined();
    // 有真实门控的工厂插件仍读装配语义（不误伤）。
    expect(
      factoryPluginDisplayEnabled({ mcpServers: { a: { enabled: true } } } as never, 'mcp-client'),
    ).toBe(true);
    expect(
      factoryPluginDisplayEnabled({ mcpServers: { a: { enabled: false } } } as never, 'mcp-client'),
    ).toBe(false);
  });
});

describe('MINIMAL_HOST_TOOLS 永不 wireTool（引擎挂时仍可用）', () => {
  it('read/grep/inbox 不 wire；edit/write/bash 仍委托引擎', async () => {
    const { MINIMAL_HOST_TOOLS, syncBasicToolsEngineWiring } = await import(
      '../../src/tools-engine/wiring'
    );
    const wired: string[] = [];
    const unwired: string[] = [];
    const client = {
      wireTool: (def: { name: string }) => wired.push(def.name),
      unwireTool: (name: string) => unwired.push(name),
    };
    const defs = ['read', 'grep', 'inbox', 'edit', 'write', 'bash'].map((name) => ({ name }));
    const host = { getTool: (name: string) => defs.find((def) => def.name === name) };
    syncBasicToolsEngineWiring(client as never, host as never, {});
    expect(MINIMAL_HOST_TOOLS).toEqual(['read', 'grep', 'inbox']);
    for (const name of MINIMAL_HOST_TOOLS) {
      expect(wired).not.toContain(name);
      expect(unwired).toContain(name);
    }
    expect([...wired].sort()).toEqual(['bash', 'edit', 'write']);
  });
});

describe('池三态聚合 derivePoolAvailabilityState（R-33·与 child 同语义）', () => {
  it('全可用 running / 部分 degraded / 无可用或路由空 suspended', async () => {
    const { derivePoolAvailabilityState } = await import(
      '../../plugins/tools/engine-client/src/pool'
    );
    expect(derivePoolAvailabilityState(0, 0)).toBe('suspended');
    expect(derivePoolAvailabilityState(2, 2)).toBe('running');
    expect(derivePoolAvailabilityState(2, 1)).toBe('degraded');
    expect(derivePoolAvailabilityState(2, 0)).toBe('suspended');
    // 负控：degraded 不得被误判为 running（部分可用仍有服务面但容量降级）。
    expect(derivePoolAvailabilityState(3, 2)).toBe('degraded');
  });
});

describe('R-33 静默死亡修复：child exited(expected=true) 仍自愈', () => {
  it('心跳超时→terminate→expected=true 退出 ⇒ degraded＋事件＋排 respawn；stop 后不再自愈', async () => {
    const { createEngineSupervisor } = await import('../../src/tools-engine/supervisor');
    const exits: Array<(info: unknown) => void> = [];
    let spawns = 0;
    const fakeSpawn = (hooks: { onExit: (info: unknown) => void }) => {
      exits.push(hooks.onExit);
      spawns += 1;
      let status = 'new';
      return {
        get status() {
          return status;
        },
        start() {
          status = 'active';
          return Promise.resolve();
        },
        terminate() {
          status = 'stopped';
          return Promise.resolve();
        },
        engineRequest: () => Promise.resolve({}),
        engineNotify: () => {},
      };
    };
    const events: Array<{ state: string }> = [];
    const supervisor = createEngineSupervisor({
      entryPath: '/nonexistent',
      rootDir: '/nonexistent',
      dataDir: '/nonexistent',
      onToolCallback: () => Promise.resolve(undefined),
      onEngineNotification: () => {},
      onReady: () => {},
      spawnChild: fakeSpawn as never,
      restartDelayMs: 1_000,
      onStateChange: (event) => events.push({ state: event.state }),
    });
    await supervisor.start();
    expect(supervisor.status().state).toBe('running');
    expect(events).toHaveLength(0); // 引导期静默（不把初始 degraded 当故障）

    // 复现今日 04:29：heartbeat timeout → fail() → terminate() → exit expected=true。
    exits[0]?.({
      code: 143,
      signal: null,
      expected: true,
      errorCode: 'plugin_timeout',
      message: 'plugin.heartbeat timed out after 15000ms',
    });
    // 负控：若仍按 info.expected 短路，state 会停在 running 且无事件（旧 bug）。
    expect(supervisor.status().state).toBe('degraded');
    expect(events.map((event) => event.state)).toContain('degraded');

    // stop() 唯一永久止：此后再退出不得自愈/不得新 spawn。
    const spawnsBeforeStop = spawns;
    await supervisor.stop();
    exits[0]?.({ code: 0, signal: null, expected: true });
    expect(spawns).toBe(spawnsBeforeStop);
  });
});
