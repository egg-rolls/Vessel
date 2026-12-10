/**
 * 回归测试：perf-rpc-tool（R-02／R-03 判件**测量工具**）。
 *
 * 锁住的不变量（改坏即红）：
 * 1. **warm client 采样**：目标只解析一次，N 次采样复用；暖机不进分位，`cold_start_ms`
 *    单列（解 ops 的「CLI 冷启污染」）；
 * 2. **三面计时形状**：list=`sessions.list`／detail=`sessions.get{message_limit:50}`
 *    （与 Web 首屏同一窗口）／inbox=投递→`agents.inbox` 可见；每面出
 *    min／p50／p95／max／errors＋原始样本；
 * 3. **数据规模 + 时间戳 + 目标元信息**进 `--json`；
 * 4. **idle 检测**：`running>0` 默认拒采（exit 2，不采样），`--allow-busy` 显式覆盖
 *    并留警告（测的是队列争用）；
 * 5. **生产负控**：写路径探针（inbox 面／`--freshness`）没有 `--scratch` ＋ 隔离
 *    `--data-dir` 时 **REFUSE 且零 `agents.send`**——测量工具绝不写生产；
 * 6. **serve 侧 timing 埋点**：分发器 `onTiming` additive 钩子出
 *    `{method,duration_ms,ok}`；注册表有界、分位与客户端同一份实现；不注入时零行为变化。
 *
 * 说明：本文件的假目标只模拟 RPC 应答形状，**不测真实延迟**（真实读数在隔离实例
 * 判件包里）；这里守的是「工具算得对、闸拦得住、形状不漂」。
 */
import { describe, expect, it } from 'bun:test';
import {
  createRpcDispatcher,
  createRpcTimingRegistry,
  defineMethods,
  quantileNearestRank,
} from '../../packages/serve/src/index';
import {
  assertWriteProbeAllowed,
  assertWriteProbeRootIsolated,
  isBusy,
  isIdleUnknown,
  PERF_MESSAGE_WINDOW,
  type PerfRpcJson,
  parseFaces,
  perfRpcCommand,
  readIdle,
  summarizeDurations,
} from '../../src/cli/commands/perf-command';
import type { ControlPlaneTarget } from '../../src/cli/control-plane-target';

// ── 假目标（零网络 / 零真实例） ──

interface FakeTargetOptions {
  /** health.get 第一次返回（idle 判定）；缺省 idle。 */
  health?: unknown;
  /** health.get 末尾返回（rpc_timing 读面）；缺省与 health 相同。 */
  healthAfter?: unknown;
  sessions?: Array<Record<string, unknown>>;
  detail?: Record<string, unknown>;
  /** 投递内容回显（freshness 用）：true ⇒ 会话/列表/inbox 都能看到 marker。 */
  echoDelivery?: boolean;
  /** 第 n 次 inbox 轮询后才可见（缺省 1 = 下一次轮询即见）。 */
  inboxVisibleAfterPolls?: number;
  /** agents.send 拒绝（模拟 not_found 等）。 */
  sendRejected?: { code: string };
}

interface FakeTarget {
  target: ControlPlaneTarget;
  calls: Array<{ method: string; params: unknown }>;
}

