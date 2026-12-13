/**
 * R1/R2/R3（stop-epoch-restart-notice）验收：
 *
 * - **A1** 重启恢复卡：本世代 `started_at` + 「上一世代停止请求作废」两句可 grep；
 * - **A2** 世代不符 ⇒ no-op（drain/oracle 调用计数 = 0、`expired:true`）；
 * - **A2a** 缺省不带 ⇒ 响应与现状**字节级一致**（新旧装配两份 JSON 相同 + 冻结基线）；
 * - **A2b** 传入且相等 ⇒ 照常关机（oracle 计数 = 1、无 expired）；
 * - **A2d** 传入但读不到/比不了 ⇒ no-op（fail-safe，绝不放行关机）；
 * - **A4** 一次停止请求 = 1 条 `lifecycle.stage stop_requested`，含 trigger + applied；
 * - **A6** 夹具：同秒不同毫秒 / 跨日 / pid 复用 / 注册表无该条目（fail-closed）。
 *
 * 全部走真实实现（`createAdminMethods` 的 handler + 纯函数），不启 gateway。
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatEventLine } from '../../packages/core/src/log-format';
import { createAdminMethods } from '../../packages/serve/src/gateway/methods/admin';
import { checkShutdownGeneration } from '../../packages/serve/src/gateway/shutdown-generation';
import {
  LIFECYCLE_STAGE_EVENT,
  type LifecycleStageEvent,
  lifecycleStageFields,
  lifecycleTriggerFromEnv,
} from '../../packages/serve/src/lifecycle-stage';
import { stopGateway } from '../../src/cli/commands/gateway/gateway-command';
import { type GatewayStateEntry, isProcessAlive } from '../../src/gateway/pid';
import { shutdownGateway } from '../../src/gateway/reload';
import { restartCardText } from '../../src/node/node-resume';

const T1 = '2026-12-13T02:39:09.000Z';
const T2 = '2026-12-13T02:50:00.000Z';

type ShutdownHandler = (params: Record<string, unknown>, ctx: unknown) => Promise<unknown>;

interface Recorded {
  oracleCalls: number;
  plainCalls: number;
  events: LifecycleStageEvent[];
}

/** 造一个 admin 方法表；只关心 gateway.shutdown 的 handler。 */
function shutdownMethod(options: {
  currentStartedAt?: string | undefined;
  withLifecycleSink?: boolean;
  withGenerationGetter?: boolean;
}): { handler: ShutdownHandler; recorded: Recorded; resolve: () => void } {
  const recorded: Recorded = { oracleCalls: 0, plainCalls: 0, events: [] };
  const methods = createAdminMethods({
    shutdownOracle: async () => {
      recorded.oracleCalls += 1;
      return { stopping: true, settle: 'settled' };
    },
    shutdown: async () => {
      recorded.plainCalls += 1;
    },
    ...(options.withGenerationGetter === false
      ? {}
      : { generationStartedAt: () => options.currentStartedAt }),
    ...(options.withLifecycleSink === true
      ? {
          lifecycleStage: (event: LifecycleStageEvent) => {
            recorded.events.push(event);
          },
        }
      : {}),
  });
  const method = methods.find((entry) => entry.name === 'gateway.shutdown');
  if (method === undefined) throw new Error('gateway.shutdown not found');
  return {
    handler: method.handler as unknown as ShutdownHandler,
    recorded,
    resolve: () => undefined,
  };
}

const CTX = { principal: { role: 'admin' } } as never;

