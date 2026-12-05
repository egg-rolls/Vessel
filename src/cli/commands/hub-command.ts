/**
 * `vessel hub` 一次性子命令（S5）。
 *
 * 只做参数映射、HTTP / WS 调用与渲染；进程装配在 `src/hub/runtime.ts`。
 * 明文 token / 配对码只出现在用户请求的输出里，不写日志、不放进错误消息。
 *
 * @module vessel/hub-command
 */

import { mkdir, open } from 'node:fs/promises';
import * as path from 'node:path';
import { HUB_PROTOCOL, normalizeAllowedOrigins } from '@vessel-agent/serve';
import {
  DATA_DIR_CLI_MARKER_ENV,
  isLoopbackHostname,
  loadConfig,
  normalizeEntryOrigin,
  type VesselConfig,
} from '../../../packages/config/src/index';
import { expandHome, resolveDataDir } from '../../data/data-paths';
import { terminateChild } from '../../gateway/node-supervisor';
import {
  type CommandRunner,
  collectGatewayState,
  createCommandRunner,
  isLiveOwnedRecord,
  isProcessAlive,
} from '../../gateway/pid';
import { createHubJoinStore } from '../../hub/join-store';
import {
  HUB_NODE_STATE_FILE,
  type HubNodeStatusFile,
  readHubNodeStatus,
  writeHubNodeState,
} from '../../hub/node-state';
import { hubNodeTokenSecretKey } from '../../hub/outbound-wiring';
import {
  defaultHubDataDir,
  type HubRuntime,
  readHubLockFile,
  reclaimStaleHubLock,
  type StartHubRuntimeOptions,
  startHubRuntime,
} from '../../hub/runtime';
import { type CreateSecretStoreOptions, createSecretStore } from '../../hub/secret-store';
import type { HubNodeState, SecretStore } from '../../hub/types';
import { t } from '../../i18n';
import { resolveNodeId } from '../../node/node-identity';
import { readPackageVersion } from '../../shared/version';
import type { HubCommand } from '../args';
import { ui } from '../output';
import {
  buildLifecycleResult,
  formatLifecycleResult,
  judgeLifecycleComponent,
  skippedLifecycleVerdict,
} from './fleet/restart-criteria';

const DEFAULT_HUB_PORT = 8643;
const REQUEST_TIMEOUT_MS = 10_000;
/** `hub join` 等首个 healthy 状态的上限（R1 裁决）。 */
const JOIN_STATUS_TIMEOUT_MS = 10_000;
const JOIN_STATUS_POLL_MS = 250;
/** 节点凭据的 keychain service；与 hub 的 `vessel-hub` 隔离。 */
const NODE_KEYCHAIN_SERVICE = 'vessel-node';

export interface HubCommandDeps {
  config?: VesselConfig;
  env?: Record<string, string | undefined>;
  /** 全局 data dir（已解析）；测试注入。 */
  dataDir?: string;
  now?: () => number;
  print?: (line: string) => void;
  printErr?: (line: string) => void;
  /** T2：hub daemon spawn 注入（缺省 Bun.spawn）。 */
  spawn?: typeof Bun.spawn;
  sleep?: (ms: number) => Promise<void>;
  fetchImpl?: typeof fetch;
  wsFactory?: (url: string) => WebSocket;
  startRuntime?: (options: StartHubRuntimeOptions) => Promise<HubRuntime>;
  /** 测试注入节点凭据存储；缺省 `createSecretStore`。 */
  createSecretStore?: (options: CreateSecretStoreOptions) => SecretStore;
  /** 测试注入 gateway 存活探测；缺省读 `<dataDir>/gateway.pid`。 */
  gatewayStatus?: () => Promise<{ running: boolean }>;
  /** 测试注入 `hub-node-status.json` 读取；缺省 `readHubNodeStatus`。 */
  readNodeStatus?: (dataDir: string) => Promise<HubNodeStatusFile | undefined>;
  /** 测试 / 宿主停止信号；缺省等 SIGINT / SIGTERM。 */
  signal?: AbortSignal;
}

class HubCommandFailure extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'HubCommandFailure';
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function output(deps: HubCommandDeps, line: string): void {
  (deps.print ?? console.log)(line);
}

function outputErr(deps: HubCommandDeps, line: string): void {
  (deps.printErr ?? console.error)(ui.err(line));
}

function errorText(error: unknown): string {
  if (error instanceof HubCommandFailure) return `${error.code}: ${error.message}`;
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') {
      return error.message.startsWith(`${code}:`) ? error.message : `${code}: ${error.message}`;
    }
    return `hub_command_error: ${error.message}`;
  }
  return `hub_command_error: ${String(error)}`;
}

function normalizeHttpBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new HubCommandFailure('invalid_hub_url', t('hub.error.invalidUrl'));
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new HubCommandFailure('invalid_hub_url', 'hub url must use http or https');
  }
  if (url.username !== '' || url.password !== '') {
    throw new HubCommandFailure('invalid_hub_url', 'hub url must not contain userinfo');
  }
  if (url.pathname !== '/' && url.pathname !== '') {
    throw new HubCommandFailure('invalid_hub_url', 'hub url must not contain a path');
  }
  if (url.search !== '' || url.hash !== '') {
    throw new HubCommandFailure('invalid_hub_url', 'hub url must not contain query or hash');
  }
  return url.origin;
}

