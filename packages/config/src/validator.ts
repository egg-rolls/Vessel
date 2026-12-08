/**
 * Vessel 配置校验器
 * @module @vessel-agent/config
 */

import { resolveModelRef, synthesizeLegacyRegistry } from './model-registry.js';
import type {
  AttentionConfig,
  AuthConfig,
  ConfigValidationError,
  ConfigValidationResult,
  ConfigValidationWarning,
  GatewayConfig,
  HubConfig,
  ModelPriceResolver,
  TimelineConfig,
  TraceConfig,
  VesselConfig,
} from './types.js';
import { validateAuthSettings } from './validator/auth.js';
import { validateHubSettings } from './validator/hub.js';
import {
  validateContext,
  validateEnvInjection,
  validateEvals,
  validateFederation,
  validateFeishu,
  validateKanban,
  validateLimits,
  validateMcpServer,
  validateModels,
  validateObservability,
  validatePricing,
  validateTeams,
  validateTermination,
  validateUi,
} from './validator/models.js';
import {
  validateAskSettings,
  validateEngineWebControlSettings,
  validateGatewaySettings,
  validateHttpSettings,
  validateProxyNodesAgainstAuth,
  validateServeSettings,
  validateToolsEnginePoolConsistency,
  validateToolsEngineSettings,
} from './validator/serve.js';
import {
  validateAttentionSettings,
  validateAutoPruneConfig,
  validateEmptyResponseConfig,
  validateMobileSettings,
  validateUsageLogConfig,
  validateVisionConfig,
} from './validator/settings.js';
import {
  allowedOriginError,
  closestKey,
  isLoopbackHostname,
  isPlainObject,
  MCP_SERVER_NAME_RE,
  NODE_ID_RE,
  validateEnvName,
} from './validator/shared.js';
import {
  findExplicitSecretPaths,
  findRemovedTenantConfigKeys,
  type RemovedTenantConfigKey,
} from './validator/tenant-keys.js';
import {
  findUnknownKeys,
  findUnknownNestedKeys,
  KNOWN_BLOCK_KEYS,
  KNOWN_CONFIG_KEYS,
  type UnknownNestedKey,
} from './validator/unknown-keys.js';

export {
  allowedOriginError,
  findExplicitSecretPaths,
  findRemovedTenantConfigKeys,
  findUnknownKeys,
  findUnknownNestedKeys,
  isLoopbackHostname,
  KNOWN_BLOCK_KEYS,
  KNOWN_CONFIG_KEYS,
  MCP_SERVER_NAME_RE,
  type RemovedTenantConfigKey,
  type UnknownNestedKey,
  validateAttentionSettings,
  validateAuthSettings,
  validateAutoPruneConfig,
  validateEmptyResponseConfig,
  validateHttpSettings,
  validateHubSettings,
  validateMcpServer,
  validateModels,
  validateServeSettings,
  validateUsageLogConfig,
  validateVisionConfig,
};

/** 校验 `env_file`：一个路径或非空路径数组；只校验形态，不读文件（读文件在 loader 里） */
function validateEnvFile(value: unknown, errors: ConfigValidationError[]): void {
  if (value === undefined) return;
  const paths = Array.isArray(value) ? value : [value];
  if (paths.length === 0) {
    errors.push({
      path: 'envFile',
      message: 'envFile must be a path or a non-empty list of paths',
    });
    return;
  }
  for (const item of paths) {
    if (typeof item !== 'string' || item.trim() === '') {
      errors.push({ path: 'envFile', message: 'envFile entries must be non-empty strings' });
      return;
    }
    if (item.includes('\0')) {
      errors.push({ path: 'envFile', message: 'envFile must not contain NUL' });
      return;
    }
  }
}

/** 校验 trace 块（0.5） */
function validateTrace(trace: TraceConfig, errors: ConfigValidationError[]): void {
  const { enabled, level, retentionDays, maxRuns, maxBytes, includeStreamChunks } = trace;

  if (enabled !== undefined && typeof enabled !== 'boolean') {
    errors.push({
      path: 'trace.enabled',
      message: 'trace.enabled must be a boolean',
      value: enabled,
    });
  }
  if (level !== undefined && level !== 'full' && level !== 'metadata' && level !== 'off') {
    errors.push({
      path: 'trace.level',
      message: 'trace.level must be "full", "metadata", or "off"',
      value: level,
    });
  }
  if (retentionDays !== undefined && (!Number.isInteger(retentionDays) || retentionDays < 1)) {
    errors.push({
      path: 'trace.retentionDays',
      message: 'trace.retentionDays must be a positive integer',
      value: retentionDays,
    });
  }
  if (maxRuns !== undefined && (!Number.isInteger(maxRuns) || maxRuns < 0)) {
    errors.push({
      path: 'trace.maxRuns',
      message: 'trace.maxRuns must be a non-negative integer',
      value: maxRuns,
    });
  }
  if (maxBytes !== undefined && (!Number.isInteger(maxBytes) || maxBytes < 0)) {
    errors.push({
      path: 'trace.maxBytes',
      message: 'trace.maxBytes must be a non-negative integer (0 = unlimited)',
      value: maxBytes,
    });
  }
  if (includeStreamChunks !== undefined && typeof includeStreamChunks !== 'boolean') {
    errors.push({
      path: 'trace.includeStreamChunks',
      message: 'trace.includeStreamChunks must be a boolean',
      value: includeStreamChunks,
    });
  }
}

