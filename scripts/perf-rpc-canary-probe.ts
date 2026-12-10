#!/usr/bin/env bun
/**
 * perf-rpc-canary-probe — 用 **canary 隔离实例**跑 R-02/R-03 三面＋新鲜度，出一份
 * 判件包 JSON（可 `--out` 落盘）。**additive 脚本，零生产写**。
 *
 * 为什么需要它（owner 转发口径）：`vessel perf rpc` 是测量工具，本身拒绝对生产做写
 * 路径探针；但 inbox 面与 `--freshness` 恰恰是写路径探针，必须在一个**非生产**实例上
 * 跑，才有活体的「投递→可见」读数。缺的正是这一步的编排：把 canary 的 data 根 /
 * 配置 / 成员 id 收齐 → 复用工具 → 出一份带参考阈值比较的判件包。
 *
 * 关于 node-kind 凭证闸（诚实边界）：
 * node 进程启动闸要求 provider 凭证（`hasBootRegistryKey`）。凭证**只能**来自
 * `credentials.json` 信封或 env 间接值——**配置文件里内联 apiKey 被 secrets 守卫拒**，
 * 也没有 `apiKeyFile` 这类配置键（这是设计使然，不是缺口）。因此本脚本**不**尝试自建
 * 带凭证的 node；它面向两种现成形态：
 *   (a) **canary 已有凭证**（推荐）：`--data-dir <canary data 根> --user-config <canary
 *       配置> --instance <canary 实例名>`，本地 attach；
 *   (b) **canary 用 mock 引擎起**：由 ops/canary 在自己那台机器的 spawn 里选 mock 引擎
 *       （`VESSEL_MOCK=1`，5 个确定性场景，不联网）。这是**引擎选择**，由 canary 侧决定，
 *       本脚本不注入任何 env（本脚本全程纯 argv）。
 *
 * 用法：
 *   bun scripts/perf-rpc-canary-probe.ts \
 *     --data-dir D:/canary/data --user-config D:/canary/config/vessel.yaml \
 *     --instance canary --agent member-xxxx \
 *     [--samples 10] [--timeout 30s] [--allow-busy] [--allow-remote] \
 *     [--plan] [--json] [--out pkg.json]
 *
 * 退出码：0 = 判件包已出且参考阈值全在界内；1 = 判件包已出但**有参考阈值越界**（供
 * canary 门禁用）；2 = 用法错 / 隔离闸 REFUSE（**什么都没写**）。
 *
 * @module vessel/perf-rpc-canary-probe
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { DEFAULT_CONFIG } from '../packages/config/src/index';
import {
  assertWriteProbeRootIsolated,
  type DurationStats,
  type FreshnessResult,
  PERF_THRESHOLDS_REFERENCE_MS,
  type PerfRpcJson,
  perfRpcCommand,
} from '../src/cli/commands/perf-command';
import { resolveDataDir } from '../src/data/data-paths';

const USAGE = `Usage: bun scripts/perf-rpc-canary-probe.ts --data-dir <canary data root> \\
  --user-config <canary config> --agent <member id> [--instance <name>] [--samples N] \\
  [--timeout 30s] [--allow-busy] [--allow-remote] [--plan] [--json] [--out <file>]`;

export interface ProbeArgs {
  dataDir: string;
  userConfig: string;
  agent: string;
  instance?: string;
  samples: number;
  timeoutMs?: number;
  allowBusy: boolean;
  allowRemote: boolean;
  plan: boolean;
  json: boolean;
  out?: string;
}

export type ParseResult = { ok: true; args: ProbeArgs } | { ok: false; error: string; exitCode: 2 };

/** `30s` / `1500ms` / `30`（秒）→ 毫秒；非法返回 null。 */
export function parseDuration(raw: string): number | null {
  const trimmed = raw.trim();
  const match = /^(\d+)(ms|s)?$/.exec(trimmed);
  if (match === null) return null;
  const value = Number.parseInt(match[1] ?? '', 10);
  const unit = match[2] ?? 's';
  const ms = unit === 'ms' ? value : value * 1000;
  return ms > 0 && ms <= 600_000 ? ms : null;
}