describe('R2 世代校验（纯函数，A6 夹具）', () => {
  it('a 缺省不带 ⇒ absent（不校验）', () => {
    expect(checkShutdownGeneration(undefined, T2)).toBe('absent');
  });

  it('b 相等 ⇒ applied', () => {
    expect(checkShutdownGeneration(T2, T2)).toBe('applied');
  });

  it('c 不等 ⇒ expired', () => {
    expect(checkShutdownGeneration(T1, T2)).toBe('expired');
  });

  it('A6-1 同秒不同毫秒 ⇒ expired（不同世代）', () => {
    expect(checkShutdownGeneration('2026-12-13T02:50:00.000Z', '2026-12-13T02:50:00.500Z')).toBe(
      'expired',
    );
  });

  it('A6-2 跨日 ⇒ expired', () => {
    expect(checkShutdownGeneration('2026-12-12T23:59:59.999Z', '2026-12-13T00:00:00.001Z')).toBe(
      'expired',
    );
  });

  it('A6-3 pid 复用（同 pid 不同 started_at）⇒ expired', () => {
    // pid 复用的判据不在 pid 上：同一 pid 的两个世代靠 started_at 区分。
    expect(checkShutdownGeneration(T1, T2)).toBe('expired');
  });

  it('A6-4 / A2d 注册表无该条目（当前世代读不到）⇒ expired（fail-closed）', () => {
    expect(checkShutdownGeneration(T2, undefined)).toBe('expired');
  });

  it('A2d 比不了（非字符串 / 解析不出）⇒ expired（fail-closed，绝不放行）', () => {
    expect(checkShutdownGeneration(12345, T2)).toBe('expired');
    expect(checkShutdownGeneration('not-a-time', T2)).toBe('expired');
    expect(checkShutdownGeneration(T2, 'not-a-time')).toBe('expired');
  });

  it('等价写法（Z / +00:00）判等：同一时刻不是不同世代', () => {
    expect(checkShutdownGeneration('2026-12-13T02:50:00.000Z', '2026-12-13T02:50:00+00:00')).toBe(
      'applied',
    );
  });
});

