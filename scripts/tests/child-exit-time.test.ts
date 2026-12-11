/**
 * M3（q-child-exit-detection-latency）：`died_at` **真退出捕获**回归锁。
 *
 * 缺陷（architect 闸2 §9.1=A 已批）：`last_failure.at` 原为检测时刻（`Date.now()`），
 * 与事件 `at`（observed_at）恒等 ⇒ `died_at ≡ observed_at` 别名、零独立信息（负控②
 * 语义违例）。本测试锁四条：
 *  - ① `win-exit-time`：win32 真退出时刻可读（`ExitTime` ∈ (spawnAt, now]）；已死 pid
 *    开句柄返回 null（**句柄必须 spawn 时开**的唯一理由）；
 *  - ② `availability.noteFailure(kind,msg,at)`：number 覆盖 / null 省略 at / undefined＝now，
 *    且**真退出时刻绝不参与计时决策**（next_retry_at 仍以内部 now 计）——architect 亲核无回归；
 *  - ③ `supervisor` 透传：`onExit({exitedAt:X})` ⇒ 事件 `last_failure.at === X`；
 *    `exitedAt:null` ⇒ `last_failure.at === undefined`（unknown 形态·不得回落检测时刻）；
 *  - ④ `ChildPluginProcess` 端到端：真实 spawn → 短命子进程退出 ⇒ `onExit` 收到
 *    `exitedAt` 为 number（win32）/ null（非 win32），**恒有该字段**（显式 unknown 而非未尝试）。
 */
import { describe, expect, it } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const IS_WIN = process.platform === 'win32';

describe('① win-exit-time（win32 真退出时刻）', () => {
  it('spawn 存活时开句柄 → 退出后读 ExitTime ∈ (spawnAt, now]（非 win32 恒 null）', async () => {
    const { openExitHandle, readExitTimeMs, closeExitHandle, filetimeToUnixMs } = await import(
      '../../packages/serve/src/plugin-host/win-exit-time'
    );
    // 纯换算：FILETIME(100ns since 1601) → unix ms；0 ⇒ null（未退出，不得当 1601 年）。
    expect(filetimeToUnixMs(0n)).toBeNull();
    expect(filetimeToUnixMs((11_644_473_600_000n + 12_345n) * 10_000n)).toBe(12_345);

    const spawnAt = Date.now();
    const child = Bun.spawn([process.execPath, '-e', 'setTimeout(() => {}, 30)'], {
      stdout: 'ignore',
      stderr: 'ignore',
    });
    const handle = openExitHandle(child.pid);
    if (!IS_WIN) {
      // 非 win32：不 dlopen ⇒ null（下游 died_at='unknown'），不得编造时刻。
      expect(handle).toBeNull();
      expect(readExitTimeMs(handle)).toBeNull();
      await child.exited;
      closeExitHandle(handle);
      return;
    }
    expect(handle).not.toBeNull();
    // 存活时 ExitTime 未写 ⇒ null（不是 0/1601 年）。
    expect(readExitTimeMs(handle)).toBeNull();
    await child.exited;
    const exitedAt = readExitTimeMs(handle);
    closeExitHandle(handle);
    expect(typeof exitedAt).toBe('number');
    if (typeof exitedAt !== 'number') throw new Error('exitedAt missing on win32');
    expect(exitedAt).toBeGreaterThanOrEqual(spawnAt);
    expect(exitedAt).toBeLessThanOrEqual(Date.now() + 1_000);

    // 已死 pid：OpenProcess 返回 null ⇒ 时刻不可得（这就是「句柄必须 spawn 时开」的原因）。
    expect(openExitHandle(999_999_999)).toBeNull();
    // 幂等：重复关闭为 no-op（无双重关闭）。
    closeExitHandle(handle);
  });

  it('负控：文件系统时换算必须用 FILETIME 偏移（错用 unix 秒 ⇒ 恒不成立）', async () => {
    const { filetimeToUnixMs } = await import('../../packages/serve/src/plugin-host/win-exit-time');
    const nowMs = 1_800_000_000_000;
    const ft = (BigInt(nowMs) + 11_644_473_600_000n) * 10_000n;
    expect(filetimeToUnixMs(ft)).toBe(nowMs);
    // 漏偏移 ⇒ 差 11644473600000ms（39 世纪级偏差）⇒ 本断言必红。
    expect(Math.abs((filetimeToUnixMs(ft) ?? 0) - nowMs)).toBeLessThan(1);
  });
});

