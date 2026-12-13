/**
 * 0.49 G1：Platform RPC（`POST /platform/rpc`）。
 *
 * 独立 allowlist + 显式 switch；复用 RPC 信封类型，但**不** import node dispatcher /
 * node principal / `gateway/methods/**`。未知方法一律 `not_found`，绝不透传到 node。
 *
 * @module @vessel-agent/serve/platform/rpc
 */

import { checkShutdownGeneration } from '../gateway/shutdown-generation.js';
import {
  createLifecycleStageEmitter,
  isLifecycleActionId,
  LIFECYCLE_STAGE_EVENT,
  LIFECYCLE_TRIGGERS,
  type LifecycleStageActor,
  type LifecycleTrigger,
  lifecycleStageFields,
  newLifecycleActionId,
  unattributedLifecycleActor,
} from '../lifecycle-stage.js';
import { logEvent } from '../log-event.js';
import { RPC_VERSION, type RpcRequest } from '../rpc.js';
import type { PlatformAuthResult } from './auth.js';
import { PlatformNodeNotFoundError, type PlatformRegistry } from './registry.js';
import type {
  PlatformNodeCredential,
  PlatformPortAllocationResult,
  PlatformRespawnReport,
  PlatformWhoAmIResult,
} from './types.js';

/** 平台方法 allowlist（契约 §2.3 冻结；Q4-C 表尾 additive `gateway.shutdown`；
 * q-start-semantics 表尾 additive `gateway.nodes.respawn`，写操作同归 gateway.* 族；
 * q-manifest-first P2② 表尾 additive `capabilities.list`，用户裁 A 授权：只增不改不删，
 * 旧客户端零影响——老 build 无此方法仍 not_found，新客户端读 manifest 辨三因；
 * airline S2b 表尾 additive `platform.nodes.allocatePort`，machine 级 port 仲裁塔台面，
 * ADR-103 现契约不动——只增不改不删，老 build 无此方法仍 not_found）。 */
export type PlatformRpcMethod =
  | 'platform.nodes.list'
  | 'platform.nodes.get'
  | 'platform.nodes.credentials'
  | 'platform.whoami'
  | 'platform.health.get'
  | 'gateway.shutdown'
  | 'gateway.nodes.respawn'
  | 'capabilities.list'
  | 'platform.nodes.allocatePort';

export const PLATFORM_RPC_METHODS: readonly PlatformRpcMethod[] = [
  'platform.nodes.list',
  'platform.nodes.get',
  'platform.nodes.credentials',
  'platform.whoami',
  'platform.health.get',
  'gateway.shutdown',
  'gateway.nodes.respawn',
  'capabilities.list',
  'platform.nodes.allocatePort',
];

/** 平台侧错误码；只新增平台码，不改 node 冻结错误码。 */
export type PlatformRpcErrorCode =
  | 'invalid_params'
  | 'not_found'
  | 'platform_unauthorized'
  | 'platform_credentials_unavailable'
  | 'node_not_found'
  | 'node_unreachable'
  // q-start-semantics：respawn 执行失败（handler 抛错，如本进程已在停止）。
  // 与冻结 RPC 码同名同义（客户端信封校验可解析；HTTP 500）。
  | 'internal'
  // M2b（A 径①深径豁免，lead 裁 D）：常驻主 server 豁免无旗标 shutdown（additive 平台码，
  // 只增不改 node 冻结码；HTTP 409 = 目标语义冲突，指路 vessel server stop）。
  | 'resident_server_exempt'
  // airline S2b：machine 级 port 仲裁冲突（additive 平台码，只增不改 node 冻结码；
  // HTTP 409 = 仲裁出的端口与平台/hub/舰队他 node 冲突或非固定正整数，fail-loud 不静默改派）。
  | 'port_conflict';

