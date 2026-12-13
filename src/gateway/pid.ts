/** Gateway PID state files (0.35): atomic records, compare-and-delete, collectGatewayState. */
import * as fs from 'node:fs';
import { chmod, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { startDeadline, withDeadline } from '@vessel-agent/core';
import { isLoopbackHostname } from '../../packages/config/src/index';
import { createHttpRpcClient } from '../rpc/http-client';
export interface GatewayPidRecord {
  pid: number;
  started_at: string;
  host: string;
  port: number;
  version: string;
  node_id?: string;
  instance?: string;
  /**
   * 运行模式标记：true = `start --daemon` 分离出的后台子进程；false = 前台。
   * `gateway restart` 缺省读它保持原模式。旧记录无此字段 → 按前台处理（历史行为）。
   */
  daemon?: boolean;
}
/**
 * 分离子进程标记 env：`startGatewayDaemon` spawn 时置 '1'，前台 PID 写入方读它
 * 把 `daemon: true` 记进 pid record（restart 保持模式的唯一可靠来源——子进程
 * argv 与前台 start 完全相同，无法从命令行区分）。
 */
export const GATEWAY_DAEMON_ENV = 'VESSEL_GATEWAY_DAEMON';
export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}
export type CommandRunner = (argv: string[]) => Promise<CommandResult>;
export interface ProcessInfo {
  alive: boolean;
  commandLine?: string;
}
export interface InspectProcessOptions {
  platform?: NodeJS.Platform;
  runCommand?: CommandRunner;
  readCmdline?: (pid: number) => Promise<string | undefined>;
}
export const DEFAULT_GATEWAY_INSTANCE = 'default';
/**
 * 0.49 G3b（CONTRACT §4.6）：平台进程与 node 进程各自读写独立的状态文件族。
 * - `node`（缺省，G1 兼容）：`gateway.pid` / `gateway-<instance>.lock`
 * - `platform`：`platform.pid` / `platform-<instance>.lock`
 */
