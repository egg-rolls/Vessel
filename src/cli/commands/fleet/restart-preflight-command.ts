/**
 * `vessel restart --preflight`：只读重启预检 CLI 绑定（q-restart-preflight / R-20）。
 *
 * 为什么单独一个文件（不塞进 restart-command）：
 * - 预检是**只读面**，与 restart 的破坏段（stop/start/drain）零共用状态；
 * - restart-command 同期由 stop/restart 族（hub-stop-confirm / lifecycle.stage）
 *   在改行为与阶段读数 ⇒ 本命令面独立文件，避免同文件行为撞车。
 *
 * 零写：不写 pid／handoff／审计、不 bootstrap、不 spawn/stop 任何进程；只读
 * pid 记录／交接文件＋可选的 health.get 身份探针。
 *
 * 退出码：0 = can；1 = cannot（结构化原因在 stdout）；2 = 环境/配置错误。
 *
 * @module vessel/restart-preflight-command
 */

import { execFileSync } from 'node:child_process';
import { loadConfig, type VesselConfig } from '../../../../packages/config/src/index';
import { resolveDataDir } from '../../../data/data-paths';
import { nodeListenFromConfig } from '../../../gateway/node-listen';
import {
  collectGatewayState,
  isProcessAlive,
  isReusedPidForeign,
  readGatewayPidRecord,
} from '../../../gateway/pid';
import { gatewayBaseUrl } from '../../../gateway/reload';
import {
  evaluateRestartPreflight,
  type NodeIdentity,
  type RestartPreflightReport,
  renderRestartPreflight,
} from '../../../gateway/restart-preflight';
import { readSelfRestartHandoff } from '../../../gateway/self-restart';
import { effectiveNodeTokenAuto } from '../../../node/token-derive';
import { createHttpRpcClient } from '../../../rpc/http-client';
import { readGitCommit, readPackageVersion } from '../../../shared/version';
import { ui } from '../../output';

export interface RestartPreflightCommandOptions {
  /** `--json`：机器可读（纯 JSON，无样式）。 */
  json?: boolean;
  /** `--data-dir` 覆盖（高于 env/config）。 */
  dataDir?: string;
  env?: Record<string, string | undefined>;
  config?: VesselConfig;
  at?: 'boundary' | 'run-end';
  waitTimeoutMs?: number;
  /** 命令族意图：`--keep-platform` 时指引保平台那条命令。 */
  intent?: 'keep-platform';
  print?: (line: string) => void;
  printErr?: (line: string) => void;
  now?: () => number;
  /** 测试 seam（缺省用真实实现；注入后零进程/零端口）。 */
  readNodeRecord?: () => Promise<Awaited<ReturnType<typeof readGatewayPidRecord>>>;
  isAlive?: (pid: number) => boolean;
  isPidReusedForeign?: (pid: number) => Promise<boolean>;
  probeNodeIdentity?: (
    candidate: { host: string; port: number } | undefined,
  ) => Promise<NodeIdentity | undefined>;
  readReservation?: () => Promise<Awaited<ReturnType<typeof readSelfRestartHandoff>>>;
  countPlatforms?: () => Promise<number>;
  localVersion?: string;
  checkoutCommit?: string;
  checkoutCommitAt?: number;
}

/**
 * 本地 checkout 的提交时刻（epoch ms）。
 *
 * 只用于「运行进程 started_at 是否早于合入 commit」这一条可核事实：
 * started_at < commit 时刻 ⇒ 当前进程可证没拾到那笔提交（合入≠生效）。
 * 无 git／发布 tarball ⇒ undefined（不知道≠不一致）。
 */
