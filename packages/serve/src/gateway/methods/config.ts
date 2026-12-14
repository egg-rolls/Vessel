/**
 * config.* / health.get / capabilities.list 与工具、插件目录方法。
 *
 * @module @vessel-agent/serve
 */

import { createHash } from 'node:crypto';
import {
  classifyConfigKey,
  configValueDiff,
  DEFAULT_ENV_CADENCE,
  deepEqualValues,
  omitConfigPath,
  PINNED_REQUEST_SCOPES,
  readConfigValueByPath,
  redactApprovalValue,
  redactConfig,
  redactSourcePaths,
  type VesselConfig,
} from '@vessel-agent/config';
import {
  ENV_CADENCE_VALUES,
  ENV_CHANNEL_VALUES,
  loggingEnvOverrides,
  type PluginHost,
} from '@vessel-agent/core';
import type { AgentControlLike } from '../../agent-control.js';
import type {
  CapabilityAuditEntry,
  CapabilityAuditServerEnvItem,
  CapabilityAuditWriterRole,
} from '../../capability-audit.js';
import { principalAuditKey } from '../../engine-audit.js';
import type { PluginCatalogItem } from '../../plugin-host/catalog.js';
import type {
  PluginListMetadata,
  PluginReloadResult,
  PluginRenderContributions,
} from '../../plugin-host/types.js';
import type { NodeInfo, ProtocolInfo, ToolInfo } from '../../protocol.js';
import {
  buildCapabilityManifest,
  RpcError,
  type RpcMethodContext,
  type RpcMethodDefinition,
  type RpcMethodTable,
} from '../../rpc.js';
import type { RpcTimingSnapshot } from '../../rpc-timing.js';
import type { ConfigGatewayOptionsLike } from '../../tenant.js';
import { optionalStringParam, stringParam } from './common.js';
import { runtimeSnapshotSchema, stringListSchema } from './schemas.js';

/** `config.set` 可写键（与 CLI `vessel config set` 的白名单一致）。 */
const BOOLEAN_KEYS: ReadonlySet<string> = new Set([
  'ui.showReasoning',
  'ui.showInternalEvents',
  // q-msg-visibility：消息显示五 toggle（system 未配置时消费方回退 ui.showInternalEvents）。
  'ui.messageVisibility.reasoning',
  'ui.messageVisibility.tools',
  'ui.messageVisibility.environment',
  'ui.messageVisibility.source',
  'ui.messageVisibility.system',
  // 0.51：Web「可见性」分组的开关，与 ui.showInternalEvents 同一写路径。
  'ui.showArchived',
  // q-retired-session-toggle：会话卡片列表是否显示退休会话（缺省 false = 隐藏）。
  'ui.showRetiredSessions',
  'ui.askUser',
  'ui.notify',
  'ui.expandCards',
  'observability.showProcessErrors',
  // q-empty-response：空响应兜底总开关（缺省 true）。
  'emptyResponse.enabled',
  // q-empty-response 二期：无感重试开关（缺省 true；false = 一期 nudge 注入路径）。
  'emptyResponse.seamless',
  // auto-gc P1（O8）：自动回收开关 / 观察模式（与 src/config/ui-settings 白名单同口径）。
  'autoPrune.enabled',
  'autoPrune.dryRun',
  // depth-color（D6）：树深度配色总开关（缺省 true）。
  'ui.depthColor.enabled',
  // q-config-key-registration：父进程侧存活看门狗总开关（缺省 false；L-101 CLI 单源）。
  // 与 src/config/ui-settings 白名单 / packages/config validator 同口径。
  'gateway.supervise.enabled',
]);

/**
 * 整数键（q-empty-response 起）：值域与 config validator 同界。
 * 接受 number 或整数字符串（CLI / 旧客户端只传字符串）。
 *
 * depth-color D7：range spec 增可选 `integer: false`（缺省 true = 旧键行为逐字节
 * 不变）——度 / OKLCH 值天然是小数，浮点键校验 `Number.isFinite + 值域`；
 * `maxExclusive: true` 表达开区间上界（rootHue ∈ [0, 360)）。拒绝毫度整数 hack。
 */
const NUMBER_KEYS: Readonly<
  Record<string, { min: number; max: number; integer?: boolean; maxExclusive?: boolean }>
> = {
  'emptyResponse.maxRetries': { min: 0, max: 10 },
  // auto-gc P1（O8）：值域与 ui-settings / config validator 同界。
  'autoPrune.intervalHours': { min: 1, max: 168 },
  'autoPrune.olderThanHours': { min: 0, max: 8760 },
  // depth-color（§6.1）：六 number 键浮点白名单，值域与 config validator 同界。
  'ui.depthColor.rootHue': { min: 0, max: 360, integer: false, maxExclusive: true },
  'ui.depthColor.hueStep': { min: 0, max: 360, integer: false },
  'ui.depthColor.lightnessLight': { min: 0.3, max: 0.51, integer: false },
  'ui.depthColor.chromaLight': { min: 0, max: 0.37, integer: false },
  'ui.depthColor.lightnessDark': { min: 0.73, max: 0.95, integer: false },
  'ui.depthColor.chromaDark': { min: 0, max: 0.37, integer: false },
  // q-team-limit-config：Team present 成员上限。与 config validator 同界
  // （正整数 ≥1，不设人为上限）；构造期注入 AgentService，写后需重启生效。
  'agent.teamMemberLimit': { min: 1, max: Number.MAX_SAFE_INTEGER },
  // q-vision-image-budget-fix ①B：图片 token 预算比例。与 config validator /
  // ui-settings 同界（[0,1] 浮点）；EU 构造期读 visionSettings，写后需重启生效。
  'vision.imageTokenBudgetRatio': { min: 0, max: 1, integer: false },
  // q-product-robustness-guardrails P5：本地 Hub 监听端口。与 config validator
  // （validateHubSettings）/ ui-settings 同界（整数 [0, 65535]）；hub 重启生效。
  'hub.listen.port': { min: 0, max: 65535 },
};

const ENUM_KEYS: Readonly<Record<string, readonly string[]>> = {
  'ui.language': ['zh-CN', 'en'],
  'ui.statusBars': ['top', 'bottom', 'both', 'none'],
  'ui.verbosity': ['minimal', 'normal', 'debug'],
  'ui.errorLevel': ['user', 'all'],
  // q-addr-display：地址显示三档（与 config validator / agent ADDRESS_STYLES 一致）。
  'ui.addressStyle': ['name', 'compact', 'full'],
  // 日志中枢（与 src/ui-settings.ts LOG_ENUM_VALUES / config validator 一致）。
  // modules 是 map，一期只进 yaml、WebUI 只读，不走 config.set。
  'observability.log.level': ['debug', 'info', 'warn', 'error'],
  'observability.log.color': ['auto', 'always', 'never'],
  'observability.log.format': ['pretty', 'json'],
  'observability.log.time': ['auto', 'none', 'clock', 'iso'],
};

/**
 * q-env-config-set：env_injection 三层键（与 src/config/ui-settings 白名单同口径）。
 * default + scopes/channels 全词表；scope 词表取自 DEFAULT_ENV_CADENCE
 * （R-10 单源：本表与 ui-settings ENV_GRANULARITY_SCOPES / SettableConfigKey、
 * Web settings-registry 均 Object.keys 派生同一张表，漂移结构上不可能）。
 * 节奏轴 ∈ request|run|off（pinned trim/model 拒 request，off 允许）；
 * 通道轴 ∈ model+ui|ui-only。值校验与 config validator / setUserConfigValue 同界。
 */