export type GatewayStateKind = 'node' | 'platform';
const GATEWAY_INSTANCE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export function isValidGatewayInstance(value: string): boolean {
  return value === DEFAULT_GATEWAY_INSTANCE || GATEWAY_INSTANCE_RE.test(value);
}
export function normalizeGatewayInstance(instance?: string): string {
  if (instance === undefined || instance.trim() === '') return DEFAULT_GATEWAY_INSTANCE;
  const trimmed = instance.trim();
  if (!isValidGatewayInstance(trimmed)) {
    throw new Error(`invalid_instance: ${JSON.stringify(instance)}`);
  }
  return trimmed;
}
export function gatewayPidFileName(instance?: string, kind?: GatewayStateKind): string {
  // CONTRACT §4.6（FROZEN r4）：PID 与锁都按实例命名，与
  // `gatewayPidFileName` / `gatewayInstanceLockPath` 的既有约定一致。
  // - platform：默认 `platform.pid`，命名 `platform-<instance>.pid`
  // - node：默认 `gateway.pid`，命名 `gateway-<instance>.pid`
  const name = normalizeGatewayInstance(instance);
  const prefix = kind === 'platform' ? 'platform' : 'gateway';
  return name === DEFAULT_GATEWAY_INSTANCE ? `${prefix}.pid` : `${prefix}-${name}.pid`;
}
export function gatewayPidPath(
  dataDir: string,
  instance?: string,
  kind?: GatewayStateKind,
): string {
  return path.join(dataDir, gatewayPidFileName(instance, kind));
}
export const COMMAND_TIMEOUT_MS = 3000;
export const PROCESS_PROBE_TIMEOUT_MS = 2_000;
export function createCommandRunner(timeoutMs: number = COMMAND_TIMEOUT_MS): CommandRunner {
  return async (argv) => {
    // 0.64：`Bun.spawn` 的 signal 之前用的是 `AbortSignal.timeout` —— bun 1.3.9 上这个
    // 定时器在空闲事件循环里可能不触发，子进程不退出时 `await proc.exited` 会一直挂着
    // （pid 文件读写、`gateway stop` 都会卡在这里）。
    const deadline = startDeadline(timeoutMs);
    try {
      const proc = Bun.spawn(argv, {
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        // Windows：tasklist/taskkill 等探测命令是控制台程序，抑制其弹窗。
        windowsHide: true,
        signal: deadline.signal,
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { exitCode, stdout, stderr };
    } catch {
      return { exitCode: 1, stdout: '', stderr: '' };
    } finally {
      deadline.dispose();
    }
  };
}
export const defaultCommandRunner: CommandRunner = createCommandRunner();
const defaultProcessProbeRunner: CommandRunner = createCommandRunner(PROCESS_PROBE_TIMEOUT_MS);
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
export function parseGatewayPid(raw: unknown): GatewayPidRecord | null {
  if (!isRecord(raw)) return null;
  const { pid, started_at, host, port, version, node_id, instance, daemon } = raw;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null;
  if (typeof started_at !== 'string' || Number.isNaN(Date.parse(started_at))) return null;
  if (typeof host !== 'string' || host.trim() === '') return null;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535) return null;
  if (typeof version !== 'string' || version === '') return null;
  if (node_id !== undefined && (typeof node_id !== 'string' || node_id === '')) return null;
  if (instance !== undefined) {
    if (typeof instance !== 'string' || !isValidGatewayInstance(instance)) return null;
  }
  if (daemon !== undefined && typeof daemon !== 'boolean') return null;
  return {
    pid,
    started_at,
    host,
    port,
    version,
    ...(node_id !== undefined ? { node_id } : {}),
    ...(instance !== undefined ? { instance } : {}),
    ...(daemon !== undefined ? { daemon } : {}),
  };
}
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
export function isGatewayCommandLine(commandLine: string): boolean {
  if (commandLine.trim() === '') return false;
  const vessel = /(^|[\\/\s])vessel(\.cmd|\.exe|\.js)?\b|src[\\/]cli\.(ts|js)\b|\bcli\.(ts|js)\b/i;
  if (!vessel.test(commandLine)) return false;
  // q-restart-preflight（R-20）：进程入口不止 `gateway start`——生产实际是
  // `bun …\src\cli.ts node start`（vessel node start 也持有 node 的 gateway.pid），
  // `server start` 同理。只认 `gateway … start` 会把**活节点**判成 pid 复用
  // （isReusedPidForeign=true）⇒ spawn 守卫/实例锁回收误放行（双跑风险）。
  // 方向只收紧「判非 gateway」这一侧：命令行仍须带 vessel/cli 入口才算本家进程。
  return /\b(?:gateway|node|server)\b[\s\S]*\bstart\b|(?:^|\s)--serve\b/i.test(commandLine);
}
async function readLinuxCmdline(pid: number): Promise<string | undefined> {
  try {
    const raw = await readFile(`/proc/${pid}/cmdline`, 'utf8');
    const text = raw
      .split('\0')
      .filter((part) => part !== '')
      .join(' ')
      .trim();
    return text === '' ? undefined : text;
  } catch {
    return undefined;
  }
}
export async function inspectProcess(
  pid: number,
  options: InspectProcessOptions = {},
): Promise<ProcessInfo> {
  if (!isProcessAlive(pid)) return { alive: false };
  const platform = options.platform ?? process.platform;
  const runCommand = options.runCommand ?? defaultProcessProbeRunner;
  let commandLine: string | undefined;
  if (platform === 'linux') {
    commandLine = await (options.readCmdline ?? readLinuxCmdline)(pid);
    if (commandLine === undefined) {
      const result = await runCommand(['ps', '-p', String(pid), '-o', 'command=']);
      commandLine = result.exitCode === 0 ? result.stdout.trim() || undefined : undefined;
    }
  } else if (platform === 'win32') {
    const script = `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`;
    const result = await runCommand([
      'powershell',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      script,
    ]);
    commandLine = result.exitCode === 0 ? result.stdout.trim() || undefined : undefined;
  } else {
    const result = await runCommand(['ps', '-p', String(pid), '-o', 'command=']);
    commandLine = result.exitCode === 0 ? result.stdout.trim() || undefined : undefined;
  }
  return { alive: true, ...(commandLine !== undefined ? { commandLine } : {}) };
}
/**
 * q-product-robustness-guardrails P4：pid 复用身份核——进程活但命令行**可证非** vessel
 * gateway ⇒ pid 已被 OS 回收给无关进程，记录应判 stale（防 isProcessAlive 假阳活拒启）。
 * 复用 inspectProcess + isGatewayCommandLine（stopGateway degraded R3 同款身份核单源，
 * 勿造第二套 liveness）。保守方向（判据只收紧不放松）：仅命令行可读且证非 gateway 才
 * true；不可读 / 超时 / 进程死 ⇒ false（不猜——交既有 dead/stale 径或保守占用判定）。
 */
export async function isReusedPidForeign(
  pid: number,
  options: { platform?: NodeJS.Platform; runCommand?: CommandRunner } = {},
): Promise<boolean> {
  let info: ProcessInfo;
  try {
    info = await inspectProcess(pid, {
      ...options,
      // 身份核非热路径（spawn 守卫 / 锁竞争 degraded 才触发）：命令行探针给足超时——
      // Win32 Get-CimInstance 冷启可达数秒，inspectProcess 缺省 2s 探针会超时回落
      // commandLine=undefined 致保守漏判（复用核失败 ≠ 证非 gateway）。8s 上界有界。
      runCommand: options.runCommand ?? createCommandRunner(8000),
    });
  } catch {
    return false; // benign: 身份核探针失败保守不判复用（与 stop R3 不可读拒杀同向）。
  }
  return info.alive && info.commandLine !== undefined && !isGatewayCommandLine(info.commandLine);
}
export async function readGatewayPidRecord(
  dataDir: string,
  instance?: string,
  kind?: GatewayStateKind,
): Promise<GatewayPidRecord | null> {
  try {
    const raw = await readFile(gatewayPidPath(dataDir, instance, kind), 'utf8');
    return parseGatewayPid(JSON.parse(raw));
  } catch {
    return null;
  }
}
/**
 * 读**本进程自己**的 pid 记录（`R1` 需要把本世代 `started_at` 写进重启恢复卡，
 * 与 `gateway.shutdown` 世代校验用的是同一个值）。
 *
 * 为什么按 pid 扫而不是按实例名读：实例名只在启停命令里知道，恢复卡在 runtime 层，
 * 不该为此多穿一条参数；`pid === process.pid` 是**无歧义**的锚（一个进程只有一条
 * 自己写的记录）。读不到/损坏 ⇒ `null`（调用方按「答不出」处理，不猜）。
 */
export async function readOwnGatewayPidRecord(
  dataDir: string,
  kind: GatewayStateKind = 'node',
  pid: number = process.pid,
): Promise<GatewayPidRecord | null> {
  const direct = await readGatewayPidRecord(dataDir, undefined, kind).catch(() => null);
  if (direct !== null && direct.pid === pid) return direct;
  try {
    const prefix = kind === 'platform' ? 'platform-' : 'gateway-';
    const names = await readdir(dataDir);
    for (const name of names) {
      if (!name.startsWith(prefix) || !name.endsWith('.pid')) continue;
      const instance = name.slice(prefix.length, -'.pid'.length);
      if (instance === '') continue;
      const record = await readGatewayPidRecord(dataDir, instance, kind).catch(() => null);
      if (record !== null && record.pid === pid) return record;
    }
  } catch {
    return null; // benign: dataDir 读不出 ⇒ 视为答不出（调用方 fail-safe）。
  }
  return null;
}

export async function writeGatewayPid(
  dataDir: string,
  record: GatewayPidRecord,
  instance?: string,
  kind?: GatewayStateKind,
): Promise<void> {
  const name = normalizeGatewayInstance(instance ?? record.instance);
  const filePath = gatewayPidPath(dataDir, name, kind);
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${gatewayPidFileName(name, kind)}.${process.pid}.${Date.now()}.tmp`);
  const base: GatewayPidRecord = {
    pid: record.pid,
    started_at: record.started_at,
    host: record.host,
    port: record.port,
    version: record.version,
    ...(record.node_id !== undefined ? { node_id: record.node_id } : {}),
    ...(record.daemon !== undefined ? { daemon: record.daemon } : {}),
  };
  const stored: GatewayPidRecord =
    name === DEFAULT_GATEWAY_INSTANCE ? base : { ...base, instance: name };
  const body = `${JSON.stringify(stored, null, 2)}\n`;
  await writeFile(tmp, body, { mode: 0o600 });
  try {
    await chmod(tmp, 0o600);
  } catch {
    /* benign: chmod 兜底（Windows/umask），writeFile 已设 mode 0o600。 */
  }
  try {
    await rename(tmp, filePath);
  } catch (error) {
    // benign: rename 失败清理临时文件，失败不掩盖原始错误（重抛）。
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
  try {
    await chmod(filePath, 0o600);
  } catch {
    /* benign: chmod 兜底（Windows/umask），rename 保留 tmp 的 mode。 */
  }
}
export type GatewayRecordState = 'running' | 'degraded' | 'stale' | 'unknown';
export interface GatewayRecordClassification {
  state: GatewayRecordState;
  reason?: string;
  record: GatewayPidRecord;
}
export interface GatewayHealthIdentity {
  pid: number;
  started_at: number;
  node_id?: string;
}
export type GatewayHealthProbe = (target: {
  baseUrl: string;
  token: string;
  timeoutMs: number;
}) => Promise<GatewayHealthIdentity | undefined>;
/**
 * 0.49 G1：平台监听身份探针。
 *
 * gateway 拆分模式下 PID 记录的 port 是 **platform** 端口（契约 §2.1），
 * 平台没有 node RPC（`/v1/rpc` = 404），因此 `health.get` 身份探针拿不到
 * node identity。平台 `/health` 返回 `{status:'ok', role:'platform'}`，用它
 * 做确定性回退：进程仍活且该端口自报平台角色 → 视为 running。
 */
export type GatewayPlatformProbe = (target: {
  baseUrl: string;
  timeoutMs: number;
}) => Promise<boolean>;

/**
 * q-registry-identity（R-25 ①）：node 监听身份探针——**无 token** 的 `/v1/health`。
 *
 * 由来：`gateway.pid` 是 node 族记录（端口 8644），但读侧在没有 node token 时只能
 * 做平台角色回退（`isPlatform`）。node 监听对平台探针回 role≠platform ⇒ 状态机落到
 * `degraded/no-token`，于是**活着的 node 被报「进程存活但身份未确认：no-token」**。
 * node 的 `/v1/health` 在回环默认匿名开放（packages/serve/src/gateway.ts `path ===
 * '/v1/health'` 的 allowRemote 才要 token），其 `node` 段自报 `pid/started_at/node_id`
 * ——足以按既有身份判据（pid + started_at ±30s）确认「这是我那条记录指向的进程」。
 * 平台监听 `/v1/health` 是节点独占路径（404）⇒ 本探针在平台端口自然返回 undefined，
 * 不改平台判定（先走 `isPlatform` 回退）。
 */
export type GatewayNodeProbe = (target: {
  baseUrl: string;
  timeoutMs: number;
}) => Promise<GatewayHealthIdentity | undefined>;

export interface ClassifyGatewayRecordOptions {
  token?: string;
  timeoutMs?: number;
  now?: number;
  bootTime?: number;
  probe?: GatewayHealthProbe;
  /** 0.49：node RPC 身份探针不可用时的平台角色回退；缺省内置实现。 */
  platformProbe?: GatewayPlatformProbe;
  /** q-registry-identity：无 token 时的 node 身份回退（`/v1/health` 自报身份）；缺省内置实现。 */
  nodeProbe?: GatewayNodeProbe;
  fetch?: typeof fetch;
}
function toEpochMs(value: string | number): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}
export function isBeforeBoot(
  startedAt: string | number,
  options: { bootTime?: number; toleranceMs?: number } = {},
): boolean {
  const startedMs = toEpochMs(startedAt);
  if (startedMs === undefined) return false;
  const bootTime = options.bootTime ?? Date.now() - os.uptime() * 1000;
  return startedMs < bootTime - (options.toleranceMs ?? 5000);
}
function resolveProbeHost(host: string): string | undefined {
  const normalized = host.trim().toLowerCase();
  if (normalized === '0.0.0.0') return '127.0.0.1';
  if (normalized === '::' || normalized === '[::]') return '[::1]';
  if (!isLoopbackHostname(normalized)) return undefined;
  return normalized === '::1' ? '[::1]' : normalized;
}
function createHealthProbe(fetchImpl?: typeof fetch): GatewayHealthProbe {
  return async (target) => {
    const client = createHttpRpcClient({
      baseUrl: target.baseUrl,
      token: target.token,
      subscribe: false,
      requestTimeoutMs: target.timeoutMs,
      ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {}),
    });
    try {
      const result = await client.request<unknown>('health.get', {});
      if (!isRecord(result) || !isRecord(result.node)) return undefined;
      const { pid, started_at, node_id } = result.node;
      if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return undefined;
      if (typeof started_at !== 'number' || !Number.isFinite(started_at)) return undefined;
      return {
        pid,
        started_at,
        ...(typeof node_id === 'string' && node_id !== '' ? { node_id } : {}),
      };
    } finally {
      // benign: 探针客户端关闭，失败不掩盖探测结果。
      await client.close().catch(() => undefined);
    }
  };
}
/** 平台 `/health` 角色探针（GET；不发送 token）。 */
function createPlatformProbe(fetchImpl?: typeof fetch): GatewayPlatformProbe {
  return async (target) => {
    try {
      const impl = fetchImpl ?? fetch;
      // 0.64：`gateway stop` / `status` 的探针路径上没有别的定时器陪着 ⇒ 换掉
      // `AbortSignal.timeout`，否则一个不响应的端口会让命令挂死。
      const response = await withDeadline(target.timeoutMs, async (signal) =>
        impl(`${target.baseUrl}/health`, { signal }),
      );
      if (!response.ok) return false;
      const body: unknown = await response.json();
      return isRecord(body) && body.role === 'platform' && body.status === 'ok';
    } catch {
      return false;
    }
  };
}

/** node `/v1/health` 身份探针（GET，回环匿名；只取 `node` 段的自报身份）。 */
function createNodeHealthProbe(fetchImpl?: typeof fetch): GatewayNodeProbe {
  return async (target) => {
    try {
      const impl = fetchImpl ?? fetch;
      const response = await withDeadline(target.timeoutMs, async (signal) =>
        impl(`${target.baseUrl}/v1/health`, { signal }),
      );
      if (!response.ok) return undefined;
      const body: unknown = await response.json();
      if (!isRecord(body) || !isRecord(body.node)) return undefined;
      // 平台监听也可能给出 `role:'platform'`（若 /v1/health 未被独占）：交给 isPlatform 判。
      if (body.role === 'platform') return undefined;
      const { pid, started_at, node_id } = body.node;
      if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return undefined;
      if (typeof started_at !== 'number' || !Number.isFinite(started_at)) return undefined;
      return {
        pid,
        started_at,
        ...(typeof node_id === 'string' && node_id !== '' ? { node_id } : {}),
      };
    } catch {
      return undefined;
    }
  };
}

/** 记录 ↔ 侦测身份核（pid 必等，node_id 存在则必等，started_at ±30s）——两条探针共用单源。 */
function matchesHealthIdentity(record: GatewayPidRecord, identity: GatewayHealthIdentity): boolean {
  const startedMs = toEpochMs(record.started_at);
  return (
    identity.pid === record.pid &&
    (record.node_id === undefined || identity.node_id === record.node_id) &&
    startedMs !== undefined &&
    Math.abs(identity.started_at - startedMs) <= 30_000
  );
}

export async function classifyGatewayRecord(
  record: GatewayPidRecord,
  options: ClassifyGatewayRecordOptions = {},
): Promise<GatewayRecordClassification> {
  if (!isProcessAlive(record.pid)) return { state: 'stale', reason: 'dead', record };
  const now = options.now ?? Date.now();
  const bootTime = options.bootTime ?? now - os.uptime() * 1000;
  if (isBeforeBoot(record.started_at, { bootTime })) {
    return { state: 'stale', reason: 'pre-boot', record };
  }
  const probeHost = resolveProbeHost(record.host);
  if (probeHost === undefined) return { state: 'degraded', reason: 'non-loopback', record };
  const baseUrl = `http://${probeHost}:${record.port}`;
  const timeoutMs = options.timeoutMs ?? 500;
  const platformProbe = options.platformProbe ?? createPlatformProbe(options.fetch);
  const isPlatform = (): Promise<boolean> => platformProbe({ baseUrl, timeoutMs });
  // q-registry-identity（R-25 ①）：无 token 时的 node 身份回退（/v1/health 自报 pid/started_at/node_id）。
  const probeNode = (): Promise<GatewayHealthIdentity | undefined> =>
    (options.nodeProbe ?? createNodeHealthProbe(options.fetch))({ baseUrl, timeoutMs });
  const token = options.token;
  if (token === undefined || token === '') {
    // gateway 拆分模式没有 node RPC token 也能确认平台监听。
    if (await isPlatform()) return { state: 'running', record };
    // 平台角色回退否掉时，用 node 监听自己的 /v1/health（回环匿名）确认身份：
    // 活着的 node 不再被无 token 判成「身份未确认：no-token」（R-25 负控①）。
    const nodeIdentity = await probeNode();
    if (nodeIdentity === undefined) return { state: 'degraded', reason: 'no-token', record };
    return matchesHealthIdentity(record, nodeIdentity)
      ? { state: 'running', record }
      : { state: 'degraded', reason: 'mismatch', record };
  }
  let identity: GatewayHealthIdentity | undefined;
  try {
    identity = await (options.probe ?? createHealthProbe(options.fetch))({
      baseUrl,
      token,
      timeoutMs,
    });
  } catch {
    if (await isPlatform()) return { state: 'running', record };
    return { state: 'degraded', reason: 'unreachable', record };
  }
  if (identity === undefined) {
    if (await isPlatform()) return { state: 'running', record };
    return { state: 'degraded', reason: 'unreachable', record };
  }
  return matchesHealthIdentity(record, identity)
    ? { state: 'running', record }
    : { state: 'degraded', reason: 'mismatch', record };
}
export interface GatewayRecordIdentity {
  pid: number;
  started_at: string | number;
}
/**
 * N1 判活/身份判定单源（q-live-identity-c1）：pid 存活 + started_at 非本次 boot 前。
 *
 * collectGatewayState/classifyGatewayRecord 身份核的纯叶精华（dead/pre-boot 两道闸，
 * 不做网络探测）：断电/重启后 PID 被无关进程复用时，stale record（started_at 早于
 * bootTime）不得判活。adopt 方向消费方（supervisor claim/external/carried、
 * respawnDownNodes、nodes remove、beginHub）一律派生本叶，勿再手写裸 isProcessAlive
 * 判据（「判据只收紧不放松」lifecycle.md）。杀方向 recordOwnsPid 的三元归属复核是
 * 另一 concern（更严），不经本叶。
 */
export function isLiveOwnedRecord(
  record: GatewayRecordIdentity,
  options: { bootTime?: number; toleranceMs?: number } = {},
): boolean {
  return isProcessAlive(record.pid) && !isBeforeBoot(record.started_at, options);
}
export async function deleteRecordIfOwned(
  filePath: string,
  expected: GatewayRecordIdentity,
  options: {
    quarantine?: boolean;
    now?: number;
    parse?: (raw: unknown) => GatewayRecordIdentity | null;
  } = {},
): Promise<boolean> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  let record: GatewayRecordIdentity | null;
  try {
    record = (options.parse ?? parseGatewayPid)(parsed);
  } catch {
    return false;
  }
  const actual = record ? toEpochMs(record.started_at) : undefined;
  const wanted = toEpochMs(expected.started_at);
  if (!record || record.pid !== expected.pid || wanted === undefined || actual !== wanted) {
    return false;
  }
  const reclaimPath = `${filePath}.reclaim-${options.now ?? Date.now()}`;
  await rename(filePath, reclaimPath);
  // benign: 回收站清理尽力而为——残留由 retention 清扫兜底。
  if (options.quarantine !== true) await unlink(reclaimPath).catch(() => undefined);
  return true;
}
export async function quarantineCorruptRecordIfUnchanged(
  filePath: string,
  observedMtimeMs: number,
  options: { now?: number } = {},
): Promise<boolean> {
  let mtimeMs: number;
  try {
    mtimeMs = (await fs.promises.stat(filePath)).mtimeMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  if (mtimeMs !== observedMtimeMs) return false;
  await rename(filePath, `${filePath}.reclaim-${options.now ?? Date.now()}`);
  return true;
}
export type GatewayStateFileSnapshot<T> =
  | { kind: 'absent' }
  | { kind: 'ok'; value: T; mtimeMs: number }
  | { kind: 'corrupt'; reason: string; mtimeMs: number; ageMs: number; reclaimable: boolean }
  | { kind: 'io-error'; error: Error };
export async function readGatewayStateFile<T = unknown>(
  filePath: string,
  options: { now?: number; graceMs?: number; parse?: (raw: unknown) => T | null } = {},
): Promise<GatewayStateFileSnapshot<T>> {
  let raw: string;
  let mtimeMs: number;
  try {
    mtimeMs = (await fs.promises.stat(filePath)).mtimeMs;
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent' };
    return { kind: 'io-error', error: error instanceof Error ? error : new Error(String(error)) };
  }
  const corrupt = (reason: string): GatewayStateFileSnapshot<T> => {
    const ageMs = Math.max(0, (options.now ?? Date.now()) - mtimeMs);
    return {
      kind: 'corrupt',
      reason,
      mtimeMs,
      ageMs,
      reclaimable: ageMs > (options.graceMs ?? 5000),
    };
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return corrupt('invalid JSON');
  }
  let value: T | null;
  try {
    value = (options.parse ?? ((input: unknown): T => input as T))(parsed);
  } catch {
    value = null;
  }
  return value === null ? corrupt('invalid fields') : { kind: 'ok', value, mtimeMs };
}
export interface GatewayStateEntry {
  instance: string;
  pidPath?: string;
  lockPath?: string;
  record?: GatewayPidRecord;
  lock?: GatewayStateLock;
  state: 'absent' | 'starting' | 'running' | 'degraded' | 'stale' | 'unknown' | 'foreign-host';
  reason?: string;
  owner?: GatewayStateOwner;
}
export type GatewayStateLock = { pid: number; started_at: number; host: string };
export type GatewayStateOwner = Pick<GatewayPidRecord, 'pid' | 'host' | 'port' | 'started_at'> &
  Record<'token' | 'tenant_id', string>;
export interface GatewayStateSnapshot {
  entries: GatewayStateEntry[];
  owners: GatewayStateOwner[];
  hub?: {
    path: string;
    state: 'running' | 'stale' | 'unknown';
    reason?: string;
    record?: { pid: number; started_at: number; url?: string };
  };
}
export interface CollectGatewayStateOptions extends ClassifyGatewayRecordOptions {
  hubDataDir?: string;
  hostname?: string;
  graceMs?: number;
  startingGraceMs?: number;
  reclaimRetentionMs?: number;
  /** 0.49 G3b：读哪一族状态文件；缺省 node（G1 兼容）。 */
  kind?: GatewayStateKind;
  /** 内部探针 seam：health 探测并发度；不持久化、不进配置、不对用户暴露。 */
  concurrency?: number;
}
function parseEpochPid(raw: unknown): { pid: number; started_at: number } | null {
  if (!isRecord(raw)) return null;
  const { pid, started_at } = raw;
  if (!Number.isInteger(pid) || (pid as number) <= 0) return null;
  if (typeof started_at !== 'number' || !Number.isFinite(started_at)) return null;
  return { pid: pid as number, started_at };
}
function parseStateLock(raw: unknown): GatewayStateLock | null {
  const base = parseEpochPid(raw);
  if (base === null || !isRecord(raw) || typeof raw.host !== 'string') return null;
  return { ...base, host: raw.host };
}
function parseStateOwner(raw: unknown): GatewayStateOwner | null {
  if (!isRecord(raw)) return null;
  const { pid, host, port, token, started_at, tenant_id } = raw;
  if (!Number.isInteger(pid) || (pid as number) <= 0) return null;
  if (typeof host !== 'string' || !isLoopbackHostname(host.trim().toLowerCase())) return null;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535) return null;
  if (typeof token !== 'string' || token === '') return null;
  if (typeof started_at !== 'string' || Number.isNaN(Date.parse(started_at))) return null;
  if (typeof tenant_id !== 'string' || tenant_id === '') return null;
  return { pid: pid as number, host, port, token, started_at, tenant_id };
}
function parseStateHub(raw: unknown): { pid: number; started_at: number; url?: string } | null {
  const base = parseEpochPid(raw);
  if (base === null || !isRecord(raw)) return null;
  return { ...base, ...(typeof raw.url === 'string' ? { url: raw.url } : {}) };
}
/** E6：win32 上 hostname 忽略大小写。 */
function sameHostName(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}
const HEALTH_PROBE_CONCURRENCY = 4;
/**
 * 本地有界 worker 循环。只改变异步完成顺序；结果由调用方按下标写回，
 * 合并顺序与分支判定仍由调用方按 instances 顺序完成。
 */
