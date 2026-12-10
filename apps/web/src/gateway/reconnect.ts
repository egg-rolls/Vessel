import { t } from '../i18n';
import { type GatewayClient, GatewayHttpError } from './client';
import { errorMessage } from './connection-utils';

/**
 * 连接层：关码分类 + 建连流程。
 *
 * 退避数学在 `./backoff`（纯算术、零依赖），好让探针直接 import 生产实现；
 * 本文件依赖 `../i18n`，探针不该被它牵着走。
 */

export type CloseClassification =
  | { kind: 'terminal'; tokenError?: string; lastError?: string }
  | { kind: 'reconnect' }
  /**
   * q-restart-notice-design §4.3（P3 前端面，用户裁②）：平台-only stop（保 node）时
   * 平台在 proxy.closeAll() 前给 proxied WS 发专用关码 4001 'gateway stopping'。
   * 非终态：退避重连照旧（平台可能恢复 / 用户切 node）；overlay 映射 stopping 由
   * use-lifecycle-status 的 onClose 订阅承接（classifyCloseCode 是分类单源）。
   * 后端发射面未落地前 4001 不会出现（dormant，零行为变化）。
   */
  | { kind: 'lifecycle-stopping' };

/** 4400/4401/4403 是协议 / 鉴权终态，不重连；4001 是平台停止意图（overlay stopping）。 */
export function classifyCloseCode(code: number): CloseClassification {
  if (code === 4401) return { kind: 'terminal', tokenError: t('gateway.connection.authFailed') };
  if (code === 4403)
    return { kind: 'terminal', lastError: t('gateway.connection.forbiddenTenant') };
  if (code === 4400) {
    return { kind: 'terminal', lastError: t('gateway.connection.protocolMismatch') };
  }
  if (code === 4001) return { kind: 'lifecycle-stopping' };
  return { kind: 'reconnect' };
}

export type ProbeErrorClassification =
  | { kind: 'terminal'; reason: 'auth' | 'origin' | 'other' }
  | { kind: 'retryable' };

/**
 * probe / connect 失败分类（q-webui-connection-grace D2，与 classifyCloseCode 同族）。
 *
 * - terminal：鉴权 / Origin / 配置类 —— 立即报，不进宽限（fail loud，重试无意义）；
 * - retryable：服务未就绪类 —— 静默退避重试（network 含超时；代理实证码 502
 *   node_unreachable / 504 node_timeout / 503 proxy_busy / 404 node_not_found，
 *   见 serve platform/proxy.ts）。
 *
 * 判据单源（Q10）：use-report-connect-error 的 terminal 判定与 connection-handlers
 * 的首连/重连重试判定都调本函数，不再各自手写 401/403 副本。协议不兼容终态走 WS
 * 关码 4400（classifyCloseCode），probe 层没有对应 HTTP 码。
 *
 * 纯函数：只看 error 本身，不摸 client / DOM / 定时器；重试排程在 handler 层。
 */
export function classifyProbeError(error: unknown): ProbeErrorClassification {
  if (error instanceof GatewayHttpError) {
    if (error.status === 401 || error.code === 'unauthorized') {
      return { kind: 'terminal', reason: 'auth' };
    }
    if (
      error.status === 403 ||
      error.code === 'forbidden_origin' ||
      error.code === 'invalid_host'
    ) {
      return { kind: 'terminal', reason: 'origin' };
    }
    if (error.code === 'network') return { kind: 'retryable' };
    if (
      error.code === 'node_unreachable' ||
      error.code === 'node_timeout' ||
      error.code === 'proxy_busy' ||
      error.code === 'node_not_found'
    ) {
      return { kind: 'retryable' };
    }
    if (
      error.status === 502 ||
      error.status === 503 ||
      error.status === 504 ||
      error.status === 404
    ) {
      return { kind: 'retryable' };
    }
    return { kind: 'terminal', reason: 'other' };
  }
  // 非 HTTP 错误（WS 建连失败的 plain Error / 未知异常）：fail loud 立即报。
  // WS 关码的终态/重连分类由 offClose 的 classifyCloseCode 负责；非终态关码在
  // handler 层已排程退避，错误只暂存（见 connection-handlers scheduleRetry）。
  return { kind: 'terminal', reason: 'other' };
}

/**
 * R-26 D4：**node 级故障**谓词（单源·ADR q-node-fault-domain）。
 *
 * 只认代理实证码 502 node_unreachable / 504 node_timeout（serve platform/proxy.ts）——
 * 这两个码表示「目标 node 不可达/超时」，故障域在该 node，不该进全局 toast
 * （呈现走 node 故障面：会话卡提示＋node 区 state）。
 * 注意与 classifyProbeError 的 retryable 集是**子集关系**：proxy_busy（平台代理拥塞）/
 * node_not_found（路由/注册问题）可重试但不是 node 级故障，不在此列。
 * RPC catch 径的 toast 抑制统一调本谓词，不手写码副本。
 */
const NODE_FAULT_CODES: ReadonlySet<string> = new Set(['node_unreachable', 'node_timeout']);

export function isNodeFaultError(error: unknown): boolean {
  return error instanceof GatewayHttpError && NODE_FAULT_CODES.has(error.code);
}

/**
 * probe / connect 失败的 lastError 文案（单源）：network 给「未启动或地址错误」的
 * 可诊断文案，其余取错误消息。use-report-connect-error 即时落盘与 ConnectionProvider
 * 宽限到点 surface 共用这一份，暂存槽不存第二份文案逻辑。
 */
export function connectErrorText(error: unknown): string {
  if (error instanceof GatewayHttpError && error.code === 'network') {
    return t('gateway.connection.unreachable', { detail: error.message });
  }
  return errorMessage(error);
}

export interface ConnectTarget {
  since: number;
}

/** 先探 /health，成功后再建 WS；target 在 probe 落地后才求值。 */
export function probeThenConnect(
  client: GatewayClient,
  token: string,
  target: () => ConnectTarget,
  onError: (error: unknown) => void,
): void {
  void client
    .probeHealth()
    .then(() => client.connect(token, target().since))
    .catch(onError);
}