function normalizeNodeUrl(raw: string): string {
  const base = normalizeHttpBaseUrl(raw);
  const url = new URL(base);
  if (!isLoopbackHostname(url.hostname) && url.protocol !== 'https:') {
    throw new HubCommandFailure(
      'invalid_node_url',
      'non-loopback nodes require https (plaintext fallback is not supported)',
    );
  }
  return base;
}

/** `hub join` 的 hub origin：与 `normalizeNodeUrl` 同规则（非回环必须 https）。 */
function normalizeJoinHubUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new HubCommandFailure('invalid_hub_url', t('hub.error.invalidUrl'));
  }
  const invalid = (): HubCommandFailure =>
    new HubCommandFailure('invalid_hub_url', t('hub.error.invalidUrl'));
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw invalid();
  if (url.username !== '' || url.password !== '') throw invalid();
  if (url.pathname !== '/' && url.pathname !== '') throw invalid();
  if (url.search !== '' || url.hash !== '') throw invalid();
  if (!isLoopbackHostname(url.hostname) && url.protocol !== 'https:') {
    throw new HubCommandFailure('invalid_hub_url', t('hub.error.httpsRequired'));
  }
  return url.origin;
}

function normalizeJoinPublicUrl(raw: string): string {
  try {
    return normalizeNodeUrl(raw);
  } catch {
    throw new HubCommandFailure('invalid_public_url', t('hub.error.invalidPublicUrl'));
  }
}

function invalidResponse(): HubCommandFailure {
  return new HubCommandFailure('invalid_response', t('hub.error.invalidResponse'));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

function resolveHubUrl(explicit: string | undefined, config: VesselConfig): string {
  if (explicit !== undefined) return normalizeHttpBaseUrl(explicit);
  const port = config.hub?.listen?.port ?? DEFAULT_HUB_PORT;
  return `http://127.0.0.1:${port}`;
}

function resolveEnvToken(deps: HubCommandDeps, envName: string): string {
  const env = deps.env ?? process.env;
  const value = env[envName];
  if (typeof value !== 'string' || value === '') {
    throw new HubCommandFailure('hub_token_missing', t('hub.error.envMissing', { env: envName }));
  }
  return value;
}

function resolveHubToken(
  deps: HubCommandDeps,
  config: VesselConfig,
  explicitEnv: string | undefined,
): string | undefined {
  const envName =
    explicitEnv ??
    (typeof config.hub?.tokenEnv === 'string' && config.hub.tokenEnv !== ''
      ? config.hub.tokenEnv
      : undefined);
  if (envName === undefined) return undefined;
  return resolveEnvToken(deps, envName);
}

/**
 * 0.55 P0：本机 hub CLI 的反代密钥头。
 *
 * `hub.proxy_secret_env` 配置后，hub 的读端点/删节点要求「回环 + 密钥头」；
 * CLI 直连本机时也带上同一个头，避免把管理命令挡在外面（不需要经过反代）。
 * 未配置 → undefined → 不发头（旧行为）。
 */
function resolveHubProxySecret(deps: HubCommandDeps, config: VesselConfig): string | undefined {
  const envName =
    typeof config.hub?.proxySecretEnv === 'string' && config.hub.proxySecretEnv !== ''
      ? config.hub.proxySecretEnv
      : undefined;
  if (envName === undefined) return undefined;
  const env = deps.env ?? process.env;
  const value = env[envName];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function makeHeaders(
  token: string | undefined,
  hasBody: boolean,
  proxySecret?: string,
): Record<string, string> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (hasBody) headers['content-type'] = 'application/json';
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  // 0.55 P0：hub 配了 hub.proxy_secret_env 时，本机 CLI 也带上密钥头，
  // 这样「直连本机的管理命令」不会被自己的收紧挡在外面（不需要经过反代）。
  if (proxySecret !== undefined) headers['x-vessel-proxy-secret'] = proxySecret;
  return headers;
}

function responseFailure(status: number, body: unknown): HubCommandFailure {
  if (isRecord(body) && isRecord(body.error)) {
    const code = typeof body.error.code === 'string' ? body.error.code : `http_${status}`;
    const message = typeof body.error.message === 'string' ? body.error.message : `HTTP ${status}`;
    return new HubCommandFailure(code, message);
  }
  return new HubCommandFailure(`http_${status}`, `HTTP ${status}`);
}

type FetchInit = RequestInit & { tls?: { ca: string } };

async function requestJson(
  deps: HubCommandDeps,
  url: string,
  options: {
    method?: string;
    token?: string;
    body?: unknown;
    tls?: { ca: string };
    /** 0.55 P0：hub 配了 `hub.proxy_secret_env` 时本机 CLI 也要带的密钥头。 */
    proxySecret?: string;
  } = {},
): Promise<unknown> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const hasBody = options.body !== undefined;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  (timer as { unref?: () => void }).unref?.();

  const init: FetchInit = {
    method: options.method ?? (hasBody ? 'POST' : 'GET'),
    headers: makeHeaders(options.token, hasBody, options.proxySecret),
    ...(hasBody ? { body: JSON.stringify(options.body) } : {}),
    signal: controller.signal,
  };
  if (options.tls !== undefined) init.tls = options.tls;

  let response: Response;
  try {
    response = await fetchImpl(url, init as RequestInit);
  } catch (error) {
    const aborted = controller.signal.aborted;
    throw new HubCommandFailure(
      aborted ? 'request_timeout' : 'request_failed',
      aborted
        ? t('hub.error.timeout', { ms: REQUEST_TIMEOUT_MS })
        : t('hub.error.requestFailed', {
            detail: error instanceof Error ? error.message : String(error),
          }),
    );
  } finally {
    clearTimeout(timer);
  }

  let text: string;
  try {
    text = await response.text();
  } catch {
    throw new HubCommandFailure('invalid_response', t('hub.error.invalidResponse'));
  }
  let body: unknown;
  if (text !== '') {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      throw new HubCommandFailure('invalid_response', t('hub.error.invalidResponse'));
    }
  }
  if (!response.ok) throw responseFailure(response.status, body);
  return body;
}

