/**
 * `vessel gateway reload` 客户端（0.12 DECISION-023 §2.3）。
 *
 * 调用 web 新增的 canonical RPC `gateway.reload`：
 * `params { scopes?: string[] }` → `{ reloaded: string[], requires_restart: string[] }`。
 * 使用本地 HTTP RPC（token 来自配置，不经 URL）；web 尚未合入该方法时
 * 返回明确错误，不假装成功。
 *
 * P0-run-stops P1：同模块提供 `gateway.shutdown` 客户端（`shutdownGateway`）——
 * 停止侧在强杀前先请求进程内优雅退出（drain 写 resume 标记）；老服务端没有该方法
 * 时返回 `not_found`，调用方据此回退强杀，不假装成功。
 *
 * @module vessel/gateway/reload
 */

import type { LifecycleTrigger } from '../../packages/serve/src/index';
import { RpcClientError } from '../rpc';
import { createHttpRpcClient } from '../rpc/http-client';
import type { GatewayPidRecord } from './pid';

/** 冻结结果形状 */
export interface ReloadResult {
  reloaded: string[];
  requires_restart: string[];
}

/** 最小客户端形状（测试注入） */
export interface ReloadClient {
  request<T = unknown>(method: string, params?: unknown): Promise<T>;
  close(): Promise<void>;
}

export interface ReloadGatewayOptions {
  record: GatewayPidRecord;
  token: string;
  scopes?: string[];
  /** gateway 是否启用 TLS（来自 config.serve.tls） */
  tls?: boolean;
  requestTimeoutMs?: number;
  createClient?: (options: { baseUrl: string; token: string; timeoutMs: number }) => ReloadClient;
}

export type ReloadGatewayResult =
  | { ok: true; result: ReloadResult }
  | { ok: false; error: string; code?: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.every((item) => typeof item === 'string') ? (value as string[]) : null;
}

/**
 * PID 记录 → 可连接的本地 base URL。
 * 通配绑定地址（0.0.0.0 / ::）归一到回环；IPv6 加方括号。
 */
export function gatewayBaseUrl(record: GatewayPidRecord, tls = false): string {
  let host = record.host.trim();
  if (host === '0.0.0.0') host = '127.0.0.1';
  else if (host === '::' || host === '[::]') host = '::1';
  if (host.includes(':') && !host.startsWith('[')) host = `[${host}]`;
  const scheme = tls ? 'https' : 'http';
  return `${scheme}://${host}:${record.port}`;
}

/** 校验 RPC 结果形状 */
export function parseReloadResult(value: unknown): ReloadResult | null {
  if (!isRecord(value)) return null;
  const reloaded = stringArray(value.reloaded);
  const requiresRestart = stringArray(value.requires_restart);
  if (!reloaded || !requiresRestart) return null;
  return { reloaded, requires_restart: requiresRestart };
}

/** 调用 `gateway.reload` */
export async function reloadGateway(options: ReloadGatewayOptions): Promise<ReloadGatewayResult> {
  const baseUrl = gatewayBaseUrl(options.record, options.tls === true);
  const timeoutMs = options.requestTimeoutMs ?? 10_000;
  const client =
    options.createClient?.({ baseUrl, token: options.token, timeoutMs }) ??
    createHttpRpcClient({
      baseUrl,
      token: options.token,
      subscribe: false,
      requestTimeoutMs: timeoutMs,
    });

  try {
    const raw = await client.request('gateway.reload', {
      ...(options.scopes !== undefined ? { scopes: options.scopes } : {}),
    });
    const parsed = parseReloadResult(raw);
    if (!parsed) {
      return {
        ok: false,
        error: 'gateway.reload returned an unexpected result shape',
        code: 'invalid_result',
      };
    }
    return { ok: true, result: parsed };
  } catch (error) {
    if (error instanceof RpcClientError) {
      const hint =
        error.code === 'method_not_found'
          ? ' (this gateway build does not expose gateway.reload yet)'
          : '';
      return { ok: false, error: `${error.code}: ${error.message}${hint}`, code: error.code };
    }
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      code: 'network',
    };
  } finally {
    // benign: reload 客户端关闭，失败不掩盖 reload 结果。
    await client.close().catch(() => undefined);
  }
}

