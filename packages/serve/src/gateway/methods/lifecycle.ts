/**
 * node 生命周期幽灵方法实化（q-lifecycle-restart-implementation-brief §4/§11③，批C）。
 *
 * node.shutdown/node.restart/node.update/gateway.install-service 此前只是平台代理 DENIED
 * 表的「预留闸门」（a0c6794e）。实化口径：permission 一律 'admin'；CLI-only 靠三重既有闸
 * （node rank 闸＋代理 DENIED 硬 deny＋vessel 桥 admin→deny，node.restart.self 同形）；serve
 * 只管形状/权限/校验＋审计，applier 经 LifecycleMethodsDeps 注入，未注入回 not_supported
 * （gateway.reload 先例）。gateway.install.service（点形别名）不注册：核史从未是真方法
 * （全仓 grep＋git -S 核实），无旧客户端依赖 ⇒ 收敛清理，DENIED 条目保留作预留闸门
 * （宪 10§8 不留别名）。审计：凡到达 handler 的调用打 lifecycle.audit（who/when/method/
 * target/result）；信封/schema 级拒绝由 dispatcher 在 handler 前返回（既有方法同口径）。
 *
 * @module @vessel-agent/serve/gateway/methods/lifecycle
 */

import { logEvent } from '../../log-event.js';
import { RpcError, type RpcMethodContext, type RpcMethodDefinition } from '../../rpc.js';

/** 断点轴（与 node.restart.self 同形；缺省 boundary 由受理侧定）。 */
export type LifecycleDrainAt = 'boundary' | 'run-end';

/** node.shutdown 入参（brief §4：{node_id?, at?}）。 */
export interface NodeShutdownInput {
  node_id?: string;
  at?: LifecycleDrainAt;
}
/** node.shutdown 结果：异步预约＋pid 判据（pid_before 供停后 pid/started_at 比对）。 */
export interface NodeShutdownResult {
  accepted: boolean;
  node_id: string;
  pid_before: number;
  /** 受理的停止步骤：drain＝优雅 drain 预约；exit＝无活跃 run 直接退出预约。 */
  step: 'drain' | 'exit';
}

/** node.restart 入参（停＋启该 node；托管态经平台 supervisor，孤儿态直启，applier 定）。 */
export interface NodeRestartInput {
  node_id?: string;
  at?: LifecycleDrainAt;
}
/** node.restart 结果：异步预约＋pid 判据（重启后 pid/started_at 须异于 pid_before）。 */
export interface NodeRestartResult {
  accepted: boolean;
  node_id: string;
  pid_before: number;
}

/** node.update 入参（brief §4：{version?, allow_downgrade?}；confirm 在 handler 闸）。 */
export interface NodeUpdateInput {
  version?: string;
  allow_downgrade?: boolean;
}
/** node.update 结果：from/to 由 applier 填（版本回滚＝显式旧 version＋allow_downgrade）。 */
export interface NodeUpdateResult {
  accepted: boolean;
  from: string;
  to: string;
}
/** 服务管理器（与 src/gateway/service.ts ServiceTarget 同枚举；CLI flag 同形）。 */
export type ServiceInstallTarget = 'systemd' | 'launchd' | 'schtasks';

/** gateway.install-service 入参：target 缺省＝当前平台（resolveServiceTarget 同语义）。 */
export interface InstallServiceInput {
  target?: ServiceInstallTarget;
}
/** gateway.install-service 结果：unit＝冻结单元名（applier 解析；ADR-074 用户级）。 */
export interface InstallServiceResult {
  accepted: boolean;
  unit: string;
  target: ServiceInstallTarget;
}

/** asm 注入缝；缺省 → not_supported（方法仍进 manifest，老装配零行为变化）。 */
export interface LifecycleMethodsDeps {
  nodeShutdown?: (input: NodeShutdownInput) => Promise<NodeShutdownResult>;
  nodeRestart?: (input: NodeRestartInput) => Promise<NodeRestartResult>;
  /** applier 须核版本序：降级必须 allow_downgrade:true（回滚路径同此口径）。 */
  nodeUpdate?: (input: NodeUpdateInput) => Promise<NodeUpdateResult>;
  installService?: (input: InstallServiceInput) => Promise<InstallServiceResult>;
}