describe('② availability.noteFailure(at) 记录口径（计时不受真退出影响）', () => {
  const NOW = 1_000_000;

  function harness() {
    return import('../../src/tools-engine/availability').then(({ EngineAvailability }) => {
      const events: Array<{ last_failure?: { at?: number; kind: string } }> = [];
      const machine = new EngineAvailability({
        restartWindowMs: 10 * 60_000,
        maxRestarts: 3,
        restartDelayMs: 1_000,
        now: () => NOW,
        onEvent: (event) => events.push(event as never),
      });
      return { machine, events };
    });
  }

  it('number ⇒ at=真退出；null ⇒ 省略 at（unknown）；undefined ⇒ 检测时刻 now', async () => {
    const { machine, events } = await harness();
    const TRUE_EXIT = 900_000; // 真退出早于检测时刻 100s
    machine.noteSuccess(); // → running（引导期静默不发事件）；故障事件才带 last_failure

    const decision = machine.noteFailure('exit', 'exit code 143', TRUE_EXIT);
    expect(machine.snapshot.last_failure).toEqual({
      at: TRUE_EXIT,
      kind: 'exit',
      message: 'exit code 143',
    });
    // ★真退出绝不喂进计时：退避按内部 now 计，不按 at。
    expect(decision).toEqual({ kind: 'fast_retry', delayMs: 1_000 });
    expect(machine.snapshot.next_retry_at).toBe(NOW + 1_000);
    expect(events.at(-1)?.last_failure?.at).toBe(TRUE_EXIT);

    // null ⇒ 退出发生但真退出不可得：省略 at（不得回落现在时刻，否则又是恒等别名）。
    machine.noteFailure('exit', 'exit code 143', null);
    expect(machine.snapshot.last_failure).toEqual({ kind: 'exit', message: 'exit code 143' });
    expect('at' in (machine.snapshot.last_failure ?? {})).toBe(false);

    // undefined（start_failed 无进程退出）⇒ 现行为 now。
    machine.noteFailure('start_failed', 'spawn failed');
    expect(machine.snapshot.last_failure?.at).toBe(NOW);
  });

  it('负控：真退出时刻若被喂进计时，next_retry_at 会按旧时刻漂移', async () => {
    const { machine } = await harness();
    const TRUE_EXIT = NOW - 60 * 60_000; // 真退出比检测早 1h
    // 四次失败（maxRestarts=3 ⇒ 第 4 次预算尽进 suspended 30s 档）。
    machine.noteFailure('exit', 'a', TRUE_EXIT);
    machine.noteFailure('exit', 'b', TRUE_EXIT);
    machine.noteFailure('exit', 'c', TRUE_EXIT);
    const fourth = machine.noteFailure('exit', 'd', TRUE_EXIT);
    expect(fourth).toEqual({ kind: 'suspend', delayMs: 30_000 });
    expect(machine.current).toBe('suspended');
    // ★计时口径＝内部 now：30s 从**检测时刻**起算，不是从真退出时刻起算。
    expect(machine.snapshot.next_retry_at).toBe(NOW + 30_000);
    expect(machine.snapshot.next_retry_at).not.toBe(TRUE_EXIT + 30_000);
    // 但记录口径仍是真退出（两者可并存且互不影响）。
    expect(machine.snapshot.last_failure?.at).toBe(TRUE_EXIT);
  });
});