/** 纯 argv 解析（**不读 env**：本脚本全程纯 argv）。缺项一律 exit 2 + 用法。 */
export function parseProbeArgs(argv: readonly string[]): ParseResult {
  const values = new Map<string, string>();
  const booleans = new Set<string>();
  const booleanFlags = new Set(['--allow-busy', '--allow-remote', '--plan', '--json']);
  const valueFlags = new Set([
    '--data-dir',
    '--user-config',
    '--agent',
    '--instance',
    '--samples',
    '--timeout',
    '--out',
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) continue;
    if (token === '--help' || token === '-h') {
      return { ok: false, error: USAGE, exitCode: 2 };
    }
    if (token.startsWith('--') && token.includes('=')) {
      const [flag, ...rest] = token.split('=');
      const key = flag ?? '';
      if (!valueFlags.has(key))
        return { ok: false, error: `Unknown flag: ${key}\n${USAGE}`, exitCode: 2 };
      values.set(key, rest.join('='));
      continue;
    }
    if (booleanFlags.has(token)) {
      booleans.add(token);
      continue;
    }
    if (valueFlags.has(token)) {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) {
        return { ok: false, error: `Missing value for ${token}\n${USAGE}`, exitCode: 2 };
      }
      values.set(token, next);
      index += 1;
      continue;
    }
    return { ok: false, error: `Unknown argument: ${token}\n${USAGE}`, exitCode: 2 };
  }

  const dataDir = values.get('--data-dir');
  const userConfig = values.get('--user-config');
  const agent = values.get('--agent');
  if (dataDir === undefined || dataDir.trim() === '') {
    return { ok: false, error: `--data-dir <canary data root> is required\n${USAGE}`, exitCode: 2 };
  }
  if (userConfig === undefined || userConfig.trim() === '') {
    return {
      ok: false,
      error: `--user-config <canary config> is required (never fall back to the production config)\n${USAGE}`,
      exitCode: 2,
    };
  }
  if (agent === undefined || agent.trim() === '') {
    return {
      ok: false,
      error: `--agent <member id> is required (inbox face + --freshness deliver to it)\n${USAGE}`,
      exitCode: 2,
    };
  }
  const rawSamples = values.get('--samples');
  const samples = rawSamples === undefined ? 10 : Number.parseInt(rawSamples, 10);
  if (!Number.isInteger(samples) || samples < 1 || samples > 1000) {
    return {
      ok: false,
      error: `--samples must be an integer 1-1000 (got ${rawSamples ?? ''})\n${USAGE}`,
      exitCode: 2,
    };
  }
  const rawTimeout = values.get('--timeout');
  const timeoutMs = rawTimeout === undefined ? undefined : parseDuration(rawTimeout);
  if (rawTimeout !== undefined && timeoutMs === null) {
    return {
      ok: false,
      error: `--timeout must look like 30s / 1500ms (got ${rawTimeout})\n${USAGE}`,
      exitCode: 2,
    };
  }
  const out = values.get('--out');
  return {
    ok: true,
    args: {
      dataDir,
      userConfig,
      agent: agent.trim(),
      ...(values.get('--instance') !== undefined
        ? { instance: values.get('--instance') as string }
        : {}),
      samples,
      ...(timeoutMs !== null && timeoutMs !== undefined ? { timeoutMs } : {}),
      allowBusy: booleans.has('--allow-busy'),
      allowRemote: booleans.has('--allow-remote'),
      plan: booleans.has('--plan'),
      json: booleans.has('--json'),
      ...(out !== undefined ? { out } : {}),
    },
  };
}