/** 审计事件（brief §4 共同要求 who/when/method/target/result）；node.drain.skipped 同通道。 */
function auditLifecycle(
  ctx: RpcMethodContext,
  method: string,
  target: string,
  result: 'accepted' | 'rejected' | 'error' | 'unsupported',
  reason?: string,
): void {
  logEvent('info', 'lifecycle.audit', {
    who: ctx.principal.agent_id ?? 'human',
    role: ctx.principal.role,
    connection: ctx.connection,
    when: new Date().toISOString(),
    method,
    target,
    result,
    ...(reason !== undefined ? { reason } : {}),
    ...(ctx.request_id !== undefined ? { request_id: ctx.request_id } : {}),
  });
}

/** 错误审计原因：RpcError 取冻结码，其余 internal（dispatcher toErrorBody 同口径）。 */
function auditReason(error: unknown): string {
  return error instanceof RpcError ? error.code : 'internal';
}

/** node_id/at 透传（schema 已先校验形状；这里只组装入参，不做第二套校验）。 */
function parseNodeTarget(params: Record<string, unknown>): NodeShutdownInput {
  return {
    ...(typeof params.node_id === 'string' ? { node_id: params.node_id } : {}),
    ...(params.at === 'boundary' || params.at === 'run-end' ? { at: params.at } : {}),
  };
}
/**
 * 本模块方法名的静态命名空间投影（q-rpc-namespace-single-source，L-075 structural）。
 * 必须与 createLifecycleMethods 返回的方法名首段一致；gateway/node 已在 ADMIN 投影，
 * 这里并集幂等——每模块自投影的纪律不破（新增命名空间只改方法模块这一处）。
 */
export const LIFECYCLE_RPC_NAMESPACES = ['gateway', 'node'] as const;