/**
 * 校验 timeline 块（0.54 A，ADR-105 §11）。
 *
 * `dualWrite` 已随 R1 E-N2 删除：timeline 是会话事件的**唯一持久化出口**，「写不写」
 * 由装配层 `writesEventLog` 单判据决定。显式写它（无论 true/false）启动 fail-loud
 * 拒收 —— 与 `readFrom` 已删键同先例同口径（静默收会让人以为开关还在）。
 */
function validateTimeline(timeline: TimelineConfig, errors: ConfigValidationError[]): void {
  const { chunkFlushMs, archiveIntervalMs } = timeline;

  // R1 E-N2（宪法 10.5，pre-1.0 无兼容层）：`timeline.dual_write` 已删除。旧配置**必须**
  // 在启动时 fail loud，不许静默忽略 —— timeline 是唯一持久化出口，没有「关」的状态；
  // 删键即可（写不写由装配层 writesEventLog 决定：trace 写意图 + 非 memory 后端）。
  // （未知键的通用校验也会报，但那句 "Did you mean ...?" 不说明为什么消失；这里给原因。）
  const removedDualWrite = (timeline as { dualWrite?: unknown }).dualWrite;
  if (removedDualWrite !== undefined) {
    errors.push({
      path: 'timeline.dualWrite',
      message:
        'timeline.dual_write was removed (R1): the timeline is the only durable event sink ' +
        '(delete the key; writes are governed by trace write intent, not a config switch)',
      value: removedDualWrite,
    });
  }
  if (
    chunkFlushMs !== undefined &&
    (typeof chunkFlushMs !== 'number' || !Number.isInteger(chunkFlushMs) || chunkFlushMs < 1)
  ) {
    errors.push({
      path: 'timeline.chunkFlushMs',
      message: 'timeline.chunkFlushMs must be a positive integer (1..1000, clamped by writer)',
      value: chunkFlushMs,
    });
  }
  if (
    archiveIntervalMs !== undefined &&
    (typeof archiveIntervalMs !== 'number' ||
      !Number.isInteger(archiveIntervalMs) ||
      archiveIntervalMs < 0 ||
      archiveIntervalMs > 3_600_000)
  ) {
    errors.push({
      path: 'timeline.archiveIntervalMs',
      message: 'timeline.archiveIntervalMs must be an integer in [0, 3600000] (0 = run end only)',
      value: archiveIntervalMs,
    });
  }
  // 0.54 C（plan-054 判据 C-3）：`timeline.read_from` 在 cutover 被删除。旧配置**必须**在
  // 启动时 fail loud，不许静默忽略 —— 静默会让人以为"已经切回旧源"，而读源只剩时间线一个。
  // （未知键的通用校验也会报，但那句 "Did you mean ...?" 不说明为什么消失；这里给原因。）
  const removedReadFrom = (timeline as { readFrom?: unknown }).readFrom;
  if (removedReadFrom !== undefined) {
    errors.push({
      path: 'timeline.readFrom',
      message:
        'timeline.read_from was removed in 0.54: the only read source is the session timeline ' +
        '(delete the key; there is no fallback to the legacy session log)',
      value: removedReadFrom,
    });
  }
  // 0.54（同一口径）：抽样对拍的配置键 `timeline.verify_sample_rate` 已随那套装置一起删除。
  // 旧配置**不会**被静默忽略：它已经不在 `KNOWN_BLOCK_KEYS.timeline` 里，`validateConfig`
  // 的未知键校验会在启动时 hard error（`Unknown configuration key "timeline.…"`）。
  // 这里不再单独给「为什么消失」的文案 —— 那需要在源码里写出已删除标识符本身。
}

/** 校验 mcpServers env / headers 的 `_env` 键（0.5） */
function validateMcpEnvRefs(
  servers: Record<string, unknown>,
  errors: ConfigValidationError[],
): void {
  for (const [name, server] of Object.entries(servers)) {
    if (!isPlainObject(server)) continue;
    for (const mapKey of ['env', 'headers'] as const) {
      const map = server[mapKey];
      if (!isPlainObject(map)) continue;
      for (const [key, value] of Object.entries(map)) {
        if (!key.endsWith('_env')) continue;
        const path = `mcpServers.${name}.${mapKey}.${key}`;
        if (key === '_env') {
          errors.push({
            path,
            message: `"${mapKey}._env" is missing a target key name`,
          });
          continue;
        }
        validateEnvName(path, value, errors);
      }
    }
  }
}

/**
 * 0.48 M4：`plugins[].expose` 只允许 `http` / `cli` 两个键，值为非空字符串数组；
 * 不接受 `true` 简写，重复 id 视为配置错误（CONTRACT-0.48 §5.1）。
 */
function validatePluginExpose(path: string, value: unknown, errors: ConfigValidationError[]): void {
  if (!isPlainObject(value)) {
    errors.push({
      path,
      message: `${path} must be an object with optional http/cli arrays`,
      value,
    });
    return;
  }
  for (const key of Object.keys(value)) {
    if (key !== 'http' && key !== 'cli') {
      errors.push({
        path: `${path}.${key}`,
        message: `${path}.${key} is not supported (allowed: http, cli)`,
        value: key,
      });
    }
  }
  for (const key of ['http', 'cli'] as const) {
    const list = value[key];
    if (list === undefined) continue;
    const listPath = `${path}.${key}`;
    if (!Array.isArray(list)) {
      errors.push({ path: listPath, message: `${listPath} must be an array of ids`, value: list });
      continue;
    }
    const seen = new Set<string>();
    for (const [index, id] of list.entries()) {
      if (typeof id !== 'string' || id.trim() === '') {
        errors.push({
          path: `${listPath}.${index}`,
          message: `${listPath}[${index}] must be a non-empty string`,
          value: id,
        });
        continue;
      }
      if (seen.has(id)) {
        errors.push({
          path: `${listPath}.${index}`,
          message: `duplicate expose id "${id}"`,
          value: id,
        });
        continue;
      }
      seen.add(id);
    }
  }
}