const ENV_INJECTION_CADENCE_KEYS: ReadonlySet<string> = new Set([
  'envInjection.default',
  ...Object.keys(DEFAULT_ENV_CADENCE).map((scope) => `envInjection.scopes.${scope}`),
]);
const ENV_INJECTION_CHANNEL_KEYS: ReadonlySet<string> = new Set(
  Object.keys(DEFAULT_ENV_CADENCE).map((scope) => `envInjection.channels.${scope}`),
);

const SETTABLE_KEYS: ReadonlySet<string> = new Set([
  ...BOOLEAN_KEYS,
  ...Object.keys(ENUM_KEYS),
  ...Object.keys(NUMBER_KEYS),
  ...ENV_INJECTION_CADENCE_KEYS,
  ...ENV_INJECTION_CHANNEL_KEYS,
  'agent.cwd',
  // q-empty-response：nudge 文案（非空字符串，走通用 string 路径）。
  'emptyResponse.nudge',
  // q-kanban-proxy：看板 board.json 路径（非空字符串，走通用 string 路径；
  // ~ 展开 / 相对 cwd 解析在装配层，与启动装配同一表达式）。落盘 YAML
  // kanban.board_path；写后热应用原地更新 kanban deps，返回时即活生效。
  'kanban.boardPath',
  // q-mobile-ui-restructure D-1：移动底导 tab 列表（string 携 JSON array，走通用
  // string 路径；JSON array/词表/cap≤5/去重/我的常驻右校验在写回层 setUserConfigValue
  // 单源，与 CLI 同口径）。落盘 YAML mobile.bottom_nav。
  'mobile.bottomNav',
]);

/** capability-approval M2：白名单谓词（桥 B 档闸消费；与 SETTABLE_KEYS 同源，零副本）。 */
export function isWhitelistedConfigKey(key: string): boolean {
  return SETTABLE_KEYS.has(key);
}

/** 返回规范化后的值；非法键/值抛 invalid_params。 */
function normalizeConfigValue(key: string, raw: unknown): string | boolean | number {
  if (!SETTABLE_KEYS.has(key)) {
    throw new RpcError('invalid_params', `Unsupported config key: ${key}`, { key });
  }
  if (BOOLEAN_KEYS.has(key)) {
    if (typeof raw === 'boolean') return raw;
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    throw new RpcError('invalid_params', `${key} must be true or false`, { key });
  }
  const range = NUMBER_KEYS[key];
  if (range !== undefined) {
    const value = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
    // D7：integer 缺省 true（旧键逐字节不变）；浮点键只要求有限数 + 值域。
    const shapeOk = range.integer === false ? Number.isFinite(value) : Number.isInteger(value);
    const upperOk = range.maxExclusive === true ? value < range.max : value <= range.max;
    if (!shapeOk || value < range.min || !upperOk) {
      const kind = range.integer === false ? 'a number' : 'an integer';
      const upper = range.maxExclusive === true ? ')' : ']';
      throw new RpcError(
        'invalid_params',
        `${key} must be ${kind} in [${range.min}, ${range.max}${upper}`,
        { key },
      );
    }
    return value;
  }
  if (typeof raw !== 'string') {
    throw new RpcError('invalid_params', `${key} must be a string`, { key });
  }
  const allowed = ENUM_KEYS[key];
  if (allowed !== undefined) {
    if (!allowed.includes(raw)) {
      throw new RpcError('invalid_params', `${key} must be one of ${allowed.join(', ')}`, { key });
    }
    return raw;
  }
  // q-env-config-set：env_injection 两轴枚举（与 config validator / ui-settings 同口径）。
  if (ENV_INJECTION_CADENCE_KEYS.has(key)) {
    if (!(ENV_CADENCE_VALUES as readonly string[]).includes(raw)) {
      throw new RpcError(
        'invalid_params',
        `${key} must be one of ${ENV_CADENCE_VALUES.join(', ')}`,
        { key },
      );
    }
    const scope = key.startsWith('envInjection.scopes.')
      ? key.slice('envInjection.scopes.'.length)
      : undefined;
    if (
      raw === 'request' &&
      scope !== undefined &&
      (PINNED_REQUEST_SCOPES as readonly string[]).includes(scope)
    ) {
      throw new RpcError(
        'invalid_params',
        `${key} is pinned to "run"; "request" is not configurable ("off" is allowed)`,
        { key },
      );
    }
    return raw;
  }
  if (ENV_INJECTION_CHANNEL_KEYS.has(key)) {
    if (!(ENV_CHANNEL_VALUES as readonly string[]).includes(raw)) {
      throw new RpcError(
        'invalid_params',
        `${key} must be one of ${ENV_CHANNEL_VALUES.join(', ')}`,
        { key },
      );
    }
    return raw;
  }
  const value = raw.trim();
  if (value.length === 0) {
    throw new RpcError('invalid_params', `${key} must not be empty`, { key });
  }
  return value;
}

/**
 * 归属字段（additive，P0 微批 2）：一次 RPC 调用的 caller 归属，单源派生
 * （`config.set` / `plugins.config.set` 共用，不各拼一份）。
 *
 * - `agent_id` **只信 `ctx.principal.agent_id`**（`params.agent_id` 不参与归属）。
 * - `writer_role`：principal 带 agent 身份 ⇒ `agent`；否则看**鉴权层打标**
 *   `ctx.principal.anonymous === true` ⇒ `human-anonymous`（回环、无凭据），其余 ⇒ `human`。
 *   匿名与显式 token 的人类 principal 在 handler 侧**形状完全相同**（`{role:'admin'}`，
 *   无 token_id / scope），故**不得用 token_id 等字段猜**——判定表达式只认鉴权层单源标记。
 * - `session_id`：沿用既有口径（桥从 ToolContext 注入，显式传入优先）⇒ **调用方可自报**，
 *   只作辅助线索，不作身份判据。
 * - `request_id`：`ctx.request_id`——dispatcher 逐次注入的 RPC 信封 id
 *   （`packages/serve/src/rpc.ts:578-580`），即审计记录的 **correlation 根**；信封 id 由
 *   调用方生成 ⇒ 同样**只作关联线索，不作身份判据**（与 session_id 同口径）。
 * - `server_env`：**服务端进程**的平台元数据（数据根 / 用户配置路径 / gateway 实例名），
 *   **只给 key + value_hash**（明文绝不落盘）；**非 caller 身份、禁用于归属**——任何
 *   归属判定都不得读它（设计 §5/§10.3 的 caller env-info 未实施，另卡）。
 */
const SERVER_ENV_KEYS: readonly string[] = [
  'VESSEL_DATA_DIR',
  'VESSEL_USER_CONFIG',
  'VESSEL_GATEWAY_INSTANCE',
];

/**
 * RPC caller 归属单源（微批 2a）。**导出**供 `gateway.restart` 重启审计（微批 2b）复用——
 * 归属判定不得在第二处重写（`agent_id` 只信 `ctx.principal.agent_id`）。
 */
export interface CallerAttribution {
  principalKey: string;
  connection: RpcMethodContext['connection'];
  writerRole: CapabilityAuditWriterRole;
  agentId?: string;
  sessionId?: string;
  requestId?: string;
  serverEnv?: CapabilityAuditServerEnvItem[];
}