function nodeLines(body: unknown): string[] {
  if (!isRecord(body) || !Array.isArray(body.nodes)) {
    throw new HubCommandFailure('invalid_response', t('hub.error.invalidResponse'));
  }
  if (body.nodes.length === 0) return [ui.dim(t('hub.empty.nodes'))];
  const lines = [ui.dim('node_id  status  teams  agents  last_seen')];
  for (const node of body.nodes) {
    if (!isRecord(node)) continue;
    const counts = isRecord(node.counts) ? node.counts : {};
    const teams = typeof counts.teams === 'number' ? String(counts.teams) : '-';
    const agents = typeof counts.agents === 'number' ? String(counts.agents) : '-';
    const lastSeen =
      typeof node.last_seen === 'number' && Number.isFinite(node.last_seen)
        ? new Date(node.last_seen).toISOString()
        : '-';
    lines.push(
      [String(node.node_id ?? '-'), String(node.status ?? '-'), teams, agents, lastSeen].join('  '),
    );
  }
  return lines;
}

function formatDirectory(body: unknown): string {
  const lines = nodeLines(body);
  if (isRecord(body)) {
    const hubId = typeof body.hub_id === 'string' && body.hub_id !== '' ? body.hub_id : undefined;
    const version =
      typeof body.version === 'string' && body.version !== '' ? body.version : undefined;
    if (hubId !== undefined) {
      lines.unshift(ui.dim(`hub ${hubId}${version !== undefined ? `  version ${version}` : ''}`));
    }
  }
  return lines.join('\n');
}

function withHubOverrides(
  config: VesselConfig,
  command: Extract<HubCommand, { kind: 'start' }>,
  env: Record<string, string | undefined> = process.env,
) {
  const hub = { ...(config.hub ?? {}) };
  if (command.host !== undefined || command.port !== undefined) {
    hub.listen = {
      ...(hub.listen ?? {}),
      ...(command.host !== undefined ? { hostname: command.host } : {}),
      ...(command.port !== undefined ? { port: command.port } : {}),
    };
  }
  if (command.allowRemote === true) hub.allowRemote = true;
  if (command.tlsCert !== undefined && command.tlsKey !== undefined) {
    hub.tls = { certFile: command.tlsCert, keyFile: command.tlsKey };
  }
  if (command.dataDir !== undefined) hub.dataDir = command.dataDir;
  // 0.50：平台 spawn 的 Hub 自动放行平台页面 Origin（内部 env 契约，
  // 与 node 的 `VESSEL_PLATFORM_ORIGINS` 同一套）；手工启动不受影响。
  const injected = (env.VESSEL_PLATFORM_ORIGINS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value !== '');
  if (injected.length > 0) {
    try {
      hub.allowedOrigins = normalizeAllowedOrigins([...(hub.allowedOrigins ?? []), ...injected]);
    } catch {
      // 内部 env 非法不影响用户配置（与 node 的合并语义一致）。
    }
  }
  return { ...config, hub };
}

function waitForStop(runtime: HubRuntime, deps: HubCommandDeps): Promise<void> {
  return new Promise((resolve) => {
    let finished = false;
    function cleanup(): void {
      process.off('SIGINT', finish);
      process.off('SIGTERM', finish);
      deps.signal?.removeEventListener('abort', finish);
    }
    function finish(): void {
      if (finished) return;
      finished = true;
      cleanup();
      void runtime
        .stop()
        .catch(() => undefined) // benign: 信号关停尽力而为——finally 恒 resolve，强杀兜底。
        .finally(() => resolve());
    }
    process.once('SIGINT', finish);
    process.once('SIGTERM', finish);
    if (deps.signal !== undefined) {
      deps.signal.addEventListener('abort', finish, { once: true });
      if (deps.signal.aborted) finish();
    }
  });
}

async function startCommand(
  command: Extract<HubCommand, { kind: 'start' }>,
  deps: HubCommandDeps,
  config: VesselConfig,
): Promise<number> {
  // T2：--daemon 分离分支（缺省仍前台，语义零变化）。
  if (command.daemon === true) return startHubDaemonCommand(command, deps, config);
  const start = deps.startRuntime ?? startHubRuntime;
  const runtime = await start({
    config: withHubOverrides(config, command, deps.env ?? process.env),
    ...(command.dataDir !== undefined ? { dataDir: command.dataDir } : {}),
    version: readPackageVersion(),
  });
  output(deps, ui.ok(`hub listening on ${runtime.url}`));
  await waitForStop(runtime, deps);
  output(deps, ui.info('hub stopped'));
  return 0;
}