/**
 * 解析运行期默认链的有效 wire 名（`models.default ?? provider.model ?? 协议默认`）。
 *
 * 纯内存、无副作用、不读 env（`VESSEL_MODEL` 覆盖不在静态校验判据内）；`legacyPresent`
 * 取缺省 true（与今天 legacy 透传行为等价）。任何解析失败（`ModelRefError` 等）收敛为
 * `undefined`（不可解析 ⇒ 调用方仍警告）——warning-only 不改控制流。
 */
function resolveDefaultModelWire(config: VesselConfig): string | undefined {
  try {
    return resolveModelRef(synthesizeLegacyRegistry(config), undefined)?.wireModel;
  } catch {
    return undefined;
  }
}

/**
 * 有效默认模型是否有价（注入路径的唯一判据；纯函数、无副作用、不读 env）。
 *
 * 必须在模块级取 `config.models?.entries`：`validateConfig` 体内 `config.models` 已被
 * `isPlainObject` 类型守卫收窄为 `ModelsConfig | Record<string, unknown>`（`entries`
 * 退化为 `unknown`），在体内直接取会触发 TS2345。
 */
function defaultModelPriced(config: VesselConfig, modelPrices: ModelPriceResolver): boolean {
  const wire = resolveDefaultModelWire(config);
  return (
    wire !== undefined && modelPrices(config.pricing, config.models?.entries)[wire] !== undefined
  );
}

/**
 * 校验 Vessel 配置。所有字段为 camelCase（ADR-019）。
 * @param config 配置对象
 * @param deps 可选注入：`modelPrices` ＝合并视图解析器（装配层 `modelPriceResolver`）；
 *   注入后 `limits.totalCostLimit` 判据与运行期计价同源；未注入回落 legacy 顶层判据。
 * @returns 校验结果
 */