export function callerAttribution(
  ctx: RpcMethodContext,
  params: Record<string, unknown>,
): CallerAttribution {
  const agentId = ctx.principal.agent_id;
  const sessionId = typeof params.session_id === 'string' ? params.session_id : undefined;
  const serverEnv: CapabilityAuditServerEnvItem[] = [];
  for (const key of SERVER_ENV_KEYS) {
    const value = process.env[key];
    if (value === undefined || value === '') continue;
    serverEnv.push({ key, value_hash: createHash('sha256').update(value, 'utf-8').digest('hex') });
  }
  return {
    principalKey: principalAuditKey(ctx.principal),
    connection: ctx.connection,
    writerRole:
      agentId !== undefined
        ? 'agent'
        : ctx.principal.anonymous === true
          ? 'human-anonymous'
          : 'human',
    ...(agentId !== undefined ? { agentId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(ctx.request_id !== undefined ? { requestId: ctx.request_id } : {}),
    ...(serverEnv.length > 0 ? { serverEnv } : {}),
  };
}

/** 审计 value 哈希（与 B 档同口径：JSON 序列化后 sha256；明文绝不落盘）。 */
function auditValueHash(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(value ?? null), 'utf-8')
    .digest('hex');
}

/**
 * capability-approval M2：B 档写路径执行器（config.set 越键表 / plugins.config.set
 * 值域越界共消费；设计 §3/§6/§8）。
 *
 * 顺序（fail-closed）：端口在场 → justification 必填（§2.1 防批准疲劳）→ 发起者
 * 限 main/域 lead → 备份成功才写（port 内部 S1 writer fail-loud）→ 写后复核
 * （config snapshot 读回深比较）→ 复核失败回滚＋审计 → 全量审计 approve。
 * 任何一步失败都落审计（deny/write_failed/verify_failed/rollback），绝不静默半态。
 */
async function executeBTierWrite(input: {
  deps: ConfigMethodsDeps;
  method: 'config.set' | 'plugins.config.set';
  key: string;
  value: unknown;
  scope: 'user' | 'project';
  params: Record<string, unknown>;
  ctx: RpcMethodContext;
}): Promise<{ backupSha8?: string; written: unknown }> {
  const { deps, method, key, value, scope, params, ctx } = input;
  const port = deps.capabilityApproval;
  // P0（q-config-write-caller-identity-audit）：归属只信 ctx.principal.agent_id（令牌签发强制绑定、token 派生自 agent secret）；params.agent_id 不参与归属。
  const attribution = callerAttribution(ctx, params);
  const { agentId, sessionId } = attribution;
  const valueHash = createHash('sha256')
    .update(JSON.stringify(value ?? null), 'utf-8')
    .digest('hex');
  // 归属字段 additive（P0 微批 2）：B 档审计记录带上 connection / writer_role / tier / request_id / server_env。
  const auditBase = { ...attribution, method, key, valueHash, tier: 'B' as const };
  const deny: (reason: string, code: 'invalid_params' | 'forbidden' | 'not_supported') => never = (
    reason,
    code,
  ) => {
    port?.audit({ ...auditBase, decision: 'deny', reason });
    throw new RpcError(code, reason, { key });
  };
  if (port === undefined) {
    deny(
      'B-tier config write is not available (capability approval port not injected)',
      'not_supported',
    );
  }
  // §2.1：每次请求须附「为何需越白名单＋有无替代路径」（缺则不受理）。
  const justification = params.justification;
  const why =
    typeof justification === 'object' && justification !== null
      ? (justification as Record<string, unknown>).why
      : undefined;
  const alternatives =
    typeof justification === 'object' && justification !== null
      ? (justification as Record<string, unknown>).alternatives
      : undefined;
  if (
    typeof why !== 'string' ||
    why.trim() === '' ||
    typeof alternatives !== 'string' ||
    alternatives.trim() === ''
  ) {
    deny(
      'B-tier request requires justification { why, alternatives } (why the whitelist must be crossed + whether an alternative path exists)',
      'invalid_params',
    );
  }
  // §2.1 两方模型：agent 发起（main/域 lead）＋人类批准。
  // 人类直接改配置走文件编辑，不经 B 档；agent 进程若持 admin principal 亦不得绕过发起者 gate
  // （fail-closed 优先）。故无 agent_id 的 principal 一律 forbidden（含 admin/缺省 scope token）——
  // 不引入第二份 human 判定（无条件 deny 即最强单源）。
  if (agentId !== undefined) {
    const role = await port.initiator(agentId);
    if (role !== 'main' && role !== 'lead') {
      deny(
        `B-tier requests may only be initiated by main or a domain lead (initiator "${agentId}" resolved as "${role}"); route through your lead`,
        'forbidden',
      );
    }
  } else {
    deny(
      'B-tier requests must be initiated by an agent (main or a domain lead); principals without an agent_id — including admin and scoped tokens — cannot initiate B-tier requests',
      'forbidden',
    );
  }
  // 写前快照（复核基线：§3「确认生效且未误伤既有字段」）。
  const beforeSnapshot = await Promise.resolve(deps.config?.snapshot(deps.defaultTenantId)).catch(
    () => undefined,
  );
  // 备份成功才写（§8 硬条件 3；port 内部 S1 writer 密文备份 fail-loud 拒写）。
  let result: { previous: unknown; existed: boolean; backupSha8?: string; written: unknown };
  try {
    result = await port.write({
      key,
      value,
      scope,
      ...(sessionId !== undefined ? { session_id: sessionId } : {}),
      ...(agentId !== undefined ? { agent_id: agentId } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'B-tier config write failed';
    port.audit({ ...auditBase, decision: 'write_failed', reason: message });
    throw new RpcError('internal', message, { key });
  }
  const diff = configValueDiff(
    redactApprovalValue(key, result.previous),
    redactApprovalValue(key, result.written),
  );
  // 写后复核（§3/§6/§8 读面）：①config snapshot 读回目标键深比较（确认生效）；
  // ②写前/写后快照各 omit 目标路径后深比较（未误伤既有字段）；③plugins.config.set
  // 另经 plugins.catalog 复核插件仍在册（未被误伤下线）。任一不符 ⇒ 回滚＋告警。
  let verified = false;
  try {
    const snapshot = await deps.config?.snapshot(deps.defaultTenantId);
    const afterConfig = (snapshot?.config ?? {}) as Record<string, unknown>;
    const actual = readConfigValueByPath(afterConfig, key);
    const targetOk = actual.existed && deepEqualValues(actual.value, result.written);
    const beforeConfig = beforeSnapshot?.config as Record<string, unknown> | undefined;
    const collateralOk =
      beforeConfig !== undefined &&
      deepEqualValues(omitConfigPath(beforeConfig, key), omitConfigPath(afterConfig, key));
    let catalogOk = true;
    if (method === 'plugins.config.set') {
      const pluginName = key.split('.')[1];
      const catalog = deps.pluginCatalog?.() ?? [];
      catalogOk = pluginName !== undefined && catalog.some((item) => item.name === pluginName);
    }
    verified = targetOk && collateralOk && catalogOk;
  } catch {
    verified = false;
  }
  if (!verified) {
    port.audit({ ...auditBase, decision: 'verify_failed', diff, backupSha8: result.backupSha8 });
    // 回滚（§6）：写前存在 ⇒ 写回原值；写前不存在 ⇒ 删除该路径。
    try {
      await port.write({
        key,
        value: result.previous,
        scope,
        remove: !result.existed,
        ...(sessionId !== undefined ? { session_id: sessionId } : {}),
        ...(agentId !== undefined ? { agent_id: agentId } : {}),
      });
      port.audit({ ...auditBase, decision: 'rollback', diff, backupSha8: result.backupSha8 });
    } catch (rollbackError) {
      port.audit({
        ...auditBase,
        decision: 'rollback_failed',
        reason: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
        diff,
        backupSha8: result.backupSha8,
      });
    }
    throw new RpcError(
      'internal',
      `config write verification failed for "${key}"; rollback attempted (see capability audit)`,
      { key },
    );
  }
  port.audit({
    ...auditBase,
    decision: 'approve',
    diff,
    backupSha8: result.backupSha8,
    verify: 'ok',
  });
  return { backupSha8: result.backupSha8, written: result.written };
}

/**
 * capability-approval M2（B 档写路径）装配端口（设计 §2.1/§8）。
 * 未注入 ⇒ 越键表写 not_supported（fail-closed，旧装配零回归）。
 * 实现：src/gateway/capability-approval-port.ts（两表面共消费同一工厂）。
 */
export interface ConfigBTierWriteRequest {
  key: string;
  value: unknown;
  scope: 'user' | 'project';
  /** 回滚删除语义：true = 删除该路径（写前不存在时的回滚）。 */
  remove?: boolean;
  session_id?: string;
  agent_id?: string;
}

export interface ConfigBTierPort {
  /** B 档写回（内部备份成功才写 fail-closed）；返回写前原值＋备份指纹＋实际落盘值。 */
  write(request: ConfigBTierWriteRequest): Promise<{
    previous: unknown;
    existed: boolean;
    backupSha8?: string;
    /** 实际落盘值（装配层归一化后；复核以此为预期）。 */
    written: unknown;
  }>;
  /** 发起者解析（§2.1：仅 main/域 lead 可发起；member/unknown 拒）。 */
  initiator(agentId: string): Promise<'main' | 'lead' | 'member' | 'unknown'>;
  /** 审计 sink（capability-audit JSONL＋台账摘要行同源）。 */
  audit(entry: CapabilityAuditEntry): void;
}

/**
 * R-33 additive：引擎可用性视图（health.get.engine 的进程内投影）。
 * 与 src/tools-engine/supervisor.ts 的 EngineSupervisorStatus 结构对齐（跨层不复用类型，
 * serve 不依赖 src 装配层）。
 */
export interface EngineAvailabilityView {
  state: 'running' | 'degraded' | 'suspended';
  /**
   * M3（§9.1=A 契约放宽）：`at` 由 required 放宽为可选——`number`＝真实失败时刻
   * （进程退出时为 Win32 `ExitTime`）；**缺失**＝退出发生但真退出时刻不可得
   * （非 win32／句柄失败／读取失败）⇒ 消费面（R-36）落 `died_at='unknown'`。
   */
  last_failure?: { at?: number; kind: string; message: string };
  next_retry_at?: number;
  restarts?: number;
  unavailable_rejections?: number;
}

export interface ConfigMethodsDeps {
  defaultTenantId: string;
  version?: string;
  config?: ConfigGatewayOptionsLike;
  /** health.get 的 runtime 快照（0.15 E6；单执行面）。 */
  runtimeSnapshot(): Record<string, unknown>;
  /**
   * R-33 additive：引擎可用性投影（mode-aware 进程内读径由装配层注入；
   * child→supervisor.status·pool→PoolTransport 聚合）。缺省 ⇒ 不输出 engine 块。
   */
  engineStatus?(): EngineAvailabilityView | undefined;
  /**
   * additive（perf-rpc-tool）：RPC handler 计时读数（进程内有界注册表）。
   * 缺省不注入 ⇒ health.get 不带 `rpc_timing` 字段（逐字旧行为）。
   */
  rpcTiming?(): RpcTimingSnapshot;
  /**
   * additive（A0／`timeline-range-coverage-gap`）：timeline **范围读**的进程内计数。
   *
   * 语义（写死，避免读者误解）：
   * - **进程内累计**（自节点 `started_at` 起），**重启归零**；
   * - `hits + degraded == 0` 表示**这段时间没发生过范围读**，**不是「没有降级」**；
   * - `degraded` 只回答「有没有不可判地退化为整份读」，**不回答是哪个 session**
   *   （那是日志面 `WRN timeline range read degraded` 的职责，见 A4：必须带完整 36 字符 id）。
   *
   * 缺省不注入 ⇒ `health.get` 不带 `timeline_range_read` 字段（与 `rpc_timing` 同行为，逐字旧语法）。
   */
  timelineRangeRead?(): { hits: number; degraded: number };
  /** 方法表在组装完成后才有值；handler 调用时解析。 */
  methodTable(): RpcMethodTable;
  toolDescriptions(): Array<{ name: string; description?: string }>;
  plugins(): Array<{ name: string; enabled: boolean }>;
  /** 0.47：只读插件 catalog（单视图）；缺省返回空列表。 */
  pluginCatalog?(): PluginCatalogItem[];
  /** 0.43 E1：只给 enabled 的体验型 plugin 附加渲染字段（additive）。 */
  pluginsContributions?(): Record<string, PluginRenderContributions>;
  /** 0.43 E10：version / mode / status 运行时元数据（additive）。 */
  pluginsMetadata?(): Record<string, PluginListMetadata>;
  /** 0.43 E3：rescan / diff / manager.reload 由 assembly 注入；缺省 not_supported。 */
  pluginsReload?: () => Promise<PluginReloadResult>;
  /** S4：插件设置 spec + 模式（manager.settingSpecFor）；缺省/未注册 → not_found（资源码 details.resource）。 */
  pluginSettingSpec?: (
    plugin: string,
  ) => { settings: Record<string, unknown>; mode: 'in-process' | 'child' } | undefined;
  /** S4：插件配置写面（asm setPluginConfigValue + 广播）；缺省 → not_supported。 */
  pluginsConfigSet?: (
    plugin: string,
    key: string,
    value: string | number | boolean,
  ) => Promise<void>;
  pluginHost(): PluginHost | undefined;
  /**
   * capability-approval M2：B 档写路径端口（越键表单处开口的写侧）。
   * 缺省 ⇒ 越键表写 not_supported（fail-closed）；A 档硬拒不依赖本端口。
   */
  capabilityApproval?: ConfigBTierPort;
  /**
   * 0.51（additive）：按身体读工具清单的解析口（app 注入 `AgentControlLike`）。
   * 缺省 / 适配器没实现 `toolSurface` ⇒ `tools.list{agent_id}` 退化成节点口径（同一个
   * `{ tools }` 形状，客户端分辨不出也不需要分辨）；不传 `agent_id` 的口径在任何情况下
   * 都不受影响。
   */
  agent?: AgentControlLike;
  /** health.get 的实时状态。 */
  clientCount(): number;
  latestSeq(): number;
  protocolInfo: ProtocolInfo;
  nodeInfo(): NodeInfo;
  startedAt: number;
}

/** health.get / capabilities.list / config.get / config.sources */
/**
 * 本模块方法名的静态命名空间投影（q-rpc-namespace-single-source，L-075 structural）。
 * 必须与下方 createConfigMethods / createToolMethods / createPluginsMethods 返回的
 * 方法名首段一致；平台代理白名单经 `gateway/methods/rpc-namespaces.ts` 从这里派生——
 * 新增命名空间只改这一处。
 */
export const CONFIG_RPC_NAMESPACES = [
  'capabilities',
  'config',
  'health',
  'plugins',
  'tools',
] as const;

export function createConfigMethods(deps: ConfigMethodsDeps): RpcMethodDefinition[] {
  const {
    version,
    config,
    methodTable,
    toolDescriptions,
    plugins,
    clientCount,
    latestSeq,
    protocolInfo,
    nodeInfo,
    startedAt,
    runtimeSnapshot,
    engineStatus,
  } = deps;

  function configControl(): ConfigGatewayOptionsLike {
    if (!config) throw new RpcError('not_supported', 'Config view is not available');
    return config;
  }

  return [
    {
      name: 'health.get',
      permission: 'read',
      params_schema: { type: 'object' },
      result_schema: {
        type: 'object',
        required: ['status', 'clients', 'latest_seq', 'protocol', 'node', 'started_at', 'runtime'],
        properties: {
          status: { type: 'string', enum: ['ok'] },
          clients: { type: 'integer' },
          latest_seq: { type: 'integer' },
          protocol: {
            type: 'object',
            required: ['name', 'version', 'min', 'features'],
            properties: {
              name: { type: 'string', enum: ['vessel.gateway'] },
              version: { type: 'integer' },
              min: { type: 'integer' },
              features: stringListSchema,
            },
          },
          node: {
            type: 'object',
            required: [
              'node_id',
              'name',
              'pid',
              'started_at',
              'endpoint',
              'role',
              'status',
              'capabilities',
            ],
            properties: {
              node_id: { type: 'string' },
              name: { type: 'string' },
              pid: { type: 'integer' },
              started_at: { type: 'number' },
              endpoint: { type: 'string' },
              role: { type: 'string', enum: ['standalone', 'team'] },
              status: { type: 'string', enum: ['idle', 'busy', 'draining'] },
              current_run_id: { type: 'string' },
              current_session_id: { type: 'string' },
              /** ADR-110 决定3 additive：boot 冻结的代码 commit（无 git 时缺失·非 required）。 */
              boot_commit: { type: 'string' },
              capabilities: {
                type: 'object',
                required: ['tools', 'max_concurrency', 'protocol'],
                properties: {
                  tools: stringListSchema,
                  provider: { type: 'string' },
                  model: { type: 'string' },
                  max_concurrency: { type: 'integer' },
                  protocol: { type: 'integer' },
                },
              },
            },
          },
          started_at: { type: 'number' },
          /** 0.15 E6：active run 与 scheduler 快照。 */
          runtime: runtimeSnapshotSchema,
          /** R-33 additive：引擎三态可用性（child/pool mode-aware 进程内投影）。 */
          engine: {
            type: 'object',
            required: ['state'],
            properties: {
              state: { type: 'string', enum: ['running', 'degraded', 'suspended'] },
              last_failure: {
                type: 'object',
                // M3（§9.1=A·architect 闸2 5b1eeb7e 已批）：`at` 放宽为可选——缺失＝
                // 退出发生但真退出时刻不可得（unknown），消费面落 died_at='unknown'。
                required: ['kind', 'message'],
                properties: {
                  at: { type: 'number' },
                  kind: { type: 'string' },
                  message: { type: 'string' },
                },
              },
              next_retry_at: { type: 'number' },
              restarts: { type: 'integer' },
              unavailable_rejections: { type: 'integer' },
            },
          },
          /**
           * additive（perf-rpc-tool）：RPC handler 计时（服务端视角，进程内有界窗口）。
           *
           * 用途：把客户端墙钟拆成「handler 时间」与「传输/排队时间」——R-02／R-03
           * 读数不可判的一半原因是这两个数此前混在一起。缺省不注入计时源 ⇒ 不出现。
           */
          timeline_range_read: {
            // additive、可选：缺省不注入（与 rpc_timing 同形状，顶层字段，不动 runtime）
            type: 'object',
            required: ['hits', 'degraded'],
            properties: {
              hits: { type: 'integer' },
              degraded: { type: 'integer' },
            },
          },
          rpc_timing: {
            type: 'object',
            required: ['since', 'upto', 'sample_cap', 'method_cap', 'omitted_methods', 'methods'],
            properties: {
              since: { type: 'number' },
              upto: { type: 'number' },
              sample_cap: { type: 'integer' },
              method_cap: { type: 'integer' },
              omitted_methods: { type: 'integer' },
              methods: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['method', 'count', 'errors', 'min_ms', 'p50_ms', 'p95_ms', 'max_ms'],
                  properties: {
                    method: { type: 'string' },
                    count: { type: 'integer' },
                    errors: { type: 'integer' },
                    min_ms: { type: 'number' },
                    p50_ms: { type: 'number' },
                    p95_ms: { type: 'number' },
                    max_ms: { type: 'number' },
                  },
                },
              },
            },
          },
        },
      },
      handler: () => {
        const engine = engineStatus?.();
        return {
          status: 'ok',
          clients: clientCount(),
          latest_seq: latestSeq(),
          protocol: protocolInfo,
          node: nodeInfo(),
          started_at: startedAt,
          runtime: runtimeSnapshot(),
          ...(engine !== undefined ? { engine } : {}),
          ...(deps.rpcTiming !== undefined ? { rpc_timing: deps.rpcTiming() } : {}),
          ...(deps.timelineRangeRead !== undefined
            ? { timeline_range_read: deps.timelineRangeRead() }
            : {}),
        };
      },
    },
    {
      name: 'capabilities.list',
      permission: 'read',
      params_schema: { type: 'object' },
      result_schema: {
        type: 'object',
        required: ['version', 'config_schema_version', 'methods', 'tools', 'plugins'],
        properties: {
          version: { type: 'string' },
          config_schema_version: { type: 'integer' },
          methods: {
            type: 'array',
            items: {
              type: 'object',
              required: ['name', 'permission'],
              properties: {
                name: { type: 'string' },
                params_schema: { type: 'object' },
                result_schema: { type: 'object' },
                permission: { type: 'string', enum: ['read', 'write', 'admin'] },
              },
            },
          },
          tools: {
            type: 'array',
            items: {
              type: 'object',
              required: ['name'],
              properties: {
                name: { type: 'string' },
                description: { type: 'string' },
              },
            },
          },
          plugins: {
            type: 'array',
            items: {
              type: 'object',
              required: ['name', 'enabled'],
              properties: {
                name: { type: 'string' },
                enabled: { type: 'boolean' },
              },
            },
          },
        },
      },
      handler: () =>
        buildCapabilityManifest({
          version: version ?? '0.0.0',
          table: methodTable(),
          tools: toolDescriptions(),
          plugins: plugins(),
        }),
    },
    {
      name: 'config.get',
      permission: 'read',
      params_schema: { type: 'object' },
      result_schema: {
        type: 'object',
        required: ['schema_version', 'config', 'paths', 'version'],
        properties: {
          schema_version: { type: 'integer' },
          version: { type: 'string' },
          config: { type: 'object' },
          paths: {
            type: 'object',
            required: ['user', 'project'],
            properties: {
              user: { type: 'string' },
              project: { type: 'string' },
            },
          },
          // 日志中枢的环境变量覆盖（可选；WebUI 据此把被压住的键置只读并提示）。
          logEnvOverrides: {
            type: 'array',
            items: {
              type: 'object',
              required: ['env', 'key', 'value'],
              properties: {
                env: { type: 'string' },
                key: { type: 'string' },
                value: { type: 'string' },
              },
            },
          },
        },
      },
      handler: async () => {
        const snapshot = await configControl().snapshot(deps.defaultTenantId);
        return {
          schema_version: snapshot.schema_version,
          // Web 的 Hub / Gateway 状态位需要版本号；与 capabilities.list 同源。
          version: version ?? '0.0.0',
          // DECISION-020 §R1.1：防御性二次脱敏（asm snapshot 已先脱敏）；
          // 复用 @vessel-agent/config#redactConfig，不在 serve 维护副本。
          config: redactConfig(snapshot.config as VesselConfig),
          logEnvOverrides: loggingEnvOverrides(),
          // A-5 §12.2：TUI 需要展示 user/project 路径
          paths: snapshot.paths ?? { user: '', project: '' },
        };
      },
    },
    {
      name: 'config.set',
      permission: 'write',
      params_schema: {
        type: 'object',
        required: ['key', 'value'],
        properties: {
          key: { type: 'string', minLength: 1 },
          // 布尔键接受 boolean，整数键接受 number|string，其余键接受 string；具体校验在 handler。
          value: {},
          // S5 additive：写入层级（project = 工作区覆盖，优先于 user）；缺省 user。
          scope: { type: 'string', enum: ['user', 'project'] },
          // caller 归属（③-e，照 mcp.set-server 先例）：桥注入 session，principal 注入 agent。
          session_id: { type: 'string' },
          // params.agent_id 保留仅为兼容旧调用方；不参与归属（归属只信 ctx.principal.agent_id）。
          agent_id: { type: 'string' },
          // capability-approval M2（B 档必填，§2.1）：为何需越白名单＋有无替代路径。
          justification: {
            type: 'object',
            required: ['why', 'alternatives'],
            properties: {
              why: { type: 'string', minLength: 1 },
              alternatives: { type: 'string', minLength: 1 },
            },
          },
        },
      },
      result_schema: {
        type: 'object',
        required: ['ok', 'key', 'value'],
        properties: {
          ok: { type: 'boolean' },
          key: { type: 'string' },
          value: {},
          // capability-approval M2 additive：B 档写路径标记＋备份指纹＋复核结果。
          tier: { type: 'string', enum: ['B'] },
          backup_sha8: { type: 'string' },
          verify: { type: 'string', enum: ['ok'] },
        },
      },
      handler: async (params, ctx) => {
        const control = configControl();
        const key = stringParam(params, 'key');
        const agentId = ctx.principal.agent_id;
        const scope = params.scope === 'project' ? 'project' : 'user';
        if (!SETTABLE_KEYS.has(key)) {
          // A 档服务端二次校验硬拒（§8 硬条件 2）：admin scope 直调同样硬拒；
          // A 档永不入 B、永不进 permission 通道（桥层另有第一道同源闸）。
          // 白名单键（C 档）先行判定——既有白名单路径逐字节不变。
          const classification = classifyConfigKey(key);
          if (classification.tier === 'A') {
            deps.capabilityApproval?.audit({
              ...callerAttribution(ctx, params),
              method: 'config.set',
              key,
              valueHash: auditValueHash(params.value),
              decision: 'deny',
              reason: `a_tier_hard_reject: ${classification.reason}`,
              tier: 'A',
            });
            throw new RpcError(
              'forbidden',
              `config key "${key}" is A-tier (hard-rejected, never approvable): ${classification.reason}`,
              { key, tier: 'A' },
            );
          }
          // B 档单处开口（§8 硬条件 1）：越键表只在本服务端方法表放行；
          // CLI / ui-settings SettableConfigKey / packages/config validator 白名单零改动。
          // unknown（validator 未知结构 / 非法路径）fail-closed 拒。
          if (classification.tier !== 'B') {
            deps.capabilityApproval?.audit({
              ...callerAttribution(ctx, params),
              method: 'config.set',
              key,
              valueHash: auditValueHash(params.value),
              decision: 'deny',
              reason: `unsupported_key: tier=${classification.tier}`,
              tier: 'unknown',
            });
            throw new RpcError('invalid_params', `Unsupported config key: ${key}`, { key });
          }
          let value: unknown = params.value;
          if (classification.kind === 'runtime-key') {
            if (typeof value === 'string') {
              value = value.trim();
              if (value === '') {
                throw new RpcError('invalid_params', `${key} must not be empty`, { key });
              }
            } else if (typeof value === 'number') {
              if (!Number.isFinite(value)) {
                throw new RpcError('invalid_params', `${key} must be a finite number`, { key });
              }
            } else if (typeof value !== 'boolean') {
              throw new RpcError(
                'invalid_params',
                `${key} must be a string, finite number or boolean`,
                { key },
              );
            }
          } else if (!Array.isArray(value)) {
            // subscription-scripts：ScriptSpec[] 形状（语义校验在装配层 parseScriptSpecs 单源）。
            throw new RpcError('invalid_params', `${key} must be an array of script specs`, {
              key,
            });
          }
          const written = await executeBTierWrite({
            deps,
            method: 'config.set',
            key,
            value,
            scope,
            params,
            ctx,
          });
          return {
            ok: true,
            key,
            value: written.written,
            tier: 'B',
            ...(written.backupSha8 !== undefined ? { backup_sha8: written.backupSha8 } : {}),
            verify: 'ok',
          };
        }
        // C 档既有白名单路径（写入语义逐字节不变；仅新增 caller 归属审计记录）。
        if (typeof control.set !== 'function') {
          throw new RpcError('not_supported', 'Config write is not available');
        }
        const value = normalizeConfigValue(key, params.value);
        try {
          await control.set({
            tenantId: deps.defaultTenantId,
            key,
            value,
            scope,
            ...(typeof params.session_id === 'string' ? { session_id: params.session_id } : {}),
            ...(agentId !== undefined ? { agent_id: agentId } : {}),
          });
        } catch (error) {
          deps.capabilityApproval?.audit({
            ...callerAttribution(ctx, params),
            method: 'config.set',
            key,
            valueHash: auditValueHash(value),
            decision: 'write_failed',
            reason: error instanceof Error ? error.message : 'Config write failed',
            tier: 'C',
          });
          if (error instanceof RpcError) throw error;
          throw new RpcError(
            'internal',
            error instanceof Error ? error.message : 'Config write failed',
          );
        }
        deps.capabilityApproval?.audit({
          ...callerAttribution(ctx, params),
          method: 'config.set',
          key,
          valueHash: auditValueHash(value),
          decision: 'write',
          tier: 'C',
        });
        return { ok: true, key, value };
      },
    },
    {
      name: 'config.sources',
      permission: 'read',
      params_schema: { type: 'object' },
      result_schema: {
        type: 'object',
        required: ['sources'],
        properties: {
          sources: { type: 'object' },
        },
      },
      handler: async () => {
        const snapshot = await configControl().snapshot(deps.defaultTenantId);
        return {
          // DECISION-020 §R1.1：sources 键可能含 serve.tokens.<token>.*。
          sources: redactSourcePaths(snapshot.sources),
        };
      },
    },
  ];
}

/** tools.list（与 config 同域；单独工厂以保持方法表原顺序）。 */
export function createToolMethods(deps: ConfigMethodsDeps): RpcMethodDefinition[] {
  const { pluginHost } = deps;

  /**
   * 通用成员级工具（inbox 等所有 agent 都有的）：经 `agent.commonToolSurface` 透传
   * 执行内核的判据。读失败 / 老适配器没实现 ⇒ 空数组，节点口径退回纯全局工具。
   */
  function commonMemberTools(): ToolInfo[] {
    try {
      return deps.agent?.commonToolSurface?.() ?? [];
    } catch {
      return [];
    }
  }

  /**
   * 节点口径：节点插件宿主注册了什么 + 通用成员级工具（统一权限面）。
   * 按 name 去重、宿主优先：同名时以宿主定义为准，通用工具不顶掉宿主工具。
   */
  function toolsPayload(): { tools: ToolInfo[] } {
    const tools = pluginHost()?.listTools() ?? [];
    const hostTools: ToolInfo[] = tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema,
      has_permission_check: typeof tool.checkPermission === 'function',
    }));
    const seen = new Set(hostTools.map((tool) => tool.name));
    const common = commonMemberTools().filter((tool) => !seen.has(tool.name));
    return { tools: [...hostTools, ...common] };
  }

  return [
    {
      name: 'tools.list',
      permission: 'read',
      params_schema: {
        type: 'object',
        properties: {
          // 0.51（deprecated，仅诊断）：只决定「按哪具成员身体去读」，不改变资源形状。
          // 成员用的就是节点那一份工具面；这个参数留着是因为成员身体上还有运行期
          // 注入的工具（`inbox`，待插件化后归位），排查时需要能按身体读一次。
          agent_id: { type: 'string', minLength: 1 },
        },
      },
      result_schema: {
        type: 'object',
        required: ['tools'],
        properties: {
          // 只有一份工具清单：传不传 `agent_id` 都是这个形状。
          tools: {
            type: 'array',
            items: {
              type: 'object',
              required: ['name', 'description', 'input_schema', 'has_permission_check'],
              properties: {
                name: { type: 'string' },
                description: { type: 'string' },
                input_schema: { type: 'object' },
                has_permission_check: { type: 'boolean' },
              },
            },
          },
        },
      },
      handler: async (params) => {
        const agentId = optionalStringParam(params, 'agent_id');
        if (agentId === undefined) return toolsPayload();
        // 数据只有一个来源：执行内核的真实注册路径（经 `opts.agent` 透传）。serve
        // 不自己拼工具清单，否则就成了第二份会腐烂的规格。
        const agent = deps.agent;
        const resolve = agent?.toolSurface;
        // 没有这个透传（老装配 / agent 关闭）⇒ 退化成节点口径：形状本来就一样，
        // 既不 500，也不假装答出了那具身体上的运行期工具。
        if (agent === undefined || resolve === undefined) return toolsPayload();
        const tools = await resolve.call(agent, agentId);
        // 有透传但这个 id 答不出（未知成员 / 老执行内核）：not_found，绝不静默返回空列表。
        if (tools === undefined) {
          throw new RpcError('not_found', `Agent not found: ${agentId}`, {
            resource: 'agent',
            id: agentId,
            agent_id: agentId,
          });
        }
        return { tools };
      },
    },
  ];
}