describe('R2 受理面（真实 handler）', () => {
  it('A2 世代不符 ⇒ no-op：oracle 调用计数=0、返回 expired:true', async () => {
    const { handler, recorded } = shutdownMethod({ currentStartedAt: T2 });
    const result = (await handler({ target_started_at: T1 }, CTX)) as {
      stopping: boolean;
      expired?: boolean;
    };
    expect(recorded.oracleCalls).toBe(0);
    expect(recorded.plainCalls).toBe(0);
    expect(result).toEqual({ stopping: false, expired: true });
  });

  it('A2b 世代相等 ⇒ 照常关机（oracle 计数=1、无 expired）', async () => {
    const { handler, recorded } = shutdownMethod({ currentStartedAt: T2 });
    const result = (await handler({ target_started_at: T2 }, CTX)) as {
      stopping: boolean;
      expired?: boolean;
      settle?: string;
    };
    expect(recorded.oracleCalls).toBe(1);
    expect(recorded.plainCalls).toBe(0);
    expect(result.expired).toBeUndefined();
    expect(result.stopping).toBe(true);
    expect(result.settle).toBe('settled');
  });

  it('A2a 缺省不带 ⇒ 响应与现状字节级一致（新旧装配两份 JSON 相同）', async () => {
    // 走**旧受理语义**（plain shutdown，无 oracle）：main 的 handler 在该分支就是
    // `return { stopping: true }`。两份装配的唯一差别是 R2/R3 新注入面是否接上。
    const plainHandler = async (withNewDeps: boolean): Promise<string> => {
      const methods = createAdminMethods({
        shutdown: async () => undefined,
        ...(withNewDeps
          ? {
              generationStartedAt: () => T2,
              lifecycleStage: () => undefined,
            }
          : {}),
      });
      const method = methods.find((entry) => entry.name === 'gateway.shutdown');
      if (method === undefined) throw new Error('gateway.shutdown not found');
      const result = await (method.handler as unknown as ShutdownHandler)({}, CTX);
      return JSON.stringify(result);
    };
    const oldJson = await plainHandler(false);
    const newJson = await plainHandler(true);
    // 冻结基线：main（064d2a84）的 handler 不带 target_started_at 时就是 { stopping: true }。
    expect(oldJson).toBe('{"stopping":true}');
    // 新旧装配逐字节相同（A2a 的「diff 为空」在本文件内即此断言）。
    expect(newJson).toBe(oldJson);
  });

  it('A2d 传入但装配层答不出现任世代 ⇒ no-op（fail-safe，绝不放行关机）', async () => {
    const { handler, recorded } = shutdownMethod({ currentStartedAt: undefined });
    const result = (await handler({ target_started_at: T2 }, CTX)) as {
      stopping: boolean;
      expired?: boolean;
    };
    expect(recorded.oracleCalls).toBe(0);
    expect(recorded.plainCalls).toBe(0);
    expect(result.expired).toBe(true);
  });

  it('A2d 装配层未注入世代读面（老装配 + 新停止方）⇒ no-op', async () => {
    const { handler, recorded } = shutdownMethod({ withGenerationGetter: false });
    const result = (await handler({ target_started_at: T2 }, CTX)) as {
      stopping: boolean;
      expired?: boolean;
    };
    expect(recorded.oracleCalls).toBe(0);
    expect(result.expired).toBe(true);
  });

  it('A4 一次停止请求 = 1 条 stop_requested（trigger + applied=true）', async () => {
    const { handler, recorded } = shutdownMethod({
      currentStartedAt: T2,
      withLifecycleSink: true,
    });
    await handler({ target_started_at: T2, lifecycle_trigger: 'human' }, CTX);
    const stopRequests = recorded.events.filter((event) => event.stage === 'stop_requested');
    expect(stopRequests).toHaveLength(1);
    expect(stopRequests[0]?.trigger).toBe('human');
    expect(stopRequests[0]?.applied).toBe(true);
    // 事件→扁平日志字段（可 grep 的那一行）也带两个新字段。
    const fields = lifecycleStageFields(stopRequests[0] as LifecycleStageEvent);
    expect(fields.trigger).toBe('human');
    expect(fields.applied).toBe(true);
  });

  it('A4 世代不符 ⇒ 仍是 1 条 stop_requested，但 applied=false', async () => {
    const { handler, recorded } = shutdownMethod({
      currentStartedAt: T2,
      withLifecycleSink: true,
    });
    await handler({ target_started_at: T1, lifecycle_trigger: 'script' }, CTX);
    const stopRequests = recorded.events.filter((event) => event.stage === 'stop_requested');
    expect(stopRequests).toHaveLength(1);
    expect(stopRequests[0]?.trigger).toBe('script');
    expect(stopRequests[0]?.applied).toBe(false);
    // 关键：落盘那一行必须**看得见** applied=false（false 不能被当成「没发生」吞掉）。
    const line = formatEventLine(
      LIFECYCLE_STAGE_EVENT,
      lifecycleStageFields(stopRequests[0] as LifecycleStageEvent),
    );
    expect(line).toContain('applied=false');
    expect(line).toContain('trigger=script');
  });

  it('R3 trigger 派生：TTY ⇒ human；运行身份 env ⇒ agent；否则 script', () => {
    expect(lifecycleTriggerFromEnv({}, true)).toBe('human');
    expect(lifecycleTriggerFromEnv({ VESSEL_RUN_ID: 'run-1' }, false)).toBe('agent');
    expect(lifecycleTriggerFromEnv({ VESSEL_SESSION_ID: 'sess-1' }, false)).toBe('agent');
    expect(lifecycleTriggerFromEnv({}, false)).toBe('script');
  });
});

describe('R2 停止方（shutdownGateway 客户端）', () => {
  function fakeClient(response: unknown, seen: Array<Record<string, unknown>>) {
    return () => ({
      request: async (_method: string, params?: unknown) => {
        seen.push((params ?? {}) as Record<string, unknown>);
        return response;
      },
      close: async () => undefined,
    });
  }

  it('带上 target_started_at / lifecycle_trigger，并解析 expired', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const result = await shutdownGateway({
      record: { pid: 4242, started_at: T1, host: '127.0.0.1', port: 8642, version: '0' },
      token: 't',
      target_started_at: T1,
      lifecycle_trigger: 'agent',
      createClient: fakeClient({ stopping: false, expired: true }, seen) as never,
    });
    expect(result).toEqual({ ok: true, stopping: false, expired: true });
    expect(seen[0]?.target_started_at).toBe(T1);
    expect(seen[0]?.lifecycle_trigger).toBe('agent');
  });

  it('缺省不带 ⇒ 参数里没有 target_started_at（旧停止方请求体不变）', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const result = await shutdownGateway({
      record: { pid: 4242, started_at: T1, host: '127.0.0.1', port: 8642, version: '0' },
      token: 't',
      createClient: fakeClient({ stopping: true }, seen) as never,
    });
    expect(result).toEqual({ ok: true, stopping: true });
    expect(Object.keys(seen[0] ?? {})).toEqual([]);
  });
});

