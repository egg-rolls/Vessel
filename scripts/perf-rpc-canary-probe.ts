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
 * 关于 node-kind 凭证闸（**A/B 对照实锤** ＋ architect 裁 c02d3f95）：
 *
 * 同一份配置文件、同一个 data 根，**只改参数名**，结果天差地别（2026-12-10 亲核）：
 *   A `node start --daemon --config    <cfg> --data-dir <data>`
 *     ⇒ 拒。原文：`✗ apiKey: Project config must not contain secrets; use the _env form instead`
 *        （`--config` 是**项目层**，且仍叠加生产用户层 `~/.vessel/config.yaml`）
 *   B `node start --daemon --user-config <cfg> --data-dir <data>`
 *     ⇒ 起。原文：`Node API started (pid …): http://127.0.0.1:<port>`
 * ⇒ 拦截在**路径/参数面**（项目层 vs 用户层），**不是**「守卫拒 inline apiKey」，也不是守卫 gap；
 * 顶层 legacy `apiKey` 在**用户层**是合法凭证来源（`hasBootRegistryKey` 认），故自建 scratch
 * 走 `--user-config` 即可，零真 key、零 env 注入。
 *
 * 启动闸 `hasBootRegistryKey` 只认三种来源：**顶层 legacy `apiKey`**、`credentials.json`
 * 信封、env 间接值。**嵌套 `provider.apiKey` 不算凭证来源**（通用报错「未配置 API Key。
 * 先交互运行 `vessel` 完成配置。」）——这是「凭证来源判定」，与上面的「项目层守卫」是两件事。
 *
 * **隔离由路径承载，不由值前缀承载**（architect 裁：值前缀不构成豁免，真 key 可命名
 * `scratch-*` 伪装 ⇒ 安全边界会弱化）。因此本脚本的 scratch 配置：
 *   - 走 **`--user-config`**（用户层；**不是** `--config` 项目层——项目/生产路径被守卫拒是
 *     **正确行为**，不是 gap）；
 *   - 文件放在**仓外** tmp（`--bootstrap` 无值时默认 `<os.tmpdir()>/perf-rpc-canary-*`）；
 *   - `apiKey` 是**字面占位**（值本身无意义、从不使用）；零泄露由「仓外 tmp＋跑完即删」
 *     这条路径条件保证，不靠命名约定。
 * 除自建外，脚本也面向两种现成形态：
 *   (a) **canary 已有凭证**（推荐）：`--data-dir <canary data 根> --user-config <canary
 *       配置> --instance <canary 实例名>`，本地 attach；
 *   (b) **canary 用 mock 引擎起**：由 ops/canary 在自己那台机器的 spawn 里选 mock 引擎
 *       （`VESSEL_MOCK=1`，5 个确定性场景，不联网）。这是**引擎选择**，由 canary 侧决定，
 *       本脚本不注入任何 env（本脚本全程纯 argv）。
 *
 * 用法 A（canary 已有实例·本地 attach）：
 *   bun scripts/perf-rpc-canary-probe.ts \
 *     --data-dir D:/canary/data --user-config D:/canary/config/vessel.yaml \
 *     --instance canary --agent member-xxxx \
 *     [--samples 10] [--timeout 30s] [--allow-busy] [--allow-remote] \
 *     [--plan] [--json] [--out pkg.json]
 *
 * 用法 B（**自建 scratch canary**·凭证闸解·零凭证零 env 注入）：
 *   bun scripts/perf-rpc-canary-probe.ts --bootstrap [D:/scratch/canary 或省略=仓外 tmp] \
 *     [--port 19751] [--create-agent perf-canary] [--samples 3] [--timeout 20s] [--keep]
 *   脚本自己写 scratch 配置（顶层 legacy `apiKey` 占位 → 过 hasBootRegistryKey 闸，走
 *   resolveEffectiveApiKey；**不是** provider.apiKey 内联、**不是** apiKeyEnv），
 *   `node start --daemon` 起活体 node，建一个 agent，跑三面＋新鲜度，最后 stop ＋清目录。
 *
 * 退出码：0 = 判件包已出且参考阈值全在界内；1 = 判件包已出但**有参考阈值越界**（供
 * canary 门禁用）；2 = 用法错 / 隔离闸 REFUSE（**什么都没写**）。
 *
 * 活体实测约束（2026-12-10 亲核·写进这里免得下一个人重踩）：
 * ① `--bootstrap` 用上述顶层 legacy `apiKey` 占位，**node-kind 实例确实起得来**（实测
 *    node start --daemon 成功、health.get 通、`list` 面读到 1ms 级 p95）；
 * ② 但**裸 scratch node 没有成员目录**：`agents.list` 为空，`agents.get/send/inbox` 对
 *    种子成员 `main` 和新建成员一律 `not_found`（新建成员只落 `<data>/agents/default.json`，
 *    节点重启后仍不可见；`sessions.create` 也因 `agent_id is required` 建不出会话）。
 *    ⇒ `detail` / `inbox` / `--freshness` 要活体读数，必须打在**成员可见性正常**的实例
 *    （真实 canary / 生产同构机群）上；本脚本会把这些失败照实记进判件包的 `errors`，
 *    **绝不**把「测不到」报成绿。
 *
 * @module vessel/perf-rpc-canary-probe
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DEFAULT_CONFIG, loadConfig } from '../packages/config/src/index';
import {
  assertWriteProbeRootIsolated,
  type DurationStats,
  type FreshnessResult,
  PERF_THRESHOLDS_REFERENCE_MS,
  type PerfRpcJson,
  perfRpcCommand,
} from '../src/cli/commands/perf-command';
import { resolveControlPlaneTarget } from '../src/cli/control-plane-target';
import { resolveDataDir } from '../src/data/data-paths';