export interface PlatformRpcContext {
  auth: PlatformAuthResult;
  registry: PlatformRegistry;
  /** 组合根注入：按 node_id 读取该 node 生效凭据；只读取/透传。 */
  resolveNodeCredential: (nodeId?: string) => PlatformNodeCredential;
  /** 平台版本（`gateway.health.get` / `/health` 共用）。 */
  version: string;
  /**
   * 0.58：代理能力（`/nodes/:nodeId/**`）。打开时代理成为浏览器的唯一数据面，
   * `platform.nodes.credentials` 因此**降级为 CLI 专用**（见该方法内的注释）。
   */
  proxy?: { enabled: boolean; basePath: string } | undefined;
  /**
   * q-hub-health-csp-connect-src：hub origin 真值读取口 —— 与 CSP `connect-src` **同一 getter**
   * （单一真值，每请求求值）。省略 = 未配置 hub 直连（`platform.whoami.hub_origins` 仍恒为 `[]`）。
   */
  hubOrigins?: () => readonly string[];
  /**
   * q-hub-health-csp-connect-src：hub **实际 bound** 主 origin 读取口；取不到 ⇒ `undefined`
   * ⇒ `platform.whoami` **省略** `hub_origin`（绝不填 config 派生值）。
   */
  hubOrigin?: () => string | undefined;
  /**
   * Q4-C：组合根注入的进程内优雅退出序列（含 lock.release + exit）；受理 defer 由 rpc 层保证。
   * 省略 = `gateway.shutdown` 回 not_found（与未知方法同，零表面）。
   */
  shutdown?: {
    /** gateway-lifecycle-notice（P3）：additive intent 透传（缺省 stop，旧停止方零变化）。 */
    handle: (input?: {
      intent?: 'stop' | 'restart';
      /** R-24／R-27：CLI 传入的动作 id（缺省由受理点自生成）；平台侧同 id 发射 stage。 */
      lifecycle_action_id?: string;
      /** 平台组件名（CLI 知道实例名时传入；缺省 main）。 */
      lifecycle_component_name?: string;
      /** 平台进程内派生的 actor（不从 params 取身份）。 */
      lifecycle_actor?: LifecycleStageActor;
    }) => Promise<void>;
    /** config gateway.remote_shutdown === true；缺省 false。 */
    remoteAllowed: boolean;
    /**
     * M2b（A 径①深径豁免，lead 裁 D）：本进程承载常驻主平台 server（组合根注入
     * isResidentServerTarget；缺省 false）。true ⇒ 闸 7：无 `server_stop:true` 旗标拒
     * （resident_server_exempt，指路 vessel server stop）；health.get 同位暴露 resident。
     */
    resident?: boolean;
    /**
     * R2（stop-epoch-restart-notice，additive）：本平台进程**当前世代**的 `started_at`
     * （ISO，与 `platform.pid` / fleet-index 同一个值）。`gateway.shutdown` 携
     * `target_started_at` 时用它校验；缺省/读不到 ⇒ 请求 no-op（fail-safe）。
     */
    started_at?: string;
  };
  /**
   * q-start-semantics：组合根注入的 down node 重拉序列（闭包捕获 supervisor + specs）。
   * 省略 = `gateway.nodes.respawn` 回 not_found（零表面，老 build 兼容）。
   * 与 shutdown 不同：**同步等 report**（begin+settle 有界），非 defer。
   */
  respawn?: {
    handle: () => Promise<PlatformRespawnReport>;
    /** config gateway.remote_respawn === true；缺省 false（独立于 remote_shutdown）。 */
    remoteAllowed: boolean;
  };
  /**
   * airline S2b：组合根注入的 machine 级 port 仲裁序列（闭包捕获塔台已仲裁 resolved
   * nodes + instance + platformPort）。省略 = `platform.nodes.allocatePort` 回 not_found
   * （零表面，老 build 兼容）。**同步等仲裁结果**（读时派生，非 defer）。仲裁单源留塔台
   * （设计 §9 约束①）；塔台死 ⇒ 本方法不可达 ⇒ 消费侧 S4 D1 disk 降级（本面不实现）。
   */
  allocatePort?: {
    handle: (input: {
      node_id?: string;
      instance?: string;
    }) => Promise<PlatformPortAllocationResult>;
    /** config gateway.remote_port_allocation === true；缺省 false（独立 opt-in）。 */
    remoteAllowed: boolean;
  };
  /**
   * Q4-C additive：反代密钥是否**已配置**（auth.proxySecretOk 未配置时恒 true，
   * 不足以作远程闸；远程 shutdown 必须 fail-closed 地要求已配置密钥的反代）。
   */
  proxySecretConfigured?: boolean;
  /**
   * R1.2 additive：**原始 socket 回环**（resolvePlatformAuth 同源 address 经
   * isLoopbackAddress 判定，先于 proxySecretOk 合取）。auth.loopback 是合取，
   * 不能直接当「非回环」谓词：经已配置反代的远程请求（socket 回环 + 密钥头）
   * 必须分类为 remote 过闸 3/4（K3）；反代部署的本机直连（无头）仍是 loopback。
   */
  socketLoopback: boolean;
}

function json(data: unknown, status: number, extra: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extra,
    },
  });
}

function success(
  id: string,
  result: unknown,
  extra: Record<string, string>,
  status = 200,
): Response {
  return json({ v: RPC_VERSION, id, ok: true, result }, status, extra);
}