describe('R1 重启恢复卡两行（A1）', () => {
  const marker = {
    run_id: 'run-abc',
    interrupted_at: Date.parse('2026-12-13T02:45:00.000Z'),
    reason: 'restart',
  } as const;

  it('A1 卡文本含本世代 started_at 与「上一世代停止请求作废」', () => {
    const text = restartCardText(
      marker as never,
      { pending_inputs: 0, generation_started_at: '2026-12-13T03:00:00.000Z' },
      'zh-CN',
    );
    expect(text).toContain('本世代启动时刻：2026-12-13T03:00:00.000Z（UTC）');
    expect(text).toContain('上一世代的停止请求一律作废');
    // 两句都在同一张卡里（不是两张卡/两套体系）。
    expect(text.split('\n').filter((line) => line.includes('本世代启动时刻'))).toHaveLength(1);
    expect(text.split('\n').filter((line) => line.includes('上一世代的停止请求'))).toHaveLength(1);
  });

  it('A1 答不出世代 ⇒ 不出时刻行（不伪造），作废声明仍在', () => {
    const text = restartCardText(marker as never, { pending_inputs: 0 }, 'zh-CN');
    expect(text).not.toContain('本世代启动时刻');
    expect(text).toContain('上一世代的停止请求一律作废');
  });

  it('A1 英文侧同两份语义（i18n 同源）', () => {
    const text = restartCardText(
      marker as never,
      { pending_inputs: 0, generation_started_at: '2026-12-13T03:00:00.000Z' },
      'en',
    );
    expect(text).toContain('this generation started at: 2026-12-13T03:00:00.000Z (UTC)');
    expect(text).toContain('any stop request from a previous generation is void');
  });
});

describe('R2 停止方（stopGateway 真实调用链）', () => {
  it('A2/A3 目标回 expired ⇒ no-op：退出码 0、绝不杀进程、不等待 drain', async () => {
    // 用一个**真实长跑子进程**当目标 pid：若实现走错分支（真杀），子进程会死 ⇒ 断言红。
    const child = Bun.spawn([process.execPath, '-e', 'setTimeout(() => {}, 60000)'], {
      stdout: 'ignore',
      stderr: 'ignore',
    });
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (request) => {
        const body = (await request.json()) as { id?: string };
        // 信封形状冻结在 `src/rpc/types.ts`：`{v:1, id, ok:true, result}`。
        return Response.json({
          v: 1,
          ...(typeof body.id === 'string' ? { id: body.id } : {}),
          ok: true,
          result: { stopping: false, expired: true },
        });
      },
    });
    const dataDir = mkdtempSync(join(tmpdir(), 'vessel-stop-epoch-'));
    const record = {
      pid: child.pid,
      started_at: T1,
      host: '127.0.0.1',
      port: server.port ?? 0,
      version: '0.0.0-test',
    };
    const entry: GatewayStateEntry = {
      instance: 'default',
      record,
      state: 'running',
    };
    const lines: string[] = [];
    try {
      const rc = await stopGateway({
        dataDir,
        platform: 'linux',
        // legacy node 族：走 `token ?? ''` 的既有路径（不需要平台 token 解析，
        // 让本用例只检验「expired ⇒ no-op」这一件事）。
        stateKind: 'node',
        env: { VESSEL_LEGACY_SERVE: '1' },
        print: (line) => lines.push(line),
        printErr: (line) => lines.push(line),
        sleep: async () => undefined,
        runCommand: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
        collectState: async () => ({ entries: [entry], owners: [] }),
        selector: { instance: 'default' },
      });
      // A2：既有的成功语义 + 退出码正常（作废不是失败）。
      expect(rc).toBe(0);
      // 用户可见的作废说明（带请求世代）——先断言，失败时能看清走了哪条分支。
      expect(lines.join('\n')).toContain('本次停止请求作废');
      expect(lines.join('\n')).toContain(T1);
      // 目标（另一代进程）没被碰过。
      expect(isProcessAlive(child.pid)).toBe(true);
    } finally {
      server.stop(true);
      child.kill();
    }
  }, 20_000);
});