export function createLifecycleMethods(deps: LifecycleMethodsDeps): RpcMethodDefinition[] {
  return [
    {
      // 优雅停该 node（异步预约＋pid 判据，drain 缺省 boundary）；force 强杀不进本 RPC（CLI 专属）。
      name: 'node.shutdown',
      permission: 'admin',
      params_schema: {
        type: 'object',
        properties: {
          node_id: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9._-]+$' },
          at: { type: 'string', enum: ['boundary', 'run-end'] },
        },
      },
      result_schema: {
        type: 'object',
        required: ['accepted', 'node_id', 'pid_before', 'step'],
        properties: {
          accepted: { type: 'boolean' },
          node_id: { type: 'string' },
          pid_before: { type: 'integer' },
          step: { type: 'string', enum: ['drain', 'exit'] },
        },
      },
      handler: async (params, ctx) => {
        const input = parseNodeTarget(params);
        const target = input.node_id ?? 'self';
        const applier = deps.nodeShutdown;
        if (!applier) {
          auditLifecycle(ctx, 'node.shutdown', target, 'unsupported');
          throw new RpcError('not_supported', 'node.shutdown is not supported by this gateway');
        }
        try {
          const result = await applier(input);
          auditLifecycle(ctx, 'node.shutdown', result.node_id, 'accepted');
          return result;
        } catch (error) {
          auditLifecycle(ctx, 'node.shutdown', target, 'error', auditReason(error));
          throw error;
        }
      },
    },
    {
      // 停＋启该 node（异步预约＋pid 判据）；托管态经平台 supervisor、孤儿态直启
      // （brief §11②，applier 定）；回滚＝本方法或顶层 start。与 node.shutdown 同形。
      name: 'node.restart',
      permission: 'admin',
      params_schema: {
        type: 'object',
        properties: {
          node_id: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9._-]+$' },
          at: { type: 'string', enum: ['boundary', 'run-end'] },
        },
      },
      result_schema: {
        type: 'object',
        required: ['accepted', 'node_id', 'pid_before'],
        properties: {
          accepted: { type: 'boolean' },
          node_id: { type: 'string' },
          pid_before: { type: 'integer' },
        },
      },
      handler: async (params, ctx) => {
        const input = parseNodeTarget(params);
        const target = input.node_id ?? 'self';
        const applier = deps.nodeRestart;
        if (!applier) {
          auditLifecycle(ctx, 'node.restart', target, 'unsupported');
          throw new RpcError('not_supported', 'node.restart is not supported by this gateway');
        }
        try {
          const result = await applier(input);
          auditLifecycle(ctx, 'node.restart', result.node_id, 'accepted');
          return result;
        } catch (error) {
          auditLifecycle(ctx, 'node.restart', target, 'error', auditReason(error));
          throw error;
        }
      },
    },
    {
      // 升级该 node 二进制（不可逆风险最高 ⇒ 显式确认＋版本回滚路径）：confirm 必须
      // 显式 true（handler 闸，拒绝留审计）；回滚＝显式旧 version＋allow_downgrade:true＋
      // confirm:true（CLI vessel update 缺省确认/--yes 同口径）。version 形状＝dist-tag/
      // semver 安全字符集（供应链面；版本序/安装形态由 applier 核）。
      name: 'node.update',
      permission: 'admin',
      params_schema: {
        type: 'object',
        properties: {
          version: {
            type: 'string',
            minLength: 1,
            maxLength: 64,
            pattern: '^[A-Za-z0-9][A-Za-z0-9._+-]*$',
          },
          allow_downgrade: { type: 'boolean' },
          confirm: { type: 'boolean' },
        },
      },
      result_schema: {
        type: 'object',
        required: ['accepted', 'from', 'to'],
        properties: {
          accepted: { type: 'boolean' },
          from: { type: 'string' },
          to: { type: 'string' },
        },
      },
      handler: async (params, ctx) => {
        const version = typeof params.version === 'string' ? params.version : undefined;
        const target = version ?? 'latest';
        // 显式确认闸：缺省/false ⇒ 拒绝（invalid_params）；审计 rejected 留痕。
        if (params.confirm !== true) {
          auditLifecycle(ctx, 'node.update', target, 'rejected', 'confirmation_required');
          throw new RpcError(
            'invalid_params',
            'node.update requires explicit confirm:true (irreversible binary swap; ' +
              'rollback = node.update {version:<previous>, allow_downgrade:true, confirm:true})',
          );
        }
        const applier = deps.nodeUpdate;
        if (!applier) {
          auditLifecycle(ctx, 'node.update', target, 'unsupported');
          throw new RpcError('not_supported', 'node.update is not supported by this gateway');
        }
        const input: NodeUpdateInput = {
          ...(version !== undefined ? { version } : {}),
          ...(params.allow_downgrade === true ? { allow_downgrade: true } : {}),
        };
        try {
          const result = await applier(input);
          auditLifecycle(ctx, 'node.update', `${result.from}->${result.to}`, 'accepted');
          return result;
        } catch (error) {
          auditLifecycle(ctx, 'node.update', target, 'error', auditReason(error));
          throw error;
        }
      },
    },
    {
      // 安装/注册 OS 服务（供应链面 ⇒ 永久 CLI-only＋审计；DENIED 保留）。与 CLI
      // vessel server install-service 同语义：target 缺省＝当前平台、显式须匹配
      // （resolveServiceTarget）；unit 名冻结（ADR-074 用户级），不接受任意 unit。
      name: 'gateway.install-service',
      permission: 'admin',
      params_schema: {
        type: 'object',
        properties: {
          target: { type: 'string', enum: ['systemd', 'launchd', 'schtasks'] },
        },
      },
      result_schema: {
        type: 'object',
        required: ['accepted', 'unit', 'target'],
        properties: {
          accepted: { type: 'boolean' },
          unit: { type: 'string' },
          target: { type: 'string', enum: ['systemd', 'launchd', 'schtasks'] },
        },
      },
      handler: async (params, ctx) => {
        const target =
          params.target === 'systemd' || params.target === 'launchd' || params.target === 'schtasks'
            ? params.target
            : undefined;
        const applier = deps.installService;
        const auditTarget = target ?? 'platform-default';
        if (!applier) {
          auditLifecycle(ctx, 'gateway.install-service', auditTarget, 'unsupported');
          throw new RpcError(
            'not_supported',
            'gateway.install-service is not supported by this gateway',
          );
        }
        try {
          const result = await applier(target !== undefined ? { target } : {});
          auditLifecycle(ctx, 'gateway.install-service', result.unit, 'accepted');
          return result;
        } catch (error) {
          auditLifecycle(ctx, 'gateway.install-service', auditTarget, 'error', auditReason(error));
          throw error;
        }
      },
    },
  ];
}