async function runBounded(
  items: readonly number[],
  concurrency: number,
  worker: (index: number) => Promise<void>,
): Promise<void> {
  let next = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = items[next] as number;
      next += 1;
      await worker(index);
    }
  });
  await Promise.all(runners);
}
/** 一次 readdir 构建统一状态视图；热路径不调用 inspectProcess/Get-CimInstance。 */
export async function collectGatewayState(
  dataDir: string,
  options: CollectGatewayStateOptions = {},
): Promise<GatewayStateSnapshot> {
  const now = options.now ?? Date.now();
  const bootTime = options.bootTime ?? now - os.uptime() * 1000;
  const beforeBoot = (t: number) => isBeforeBoot(t, { bootTime });
  const hostname = options.hostname ?? os.hostname();
  const graceMs = options.graceMs ?? 5000;
  const startingGraceMs = options.startingGraceMs ?? 60_000;
  const retentionMs = options.reclaimRetentionMs ?? 604_800_000;
  const names = await readdir(dataDir).catch(() => [] as string[]);
  const hubDataDir = options.hubDataDir ?? path.join(dataDir, 'hub');
  for (const dir of [dataDir, hubDataDir]) {
    const list = dir === dataDir ? names : await readdir(dir).catch(() => [] as string[]);
    for (const name of list) {
      if (!name.includes('.reclaim-')) continue;
      const target = path.join(dir, name);
      // benign: retention 清扫探针——stat 失败跳过；删除失败下轮再收。
      const stat = await fs.promises.stat(target).catch(() => undefined);
      if (stat !== undefined && now - stat.mtimeMs > retentionMs)
        await unlink(target).catch(() => undefined);
    }
  }
  const pids = new Map<string, string>();
  const locks = new Map<string, string>();
  // CONTRACT §4.6（FROZEN r4）：PID 与锁都按实例命名。
  const prefix = options.kind === 'platform' ? 'platform' : 'gateway';
  const defaultPidName = `${prefix}.pid`;
  const namedRe = new RegExp(`^${prefix}-(.+)\\.(pid|lock)$`);
  for (const name of names) {
    if (name.startsWith('.') || name.includes('.reclaim-')) continue;
    if (name === defaultPidName) {
      pids.set(DEFAULT_GATEWAY_INSTANCE, path.join(dataDir, name));
      continue;
    }
    const match = namedRe.exec(name);
    if (match === null) continue;
    const instance = match[1] ?? '';
    if (!isValidGatewayInstance(instance)) continue;
    if (match[2] === 'lock') locks.set(instance, path.join(dataDir, name));
    else if (instance !== DEFAULT_GATEWAY_INSTANCE) {
      pids.set(instance, path.join(dataDir, name));
    }
  }
  const instances = [...new Set([...pids.keys(), ...locks.keys()])].sort((a, b) =>
    a === 'default' ? -1 : b === 'default' ? 1 : a < b ? -1 : 1,
  );
  const read = <T>(p: string | undefined, parse: (raw: unknown) => T | null) =>
    p === undefined ? undefined : readGatewayStateFile<T>(p, { now, graceMs, parse });
  // owner / hub 与实例阶段互不依赖，先发起读取。
  const ownerSnapPromise = read(path.join(dataDir, 'agent-owner.json'), parseStateOwner);
  const hubPath = path.join(hubDataDir, 'hub.lock');
  const hubSnapPromise = read(hubPath, parseStateHub);
  const requestedConcurrency = options.concurrency;
  const concurrency =
    requestedConcurrency !== undefined &&
    Number.isFinite(requestedConcurrency) &&
    requestedConcurrency >= 1
      ? Math.floor(requestedConcurrency)
      : HEALTH_PROBE_CONCURRENCY;
  // 读阶段并行：readGatewayStateFile 无副作用；结果仍按 instances 下标落位。
  const reads = await Promise.all(
    instances.map(async (instance) => {
      const pidPath = pids.get(instance);
      const lockPath = locks.get(instance);
      const [ps, ls] = await Promise.all([
        read(pidPath, parseGatewayPid),
        read(lockPath, parseStateLock),
      ]);
      return { instance, pidPath, lockPath, ps, ls };
    }),
  );
  const entries: GatewayStateEntry[] = [];
  const lockAliveByIndex: boolean[] = [];
  const classifications: (GatewayRecordClassification | undefined)[] = [];
  const toClassify: number[] = [];
  for (const [index, item] of reads.entries()) {
    const entry: GatewayStateEntry = {
      instance: item.instance,
      pidPath: item.pidPath,
      lockPath: item.lockPath,
      state: 'absent',
    };
    if (item.ps?.kind === 'ok') entry.record = item.ps.value;
    if (item.ls?.kind === 'ok') entry.lock = item.ls.value;
    entries.push(entry);
    classifications.push(undefined);
    const lock = entry.lock;
    lockAliveByIndex.push(
      lock !== undefined && isProcessAlive(lock.pid) && !beforeBoot(lock.started_at),
    );
    // 与串行分支链一致：只有 io-error / foreign-host 之后的 record 条目才探测。
    const ioError = item.ps?.kind === 'io-error' || item.ls?.kind === 'io-error';
    const foreignHost = lock !== undefined && !sameHostName(lock.host, hostname);
    if (!ioError && !foreignHost && entry.record !== undefined) toClassify.push(index);
  }
  // 判定阶段有界并发；结果按下标写回，合并顺序不变。
  await runBounded(toClassify, concurrency, async (index) => {
    const record = entries[index]?.record;
    if (record === undefined) return;
    classifications[index] = await classifyGatewayRecord(record, { ...options, now, bootTime });
  });
  for (const [index, item] of reads.entries()) {
    const entry = entries[index];
    if (entry === undefined) continue;
    const { ps, ls } = item;
    const lock = entry.lock;
    const lockAlive = lockAliveByIndex[index] === true;
    if (ps?.kind === 'io-error' || ls?.kind === 'io-error') {
      Object.assign(entry, { state: 'unknown', reason: 'io-error' });
    } else if (lock !== undefined && !sameHostName(lock.host, hostname)) {
      Object.assign(entry, { state: 'foreign-host', reason: 'lock-host-mismatch' });
    } else if (entry.record !== undefined) {
      const c = classifications[index];
      if (c === undefined) continue;
      Object.assign(entry, { state: c.state, reason: c.reason });
      if (c.state !== 'stale' && lock !== undefined && lock.pid !== entry.record.pid) {
        Object.assign(entry, { state: 'unknown', reason: 'lock-pid-mismatch' });
      } else if (c.state !== 'stale' && ls?.kind === 'corrupt' && !ls.reclaimable) {
        Object.assign(entry, { state: 'unknown', reason: ls.reason });
      }
    } else if (ps?.kind === 'corrupt' && lockAlive && lock !== undefined) {
      const state = now - lock.started_at <= startingGraceMs ? 'starting' : 'degraded';
      Object.assign(entry, { state, reason: 'no-pid-record' });
    } else if (ps?.kind === 'corrupt' || (lock === undefined && ls?.kind === 'corrupt')) {
      const corrupt = ps?.kind === 'corrupt' ? ps : ls?.kind === 'corrupt' ? ls : undefined;
      const reason = corrupt?.kind === 'corrupt' ? corrupt.reason : undefined;
      entry.state = corrupt?.reclaimable === true ? 'stale' : 'unknown';
      entry.reason = corrupt?.reclaimable === true ? 'corrupt' : reason;
    } else if (lock !== undefined) {
      const staleReason = isProcessAlive(lock.pid) ? 'pre-boot' : 'dead';
      const state = !lockAlive
        ? 'stale'
        : now - lock.started_at <= startingGraceMs
          ? 'starting'
          : 'degraded';
      let reason: string | undefined;
      if (!lockAlive) reason = staleReason;
      else if (state === 'degraded') reason = 'no-pid-record';
      Object.assign(entry, { state, reason });
    }
  }
  const ownerSnap = await ownerSnapPromise;
  const owners: GatewayStateOwner[] = [];
  if (ownerSnap?.kind === 'ok') {
    const owner = ownerSnap.value;
    const target = entries.find((e) => e.record?.pid === owner.pid || e.lock?.pid === owner.pid);
    if (target === undefined) owners.push(owner);
    else target.owner = owner;
  }
  const hs = await hubSnapPromise;
  const record = hs?.kind === 'ok' ? hs.value : undefined;
  const alive = record !== undefined && isProcessAlive(record.pid);
  const running = record !== undefined && alive && !isBeforeBoot(record.started_at, { bootTime });
  const hubReason = running ? undefined : alive ? 'pre-boot' : 'dead';
  const hub: GatewayStateSnapshot['hub'] = record
    ? { path: hubPath, state: running ? 'running' : 'stale', reason: hubReason, record }
    : hs !== undefined && hs.kind !== 'absent'
      ? { path: hubPath, state: 'unknown', reason: hs.kind === 'corrupt' ? hs.reason : 'io-error' }
      : undefined;
  return { entries, owners, hub };
}
/** 同步 compare-and-delete（pid+started_at）；先 rename 再删除。 */
export function deleteRecordIfOwnedSync(
  filePath: string,
  expected: GatewayRecordIdentity,
  options: { parse?: (raw: unknown) => GatewayRecordIdentity | null; now?: number } = {},
): boolean {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const record = (options.parse ?? parseGatewayPid)(JSON.parse(raw));
    const actual = record === null ? undefined : toEpochMs(record.started_at);
    const wanted = toEpochMs(expected.started_at);
    if (record?.pid !== expected.pid || wanted === undefined || actual !== wanted) return false;
    const reclaim = `${filePath}.reclaim-${options.now ?? Date.now()}`;
    fs.renameSync(filePath, reclaim);
    fs.rmSync(reclaim, { force: true });
    return true;
  } catch {
    return false;
  }
}
/** 损坏文件过宽限后隔离（先复读 mtime，未变才 rename）。 */
async function quarantineIfCorrupt(filePath: string, now: number, graceMs: number): Promise<void> {
  // benign: mtime 探针——stat 失败不隔离（保守）。
  const stat = await fs.promises.stat(filePath).catch(() => undefined);
  if (stat !== undefined && now - stat.mtimeMs > graceMs) {
    await quarantineCorruptRecordIfUnchanged(filePath, stat.mtimeMs, { now });
  }
}
/** 条件清理一个可回收 entry 的 pid/lock/owner；任一文件被改过则不删。 */
export async function cleanupGatewayStateEntry(
  dataDir: string,
  entry: GatewayStateEntry,
  options: { now?: number; bootTime?: number; graceMs?: number; hostname?: string } = {},
): Promise<void> {
  const now = options.now ?? Date.now();
  const bootTime = options.bootTime ?? now - os.uptime() * 1000;
  const graceMs = options.graceMs ?? 5000;
  const hostname = options.hostname ?? os.hostname();
  const { pidPath, lockPath, record, lock, owner } = entry;
  if (pidPath !== undefined && record !== undefined) await deleteRecordIfOwned(pidPath, record);
  else if (pidPath !== undefined && entry.state === 'stale')
    await quarantineIfCorrupt(pidPath, now, graceMs);
  if (lockPath !== undefined && lock !== undefined) {
    if (
      sameHostName(lock.host, hostname) &&
      (!isProcessAlive(lock.pid) || isBeforeBoot(lock.started_at, { bootTime }))
    )
      await deleteRecordIfOwned(lockPath, lock, { parse: parseStateLock });
  } else if (lockPath !== undefined && entry.state === 'stale') {
    await quarantineIfCorrupt(lockPath, now, graceMs);
  }
  if (
    owner !== undefined &&
    (owner.pid === record?.pid || owner.pid === lock?.pid) &&
    (!isProcessAlive(owner.pid) || isBeforeBoot(owner.started_at, { bootTime }))
  ) {
    await deleteRecordIfOwned(path.join(dataDir, 'agent-owner.json'), owner, {
      parse: parseStateOwner,
    });
  }
}
