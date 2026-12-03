/**
 * EngineSupervisor —— 壳＝引擎 supervisor（Docker Desktop 类比，B1 auto-onboarding）。
 *
 * 架构定位（probe §3.2 C1，architect 会签 PASS）：
 * - 壳主进程常驻（tray 生命周期），独立于引擎；引擎实际态权威仍在引擎侧
 *   （dataDir pid/lock 文件 + /health），本模块是**派生投影 + 生命周期编排**。
 * - spawn/stop 唯一复用舰队层 CLI 冻结接缝（sidecar 子进程 `vessel start`/`vessel stop`，
 *   startFleetCommand 幂等四拍 / stopFleetCommand drain）——零第二套编排（宪法 15.5）。
 *   Electron main 是 Node，不能 in-process import Bun CLI（probe §9.2）⇒ sidecar 子进程
 *   是唯一复用形态（K1=S1：bun 二进制 + npm tarball）。
 * - node 级崩溃由平台 node-supervisor 既有状态机处理，壳只监督平台进程，不越层。
 * - 两模式 adopt：已在跑（CLI 模式/残留）⇒ 只连接不 spawn；谁 spawn 谁负责——
 *   adopt 引擎默认不停（K3）、崩溃不自动 respawn（镜像 node-supervisor 哲学）。
 * - 检测镜像 collectGatewayState 语义（pid 文件 + lock host 分流 + /health 探针，
 *   src/gateway/pid.ts），Node 侧只读实现；不新增状态文件（日志尾是内存投影）。
 * - env 卫生（L-067）：spawn 子进程 env 剥离壳继承的全部 VESSEL_*，显式注入
 *   VESSEL_DATA_DIR + VESSEL_DATA_DIR_CLI=1（cli.ts:376-378 --data-dir 镜像）+
 *   VESSEL_USER_CONFIG（config 存在时）——双锁语义，不继承壳污染。
 * - 退出清理镜像 L-053：`vessel stop` drain 服务端自治，杀 stop CLI ≠ 取消 drain；
 *   壳 quit 给 drain 预算，到点如实报告（引擎继续自主 drain），不承诺「退出=立即停」。
 * - token 边界：config token 只在主进程内消费（'ready' 事件 → ShellGateway.configure），
 *   EngineState 投影永不含 token；IPC 只读状态任意页可消费（probe §3.3）。
 *
 * @module @vessel-agent/desktop/main/engine
 */

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { app } from 'electron';
import { type EngineConfig, loadEngineConfig } from './engine-config';
// N1 判活单源镜像叶（L1-N5：bootTime 防线，防漂移闸注记见叶模块）。
import { isLiveOwnedRecord } from './engine-identity';

/** 状态机（probe §3.2）：adopted = 健康但非壳 spawn（只连接不拥有）。 */
export type EnginePhase = 'absent' | 'starting' | 'running' | 'adopted' | 'stopping' | 'error';

export interface EngineState {
  phase: EnginePhase;
  /** 健康态的连接 origin（http://127.0.0.1:port）；非健康态为空串。 */
  gatewayUrl: string;
  dataDir: string;
  port: number;
  configPath: string;
  pid?: number;
  version?: string;
  error?: string;
  /** 最近一次 start/stop 子进程输出尾 + 崩溃/重启留痕（内存投影，不落盘）。 */
  logTail: string;
  /** 引擎日志路径（gateway.log 既有，引擎页「查看日志」入口）。 */
  logPath: string;
  sidecarAvailable: boolean;
  /** 本次壳会话崩溃重启计数。 */
  restartCount: number;
}

/** 'ready' 事件载荷：token 只经此主进程内通道，不进 EngineState/IPC。 */
export interface EngineReady {
  gatewayUrl: string;
  token: string;
}

/** sidecar 布局（scripts/sidecar.ts 产物）：bun 可执行 + vessel-agent npm 安装树。 */
export interface SidecarPaths {
  bunPath: string;
  cliPath: string;
  /** vessel-agent 包根（spawn cwd；无 vessel.yaml，避免项目层配置拾取）。 */
  root: string;
}