export function validateConfig(
  config: VesselConfig,
  deps: { modelPrices?: ModelPriceResolver } = {},
): ConfigValidationResult {
  const errors: ConfigValidationError[] = [];
  const warnings: ConfigValidationWarning[] = [];

  // 0.49 T4（R4）：已删除的 tenant 键先给出逐项修复提示，并跳过通用未知键报错。
  const removedTenantKeys = findRemovedTenantConfigKeys(
    config as unknown as Record<string, unknown>,
  );
  const removedTenantPaths = new Set(removedTenantKeys.map((entry) => entry.path));
  for (const { path, message } of removedTenantKeys) {
    errors.push({ path, message });
  }

  // 未知键（0.5）：顶层与已知块内都按 error 处理。
  for (const key of findUnknownKeys(config, KNOWN_CONFIG_KEYS)) {
    if (removedTenantPaths.has(key)) continue;
    const suggestion = closestKey(key, KNOWN_CONFIG_KEYS);
    errors.push({
      path: key,
      message: suggestion
        ? `Unknown configuration key "${key}". Did you mean "${suggestion}"?`
        : `Unknown configuration key "${key}".`,
      value: key,
    });
  }
  for (const { path, key, block } of findUnknownNestedKeys(
    config as unknown as Record<string, unknown>,
  )) {
    if (removedTenantPaths.has(path)) continue;
    const candidates = KNOWN_BLOCK_KEYS[block] ?? [];
    const suggestion = closestKey(key, [...candidates]);
    errors.push({
      path,
      message: suggestion
        ? `Unknown configuration key "${path}". Did you mean "${suggestion}"?`
        : `Unknown configuration key "${path}".`,
      value: key,
    });
  }

  // 校验 dataDir（0.5；全局数据根）
  if (config.dataDir !== undefined) {
    if (typeof config.dataDir !== 'string' || config.dataDir.trim() === '') {
      errors.push({
        path: 'dataDir',
        message: 'dataDir must be a non-empty string',
        value: config.dataDir,
      });
    } else if (config.dataDir.includes('\0')) {
      errors.push({ path: 'dataDir', message: 'dataDir must not contain NUL' });
    }
  }

  validateEnvName('apiKeyEnv', config.apiKeyEnv, errors);

  // 0.56：`env_file`（密钥文件路径；值不在这里，只有路径）
  validateEnvFile(config.envFile, errors);

  // 0.56：视觉段（错误拼写的键不再静默失效；取值范围在这里夹一次，别让运行时各自夹）。
  validateVisionConfig(config.vision, errors);

  // auto-gc P1：自动回收段（缺省开启；形状与范围在这里夹，夹取归消费方）。
  if (config.autoPrune !== undefined) {
    if (!isPlainObject(config.autoPrune)) {
      errors.push({ path: 'autoPrune', message: 'autoPrune must be an object' });
    } else {
      validateAutoPruneConfig(config.autoPrune, errors);
    }
  }

  // q-empty-response：空响应兜底段（缺省即启用；这里只夹形状与范围）。
  validateEmptyResponseConfig(config.emptyResponse, errors);

  // q-gateway-run-level-usage-log：run 级 usage JSONL 段（缺省启用；这里只夹形状与范围）。
  validateUsageLogConfig(config.usageLog, errors);

  // 校验 API Key
  if (config.apiKey !== undefined) {
    if (typeof config.apiKey !== 'string' || config.apiKey.trim() === '') {
      errors.push({
        path: 'apiKey',
        message: 'API key must be a non-empty string',
        value: config.apiKey,
      });
    }
  }

  // 校验 provider
  if (config.provider) {
    validateEnvName('provider.apiKeyEnv', config.provider.apiKeyEnv, errors);
    const { name, model, temperature, maxTokens, timeoutMs, promptCache } = config.provider;

    if (name !== undefined) {
      if (typeof name !== 'string') {
        errors.push({
          path: 'provider.name',
          message: 'Provider name must be a string',
          value: name,
        });
      }
    }

    if (model !== undefined && typeof model !== 'string') {
      errors.push({ path: 'provider.model', message: 'Model must be a string', value: model });
    }

    if (temperature !== undefined) {
      if (typeof temperature !== 'number' || temperature < 0 || temperature > 2) {
        errors.push({
          path: 'provider.temperature',
          message: 'Temperature must be a number between 0 and 2',
          value: temperature,
        });
      }
    }

    if (maxTokens !== undefined) {
      if (typeof maxTokens !== 'number' || maxTokens <= 0) {
        errors.push({
          path: 'provider.maxTokens',
          message: 'Max tokens must be a positive number',
          value: maxTokens,
        });
      }
    }

    // <=0 是合法值（显式关闭超时），只拒绝非数字/NaN。
    if (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs))) {
      errors.push({
        path: 'provider.timeoutMs',
        message: 'provider.timeoutMs must be a finite number (<=0 disables the timeout)',
        value: timeoutMs,
      });
    }

    if (promptCache !== undefined && typeof promptCache !== 'boolean') {
      errors.push({
        path: 'provider.promptCache',
        message: 'provider.promptCache must be a boolean',
        value: promptCache,
      });
    }
  }

  // 配置了 provider 但未指定 model -- fail-fast
  if (config.apiKey && config.provider && !config.provider.model) {
    errors.push({
      path: 'provider.model',
      message: `Provider "${config.provider.name ?? 'unknown'}" has no model configured. Set "defaultModel" in ~/.vessel/config.yaml or run /setup.`,
    });
  }

  // 校验 models 注册表（model-registry P0；块缺省不进分节，legacy 配置零误报）
  if (config.models !== undefined) {
    if (!isPlainObject(config.models)) {
      errors.push({ path: 'models', message: 'models must be an object' });
    } else {
      validateModels(
        config.models as unknown as Record<string, unknown>,
        config.provider,
        errors,
        warnings,
      );
    }
  }

  // 校验 agent
  if (config.agent) {
    const { name, systemPrompt, temperature, maxTokens } = config.agent;

    if (name !== undefined && typeof name !== 'string') {
      errors.push({ path: 'agent.name', message: 'Agent name must be a string', value: name });
    }

    // 0.11.1：默认工作目录。只校验类型/非空；`~` 与相对路径由装配层解析。
    if (
      config.agent.cwd !== undefined &&
      (typeof config.agent.cwd !== 'string' || config.agent.cwd.trim() === '')
    ) {
      errors.push({
        path: 'agent.cwd',
        message: 'agent.cwd must be a non-empty string',
        value: config.agent.cwd,
      });
    }

    if (systemPrompt !== undefined && typeof systemPrompt !== 'string') {
      errors.push({
        path: 'agent.systemPrompt',
        message: 'System prompt must be a string',
        value: systemPrompt,
      });
    }

    if (temperature !== undefined) {
      if (typeof temperature !== 'number' || temperature < 0 || temperature > 2) {
        errors.push({
          path: 'agent.temperature',
          message: 'Temperature must be a number between 0 and 2',
          value: temperature,
        });
      }
    }

    if (maxTokens !== undefined) {
      if (typeof maxTokens !== 'number' || maxTokens <= 0) {
        errors.push({
          path: 'agent.maxTokens',
          message: 'Max tokens must be a positive number',
          value: maxTokens,
        });
      }
    }

    // 0.16：canonical agent 工具与成员回复策略。非法值拒绝，不静默回退默认。
    if (config.agent.enabled !== undefined && typeof config.agent.enabled !== 'boolean') {
      errors.push({
        path: 'agent.enabled',
        message: 'agent.enabled must be a boolean',
        value: config.agent.enabled,
      });
    }
    const visibility = config.agent.defaultVisibility;
    if (visibility !== undefined && !['private', 'team', 'tenant'].includes(visibility)) {
      errors.push({
        path: 'agent.defaultVisibility',
        message: 'agent.defaultVisibility must be "private", "team" or "tenant"',
        value: visibility,
      });
    }
    if (
      config.agent.followReplies !== undefined &&
      typeof config.agent.followReplies !== 'boolean'
    ) {
      errors.push({
        path: 'agent.followReplies',
        message: 'agent.followReplies must be a boolean',
        value: config.agent.followReplies,
      });
    }

    const agent = config.agent;
    if (agent.limits) validateLimits('agent.limits', agent.limits, errors);
    if (agent.termination) validateTermination('agent.termination', agent.termination, errors);
    if (
      agent.permissionMode !== undefined &&
      agent.permissionMode !== 'bridge' &&
      agent.permissionMode !== 'allow' &&
      agent.permissionMode !== 'deny'
    ) {
      errors.push({
        path: 'agent.permissionMode',
        message: 'agent.permissionMode must be "bridge", "allow" or "deny"',
        value: agent.permissionMode,
      });
    }
    if (agent.readOnlyTools !== undefined) {
      if (
        !Array.isArray(agent.readOnlyTools) ||
        agent.readOnlyTools.some((value) => typeof value !== 'string')
      ) {
        errors.push({
          path: 'agent.readOnlyTools',
          message: 'agent.readOnlyTools must be an array of strings',
          value: agent.readOnlyTools,
        });
      }
    }
    if (agent.ownerId !== undefined && typeof agent.ownerId !== 'string') {
      errors.push({
        path: 'agent.ownerId',
        message: 'agent.ownerId must be a string',
        value: agent.ownerId,
      });
    }
    // 0.28：临时 agent 空闲回收 TTL。0 = 关闭，负数无意义（拒绝，不静默回退默认）。
    if (
      agent.temporaryTtlHours !== undefined &&
      (typeof agent.temporaryTtlHours !== 'number' ||
        !Number.isFinite(agent.temporaryTtlHours) ||
        agent.temporaryTtlHours < 0)
    ) {
      errors.push({
        path: 'agent.temporaryTtlHours',
        message: 'agent.temporaryTtlHours must be a non-negative number',
        value: agent.temporaryTtlHours,
      });
    }
    // 0.32：成员收件箱上限。必须为正整数（0 / 负数 / 非整数 / 非有限均拒绝）；
    // 缺省不传，由 store 使用默认 200。
    if (
      agent.inboxMaxMessages !== undefined &&
      (typeof agent.inboxMaxMessages !== 'number' ||
        !Number.isInteger(agent.inboxMaxMessages) ||
        agent.inboxMaxMessages <= 0)
    ) {
      errors.push({
        path: 'agent.inboxMaxMessages',
        message: 'agent.inboxMaxMessages must be a positive integer',
        value: agent.inboxMaxMessages,
      });
    }
    // q-team-limit-config：Team present 成员上限。必须为正整数（≥1；0 / 负数 /
    // 非整数 / 非安全整数均拒绝）；缺省不传，由 AgentService 使用默认 100。
    // 值域与 serve config.set NUMBER_KEYS / ui-settings 同界。
    if (
      agent.teamMemberLimit !== undefined &&
      (typeof agent.teamMemberLimit !== 'number' ||
        !Number.isSafeInteger(agent.teamMemberLimit) ||
        agent.teamMemberLimit < 1)
    ) {
      errors.push({
        path: 'agent.teamMemberLimit',
        message: 'agent.teamMemberLimit must be a positive integer (>= 1)',
        value: agent.teamMemberLimit,
      });
    }

    // 0.1.0 只有 systemPrompt 被消费——其余字段明确警告，不静默忽略。
    for (const key of ['name', 'temperature', 'maxTokens'] as const) {
      if (config.agent[key] !== undefined) {
        warnings.push({
          path: `agent.${key}`,
          message: `agent.${key} is declared but not applied in 0.1.0 (use provider.* instead).`,
          value: config.agent[key],
        });
      }
    }
  }

  // 校验 limits
  if (config.limits) {
    validateLimits('limits', config.limits, errors);
  }

  // 校验 pricing（0.51；opt-in 模型价格表）
  if (config.pricing) {
    validatePricing(config.pricing, errors);
  }
  if (config.limits?.totalCostLimit !== undefined) {
    if (deps.modelPrices !== undefined) {
      // q-validator-totalcost-warning-merged-pricing：判据与运行期计价同源（wire 由本包
      // resolveModelRef/synthesizeLegacyRegistry 解析，价格查注入的合并视图；不内联第二套
      // 判据，见 defaultModelPriced）。不可解析 / 无价 ⇒ 仍警告；有价 ⇒ 不警告。
      const priced = defaultModelPriced(config, deps.modelPrices);
      if (!priced) {
        warnings.push({
          path: 'limits.totalCostLimit',
          message:
            'totalCostLimit has no effect without a price for the effective default model; ' +
            'set models.entries.<key>.pricing in the model registry or pricing.models.<wire>.',
        });
      }
    } else {
      // 未注入（legacy 路径）：保持既有顶层判据与文案，逐字零回归。
      const model = config.provider?.model;
      const priced = model !== undefined && config.pricing?.models?.[model] !== undefined;
      if (!priced) {
        warnings.push({
          path: 'limits.totalCostLimit',
          message:
            'totalCostLimit has no effect without pricing.models.<provider.model>; ' +
            'configure a per-model price table to accumulate total_cost.',
        });
      }
    }
  }

  // 校验 termination
  if (config.termination) {
    validateTermination('termination', config.termination, errors);
  }

  // 校验 context（0.34 S2）
  if (config.context) {
    validateContext(config.context, errors);
  }

  // 校验 env_injection（注入节奏框架；缺省 = 内置默认表，零回归）
  if (config.envInjection) {
    validateEnvInjection(config.envInjection, errors);
  }

  // 校验 session
  if (config.session) {
    const { backend, storagePath } = config.session;
    if (backend !== undefined && !['sqlite', 'file', 'memory'].includes(backend)) {
      errors.push({
        path: 'session.backend',
        message: 'session.backend must be one of "sqlite", "file", "memory"',
        value: backend,
      });
    }
    if (storagePath !== undefined && typeof storagePath !== 'string') {
      errors.push({
        path: 'session.storagePath',
        message: 'session.storagePath must be a string',
        value: storagePath,
      });
    }
    if (config.session.maxHistory !== undefined) {
      warnings.push({
        path: 'session.maxHistory',
        message: 'session.maxHistory is declared but not applied in 0.1.0.',
        value: config.session.maxHistory,
      });
    }
  }

  // 校验 permission（0.6.1）：免确认工具名
  if (config.permission !== undefined) {
    if (!isPlainObject(config.permission)) {
      errors.push({ path: 'permission', message: 'permission must be an object' });
    } else {
      const { autoApprove, neverAutoApprove } = config.permission;
      if (autoApprove !== undefined) {
        if (
          !Array.isArray(autoApprove) ||
          autoApprove.some((name) => typeof name !== 'string' || name.trim() === '')
        ) {
          errors.push({
            path: 'permission.autoApprove',
            message: 'permission.autoApprove must be an array of non-empty strings',
            value: autoApprove,
          });
        }
      }
      if (neverAutoApprove !== undefined) {
        if (
          !Array.isArray(neverAutoApprove) ||
          neverAutoApprove.some((name) => typeof name !== 'string' || name.trim() === '')
        ) {
          errors.push({
            path: 'permission.neverAutoApprove',
            message: 'permission.neverAutoApprove must be an array of non-empty strings',
            value: neverAutoApprove,
          });
        }
      }
    }
  }

  // 校验 plugins（0.6.1）：数组、name 非空、config 为对象
  if (config.plugins !== undefined) {
    if (!Array.isArray(config.plugins)) {
      errors.push({ path: 'plugins', message: 'plugins must be an array' });
    } else {
      const seen = new Set<string>();
      for (const [index, plugin] of config.plugins.entries()) {
        const prefix = `plugins.${index}`;
        if (!isPlainObject(plugin)) {
          errors.push({ path: prefix, message: 'plugin entry must be an object' });
          continue;
        }
        if (typeof plugin.name !== 'string' || plugin.name.trim() === '') {
          errors.push({
            path: `${prefix}.name`,
            message: 'plugin name must be a non-empty string',
          });
        } else if (seen.has(plugin.name)) {
          errors.push({
            path: `${prefix}.name`,
            message: `duplicate plugin "${plugin.name}"`,
            value: plugin.name,
          });
        } else {
          seen.add(plugin.name);
        }
        if (plugin.enabled !== undefined && typeof plugin.enabled !== 'boolean') {
          errors.push({
            path: `${prefix}.enabled`,
            message: 'plugin enabled must be a boolean',
            value: plugin.enabled,
          });
        }
        if (plugin.config !== undefined && !isPlainObject(plugin.config)) {
          errors.push({ path: `${prefix}.config`, message: 'plugin config must be an object' });
        }
        if (plugin.expose !== undefined) {
          validatePluginExpose(`${prefix}.expose`, plugin.expose, errors);
        }
        // plugin-embed 契约 §1：trust_ui 只接受显式 'embedded'（缺省 = isolated）。
        if (plugin.trust_ui !== undefined && plugin.trust_ui !== 'embedded') {
          errors.push({
            path: `${prefix}.trust_ui`,
            message: 'plugin trust_ui must be "embedded" (omit for isolated)',
            value: plugin.trust_ui,
          });
        }
      }
    }
  }

  // 校验授权规则声明块（0.6.1）：name 必填，config 为对象。
  // 这些条目在装配层映射为同名插件的安装配置（见 src/plugin-config.ts）。
  for (const block of ['guardrails', 'hooks'] as const) {
    const entries = config[block];
    if (entries === undefined) continue;
    if (!Array.isArray(entries)) {
      errors.push({ path: block, message: `${block} must be an array` });
      continue;
    }
    for (const [index, entry] of entries.entries()) {
      const prefix = `${block}.${index}`;
      if (!isPlainObject(entry)) {
        errors.push({ path: prefix, message: `${block} entry must be an object` });
        continue;
      }
      if (typeof entry.name !== 'string' || entry.name.trim() === '') {
        errors.push({
          path: `${prefix}.name`,
          message: `${block} name must be a non-empty string`,
        });
      } else if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(entry.name)) {
        errors.push({
          path: `${prefix}.name`,
          message: `${block} name must contain only letters, digits, ".", "_" or "-"`,
          value: entry.name,
        });
      }
      if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') {
        errors.push({
          path: `${prefix}.enabled`,
          message: `${block} enabled must be a boolean`,
          value: entry.enabled,
        });
      }
      if (entry.config !== undefined && !isPlainObject(entry.config)) {
        errors.push({ path: `${prefix}.config`, message: `${block} config must be an object` });
      }
    }
  }

  // 校验 update
  if (config.update) {
    const { autoCheck, channel, source } = config.update;
    if (autoCheck !== undefined && typeof autoCheck !== 'boolean') {
      errors.push({
        path: 'update.autoCheck',
        message: 'update.autoCheck must be a boolean',
        value: autoCheck,
      });
    }
    if (channel !== undefined && channel !== 'latest' && channel !== 'beta') {
      errors.push({
        path: 'update.channel',
        message: 'update.channel must be "latest" or "beta"',
        value: channel,
      });
    }
    if (source !== undefined) {
      if (typeof source !== 'string' || !/^https?:\/\//.test(source)) {
        errors.push({
          path: 'update.source',
          message: 'update.source must be an http(s) URL',
          value: source,
        });
      }
    }
  }

  // 校验 host（节点身份；无开关）
  if (config.host) {
    const { nodeId, nodeName } = config.host;
    if (nodeId !== undefined && (typeof nodeId !== 'string' || !NODE_ID_RE.test(nodeId))) {
      errors.push({
        path: 'host.nodeId',
        message: 'host.nodeId must be 1-64 chars of [A-Za-z0-9_-]',
        value: nodeId,
      });
    }
    if (nodeName !== undefined && (typeof nodeName !== 'string' || nodeName.trim() === '')) {
      errors.push({
        path: 'host.nodeName',
        message: 'host.nodeName must be a non-empty string',
        value: nodeName,
      });
    }
  }

  // 校验 scheduler（所有 agent/body 都经同一 scheduler）
  if (config.scheduler) {
    const { maxConcurrency, maxQueueSize, perBodySerial } = config.scheduler;
    if (
      maxConcurrency !== undefined &&
      (!Number.isInteger(maxConcurrency) || maxConcurrency <= 0)
    ) {
      errors.push({
        path: 'scheduler.maxConcurrency',
        message: 'scheduler.maxConcurrency must be a positive integer',
        value: maxConcurrency,
      });
    }
    if (maxQueueSize !== undefined && (!Number.isInteger(maxQueueSize) || maxQueueSize <= 0)) {
      errors.push({
        path: 'scheduler.maxQueueSize',
        message: 'scheduler.maxQueueSize must be a positive integer',
        value: maxQueueSize,
      });
    }
    if (perBodySerial !== undefined && typeof perBodySerial !== 'boolean') {
      errors.push({
        path: 'scheduler.perBodySerial',
        message: 'scheduler.perBodySerial must be a boolean',
        value: perBodySerial,
      });
    }
  }

  // 校验 lease（0.34 两级租约；EU 续租与过期）
  if (config.lease) {
    const { ttlMs, renewMs } = config.lease;
    const isPositiveInteger = (value: unknown): value is number =>
      typeof value === 'number' && Number.isInteger(value) && value > 0;
    const ttlOk = isPositiveInteger(ttlMs);
    const renewOk = isPositiveInteger(renewMs);
    if (ttlMs !== undefined && !ttlOk) {
      errors.push({
        path: 'lease.ttlMs',
        message: 'lease.ttlMs must be a positive integer',
        value: ttlMs,
      });
    }
    if (renewMs !== undefined && !renewOk) {
      errors.push({
        path: 'lease.renewMs',
        message: 'lease.renewMs must be a positive integer',
        value: renewMs,
      });
    }
    if (renewOk && renewMs < 1000) {
      errors.push({
        path: 'lease.renewMs',
        message: 'lease.renewMs must be at least 1000',
        value: renewMs,
      });
    }
    if (ttlOk && renewOk) {
      if (ttlMs <= renewMs) {
        errors.push({
          path: 'lease.ttlMs',
          message: 'lease.ttlMs must be greater than lease.renewMs',
          value: ttlMs,
        });
      } else if (ttlMs < renewMs + 1000) {
        errors.push({
          path: 'lease.ttlMs',
          message: 'lease.ttlMs must be at least lease.renewMs + 1000',
          value: ttlMs,
        });
      }
    }
  }

  // 校验 transport（0.2；0.22.1 只剩 in-process）
  if (config.transport) {
    const { kind, token } = config.transport;

    if (kind !== undefined && kind !== 'in-process') {
      errors.push({
        path: 'transport.kind',
        message: 'transport.kind must be "in-process"; remote and loopback transports were removed',
        value: kind,
      });
    }
    if (token !== undefined && (typeof token !== 'string' || token.trim() === '')) {
      errors.push({
        path: 'transport.token',
        message: 'transport.token must be a non-empty string',
        value: token,
      });
    }
  }

  // 校验 mcpServers（0.3；map 键为 server 名）
  if (config.mcpServers !== undefined) {
    if (!isPlainObject(config.mcpServers)) {
      errors.push({
        path: 'mcpServers',
        message: 'mcpServers must be a mapping of server name to server config',
        value: config.mcpServers,
      });
    } else {
      for (const [name, raw] of Object.entries(config.mcpServers)) {
        validateMcpServer(name, raw, errors, warnings);
      }
      validateMcpEnvRefs(config.mcpServers as unknown as Record<string, unknown>, errors);
    }
  }

  // 校验 durable（0.3；默认关闭）
  if (config.durable) {
    const { enabled, backend, path, checkpointEvery } = config.durable;
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      errors.push({
        path: 'durable.enabled',
        message: 'durable.enabled must be a boolean',
        value: enabled,
      });
    }
    if (backend !== undefined && backend !== 'file' && backend !== 'memory') {
      errors.push({
        path: 'durable.backend',
        message: 'durable.backend must be "file" or "memory"',
        value: backend,
      });
    }
    if (path !== undefined && (typeof path !== 'string' || path.trim() === '')) {
      errors.push({
        path: 'durable.path',
        message: 'durable.path must be a non-empty string',
        value: path,
      });
    }
    if (checkpointEvery !== undefined && checkpointEvery !== 'iteration') {
      errors.push({
        path: 'durable.checkpointEvery',
        message: 'durable.checkpointEvery must be "iteration" in 0.3',
        value: checkpointEvery,
      });
    }
  }

  // 校验 `node:` 段（0.3 起就有这个块，0.55 起它是唯一的名字；默认回环 + 明文）
  if (config.node !== undefined) {
    if (!isPlainObject(config.node)) {
      errors.push({ path: 'node', message: 'node must be an object' });
    } else {
      validateServeSettings(config.node, errors);
    }
  }

  // 0.56：单一根密钥（只校验环境变量名形状，不读值）
  if (config.security !== undefined) {
    if (!isPlainObject(config.security)) {
      errors.push({ path: 'security', message: 'security must be an object' });
    } else {
      validateEnvName(
        'security.rootSecretEnv',
        (config.security as Record<string, unknown>).rootSecretEnv,
        errors,
      );
    }
  }

  // 校验 gateway（0.49；平台侧，与 `node:` 分区）
  if (config.gateway !== undefined) {
    if (!isPlainObject(config.gateway)) {
      errors.push({ path: 'gateway', message: 'gateway must be an object' });
    } else {
      validateGatewaySettings(config.gateway as GatewayConfig, errors);
    }
  }

  // tools-engine P1 加固：tools_engine 块形状（mode 枚举）+ 双开关一致性交叉校验。
  // 非法组合启动 fail-loud（error），单侧缺省的分离部署形态给 warning，不静默。
  validateToolsEngineSettings(config.toolsEngine, errors);
  validateToolsEnginePoolConsistency(config, errors, warnings);

  // M4 P1：engine_web_control 块值域（开关布尔 / 限速 1..600；未知键由 KNOWN_BLOCK_KEYS 收口）。
  validateEngineWebControlSettings(config.engineWebControl, errors);

  // capability-approval M5：ask 块值域（agent_answer.enabled 布尔，缺省 false；
  // 未知键由 KNOWN_BLOCK_KEYS 收口）。
  validateAskSettings(config.ask, errors);

  // 校验 auth（0.56；WebUI 登录：多 provider，见 auth-strategies）
  if (config.auth !== undefined) {
    if (!isPlainObject(config.auth)) {
      errors.push({ path: 'auth', message: 'auth must be an object' });
    } else {
      validateAuthSettings(config.auth as AuthConfig, errors, warnings);
    }
  }

  // 0.62：跨分区检查 —— `gateway.proxy_nodes: false` 与「启用了 WebUI 登录」互相拆台。
  validateProxyNodesAgainstAuth(config, warnings);

  // 0.61：`http:` 段（浏览器能不能发 RPC 的访问控制，与 `auth.public_origins` 的
  // redirect_uri 来源选择分开）。缺省 = 回落 `auth.public_origins` + 回环通配。
  const httpBlock = (config as unknown as Record<string, unknown>).http;
  if (httpBlock !== undefined) {
    if (!isPlainObject(httpBlock)) {
      errors.push({ path: 'http', message: 'http must be an object' });
    } else {
      validateHttpSettings(httpBlock, errors);
    }
  }

  // 校验 hub（S5；data dir 必须独立）
  if (config.hub !== undefined) {
    if (!isPlainObject(config.hub)) {
      errors.push({ path: 'hub', message: 'hub must be an object' });
    } else {
      validateHubSettings(config.hub as HubConfig, errors, config.dataDir);
    }
  }

  // 校验 connect（0.6；客户端 token/CA）
  if (config.connect !== undefined) {
    if (!isPlainObject(config.connect)) {
      errors.push({ path: 'connect', message: 'connect must be an object' });
    } else {
      const { token, tokenEnv, caFile } = config.connect;
      if (token !== undefined && (typeof token !== 'string' || token === '')) {
        // 不把 token 值放进 error
        errors.push({ path: 'connect.token', message: 'connect.token must be a non-empty string' });
      }
      validateEnvName('connect.tokenEnv', tokenEnv, errors);
      if (caFile !== undefined && (typeof caFile !== 'string' || caFile.trim() === '')) {
        errors.push({
          path: 'connect.caFile',
          message: 'connect.caFile must be a non-empty string',
        });
      }
    }
  }

  // 校验 attention（S9.4；多节点连接与凭据只从 env 读取）
  if (config.attention !== undefined) {
    if (!isPlainObject(config.attention)) {
      errors.push({ path: 'attention', message: 'attention must be an object' });
    } else {
      validateAttentionSettings(config.attention as AttentionConfig, errors);
    }
  }

  // 校验 0.5 trace（tenant 块已在 0.49 T4 删除，旧配置由 R4 fail-fast 拦截）
  if (config.trace !== undefined) {
    if (!isPlainObject(config.trace)) {
      errors.push({ path: 'trace', message: 'trace must be an object' });
    } else {
      validateTrace(config.trace, errors);
    }
  }

  // 校验 0.54 A timeline（调参块；缺省消费 DEFAULT_TIMELINE_OPTIONS。dual_write 键已删，
  // 显式写它由 validateTimeline fail-loud 拒收；写不写由装配层 writesEventLog 单判据决定）
  if (config.timeline !== undefined) {
    if (!isPlainObject(config.timeline)) {
      errors.push({ path: 'timeline', message: 'timeline must be an object' });
    } else {
      validateTimeline(config.timeline as TimelineConfig, errors);
    }
  }

  // 校验 0.4 块；块缺省时不做任何事（保持 0.3 行为）。
  if (config.evals) validateEvals(config.evals, errors);
  if (config.kanban) validateKanban(config.kanban, errors);
  if (config.feishu) validateFeishu(config.feishu, errors, warnings);
  if (config.observability) validateObservability(config.observability, errors);

  // 校验 ui（0.8.5 language；0.11 clearOnStart）
  if (config.ui !== undefined) validateUi(config.ui as unknown as Record<string, unknown>, errors);

  // 校验 mobile（q-mobile-ui-restructure D-1；底导配置块形状，值域深校验候词表裁）。
  if (config.mobile !== undefined) validateMobileSettings(config.mobile, errors);

  // 校验 teams（0.19 S3；全局，tenant overlay 不允许）
  if (config.teams !== undefined) validateTeams(config.teams, errors);

  // 校验 federation（S7；全局，tenant overlay 不允许）
  if (config.federation !== undefined) {
    validateFederation(config.federation, errors, config.host?.nodeId);
  }

  // guardrails / hooks 由装配层映射为同名插件的安装配置（0.6.1），
  // 不再产生「声明但未应用」警告。

  return { valid: errors.length === 0, errors, warnings };
}