export interface ShutdownGatewayOptions {
  record: GatewayPidRecord;
  token: string;
  /** gateway 是否启用 TLS（来自 config.node.tls） */
  tls?: boolean;
  /** RPC 路径（缺省 '/v1/rpc'；平台 entry 传 '/platform/rpc'，Q4-C additive 透传） */
  rpcPath?: string;
  requestTimeoutMs?: number;
  /**
   * q-restart-p2b：断点模式（缺省 = 目标进程配置）。safepoint 时 RPC 是有界 drain-oracle，
   * 可能阻塞至硬预算（缺省 120s）才返回，调用方应给足 requestTimeoutMs。
   */
  drain_mode?: 'safepoint' | 'run-end';
  /**
   * gateway-lifecycle-notice（P2，设计 §4.3）：additive 意图透传。缺省不传
   * （旧停止方零变化）；'restart' ⇒ 目标 node 受理点发 gateway.restart 而非 gateway.stop。
   */
  intent?: 'stop' | 'restart';
  /**
   * M2b（A 径①深径豁免，lead 裁 D）：additive 停驻旗标。仅 `vessel server stop/restart`
   * （commandFamily='server'）传 true——常驻主 server 的 gateway.shutdown 闸 7 只受理
   * 携旗标请求；舰队族/远程 stop/RPC 直调不传 ⇒ 常驻目标拒（resident_server_exempt）。
   * 缺省不传（旧停止方零变化；per-fleet 非 resident 目标无豁免闸，行为不变）。
   */
  server_stop?: boolean;
  createClient?: (options: { baseUrl: string; token: string; timeoutMs: number }) => ReloadClient;
  /**
   * R-24／R-27：additive 关联字段。CLI 为一次 stop/restart 动作生成 `act_<12hex>`，
   * 经 gateway.shutdown params 贯穿到目标进程，使两端的 lifecycle.stage 可 join。
   * 缺省不传（老目标忽略；平台受理点自生成）。
   */
  lifecycle_action_id?: string;
  /** 平台组件名（CLI 知道实例名时传入；目标缺省 main）。 */
  lifecycle_component_name?: string;
  /**
   * R2（stop-epoch-restart-notice，additive）：调用方**观察到**的目标世代
   * （`started_at`，来自 `gateway.pid` / fleet-index）。目标据此校验：
   * 不符 ⇒ 请求作废（no-op）并回 `expired:true`。缺省不传 = 与现状完全一致。
   */
  target_started_at?: string;
  /**
   * R3（additive）：请求发起面（human／agent／script），目标侧随
   * `lifecycle.stage stop_requested` 落 `trigger`。缺省不传（旧行为不变）。
   */
  lifecycle_trigger?: LifecycleTrigger;
}

/** q-restart-p2b：gateway.shutdown 返回的一条结构化卡点（safepoint blocked）。 */
export interface ShutdownDrainBlocker {
  run_id: string;
  session_id: string;
  phase?: string;
  in_flight_tools: string[];
  iteration: number;
  reason: string;
}

/**
 * q-error-e2（§3.5）：additive http_status —— drain 证据契约用（RpcClientError.httpStatus）。
 * q-restart-p2b：ok 分支 additive `stopping`/`settle`/`mode`/`blockers`——safepoint
 * drain-oracle 可能返回 `stopping:false, settle:'blocked'`（进程不退出，卡点候 AI 决策）。
 */
export type ShutdownGatewayResult =
  | {
      ok: true;
      stopping?: boolean;
      /**
       * R2（additive）：目标世代与请求携带的 `target_started_at` 不符（或无法校验）
       * ⇒ 本次停止请求**作废**：未进 drain、不算失败、进程未被动过。停止方按 no-op
       * 处理（不等待、不强杀、不清理），与 `settle:'blocked'` 严格区分。
       */
      expired?: boolean;
      settle?: 'idle' | 'settled' | 'paused' | 'blocked';
      mode?: 'safepoint' | 'run-end';
      blockers?: ShutdownDrainBlocker[];
    }
  | { ok: false; error: string; code?: string; http_status?: number };