function makeFakeTarget(options: FakeTargetOptions = {}): FakeTarget {
  const calls: Array<{ method: string; params: unknown }> = [];
  let healthCalls = 0;
  let inboxPolls = 0;
  let delivered = '';
  const sessions = options.sessions ?? [
    { session_id: 'sess-a', updated_at: 2 },
    { session_id: 'sess-b', updated_at: 1 },
  ];
  const target: ControlPlaneTarget = {
    kind: 'local',
    baseUrl: 'http://127.0.0.1:9/v1',
    token: '',
    instance: 'scratch',
    request: async <T = unknown>(method: string, params?: unknown): Promise<T> => {
      calls.push({ method, params });
      if (method === 'health.get') {
        healthCalls += 1;
        const payload =
          healthCalls === 1
            ? (options.health ?? idleHealth())
            : (options.healthAfter ?? options.health ?? idleHealth());
        return payload as T;
      }
      if (method === 'sessions.list') {
        return {
          sessions: sessions.map((session) =>
            options.echoDelivery && delivered !== ''
              ? { ...session, last_message: { role: 'user', content: delivered } }
              : session,
          ),
        } as T;
      }
      if (method === 'sessions.get') {
        const base = options.detail ?? { messages_total: 3, messages: [] };
        const messages = options.echoDelivery
          ? [{ role: 'user', content: delivered, timestamp: 1 }]
          : (base.messages ?? []);
        return { session: { ...base, messages } } as T;
      }
      if (method === 'agents.get') {
        return { agent: { id: 'agent-1', session_id: 'sess-a' } } as T;
      }
      if (method === 'agents.send') {
        if (options.sendRejected !== undefined) {
          return { results: [{ ok: false, code: options.sendRejected.code }] } as T;
        }
        const messages = (params as { messages?: Array<{ content?: string }> })?.messages ?? [];
        delivered = messages[0]?.content ?? '';
        return { results: [{ ok: true, message_id: 'msg-1', queued: true }] } as T;
      }
      if (method === 'agents.inbox') {
        const wanted = options.inboxVisibleAfterPolls ?? 1;
        inboxPolls += 1;
        const visible = delivered !== '' && inboxPolls >= wanted;
        return {
          entries: visible
            ? [{ message_id: 'msg-1', summary: delivered.slice(0, 40), status: 'unread', ts: 1 }]
            : [],
          unread: visible ? 1 : 0,
          pending: 0,
        } as T;
      }
      throw new Error(`fake target: unexpected method ${method}`);
    },
    close: async () => undefined,
  };
  return { target, calls };
}

function idleHealth(overrides: Record<string, unknown> = {}): unknown {
  return {
    status: 'ok',
    node: { status: 'idle', capabilities: { max_concurrency: 1 } },
    runtime: { runs_live: { running: 0, queued: 0 } },
    ...overrides,
  };
}

/** 每次调用 now() 前进 3ms（确定性；只用来验证计时路径，不当真实读数）。 */
function fakeClock(start = 1_000_000): () => number {
  let current = start;
  return () => {
    current += 3;
    return current;
  };
}

const SCRATCH_DATA = 'D:/vessel-scratch-data';
const PROD_DATA = 'C:/Users/looper/.vessel/data';

function baseOptions(fake: FakeTarget, extra: Record<string, unknown> = {}) {
  return {
    target: fake.target,
    now: fakeClock(),
    sleep: async () => undefined,
    ...extra,
  } as Parameters<typeof perfRpcCommand>[0];
}

// ── 1. 纯函数面 ──

describe('perf rpc · parseFaces', () => {
  it('缺省 = 三面全采（顺序固定）', () => {
    expect(parseFaces(undefined)).toEqual({ ok: true, faces: ['list', 'detail', 'inbox'] });
  });

  it('去重保序，未知面报错', () => {
    expect(parseFaces('detail,list,detail')).toEqual({ ok: true, faces: ['detail', 'list'] });
    const bad = parseFaces('list,bogus');
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain('bogus');
  });
});