/** `plugins.list` 单项（E1 贡献 + E10 元数据；旧客户端可忽略新字段）。 */
export interface PluginListEntry extends PluginListMetadata {
  name: string;
  enabled: boolean;
  contributions?: PluginRenderContributions;
}

/**
 * 合并 plugins.list 条目、E1 贡献与 E10 元数据；`plugin.changed` 也用它。
 * 按 name 去重（首见优先）：基础行可能来自装配层（in-process 登记行）与
 * manager.statuses()（双轨后也含 in-process）两处，单视图不得出现同名双份。
 */
export function mergePluginList(
  plugins: Array<{ name: string; enabled: boolean }>,
  contributions: Record<string, PluginRenderContributions> | undefined,
  metadata: Record<string, PluginListMetadata> | undefined,
): PluginListEntry[] {
  const seen = new Set<string>();
  const unique = plugins.filter((plugin) => {
    if (seen.has(plugin.name)) return false;
    seen.add(plugin.name);
    return true;
  });
  if (contributions === undefined && metadata === undefined) return unique;
  return unique.map((plugin) => {
    const extraMeta = metadata?.[plugin.name];
    const base =
      extraMeta !== undefined ? { ...plugin, ...extraMeta } : (plugin as PluginListEntry);
    if (!base.enabled) return base;
    const extra = contributions?.[base.name];
    return extra !== undefined ? { ...base, contributions: extra } : base;
  });
}

