/**
 * gateway 重启审计（微批 2b，additive）。
 *
 * 把「谁发起了这次重启 / `pid old→new` / 原因」落进**同一个** capability-audit sink
 * （`<dataDir>/audit/capability-approval.jsonl`，`createCapabilityAudit` 工厂）——
 * **不新开第三 sink**、不改 `capability-audit.ts` 的记录形状（`writer_role` 的
 * `system` / `unknown` 两个值在 2a 已为 2b 预留）。
 *
 * 三条证据面（各自只记自己**亲核**得到的，不猜）：
 * - **停止方 CLI**（`gateway stop/restart` 写 handoff marker 成功）＝ CLI 主动重启的硬证据。
 *   新进程读不到 marker（旧平台消费即删），故证据必须落在**停止方**（停止方还在，能拿 TTY）。
 * - **新进程写 pid**（`writeForegroundGatewayPid`）：写前先 `readGatewayPidRecord` 取
 *   `pid_old`，写后记 `pid_new`。旧记录仍在 ⇒ 旧进程**没有**走优雅退出清理（外部强杀 / 崩溃 /
 *   与优雅退出竞态）⇒ 原因记 `external_kill_or_crash`、`writer_role` 恒 `unknown`（不猜身份）。
 * - **RPC `gateway.restart` 受理**：归属只信 `ctx.principal`（复用 config.ts 的
 *   `callerAttribution` 单源），`pid_old`＝当前平台进程 pid。
 *
 * `system` 的判据＝supervisor spawn 时注入的 additive env 标记（`VESSEL_SUPERVISOR_SPAWN=1`），
 * 不用 ppid / manifest（main 裁示）。
 *
 * 诚实界：CLI 侧 `human` 只是 `isHumanTerminal()` 的 **TTY 提示级**（非交互人类同样是
 * false ⇒ 记 `unknown`）；`principalKey` 在 CLI 侧是固定**面标记** `cli:gateway`（非身份，
 * 落盘后是它的哈希）；`decision` 复用 `'write'`（非 B 档写入成功：marker / restart intent /
 * pid 记录替换），靠 `method='gateway.restart'` 与 config 写审计区分。
 *
 * @module @vessel-agent/serve/restart-audit
 */

import { createHash } from 'node:crypto';
import * as path from 'node:path';
import type {
  CapabilityAuditEntry,
  CapabilityAuditServerEnvItem,
  CapabilityAuditWriterRole,
} from './capability-audit.js';
import { createCapabilityAudit } from './capability-audit.js';
import { logEvent } from './log-event.js';

/** 重启审计的 `method`（与 config 写审计同 sink、同文件，靠 method 区分）。 */
export const GATEWAY_RESTART_AUDIT_METHOD = 'gateway.restart';
/** 重启审计的 `key`（被替换的运行时状态面）。 */
export const GATEWAY_PID_AUDIT_KEY = 'gateway.pid';
/** supervisor spawn 注入的来源标记（additive；`1` = 本进程由 supervisor 拉起）。 */
export const SUPERVISOR_SPAWN_ENV = 'VESSEL_SUPERVISOR_SPAWN';
/** CLI 侧 `principalKey`：**面标记、非身份**（CLI 没有 principal）。 */
export const CLI_RESTART_PRINCIPAL_KEY = 'cli:gateway';

/** 审计阶段：`requested`＝发起侧（停止方 CLI / RPC 受理）；`started`＝新进程已写 pid。 */
export type GatewayRestartAuditPhase = 'requested' | 'started';

/**
 * 原因码（只记亲核到的证据）：
 * - `cli_handoff_marker`：停止方 CLI 写 handoff marker 成功（CLI 主动重启 / 交接；
 *   `gateway restart` 与缺省 keep-nodes 的 `gateway stop` 都会写）。
 * - `rpc_self_restart`：`gateway.restart` RPC 受理（编排者稍后执行 stop/start）。
 * - `supervisor_spawn`：本进程由 supervisor 拉起（env 标记）。
 * - `external_kill_or_crash`：写 pid 时旧记录**仍在**＝旧进程未走优雅退出清理。
 * - `start_without_previous_record`：写 pid 时无旧记录（首次启动 / 旧进程已干净退出）。
 * - `same_process_rewrite`：旧记录就是本进程自己（同进程重写 pid，不是一次重启）。
 * - `cli_full_stop`（S1-basic-tools，main 裁 (a)）：停止方**不写** handoff marker 的显式
 *   `requested`（fleet restart 的 stop 段，经 `stopGateway` 的 `restartAuditRequested` 声明）；
 *   `intent` 必带，消费者按 `intent` 判、不按「有无后续 `started`」推断。
 */
export type GatewayRestartAuditReason =
  | 'cli_handoff_marker'
  | 'rpc_self_restart'
  | 'supervisor_spawn'
  | 'external_kill_or_crash'
  | 'start_without_previous_record'
  | 'same_process_rewrite'
  | 'cli_full_stop';

