/**
 * 回归测试：perf-rpc-canary-probe（canary 判件编排脚本）。
 *
 * 锁住的不变量：
 * 1. **纯 argv**：缺 `--data-dir/--user-config/--agent` 一律 exit 2（绝不回落到生产配置）；
 * 2. **隔离闸**：生效 data 根 = 生产缺省根 ⇒ REFUSE（**只**倚 data-root，实例名不作判据——
 *    `default` 是合法 scratch 名）；
 *    远端 `--connect` 未 `--allow-remote` ⇒ REFUSE（远端无法自证隔离）；
 * 3. **判件包形状**：三面 p95 + 新鲜度可见秒数 + 服务端 handler 时间 + 数据规模；
 *    参考阈值比较只作 reference（缺读数 = null，不编造成「在界内」）；
 * 4. `--plan` 只打印不连目标（零 RPC、零写）。
 */
import { describe, expect, it } from 'bun:test';
import * as os from 'node:os';
import * as path from 'node:path';
import { DEFAULT_CONFIG } from '../../packages/config/src/index';
import type { PerfRpcJson } from '../../src/cli/commands/perf-command';
import { resolveDataDir } from '../../src/data/data-paths';
import {
  assertCanaryIsolation,
  buildProbePackage,
  defaultScratchDir,
  parseDuration,
  parseProbeArgs,
  runProbe,
} from '../perf-rpc-canary-probe';

const PROD_ROOT = resolveDataDir(DEFAULT_CONFIG, {});
const CANARY_DATA = 'D:/canary/data';
const CANARY_CONFIG = 'D:/canary/config/vessel.yaml';
const AGENT = 'member-canary-1';

function baseArgs(extra: string[] = []): string[] {
  return ['--data-dir', CANARY_DATA, '--user-config', CANARY_CONFIG, '--agent', AGENT, ...extra];
}

describe('canary probe · argv 解析（纯 argv，无 env）', () => {
  it('必备三项缺一即 exit 2', () => {
    expect(parseProbeArgs(['--data-dir', CANARY_DATA]).ok).toBe(false);
    expect(parseProbeArgs(['--data-dir', CANARY_DATA, '--agent', AGENT]).ok).toBe(false);
    expect(parseProbeArgs(['--user-config', CANARY_CONFIG, '--agent', AGENT]).ok).toBe(false);
  });

  it('合法 argv → 结构化参数（含 --flag=value 形态）', () => {
    const parsed = parseProbeArgs([
      '--data-dir',
      CANARY_DATA,
      '--user-config',
      CANARY_CONFIG,
      '--agent',
      AGENT,
      '--instance',
      'canary',
      '--samples',
      '5',
      '--timeout',
      '20s',
      '--allow-busy',
    ]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.args.samples).toBe(5);
    expect(parsed.args.timeoutMs).toBe(20_000);
    expect(parsed.args.allowBusy).toBe(true);
    expect(parsed.args.instance).toBe('canary');

    const inline = parseProbeArgs([
      '--data-dir=D:/canary/data',
      '--user-config=D:/canary/config/vessel.yaml',
      '--agent=member-canary-1',
    ]);
    expect(inline.ok).toBe(true);
  });

  it('--bootstrap 可无值：缺省落在仓外 tmp（ops 口径）', () => {
    const parsed = parseProbeArgs(['--bootstrap', '--samples', '2']);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.args.bootstrapDir).toBeDefined();
    const dir = parsed.args.bootstrapDir as string;
    expect(path.isAbsolute(dir)).toBe(true);
    // 仓外：不含工作树路径片段
    expect(dir.toLowerCase()).not.toContain('worktrees');
    // 缺省目录 = 系统 tmp 下的 perf-rpc-canary-*
    expect(path.dirname(dir)).toBe(os.tmpdir());
    expect(path.basename(dir).startsWith('perf-rpc-canary-')).toBe(true);
    expect(defaultScratchDir().startsWith(path.join(os.tmpdir(), 'perf-rpc-canary-'))).toBe(true);
  });

  it('--bootstrap 带值 ⇒ 用调用方路径', () => {
    const parsed = parseProbeArgs([
      '--bootstrap',
      'D:/scratch/canary-3',
      '--create-agent',
      'perf-canary',
    ]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.args.bootstrapDir).toBe('D:/scratch/canary-3');
    expect(parsed.args.createAgent).toBe('perf-canary');
  });

  it('未知参数 / 非法样本数 / 非法时长 ⇒ exit 2', () => {
    expect(parseProbeArgs([...baseArgs(), '--bogus']).ok).toBe(false);
    expect(parseProbeArgs(baseArgs(['--samples', '0'])).ok).toBe(false);
    expect(parseProbeArgs(baseArgs(['--samples', 'abc'])).ok).toBe(false);
    expect(parseProbeArgs(baseArgs(['--timeout', 'soon'])).ok).toBe(false);
  });

  it('时长解析：30 → 30s；1500ms → 1500；越界拒', () => {
    expect(parseDuration('30')).toBe(30_000);
    expect(parseDuration('1500ms')).toBe(1_500);
    expect(parseDuration('30s')).toBe(30_000);
    expect(parseDuration('601s')).toBeNull();
    expect(parseDuration('')).toBeNull();
  });
});