export function resolveSidecar(): SidecarPaths | null {
  const base = app.isPackaged
    ? join(process.resourcesPath, 'sidecar')
    : join(app.getAppPath(), 'sidecar');
  const bunPath = join(base, process.platform === 'win32' ? 'bun.exe' : 'bun');
  // engine/ 嵌套层：electron-builder 硬排 copy 源根级 node_modules（首件实证）。
  const root = join(base, 'engine', 'node_modules', 'vessel-agent');
  const cliPath = join(root, 'src', 'cli.ts');
  if (!existsSync(bunPath) || !existsSync(cliPath)) return null;
  return { bunPath, cliPath, root };
}

// ── 检测（collectGatewayState 语义的 Node 只读镜像，单 default 实例）──

interface PidRecord {
  pid: number;
  startedAt: number;
  host: string;
  port: number;
  version: string;
}

type ProbeState = 'running' | 'absent' | 'stale' | 'starting' | 'foreign-host' | 'unknown';

interface EngineProbe {
  state: ProbeState;
  record?: PidRecord;
  reason?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** parseGatewayPid 镜像（pid.ts:114-137 必需字段子集）。 */
function parsePidRecord(raw: unknown): PidRecord | null {
  if (!isRecord(raw)) return null;
  const { pid, started_at, host, port, version } = raw;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null;
  if (typeof started_at !== 'string' || Number.isNaN(Date.parse(started_at))) return null;
  if (typeof host !== 'string' || host.trim() === '') return null;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (typeof version !== 'string' || version === '') return null;
  return { pid, startedAt: Date.parse(started_at), host, port, version };
}

/** sameHostName 镜像（pid.ts:580-582：win32 大小写不敏感）。 */
function sameHostName(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function readJsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    // benign: 状态文件缺失/损坏是探测输入（absent/stale/unknown 分流），不是吞错——
    // 分流结果在 EngineProbe.reason 留痕，与 collectGatewayState corrupt 分支同语义。
    return undefined;
  }
}

const HEALTH_TIMEOUT_MS = 2_000;
const STARTING_GRACE_MS = 60_000;

/** 平台 /health 角色探针（GET 回环免 token；pid.ts:336-344 同口径）。 */
async function probePlatformHealth(port: number): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: controller.signal });
    if (!response.ok) return false;
    const body: unknown = await response.json();
    return isRecord(body) && body.status === 'ok' && body.role === 'platform';
  } catch {
    // benign: 探针失败 = 不可达（探测语义本身），分流由调用方判定。
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 单 default 实例状态探测（collectGatewayState 主分支镜像）：
 * lock host 分流 → pid record 判活 + health → 无 record 时 lock/health 兜底。
 * 端口占用分流（probe §9.6）：自家引擎健康 ⇒ running（adopt）；lock 异 host ⇒
 * foreign-host；无 record 但端口有平台应答 ⇒ unknown（fail-closed 不 spawn）；
 * 全无 ⇒ absent（spawn；陌生进程占端口时 start 接缝如实失败）。
 */
export async function probeEngine(config: EngineConfig): Promise<EngineProbe> {
  const lockRaw = readJsonFile(join(config.dataDir, 'platform-default.lock'));
  const lock = isRecord(lockRaw) ? lockRaw : undefined;
  const lockHost = typeof lock?.host === 'string' ? lock.host : undefined;
  if (lockHost !== undefined && !sameHostName(lockHost, hostname())) {
    return { state: 'foreign-host', reason: `lock-host-mismatch (${lockHost})` };
  }

  const record = parsePidRecord(readJsonFile(join(config.dataDir, 'platform.pid')));
  if (record !== null) {
    // N1 单源派生（L1-N5）：pid 存活 + bootTime 防线（pre-boot stale 不判活）。
    if (!isLiveOwnedRecord({ pid: record.pid, started_at: record.startedAt })) {
      return { state: 'stale', record, reason: 'pid-dead-or-pre-boot' };
    }
    const healthy = await probePlatformHealth(record.port);
    if (healthy) return { state: 'running', record };
    const age = Date.now() - record.startedAt;
    if (age >= 0 && age <= STARTING_GRACE_MS) {
      return { state: 'starting', record, reason: 'health-not-ready' };
    }
    return { state: 'unknown', record, reason: 'alive-but-unhealthy' };
  }

  // 无 pid record：lock 判活兜底（collectGatewayState no-pid-record 分支镜像）。
  const lockPid = typeof lock?.pid === 'number' && Number.isInteger(lock.pid) ? lock.pid : 0;
  const lockStarted = typeof lock?.started_at === 'number' ? lock.started_at : 0;
  if (lockPid > 0) {
    // N1 单源派生（L1-N5）：lock 判活同带 bootTime 防线（started 缺失=0 ⇒
    // pre-boot ⇒ stale，判据只收紧不放松）。
    if (!isLiveOwnedRecord({ pid: lockPid, started_at: lockStarted })) {
      return { state: 'stale', reason: 'lock-pid-dead-or-pre-boot' };
    }
    const age = Date.now() - lockStarted;
    if (age >= 0 && age <= STARTING_GRACE_MS) {
      return { state: 'starting', reason: 'no-pid-record' };
    }
    return { state: 'unknown', reason: 'no-pid-record-degraded' };
  }

  // 无 record 无 lock：端口有平台应答 ⇒ 状态不可判（fail-closed，不 spawn 防双跑）。
  if (await probePlatformHealth(config.port)) {
    return { state: 'unknown', reason: 'port-occupied-no-state' };
  }
  return { state: 'absent' };
}

// ── env 卫生（L-067）+ 子进程输出尾 ──

/**
 * 子进程 env：剥离壳继承的全部 VESSEL_*（防编排进程 env 污染 config 责任链），
 * 显式注入 dataDir（CLI 级标记伴生，cli.ts:376-378 镜像）+ config 路径（存在时）。
 */
export function engineChildEnv(config: EngineConfig): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('VESSEL_')) continue;
    env[key] = value;
  }
  env.VESSEL_DATA_DIR = config.dataDir;
  env.VESSEL_DATA_DIR_CLI = '1';
  if (config.configExists) env.VESSEL_USER_CONFIG = config.configPath;
  return env;
}

