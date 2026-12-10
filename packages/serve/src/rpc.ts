/**
 * RPC 信封、方法表与 capability manifest（0.5 E10/E11 / A-3 §10.1–§10.3）。
 *
 * HTTP `POST /v1/rpc` 与 WS `kind:'req'` 共用同一分发表；旧 REST 端点是适配器。
 * 方法级错误一律封装在 `ok:false` 中（HTTP 200）；传输/信封错误才用 4xx。
 *
 * @module @vessel-agent/serve/rpc
 */

import type { PrincipalScope } from '@vessel-agent/config';
import {
  errorSummary,
  type FrozenRpcCode,
  firstStackFrame,
  lookupErrorCode,
  type RunEvent,
} from '@vessel-agent/core';
import { PROTOCOL_VERSION } from './protocol.js';
import type { RpcTimingSample } from './rpc-timing.js';

/**
 * @deprecated 版本常量唯一来源是 `PROTOCOL_VERSION`；此导出仅为兼容旧导入。
 */
export const RPC_VERSION = PROTOCOL_VERSION;

/**
 * 冻结错误码（A-3 §10.2）。q-error-e1 起单源在 core `types/error-registry.ts`
 * （FROZEN_RPC_ERROR_CODES），本联合与根 `src/rpc/types.ts` 白名单都从它派生，
 * 不再手抄（逐码历史注释见 core 注册表）。additive 追加：method_not_found
 * （用户裁定①，未知 RPC 方法专用；not_found 拆义 D4）。
 */
export type RpcErrorCode = FrozenRpcCode;

/** 方法权限（manifest 同名字段） */
export type MethodPermission = 'read' | 'write' | 'admin';

/** 请求信封 */
export interface RpcRequest {
  v: 1;
  id: string;
  method: string;
  params?: unknown;
}

/** 失败载荷 */
export interface RpcErrorBody {
  code: RpcErrorCode;
  message: string;
  details?: unknown;
}

/** 成功响应 */
export interface RpcSuccessResponse {
  v: 1;
  id: string;
  ok: true;
  result: unknown;
}

/** 失败响应 */
export interface RpcFailureResponse {
  v: 1;
  id: string;
  ok: false;
  error: RpcErrorBody;
}

/** 响应信封 */
export type RpcResponse = RpcSuccessResponse | RpcFailureResponse;

/** 方法级错误 */
export class RpcError extends Error {
  readonly code: RpcErrorCode;
  readonly details?: unknown;