describe('③ supervisor 透传 exitedAt → last_failure.at', () => {
  async function boot() {
    const { createEngineSupervisor } = await import('../../src/tools-engine/supervisor');
    const exits: Array<(info: unknown) => void> = [];
    const events: Array<{ state: string; last_failure?: { at?: number } }> = [];
    const fakeSpawn = (hooks: { onExit: (info: unknown) => void }) => {
      exits.push(hooks.onExit);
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
    const supervisor = createEngineSupervisor({
      entryPath: '/nonexistent',
      rootDir: '/nonexistent',
      dataDir: '/nonexistent',
      onToolCallback: () => Promise.resolve(undefined),
      onEngineNotification: () => {},
      onReady: () => {},
      spawnChild: fakeSpawn as never,
      restartDelayMs: 1_000,
      onStateChange: (event) => events.push(event as never),
    });
    await supervisor.start();
    return { supervisor, exits, events };
  }

  it('number ⇒ last_failure.at=真退出；null ⇒ 省略；缺省 ⇒ 检测时刻（R-33 语义不回归）', async () => {
    const { supervisor, exits, events } = await boot();
    const TRUE_EXIT = 1_700_000_000_123;
    exits[0]?.({ code: 143, signal: null, expected: true, exitedAt: TRUE_EXIT });
    expect(supervisor.status().state).toBe('degraded');
    expect(supervisor.status().last_failure?.at).toBe(TRUE_EXIT);
    expect(events.at(-1)?.last_failure?.at).toBe(TRUE_EXIT);
    await supervisor.stop();

    const nullCase = await boot();
    nullCase.exits[0]?.({ code: 1, signal: null, expected: true, exitedAt: null });
    expect(nullCase.supervisor.status().state).toBe('degraded');
    expect(nullCase.supervisor.status().last_failure).toBeDefined();
    expect(nullCase.supervisor.status().last_failure?.at).toBeUndefined();
    await nullCase.supervisor.stop();

    // 假 child 不传 exitedAt（未尝试捕获）⇒ 回落检测时刻（现行为）。
    const legacy = await boot();
    const before = Date.now();
    legacy.exits[0]?.({ code: 1, signal: null, expected: true });
    const at = legacy.supervisor.status().last_failure?.at;
    expect(typeof at).toBe('number');
    expect(at ?? 0).toBeGreaterThanOrEqual(before);
    await legacy.supervisor.stop();
  });
});

describe('④ ChildPluginProcess 端到端：onExit 恒带 exitedAt（显式 unknown 而非未尝试）', () => {
  it('短命子进程 ⇒ code=7 且 exitedAt 为 number（win32）/null（非 win32）', async () => {
    const { ChildPluginProcess } = await import('../../packages/serve/src/plugin-host/child');
    const dir = await mkdtemp(join(tmpdir(), 'vessel-m3-exit-'));
    const entry = join(dir, 'entry.ts');
    await writeFile(entry, 'process.exit(7);\n', 'utf8');
    const infos: Array<{ code: number | null; exitedAt?: number | null }> = [];
    try {
      const child = new ChildPluginProcess({
        descriptor: {
          id: 'm3-probe',
          version: '0.0.1',
          entry,
          pluginDir: dir,
        } as never,
        settings: {},
        dataDir: dir,
        hooks: {
          onExit: (info) => infos.push(info),
        },
      });
      // 握手必失败（子进程直接退出）；onExit 仍须上报真实退出。
      await child.start().catch(() => undefined);
      await child.terminate().catch(() => undefined);
      expect(infos.length).toBe(1);
      const info = infos[0];
      expect(info?.code).toBe(7);
      // ★关键：字段恒在（真实退出）——win32 number / 非 win32 null。
      expect(info !== undefined && 'exitedAt' in info).toBe(true);
      if (IS_WIN) {
        expect(typeof info?.exitedAt).toBe('number');
      } else {
        expect(info?.exitedAt).toBeNull();
      }
    } finally {
      // 清理容忍 EBUSY（q-gate-flake-child-exit-time·PM 2026-12-11 裁决）：
      // 刚退出的子进程在 Windows 上会短暂占住自己读过的文件句柄 ⇒ `rm` 可能 EBUSY。
      // 这里是**操作系统句柄释放窗口**，不是被测语义 ⇒ 用 Node 内建的
      // `maxRetries`/`retryDelay`（只对 EBUSY/EPERM/ENOTEMPTY 生效、有界）等它释放；
      // **不加固定 sleep、不放宽任何断言、不 skip**（断言在 try 里，清理失败也不掩盖判定）。
      // 清理失败**不 fail 测试**（清理不是被测语义），但**不许静默**：
      // 泄漏要可见，否则「测试绿了但临时目录堆到爆」永远没人知道。
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(
        (error: unknown) => {
          const code = (error as { code?: string }).code ?? 'unknown';
          console.warn(`[cleanup] EBUSY 未释放（code=${code}）: ${dir}`);
        },
      );
    }
  });
});

describe('⑤ §9.1=A 契约放宽：health.get.engine last_failure.at 可选（唯一跨契约改动）', () => {
  it('缺 at 的 last_failure 合规；at 类型错／kind 缺失仍红（放宽≠放弃校验）', async () => {
    const { validateResult } = await import('../../packages/serve/src/rpc');
    const { createConfigMethods } = await import('../../packages/serve/src/gateway/methods/config');
    const methods = createConfigMethods({
      defaultTenantId: 't',
      runtimeSnapshot: () => ({
        scheduler: {
          as_of: 0,
          queued: [],
          running: [],
          stats: { queued: 0, running: 0, completed: 0, failed: 0, cancelled: 0 },
        },
      }),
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
      engineStatus: () => ({
        state: 'degraded',
        last_failure: { at: 1, kind: 'exit', message: 'm' },
      }),
    } as never);
    const health = methods.find((method) => method.name === 'health.get');
    if (health === undefined) throw new Error('health.get missing');
    const schema = health.result_schema as Record<string, unknown> | undefined;
    expect(schema).toBeDefined();
    const result = (await (
      health.handler as unknown as () => Promise<Record<string, unknown>>
    )()) as Record<string, unknown>;
    const clone = () =>
      JSON.parse(JSON.stringify(result)) as {
        engine: { last_failure: Record<string, unknown> };
      };

    // ① M3 真退出：number 合规（正常形态，未被放宽）。
    expect(validateResult(schema, result)).toBeNull();
    // ② unknown 边缘：**省略** at 合规（§9.1=A 放宽的唯一目的）。
    const noAt = clone();
    delete noAt.engine.last_failure.at;
    expect(validateResult(schema, noAt)).toBeNull();
    // ③ 负控：at 类型错仍必须红（放宽不得变成不校验）。
    const badType = clone();
    badType.engine.last_failure.at = 'nope';
    expect(validateResult(schema, badType)).not.toBeNull();
    // ④ 负控：kind 缺失仍必须红（required 只去掉了 at）。
    const noKind = clone();
    delete noKind.engine.last_failure.kind;
    expect(validateResult(schema, noKind)).not.toBeNull();
  });
});