export function readCheckoutCommitAt(): number | undefined {
  try {
    const out = execFileSync('git', ['log', '-1', '--format=%ct'], {
      cwd: new URL('../../../..', import.meta.url),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
    const seconds = Number.parseInt(out, 10);
    return Number.isFinite(seconds) ? seconds * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/** health.get 身份探针（只读；token 缺省派生与 restart --self 同口径）。 */
export function createIdentityProbe(options: {
  config: VesselConfig;
  dataDir: string;
  env: Record<string, string | undefined>;
}): (candidate: { host: string; port: number } | undefined) => Promise<NodeIdentity | undefined> {
  const { config, dataDir, env } = options;
  const resolved = effectiveNodeTokenAuto({ config, dataDir, env });
  const token = resolved.ok ? (resolved.value.token ?? '') : '';
  const tls = config.node?.tls !== undefined;
  return async (candidate) => {
    const listen = candidate ?? nodeListenFromConfig(config);
    const client = createHttpRpcClient({
      baseUrl: gatewayBaseUrl(
        {
          pid: 0,
          started_at: new Date(0).toISOString(),
          host: listen.host,
          port: listen.port,
          version: '0',
        },
        tls,
      ),
      token,
      subscribe: false,
      requestTimeoutMs: 1_500,
    });
    try {
      const result = (await client.request('health.get', {})) as {
        node?: {
          pid?: unknown;
          started_at?: unknown;
          node_id?: unknown;
          endpoint?: unknown;
          status?: unknown;
          boot_commit?: unknown;
        };
      };
      const node = result.node;
      if (node === undefined) return undefined;
      const { pid, started_at } = node;
      if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return undefined;
      if (typeof started_at !== 'number' || !Number.isFinite(started_at)) return undefined;
      return {
        pid,
        started_at,
        ...(typeof node.node_id === 'string' && node.node_id !== ''
          ? { node_id: node.node_id }
          : {}),
        ...(typeof node.endpoint === 'string' ? { endpoint: node.endpoint } : {}),
        ...(typeof node.status === 'string' ? { status: node.status } : {}),
        // ADR-110 决定3：运行代码 commit（boot 冻结）；旧节点不报 ⇒ 省略（不臆造）。
        ...(typeof node.boot_commit === 'string' && node.boot_commit !== ''
          ? { boot_commit: node.boot_commit }
          : {}),
      };
    } catch {
      return undefined; // benign: 预览探测失败＝身份不可核，由预检如实降级（不静默放行）。
    } finally {
      await client.close().catch(() => undefined);
    }
  };
}

/** `vessel restart --preflight` 入口：返回退出码（0=can，1=cannot，2=环境错）。 */
export async function restartPreflightCommand(
  options: RestartPreflightCommandOptions = {},
): Promise<number> {
  const env = options.env ?? process.env;
  const print = options.print ?? console.log;
  const printErr = options.printErr ?? console.error;
  let config: VesselConfig;
  if (options.config !== undefined) {
    config = options.config;
  } else {
    try {
      const loaded = await loadConfig({ env });
      if (loaded.validation.errors.length > 0) {
        for (const error of loaded.validation.errors) printErr(ui.err(error.message));
        return 2;
      }
      config = loaded.config;
    } catch (error) {
      printErr(
        ui.err(`config_load_failed: ${error instanceof Error ? error.message : String(error)}`),
      );
      return 2;
    }
  }
  const dataDir = options.dataDir ?? resolveDataDir(config, env);
  const probe = options.probeNodeIdentity ?? createIdentityProbe({ config, dataDir, env });
  const readNodeRecord = options.readNodeRecord ?? (() => readGatewayPidRecord(dataDir));
  const readReservation = options.readReservation ?? (() => readSelfRestartHandoff(dataDir));
  const countPlatforms =
    options.countPlatforms ??
    (async () => {
      const resolved = effectiveNodeTokenAuto({ config, dataDir, env });
      const token = resolved.ok ? (resolved.value.token ?? '') : '';
      const snapshot = await collectGatewayState(dataDir, {
        kind: 'platform',
        ...(token !== '' ? { token } : {}),
      });
      return snapshot.entries.length;
    });

  const checkoutCommit = options.checkoutCommit ?? readGitCommit();
  const checkoutCommitAt = options.checkoutCommitAt ?? readCheckoutCommitAt();
  const sessionId = env.VESSEL_SESSION_ID;
  const report: RestartPreflightReport = await evaluateRestartPreflight({
    readNodeRecord,
    isAlive: options.isAlive ?? isProcessAlive,
    isPidReusedForeign: options.isPidReusedForeign ?? ((pid) => isReusedPidForeign(pid)),
    probeNodeIdentity: probe,
    readReservation,
    countPlatforms,
    local_version: options.localVersion ?? readPackageVersion(),
    ...(checkoutCommit !== undefined ? { checkout_commit: checkoutCommit } : {}),
    ...(checkoutCommitAt !== undefined ? { checkout_commit_at: checkoutCommitAt } : {}),
    ...(sessionId !== undefined && sessionId !== '' ? { session_id: sessionId } : {}),
    at: options.at ?? 'boundary',
    ...(options.waitTimeoutMs !== undefined ? { wait_timeout_ms: options.waitTimeoutMs } : {}),
    ...(options.intent !== undefined ? { intent: options.intent } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  report.data_dir = dataDir;

  if (options.json === true) {
    print(JSON.stringify(report, null, 2));
  } else {
    const lines = renderRestartPreflight(report);
    const [head, ...rest] = lines;
    print(report.can ? ui.ok(head ?? '') : ui.err(head ?? ''));
    for (const line of rest) print(line);
  }
  return report.can ? 0 : 1;
}
