/**
 * M4 P1：`engine.status` 只读 web 投影（q-m4-p1-engine-status-audit-brief；唯一靶）。
 *
 * 主闸（brief §4）：engine_web_control.enabled（装配缝已绑 auth.enabled：auth 未启用
 * ⇒ 本模块整体不装配，方法零暴露）＋ isHumanAdmin ＋ 仅 Authorization Bearer
 * （HTTP 入口闸＋本模块 connection 闸；query token / cookie ambient / WS 首帧 / local 全拒）
 * ＋ principal 哈希×method 限速（auth/ratelimit 同模块形状）。Origin 非安全边界，不依赖。
 *
 * 投影（用户裁示最小集）：phase / version / error 摘要。**sidecarAvailable 省略**：
 * 壳侧（apps/desktop EngineState）概念，服务端无对应（诚实界②，不得伪造）。
 * **禁出** logTail / dataDir / configPath / pid / port / logPath / restartCount / token。
 * P1 不实现任何变更方法；engine.start|stop|restart 已在平台 DENIED 表预登记占位。
 *
 * @module @vessel-agent/serve/gateway/methods/engine
 */

import {
  type MethodRateLimiter,
  principalMethodKey,
  retryAfterSeconds,
} from '../../auth/ratelimit.js';
import { type EngineAudit, hashPrincipalKey, principalAuditKey } from '../../engine-audit.js';
import { RpcError, type RpcMethodDefinition, type RpcMethodTable } from '../../rpc.js';
import { isHumanAdmin } from './agents.js';

/** 本模块方法名的静态命名空间投影（L-075 单源；rpc-namespaces.ts 从这里派生）。 */
export const ENGINE_RPC_NAMESPACES = ['engine'] as const;

export interface EngineMethodsDeps {
  /** engine_web_control.enabled（缺省 false；auth.enabled 绑定在装配缝完成）。 */
  enabled: boolean;
  /** 与 capabilities.list 同源（装配 opts.version）；health.get 无 version 字段（诚实界③）。 */
  version?: string;
  /** 冻结方法表：engine.status 经它读 health.get（单源复用，不改其语义）。 */
  methodTable(): RpcMethodTable;
  limiter: MethodRateLimiter;
  /** engine.status 每 principal 每分钟上限（缺省 30，可配 1..600）。 */
  ratePerMinute: number;
  audit: EngineAudit;
}

/** 最小投影；error 摘要＝固定码＋短消息（≤200 字符），绝不回显原始异常文本。 */
export interface EngineStatusProjection {
  phase: 'ready' | 'degraded' | 'unknown';
  version?: string;
  error?: { code: string; message: string };
}

const ERROR_SUMMARY_MAX = 200;

function errorSummary(code: string, message: string): { code: string; message: string } {
  return { code, message: message.slice(0, ERROR_SUMMARY_MAX) };
}
/**
 * phase 服务端语义（显式定义；仅由 health.get 快照推出，无新状态源）：
 * - ready：node.status ∈ {idle,busy} 且 capabilities.source ≠ 'stale'；
 * - degraded：capabilities.source === 'stale'（config 读失败，q-error-e3 既有降级信号）
 *   或 node.status === 'draining'；
 * - unknown：快照缺失 / 形状不可解析（fail-closed，**不得伪造 ready**）。
 * 平台可达性不入 P1 phase：node 装配无平台地址源（诚实界①；勿即席造新状态源）。
 */
export function projectEngineStatus(health: unknown, version?: string): EngineStatusProjection {
  const base: EngineStatusProjection = {
    phase: 'unknown',
    ...(version !== undefined ? { version } : {}),
  };
  const unavailable = (detail: string): EngineStatusProjection => ({
    ...base,
    error: errorSummary('health_snapshot_unavailable', detail),
  });
  if (typeof health !== 'object' || health === null) {
    return unavailable('health.get snapshot unavailable');
  }
  const node = (health as Record<string, unknown>).node;
  if (typeof node !== 'object' || node === null) {
    return unavailable('health.get node snapshot unavailable');
  }
  const status = (node as Record<string, unknown>).status;
  const capabilities = (node as Record<string, unknown>).capabilities;
  const source =
    typeof capabilities === 'object' && capabilities !== null
      ? (capabilities as Record<string, unknown>).source
      : undefined;
  if (source === 'stale') {
    return {
      ...base,
      phase: 'degraded',
      error: errorSummary(
        'config_capabilities_stale',
        'config layer read failed; capabilities stale',
      ),
    };
  }
  if (status === 'draining') {
    return { ...base, phase: 'degraded', error: errorSummary('node_draining', 'node is draining') };
  }
  if (status === 'idle' || status === 'busy') return { ...base, phase: 'ready' };
  return unavailable('health.get node status unrecognized');
}
/** engine.status（只读；permission admin ＋ 人类 admin 谓词＋Bearer＋限速＋全记审计）。 */
export function createEngineMethods(deps: EngineMethodsDeps): RpcMethodDefinition[] {
  const method = 'engine.status';
  return [
    {
      name: method,
      permission: 'admin',
      params_schema: { type: 'object' },
      result_schema: {
        type: 'object',
        required: ['phase'],
        properties: {
          phase: { type: 'string', enum: ['ready', 'degraded', 'unknown'] },
          version: { type: 'string' },
          error: {
            type: 'object',
            required: ['code', 'message'],
            properties: {
              code: { type: 'string' },
              message: { type: 'string', maxLength: ERROR_SUMMARY_MAX },
            },
          },
        },
      },
      handler: (_params, ctx) => {
        const principalKey = principalAuditKey(ctx.principal);
        const deny = (reason: string, message: string): never => {
          deps.audit.record({ principalKey, method, result: 'denied', reason });
          throw new RpcError('forbidden', message, { reason });
        };
        if (!deps.enabled) {
          deny(
            'engine_web_control_disabled',
            'engine web control is disabled (engine_web_control.enabled)',
          );
        }
        if (!isHumanAdmin(ctx))
          deny('not_human_admin', 'engine.status requires a human admin principal');
        if (ctx.connection !== 'http') {
          deny('bearer_required', 'engine.status requires Authorization: Bearer over HTTP');
        }
        const key = principalMethodKey(hashPrincipalKey(principalKey), method);
        const gate = deps.limiter.consume(key, deps.ratePerMinute);
        if (!gate.ok) {
          const retryAfter = retryAfterSeconds(gate.retryAfterMs);
          deps.audit.record({ principalKey, method, result: 'limited', reason: 'rate_limited' });
          throw new RpcError(
            'quota_exceeded',
            `engine.status rate limit exceeded; retry after ${retryAfter}s`,
            {
              reason: 'rate_limited',
              retry_after_seconds: retryAfter,
            },
          );
        }
        let health: unknown;
        try {
          health = deps.methodTable().byName.get('health.get')?.handler({}, ctx);
        } catch {
          // B degradation.used：快照读失败 ⇒ unknown＋error 摘要（fail-closed，不伪造 ready）。
          health = undefined;
        }
        const projection = projectEngineStatus(health, deps.version);
        deps.audit.record({ principalKey, method, result: 'ok', reason: 'ok' });
        return projection;
      },
    },
  ];
}