/**
 * canary 隔离闸（纯函数）：写路径探针只许打在**非生产**根上。
 * - 生效 data 根必须 ≠ 生产缺省 data 根（复用工具同一份口径）；
 * - `--instance` 若给且等于 `default`，视为生产实例名 ⇒ REFUSE；
 * - `--connect` 远端必须 `--allow-remote` 显式确认（远端无法自证隔离）。
 */
export function assertCanaryIsolation(input: {
  dataDir: string;
  productionRoot: string;
  instance?: string;
  connectUrl?: string | null;
  allowRemote: boolean;
}): { ok: true } | { ok: false; error: string } {
  const root = assertWriteProbeRootIsolated({
    dataDir: input.dataDir,
    defaultDataDir: input.productionRoot,
    probe: 'freshness',
  });
  // 复用工具同一份根判据，只把标签换成 canary 语义（口径单一、文案不串）。
  if (!root.ok) {
    return {
      ok: false,
      error: root.error.replace(/^--freshness refused:/, 'canary probe refused:'),
    };
  }
  if (input.instance !== undefined && input.instance.trim() === 'default') {
    return {
      ok: false,
      error:
        'canary probe refused: --instance default is the production instance name; ' +
        'point --instance at the isolated canary instance.',
    };
  }
  const connect = input.connectUrl?.trim() ?? '';
  if (connect !== '' && !input.allowRemote) {
    return {
      ok: false,
      error:
        'canary probe refused: --connect (remote) cannot prove isolation; pass --allow-remote ' +
        'only after confirming the remote endpoint is the canary instance (never production).',
    };
  }
  return { ok: true };
}

/** 判件包里的一面读数（阈值参考值只作比较，定论归 canary/owner）。 */
export interface VerdictFace {
  value: number | null;
  limit: number;
  within: boolean | null;
}

export interface CanaryPackage {
  tool: 'perf-rpc-canary-probe';
  as_of: string;
  target: PerfRpcJson['target'];
  probe: {
    instance?: string;
    agent_id: string;
    samples: number;
    idle: PerfRpcJson['idle'];
    cold_start_ms: number;
    warmup: number;
  };
  readings: {
    list: DurationStats;
    detail: DurationStats;
    inbox: DurationStats;
  };
  freshness?: {
    visible_s: FreshnessResult['faces'];
    reproduced_over_5s: boolean;
    timeout_ms: number;
    marker: string;
  };
  server_timing: PerfRpcJson['server_timing'];
  data_scale: PerfRpcJson['data_scale'];
  reference_comparison: {
    /** 只做「读数 vs 参考阈值」的比较，**不是**判件结论。 */
    list_p95: VerdictFace;
    detail_p95: VerdictFace;
    inbox_p95: VerdictFace;
    freshness_max_s: VerdictFace;
    over_reference: string[];
    note: string;
  };
  tool_exit_code: number;
  errors: string[];
}

const emptyStats = (): DurationStats => ({
  count: 0,
  errors: 0,
  min_ms: null,
  p50_ms: null,
  p95_ms: null,
  max_ms: null,
  samples_ms: [],
});