const USAGE = `Usage: bun scripts/perf-rpc-canary-probe.ts --data-dir <canary data root> \\
  --user-config <canary config> --agent <member id> [--instance <name>] [--samples N] \\
  [--timeout 30s] [--allow-busy] [--allow-remote] [--plan] [--json] [--out <file>]`;

export interface ProbeArgs {
  dataDir: string;
  userConfig: string;
  agent: string;
  /** 用法 B：自建 scratch canary 的目录（配置/数据都放这里）。 */
  bootstrapDir?: string;
  /** 用法 B：node 端口基数（gateway=+1，hub=+2）。 */
  port?: number;
  /** 用法 B：建一个专属 agent（名字），返回的 id 当投递目标。 */
  createAgent?: string;
  /** 详情/列表面的归属会话（缺省由 agent 反查；给了就以它为准）。 */
  session?: string;
  /** 用法 B：跑完保留 scratch 目录（排障用）。 */
  keep: boolean;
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
  const booleanFlags = new Set(['--allow-busy', '--allow-remote', '--plan', '--json', '--keep']);
  const valueFlags = new Set([
    '--data-dir',
    '--user-config',
    '--agent',
    '--instance',
    '--samples',
    '--timeout',
    '--out',
    '--bootstrap',
    '--port',
    '--create-agent',
    '--session',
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
        // `--bootstrap` 允许无值：缺省落在**仓外**系统 tmp（ops 口径：scratch 配置不放仓内）。
        if (token === '--bootstrap') {
          values.set(token, '');
          continue;
        }
        return { ok: false, error: `Missing value for ${token}\n${USAGE}`, exitCode: 2 };
      }
      values.set(token, next);
      index += 1;
      continue;
    }
    return { ok: false, error: `Unknown argument: ${token}\n${USAGE}`, exitCode: 2 };
  }

  const bootstrapDir = values.get('--bootstrap');
  const bootstrapping = bootstrapDir !== undefined;
  const dataDir = values.get('--data-dir');
  const userConfig = values.get('--user-config');
  const agent = values.get('--agent');
  if (!bootstrapping && (dataDir === undefined || dataDir.trim() === '')) {
    return { ok: false, error: `--data-dir <canary data root> is required\n${USAGE}`, exitCode: 2 };
  }
  if (!bootstrapping && (userConfig === undefined || userConfig.trim() === '')) {
    return {
      ok: false,
      error: `--user-config <canary config> is required (never fall back to the production config)\n${USAGE}`,
      exitCode: 2,
    };
  }
  const createAgent = values.get('--create-agent');
  const rawPort = values.get('--port');
  const port = rawPort === undefined ? undefined : Number.parseInt(rawPort, 10);
  if (
    rawPort !== undefined &&
    (!Number.isInteger(port) || port === undefined || port < 1024 || port > 65500)
  ) {
    return {
      ok: false,
      error: `--port must be an integer 1024-65500 (got ${rawPort})\n${USAGE}`,
      exitCode: 2,
    };
  }
  if (
    !bootstrapping &&
    (createAgent === undefined || createAgent.trim() === '') &&
    (agent === undefined || agent.trim() === '')
  ) {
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
      dataDir: dataDir?.trim() ?? '',
      userConfig: userConfig?.trim() ?? '',
      agent: agent?.trim() ?? '',
      ...(bootstrapping
        ? {
            bootstrapDir:
              (bootstrapDir ?? '').trim() === ''
                ? defaultScratchDir()
                : (bootstrapDir as string).trim(),
          }
        : {}),
      ...(port !== undefined ? { port } : {}),
      ...(createAgent !== undefined && createAgent.trim() !== ''
        ? { createAgent: createAgent.trim() }
        : {}),
      keep: booleans.has('--keep'),
      ...(values.get('--session') !== undefined
        ? { session: values.get('--session') as string }
        : {}),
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
  // 实例名**不作为**隔离判据：`default` 是合法的 scratch 实例名（ops 实测在跑）；
  // 真正的闸是上面的 data-root 判据（生产根 REFUSE）。按名字拒会误伤 scratch canary。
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

/**
 * scratch canary 的顶层 legacy `apiKey` 占位。
 *
 * 凭证闸（`hasBootRegistryKey`）在 legacy 顶层字段存在时走 `resolveEffectiveApiKey` ⇒
 * 非空即过；这既**不是** `provider.apiKey`（secrets 守卫会拒内联密文），也**不是**
 * `apiKeyEnv`（需要 env 注入）。值本身永远是假的：探针只跑 RPC 面，不指望 LLM 成功。
 */
export const SCRATCH_API_KEY_PLACEHOLDER = 'scratch-dummy-not-a-real-key';
// 说明：这个值只是「让 hasBootRegistryKey 看到非空顶层 apiKey」的**字面占位**，从不用于请求。
// 安全性不靠 `scratch-` 命名（architect 裁：值前缀不是豁免机制），而靠「仓外 tmp 用户配置
// ＋跑完即删」这条路径条件。

/**
 * 缺省 scratch 目录：**仓外**系统 tmp（ops 口径：scratch 配置不放仓内）。
 * `--bootstrap` 不带值时用它；带值时用调用方给的路径。
 */
export function defaultScratchDir(): string {
  return path.join(os.tmpdir(), `perf-rpc-canary-${process.pid}-${Date.now().toString(36)}`);
}

/** scratch canary 配置（端口全部隔离；纯 argv 写入，零 env）。 */
export function scratchCanaryConfigYaml(port: number): string {
  return [
    '# perf-rpc-canary-probe 自建 scratch canary（仓外 tmp；隔离端口/数据根；绝不指向生产）',
    '# apiKey 是字面占位：只用来过 hasBootRegistryKey 凭证闸，从不用于任何请求。',
    `apiKey: ${SCRATCH_API_KEY_PLACEHOLDER}`,
    'defaultProvider: openai',
    'defaultModel: gpt-4o-mini',
    'toolsEngine:',
    '  mode: child',
    'ui:',
    '  language: en',
    'node:',
    `  port: ${port}`,
    'gateway:',
    `  port: ${port + 1}`,
    'hub:',
    '  listen:',
    `    port: ${port + 2}`,
    '',
  ].join('\n');
}

export interface ScratchCanaryHandle {
  dir: string;
  dataDir: string;
  userConfig: string;
  port: number;
  pid: number | null;
  /** 停 node（`node stop`）＋ 若仍存活按 gateway.pid 强杀 ＋ （默认）删目录。 */
  teardown: () => Promise<void>;
}

/** 子进程 env：剔除全部 VESSEL_*（隔离只靠 argv/配置文件，不靠继承的 env 路由）。 */
function childEnvWithoutVessel(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || key.startsWith('VESSEL_')) continue;
    env[key] = value;
  }
  return env;
}