  constructor(code: RpcErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

/** 单次分发的上下文 */
export interface RpcMethodContext {
  /** 由 token 解析出的 principal（0.49 T4：无 tenant 维度） */
  principal: {
    role: MethodPermission;
    /** S5：动态 token 的 scope；静态 token 缺省 */
    scope?: PrincipalScope;
    /** S5：control token 的 team 限制 */
    team_id?: string;
    /** S5：吊销 / 关闭 WS 用 */
    token_id?: string;
    /** S5：token 绑定的 hub */
    hub_id?: string;
    /**
     * 合成传输（loopback owner）携带的 agent 身份。
     *
     * 缺省（gateway / team token）表示人类调用者，handler 以 `human` 作为
     * from / viewer；owner 传输填 root owner id，恢复 private 可见性与回复路径。
     */
    agent_id?: string;
    /**
     * 匿名打标（P0 微批 2a，additive）：鉴权层单源打标（`resolveGatewayAuth` 的
     * `anonymous` / `resolveLocalPrincipal` 无凭据兜底），经 `makeMethodContext` 逐字透传。
     * 只供审计归属区分 `human-anonymous` 与 `human`；**不得用于授权判定**。
     */
    anonymous?: boolean;
    /**
     * 通道标（AP-1/Q4，additive）：经平台代理（`x-vessel-via` 头存在）时打 `'proxy'`。
     * 只用于**收紧**人类特权判定，不得用于放宽。
     */
    channel?: 'proxy';
  };
  isAdmin: boolean;
  connection: 'http' | 'ws' | 'local';
  /** 请求信封 id（q-error-e2 §3.7，additive）：dispatcher 注入，correlation 根 */
  request_id?: string;
  /** 方法名（q-error-e2 §3.7，additive）：dispatcher 注入 */
  method?: string;
}

/** 方法处理函数 */
export type RpcHandler = (
  params: Record<string, unknown>,
  ctx: RpcMethodContext,
) => unknown | Promise<unknown>;

/** 方法描述（manifest 与分发表同源） */
export interface RpcMethodDefinition {
  name: string;
  permission: MethodPermission;
  params_schema?: Record<string, unknown>;
  result_schema?: Record<string, unknown>;
  handler: RpcHandler;
}

/** 方法表 */
export interface RpcMethodTable {
  methods: RpcMethodDefinition[];
  byName: Map<string, RpcMethodDefinition>;
}

/** 定义并冻结方法表；重名直接抛错（启动期失败） */
export function defineMethods(methods: RpcMethodDefinition[]): RpcMethodTable {
  const byName = new Map<string, RpcMethodDefinition>();
  for (const method of methods) {
    if (byName.has(method.name)) {
      throw new Error(`Duplicate RPC method: ${method.name}`);
    }
    byName.set(method.name, method);
  }
  return { methods, byName };
}

/** capability manifest（DECISION-010 §2.3 冻结形状） */
export interface CapabilityManifest {
  version: string;
  config_schema_version: number;
  methods: Array<{
    name: string;
    params_schema?: unknown;
    result_schema?: unknown;
    permission: MethodPermission;
  }>;
  tools: Array<{ name: string; description?: string }>;
  plugins: Array<{ name: string; enabled: boolean }>;
}

/** 从方法表生成 manifest；不允许手抄第二份方法清单 */
export function buildCapabilityManifest(input: {
  version: string;
  table: RpcMethodTable;
  tools?: Array<{ name: string; description?: string }>;
  plugins?: Array<{ name: string; enabled: boolean }>;
}): CapabilityManifest {
  return {
    version: input.version,
    config_schema_version: 1,
    methods: input.table.methods.map((method) => ({
      name: method.name,
      ...(method.params_schema !== undefined ? { params_schema: method.params_schema } : {}),
      ...(method.result_schema !== undefined ? { result_schema: method.result_schema } : {}),
      permission: method.permission,
    })),
    tools: input.tools ?? [],
    plugins: input.plugins ?? [],
  };
}

/** 外部 RPC 客户端形状（与 asm `RpcDispatcher` 结构一致） */
export type RpcDispatcher = (request: RpcRequest) => Promise<RpcResponse>;

/**
 * 动态方法源（0.43 plugin）：静态表未命中时回退到这里。
 * 静态方法始终优先；实现必须在 `list()` 中只返回当前已注册的方法。
 */
export interface RpcDynamicMethodSource {
  resolve(name: string): RpcMethodDefinition | undefined;
  list(): RpcMethodDefinition[];
}

/** 分发器选项 */
export interface CreateRpcDispatcherOptions {
  table: RpcMethodTable;
  /** 可选：`plugin.<id>.<name>` 等运行期注册的方法。 */
  dynamic?: RpcDynamicMethodSource;
  /** LocalRpcClient 使用的 principal（进程内嵌） */
  localPrincipal: RpcMethodContext['principal'];
  /** 由 gateway 提供：组装单次分发上下文 */
  makeContext: (
    method: RpcMethodDefinition,
    params: Record<string, unknown>,
    principal: RpcMethodContext['principal'],
    connection: RpcMethodContext['connection'],
  ) => RpcMethodContext;
  /** manifest 生成所需的动态部分 */
  describe?: () => { tools?: CapabilityManifest['tools']; plugins?: CapabilityManifest['plugins'] };
  version?: string;
  /**
   * 结果校验失败时回调（gateway 用它发布 `rpc.result_invalid`）。
   * 回调异常不得影响错误响应。
   */
  onResultInvalid?: (violation: { method: string; path: string }) => void;
  /**
   * additive（perf-rpc-tool 测量工具）：RPC handler 计时埋点。
   *
   * 缺省不注入 ⇒ 分发路径逐字节不变（不取时钟、不调用任何回调）。注入后每次
   * **进入 handler** 的分发产出一条 `{method, duration_ms, ok}`：窗口是
   * 「handler 调用 → 返回/抛错」（结果校验失败算 `ok:false`），**不含**参数校验 /
   * 权限拒绝等早退分支，也不含任何参数或结果内容。回调异常被吞掉，绝不影响响应。
   */
  onTiming?: (sample: RpcTimingSample) => void;
}

/** 分发器 */
export interface RpcDispatcherHandle {
  /** 供 asm LocalRpcClient 注入 ctx.rpc（本地 principal） */
  dispatch: RpcDispatcher;
  /** HTTP / WS 用：principal 已由 token 解析 */
  dispatchFor: (
    request: RpcRequest,
    principal: RpcMethodContext['principal'],
    connection: RpcMethodContext['connection'],
  ) => Promise<RpcResponse>;
  manifest: () => CapabilityManifest;
}

/** 角色等级；REST 控制面与 RPC 方法表共用，避免第二套权限判断。 */
export const ROLE_RANK: Record<MethodPermission, number> = { read: 1, write: 2, admin: 3 };

/**
 * S5：动态 token scope 的方法白名单。
 *
 * 规则在 rank 检查**之前**应用；`admin` 与缺省 scope（静态 token）保持原
 * rank 语义不变。不新增 role 字符串，也不改 `ROLE_RANK`。
 */
const VIEW_SCOPE_METHODS: ReadonlySet<string> = new Set(['health.get', 'capabilities.list']);
const CONTROL_SCOPE_METHODS: ReadonlySet<string> = new Set([
  'health.get',
  'capabilities.list',
  'teams.list',
  'teams.get',
  'teams.post',
  // S10.3：team-scoped token 只能更新 / 归档自己的 team；create 不在白名单。
  'teams.update',
  'teams.archive',
  // 0.27：team-scoped token 只能冻结 / 解冻自己的 team（handler 再校验 team_id）。
  'teams.spawnFrozen',
  // 0.26：team-scoped token 只能对同 team 成员 send / dispatch
  // （handler 逐条校验 team_id；create 仍不在白名单）。
  'agents.send',
  'agents.dispatch',
  // CREATE-0.39：handler 校验 agent / 源 session 同 team。
  'sessions.create',
  'events.subscribe',
  'interactions.list',
  'permission.respond',
  'ask.respond',
  'notify.ack',
]);

/**
 * agent/team-scoped 凭据（scope:'team'，读可见性域）的方法白名单（AW-1 安全硬项）。
 *
 * **必须显式收口**：scopeAllowlist 对未知 scope 返回 null（沿用 rank）⇒ 若不增 'team'
 * case，role:'read' 的 team-scoped 凭据会按 rank 全量放行 read 方法（无 team 白名单）。
 *
 * 成员只取**经 canonical P0 谓词**（canReadSession／filterVisible ⇒ decide，已接入
 * isTeamScopedReadPrincipal 做同 team 过滤）的直接 id 读方法 ＋ 无会话数据的基础面：
 * - sessions.get／events／composition 经 canReadSession；sessions.search 经 filterVisible；
 * - auth.whoami／health.get／capabilities.list 不暴露会话内容。
 *
 * **故意排除 sessions.list**：它走 bindingViewerOf＋listSessions（**非 decide 路径**），
 * 批1 未对其做 scope:'team' 的 team 过滤 ⇒ 纳入会有跨 team 泄漏风险。其 team 过滤归
 * 批2（工具面）；本批 fail-closed 不放行。allow_global／types-only 由 canUseGlobal=false
 * 拒绝（agent_id 在场／非 human），变更类方法不在白名单且 rank>read 双重拒绝。
 */
const TEAM_SCOPE_METHODS: ReadonlySet<string> = new Set([
  'health.get',
  'capabilities.list',
  'auth.whoami',
  'sessions.get',
  'sessions.events',
  'sessions.composition',
  'sessions.search',
]);

/** scope 的方法白名单；返回 null 表示沿用 rank 检查（admin / 缺省）。 */
function scopeAllowlist(scope: PrincipalScope | undefined): ReadonlySet<string> | null {
  switch (scope) {
    case 'view':
      return VIEW_SCOPE_METHODS;
    case 'exchange':
      return VIEW_SCOPE_METHODS;
    case 'control':
      return CONTROL_SCOPE_METHODS;
    case 'team':
      return TEAM_SCOPE_METHODS;
    default:
      return null;
  }
}

/**
 * S5：principal 是否为按 team 收窄的 control token。
 * 只有 `scope === 'control'` 且带非空 `team_id` 时成立；调用方据此做
 * team 过滤，映射不可用时 fail-closed。
 */
export function isTeamScopedPrincipal(
  principal: Pick<RpcMethodContext['principal'], 'scope' | 'team_id'>,
): boolean {
  return (
    principal.scope === 'control' &&
    typeof principal.team_id === 'string' &&
    principal.team_id.length > 0
  );
}

/**
 * agent/team-scoped 凭据是否为按 team 收窄的**读可见性** principal（AW-1／设计 §8.1）。
 *
 * 只有 `scope === 'team'` 且带非空 `team_id` 时成立；调用方（decide）据此做同 team
 * 过滤，映射不可用时 fail-closed。**与 isTeamScopedPrincipal（control 控制面）并列、
 * 互不复用**：control 谓词逐字不变（control 路径零回归）；本谓词镜像其形状
 * （typeof string && length>0，严格 fail-closed），仅 scope 判据换为 'team'。
 *
 * 签发强制 team_id（条件 4）⇒ 合法 team-scoped 凭据恒有非空 team_id；缺 team_id 的
 * 畸形 principal 不成立本谓词（与 control 同口径），由签发侧拒签兜底。
 */
export function isTeamScopedReadPrincipal(
  principal: Pick<RpcMethodContext['principal'], 'scope' | 'team_id'>,
): boolean {
  return (
    principal.scope === 'team' &&
    typeof principal.team_id === 'string' &&
    principal.team_id.length > 0
  );
}

/** principal 是否达到所需权限（未知角色按 read 处理）。 */
export function hasPermission(
  role: MethodPermission | string | undefined,
  required: MethodPermission,
): boolean {
  const rank = ROLE_RANK[role as MethodPermission] ?? ROLE_RANK.read;
  return rank >= ROLE_RANK[required];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 校验失败的位置与人类可读信息 */
export interface SchemaViolation {
  /** 失败字段的 JSON 路径（例如 `result.value`） */
  path: string;
  message: string;
}

/** 最小 JSON Schema 校验（只支持本仓库 manifest 用到的子集） */
export function validateParams(
  schema: Record<string, unknown> | undefined,
  value: unknown,
): string | null {
  if (schema === undefined) {
    return value === undefined || isRecord(value) ? null : 'params must be an object';
  }
  return validateValue(schema, value, 'params')?.message ?? null;
}

/** 结果校验：返回失败路径；schema 缺失时视为通过（覆盖率由测试保证）。 */
export function validateResult(
  schema: Record<string, unknown> | undefined,
  value: unknown,
): SchemaViolation | null {
  if (schema === undefined) return null;
  return validateValue(schema, value, 'result');
}

function validateValue(
  schema: Record<string, unknown>,
  value: unknown,
  path: string,
): SchemaViolation | null {
  const type = schema.type;
  if (type === 'object') {
    if (!isRecord(value)) return { path, message: `${path} must be an object` };
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const key of required) {
      if (typeof key === 'string' && !(key in value)) {
        return { path: `${path}.${key}`, message: `${path}.${key} is required` };
      }
    }
    const properties = isRecord(schema.properties) ? schema.properties : {};
    for (const [key, child] of Object.entries(properties)) {
      if (!(key in value)) continue;
      if (!isRecord(child)) continue;
      const failure = validateValue(child, value[key], `${path}.${key}`);
      if (failure !== null) return failure;
    }
    return null;
  }
  if (type === 'array') {
    if (!Array.isArray(value)) return { path, message: `${path} must be an array` };
    const items = isRecord(schema.items) ? schema.items : undefined;
    if (items) {
      for (let index = 0; index < value.length; index += 1) {
        const failure = validateValue(items, value[index], `${path}[${index}]`);
        if (failure !== null) return failure;
      }
    }
    return null;
  }
  if (type === 'string') {
    if (typeof value !== 'string') return { path, message: `${path} must be a string` };
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      return { path, message: `${path} is too short` };
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      return { path, message: `${path} is too long` };
    }
    if (typeof schema.pattern === 'string') {
      try {
        if (!new RegExp(schema.pattern).test(value)) {
          return { path, message: `${path} has an invalid format` };
        }
      } catch {
        return null;
      }
    }
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
      return { path, message: `${path} must be one of ${schema.enum.join(', ')}` };
    }
    return null;
  }
  if (type === 'number' || type === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return { path, message: `${path} must be a number` };
    }
    if (type === 'integer' && !Number.isInteger(value)) {
      return { path, message: `${path} must be an integer` };
    }
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      return { path, message: `${path} must be >= ${schema.minimum}` };
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      return { path, message: `${path} must be <= ${schema.maximum}` };
    }
    return null;
  }
  if (type === 'boolean') {
    return typeof value === 'boolean' ? null : { path, message: `${path} must be a boolean` };
  }
  return null;
}