/**
 * 调用 `gateway.shutdown`。
 * - 旧语义（run-end / 老 node）：只受理「退出序列已启动」（`{stopping:true}`），
 *   **不等待进程退出**——等死由调用方按自己的预算轮询，超时回退强杀。
 * - q-restart-p2b safepoint：有界 drain-oracle，等待至硬预算；收口返回 stopping:true，
 *   硬预算到点返回 stopping:false + settle:'blocked' + blockers（进程不退出）。
 */
export async function shutdownGateway(
  options: ShutdownGatewayOptions,
): Promise<ShutdownGatewayResult> {
  const baseUrl = gatewayBaseUrl(options.record, options.tls === true);
  const timeoutMs = options.requestTimeoutMs ?? 5_000;
  const client =
    options.createClient?.({ baseUrl, token: options.token, timeoutMs }) ??
    createHttpRpcClient({
      baseUrl,
      token: options.token,
      subscribe: false,
      requestTimeoutMs: timeoutMs,
      ...(options.rpcPath !== undefined ? { rpcPath: options.rpcPath } : {}),
    });

  try {
    const raw = await client.request('gateway.shutdown', {
      ...(options.drain_mode !== undefined ? { drain_mode: options.drain_mode } : {}),
      ...(options.intent !== undefined ? { intent: options.intent } : {}),
      ...(options.server_stop === true ? { server_stop: true } : {}),
      ...(options.lifecycle_action_id !== undefined
        ? { lifecycle_action_id: options.lifecycle_action_id }
        : {}),
      ...(options.lifecycle_component_name !== undefined
        ? { lifecycle_component_name: options.lifecycle_component_name }
        : {}),
      ...(options.target_started_at !== undefined
        ? { target_started_at: options.target_started_at }
        : {}),
      ...(options.lifecycle_trigger !== undefined
        ? { lifecycle_trigger: options.lifecycle_trigger }
        : {}),
    });
    if (!isRecord(raw) || typeof raw.stopping !== 'boolean') {
      return {
        ok: false,
        error: 'gateway.shutdown returned an unexpected result shape',
        code: 'invalid_result',
      };
    }
    // q-restart-p2b：safepoint drain-oracle 可能 stopping:false + settle:'blocked'
    //（进程不退出，卡点候 AI 决策）——同样是合法受理结果，透传给停止方渲染。
    const settle =
      raw.settle === 'idle' ||
      raw.settle === 'settled' ||
      raw.settle === 'paused' ||
      raw.settle === 'blocked'
        ? raw.settle
        : undefined;
    const mode = raw.mode === 'safepoint' || raw.mode === 'run-end' ? raw.mode : undefined;
    return {
      ok: true,
      stopping: raw.stopping,
      // R2（additive）：世代不符 ⇒ 请求作废（未进 drain、不算失败）。
      ...(raw.expired === true ? { expired: true } : {}),
      ...(settle !== undefined ? { settle } : {}),
      ...(mode !== undefined ? { mode } : {}),
      ...(Array.isArray(raw.blockers) ? { blockers: raw.blockers as ShutdownDrainBlocker[] } : {}),
    };
  } catch (error) {
    if (error instanceof RpcClientError) {
      // q-error-e1（D4）：只有 method_not_found 才说明该 build 未暴露 gateway.shutdown；
      // 资源 not_found 不再误报「版本过期」（也可能是打错目标）。
      const hint =
        error.code === 'method_not_found'
          ? ' (this gateway build does not expose gateway.shutdown yet)'
          : '';
      return {
        ok: false,
        error: `${error.code}: ${error.message}${hint}`,
        code: error.code,
        ...(error.httpStatus !== undefined ? { http_status: error.httpStatus } : {}),
      };
    }
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      code: 'network',
    };
  } finally {
    // benign: reload 客户端关闭，失败不掩盖 reload 结果。
    await client.close().catch(() => undefined);
  }
}