/**
 * T2（cli-single-source）：`vessel hub start --daemon` 共享接缝。
 *
 * 镜像 node-supervisor.beginHub 已验证模式（spawn 分离 `vessel hub start
 * --data-dir <hubDataDir>` → 等 hub.lock 归本 child → 打印 pid/url/log → 退出）。
 * env 卫生：hub 子进程用 hub.dataDir，**不透传**宿主 VESSEL_DATA_DIR / CLI 标记
 *（supervisor 1490 注释先例；否则触发 hub_data_dir_conflict）。
 */
async function startHubDaemonCommand(
  command: Extract<HubCommand, { kind: 'start' }>,
  deps: HubCommandDeps,
  config: VesselConfig,
): Promise<number> {
  const env = deps.env ?? process.env;
  const gatewayDataDir = path.resolve(expandHome(resolveDataDir(config, env)));
  const configured = command.dataDir ?? config.hub?.dataDir;
  const hubDataDir =
    configured === undefined ? defaultHubDataDir(config) : path.resolve(expandHome(configured));
  const left = process.platform === 'win32' ? hubDataDir.toLowerCase() : hubDataDir;
  const right = process.platform === 'win32' ? gatewayDataDir.toLowerCase() : gatewayDataDir;
  if (left === right) {
    output(deps, ui.err('hub.dataDir must differ from the gateway dataDir'));
    return 1;
  }
  const existing = await readHubLockFile(hubDataDir);
  // N1 残留收敛（q-pid-residual-converge）：「already running」早退=up 方向判活，
  // 派生身份核单源（beginHub 同形；断电 PID 复用不得挡住启动）。
  if (existing !== null && isLiveOwnedRecord(existing)) {
    output(deps, ui.err(`hub already running (pid ${existing.pid}); data dir ${hubDataDir}`));
    return 1;
  }
  const entryPath = process.argv[1];
  if (entryPath === undefined || entryPath === '') {
    output(deps, ui.err('cannot resolve the vessel entry script (process.argv[1] is empty)'));
    return 1;
  }
  const argv = [
    process.execPath,
    entryPath,
    'hub',
    'start',
    '--data-dir',
    hubDataDir,
    ...(command.host !== undefined ? ['--host', command.host] : []),
    ...(command.port !== undefined ? ['--port', String(command.port)] : []),
    ...(command.allowRemote === true ? ['--allow-remote'] : []),
    ...(command.tlsCert !== undefined ? ['--tls-cert', command.tlsCert] : []),
    ...(command.tlsKey !== undefined ? ['--tls-key', command.tlsKey] : []),
  ];
  const logPath = path.join(hubDataDir, 'hub.log');
  await mkdir(path.dirname(logPath), { recursive: true, mode: 0o700 });
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(logPath, 'a', 0o600);
  } catch (error) {
    output(
      deps,
      ui.err(
        `hub: cannot open log ${logPath}: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    return 1;
  }
  // env 卫生：不继承宿主数据根（hub 用自身 --data-dir）。
  const hubEnv: Record<string, string | undefined> = { ...env };
  delete hubEnv.VESSEL_DATA_DIR;
  delete hubEnv[DATA_DIR_CLI_MARKER_ENV];
  const spawn = deps.spawn ?? Bun.spawn;
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(argv, {
      stdin: 'ignore',
      stdout: handle.fd,
      stderr: handle.fd,
      detached: true,
      windowsHide: true,
      env: hubEnv,
    });
  } catch (error) {
    await handle.close().catch(() => undefined);
    output(
      deps,
      ui.err(`hub failed to spawn: ${error instanceof Error ? error.message : String(error)}`),
    );
    return 1;
  }
  await handle.close().catch(() => undefined);
  child.unref?.();
  // 等 hub.lock 归本 child（缺省 15s，镜像 daemon 预算）；到点如实报告不强杀。
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const lock = await readHubLockFile(hubDataDir);
    if (lock !== null && lock.pid === child.pid) {
      output(
        deps,
        ui.ok(`hub started (pid ${lock.pid})${lock.url !== undefined ? ` ${lock.url}` : ''}`),
      );
      output(deps, ui.dim(`log: ${logPath}`));
      return 0;
    }
    if (!isProcessAlive(child.pid)) break;
    await sleep(200);
  }
  output(deps, ui.err(`hub start failed or timed out; see log: ${logPath}`));
  return 1;
}

// ── q-lifecycle-restart：hub 步骤函数（单源；vessel hub restart / 顶层 --keep-platform 同消费）──

/** hub 停/启步骤依赖（seam 与 stopSpawnedChildren 同形）。 */
export interface HubStepDeps {
  platform?: NodeJS.Platform;
  sleep?: (ms: number) => Promise<void>;
  runCommand?: CommandRunner;
  timeoutMs?: number;
  force?: boolean;
}

export type HubStopResult =
  | { status: 'stopped'; pid: number }
  | { status: 'skipped'; reason: 'not-running'; pid?: number }
  | { status: 'failed'; pid?: number; reason: string };

/**
 * hub stop 步骤：读 hub.lock → pid 判活 → terminateChild（POSIX SIGTERM 经 runtime.stop
 * 释放 8643 bind＋hub.lock；Windows 无条件终止 ⇒ 确认死亡后条件回收残留 hub.lock，
 * bind 由 OS 随进程死亡释放）。未运行 ⇒ skipped:not-running（additive 回报）。
 * brief §10 硬要求：hub stop 须释放 bind＋hub.lock（否则 restart 的 start 撞 P1 闸 hub_port_in_use）。
 */
export async function stopHubStep(
  hubDataDir: string,
  deps: HubStepDeps = {},
): Promise<HubStopResult> {
  const lock = await readHubLockFile(hubDataDir);
  if (lock === null || !isProcessAlive(lock.pid)) {
    if (lock !== null) await reclaimStaleHubLock(hubDataDir, lock);
    return {
      status: 'skipped',
      reason: 'not-running',
      ...(lock !== null ? { pid: lock.pid } : {}),
    };
  }
  const ok = await terminateChild(lock.pid, {
    platform: deps.platform ?? process.platform,
    runCommand: deps.runCommand ?? createCommandRunner(3_000),
    sleep: deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))),
    timeoutMs: deps.timeoutMs ?? 10_000,
    ...(deps.force === true ? { force: true } : {}),
    dataDir: hubDataDir,
  });
  if (!ok) {
    return { status: 'failed', pid: lock.pid, reason: 'not confirmed stopped within budget' };
  }
  await reclaimStaleHubLock(hubDataDir, lock);
  return { status: 'stopped', pid: lock.pid };
}

/**
 * hub start 步骤（spawn 非 adopt）：复用 startHubDaemonCommand 接缝（活 hub 存在则拒；
 * restart 场景旧 hub 已停 ⇒ spawn 新实例）。brief §5：restart 场景 beginHub adopt dedup
 * 不得命中旧 hub（stopHubStep 已释放 bind＋hub.lock）。
 */
export async function startHubStep(options: {
  hubDataDir: string;
  config: VesselConfig;
  deps?: HubCommandDeps;
}): Promise<{ status: 'started' | 'failed'; reason?: string }> {
  const code = await startHubDaemonCommand(
    { kind: 'start', daemon: true, dataDir: options.hubDataDir },
    options.deps ?? {},
    options.config,
  );
  return code === 0
    ? { status: 'started' }
    : { status: 'failed', reason: `hub start exit ${code}` };
}

/**
 * `vessel hub restart`（q-lifecycle-restart brief §5 / 闸2 裁点④）：只重启本 hub。
 * 复用 hub 步骤函数（stopHubStep/startHubStep 单源，与顶层 --keep-platform 同消费）；
 * 判据＝hub pid/started_at 变更；未运行 ⇒ skipped:not-running（additive JSON，exit 0）。
 * platform/node 不碰（下层组件语义）；restart 场景 spawn 非 adopt（旧 hub 已停）。
 */
async function hubRestartCommand(
  command: Extract<HubCommand, { kind: 'restart' }>,
  deps: HubCommandDeps,
  config: VesselConfig,
): Promise<number> {
  const configured = command.dataDir ?? config.hub?.dataDir;
  const hubDataDir =
    configured === undefined ? defaultHubDataDir(config) : path.resolve(expandHome(configured));
  const hubState = (lock: { pid: number; started_at: number } | null | undefined) =>
    lock != null
      ? {
          kind: 'hub' as const,
          name: 'hub',
          owned: true,
          pid: lock.pid,
          started_at: String(lock.started_at),
        }
      : undefined;
  const before = await readHubLockFile(hubDataDir);
  const stop = await stopHubStep(hubDataDir, {
    ...(command.force === true ? { force: true } : {}),
    ...(command.timeoutMs !== undefined ? { timeoutMs: command.timeoutMs } : {}),
    ...(deps.sleep !== undefined ? { sleep: deps.sleep } : {}),
  });
  if (stop.status === 'failed') {
    outputErr(deps, ui.err(t('hub.restart.stopFailed')));
    return 1;
  }
  if (stop.status === 'skipped') {
    output(deps, ui.info(t('hub.restart.notRunning')));
    output(
      deps,
      formatLifecycleResult(
        buildLifecycleResult('hub restart', [skippedLifecycleVerdict('hub', 'hub', 'not-running')]),
      ),
    );
    return 0;
  }
  const start = await startHubStep({ hubDataDir, config, deps });
  const after = start.status === 'started' ? await readHubLockFile(hubDataDir) : null;
  const verdict = judgeLifecycleComponent(hubState(before), hubState(after));
  const result = buildLifecycleResult(
    'hub restart',
    [verdict],
    start.status === 'failed' ? 'start' : undefined,
  );
  output(deps, formatLifecycleResult(result));
  if (start.status === 'failed') {
    outputErr(deps, ui.err(t('hub.restart.startFailed')));
    return 1;
  }
  if (verdict.verdict !== 'verified') {
    outputErr(deps, ui.err(t('hub.restart.criterionFailed')));
    return 1;
  }
  output(deps, ui.ok(t('hub.restart.done')));
  return 0;
}

async function directoryCommand(
  hubUrl: string | undefined,
  tokenEnv: string | undefined,
  json: boolean,
  deps: HubCommandDeps,
  config: VesselConfig,
): Promise<number> {
  const baseUrl = resolveHubUrl(hubUrl, config);
  const token = resolveHubToken(deps, config, tokenEnv);
  const proxySecret = resolveHubProxySecret(deps, config);
  const body = await requestJson(deps, `${baseUrl}/v1/hub/directory`, {
    ...(token !== undefined ? { token } : {}),
    ...(proxySecret !== undefined ? { proxySecret } : {}),
  });
  output(deps, json ? JSON.stringify(body, null, 2) : formatDirectory(body));
  return 0;
}

function frameText(data: unknown): string | undefined {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  return undefined;
}

function pointerLine(frame: Record<string, unknown>): string {
  const parts = [
    'pointer',
    String(frame.node_id ?? '-'),
    String(frame.team_id ?? '-'),
    String(frame.reason ?? '-'),
    String(frame.ts ?? '-'),
  ];
  if (typeof frame.request_id === 'string' && frame.request_id !== '') {
    parts.push(frame.request_id);
  }
  return parts.join('  ');
}

async function watchCommand(
  command: Extract<HubCommand, { kind: 'watch' }>,
  deps: HubCommandDeps,
  config: VesselConfig,
): Promise<number> {
  const hubUrl = resolveHubUrl(command.hubUrl, config);
  const token = resolveHubToken(deps, config, command.tokenEnv);
  const wsUrl = `${hubUrl.replace(/^http/, 'ws')}/v1/hub/events`;
  const factory = deps.wsFactory ?? ((url: string) => new WebSocket(url) as unknown as WebSocket);
  const ws = factory(wsUrl);

  return await new Promise<number>((resolve) => {
    let settled = false;
    function cleanup(): void {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      deps.signal?.removeEventListener('abort', onSignal);
    }
    function finish(code: number, error?: string): void {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        ws.close();
      } catch {
        // best-effort
      }
      if (error !== undefined) outputErr(deps, error);
      resolve(code);
    }
    function onSignal(): void {
      finish(0);
    }

    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    deps.signal?.addEventListener('abort', onSignal, { once: true });

    ws.addEventListener('open', () => {
      ws.send(
        JSON.stringify({
          v: 1,
          kind: 'auth',
          protocol: HUB_PROTOCOL,
          dialer: 'hub',
          ...(token !== undefined ? { token } : {}),
        }),
      );
    });
    ws.addEventListener('message', (event: { data: unknown }) => {
      const text = frameText(event.data);
      if (text === undefined) return;
      let frame: unknown;
      try {
        frame = JSON.parse(text) as unknown;
      } catch {
        return;
      }
      if (!isRecord(frame) || frame.v !== 1) return;
      if (frame.kind === 'directory') {
        output(deps, ui.section('directory'));
        output(deps, formatDirectory(frame));
      } else if (frame.kind === 'pointer') {
        output(deps, pointerLine(frame));
      }
    });
    ws.addEventListener('error', () => {
      finish(
        1,
        new HubCommandFailure(
          'request_failed',
          t('hub.error.requestFailed', {
            detail: 'websocket error',
          }),
        ).message,
      );
    });
    ws.addEventListener('close', () => {
      finish(1, t('hub.watch.closed'));
    });

    if (deps.signal?.aborted === true) finish(0);
  });
}

function hubJoinCodeDataDir(config: VesselConfig, explicit?: string): string {
  const configured = explicit ?? config.hub?.dataDir;
  return configured === undefined
    ? defaultHubDataDir(config)
    : path.resolve(expandHome(configured));
}

async function joinCodeCommand(
  command: Extract<HubCommand, { kind: 'join-code' }>,
  deps: HubCommandDeps,
  config: VesselConfig,
): Promise<number> {
  const dataDir = hubJoinCodeDataDir(config, command.dataDir);
  const hubId = await resolveNodeId({ dataDir });
  const ttl = command.ttl ?? config.hub?.pairingTtlSeconds;
  const store = createHubJoinStore({ dataDir, hubId });
  const issued = await store.issue({
    ...(ttl !== undefined ? { ttl_s: ttl } : {}),
  });

  if (command.json) {
    output(
      deps,
      JSON.stringify(
        {
          code: issued.code,
          expires_at: issued.expires_at,
          hub_id: hubId,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  output(deps, ui.ok(t('hub.joinCode.code', { code: issued.code })));
  output(deps, t('hub.joinCode.expiresAt', { at: new Date(issued.expires_at).toISOString() }));
  return 0;
}

function joinNodeDataDir(
  command: Extract<HubCommand, { kind: 'join' }>,
  deps: HubCommandDeps,
  config: VesselConfig,
): string {
  if (command.dataDir !== undefined) return path.resolve(expandHome(command.dataDir));
  if (deps.dataDir !== undefined) return path.resolve(deps.dataDir);
  return resolveDataDir(config, deps.env ?? process.env);
}

/** `--code` > `--code-env` > `config.hub.joinCodeEnv`；缺失是稳定错误。 */
function resolveJoinCode(
  command: Extract<HubCommand, { kind: 'join' }>,
  deps: HubCommandDeps,
  config: VesselConfig,
): string {
  if (command.code !== undefined) return command.code;
  const envName = command.codeEnv ?? config.hub?.joinCodeEnv;
  if (envName === undefined) {
    throw new HubCommandFailure('hub_join_code_missing', t('hub.error.joinCodeMissing'));
  }
  const env = deps.env ?? process.env;
  const value = env[envName];
  if (typeof value !== 'string' || value === '') {
    throw new HubCommandFailure('hub_join_code_missing', t('hub.error.joinCodeMissing'));
  }
  return value;
}

interface JoinResponse {
  hub_id: string;
  node_id: string;
  token: string;
  token_id: string;
  expires_at: number;
  /** 0.61 additive：hub 派生的来源集；旧 hub 不带。 */
  trusted_origins?: string[];
}

/** 校验 join 响应白名单字段。 */
function parseJoinResponse(body: unknown, nodeId: string): JoinResponse {
  if (!isRecord(body) || body.scope !== 'node') throw invalidResponse();
  const hubId = body.hub_id;
  const token = body.token;
  const tokenId = body.token_id;
  const expiresAt = body.expires_at;
  if (typeof hubId !== 'string' || hubId === '') throw invalidResponse();
  if (typeof token !== 'string' || token === '') throw invalidResponse();
  if (typeof tokenId !== 'string' || tokenId === '') throw invalidResponse();
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) throw invalidResponse();
  const response: JoinResponse = {
    hub_id: hubId,
    node_id: nodeId,
    token,
    token_id: tokenId,
    expires_at: expiresAt,
  };
  // 0.61 additive：只收合法 origin；坏条目丢弃（不能让一个放行清单把 join 变成失败）。
  const rawTrusted = body.trusted_origins;
  if (Array.isArray(rawTrusted)) {
    const trusted: string[] = [];
    for (const item of rawTrusted) {
      const origin = normalizeEntryOrigin(item);
      if (origin === null || trusted.includes(origin)) continue;
      trusted.push(origin);
      if (trusted.length >= 32) break;
    }
    if (trusted.length > 0) response.trusted_origins = trusted;
  }
  return response;
}

async function readNodeStatusSafe(
  readStatus: (dataDir: string) => Promise<HubNodeStatusFile | undefined>,
  dataDir: string,
): Promise<HubNodeStatusFile | undefined> {
  try {
    return await readStatus(dataDir);
  } catch {
    return undefined;
  }
}

function withStatus(
  joined: boolean,
  status: HubNodeStatusFile | undefined,
): { joined: boolean; status?: HubNodeStatusFile } {
  return status !== undefined ? { joined, status } : { joined };
}

/**
 * R1 成功语义：只有运行中的 gateway 报 healthy 才算 `joined`；
 * 否则明确是 `saved`，不能把「写了文件」说成「已连通」。
 */
async function waitForJoinStatus(
  dataDir: string,
  readStatus: (dataDir: string) => Promise<HubNodeStatusFile | undefined>,
  deps: HubCommandDeps,
): Promise<{ joined: boolean; status?: HubNodeStatusFile }> {
  let running = false;
  try {
    if (deps.gatewayStatus !== undefined) {
      running = (await deps.gatewayStatus()).running;
    } else {
      // 任一实例仍占用进程即可；`--port` 会让 PID 文件带实例后缀。
      // running / degraded / starting 都表示进程句柄仍在（identity 可能未确认）。
      running = (await collectGatewayState(dataDir)).entries.some(
        (entry) =>
          entry.state === 'running' || entry.state === 'degraded' || entry.state === 'starting',
      );
    }
  } catch {
    running = false;
  }

  let status = await readNodeStatusSafe(readStatus, dataDir);
  // gateway 不在运行时，状态文件可能是上一次运行留下的；不要据此声称已连通。
  if (!running) return withStatus(false, undefined);

  const deadline = Date.now() + JOIN_STATUS_TIMEOUT_MS;
  while (status?.status !== 'healthy') {
    if (Date.now() >= deadline) break;
    await delay(Math.min(JOIN_STATUS_POLL_MS, Math.max(0, deadline - Date.now())));
    status = await readNodeStatusSafe(readStatus, dataDir);
  }
  return withStatus(status?.status === 'healthy', status);
}

async function joinCommand(
  command: Extract<HubCommand, { kind: 'join' }>,
  deps: HubCommandDeps,
  config: VesselConfig,
): Promise<number> {
  const rawHubUrl = command.hubUrl ?? config.hub?.url;
  if (rawHubUrl === undefined || rawHubUrl.trim() === '') {
    throw new HubCommandFailure('invalid_hub_url', t('hub.error.hubUrlMissing'));
  }
  const hubUrl = normalizeJoinHubUrl(rawHubUrl);
  const code = resolveJoinCode(command, deps, config);
  const dataDir = joinNodeDataDir(command, deps, config);
  const nodeId = await resolveNodeId({
    ...(typeof config.host?.nodeId === 'string' && config.host.nodeId !== ''
      ? { configNodeId: config.host.nodeId }
      : {}),
    dataDir,
  });
  const publicUrl =
    command.publicUrl !== undefined ? normalizeJoinPublicUrl(command.publicUrl) : undefined;

  // join 本身可能走私有 CA；与 hub 侧 `node add` 一样把 CA 传给 fetch。
  let tls: { ca: string } | undefined;
  if (command.caFile !== undefined) {
    try {
      const ca = await Bun.file(command.caFile).text();
      if (ca.trim() === '') throw new Error('empty ca');
      tls = { ca };
    } catch {
      throw new HubCommandFailure('invalid_ca', t('hub.error.invalidCa', { path: command.caFile }));
    }
  }

  const body = await requestJson(deps, `${hubUrl}/v1/hub/join`, {
    method: 'POST',
    body: {
      protocol: HUB_PROTOCOL,
      code,
      node_id: nodeId,
      ...(publicUrl !== undefined ? { public_url: publicUrl } : {}),
    },
    ...(tls !== undefined ? { tls } : {}),
  });
  const joined = parseJoinResponse(body, nodeId);

  // R1 写入顺序：先写 SecretStore token，再写 hub-node.json；state 失败删除 token。
  const createSecrets = deps.createSecretStore ?? createSecretStore;
  const secrets = createSecrets({
    dataDir: path.join(dataDir, 'hub-node'),
    allowFileSecrets: config.hub?.allowFileSecrets === true,
    keychainService: NODE_KEYCHAIN_SERVICE,
  });
  const tokenKey = hubNodeTokenSecretKey(joined.hub_id);
  await secrets.set(tokenKey, joined.token);

  const state: HubNodeState = {
    v: 1,
    hub_url: hubUrl,
    hub_id: joined.hub_id,
    node_id: nodeId,
    token_id: joined.token_id,
    expires_at: joined.expires_at,
    joined_at: (deps.now ?? Date.now)(),
    ...(command.caFile !== undefined ? { ca_file: command.caFile } : {}),
    ...(publicUrl !== undefined ? { public_url: publicUrl } : {}),
    // 0.61：hub 派生的来源集（旧 hub 不给 ⇒ 不写这个字段，行为与今天一致）。
    ...(joined.trusted_origins !== undefined ? { trusted_origins: joined.trusted_origins } : {}),
  };
  try {
    await writeHubNodeState(dataDir, state);
  } catch (error) {
    try {
      await secrets.delete(tokenKey);
    } catch {
      // best-effort：token 仍会在 TTL 后过期
    }
    throw error;
  }

  const readStatus = deps.readNodeStatus ?? readHubNodeStatus;
  const outcome = await waitForJoinStatus(dataDir, readStatus, deps);
  const stateFile = path.join(dataDir, HUB_NODE_STATE_FILE);

  if (command.json) {
    output(
      deps,
      JSON.stringify(
        {
          ok: true,
          joined: outcome.joined,
          hub_id: joined.hub_id,
          node_id: nodeId,
          state_file: stateFile,
          ...(outcome.status !== undefined ? { status: outcome.status.status } : {}),
        },
        null,
        2,
      ),
    );
    return 0;
  }

  if (outcome.joined) {
    output(deps, ui.ok(t('hub.join.joined', { hub: joined.hub_id, pairing: nodeId })));
  } else {
    output(deps, ui.info(t('hub.join.saved')));
    if (outcome.status !== undefined) {
      output(deps, t('hub.join.lastStatus', { status: outcome.status.status }));
    }
  }
  return 0;
}

async function nodeListCommand(
  command: Extract<HubCommand, { kind: 'node-list' }>,
  deps: HubCommandDeps,
  config: VesselConfig,
): Promise<number> {
  return directoryCommand(command.hubUrl, undefined, command.json, deps, config);
}

async function nodeRemoveCommand(
  command: Extract<HubCommand, { kind: 'node-remove' }>,
  deps: HubCommandDeps,
  config: VesselConfig,
): Promise<number> {
  const baseUrl = resolveHubUrl(command.hubUrl, config);
  const proxySecret = resolveHubProxySecret(deps, config);
  const body = await requestJson(
    deps,
    `${baseUrl}/v1/hub/nodes/${encodeURIComponent(command.pairingId)}`,
    {
      method: 'DELETE',
      ...(proxySecret !== undefined ? { proxySecret } : {}),
    },
  );
  if (!isRecord(body) || body.ok !== true) {
    throw new HubCommandFailure('invalid_response', t('hub.error.invalidResponse'));
  }
  output(deps, ui.ok(`removed ${command.pairingId}`));
  return 0;
}

export async function runHubCommand(
  command: HubCommand,
  deps: HubCommandDeps = {},
): Promise<number> {
  let config: VesselConfig;
  try {
    config = deps.config ?? (await loadConfig()).config;
  } catch (error) {
    outputErr(deps, errorText(error));
    return 1;
  }

  try {
    switch (command.kind) {
      case 'start':
        return await startCommand(command, deps, config);
      case 'restart':
        return await hubRestartCommand(command, deps, config);
      case 'directory':
        return await directoryCommand(command.hubUrl, command.tokenEnv, command.json, deps, config);
      case 'watch':
        return await watchCommand(command, deps, config);
      case 'join-code':
        return await joinCodeCommand(command, deps, config);
      case 'join':
        return await joinCommand(command, deps, config);
      case 'node-list':
        return await nodeListCommand(command, deps, config);
      case 'node-remove':
        return await nodeRemoveCommand(command, deps, config);
    }
  } catch (error) {
    outputErr(deps, errorText(error));
    return 1;
  }
}