function normalizeParams(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new RpcError('invalid_params', 'params must be an object');
  return value;
}

function failure(id: string, error: RpcErrorBody): RpcFailureResponse {
  return { v: PROTOCOL_VERSION, id, ok: false, error };
}

/**
 * E2 §3.3 定位字段（裁定⑤）：error_id/operation/cause 摘要/at 单行上 wire（details），
 * stack 全文不上 wire。errorSummary 兜底 id 不可枚举 stamp 回错误对象（裁定 G）。
 */
function locationDetails(error: unknown): Record<string, unknown> {
  const summary = errorSummary(error);
  const fields: Record<string, unknown> = { error_id: summary.error_id };
  if (summary.id_origin === 'summary') fields.id_origin = 'summary';
  if (typeof error === 'object' && error !== null) {
    const operation = (error as { operation?: unknown }).operation;
    if (typeof operation === 'string' && operation.length > 0) fields.operation = operation;
    const at = (error as { at?: unknown }).at;
    if (typeof at === 'string' && at.length > 0) fields.at = at;
    else if (error instanceof Error) {
      const frame = firstStackFrame(error.stack);
      if (frame !== undefined) fields.at = frame;
    }
  }
  if (summary.chain.length > 0) fields.cause = summary.chain;
  return fields;
}