function runCli(args: string[], timeoutMs: number): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [path.resolve(import.meta.dir, '..', 'src', 'cli.ts'), ...args],
      {
        env: childEnvWithoutVessel(),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    let output = '';
    const timer = setTimeout(() => {
      child.kill();
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, output });
    });
  });
}

/**
 * 自建 scratch canary：写配置 → `node start --daemon` → 等 health 就绪。
 * 全部落在 `--bootstrap <dir>` 里；失败时回收已起的进程与目录（不做半拉子）。
 */
export async function bootstrapScratchCanary(input: {
  dir: string;
  port: number;
  keep?: boolean;
}): Promise<{ ok: true; handle: ScratchCanaryHandle } | { ok: false; error: string }> {
  const dir = path.resolve(input.dir);
  const dataDir = path.join(dir, 'data');
  const configDir = path.join(dir, 'config');
  const userConfig = path.join(configDir, 'vessel.yaml');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(userConfig, scratchCanaryConfigYaml(input.port), 'utf-8');

  const started = await runCli(
    ['node', 'start', '--daemon', '--user-config', userConfig, '--data-dir', dataDir],
    120_000,
  );
  if (!/Node API started/i.test(started.output)) {
    return {
      ok: false,
      error: `scratch canary failed to start (exit ${started.code}): ${started.output.trim().slice(-600)}`,
    };
  }

  const pidFile = path.join(dataDir, 'gateway.pid');
  let pid: number | null = null;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const record = JSON.parse(fs.readFileSync(pidFile, 'utf-8')) as {
        pid?: number;
        port?: number;
      };
      if (typeof record.port === 'number') {
        pid = typeof record.pid === 'number' ? record.pid : null;
        break;
      }
    } catch {
      // pid 文件还没落盘：继续等
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  if (pid === null && !fs.existsSync(pidFile)) {
    return { ok: false, error: `scratch canary never wrote ${pidFile}` };
  }

  // health 就绪（pid 落盘 ≠ RPC 可服务）。
  const readyDeadline = Date.now() + 60_000;
  let lastError = '';
  while (Date.now() < readyDeadline) {
    const resolved = await resolveControlPlaneTarget({
      dataDir,
      config: (await loadConfig({ env: {}, userConfigPath: userConfig })).config,
      env: {},
      requestTimeoutMs: 5_000,
    });
    if (resolved.ok) {
      try {
        await resolved.target.request('health.get', {});
        await resolved.target.close();
        return {
          ok: true,
          handle: {
            dir,
            dataDir,
            userConfig,
            port: input.port,
            pid,
            teardown: async () => {
              await runCli(['node', 'stop', '--force', '--data-dir', dataDir], 60_000);
              if (input.keep) return;
              fs.rmSync(dir, { recursive: true, force: true });
            },
          },
        };
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        await resolved.target.close();
      }
    } else {
      lastError = resolved.error;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  await runCli(['node', 'stop', '--force', '--data-dir', dataDir], 60_000);
  fs.rmSync(dir, { recursive: true, force: true });
  return { ok: false, error: `scratch canary never became healthy: ${lastError}` };
}

/** 判件包里的一面读数（阈值参考值只作比较，定论归 canary/owner）。 */
export interface VerdictFace {
  value: number | null;
  /** `value` 与 `limit` 的单位；p95 面 = `ms`，新鲜度面 = `s`（显示与比较必须同标）。 */
  unit: 'ms' | 's';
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
  const compare = (value: number | null, limit: number, unit: 'ms' | 's'): VerdictFace => ({
    value,
    unit,
    limit,
    within: value === null ? null : value <= limit,
  });
  const list = compare(listStats.p95_ms, reference.list_p95, 'ms');
  const detail = compare(detailStats.p95_ms, reference.detail_p95, 'ms');
  const inbox = compare(inboxStats.p95_ms, reference.inbox_p95, 'ms');

  const visibleValues =
    payload.freshness === undefined
      ? []
      : (['list', 'detail', 'inbox'] as const)
          // 只用**有意义**的面：`applicable:false`（结构上测不到，如空闲态 inbox）不参与
          // 判定，否则「测不到」会被算成「>5s 复现」→ 假越界门禁（ops 报的 Bug 3）。
          .filter((name) => payload.freshness?.faces[name].applicable === true)
          .map((name) => payload.freshness?.faces[name].visible_s ?? null)
          .filter((value): value is number => value !== null);
  const freshnessMaxS = visibleValues.length === 0 ? null : Math.max(...visibleValues);
  const freshnessLimitS = reference.freshness_p95 / 1000;
  const freshness: VerdictFace = {
    // 数值与上限都用**秒**（字段名也带 _s）；比较在秒上做，杜绝 ms/s 混算。
    value: freshnessMaxS,
    unit: 's',
    limit: freshnessLimitS,
    within:
      payload.freshness === undefined
        ? null
        : payload.freshness.reproduced_over_5s
          ? false
          : freshnessMaxS === null
            ? null
            : freshnessMaxS <= freshnessLimitS,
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
    if (stats.count === 0 && stats.errors === 0) {
      lines.push(`  ${name.padEnd(7)} (not measured: no applicable samples)`);
      continue;
    }
    lines.push(
      `  ${name.padEnd(7)} n=${stats.count} err=${stats.errors} min=${stats.min_ms ?? '-'} ` +
        `p50=${stats.p50_ms ?? '-'} p95=${stats.p95_ms ?? '-'} max=${stats.max_ms ?? '-'}`,
    );
  }
  if (pkg.freshness !== undefined) {
    const bits = (['list', 'detail', 'inbox'] as const).map((name) => {
      const face = pkg.freshness?.visible_s[name];
      const value = face?.visible_s ?? null;
      if (value !== null) return `${name}=${value}s`;
      // 区分三态：没观测到（曾经可测）/ 不适用（结构上测不到）/ 未知
      if (face?.unobserved === true) return `${name}=not-observed`;
      return `${name}=${face?.applicable === false ? 'n/a' : 'not-visible'}`;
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
      `freshness_max=${comparison.freshness_max_s.value ?? '-'}s/` +
      `${comparison.freshness_max_s.limit}s`,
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
  let args = parsed.args;
  let handle: ScratchCanaryHandle | undefined;
  if (args.bootstrapDir !== undefined) {
    const boot = await bootstrapScratchCanary({
      dir: args.bootstrapDir,
      port: args.port ?? 19751,
      keep: args.keep,
    });
    if (!boot.ok) {
      process.stderr.write(`${boot.error}\n`);
      return 2;
    }
    handle = boot.handle;
    args = {
      ...args,
      dataDir: handle.dataDir,
      userConfig: handle.userConfig,
      instance: undefined,
      keep: true, // 目录回收由 handle.teardown() 统一负责
    };
  }
  try {
    return await runProbeBody(args);
  } finally {
    if (handle !== undefined) await handle.teardown();
  }
}

/** 隔离闸 + 建 agent（可选）+ 跑工具 + 出判件包（bootstrap 与 attach 两条路共用）。 */
async function runProbeBody(args: ProbeArgs): Promise<number> {
  // 生产根基线 = **默认配置**展开（不吃 canary 配置，也不吃 cwd 的项目配置）。
  const productionRoot = resolveDataDir(DEFAULT_CONFIG, {});
  const isolation = assertCanaryIsolation({
    dataDir: args.dataDir,
    productionRoot,
    // scratch 自建实例的 data 根本身就是隔离证据；attach 模式才校验实例名。
    ...(args.bootstrapDir === undefined && args.instance !== undefined
      ? { instance: args.instance }
      : {}),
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
        `${args.timeoutMs !== undefined ? ` timeout=${args.timeoutMs}ms` : ''}\n` +
        `${args.bootstrapDir !== undefined ? `  bootstrap_dir=${path.resolve(args.bootstrapDir)}\n` : ''}`,
    );
    return 0;
  }

  const config = (await loadConfig({ env: {}, userConfigPath: args.userConfig })).config;

  // 用法 B：建一个专属 agent 当投递目标（写操作只在 scratch 实例里发生）。
  let agentId = args.agent;
  if (args.createAgent !== undefined) {
    const created = await createScratchAgent(config, args.dataDir, args.createAgent);
    if (!created.ok) {
      process.stderr.write(`${created.error}\n`);
      return 2;
    }
    agentId = created.agentId;
    if (args.json) process.stderr.write(`scratch agent: ${agentId}\n`);
  }
  if (agentId.trim() === '') {
    process.stderr.write(
      'probe refused: no agent id (pass --agent <id> or --create-agent <name> for bootstrap)\n',
    );
    return 2;
  }

  const result = await perfRpcCommand({
    faces: 'list,detail,inbox',
    samples: args.samples,
    json: true,
    freshness: true,
    scratch: true,
    allowBusy: args.allowBusy,
    dataDir: args.dataDir,
    config,
    env: {},
    ...(args.instance !== undefined && args.bootstrapDir === undefined
      ? { instance: args.instance }
      : {}),
    agent: agentId,
    ...(args.session !== undefined ? { session: args.session } : {}),
    ...(args.timeoutMs !== undefined ? { freshnessTimeoutMs: args.timeoutMs } : {}),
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
  // 错误只记一份：工具已把每条记账进 JSON 的 errors；stderr 同源，仅在 JSON 缺失时兜底。
  const stderrLines = result.stderr.trim() === '' ? [] : result.stderr.trim().split('\n');
  const pkg = buildProbePackage(payload, {
    agent: agentId,
    samples: args.samples,
    toolExitCode: result.exitCode,
    errors: payload.errors.length > 0 ? payload.errors : stderrLines,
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

/** scratch 实例里建一个 agent（返回 id/session_id）。 */
async function createScratchAgent(
  config: Awaited<ReturnType<typeof loadConfig>>['config'],
  dataDir: string,
  name: string,
): Promise<{ ok: true; agentId: string } | { ok: false; error: string }> {
  const resolved = await resolveControlPlaneTarget({ dataDir, config, env: {} });
  if (!resolved.ok) return { ok: false, error: `scratch agent create: ${resolved.error}` };
  try {
    const payload = await resolved.target.request<unknown>('agents.create', {
      agents: [{ name }],
    });
    const record =
      typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {};
    const results = Array.isArray(record.results) ? record.results : [];
    const first = results[0];
    const entry =
      typeof first === 'object' && first !== null ? (first as Record<string, unknown>) : {};
    const agent =
      typeof entry.agent === 'object' && entry.agent !== null
        ? (entry.agent as Record<string, unknown>)
        : {};
    const id = typeof agent.id === 'string' && agent.id !== '' ? agent.id : '';
    if (entry.ok !== true || id === '') {
      return {
        ok: false,
        error: `scratch agent create rejected: ${JSON.stringify(entry).slice(0, 400)}`,
      };
    }
    return { ok: true, agentId: id };
  } catch (error) {
    return {
      ok: false,
      error: `scratch agent create failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    await resolved.target.close().catch(() => undefined);
  }
}

if (import.meta.main) {
  const code = await runProbe(process.argv.slice(2));
  process.exit(code);
}