describe('canary probe · 隔离闸', () => {
  it('生效 data 根 = 生产缺省根 ⇒ REFUSE', () => {
    const result = assertCanaryIsolation({
      dataDir: PROD_ROOT,
      productionRoot: PROD_ROOT,
      allowRemote: false,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('production root');
  });

  it('--instance default 在 scratch data 根下**放行**（名不是隔离判据）', () => {
    // bug 回归：曾按实例名拒 `default`，误伤合法的 scratch canary（ops 实测 default 可跑）。
    expect(
      assertCanaryIsolation({
        dataDir: CANARY_DATA,
        productionRoot: PROD_ROOT,
        instance: 'default',
        allowRemote: false,
      }),
    ).toEqual({ ok: true });
  });

  it('生产根仍 REFUSE（真闸不看名字）', () => {
    const result = assertCanaryIsolation({
      dataDir: PROD_ROOT,
      productionRoot: PROD_ROOT,
      instance: 'default',
      allowRemote: false,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('production root');
  });

  it('远端 --connect 未显式 --allow-remote ⇒ REFUSE', () => {
    const result = assertCanaryIsolation({
      dataDir: CANARY_DATA,
      productionRoot: PROD_ROOT,
      connectUrl: 'https://canary.example/v1',
      allowRemote: false,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('--allow-remote');
  });

  it('canary data 根 + 显式确认 ⇒ 放行', () => {
    expect(
      assertCanaryIsolation({
        dataDir: CANARY_DATA,
        productionRoot: PROD_ROOT,
        instance: 'canary',
        allowRemote: true,
      }),
    ).toEqual({ ok: true });
  });
});

function payload(overrides: Partial<PerfRpcJson> = {}): PerfRpcJson {
  return {
    tool: 'perf-rpc',
    as_of: '2026-12-10T12:00:00.000Z',
    epoch_ms: 1,
    target: {
      kind: 'local',
      base_url: 'http://127.0.0.1:19731/v1',
      instance: 'canary',
      data_dir: CANARY_DATA,
    },
    idle: {
      running: 0,
      queued: 0,
      max_concurrency: 1,
      status: 'idle',
      allow_busy: false,
    },
    cold_start_ms: 120,
    warmup: 1,
    samples: 5,
    faces: {
      list: {
        rpc: 'sessions.list',
        mode: 'read',
        stats: {
          count: 5,
          errors: 0,
          min_ms: 20,
          p50_ms: 30,
          p95_ms: 40,
          max_ms: 45,
          samples_ms: [20, 25, 30, 35, 40],
        },
      },
      detail: {
        rpc: 'sessions.get',
        mode: 'read',
        stats: {
          count: 5,
          errors: 0,
          min_ms: 100,
          p50_ms: 200,
          p95_ms: 900,
          max_ms: 950,
          samples_ms: [100, 200, 300, 400, 900],
        },
      },
      inbox: {
        rpc: 'agents.send→agents.inbox',
        mode: 'delivery',
        stats: {
          count: 5,
          errors: 1,
          min_ms: 50,
          p50_ms: 80,
          p95_ms: 120,
          max_ms: 130,
          samples_ms: [50, 60, 80, 100, 120],
        },
      },
    },
    data_scale: {
      sessions: 12,
      messages_total: 340,
      inbox_entries: 2,
      inbox_unread: 1,
      inbox_pending: 1,
    },
    server_timing: {
      methods: [
        {
          method: 'sessions.list',
          count: 5,
          errors: 0,
          min_ms: 5,
          p50_ms: 8,
          p95_ms: 9,
          max_ms: 10,
        },
      ],
      omitted_methods: 0,
    },
    freshness: {
      marker: 'perf-freshness-1-abc',
      agent_id: AGENT,
      session_id: 'sess-1',
      message_id: 'msg-1',
      delivered_at: 1,
      poll_interval_ms: 200,
      timeout_ms: 30_000,
      faces: {
        list: { visible_s: 1.2, within_5s: true, applicable: true },
        detail: { visible_s: 0.4, within_5s: true, applicable: true },
        inbox: { visible_s: 0.2, within_5s: true, applicable: true },
      },
      reproduced_over_5s: false,
      errors: [],
    },
    thresholds_reference_ms: {
      list_p95: 300,
      detail_p95: 800,
      inbox_p95: 2_000,
      freshness_p95: 2_000,
      freshness_reproduce_over: 5_000,
    },
    errors: [],
    ...overrides,
  };
}

describe('canary probe · 判件包', () => {
  it('参考比较：越界项点名，缺读数记 null（不编造在界内）', () => {
    const pkg = buildProbePackage(payload(), {
      agent: AGENT,
      samples: 5,
      toolExitCode: 0,
      errors: [],
    });
    expect(pkg.tool).toBe('perf-rpc-canary-probe');
    expect(pkg.reference_comparison.list_p95.within).toBe(true);
    expect(pkg.reference_comparison.detail_p95.within).toBe(false); // 900 > 800
    expect(pkg.reference_comparison.inbox_p95.within).toBe(true);
    expect(pkg.reference_comparison.freshness_max_s.value).toBe(1.2);
    expect(pkg.reference_comparison.freshness_max_s.within).toBe(true);
    expect(pkg.reference_comparison.over_reference).toEqual(['detail_p95']);
    expect(pkg.reference_comparison.note).toContain('canary/owner');

    const missing = buildProbePackage(payload({ faces: {} }), {
      agent: AGENT,
      samples: 5,
      toolExitCode: 1,
      errors: ['detail: timeout'],
    });
    expect(missing.reference_comparison.list_p95.value).toBeNull();
    expect(missing.reference_comparison.list_p95.within).toBeNull();
    expect(missing.reference_comparison.over_reference).toEqual([]);
    expect(missing.errors).toContain('detail: timeout');
  });

  it('bug 回归：0.31s 且 reproduced=false ⇒ within=true，且单位一致（s/s、ms/ms）', () => {
    const fast = payload({
      freshness: {
        ...payload().freshness,
        faces: {
          list: { visible_s: 0.31, within_5s: true, applicable: true },
          detail: { visible_s: 0.2, within_5s: true, applicable: true },
          inbox: { visible_s: 0.12, within_5s: true, applicable: true },
        },
        reproduced_over_5s: false,
      },
    } as Partial<PerfRpcJson>);
    const pkg = buildProbePackage(fast, {
      agent: AGENT,
      samples: 5,
      toolExitCode: 0,
      errors: [],
    });
    const comparison = pkg.reference_comparison;
    expect(comparison.freshness_max_s.value).toBe(0.31);
    expect(comparison.freshness_max_s.unit).toBe('s');
    expect(comparison.freshness_max_s.limit).toBe(2); // 2000ms 上限换成秒
    expect(comparison.freshness_max_s.within).toBe(true);
    expect(comparison.over_reference).not.toContain('freshness_max_s');
    // p95 面一律 ms/ms，不与秒混标
    expect(comparison.list_p95.unit).toBe('ms');
    expect(comparison.list_p95.limit).toBe(300);
    expect(comparison.detail_p95.unit).toBe('ms');
    expect(comparison.inbox_p95.unit).toBe('ms');
  });

  it('bug 回归：applicable=false 的面（空闲 inbox）不参与新鲜度判定，不制造假越界', () => {
    const withinFaces = payload().faces;
    const idle = payload({
      // p95 面全部在界内（本测例只考察 freshness 判定，不掺 p95 越界）
      faces: {
        ...withinFaces,
        detail: {
          rpc: 'sessions.get',
          mode: 'read',
          stats: {
            count: 5,
            errors: 0,
            min_ms: 100,
            p50_ms: 200,
            p95_ms: 500,
            max_ms: 520,
            samples_ms: [100, 200, 300, 400, 500],
          },
        },
      },
      freshness: {
        ...payload().freshness,
        faces: {
          list: { visible_s: 0.3, within_5s: true, applicable: true },
          detail: { visible_s: 0.2, within_5s: true, applicable: true },
          inbox: { visible_s: null, within_5s: false, applicable: false },
        },
        reproduced_over_5s: false,
      },
    } as Partial<PerfRpcJson>);
    const pkg = buildProbePackage(idle, {
      agent: AGENT,
      samples: 5,
      toolExitCode: 0,
      errors: [],
    });
    expect(pkg.reference_comparison.freshness_max_s.value).toBe(0.3);
    expect(pkg.reference_comparison.freshness_max_s.within).toBe(true);
    expect(pkg.reference_comparison.over_reference).toEqual([]);
  });

  it('ops 反证复现（忙包 55aaff41）：0.01s ＋ list/detail 未观测 ⇒ within:true，不假红', () => {
    const busy = payload({
      faces: {
        list: {
          rpc: 'sessions.list',
          mode: 'read',
          stats: {
            count: 10,
            errors: 0,
            min_ms: 1,
            p50_ms: 2,
            p95_ms: 3,
            max_ms: 4,
            samples_ms: [1, 2],
          },
        },
        detail: {
          rpc: 'sessions.get',
          mode: 'read',
          stats: {
            count: 10,
            errors: 0,
            min_ms: 5,
            p50_ms: 8,
            p95_ms: 12,
            max_ms: 14,
            samples_ms: [5, 8],
          },
        },
        inbox: {
          rpc: 'agents.send→agents.inbox',
          mode: 'delivery',
          stats: {
            count: 10,
            errors: 0,
            min_ms: 2,
            p50_ms: 5,
            p95_ms: 9,
            max_ms: 11,
            samples_ms: [2, 5],
          },
        },
      },
      freshness: {
        ...payload().freshness,
        faces: {
          list: { visible_s: null, within_5s: false, applicable: false, unobserved: true },
          detail: { visible_s: null, within_5s: false, applicable: false, unobserved: true },
          inbox: { visible_s: 0.01, within_5s: true, applicable: true },
        },
        reproduced_over_5s: false,
      },
    } as Partial<PerfRpcJson>);
    const pkg = buildProbePackage(busy, {
      agent: AGENT,
      samples: 10,
      toolExitCode: 0,
      errors: [],
    });
    expect(pkg.reference_comparison.freshness_max_s).toEqual({
      value: 0.01,
      unit: 's',
      limit: 2,
      within: true,
    });
    expect(pkg.reference_comparison.over_reference).toEqual([]);
  });

  it('ops 反证复现（空闲包 9ecd97c4）：全面 null ⇒ 不虚假 false，over_reference 为空', () => {
    const idle = payload({
      faces: {
        list: {
          rpc: 'sessions.list',
          mode: 'read',
          stats: {
            count: 10,
            errors: 0,
            min_ms: 1,
            p50_ms: 2,
            p95_ms: 3,
            max_ms: 4,
            samples_ms: [1, 2],
          },
        },
        detail: {
          rpc: 'sessions.get',
          mode: 'read',
          stats: {
            count: 10,
            errors: 0,
            min_ms: 5,
            p50_ms: 8,
            p95_ms: 12,
            max_ms: 14,
            samples_ms: [5, 8],
          },
        },
        inbox: {
          rpc: 'agents.send→agents.inbox',
          mode: 'delivery',
          stats: {
            count: 0,
            errors: 0,
            min_ms: null,
            p50_ms: null,
            p95_ms: null,
            max_ms: null,
            samples_ms: [],
          },
          skipped: true,
          skip_reason: 'node is idle',
        },
      },
      freshness: {
        ...payload().freshness,
        faces: {
          list: { visible_s: null, within_5s: false, applicable: false, unobserved: true },
          detail: { visible_s: null, within_5s: false, applicable: false, unobserved: true },
          inbox: { visible_s: null, within_5s: false, applicable: false },
        },
        reproduced_over_5s: false,
      },
    } as Partial<PerfRpcJson>);
    const pkg = buildProbePackage(idle, {
      agent: AGENT,
      samples: 10,
      toolExitCode: 0,
      errors: [],
    });
    expect(pkg.reference_comparison.freshness_max_s.value).toBeNull();
    expect(pkg.reference_comparison.freshness_max_s.within).toBeNull();
    expect(pkg.reference_comparison.over_reference).toEqual([]);
  });

  it('新鲜度 >5s 复现 ⇒ freshness 参考比较判越界', () => {
    const slow = payload({
      freshness: {
        ...payload().freshness,
        faces: {
          list: { visible_s: 7.4, within_5s: false, applicable: true },
          detail: { visible_s: 3.1, within_5s: true, applicable: true },
          inbox: { visible_s: 0.2, within_5s: true, applicable: true },
        },
        reproduced_over_5s: true,
      },
    } as Partial<PerfRpcJson>);
    const pkg = buildProbePackage(slow, {
      agent: AGENT,
      samples: 5,
      toolExitCode: 0,
      errors: [],
    });
    expect(pkg.freshness?.reproduced_over_5s).toBe(true);
    expect(pkg.reference_comparison.freshness_max_s.value).toBe(7.4);
    expect(pkg.reference_comparison.freshness_max_s.within).toBe(false);
    expect(pkg.reference_comparison.over_reference).toContain('freshness_max_s');
  });

  it('服务端 handler 时间与数据规模原样进包（墙钟可拆解）', () => {
    const pkg = buildProbePackage(payload(), {
      agent: AGENT,
      samples: 5,
      toolExitCode: 0,
      errors: [],
    });
    expect(pkg.server_timing?.methods[0]?.method).toBe('sessions.list');
    expect(pkg.data_scale.sessions).toBe(12);
    expect(pkg.probe.agent_id).toBe(AGENT);
  });
});

describe('canary probe · 入口', () => {
  it('生产 data 根 ⇒ exit 2（零 RPC）', async () => {
    const code = await runProbe([
      '--data-dir',
      PROD_ROOT,
      '--user-config',
      CANARY_CONFIG,
      '--agent',
      AGENT,
      '--plan',
    ]);
    expect(code).toBe(2);
  });

  it('缺参数 ⇒ exit 2', async () => {
    expect(await runProbe([])).toBe(2);
  });

  it('--plan 只打印不连目标 ⇒ exit 0', async () => {
    expect(await runProbe(baseArgs(['--plan']))).toBe(0);
  });
});