/** 重启审计输入（缺省字段不落盘）。 */
export interface GatewayRestartAuditInput {
  phase: GatewayRestartAuditPhase;
  reason: GatewayRestartAuditReason;
  writerRole: CapabilityAuditWriterRole;
  principalKey: string;
  connection?: 'http' | 'ws' | 'local';
  pidOld?: number;
  pidNew?: number;
  instance?: string;
  kind?: string;
  /**
   * 停止方意图（main 裁，additive）：**`requested` 记录必带**——marker 型（`gateway stop`
   * 缺省 keep-nodes 与 `gateway restart`，都写 handoff marker）与**非 marker 型**
   * （fleet restart 的 stop 段，reason `cli_full_stop`，**不写** marker）都落；靠它消歧，
   * 消费者**不再**用「无后续 `started` 的 `requested` ＝ stop」推断（main 2026-12-07 裁 (a)）。
   * `started` 记录不带（新进程不知道意图）。
   */
  intent?: 'stop' | 'restart';
  agentId?: string;
  sessionId?: string;
  requestId?: string;
  serverEnv?: CapabilityAuditServerEnvItem[];
}

/** `<dataDir>/audit/capability-approval.jsonl`（与 cli.ts / local-rpc-surface.ts 同一路径）。 */
export function capabilityAuditFilePath(dataDir: string): string {
  return path.join(dataDir, 'audit', 'capability-approval.jsonl');
}

/** 本进程是否由 supervisor 拉起（additive env 标记；缺省 false）。 */
export function isSupervisorSpawn(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[SUPERVISOR_SPAWN_ENV] === '1';
}

/** start 侧分类结果（原因码 + 写者角色）。 */
export interface GatewayStartAuditClassification {
  reason: GatewayRestartAuditReason;
  writerRole: CapabilityAuditWriterRole;
}

/**
 * 新进程写 pid 时的重启审计分类（纯函数；`writeForegroundGatewayPid` 唯一消费）。
 *
 * - supervisor 拉起（env 标记）⇒ `system` / `supervisor_spawn`（旧记录是否仍在，另由
 *   `pid_old` 是否落盘体现）。
 * - 否则 `writer_role` 只有 **TTY 提示级**：`human` / `unknown`——**不猜身份**
 *   （agent 经 bash 调 CLI 与非交互人类同为非 TTY ⇒ 一律 `unknown`）。
 * - 旧记录仍在且不是本进程自己 ⇒ `external_kill_or_crash`（旧进程未走优雅退出清理）。
 */
export function classifyGatewayStartAudit(input: {
  supervisorSpawn: boolean;
  previousPid?: number;
  newPid: number;
  humanTerminal: boolean;
}): GatewayStartAuditClassification {
  if (input.supervisorSpawn) return { reason: 'supervisor_spawn', writerRole: 'system' };
  const writerRole: CapabilityAuditWriterRole = input.humanTerminal ? 'human' : 'unknown';
  if (input.previousPid === undefined) {
    return { reason: 'start_without_previous_record', writerRole };
  }
  if (input.previousPid === input.newPid) {
    return { reason: 'same_process_rewrite', writerRole };
  }
  return { reason: 'external_kill_or_crash', writerRole };
}

/** 构造 capability-audit 条目（纯函数；不落盘）。 */
export function buildGatewayRestartAuditEntry(
  input: GatewayRestartAuditInput,
): CapabilityAuditEntry {
  const diff = {
    phase: input.phase,
    ...(input.pidOld !== undefined ? { pid_old: input.pidOld } : {}),
    ...(input.pidNew !== undefined ? { pid_new: input.pidNew } : {}),
    ...(input.instance !== undefined ? { instance: input.instance } : {}),
    ...(input.kind !== undefined ? { kind: input.kind } : {}),
    ...(input.intent !== undefined ? { intent: input.intent } : {}),
  };
  const valueHash = createHash('sha256')
    .update(`${input.pidOld ?? 'none'}->${input.pidNew ?? 'pending'}`, 'utf-8')
    .digest('hex');
  return {
    principalKey: input.principalKey,
    method: GATEWAY_RESTART_AUDIT_METHOD,
    key: GATEWAY_PID_AUDIT_KEY,
    valueHash,
    diff,
    // 非 B 档写入成功（handoff marker / restart intent / pid 记录替换）；与 config 写审计靠
    // `method` 区分，不新增 decision 枚举值（不改 capability-audit 记录形状）。
    decision: 'write',
    reason: input.reason,
    writerRole: input.writerRole,
    ...(input.connection !== undefined ? { connection: input.connection } : {}),
    ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
    ...(input.serverEnv !== undefined ? { serverEnv: input.serverEnv } : {}),
  };
}

/**
 * CLI 侧落一条重启审计（自建同 sink 实例 + flush）。
 *
 * **审计失败绝不劫持主流程**（停止 / 启动）：只留 warn 日志（与 capability-audit
 * 「写失败不劫持主调用」同口径）。
 */
export async function recordGatewayRestartAuditToFile(
  file: string,
  input: GatewayRestartAuditInput,
): Promise<void> {
  try {
    const audit = createCapabilityAudit({ file });
    audit.record(buildGatewayRestartAuditEntry(input));
    await audit.flush();
  } catch (error) {
    logEvent('warn', 'gateway.restart.audit_failed', {
      phase: input.phase,
      reason: input.reason,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