function failure(
  id: string,
  code: PlatformRpcErrorCode,
  message: string,
  status: number,
  extra: Record<string, string>,
): Response {
  return json({ v: RPC_VERSION, id, ok: false, error: { code, message } }, status, extra);
}

function paramsRecord(params: unknown): Record<string, unknown> | null {
  if (params === undefined) return {};
  if (typeof params !== 'object' || params === null || Array.isArray(params)) return null;
  return params as Record<string, unknown>;
}

/**
 * 校验信封并分发。HTTP 语义：
 * - 信封错误 → 400；方法不存在 → 200 + `not_found`；
 * - `node_not_found` → 404；凭据来源不可读 → 503。
 */
export async function handlePlatformRpc(
  req: Request,
  ctx: PlatformRpcContext,
  extra: Record<string, string> = {},
): Promise<Response> {
  let text: string;
  try {
    text = await req.text();
  } catch {
    return failure('', 'invalid_params', 'Failed to read request body', 400, extra);
  }

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return failure('', 'invalid_params', 'Invalid JSON', 400, extra);
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return failure('', 'invalid_params', 'Request body must be an object', 400, extra);
  }
  const record = body as Record<string, unknown>;
  const id = typeof record.id === 'string' ? record.id : '';
  if (record.v !== RPC_VERSION) {
    return failure(id, 'invalid_params', 'v must be 1', 400, extra);
  }
  if (id === '') {
    return failure('', 'invalid_params', 'id is required', 400, extra);
  }
  if (typeof record.method !== 'string' || record.method === '') {
    return failure(id, 'invalid_params', 'method is required', 400, extra);
  }

  const request: RpcRequest = {
    v: RPC_VERSION,
    id,
    method: record.method,
    ...(record.params !== undefined ? { params: record.params } : {}),
  };

  switch (request.method) {
    case 'platform.nodes.list': {
      const nodes = await ctx.registry.list();
      return success(id, { nodes }, extra);
    }
    case 'platform.nodes.get': {
      const params = paramsRecord(request.params);
      if (params === null) {
        return failure(id, 'invalid_params', 'params must be an object', 400, extra);
      }
      const nodeId = params.node_id;
      if (nodeId !== undefined && typeof nodeId !== 'string') {
        return failure(id, 'invalid_params', 'node_id must be a string', 400, extra);
      }
      try {
        const node = await ctx.registry.get(nodeId);
        return success(id, { node }, extra);
      } catch (error) {
        if (error instanceof PlatformNodeNotFoundError) {
          return failure(id, 'node_not_found', 'Node not found', 404, extra);
        }
        return failure(id, 'node_unreachable', 'Node registry probe failed', 503, extra);
      }
    }
    case 'platform.nodes.credentials': {
      // 0.58：代理接管 browser→node 之后，下发 node token 只剩一个后果 —— 把长期凭据
      // 交给最不可信的执行环境。所以**代理开启时这个端点降级为 CLI/本地自动化专用**：
      // 必须出示平台 token（`mode === 'token'`），回环 socket 不再构成理由。
      //
      // 没有代理的部署保持逐字旧行为（含 0.55.1 的「未配置 token ⇒ 回环放行」迁移安全），
      // 因为关掉代理就是一个应当完整可用的老形态（`gateway.proxy_nodes: false`）。
      const proxyEnabled = ctx.proxy?.enabled === true;
      const unconfiguredLoopback = ctx.auth.loopback && !ctx.auth.tokenConfigured;
      if (ctx.auth.mode !== 'token' && (proxyEnabled || !unconfiguredLoopback)) {
        return failure(
          id,
          'platform_unauthorized',
          'platform_token_required: platform.nodes.credentials 只发给带平台 token 的客户端。' +
            (proxyEnabled
              ? '代理已开启（gateway.proxy_nodes），浏览器不需要也不应该拿 node token —— ' +
                '数据面请走 /nodes/<node_id>/ 前缀；这个端点现在只服务 CLI / 本地自动化。'
              : '浏览器请在连接设置里粘贴平台 token，脚本用 Authorization: Bearer <平台 token>；' +
                '令牌来自 gateway.token 或 gateway.token_env 指向的环境变量（不是 node token）。'),
          401,
          extra,
        );
      }
      const params = paramsRecord(request.params);
      if (params === null) {
        return failure(id, 'invalid_params', 'params must be an object', 400, extra);
      }
      const requestedNodeId = params.node_id;
      if (requestedNodeId !== undefined && typeof requestedNodeId !== 'string') {
        return failure(id, 'invalid_params', 'node_id must be a string', 400, extra);
      }
      // 省略 node_id：恰好一个节点 → 该节点（G1 兼容）；多节点 → 必须指定。
      if (requestedNodeId === undefined && ctx.registry.count() !== 1) {
        return failure(
          id,
          'invalid_params',
          'node_id is required when more than one node is registered',
          400,
          extra,
        );
      }
      let resolved: PlatformNodeCredential;
      try {
        resolved = ctx.resolveNodeCredential(requestedNodeId);
      } catch {
        // 不回显底层错误（可能含配置细节）；不缓存、不落盘。
        return failure(
          id,
          'platform_credentials_unavailable',
          'Node credentials are unavailable',
          503,
          extra,
        );
      }
      if (!resolved.found) {
        return failure(id, 'node_not_found', 'Node not found', 404, extra);
      }
      const token = resolved.token;
      const result =
        typeof token === 'string' && token !== ''
          ? { token, mode: 'token' as const }
          : { token: null, mode: 'none' as const };
      return success(id, result, extra);
    }
    case 'platform.whoami': {
      // 0.58：`proxy` 是**能力位**：前端据此决定「数据面走平台代理」还是「直连 node」。
      // 老前端忽略这个键，行为不变。
      const hubOrigin = ctx.hubOrigin?.();
      const result: PlatformWhoAmIResult = {
        authenticated: ctx.auth.mode === 'token',
        mode: ctx.auth.mode,
        proxy: {
          enabled: ctx.proxy?.enabled === true,
          base_path: ctx.proxy?.basePath ?? '/nodes',
        },
        // q-hub-health-csp-connect-src（additive）：与 CSP `connect-src` **同一 getter**
        // （单一真值）；恒为数组，未配置 hub 直连 = `[]`。`hub_origin` 取不到 ⇒ 省略该键。
        hub_origins: [...(ctx.hubOrigins?.() ?? [])],
        ...(hubOrigin !== undefined ? { hub_origin: hubOrigin } : {}),
      };
      return success(id, result, extra);
    }
    case 'platform.health.get': {
      return success(
        id,
        {
          status: 'ok',
          version: ctx.version,
          node_count: ctx.registry.count(),
          proxy: {
            enabled: ctx.proxy?.enabled === true,
            base_path: ctx.proxy?.basePath ?? '/nodes',
          },
          // M2b（A 径①远程豁免 UX，lead 裁 A）：additive 常驻位——远程 stop 据此早退
          // 指路（同本地豁免语义）；老客户端忽略此键行为不变；未注入 = false（per-fleet）。
          resident: ctx.shutdown?.resident === true,
        },
        extra,
      );
    }
    case 'gateway.shutdown': {
      // Q4-C：平台优雅关闭（只受理，镜像 node admin.ts 的 gateway.shutdown 形状）。
      // Windows 上外部 process.kill 是无条件终止（进程内信号处理器跑不到）⇒ 停止方
      // 先经本方法触发进程内退出序列（跑到 owned 池 stop），再等死；超时回退强杀。
      // 响应必须先于退出序列发出：handler 只**受理**（defer 一拍），真正的退出由
      // 组合根注入的闭包在下一拍执行。重复调用幂等（退出序列各 stop 均幂等）。
      const shutdown = ctx.shutdown;
      // R1.2：「非回环」谓词与 source 分类统一 isRemote —— 原始 socket 非回环，
      // 或经已配置反代（密钥头成立）。不用 auth.loopback（合取会把经反代的远程判成回环）。
      const isRemote =
        !ctx.socketLoopback || (ctx.proxySecretConfigured === true && ctx.auth.proxySecretOk);
      const source = isRemote ? 'remote' : 'loopback';
      // 闸 1：未注入 = 与未知方法完全相同（not_found 200，零表面，不打日志）。
      if (shutdown === undefined) {
        return failure(id, 'not_found', 'Unknown platform method', 200, extra);
      }
      // 闸 2：params 省略或空对象通过；非对象 → invalid_params（与 node params_schema 空对象同形）。
      if (paramsRecord(request.params) === null) {
        logEvent('warn', 'platform.shutdown.rejected', { code: 'invalid_params', source });
        return failure(id, 'invalid_params', 'params must be an object', 400, extra);
      }
      // 闸 3/4 先于闸 5：不向未授权远程调用者泄露 token 是否有效。
      // 闸 3：非回环必须显式 opt-in（gateway.remote_shutdown；缺省 false）。
      if (isRemote && !shutdown.remoteAllowed) {
        logEvent('warn', 'platform.shutdown.rejected', {
          code: 'remote_shutdown_disabled',
          source,
        });
        return failure(
          id,
          'platform_unauthorized',
          'remote_shutdown_disabled: 非回环 gateway.shutdown 未开启。配置 gateway.remote_shutdown: true ' +
            '并经已配置共享密钥的 TLS 反代访问；或 SSH 到主机跑 `vessel stop`（本机兜底）。',
          401,
          extra,
        );
      }
      // 闸 4：非回环必须经已配置密钥的 TLS 反代（fail-closed：proxySecretOk 未配置恒 true，不足以作闸）。
      if (isRemote && (ctx.proxySecretConfigured !== true || !ctx.auth.proxySecretOk)) {
        logEvent('warn', 'platform.shutdown.rejected', {
          code: 'remote_shutdown_requires_proxy',
          source,
        });
        return failure(
          id,
          'platform_unauthorized',
          'remote_shutdown_requires_proxy: 非回环 gateway.shutdown 必须经已配置共享密钥的 TLS 反代' +
            '（gateway.proxy_secret_env + 反代注入 X-Vessel-Proxy-Secret 头）；裸公网直连一律拒绝。',
          401,
          extra,
        );
      }
      // 闸 5：token 恒要求 —— 回环匿名 / 浏览器会话 cookie 一律拒，无迁移豁免。
      if (ctx.auth.mode !== 'token') {
        logEvent('warn', 'platform.shutdown.rejected', { code: 'shutdown_token_required', source });
        return failure(
          id,
          'platform_unauthorized',
          'shutdown_token_required: gateway.shutdown 需要 Authorization: Bearer <平台 token>' +
            '（gateway.token 或 gateway.token_env 的值；浏览器会话 cookie 不构成停止能力）。',
          401,
          extra,
        );
      }
      // 闸 6：受理日志（无 token）→ defer 一拍执行退出序列 → 响应先发出。
      // gateway-lifecycle-notice（P3）：additive intent 透传（缺省 stop；非法值拒绝，
      // 与 node admin.ts params_schema 枚举同口径）。
      const shutdownParams = paramsRecord(request.params) ?? {};
      let intent: 'stop' | 'restart' | undefined;
      if (shutdownParams.intent !== undefined) {
        if (shutdownParams.intent !== 'stop' && shutdownParams.intent !== 'restart') {
          logEvent('warn', 'platform.shutdown.rejected', { code: 'invalid_params', source });
          return failure(id, 'invalid_params', "intent must be 'stop' or 'restart'", 400, extra);
        }
        intent = shutdownParams.intent as 'stop' | 'restart';
      }
      // M2b（A 径①深径豁免，lead 裁 D）：additive server_stop 旗标校验（intent 同口径：
      // 非法值拒；缺省不传 = 旧停止方）。仅 vessel server stop/restart（commandFamily=
      // 'server'）传 true；舰队族/远程 stop/RPC 直调不传。
      const serverStop = shutdownParams.server_stop;
      if (serverStop !== undefined && typeof serverStop !== 'boolean') {
        logEvent('warn', 'platform.shutdown.rejected', { code: 'invalid_params', source });
        return failure(id, 'invalid_params', 'server_stop must be a boolean', 400, extra);
      }
      // R-24／R-27：action_id 由调用方（CLI）生成并贯穿到平台进程；直调缺省自生成。
      // 非法格式拒绝（受控形状，不让自由文本污染动作流）。
      let lifecycleActionId: string | undefined;
      if (shutdownParams.lifecycle_action_id !== undefined) {
        if (!isLifecycleActionId(shutdownParams.lifecycle_action_id)) {
          logEvent('warn', 'platform.shutdown.rejected', { code: 'invalid_params', source });
          return failure(
            id,
            'invalid_params',
            'lifecycle_action_id must match act_<12hex>',
            400,
            extra,
          );
        }
        lifecycleActionId = shutdownParams.lifecycle_action_id;
      }
      const rawComponentName = shutdownParams.lifecycle_component_name;
      const lifecycleComponentName =
        typeof rawComponentName === 'string' && rawComponentName.trim() !== ''
          ? rawComponentName.trim().slice(0, 64)
          : 'main';
      // 闸 7（六闸鉴权之后，不向未授权调用者泄露常驻位）：常驻主 server 只受理携旗标
      // 请求——vessel stop（local M1 早退/remote 早退）与 RPC 直调一律豁免拒绝，指路
      // vessel server stop。per-fleet（resident 未注入/false）无本闸，行为零回归。
      // SIGTERM/OS 终止走进程内退出序列不经 RPC，不受本闸影响。
      if (shutdown.resident === true && serverStop !== true) {
        logEvent('warn', 'platform.shutdown.rejected', { code: 'resident_server_exempt', source });
        return failure(
          id,
          'resident_server_exempt',
          'resident_server_exempt: 目标是常驻主平台 server，舰队 stop / RPC 直调不停常驻面。' +
            '停常驻 server 请用 `vessel server stop`（本机）；舰队面停请用目标舰队 dataDir 的 vessel stop。',
          409,
          extra,
        );
      }
      logEvent('info', 'platform.shutdown.accepted', { source });
      // R2（stop-epoch-restart-notice）：世代校验先于一切副作用。调用方观察到的
      // `target_started_at` 与本进程当前世代不符（或无法校验）⇒ 请求作废：
      // 不进退出序列、不算失败、不 kill，只回既有成功语义 + `expired:true`。
      const generation = checkShutdownGeneration(
        shutdownParams.target_started_at,
        shutdown.started_at,
      );
      // R3：请求发起面（缺省不落）。
      const trigger =
        shutdownParams.lifecycle_trigger !== undefined &&
        LIFECYCLE_TRIGGERS.includes(shutdownParams.lifecycle_trigger as LifecycleTrigger)
          ? (shutdownParams.lifecycle_trigger as LifecycleTrigger)
          : undefined;
      // R-24／R-27：受理拍 = 平台侧动作起点（stop_requested）。平台 RPC 按设计不映射
      // node principal（auth.ts 文件头）⇒ R-35 D4 fail-closed：actor=unknown＋
      // attribution_degraded，**不回落 human/main**；身份归因仍在 capability-audit。
      // action_id 与 CLI 同 id，跨进程可 join。
      const actionId = lifecycleActionId ?? newLifecycleActionId();
      const lifecycleActor = unattributedLifecycleActor(`platform:gateway.shutdown:${source}`);
      const stageEmitter = createLifecycleStageEmitter({
        actionId,
        actor: lifecycleActor,
        emit: (event) => {
          const level = event.outcome === 'failed' || event.outcome === 'partial' ? 'warn' : 'info';
          logEvent(level, LIFECYCLE_STAGE_EVENT, lifecycleStageFields(event));
        },
      });
      stageEmitter.emitStage({
        stage: 'stop_requested',
        component: { kind: 'platform', name: lifecycleComponentName },
        applied: generation !== 'expired',
        ...(trigger !== undefined ? { trigger } : {}),
      });
      if (generation === 'expired') {
        return success(id, { stopping: false, expired: true }, extra);
      }
      setTimeout(() => {
        // 退出序列自身的失败由组合根闭包记录；这里不吞进程退出（停止侧有强杀兜底）。
        void shutdown
          .handle({
            ...(intent !== undefined ? { intent } : {}),
            lifecycle_action_id: actionId,
            lifecycle_component_name: lifecycleComponentName,
            lifecycle_actor: lifecycleActor,
          })
          .catch(() => undefined);
      }, 0);
      return success(id, { stopping: true }, extra);
    }
    case 'gateway.nodes.respawn': {
      // q-start-semantics：平台活但 node down 时，explicit start 经本方法触活 daemon
      // 重跑 supervisor.begin（只 spawn down node，不触 platform 锁/pid）。六闸逐字
      // 复用 gateway.shutdown 的鉴权形状；差异 = **同步等 report**（begin+settle 有界，
      // 客户端 requestTimeoutMs 覆盖 settle 预算），非 defer 一拍。
      const respawn = ctx.respawn;
      // 「非回环」谓词与 shutdown 统一 isRemote（原始 socket 非回环，或经已配置反代）。
      const isRemote =
        !ctx.socketLoopback || (ctx.proxySecretConfigured === true && ctx.auth.proxySecretOk);
      const source = isRemote ? 'remote' : 'loopback';
      // 闸 1：未注入 = 与未知方法完全相同（not_found 200，零表面，不打日志）。
      if (respawn === undefined) {
        return failure(id, 'not_found', 'Unknown platform method', 200, extra);
      }
      // 闸 2：params 省略或空对象通过；非对象 → invalid_params。
      if (paramsRecord(request.params) === null) {
        logEvent('warn', 'platform.respawn.rejected', { code: 'invalid_params', source });
        return failure(id, 'invalid_params', 'params must be an object', 400, extra);
      }
      // 闸 3/4 先于闸 5：不向未授权远程调用者泄露 token 是否有效。
      // 闸 3：非回环必须显式 opt-in（gateway.remote_respawn；缺省 false，独立旗标）。
      if (isRemote && !respawn.remoteAllowed) {
        logEvent('warn', 'platform.respawn.rejected', {
          code: 'remote_respawn_disabled',
          source,
        });
        return failure(
          id,
          'platform_unauthorized',
          'remote_respawn_disabled: 非回环 gateway.nodes.respawn 未开启。配置 gateway.remote_respawn: true ' +
            '并经已配置共享密钥的 TLS 反代访问；或 SSH 到主机跑 `vessel gateway start`（本机兜底）。',
          401,
          extra,
        );
      }
      // 闸 4：非回环必须经已配置密钥的 TLS 反代（fail-closed）。
      if (isRemote && (ctx.proxySecretConfigured !== true || !ctx.auth.proxySecretOk)) {
        logEvent('warn', 'platform.respawn.rejected', {
          code: 'remote_respawn_requires_proxy',
          source,
        });
        return failure(
          id,
          'platform_unauthorized',
          'remote_respawn_requires_proxy: 非回环 gateway.nodes.respawn 必须经已配置共享密钥的 TLS 反代' +
            '（gateway.proxy_secret_env + 反代注入 X-Vessel-Proxy-Secret 头）；裸公网直连一律拒绝。',
          401,
          extra,
        );
      }
      // 闸 5：token 恒要求 —— 回环匿名 / 浏览器会话 cookie 一律拒，无迁移豁免。
      if (ctx.auth.mode !== 'token') {
        logEvent('warn', 'platform.respawn.rejected', { code: 'respawn_token_required', source });
        return failure(
          id,
          'platform_unauthorized',
          'respawn_token_required: gateway.nodes.respawn 需要 Authorization: Bearer <平台 token>' +
            '（gateway.token 或 gateway.token_env 的值；浏览器会话 cookie 不构成重拉能力）。',
          401,
          extra,
        );
      }
      // 闸 6：受理日志（无 token）→ 同步执行重拉 → 返回 report。
      logEvent('info', 'platform.respawn.accepted', { source });
      try {
        const report = await respawn.handle();
        return success(id, report, extra);
      } catch (error) {
        // handler 抛错（如本进程已在停止）：fail loud，不假成功。
        const message = error instanceof Error ? error.message : String(error);
        logEvent('warn', 'platform.respawn.failed', { source, message });
        return failure(id, 'internal', `gateway.nodes.respawn failed: ${message}`, 500, extra);
      }
    }
    case 'platform.nodes.allocatePort': {
      // airline S2b：machine 级 port 仲裁塔台面。node→塔台 port 请求〔node_id/instance〕
      // →塔台仲裁（复用组合根同源推导叶）→返 port。六闸逐字复用 gateway.nodes.respawn
      // 鉴权形状；差异 = 读时仲裁（同步等 allocation，非 defer）。塔台死⇒本方法不可达
      // （RPC fail）⇒消费侧 S4 D1 disk 降级径（本面不实现降级）。仲裁单源留塔台
      // （设计 §9 约束①/K6：node 侧只消费返回值、勿自仲裁、勿造第二真相源）。
      const allocatePort = ctx.allocatePort;
      // 「非回环」谓词与 shutdown/respawn 统一 isRemote（原始 socket 非回环，或经已配置反代）。
      const isRemote =
        !ctx.socketLoopback || (ctx.proxySecretConfigured === true && ctx.auth.proxySecretOk);
      const source = isRemote ? 'remote' : 'loopback';
      // 闸 1：未注入 = 与未知方法完全相同（not_found 200，零表面，不打日志）。
      if (allocatePort === undefined) {
        return failure(id, 'not_found', 'Unknown platform method', 200, extra);
      }
      // 闸 2：params 省略或空对象通过；非对象 → invalid_params。
      const allocParams = paramsRecord(request.params);
      if (allocParams === null) {
        logEvent('warn', 'platform.allocatePort.rejected', { code: 'invalid_params', source });
        return failure(id, 'invalid_params', 'params must be an object', 400, extra);
      }
      // 闸 3/4 先于闸 5：不向未授权远程调用者泄露 token 是否有效。
      // 闸 3：非回环必须显式 opt-in（gateway.remote_port_allocation；缺省 false）。
      if (isRemote && !allocatePort.remoteAllowed) {
        logEvent('warn', 'platform.allocatePort.rejected', {
          code: 'remote_port_allocation_disabled',
          source,
        });
        return failure(
          id,
          'platform_unauthorized',
          'remote_port_allocation_disabled: 非回环 platform.nodes.allocatePort 未开启。配置 gateway.remote_port_allocation: true ' +
            '并经已配置共享密钥的 TLS 反代访问；或在本机（回环）跑 port 仲裁。',
          401,
          extra,
        );
      }
      // 闸 4：非回环必须经已配置密钥的 TLS 反代（fail-closed）。
      if (isRemote && (ctx.proxySecretConfigured !== true || !ctx.auth.proxySecretOk)) {
        logEvent('warn', 'platform.allocatePort.rejected', {
          code: 'remote_port_allocation_requires_proxy',
          source,
        });
        return failure(
          id,
          'platform_unauthorized',
          'remote_port_allocation_requires_proxy: 非回环 platform.nodes.allocatePort 必须经已配置共享密钥的 TLS 反代' +
            '（gateway.proxy_secret_env + 反代注入 X-Vessel-Proxy-Secret 头）；裸公网直连一律拒绝。',
          401,
          extra,
        );
      }
      // 闸 5：token 恒要求 —— 回环匿名 / 浏览器会话 cookie 一律拒，无迁移豁免。
      if (ctx.auth.mode !== 'token') {
        logEvent('warn', 'platform.allocatePort.rejected', {
          code: 'allocate_port_token_required',
          source,
        });
        return failure(
          id,
          'platform_unauthorized',
          'allocate_port_token_required: platform.nodes.allocatePort 需要 Authorization: Bearer <平台 token>' +
            '（gateway.token 或 gateway.token_env 的值；浏览器会话 cookie 不构成 port 仲裁能力）。',
          401,
          extra,
        );
      }
      // params 字段校验：node_id / instance 可选字符串（省略 node_id ⇒ 恰好一个节点，
      // 与 platform.nodes.credentials 同口径；多节点必须指定）。
      const nodeIdParam = allocParams.node_id;
      if (nodeIdParam !== undefined && typeof nodeIdParam !== 'string') {
        return failure(id, 'invalid_params', 'node_id must be a string', 400, extra);
      }
      const instanceParam = allocParams.instance;
      if (instanceParam !== undefined && typeof instanceParam !== 'string') {
        return failure(id, 'invalid_params', 'instance must be a string', 400, extra);
      }
      // 闸 6：受理日志（无 token）→ 同步仲裁 → 返回 allocation。
      logEvent('info', 'platform.allocatePort.accepted', { source });
      let result: PlatformPortAllocationResult;
      try {
        result = await allocatePort.handle({
          ...(nodeIdParam !== undefined ? { node_id: nodeIdParam } : {}),
          ...(instanceParam !== undefined ? { instance: instanceParam } : {}),
        });
      } catch (error) {
        // handler 抛错（如 registry 不可读）：fail loud，不假成功。
        const message = error instanceof Error ? error.message : String(error);
        logEvent('warn', 'platform.allocatePort.failed', { source, message });
        return failure(
          id,
          'internal',
          `platform.nodes.allocatePort failed: ${message}`,
          500,
          extra,
        );
      }
      if (result.ok) {
        return success(id, result.allocation, extra);
      }
      const status =
        result.code === 'node_not_found' ? 404 : result.code === 'port_conflict' ? 409 : 400;
      logEvent('warn', 'platform.allocatePort.rejected', { code: result.code, source });
      return failure(id, result.code, result.message, status, extra);
    }
    case 'capabilities.list': {
      // q-manifest-first P2②（用户裁 A additive）：平台方法 manifest——从 allowlist
      // 同源生成（不手抄第二份清单），注入状态显形。三因可分辨：
      // - 老 build（无本方法）→ default not_found；
      // - 未注入 shutdown/respawn → 本方法 ok，对应条目 injected:false；
      // - 打错目标 → node /v1/rpc manifest 是 canonical 方法面（无 platform.*），
      //   平台 manifest 是 platform.* + gateway.shutdown/respawn（无 node 方法）。
      // 形状 = DECISION-010 §2.3 冻结 CapabilityManifest（tools/plugins 平台恒空）
      // + 方法条目 additive `injected` 键（旧客户端忽略未知键，零影响）。
      // 鉴权照 platform.health.get 先例：上游 dataGate 统一闸，switch 内无附加闸。
      if (paramsRecord(request.params) === null) {
        return failure(id, 'invalid_params', 'params must be an object', 400, extra);
      }
      return success(
        id,
        {
          version: ctx.version,
          config_schema_version: 1,
          methods: PLATFORM_RPC_METHODS.map((name) => ({
            name,
            permission:
              name === 'gateway.shutdown' ||
              name === 'gateway.nodes.respawn' ||
              name === 'platform.nodes.allocatePort'
                ? ('admin' as const)
                : ('read' as const),
            injected:
              name === 'gateway.shutdown'
                ? ctx.shutdown !== undefined
                : name === 'gateway.nodes.respawn'
                  ? ctx.respawn !== undefined
                  : name === 'platform.nodes.allocatePort'
                    ? ctx.allocatePort !== undefined
                    : true,
          })),
          tools: [],
          plugins: [],
        },
        extra,
      );
    }
    default:
      // 未列出的方法（含任意 node 方法名）一律 not_found，不触达 node dispatcher。
      return failure(id, 'not_found', 'Unknown platform method', 200, extra);
  }
}
