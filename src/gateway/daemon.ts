/**
 * Gateway daemon 启动（0.12 DECISION-023 §2.1）。
 *
 * 父进程用 `Bun.spawn` 分离一个 `vessel gateway start` 前台子进程：
 * - stdio 追加到 `<dataDir>/logs/gateway.log`（0600）；
 * - 子进程自己写 `<dataDir>/gateway.pid`（实际端口）；
 * - 父进程只轮询 PID 文件，成功即退出；超时/子进程退出返回失败并 tail 日志。
 *
 * @module vessel/gateway/daemon
 */

import { type FileHandle, mkdir, open, readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { sanitizeToolOutputEnv } from '../runtime/tool-output-env';
import {
  type CommandRunner,
  cleanupGatewayStateEntry,
  collectGatewayState,
  GATEWAY_DAEMON_ENV,
  type GatewayPidRecord,
  type GatewayStateKind,
  type GatewayStateSnapshot,
  gatewayPidPath,
  isLiveOwnedRecord,
  normalizeGatewayInstance,
  readGatewayPidRecord,
} from './pid';

/** daemon 启动选项 */
export interface StartDaemonOptions {
  dataDir: string;
  /** 实例名；缺省 default（0.14） */
  instance?: string;
  /** `--log`；缺省 `<dataDir>/logs/gateway.log`（命名实例 gateway-<instance>.log） */
  logPath?: string;
  port?: number;
  host?: string;
  /** 等待子进程写 pid 的上限；缺省 15000ms */
  waitMs?: number;
  /** 测试注入 */
  spawn?: typeof Bun.spawn;
  sleep?: (ms: number) => Promise<void>;
  entryPath?: string;
  execPath?: string;
  /** 重复启动检查（缺省 true） */
  checkDuplicate?: boolean;
  /**
   * 0.49 G1：前台子命令族。`gateway`（缺省）或 `node`；两者复用同一
   * PID/实例锁形状，`node` 只启动 Node API 监听。
   */
  command?: 'gateway' | 'node';
  /** 0.49 G3a：`node start --config <path>` 透传给分离子进程。 */
  configPath?: string;
  /**
   * 0.49 G3b：等待哪一族 PID 文件。缺省按命令推断：`node` → node；
   * `gateway` → platform（`VESSEL_LEGACY_SERVE=1` 时仍为 node）。
   */
  stateKind?: GatewayStateKind;
  platform?: NodeJS.Platform;
  runCommand?: CommandRunner;
  /** 调用方已收集的状态快照；缺省自行 collect。 */
  state?: GatewayStateSnapshot;
}

export type StartDaemonResult =
  | { ok: true; record: GatewayPidRecord; logPath: string; unconfirmed?: true }
  | {
      ok: false;
      error: 'already_running' | 'state_unknown' | 'spawn_failed' | 'timeout' | 'exited';
      message: string;
      logPath: string;
      pid?: number;
      runningPid?: number;
    };

/** 默认日志路径：default → gateway.log；命名 → gateway-<instance>.log */
export function gatewayLogPath(dataDir: string, instance?: string): string {
  const name = instance === undefined || instance === '' ? 'default' : instance;
  return path.join(dataDir, 'logs', name === 'default' ? 'gateway.log' : `gateway-${name}.log`);
}

const DEFAULT_WAIT_MS = 15_000;
const POLL_MS = 100;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 启动失败/超时时的子进程回滚（0.49 G3b）。平台进程若被硬终止（Windows 无
 * POSIX 信号），已 spawn 的 node 子进程会留在 runtime manifest 里；由父进程
 * 复核 manifest 后清理，避免孤儿。动态 import 避免 daemon ↔ supervisor 静态环。
 *
 * 0.55：只清理**本次启动之后** spawn 的条目（`startedSince`）。node/hub 与平台
 * 不再共命运——上一代就活着、本次 adopt 回来的进程不能因为这次启动失败被误杀。
 */
async function rollbackSpawnedChildren(
  dataDir: string,
  instance: string | undefined,
  stateKind: GatewayStateKind,
  startedSince: number,
): Promise<void> {
  if (stateKind !== 'platform') return;
  try {
    const { stopSpawnedChildren } = await import('./node-supervisor');
    await stopSpawnedChildren({
      gatewayDataDir: dataDir,
      ...(instance !== undefined ? { instance } : {}),
      startedSince,
    });
  } catch {
    // 回滚尽力而为；不覆盖原始启动失败原因。
  }
}

/** 读日志尾部（缺省最后 4KB / 10 行），用于失败提示 */
export async function tailLog(logPath: string, maxLines = 10): Promise<string> {
  try {
    const raw = await readFile(logPath, 'utf8');
    const lines = raw.slice(-4000).split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    return lines.slice(-maxLines).join('\n');
  } catch {
    return '';
  }
}

/**
 * 构造前台子进程 argv（保留 port/host）。
 * 用户裁定 #1（start 即退）：`gateway start` 缺省 detach，daemon 子进程必须
 * 显式 `--foreground` 才留在前台管线（否则子进程会再 spawn 一层 daemon）。
 * `node start` 缺省仍是前台，不需要该旗标。
 */
export function buildDaemonArgv(options: {
  execPath: string;
  entryPath: string;
  instance?: string;
  port?: number;
  host?: string;
  command?: 'gateway' | 'node';
  /** 0.49 G3a：仅 `node start` 接受 `--config`。 */
  configPath?: string;
}): string[] {
  return [
    options.execPath,
    options.entryPath,
    options.command ?? 'gateway',
    'start',
    ...((options.command ?? 'gateway') === 'gateway' ? ['--foreground'] : []),
    // `node start` 只支持 `[--daemon] [--config]`；实例固定为 default（共享同一 PID/锁）。
    ...(options.instance !== undefined && (options.command ?? 'gateway') === 'gateway'
      ? ['--instance', options.instance]
      : []),
    ...(options.port !== undefined ? ['--port', String(options.port)] : []),
    ...(options.host !== undefined ? ['--host', options.host] : []),
    ...(options.configPath !== undefined && (options.command ?? 'gateway') === 'node'
      ? ['--config', options.configPath]
      : []),
  ];
}

/** 启动分离的 gateway 子进程并等待 PID 文件出现 */
export async function startGatewayDaemon(options: StartDaemonOptions): Promise<StartDaemonResult> {
  const instance = options.instance;
  const normalizedInstance = normalizeGatewayInstance(instance);
  const logPath = options.logPath ?? gatewayLogPath(options.dataDir, instance);
  const stateKind: GatewayStateKind =
    options.stateKind ??
    ((options.command ?? 'gateway') === 'node' || process.env.VESSEL_LEGACY_SERVE === '1'
      ? 'node'
      : 'platform');

  if (options.checkDuplicate !== false) {
    // 消费统一状态视图：running/degraded/starting 拒绝且不删；stale 条件清理；
    // unknown/foreign-host 拒绝且不删。
    const state =
      options.state ?? (await collectGatewayState(options.dataDir, { kind: stateKind }));
    const entry = state.entries.find((item) => item.instance === normalizedInstance);
    if (entry !== undefined) {
      const pid = entry.record?.pid ?? entry.lock?.pid;
      if (entry.state === 'running' || entry.state === 'degraded' || entry.state === 'starting') {
        return {
          ok: false,
          error: 'already_running',
          message: `gateway is already running (pid ${pid ?? 0})`,
          logPath,
          ...(pid !== undefined ? { runningPid: pid } : {}),
        };
      }
      if (entry.state === 'unknown' || entry.state === 'foreign-host') {
        return {
          ok: false,
          error: 'state_unknown',
          message:
            entry.state === 'unknown'
              ? 'gateway state could not be confirmed; no files were deleted'
              : `gateway lock belongs to another host (${entry.lock?.host ?? 'unknown'}); no files were deleted`,
          logPath,
        };
      }
      if (entry.state === 'stale') {
        // benign: stale 状态清理尽力而为——残留由下次对账/retention 兜底。
        await cleanupGatewayStateEntry(options.dataDir, entry).catch(() => undefined);
      }
    }
  }

  await mkdir(path.dirname(logPath), { recursive: true, mode: 0o700 });
  let handle: FileHandle;
  try {
    handle = await open(logPath, 'a', 0o600);
  } catch (error) {
    return {
      ok: false,
      error: 'spawn_failed',
      message: `failed to open log ${logPath}: ${error instanceof Error ? error.message : String(error)}`,
      logPath,
    };
  }

  const execPath = options.execPath ?? process.execPath;
  const entryPath = options.entryPath ?? process.argv[1];
  if (!entryPath) {
    // benign: 提前返回路径关闭日志句柄，失败不掩盖 spawn_failed 结果。
    await handle.close().catch(() => undefined);
    return {
      ok: false,
      error: 'spawn_failed',
      message: 'cannot resolve the vessel entry script (process.argv[1] is empty)',
      logPath,
    };
  }

  const argv = buildDaemonArgv({
    execPath,
    entryPath,
    ...(options.instance !== undefined ? { instance: options.instance } : {}),
    ...(options.port !== undefined ? { port: options.port } : {}),
    ...(options.host !== undefined ? { host: options.host } : {}),
    ...(options.command !== undefined ? { command: options.command } : {}),
    ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
  });
  const spawn = options.spawn ?? Bun.spawn;
  const sleep = options.sleep ?? defaultSleep;

  // 0.55：记下本次启动的时刻；失败回滚只清理这之后 spawn 的子进程。
  const spawnedSince = Date.now();
  // T2b：env 卫生 —— daemon 父进程 env 可能带异舰队的工具输出根（启动链继承：
  // 生产 shell → gateway daemon）。按本子进程解析出的 dataDir 重写为派生值，
  // gateway/node 子进程初始 env 即无生产残留（子侧 bootstrap/前台入口同语义兜底）。
  const daemonEnv: Record<string, string | undefined> = {
    ...process.env,
    [GATEWAY_DAEMON_ENV]: '1',
  };
  sanitizeToolOutputEnv(daemonEnv, options.dataDir);
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(argv, {
      stdin: 'ignore',
      stdout: handle.fd,
      stderr: handle.fd,
      detached: true,
      // Windows：detached 会给子进程建可见控制台窗（抢焦点，daemon 长驻⇒窗口
      // 持续打断用户）；windowsHide 抑制之。仅影响窗口可见性，不改 detached/stdio 语义。
      windowsHide: true,
      // 子进程 argv 与前台 start 相同，只靠这个标记让它在 pid record 里记
      // `daemon: true`（`gateway restart` 缺省据此保持后台模式）。
      env: daemonEnv,
    });
  } catch (error) {
    // benign: spawn 失败关闭日志句柄，失败不掩盖 spawn_failed 结果。
    await handle.close().catch(() => undefined);
    return {
      ok: false,
      error: 'spawn_failed',
      message: error instanceof Error ? error.message : String(error),
      logPath,
    };
  }
  child.unref?.();

  const deadline = Date.now() + (options.waitMs ?? DEFAULT_WAIT_MS);
  while (Date.now() < deadline) {
    const record = await readGatewayPidRecord(options.dataDir, instance, stateKind);
    // N1 残留收敛（q-pid-residual-converge）：就绪确认接受的 record 被下游当活监听地址消费
    // =ownership 判活，派生身份核单源；pid 等值锁（本次 spawn 的 child）保留。
    // 边缘：PID 复用恰撞未清理的 pre-boot stale record 时，不得拿旧地址当就绪回执。
    if (record && record.pid === child.pid && isLiveOwnedRecord(record)) {
      // benign: 确认启动后关闭日志句柄，失败不掩盖成功结果。
      await handle.close().catch(() => undefined);
      return { ok: true, record, logPath };
    }
    if (child.exitCode !== null) {
      // benign: 子进程退出路径关闭日志句柄，失败不掩盖失败结果。
      await handle.close().catch(() => undefined);
      await rollbackSpawnedChildren(options.dataDir, instance, stateKind, spawnedSince);
      const tail = await tailLog(logPath);
      return {
        ok: false,
        error: 'exited',
        message: `gateway exited during startup (code ${child.exitCode})${tail ? `\n${tail}` : ''}`,
        logPath,
        pid: child.pid,
      };
    }
    await sleep(POLL_MS);
  }

  try {
    child.kill();
  } catch {
    // 已经退出
  }
  // benign: 超时路径关闭日志句柄，失败不掩盖对账结果。
  await handle.close().catch(() => undefined);

  // 超时后对账：PID 文件已出现且进程仍活 → 视为已启动但未确认，留给用户查看。
  const raced = await readGatewayPidRecord(options.dataDir, instance, stateKind);
  // N1 残留收敛：超时对账同上——接受的 record 同样是活地址回执，派生身份核单源。
  if (raced !== null && raced.pid === child.pid && isLiveOwnedRecord(raced)) {
    return { ok: true, record: raced, logPath, unconfirmed: true };
  }

  await rollbackSpawnedChildren(options.dataDir, instance, stateKind, spawnedSince);
  const tail = await tailLog(logPath);
  return {
    ok: false,
    error: 'timeout',
    message:
      `gateway did not write ${gatewayPidPath(options.dataDir, instance, stateKind)} within ` +
      `${options.waitMs ?? DEFAULT_WAIT_MS}ms` +
      (tail ? `\n${tail}` : ''),
    logPath,
    pid: child.pid,
  };
}