const OUTPUT_TAIL_BYTES = 8_000;

/** 子进程输出收集（内存环形尾；引擎页日志面投影，不落盘）。 */
class OutputTail {
  private buffer = '';
  append(chunk: Buffer | string): void {
    this.buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (this.buffer.length > OUTPUT_TAIL_BYTES) {
      this.buffer = this.buffer.slice(-OUTPUT_TAIL_BYTES);
    }
  }
  text(): string {
    return this.buffer.trimEnd();
  }
}

// ── EngineSupervisor（生命周期编排：检测/adopt/spawn/健康/崩溃重启/退出清理）──

const RESTART_BASE_MS = 2_000;
const RESTART_MAX_MS = 30_000;
const DEFAULT_PROBE_INTERVAL_MS = 5_000;
const DEFAULT_QUIT_DRAIN_BUDGET_MS = 30_000;
const DEFAULT_START_GUARD_MS = 120_000;
/** 连续探测失败容忍（单次抖动不触发崩溃动作）。 */
const FAILURE_TOLERANCE = 2;

export interface EngineSupervisorOptions {
  probeIntervalMs?: number;
  quitDrainBudgetMs?: number;
  startGuardMs?: number;
}

interface CliResult {
  /** 退出码；null = 被 guard 杀/未退出。 */
  code: number | null;
  timedOut: boolean;
  spawnError?: string;
  output: string;
}

export interface QuitReport {
  action: 'none' | 'stopped' | 'drain-continuing' | 'failed';
  message: string;
}

export class EngineSupervisor extends EventEmitter {
  private config: EngineConfig | undefined;
  private phase: EnginePhase = 'absent';
  private error: string | undefined;
  private record: PidRecord | undefined;
  private readonly tail = new OutputTail();
  private restartCount = 0;
  private restartDelay = RESTART_BASE_MS;
  private healthFailures = 0;
  private probeTimer: NodeJS.Timeout | undefined;
  private restartTimer: NodeJS.Timeout | undefined;
  private inFlight: Promise<void> | undefined;
  /** start/stop 子进程在途（probeTick 不干预在途操作）。 */
  private busy = false;
  private disposed = false;
  private readonly probeIntervalMs: number;
  private readonly quitDrainBudgetMs: number;
  private readonly startGuardMs: number;

  constructor(options: EngineSupervisorOptions = {}) {
    super();
    this.probeIntervalMs = options.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS;
    this.quitDrainBudgetMs = options.quitDrainBudgetMs ?? DEFAULT_QUIT_DRAIN_BUDGET_MS;
    this.startGuardMs = options.startGuardMs ?? DEFAULT_START_GUARD_MS;
  }