function toErrorBody(error: unknown): RpcErrorBody {
  if (error instanceof RpcError) {
    // details 已携 source 定位字段（mapSessionControlError）时优先沿用（同一事故 id）。
    const location = locationDetails(error);
    const details =
      typeof error.details === 'object' && error.details !== null && !Array.isArray(error.details)
        ? { ...location, ...(error.details as Record<string, unknown>) }
        : error.details === undefined
          ? location
          : error.details;
    return {
      code: error.code,
      message: error.message,
      ...(details !== undefined ? { details } : {}),
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  const rawCode = (error as { code?: unknown }).code;
  const domainCode =
    typeof rawCode === 'string' && /^[a-z][a-z0-9_]*$/.test(rawCode) ? rawCode : undefined;
  const mapped = mapExternalErrorCode(rawCode);
  // q-error-e1（D2 边界保真）：details additive 携带 domain_code/classified_by，
  // 稳定领域码不再死在最后一跳。q-error-e2：additive error_id/operation/cause/at。
  const location = locationDetails(error);
  if (mapped !== null && domainCode !== undefined) {
    return {
      code: mapped,
      message,
      details: { ...location, domain_code: domainCode, classified_by: 'registry' },
    };
  }
  if (domainCode !== undefined) {
    // 未注册码兜底 internal，标 registry-miss（可观测漂移信号）。
    return {
      code: 'internal',
      message,
      details: { ...location, domain_code: domainCode, classified_by: 'registry-miss' },
    };
  }
  return { code: 'internal', message, details: { ...location, classified_by: 'message' } };
}

/**
 * 外部错误码 → 冻结码（q-error-e1：原白名单 switch 收敛为查单一注册表）。
 * 冻结码登记 rpcCode=自身（放行）；领域码按注册表唯一映射口；无映射返回 null。
 */
function mapExternalErrorCode(code: unknown): RpcErrorCode | null {
  if (typeof code !== 'string' || !/^[a-z][a-z0-9_]*$/.test(code)) return null;
  return lookupErrorCode(code)?.rpcCode ?? null;
}

/** 创建分发器；方法表在启动期冻结 */
export function createRpcDispatcher(options: CreateRpcDispatcherOptions): RpcDispatcherHandle {
  const { table, makeContext } = options;

  async function dispatchFor(
    request: RpcRequest,
    principal: RpcMethodContext['principal'],
    connection: RpcMethodContext['connection'],
  ): Promise<RpcResponse> {
    const id = typeof request.id === 'string' ? request.id : '';
    // 静态方法优先；动态源（plugin.*）只在静态表未命中时解析。
    const method = table.byName.get(request.method) ?? options.dynamic?.resolve(request.method);
    if (!method) {
      // q-error-e1（D4 / 用户裁定①）：未知方法专用 method_not_found，不再与
      // 资源不存在/能力未注入共用 not_found（F3.2 三义重载根修）。
      return failure(id, {
        code: 'method_not_found',
        message: `Unknown method: ${request.method}`,
        details: { method: request.method },
      });
    }

    let params: Record<string, unknown>;
    try {
      params = normalizeParams(request.params);
      const invalid = validateParams(method.params_schema, params);
      if (invalid !== null) throw new RpcError('invalid_params', invalid);
    } catch (error) {
      return failure(id, toErrorBody(error));
    }

    let ctx: RpcMethodContext;
    try {
      ctx = makeContext(method, params, principal, connection);
    } catch (error) {
      return failure(id, toErrorBody(error));
    }
    // E2 §3.7：correlation 显式字段（裁定④，不用 AsyncLocalStorage）。
    if (id.length > 0) ctx.request_id = id;
    ctx.method = method.name;

    // S5：动态 token scope 白名单先于 rank 检查；admin / 缺省 scope 不受影响。
    const allowlist = scopeAllowlist(principal.scope);
    if (allowlist !== null && !allowlist.has(method.name)) {
      return failure(id, {
        code: 'forbidden',
        message: `Method ${method.name} is not allowed for scope ${principal.scope}`,
        details: { method: method.name, scope: principal.scope },
      });
    }

    const rank = ROLE_RANK[principal.role] ?? 1;
    if (rank < ROLE_RANK[method.permission]) {
      return failure(id, {
        code: 'forbidden',
        message: `Method ${method.name} requires ${method.permission} permission`,
        details: { method: method.name, required: method.permission },
      });
    }

    const timing = options.onTiming;
    const startedAt = timing === undefined ? 0 : performance.now();
    /** 计时窗口 = handler 调用；结果校验失败也算失败样本（不编造成功）。 */
    let handlerOk = true;
    const emitTiming = (): void => {
      if (timing === undefined) return;
      try {
        timing({ method: method.name, duration_ms: performance.now() - startedAt, ok: handlerOk });
      } catch {
        // 埋点异常不影响 RPC 响应（与 onResultInvalid 同口径）。
      }
    };

    try {
      const result = (await method.handler(params, ctx)) ?? null;
      // 生产默认关闭；测试与 qa 探针用 VESSEL_VALIDATE_RESULTS=1 打开。
      if (process.env.VESSEL_VALIDATE_RESULTS === '1' && method.result_schema !== undefined) {
        const violation = validateResult(method.result_schema, result);
        if (violation !== null) {
          try {
            options.onResultInvalid?.({ method: method.name, path: violation.path });
          } catch {
            // 事件发布失败不影响错误返回
          }
          handlerOk = false;
          return failure(id, {
            code: 'internal',
            message: 'RPC result failed schema validation',
            // 只暴露 method/path，绝不回传 payload。
            details: { method: method.name, path: violation.path },
          });
        }
      }
      return { v: PROTOCOL_VERSION, id, ok: true, result };
    } catch (error) {
      handlerOk = false;
      return failure(id, toErrorBody(error));
    } finally {
      emitTiming();
    }
  }

  const dispatch: RpcDispatcher = (request) =>
    dispatchFor(request, options.localPrincipal, 'local');

  /** manifest 与分发同源：静态方法 + 当前动态方法（静态重名时静态胜出）。 */
  function manifestTable(): RpcMethodTable {
    const dynamic = options.dynamic?.list() ?? [];
    if (dynamic.length === 0) return table;
    return {
      methods: [...table.methods, ...dynamic.filter((method) => !table.byName.has(method.name))],
      byName: table.byName,
    };
  }

  return {
    dispatch,
    dispatchFor,
    manifest: () =>
      buildCapabilityManifest({
        version: options.version ?? '0.0.0',
        table: manifestTable(),
        ...(options.describe?.().tools !== undefined ? { tools: options.describe?.().tools } : {}),
        ...(options.describe?.().plugins !== undefined
          ? { plugins: options.describe?.().plugins }
          : {}),
      }),
  };
}

/** 事件通知（RPC subscribe 回调，A-3 §10.3） */
export interface RpcEventNotification {
  method: 'events.event';
  params: RunEvent;
}

/** 订阅帧编码：供 WS/SSE 客户端复用 */
export function toEventNotification(event: RunEvent): RpcEventNotification {
  return { method: 'events.event', params: event };
}