/** 三面读数 + 新鲜度 → 判件包（纯函数：不联网、不写盘；比较只作参考）。 */
export function buildProbePackage(
  payload: PerfRpcJson,
  input: { agent: string; samples: number; toolExitCode: number; errors: string[] },
): CanaryPackage {
  const reference = PERF_THRESHOLDS_REFERENCE_MS;
  const listStats = payload.faces.list?.stats ?? emptyStats();
  const detailStats = payload.faces.detail?.stats ?? emptyStats();
  const inboxStats = payload.faces.inbox?.stats ?? emptyStats();
  /** 读数 vs 参考阈值（缺读数 = null，不编造「在界内」）。 */
  const compare = (value: number | null, limit: number): VerdictFace => ({
    value,
    limit,
    within: value === null ? null : value <= limit,
  });
  const list = compare(listStats.p95_ms, reference.list_p95);
  const detail = compare(detailStats.p95_ms, reference.detail_p95);
  const inbox = compare(inboxStats.p95_ms, reference.inbox_p95);

  const visibleValues =
    payload.freshness === undefined
      ? []
      : (['list', 'detail', 'inbox'] as const)
          .map((name) => payload.freshness?.faces[name].visible_s ?? null)
          .filter((value): value is number => value !== null);
  const freshnessMax = visibleValues.length === 0 ? null : Math.max(...visibleValues);
  const freshness: VerdictFace = {
    value: freshnessMax,
    limit: reference.freshness_p95,
    within:
      payload.freshness === undefined
        ? null
        : payload.freshness.reproduced_over_5s
          ? false
          : freshnessMax === null
            ? null
            : freshnessMax * 1000 <= reference.freshness_p95,
  };

  const over: string[] = [];
  for (const [name, item] of [
    ['list_p95', list],
    ['detail_p95', detail],
    ['inbox_p95', inbox],
    ['freshness_max_s', freshness],
  ] as const) {
    if (item.within === false) over.push(name);
  }

  return {
    tool: 'perf-rpc-canary-probe',
    as_of: payload.as_of,
    target: payload.target,
    probe: {
      ...(payload.target.instance !== undefined ? { instance: payload.target.instance } : {}),
      agent_id: input.agent,
      samples: input.samples,
      idle: payload.idle,
      cold_start_ms: payload.cold_start_ms,
      warmup: payload.warmup,
    },
    readings: { list: listStats, detail: detailStats, inbox: inboxStats },
    ...(payload.freshness !== undefined
      ? {
          freshness: {
            visible_s: payload.freshness.faces,
            reproduced_over_5s: payload.freshness.reproduced_over_5s,
            timeout_ms: payload.freshness.timeout_ms,
            marker: payload.freshness.marker,
          },
        }
      : {}),
    server_timing: payload.server_timing ?? null,
    data_scale: payload.data_scale,
    reference_comparison: {
      list_p95: list,
      detail_p95: detail,
      inbox_p95: inbox,
      freshness_max_s: freshness,
      over_reference: over,
      note: 'reference comparison only — the pass/fail judgement belongs to canary/owner',
    },
    tool_exit_code: input.toolExitCode,
    errors: input.errors,
  };
}

function printHuman(pkg: CanaryPackage): string {
  const lines: string[] = [];
  lines.push('perf-rpc-canary-probe · canary 判件包（参考比较，非判件结论）');
  lines.push(`  target: ${pkg.target.kind} ${pkg.target.base_url} data_dir=${pkg.target.data_dir}`);
  lines.push(
    `  idle: running=${pkg.probe.idle.running ?? '-'} queued=${pkg.probe.idle.queued ?? '-'} ` +
      `max_concurrency=${pkg.probe.idle.max_concurrency ?? '-'} status=${pkg.probe.idle.status ?? '-'}`,
  );
  lines.push(
    `  cold_start_ms=${pkg.probe.cold_start_ms} samples=${pkg.probe.samples} agent=${pkg.probe.agent_id}`,
  );
  for (const name of ['list', 'detail', 'inbox'] as const) {
    const stats = pkg.readings[name];
    lines.push(
      `  ${name.padEnd(7)} n=${stats.count} err=${stats.errors} min=${stats.min_ms ?? '-'} ` +
        `p50=${stats.p50_ms ?? '-'} p95=${stats.p95_ms ?? '-'} max=${stats.max_ms ?? '-'}`,
    );
  }
  if (pkg.freshness !== undefined) {
    const bits = (['list', 'detail', 'inbox'] as const).map((name) => {
      const value = pkg.freshness?.visible_s[name].visible_s ?? null;
      return `${name}=${value === null ? 'not-visible' : `${value}s`}`;
    });
    lines.push(
      `  freshness: ${bits.join('  ')} reproduced_over_5s=${pkg.freshness.reproduced_over_5s}`,
    );
  }
  const comparison = pkg.reference_comparison;
  lines.push(
    `  reference: list p95=${comparison.list_p95.value ?? '-'}/${comparison.list_p95.limit}ms ` +
      `detail p95=${comparison.detail_p95.value ?? '-'}/${comparison.detail_p95.limit}ms ` +
      `inbox p95=${comparison.inbox_p95.value ?? '-'}/${comparison.inbox_p95.limit}ms ` +
      `freshness=${comparison.freshness_max_s.value ?? '-'}/${comparison.freshness_max_s.limit}ms`,
  );
  lines.push(
    `  over_reference=${comparison.over_reference.length === 0 ? '(none)' : comparison.over_reference.join(',')}`,
  );
  if (pkg.errors.length > 0) lines.push(`  errors: ${pkg.errors.join(' | ')}`);
  return lines.join('\n');
}