  getState(): EngineState {
    const config = this.config;
    const healthy = this.phase === 'running' || this.phase === 'adopted';
    const port = this.record?.port ?? config?.port ?? 0;
    return {
      phase: this.phase,
      gatewayUrl: healthy ? `http://127.0.0.1:${port}` : '',
      dataDir: config?.dataDir ?? '',
      port,
      configPath: config?.configPath ?? '',
      ...(this.record !== undefined ? { pid: this.record.pid, version: this.record.version } : {}),
      ...(this.error !== undefined ? { error: this.error } : {}),
      logTail: this.tail.text(),
      logPath: config !== undefined ? join(config.dataDir, 'logs', 'gateway.log') : '',
      sidecarAvailable: resolveSidecar() !== null,
      restartCount: this.restartCount,
    };
  }

  /** 首启入口（app ready 后）：读配置 → 探测 → adopt/spawn 分流。 */
  bootstrap(): void {
    try {
      this.config = loadEngineConfig();
    } catch (error) {
      this.setPhase(
        'error',
        `config 读取失败：${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    this.probeTimer = setInterval(() => void this.probeTick(), this.probeIntervalMs);
    void this.dispatchProbe();
  }

  /** 变更类 IPC：启动引擎（幂等——健康态 no-op，adopt 不重复 spawn）。 */
  async start(): Promise<{ ok: boolean; error?: string }> {
    if (this.disposed) return { ok: false, error: 'supervisor disposed' };
    if (this.phase === 'running' || this.phase === 'adopted') return { ok: true };
    if (this.phase === 'starting' || this.phase === 'stopping') {
      return { ok: false, error: `引擎操作进行中（${this.phase}）` };
    }
    if (this.config === undefined) {
      try {
        this.config = loadEngineConfig();
      } catch (error) {
        const message = `config 读取失败：${error instanceof Error ? error.message : String(error)}`;
        this.setPhase('error', message);
        return { ok: false, error: message };
      }
    }
    this.restartDelay = RESTART_BASE_MS;
    await this.doStart();
    const phase = this.getState().phase;
    return phase === 'running' || phase === 'adopted'
      ? { ok: true }
      : { ok: false, error: this.error ?? 'start failed' };
  }

  /** 变更类 IPC：重试（splash 错误态入口）——重新探测分流（adopt/spawn/error）。 */
  async retry(): Promise<{ ok: boolean; error?: string }> {
    if (this.disposed) return { ok: false, error: 'supervisor disposed' };
    if (this.phase === 'running' || this.phase === 'adopted') return { ok: true };
    if (this.busy) return { ok: false, error: '引擎操作进行中' };
    if (this.config === undefined) {
      try {
        this.config = loadEngineConfig();
      } catch (error) {
        const message = `config 读取失败：${error instanceof Error ? error.message : String(error)}`;
        this.setPhase('error', message);
        return { ok: false, error: message };
      }
    }
    this.restartDelay = RESTART_BASE_MS;
    await this.dispatchProbe();
    const phase = this.getState().phase;
    return phase === 'running' || phase === 'adopted' || phase === 'starting'
      ? { ok: true }
      : { ok: false, error: this.error ?? 'retry failed' };
  }

  /** 变更类 IPC：停止引擎（只停壳 spawn 的；adopt 默认不停，K3）。 */
  async stop(): Promise<{ ok: boolean; error?: string }> {
    if (this.phase === 'adopted') {
      return { ok: false, error: 'adopt 引擎非壳 spawn（谁 spawn 谁负责，K3）；请用 CLI 管理' };
    }
    if (this.phase !== 'running') return { ok: true };
    await this.doStop();
    return this.getState().phase === 'absent'
      ? { ok: true }
      : { ok: false, error: this.error ?? 'stop failed' };
  }

  /** 变更类 IPC：重启引擎（stop→start；adopt 拒绝——不能停他人引擎）。 */
  async restart(): Promise<{ ok: boolean; error?: string }> {
    if (this.phase === 'adopted') {
      return { ok: false, error: 'adopt 引擎非壳 spawn（谁 spawn 谁负责，K3）；请用 CLI 管理' };
    }
    if (this.phase === 'running') {
      await this.doStop();
      if (this.getState().phase !== 'absent') {
        return { ok: false, error: this.error ?? 'stop failed' };
      }
    }
    return this.start();
  }

  /**
   * 退出清理（before-quit 消费，L-053）：壳 spawn 的引擎 ⇒ `vessel stop` drain
   * 预算内等待；到点如实报告 drain-continuing（stop CLI detach stdio，壳退出后
   * 继续自主 drain + 清理）。adopt/absent ⇒ 不动。
   */
  async prepareQuit(): Promise<QuitReport> {
    if (this.probeTimer !== undefined) clearInterval(this.probeTimer);
    this.probeTimer = undefined;
    if (this.restartTimer !== undefined) clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    // 在途 start/stop 先收口（start 在途时退出会留孤儿 daemon，必须等它落地）。
    if (this.inFlight !== undefined) await this.inFlight;
    if (this.phase === 'adopted') {
      return { action: 'none', message: 'adopt 引擎不停（谁 spawn 谁负责，K3）' };
    }
    if (this.phase === 'stopping') {
      return {
        action: 'drain-continuing',
        message: '引擎 drain 进行中（L-053 服务端自治）：壳先行退出，drain 自主完成',
      };
    }
    if (this.phase !== 'running') {
      return { action: 'none', message: '' };
    }
    const result = await this.runCli(['stop', '--yes'], this.quitDrainBudgetMs, {
      detachStdio: true,
    });
    if (result.timedOut) {
      return {
        action: 'drain-continuing',
        message: `drain 预算（${Math.round(this.quitDrainBudgetMs / 1000)}s）到点：引擎继续自主 drain（L-053），壳先行退出`,
      };
    }
    if (result.code === 0) {
      this.record = undefined;
      this.setPhase('absent');
      return { action: 'stopped', message: '引擎已优雅停止（drain 完成）' };
    }
    return {
      action: 'failed',
      message: `引擎停止失败（exit ${result.code ?? 'null'}）：${result.spawnError ?? result.output.slice(-500)}`,
    };
  }

  dispose(): void {
    this.disposed = true;
    if (this.probeTimer !== undefined) clearInterval(this.probeTimer);
    if (this.restartTimer !== undefined) clearTimeout(this.restartTimer);
  }

  /** 退出被用户取消后恢复健康监控（prepareQuit 清了定时器但未 dispose）。 */
  resume(): void {
    if (this.disposed || this.config === undefined) return;
    if (this.probeTimer === undefined) {
      this.probeTimer = setInterval(() => void this.probeTick(), this.probeIntervalMs);
    }
  }

  // ── 内部 ──

  private setPhase(phase: EnginePhase, error?: string): void {
    this.phase = phase;
    this.error = error;
    this.emit('state', this.getState());
  }

  private emitReady(): void {
    const config = this.config;
    if (config === undefined) return;
    const port = this.record?.port ?? config.port;
    this.emit('ready', { gatewayUrl: `http://127.0.0.1:${port}`, token: config.token });
  }

  /** 探测分流（首启/手动 start 共用）：running⇒adopt；absent/stale⇒spawn；其余⇒error。 */
  private async dispatchProbe(): Promise<void> {
    const config = this.config;
    if (config === undefined || this.disposed) return;
    const probe = await probeEngine(config);
    if (this.disposed) return;
    switch (probe.state) {
      case 'running':
        this.record = probe.record;
        this.healthFailures = 0;
        this.restartDelay = RESTART_BASE_MS;
        this.setPhase('adopted');
        this.emitReady();
        return;
      case 'absent':
      case 'stale':
        await this.doStart();
        return;
      case 'starting':
        // 引擎正在启动（他方 spawn/上次残留）⇒ 不重复 spawn；probeTick 接管等就绪。
        this.record = probe.record;
        this.setPhase('starting');
        return;
      case 'foreign-host':
        this.setPhase(
          'error',
          `端口/锁属于另一主机（${probe.reason ?? ''}）：不触碰，请手动连接或检查舰队`,
        );
        return;
      default:
        this.setPhase(
          'error',
          `引擎状态不可判（${probe.reason ?? 'unknown'}）：fail-closed 不 spawn，请检查端口占用或手动连接`,
        );
        return;
    }
  }

  /** spawn sidecar `vessel start`（幂等四拍在 CLI 接缝内）→ 探针确认 → running。 */
  private doStart(): Promise<void> {
    const run = async (): Promise<void> => {
      const config = this.config;
      if (config === undefined || this.disposed) return;
      const sidecar = resolveSidecar();
      if (sidecar === null) {
        this.setPhase(
          'error',
          'sidecar 缺失：安装包未捆绑引擎运行时（开发态先跑 bun run scripts/sidecar.ts）',
        );
        return;
      }
      this.busy = true;
      this.setPhase('starting');
      try {
        const result = await this.runCli(['start'], this.startGuardMs, { killOnGuard: true });
        if (this.disposed) return;
        this.tail.append(result.output);
        if (result.timedOut) {
          // guard 到点杀 start CLI ≠ 引擎未起（daemon 已 detach）——探针如实复核。
          const probe = await probeEngine(config);
          if (probe.state === 'running') {
            this.record = probe.record;
            this.setPhase('running', 'start 超时但探针确认引擎已就绪');
            this.emitReady();
            return;
          }
          this.setPhase('error', `start 超时（${this.startGuardMs}ms）且探针未确认就绪`);
          return;
        }
        if (result.spawnError !== undefined) {
          this.setPhase('error', `sidecar spawn 失败：${result.spawnError}`);
          return;
        }
        if (result.code !== 0) {
          this.setPhase('error', `vessel start 失败（exit ${result.code ?? 'null'}），日志尾见下`);
          return;
        }
        const probe = await probeEngine(config);
        if (probe.state === 'running') {
          this.record = probe.record;
          this.healthFailures = 0;
          this.restartDelay = RESTART_BASE_MS;
          this.setPhase('running');
          this.emitReady();
          return;
        }
        // start 接缝 exit 0 但探针未确认（竞态/降级）⇒ 如实报告，不假装就绪。
        this.setPhase(
          'error',
          `start 返回 0 但探针未确认（${probe.state}：${probe.reason ?? ''}）`,
        );
      } finally {
        this.busy = false;
      }
    };
    this.inFlight = run();
    return this.inFlight;
  }

  /** spawn sidecar `vessel stop --yes`（drain 服务端自治）→ absent。 */
  private doStop(): Promise<void> {
    const run = async (): Promise<void> => {
      if (this.disposed) return;
      this.busy = true;
      this.setPhase('stopping');
      try {
        // guard 到点不杀 stop CLI（L-053：drain 服务端自治）；probeTick 对账收口。
        const result = await this.runCli(['stop', '--yes'], this.quitDrainBudgetMs, {});
        if (this.disposed) return;
        this.tail.append(result.output);
        if (result.timedOut) {
          this.setPhase(
            'stopping',
            `drain 预算（${Math.round(this.quitDrainBudgetMs / 1000)}s）到点：引擎继续自主 drain（L-053），就绪后自动收口`,
          );
          return;
        }
        if (result.code === 0) {
          this.record = undefined;
          this.healthFailures = 0;
          this.setPhase('absent');
          return;
        }
        this.setPhase(
          'error',
          `vessel stop 失败（exit ${result.code ?? 'null'}）：${result.spawnError ?? ''}`,
        );
      } finally {
        this.busy = false;
      }
    };
    this.inFlight = run();
    return this.inFlight;
  }

  /** 健康监控（只监督平台进程；node 级崩溃归平台 node-supervisor，不越层）。 */
  private async probeTick(): Promise<void> {
    if (this.disposed || this.busy || this.config === undefined) return;
    const phase = this.phase;
    if (
      phase !== 'running' &&
      phase !== 'adopted' &&
      phase !== 'starting' &&
      phase !== 'stopping'
    ) {
      return;
    }
    const probe = await probeEngine(this.config);
    if (this.disposed || this.busy || this.phase !== phase) return;
    if (phase === 'stopping') {
      // stop drain 对账：引擎消失 ⇒ 收口 absent；仍在 ⇒ 继续等（drain 不限时，用户裁定 #5）。
      if (probe.state === 'absent' || probe.state === 'stale') {
        this.record = undefined;
        this.healthFailures = 0;
        this.setPhase('absent');
      }
      return;
    }
    if (phase === 'starting') {
      // 他方引擎启动中（dispatchProbe 分流）：就绪 ⇒ adopt；消失 ⇒ 重新分流。
      if (probe.state === 'running') {
        this.record = probe.record;
        this.healthFailures = 0;
        this.setPhase('adopted');
        this.emitReady();
      } else if (probe.state === 'absent' || probe.state === 'stale') {
        void this.dispatchProbe();
      } else if (probe.state === 'foreign-host' || probe.state === 'unknown') {
        this.setPhase('error', `引擎启动异常（${probe.state}：${probe.reason ?? ''}）`);
      }
      return;
    }
    if (probe.state === 'running') {
      this.healthFailures = 0;
      this.restartDelay = RESTART_BASE_MS;
      if (probe.record !== undefined && this.record?.pid !== probe.record.pid) {
        this.record = probe.record;
        this.emit('state', this.getState());
      }
      return;
    }
    if (probe.state === 'starting') {
      this.healthFailures = 0;
      return;
    }
    this.healthFailures += 1;
    if (this.healthFailures < FAILURE_TOLERANCE) return;
    if (this.phase === 'adopted') {
      // 谁 spawn 谁负责：adopt 引擎崩溃/异常壳不自动重启，如实投影。
      this.setPhase(
        'error',
        `adopt 引擎不可达（${probe.state}：${probe.reason ?? ''}）；壳不自动重启（K3）`,
      );
      return;
    }
    if (probe.state === 'stale' || probe.state === 'absent') {
      this.restartCount += 1;
      this.tail.append(
        `\n[desktop] 引擎崩溃（${probe.reason ?? probe.state}），${Math.round(this.restartDelay / 1000)}s 后第 ${this.restartCount} 次重启`,
      );
      this.scheduleRestart();
      return;
    }
    // alive-but-unhealthy / foreign-host：start 接缝会拒绝（already_running），
    // 不盲目重跑；如实投影 error，用户可经引擎页重启（stop→start）。
    this.setPhase(
      'error',
      `引擎异常（${probe.state}：${probe.reason ?? ''}）；自动重启不适用，请手动重启或检查日志`,
    );
  }

  /** 崩溃重启退避 2s→30s（镜像 ShellGateway 重连节奏）。 */
  private scheduleRestart(): void {
    if (this.disposed || this.restartTimer !== undefined) return;
    const delay = this.restartDelay;
    this.restartDelay = Math.min(this.restartDelay * 2, RESTART_MAX_MS);
    this.setPhase(
      'starting',
      `崩溃重启中（第 ${this.restartCount} 次，退避 ${Math.round(delay / 1000)}s）`,
    );
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      if (this.disposed) return;
      void this.doStart();
    }, delay);
  }