/** plugins.list / plugins.reload（与 config 同域；单独工厂以保持方法表原顺序）。 */
export function createPluginsMethods(deps: ConfigMethodsDeps): RpcMethodDefinition[] {
  return [
    {
      name: 'plugins.list',
      permission: 'read',
      params_schema: { type: 'object' },
      result_schema: {
        type: 'object',
        required: ['plugins'],
        properties: {
          plugins: {
            type: 'array',
            items: {
              type: 'object',
              required: ['name', 'enabled'],
              properties: {
                name: { type: 'string' },
                enabled: { type: 'boolean' },
                // 0.43 E10：additive 运行时元数据。
                version: { type: 'string' },
                mode: { type: 'string', enum: ['in-process', 'child'] },
                status: {
                  type: 'string',
                  enum: ['inactive', 'active', 'unhealthy', 'disabled', 'invalid'],
                },
                // TI5-6 additive：插件持久化 config 快照（plugins[].config 原值）；
                // 无持久化值时整字段缺省。web 设置弹窗回显 / 写确认消费。
                config: { type: 'object' },
                // plugin-embed 契约 §3：additive；没有 ui.embed 的插件缺省。
                ui_trust: { type: 'string', enum: ['embedded', 'isolated'] },
                ui_bundle_hash: { type: 'string' },
                ui_embed: { type: 'object' },
                // 0.43 E1：additive；能力插件 / 无渲染贡献不返回。
                contributions: {
                  type: 'object',
                  properties: {
                    // E5：自定义分组（v1 最多一个）。
                    navGroups: { type: 'array', items: { type: 'object' } },
                    // E9：插件私有 i18n（原样透传，已校验）。
                    i18n: { type: 'object' },
                    pages: { type: 'array', items: { type: 'object' } },
                    panels: { type: 'array', items: { type: 'object' } },
                    // 0.51 additive：输入框工具栏声明（declarative，无 entry）。
                    toolbar: { type: 'array', items: { type: 'object' } },
                    commands: { type: 'array', items: { type: 'object' } },
                    // E1 amendment：bare RPC 方法名。TI5-5 additive：write 方法
                    // 发 {name, permission:'write'} 对象；校验器子集无 union
                    // （schemas.ts 口径），items 不声明 type（任意值通过），
                    // 形状由 renderContributions 组装保证。
                    rpc: { type: 'array', items: {} },
                    // S3 additive：插件设置域 spec（vscode-settings-design §4.2）。
                    settings: { type: 'object' },
                  },
                },
              },
            },
          },
        },
      },
      handler: () => ({
        plugins: mergePluginList(
          deps.plugins(),
          deps.pluginsContributions?.(),
          deps.pluginsMetadata?.(),
        ),
      }),
    },
    {
      // 0.47：只读统一插件视图；写路径仍走 config / set-enabled。
      name: 'plugins.catalog',
      permission: 'read',
      params_schema: { type: 'object' },
      result_schema: {
        type: 'object',
        required: ['items'],
        properties: {
          items: { type: 'array' },
        },
      },
      handler: () => ({
        items: deps.pluginCatalog?.() ?? [],
      }),
    },
    {
      // 0.43 E3：plugin 子进程没有调用宿主 RPC 的通道，只有 gateway principal 能触发。
      name: 'plugins.reload',
      permission: 'write',
      params_schema: { type: 'object' },
      result_schema: {
        type: 'object',
        required: ['added', 'removed', 'changed', 'active', 'errors'],
        properties: {
          added: { type: 'array', items: { type: 'string' } },
          removed: { type: 'array', items: { type: 'string' } },
          changed: { type: 'array', items: { type: 'string' } },
          active: { type: 'array', items: { type: 'string' } },
          errors: {
            type: 'array',
            items: {
              type: 'object',
              required: ['id', 'code', 'message'],
              properties: {
                id: { type: 'string' },
                code: { type: 'string' },
                message: { type: 'string' },
              },
            },
          },
          restart_required: { type: 'boolean' },
        },
      },
      handler: async () => {
        if (deps.pluginsReload === undefined) {
          throw new RpcError('not_supported', 'Plugin reload is not available.');
        }
        return deps.pluginsReload();
      },
    },
    {
      // S4（vscode-settings-design §4.4）：插件设置写路径。照 config.set 先例
      // （write 权限）；按 manifest contributes.settings 校验，未声明键报错而非静默丢弃。
      name: 'plugins.config.set',
      permission: 'write',
      params_schema: {
        type: 'object',
        required: ['plugin', 'key', 'value'],
        properties: {
          plugin: { type: 'string', minLength: 1 },
          key: { type: 'string', minLength: 1 },
          value: {},
          // capability-approval M2 additive：B 档（值域越界）必填 justification＋caller 归属。
          justification: {
            type: 'object',
            required: ['why', 'alternatives'],
            properties: {
              why: { type: 'string', minLength: 1 },
              alternatives: { type: 'string', minLength: 1 },
            },
          },
          session_id: { type: 'string' },
          // params.agent_id 保留仅为兼容旧调用方；不参与归属（归属只信 ctx.principal.agent_id）。
          agent_id: { type: 'string' },
        },
      },
      result_schema: {
        type: 'object',
        required: ['ok', 'plugin', 'key', 'value', 'restartRequired'],
        properties: {
          ok: { type: 'boolean' },
          plugin: { type: 'string' },
          key: { type: 'string' },
          value: {},
          restartRequired: { type: 'boolean' },
          // capability-approval M2 additive：B 档标记＋备份指纹＋复核＋值域外告警。
          tier: { type: 'string', enum: ['B'] },
          backup_sha8: { type: 'string' },
          verify: { type: 'string', enum: ['ok'] },
          warning: { type: 'string' },
        },
      },
      handler: async (params, ctx) => {
        const plugin = stringParam(params, 'plugin');
        const key = stringParam(params, 'key');
        // A 档服务端二次校验硬拒（§8 硬条件 2）：安全插件配置面 / 敏感键段 /
        // 路径边界键永不入 B（admin 直调同样硬拒）。
        const configPathKey = `plugins.${plugin}.config.${key}`;
        const classification = classifyConfigKey(configPathKey);
        if (classification.tier === 'A') {
          deps.capabilityApproval?.audit({
            ...callerAttribution(ctx, params),
            method: 'plugins.config.set',
            key: configPathKey,
            valueHash: auditValueHash(params.value),
            decision: 'deny',
            reason: `a_tier_hard_reject: ${classification.reason}`,
            tier: 'A',
          });
          throw new RpcError(
            'forbidden',
            `plugin setting "${plugin}.${key}" is A-tier (hard-rejected, never approvable): ${classification.reason}`,
            { plugin, key, tier: 'A' },
          );
        }
        const spec = deps.pluginSettingSpec?.(plugin);
        if (spec === undefined) {
          deps.capabilityApproval?.audit({
            ...callerAttribution(ctx, params),
            method: 'plugins.config.set',
            key: configPathKey,
            valueHash: auditValueHash(params.value),
            decision: 'deny',
            reason: 'plugin_not_registered',
            tier: classification.tier,
          });
          throw new RpcError('not_found', `Plugin "${plugin}" is not registered.`, {
            resource: 'plugin',
            id: plugin,
          });
        }
        const item = spec.settings[key];
        if (item === null || typeof item !== 'object') {
          deps.capabilityApproval?.audit({
            ...callerAttribution(ctx, params),
            method: 'plugins.config.set',
            key: configPathKey,
            valueHash: auditValueHash(params.value),
            decision: 'deny',
            reason: 'setting_not_declared',
            tier: classification.tier,
          });
          throw new RpcError(
            'invalid_params',
            `Setting "${key}" is not declared by plugin "${plugin}".`,
          );
        }
        const declared = item as Record<string, unknown>;
        const value = params.value;
        const type = typeof declared.type === 'string' ? declared.type : undefined;
        const typeOk =
          type === 'string'
            ? typeof value === 'string'
            : type === 'boolean'
              ? typeof value === 'boolean'
              : type === 'number'
                ? typeof value === 'number' && Number.isFinite(value)
                : type === 'integer'
                  ? typeof value === 'number' && Number.isInteger(value)
                  : false; // object/array 只读，不接受写
        if (!typeOk) {
          deps.capabilityApproval?.audit({
            ...callerAttribution(ctx, params),
            method: 'plugins.config.set',
            key: configPathKey,
            valueHash: auditValueHash(params.value),
            decision: 'deny',
            reason: `type_mismatch: expected ${type ?? 'unknown'}`,
            tier: classification.tier,
          });
          throw new RpcError(
            'invalid_params',
            `Setting "${key}" expects type "${type ?? 'unknown'}".`,
          );
        }
        // capability-approval M2（§8 修正）：越限面仅「已声明键的值域越界」入 B；
        // 未声明键（上方 throw）与类型不符永不入 B。值域外 ⇒ 插件行为未定义（审批提示告知）。
        let domainOverflow: string | undefined;
        if (Array.isArray(declared.enum) && !declared.enum.includes(value)) {
          domainOverflow = `Setting "${key}" is outside the declared enum.`;
        }
        if (typeof value === 'number') {
          const min = typeof declared.minimum === 'number' ? declared.minimum : undefined;
          const max = typeof declared.maximum === 'number' ? declared.maximum : undefined;
          if ((min !== undefined && value < min) || (max !== undefined && value > max)) {
            domainOverflow = `Setting "${key}" is outside [${min ?? '-∞'}, ${max ?? '∞'}].`;
          }
        }
        if (domainOverflow !== undefined) {
          // 端口未注入（旧装配）⇒ 保持原 invalid_params 拒（零回归）。
          if (deps.capabilityApproval === undefined) {
            throw new RpcError('invalid_params', domainOverflow);
          }
          const written = await executeBTierWrite({
            deps,
            method: 'plugins.config.set',
            key: configPathKey,
            value,
            scope: 'user',
            params,
            ctx,
          });
          return {
            ok: true,
            plugin,
            key,
            value: written.written,
            restartRequired: false,
            tier: 'B',
            ...(written.backupSha8 !== undefined ? { backup_sha8: written.backupSha8 } : {}),
            verify: 'ok',
            warning: `${domainOverflow} Value is outside the declared domain ⇒ plugin behavior is undefined.`,
          };
        }
        if (deps.pluginsConfigSet === undefined) {
          throw new RpcError('not_supported', 'Plugin config write is not available.');
        }
        try {
          await deps.pluginsConfigSet(plugin, key, value as string | number | boolean);
        } catch (error) {
          deps.capabilityApproval?.audit({
            ...callerAttribution(ctx, params),
            method: 'plugins.config.set',
            key: configPathKey,
            valueHash: auditValueHash(value),
            decision: 'write_failed',
            reason: error instanceof Error ? error.message : 'Plugin config write failed',
            tier: 'C',
          });
          if (error instanceof RpcError) throw error;
          throw new RpcError(
            'internal',
            error instanceof Error ? error.message : 'Plugin config write failed',
          );
        }
        deps.capabilityApproval?.audit({
          ...callerAttribution(ctx, params),
          method: 'plugins.config.set',
          key: configPathKey,
          valueHash: auditValueHash(value),
          decision: 'write',
          tier: 'C',
        });
        // q-plugin-lifecycle §6.5 P2：settings 写后两模式都热应用——in-process 走 targetKey
        // 刷新，child 的 settings 值进 reload 指纹 → plugin-watch（盯用户 config）触发
        // manager.reload 重激活子进程（spawn 期 env 注入新值），均无需重启 gateway。
        // restartRequired 如实回 false（不再按 child 模式硬编码 true）。
        return { ok: true, plugin, key, value, restartRequired: false };
      },
    },
  ];
}