/** 主入口（可注入 argv 供测试）。 */
export async function runProbe(argv: readonly string[]): Promise<number> {
  const parsed = parseProbeArgs(argv);
  if (!parsed.ok) {
    process.stderr.write(`${parsed.error}\n`);
    return parsed.exitCode;
  }
  const args = parsed.args;
  // 生产根基线 = **默认配置**展开（不吃 canary 配置，也不吃 cwd 的项目配置）。
  const productionRoot = resolveDataDir(DEFAULT_CONFIG, {});
  const isolation = assertCanaryIsolation({
    dataDir: args.dataDir,
    productionRoot,
    ...(args.instance !== undefined ? { instance: args.instance } : {}),
    allowRemote: args.allowRemote,
  });
  if (!isolation.ok) {
    process.stderr.write(`${isolation.error}\n`);
    return 2;
  }
  if (args.plan) {
    process.stdout.write(
      `perf-rpc-canary-probe plan (no RPC issued, nothing written):\n` +
        `  data_dir=${path.resolve(args.dataDir)}\n` +
        `  user_config=${path.resolve(args.userConfig)}\n` +
        `  instance=${args.instance ?? '(attach)'} agent=${args.agent} samples=${args.samples}` +
        `${args.timeoutMs !== undefined ? ` timeout=${args.timeoutMs}ms` : ''}\n`,
    );
    return 0;
  }

  const result = await perfRpcCommand({
    faces: 'list,detail,inbox',
    samples: args.samples,
    json: true,
    freshness: true,
    scratch: true,
    allowBusy: args.allowBusy,
    dataDir: args.dataDir,
    ...(args.instance !== undefined ? { instance: args.instance } : {}),
    agent: args.agent,
    ...(args.timeoutMs !== undefined ? { freshnessTimeoutMs: args.timeoutMs } : {}),
    env: {},
  });
  if (result.exitCode === 2) {
    // 工具的隔离闸 / idle 闸拒绝：原样透出，退出 2（什么都没写）。
    process.stderr.write(result.stderr);
    return 2;
  }
  let payload: PerfRpcJson;
  try {
    payload = JSON.parse(result.stdout) as PerfRpcJson;
  } catch (error) {
    process.stderr.write(
      `perf rpc returned unparsable JSON: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 2;
  }
  const pkg = buildProbePackage(payload, {
    agent: args.agent,
    samples: args.samples,
    toolExitCode: result.exitCode,
    errors: [
      ...payload.errors,
      ...(result.stderr.trim() === '' ? [] : result.stderr.trim().split('\n')),
    ],
  });
  const serialized = JSON.stringify(pkg, null, 2);
  if (args.out !== undefined) {
    fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
    fs.writeFileSync(path.resolve(args.out), `${serialized}\n`, 'utf-8');
  }
  process.stdout.write(`${args.json ? serialized : printHuman(pkg)}\n`);
  if (args.out !== undefined) process.stdout.write(`package written: ${path.resolve(args.out)}\n`);
  return pkg.reference_comparison.over_reference.length === 0 && pkg.tool_exit_code === 0 ? 0 : 1;
}

if (import.meta.main) {
  const code = await runProbe(process.argv.slice(2));
  process.exit(code);
}