  /**
   * sidecar CLI 子进程（唯一复用形态）。detachStdio=true（quit stop 用）：
   * stdio ignore ⇒ 壳退出后子进程不受管道破裂影响，继续自主 drain（L-053）。
   * killOnGuard=true（start 用）：guard 到点杀 CLI 后探针复核；stop 不杀
   * （drain 服务端自治，杀 CLI ≠ 取消 drain）。
   */
  private runCli(
    args: string[],
    guardMs: number,
    opts: { detachStdio?: boolean; killOnGuard?: boolean },
  ): Promise<CliResult> {
    const config = this.config;
    const sidecar = resolveSidecar();
    if (config === undefined || sidecar === null) {
      return Promise.resolve({
        code: null,
        timedOut: false,
        spawnError: 'sidecar missing',
        output: '',
      });
    }
    const detachStdio = opts.detachStdio === true;
    return new Promise<CliResult>((resolve) => {
      const tail = new OutputTail();
      let timedOut = false;
      let settled = false;
      const child = spawn(sidecar.bunPath, [sidecar.cliPath, ...args], {
        cwd: sidecar.root,
        env: engineChildEnv(config),
        stdio: detachStdio ? 'ignore' : ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const finish = (result: CliResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(guard);
        resolve(result);
      };
      const guard = setTimeout(() => {
        timedOut = true;
        if (opts.killOnGuard === true) child.kill();
        finish({ code: null, timedOut: true, output: tail.text() });
      }, guardMs);
      if (!detachStdio) {
        child.stdout?.on('data', (chunk: Buffer) => tail.append(chunk));
        child.stderr?.on('data', (chunk: Buffer) => tail.append(chunk));
      }
      child.on('error', (error) => {
        finish({ code: null, timedOut, spawnError: error.message, output: tail.text() });
      });
      child.on('exit', (code) => {
        finish({ code, timedOut, output: tail.text() });
      });
    });
  }
}