describe('perf rpc · summarizeDurations', () => {
  it('最近秩分位：10 个样本的 p95 = 第 10 个、p50 = 第 5 个', () => {
    const stats = summarizeDurations([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 0);
    expect(stats.count).toBe(10);
    expect(stats.min_ms).toBe(10);
    expect(stats.p50_ms).toBe(50);
    expect(stats.p95_ms).toBe(100);
    expect(stats.max_ms).toBe(100);
    expect(stats.samples_ms).toHaveLength(10);
  });

  it('空样本各分位为 null（不编造 0），错误数照记', () => {
    const stats = summarizeDurations([], 3);
    expect(stats.count).toBe(0);
    expect(stats.errors).toBe(3);
    expect(stats.min_ms).toBeNull();
    expect(stats.p95_ms).toBeNull();
  });

  it('与 serve rpc-timing 同一份分位实现（单源）', () => {
    const sorted = [1, 2, 3, 4, 5];
    expect(quantileNearestRank(sorted, 0.95)).toBe(5);
    expect(summarizeDurations(sorted, 0).p95_ms).toBe(5);
  });
});

describe('perf rpc · readIdle', () => {
  it('抽出 running/queued/max_concurrency', () => {
    expect(readIdle(idleHealth())).toEqual({
      running: 0,
      queued: 0,
      max_concurrency: 1,
      status: 'idle',
    });
  });

  it('缺字段 = null（未知不猜成 idle）', () => {
    expect(readIdle({})).toEqual({
      running: null,
      queued: null,
      max_concurrency: null,
      status: null,
    });
    expect(isIdleUnknown(readIdle({}))).toBe(true);
  });

  it('现网形状：runtime.scheduler.running[]/queued[] 也算读数', () => {
    const health = {
      node: { status: 'busy', capabilities: { max_concurrency: 1 } },
      runtime: { scheduler: { as_of: 1, running: [{ run_id: 'r1' }], queued: [] } },
    };
    expect(readIdle(health)).toEqual({
      running: 1,
      queued: 0,
      max_concurrency: 1,
      status: 'busy',
    });
    expect(isBusy(readIdle(health))).toBe(true);
    expect(isIdleUnknown(readIdle(health))).toBe(false);
  });

  it('running 未知时用 node.status 兜底判 busy（不放过真争用）', () => {
    expect(isBusy({ running: null, queued: null, max_concurrency: 1, status: 'busy' })).toBe(true);
    expect(isBusy({ running: null, queued: null, max_concurrency: 1, status: 'idle' })).toBe(false);
    expect(isBusy({ running: 0, queued: 0, max_concurrency: 1, status: 'busy' })).toBe(false);
  });
});

// ── 2. 生产负控：写路径探针 REFUSE ──

describe('perf rpc · 写路径隔离闸', () => {
  it('无 --scratch ⇒ REFUSE', () => {
    const result = assertWriteProbeAllowed({
      scratch: false,
      dataDir: SCRATCH_DATA,
      defaultDataDir: PROD_DATA,
      connectUrl: null,
      probe: 'inbox',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('--scratch');
  });

  it('--scratch 但 data-dir = 生产缺省根 ⇒ REFUSE', () => {
    const result = assertWriteProbeAllowed({
      scratch: true,
      dataDir: PROD_DATA,
      defaultDataDir: PROD_DATA,
      connectUrl: null,
      probe: 'freshness',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('production root');
  });

  it('--scratch 但缺显式 --data-dir ⇒ REFUSE', () => {
    const result = assertWriteProbeAllowed({
      scratch: true,
      dataDir: undefined,
      defaultDataDir: PROD_DATA,
      connectUrl: null,
      probe: 'inbox',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('--data-dir');
  });

  it('--connect 远端无法自证隔离 ⇒ REFUSE', () => {
    const result = assertWriteProbeAllowed({
      scratch: true,
      dataDir: SCRATCH_DATA,
      defaultDataDir: PROD_DATA,
      connectUrl: 'https://canary.example/v1',
      probe: 'inbox',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('--connect');
  });

  it('第二段闸：生效 data 根 = 生产根 ⇒ REFUSE', () => {
    const result = assertWriteProbeRootIsolated({
      dataDir: PROD_DATA,
      defaultDataDir: PROD_DATA,
      probe: 'inbox',
    });
    expect(result.ok).toBe(false);
    expect(
      assertWriteProbeRootIsolated({
        dataDir: SCRATCH_DATA,
        defaultDataDir: PROD_DATA,
        probe: 'inbox',
      }),
    ).toEqual({ ok: true });
  });

  it('scratch + 隔离 data-dir + 本地 attach ⇒ 放行', () => {
    expect(
      assertWriteProbeAllowed({
        scratch: true,
        dataDir: SCRATCH_DATA,
        defaultDataDir: PROD_DATA,
        connectUrl: null,
        probe: 'freshness',
      }),
    ).toEqual({ ok: true });
  });

  it('CLI 注入的 --data-dir 不得污染「生产基线」判定（env materialize 回归）', async () => {
    // 回归：曾把 defaultDataDir 取自 CLI 加载后的 config（--data-dir 已 materialize 进
    // config.data_dir），于是隔离实例被误判成生产根 → 写路径探针无谓 REFUSE。
    // 忙态取样：空闲态 inbox 面会按设计跳过（另一个测例覆盖），这里要的是「闸放行后真写了」。
    const fake = makeFakeTarget({
      health: idleHealth({ runtime: { runs_live: { running: 1, queued: 0 } } }),
    });
    const result = await perfRpcCommand(
      baseOptions(fake, {
        faces: 'inbox',
        agent: 'agent-1',
        samples: 1,
        allowBusy: true,
        scratch: true,
        dataDir: SCRATCH_DATA,
        // 模拟 CLI：env 里带 VESSEL_DATA_DIR，config 上已 materialize 成同一个隔离根
        config: { dataDir: SCRATCH_DATA } as never,
        env: { VESSEL_DATA_DIR: SCRATCH_DATA },
        json: true,
      }),
    );
    expect(result.exitCode).toBe(0);
    const payload = JSON.parse(result.stdout) as PerfRpcJson;
    expect(payload.faces.inbox?.stats.count).toBe(1);
  });

  it('inbox 面在生产（无 --scratch）零写入：exit 2 且 agents.send 一次都没发', async () => {
    const fake = makeFakeTarget();
    const result = await perfRpcCommand(
      baseOptions(fake, { faces: 'inbox', agent: 'agent-1', samples: 2 }),
    );
    expect(result.exitCode).toBe(2);
    expect(fake.calls.some((call) => call.method === 'agents.send')).toBe(false);
    expect(fake.calls.some((call) => call.method === 'agents.inbox')).toBe(false);
  });

  it('--freshness 在生产（无 --scratch）零写入：exit 2 且无 agents.send', async () => {
    const fake = makeFakeTarget();
    const result = await perfRpcCommand(
      baseOptions(fake, { faces: 'list', agent: 'agent-1', freshness: true }),
    );
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('--scratch');
    expect(fake.calls.some((call) => call.method === 'agents.send')).toBe(false);
  });
});

// ── 3. 采样形状 + idle 检测 ──

describe('perf rpc · warm client 采样', () => {
  it('list/detail 各 N 个样本；目标只解析一次；暖机不进分位；冷启单列', async () => {
    const fake = makeFakeTarget();
    const result = await perfRpcCommand(
      baseOptions(fake, { faces: 'list,detail', samples: 5, warmup: 2, json: true }),
    );
    expect(result.exitCode).toBe(0);
    const payload = JSON.parse(result.stdout) as PerfRpcJson;
    expect(payload.tool).toBe('perf-rpc');
    expect(payload.faces.list?.stats.count).toBe(5);
    expect(payload.faces.list?.stats.samples_ms).toHaveLength(5);
    expect(payload.faces.detail?.stats.count).toBe(5);
    // 暖机只影响调用次数，不影响样本数
    const listCalls = fake.calls.filter((call) => call.method === 'sessions.list').length;
    expect(listCalls).toBe(1 + 2 + 5);
    // 冷启基线单列，且不在样本里（样本数严格 = --samples）
    expect(payload.cold_start_ms).toBeGreaterThan(0);
    expect(payload.samples).toBe(5);
    expect(payload.warmup).toBe(2);
  });

  it('detail 面用 Web 首屏同一窗口（message_limit=50）', async () => {
    const fake = makeFakeTarget();
    await perfRpcCommand(baseOptions(fake, { faces: 'detail', samples: 2, json: true }));
    const detailCalls = fake.calls.filter((call) => call.method === 'sessions.get');
    expect(detailCalls.length).toBeGreaterThan(0);
    for (const call of detailCalls) {
      expect((call.params as { message_limit?: number }).message_limit).toBe(PERF_MESSAGE_WINDOW);
      expect((call.params as { session_id?: string }).session_id).toBe('sess-a');
    }
  });

  it('数据规模 + 时间戳 + 目标元信息进 --json', async () => {
    const fake = makeFakeTarget({ detail: { messages_total: 42, messages: [] } });
    const result = await perfRpcCommand(
      baseOptions(fake, { faces: 'list,detail', samples: 2, json: true }),
    );
    const payload = JSON.parse(result.stdout) as PerfRpcJson;
    expect(payload.data_scale.sessions).toBe(2);
    expect(payload.data_scale.messages_total).toBe(42);
    expect(payload.as_of).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(payload.target.base_url).toBe('http://127.0.0.1:9/v1');
    expect(payload.detail_session_id).toBe('sess-a');
    // 只出读数：阈值是参考值，不下判定
    expect(payload.thresholds_reference_ms.list_p95).toBe(300);
    expect('verdict' in payload).toBe(false);
  });

  it('RPC 报错只记账不中断整轮：样本缺省 + errors 里留痕 + exit 1', async () => {
    const fake = makeFakeTarget({ sessions: [] });
    // detail 面没有会话可测 → 明确记账
    const result = await perfRpcCommand(
      baseOptions(fake, { faces: 'detail', samples: 3, json: true }),
    );
    const payload = JSON.parse(result.stdout) as PerfRpcJson;
    expect(payload.faces.detail?.stats.count).toBe(0);
    expect(result.exitCode).toBe(1);
    expect(payload.errors.join(' ')).toContain('no session available');
  });
});

describe('perf rpc · idle 检测', () => {
  it('running>0 默认拒采（exit 2，且不采样）', async () => {
    const fake = makeFakeTarget({
      health: idleHealth({ runtime: { runs_live: { running: 2, queued: 1 } } }),
    });
    const result = await perfRpcCommand(baseOptions(fake, { faces: 'list', samples: 2 }));
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('not idle');
    expect(result.stderr).toContain('running=2');
    expect(fake.calls.some((call) => call.method === 'sessions.list')).toBe(false);
  });

  it('--allow-busy 显式覆盖：继续采样并留警告', async () => {
    const fake = makeFakeTarget({
      health: idleHealth({ runtime: { runs_live: { running: 1, queued: 0 } } }),
    });
    const result = await perfRpcCommand(
      baseOptions(fake, { faces: 'list', samples: 2, allowBusy: true, json: true }),
    );
    expect(result.exitCode).toBe(0);
    const payload = JSON.parse(result.stdout) as PerfRpcJson;
    expect(payload.idle.allow_busy).toBe(true);
    expect(payload.idle.warning).toContain('queue contention');
    expect(payload.faces.list?.stats.count).toBe(2);
  });

  it('status=busy 但 running 未知 ⇒ 仍拒采（不放过真争用）', async () => {
    const fake = makeFakeTarget({ health: { status: 'ok', node: { status: 'busy' } } });
    const result = await perfRpcCommand(baseOptions(fake, { faces: 'list', samples: 1 }));
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('status=busy');
  });

  it('health 缺 runs_live ⇒ 不误判 idle，也不误拒（读数留 null）', async () => {
    const fake = makeFakeTarget({ health: { status: 'ok' } });
    const result = await perfRpcCommand(
      baseOptions(fake, { faces: 'list', samples: 1, json: true }),
    );
    expect(result.exitCode).toBe(0);
    const payload = JSON.parse(result.stdout) as PerfRpcJson;
    expect(payload.idle.running).toBeNull();
  });
});

// ── 4. inbox 面（写路径·scratch 放行）与新鲜度断言 ──

describe('perf rpc · inbox 投递→可见（isolated scratch）', () => {
  it('**空闲态跳过 inbox 面**：不投递、不计错、标注 skipped（省 30s 空等）', async () => {
    const fake = makeFakeTarget();
    const result = await perfRpcCommand(
      baseOptions(fake, {
        faces: 'inbox',
        agent: 'agent-1',
        samples: 10,
        scratch: true,
        dataDir: SCRATCH_DATA,
        json: true,
      }),
    );
    expect(result.exitCode).toBe(0);
    const payload = JSON.parse(result.stdout) as PerfRpcJson;
    expect(payload.faces.inbox?.skipped).toBe(true);
    expect(payload.faces.inbox?.skip_reason).toContain('idle');
    expect(payload.faces.inbox?.stats.count).toBe(0);
    expect(payload.faces.inbox?.stats.errors).toBe(0);
    // 空闲态一次写都不发
    expect(fake.calls.filter((call) => call.method === 'agents.send')).toHaveLength(0);
  });

  it('忙态（--allow-busy）scratch 放行：每样本一次投递＋轮询，耗时入该面样本', async () => {
    const fake = makeFakeTarget({
      health: idleHealth({ runtime: { runs_live: { running: 1, queued: 0 } } }),
    });
    const result = await perfRpcCommand(
      baseOptions(fake, {
        faces: 'inbox',
        agent: 'agent-1',
        samples: 2,
        allowBusy: true,
        scratch: true,
        dataDir: SCRATCH_DATA,
        json: true,
      }),
    );
    expect(result.exitCode).toBe(0);
    const payload = JSON.parse(result.stdout) as PerfRpcJson;
    expect(payload.faces.inbox?.mode).toBe('delivery');
    expect(payload.faces.inbox?.stats.count).toBe(2);
    const sends = fake.calls.filter((call) => call.method === 'agents.send');
    expect(sends).toHaveLength(2);
    // 归属会话反查走 agents.get（首屏/详情面同一份事实）
    expect(payload.detail_session_id).toBe('sess-a');
  });

  it('投递被拒（agent 不存在）⇒ 该样本记错误、exit 1，不伪造耗时', async () => {
    const fake = makeFakeTarget({
      sendRejected: { code: 'agent_not_found' },
      health: idleHealth({ runtime: { runs_live: { running: 1, queued: 0 } } }),
    });
    const result = await perfRpcCommand(
      baseOptions(fake, {
        faces: 'inbox',
        agent: 'ghost',
        samples: 1,
        allowBusy: true,
        scratch: true,
        dataDir: SCRATCH_DATA,
        json: true,
      }),
    );
    const payload = JSON.parse(result.stdout) as PerfRpcJson;
    expect(payload.faces.inbox?.stats.count).toBe(0);
    expect(payload.faces.inbox?.stats.errors).toBe(1);
    expect(result.exitCode).toBe(1);
  });

  it('inbox 等待尊重 --timeout（不再硬编码 30s）', async () => {
    // inbox 永远不可见 ⇒ 超时文案必须显示用户给的预算，而不是 30000
    const fake = makeFakeTarget({
      health: idleHealth({ runtime: { runs_live: { running: 1, queued: 0 } } }),
      inboxVisibleAfterPolls: 1_000_000,
    });
    const result = await perfRpcCommand(
      baseOptions(fake, {
        faces: 'inbox',
        agent: 'agent-1',
        samples: 1,
        allowBusy: true,
        scratch: true,
        dataDir: SCRATCH_DATA,
        freshnessTimeoutMs: 90,
        json: true,
      }),
    );
    const payload = JSON.parse(result.stdout) as PerfRpcJson;
    expect(payload.errors.join(' ')).toContain('within 90ms');
    expect(payload.errors.join(' ')).not.toContain('30000ms');
    expect(result.exitCode).toBe(1);
  });

  it('--freshness：三面可见秒数 + >5s 复现标记（只在 scratch 写）', async () => {
    const fake = makeFakeTarget({
      echoDelivery: true,
      health: idleHealth({ runtime: { runs_live: { running: 1, queued: 0 } } }),
    });
    const result = await perfRpcCommand(
      baseOptions(fake, {
        faces: 'list',
        agent: 'agent-1',
        samples: 1,
        freshness: true,
        allowBusy: true,
        scratch: true,
        dataDir: SCRATCH_DATA,
        json: true,
      }),
    );
    expect(result.exitCode).toBe(0);
    const payload = JSON.parse(result.stdout) as PerfRpcJson;
    const fresh = payload.freshness;
    expect(fresh).toBeDefined();
    if (fresh === undefined) return;
    expect(fresh.marker.startsWith('perf-freshness-')).toBe(true);
    expect(fresh.faces.inbox.visible_s).not.toBeNull();
    expect(fresh.faces.detail.visible_s).not.toBeNull();
    expect(fresh.faces.list.visible_s).not.toBeNull();
    expect(fresh.reproduced_over_5s).toBe(false);
    expect(fake.calls.filter((call) => call.method === 'agents.send')).toHaveLength(1);
  });

  it('空闲态 freshness：inbox 面 applicable=false，且不被算成 >5s 复现（bug 3 根因）', async () => {
    const fake = makeFakeTarget({ echoDelivery: true });
    const result = await perfRpcCommand(
      baseOptions(fake, {
        faces: 'list',
        agent: 'agent-1',
        samples: 1,
        freshness: true,
        scratch: true,
        dataDir: SCRATCH_DATA,
        json: true,
      }),
    );
    expect(result.exitCode).toBe(0);
    const fresh = (JSON.parse(result.stdout) as PerfRpcJson).freshness;
    expect(fresh).toBeDefined();
    if (fresh === undefined) return;
    expect(fresh.faces.inbox.applicable).toBe(false);
    expect(fresh.faces.inbox.visible_s).toBeNull();
    expect(fresh.faces.detail.applicable).toBe(true);
    expect(fresh.faces.detail.visible_s).not.toBeNull();
    // 空闲态下 inbox 测不到 ≠ 慢
    expect(fresh.reproduced_over_5s).toBe(false);
  });

  it('bug3 残留回归（ops 两包反证）：预算内没观测到的面 ⇒ applicable:false ＋ unobserved，不算 >5s', async () => {
    // 忙态 + 会话有绑定，但 list/detail 始终看不到 marker（链路未观测到），inbox 看到了。
    // 旧行为：null 仍 applicable ⇒ reproduced_over_5s true ⇒ probe 强制 within:false（假红）。
    const fake = makeFakeTarget({
      health: idleHealth({ runtime: { runs_live: { running: 1, queued: 0 } } }),
      echoDelivery: false,
    });
    const result = await perfRpcCommand(
      baseOptions(fake, {
        faces: 'list',
        agent: 'agent-1',
        samples: 1,
        freshness: true,
        allowBusy: true,
        scratch: true,
        dataDir: SCRATCH_DATA,
        freshnessTimeoutMs: 60,
        json: true,
      }),
    );
    const fresh = (JSON.parse(result.stdout) as PerfRpcJson).freshness;
    expect(fresh).toBeDefined();
    if (fresh === undefined) return;
    // inbox 仍是可观测面（驱动的是 inbox 轮询）→ 应当可见
    expect(fresh.faces.inbox.applicable).toBe(true);
    expect(fresh.faces.inbox.visible_s).not.toBeNull();
    // list/detail 没观测到 ⇒ 退出 applicable，并留 unobserved 痕迹（不是「慢」）
    expect(fresh.faces.list.applicable).toBe(false);
    expect(fresh.faces.list.unobserved).toBe(true);
    expect(fresh.faces.list.visible_s).toBeNull();
    expect(fresh.faces.detail.applicable).toBe(false);
    expect(fresh.faces.detail.unobserved).toBe(true);
    // 关键：不再因为 null 触发复现标记
    expect(fresh.reproduced_over_5s).toBe(false);
  });

  it('真 >5s 复现仍判：可观测且 visible_s>5 ⇒ reproduced_over_5s true', async () => {
    // inbox 第 7 次轮询才可见；假时钟每次 now() 前进 1s ⇒ 可见时间必然 >5s（可观测的慢）。
    const fake = makeFakeTarget({
      echoDelivery: false,
      inboxVisibleAfterPolls: 7,
      health: idleHealth({ runtime: { runs_live: { running: 1, queued: 0 } } }),
    });
    let ticks = 0;
    const slowClock = (): number => {
      ticks += 1;
      return 1_000_000 + ticks * 1_000;
    };
    const result = await perfRpcCommand({
      target: fake.target,
      now: slowClock,
      sleep: async () => undefined,
      faces: 'list',
      agent: 'agent-1',
      samples: 1,
      freshness: true,
      allowBusy: true,
      scratch: true,
      dataDir: SCRATCH_DATA,
      freshnessTimeoutMs: 120_000,
      json: true,
    } as Parameters<typeof perfRpcCommand>[0]);
    const fresh = (JSON.parse(result.stdout) as PerfRpcJson).freshness;
    expect(fresh).toBeDefined();
    if (fresh === undefined) return;
    expect(fresh.faces.inbox.applicable).toBe(true);
    expect(fresh.faces.inbox.visible_s ?? 0).toBeGreaterThan(5);
    expect(fresh.reproduced_over_5s).toBe(true);
  });

  it('--freshness 缺 --agent ⇒ 明确报错（不静默出一份空读数）', async () => {
    const fake = makeFakeTarget();
    const result = await perfRpcCommand(
      baseOptions(fake, {
        faces: 'list',
        samples: 1,
        freshness: true,
        scratch: true,
        dataDir: SCRATCH_DATA,
        json: true,
      }),
    );
    const payload = JSON.parse(result.stdout) as PerfRpcJson;
    expect(payload.freshness?.errors.join(' ')).toContain('--agent');
    expect(result.exitCode).toBe(1);
  });
});

// ── 5. serve 侧 handler 计时埋点 ──

describe('serve · rpc timing 埋点', () => {
  it('注册表：分位 / 错误数 / 有界样本', () => {
    const registry = createRpcTimingRegistry({ sampleCap: 3, now: () => 5 });
    for (const duration of [10, 20, 30, 40])
      registry.record({ method: 'm', duration_ms: duration, ok: true });
    registry.record({ method: 'm', duration_ms: 99, ok: false });
    const snapshot = registry.snapshot();
    const entry = snapshot.methods.find((item) => item.method === 'm');
    expect(entry).toBeDefined();
    if (entry === undefined) return;
    // 只保留最近 3 个样本（30/40/99），99 是失败样本
    expect(entry.count).toBe(3);
    expect(entry.errors).toBe(1);
    expect(entry.min_ms).toBe(30);
    expect(entry.max_ms).toBe(99);
    expect(snapshot.sample_cap).toBe(3);
  });

  it('注册表：方法数超限按插入序丢弃并计数（内存有界）', () => {
    const registry = createRpcTimingRegistry({ methodCap: 2, now: () => 1 });
    registry.record({ method: 'a', duration_ms: 1, ok: true });
    registry.record({ method: 'b', duration_ms: 2, ok: true });
    registry.record({ method: 'c', duration_ms: 3, ok: true });
    const snapshot = registry.snapshot();
    expect(snapshot.methods.map((item) => item.method).sort()).toEqual(['b', 'c']);
    expect(snapshot.omitted_methods).toBe(1);
  });

  it('分发器 onTiming：handler 成功/抛错各出一条样本；不注入时行为不变', async () => {
    const table = defineMethods([
      {
        name: 'perf.echo',
        permission: 'read',
        handler: () => ({ ok: true }),
      },
      {
        name: 'perf.boom',
        permission: 'read',
        handler: () => {
          throw new Error('boom');
        },
      },
    ]);
    const samples: Array<{ method: string; duration_ms: number; ok: boolean }> = [];
    const dispatcher = createRpcDispatcher({
      table,
      localPrincipal: { role: 'admin' },
      makeContext: () => ({
        principal: { role: 'admin' },
        isAdmin: true,
        connection: 'local',
      }),
      onTiming: (sample) => samples.push(sample),
    });
    const ok = await dispatcher.dispatch({ v: 1, id: '1', method: 'perf.echo', params: {} });
    expect(ok.ok).toBe(true);
    const failed = await dispatcher.dispatch({ v: 1, id: '2', method: 'perf.boom', params: {} });
    expect(failed.ok).toBe(false);
    // 未知方法不进 handler ⇒ 不产生计时样本（窗口定义 = handler 调用）
    await dispatcher.dispatch({ v: 1, id: '3', method: 'perf.nope', params: {} });
    expect(samples.map((sample) => sample.method)).toEqual(['perf.echo', 'perf.boom']);
    expect(samples.map((sample) => sample.ok)).toEqual([true, false]);
    for (const sample of samples) expect(sample.duration_ms).toBeGreaterThanOrEqual(0);

    // 不注入 onTiming：同样调用照旧成功（零行为变化）
    const plain = createRpcDispatcher({
      table,
      localPrincipal: { role: 'admin' },
      makeContext: () => ({ principal: { role: 'admin' }, isAdmin: true, connection: 'local' }),
    });
    expect((await plain.dispatch({ v: 1, id: '4', method: 'perf.echo', params: {} })).ok).toBe(
      true,
    );
  });
});
