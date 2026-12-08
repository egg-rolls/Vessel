/**
 * Vessel 配置校验器 · 小域 settings（attention/vision/autoPrune/emptyResponse；W1-1 纯移动自 validator.ts，零行为变更）
 * @module @vessel-agent/config
 */

import { parseMobileBottomNav } from '../mobile.js';
import type {
  AttentionConfig,
  AutoPruneConfig,
  ConfigValidationError,
  EmptyResponseConfig,
  MobileConfig,
  UsageLogConfig,
  VisionConfig,
} from '../types.js';
import { absoluteBaseUrlError, isPlainObject, NODE_ID_RE, validateEnvName } from './shared.js';

/** 多节点 attention 的允许键；`token` 不在其中（凭据只从 `tokenEnv` 读取）。 */
const ATTENTION_NODE_KEYS = ['name', 'url', 'tokenEnv', 'nodeId', 'caFile'] as const;

/**
 * 校验 attention 块（S9.4）。
 *
 * 每节点必须有唯一 name、绝对 http(s) URL 与 `tokenEnv`；
 * 内联 `token` 是未知键，直接报错，避免密钥落 YAML。
 */
export function validateAttentionSettings(
  attention: AttentionConfig,
  errors: ConfigValidationError[] = [],
): ConfigValidationError[] {
  const nodes = attention.nodes;
  if (nodes === undefined) return errors;
  if (!Array.isArray(nodes)) {
    errors.push({ path: 'attention.nodes', message: 'attention.nodes must be an array' });
    return errors;
  }
  const seen = new Set<string>();
  nodes.forEach((node, index) => {
    const base = `attention.nodes[${index}]`;
    if (!isPlainObject(node)) {
      errors.push({ path: base, message: 'attention node must be an object' });
      return;
    }
    for (const key of Object.keys(node)) {
      if (!(ATTENTION_NODE_KEYS as readonly string[]).includes(key)) {
        errors.push({
          path: `${base}.${key}`,
          message: `Unknown attention node key "${key}"; tokens must come from tokenEnv`,
        });
      }
    }

    const { name, url, tokenEnv, nodeId, caFile } = node;
    if (typeof name !== 'string' || !NODE_ID_RE.test(name)) {
      errors.push({
        path: `${base}.name`,
        message: `${base}.name must match ${NODE_ID_RE.source}`,
      });
    } else if (seen.has(name)) {
      errors.push({ path: `${base}.name`, message: `duplicate attention node "${name}"` });
    } else {
      seen.add(name);
    }

    if (typeof url !== 'string' || url.trim() === '') {
      errors.push({ path: `${base}.url`, message: `${base}.url must be a non-empty string` });
    } else {
      const message = absoluteBaseUrlError(url, 'attention nodes');
      if (message !== null) errors.push({ path: `${base}.url`, message: `${base}.url ${message}` });
    }

    if (typeof tokenEnv !== 'string' || tokenEnv === '') {
      errors.push({
        path: `${base}.tokenEnv`,
        message: `${base}.token_env is required (human gateway/team token)`,
      });
    } else {
      validateEnvName(`${base}.tokenEnv`, tokenEnv, errors);
    }

    if (nodeId !== undefined && (typeof nodeId !== 'string' || !NODE_ID_RE.test(nodeId))) {
      errors.push({
        path: `${base}.nodeId`,
        message: `${base}.node_id must match ${NODE_ID_RE.source}`,
      });
    }
    if (caFile !== undefined && (typeof caFile !== 'string' || caFile.trim() === '')) {
      errors.push({ path: `${base}.caFile`, message: `${base}.caFile must be a non-empty string` });
    }
  });
  return errors;
}
/**
 * 校验 `vision` 段（0.56）。
 *
 * 这里**不判**「哪个模型支持视觉」（那张表注定与 provider 配置漂移，判据在
 * `provider.vision`）。只判形状与范围：布尔 / 非负整数 / 小时与天数的上下界。
 */
export function validateVisionConfig(
  vision: VisionConfig | undefined,
  errors: ConfigValidationError[] = [],
): ConfigValidationError[] {
  if (vision === undefined) return errors;
  for (const key of ['disabled', 'blobGcEnabled', 'blobGcDryRun'] as const) {
    const value = vision[key];
    if (value !== undefined && typeof value !== 'boolean') {
      errors.push({ path: `vision.${key}`, message: `vision.${key} must be a boolean`, value });
    }
  }
  for (const key of [
    'maxImagesPerRequest',
    'maxImageTokens',
    'orphanGraceHours',
    'blobGcIntervalHours',
  ] as const) {
    const value = vision[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      errors.push({
        path: `vision.${key}`,
        message: `vision.${key} must be a non-negative finite number`,
        value,
      });
    }
  }
  // ①B（q-vision-image-budget-fix）：图片 token 预算比例 ∈ [0, 1]（0 = 不内联任何图）。
  const ratio = vision.imageTokenBudgetRatio;
  if (
    ratio !== undefined &&
    (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio < 0 || ratio > 1)
  ) {
    errors.push({
      path: 'vision.imageTokenBudgetRatio',
      message: 'vision.imageTokenBudgetRatio must be a finite number in [0, 1]',
      value: ratio,
    });
  }
  const ttl = vision.imageBlobTtlDays;
  if (ttl !== undefined && (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl < 1)) {
    errors.push({
      path: 'vision.imageBlobTtlDays',
      message: 'vision.imageBlobTtlDays must be a finite number >= 1',
      value: ttl,
    });
  }
  for (const key of ['detail', 'preprocess'] as const) {
    const value = vision[key];
    if (value !== undefined && (typeof value !== 'string' || value.trim() === '')) {
      errors.push({
        path: `vision.${key}`,
        message: `vision.${key} must be a non-empty string`,
        value,
      });
    }
  }
  return errors;
}

/**
 * 校验 `autoPrune` 段（auto-gc P1；YAML `auto_prune`）。
 *
 * 只判形状与范围（先例 `agent.temporaryTtlHours` / `vision.blobGc*`）：布尔开关 /
 * 非负有限小时数。interval 的 [1, 168] 夹取在消费方 `startAutoPrune`（同 blob GC：
 * validator 拒非法值，夹取归运行时）；olderThan 0 = 纯状态判据，负数无意义（拒绝，
 * 不静默回退默认）。缺省值不在这里落（消费方解析：enabled=true / 24h / 168h）。
 */
export function validateAutoPruneConfig(
  autoPrune: AutoPruneConfig | undefined,
  errors: ConfigValidationError[] = [],
): ConfigValidationError[] {
  if (autoPrune === undefined) return errors;
  for (const key of ['enabled', 'dryRun'] as const) {
    const value = autoPrune[key];
    if (value !== undefined && typeof value !== 'boolean') {
      errors.push({
        path: `autoPrune.${key}`,
        message: `autoPrune.${key} must be a boolean`,
        value,
      });
    }
  }
  for (const key of ['intervalHours', 'olderThanHours'] as const) {
    const value = autoPrune[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      errors.push({
        path: `autoPrune.${key}`,
        message: `autoPrune.${key} must be a non-negative finite number`,
        value,
      });
    }
  }
  return errors;
}

/**
 * 校验 `empty_response` 段（q-empty-response）。
 *
 * 只判形状与范围：布尔 / 0–10 的整数重试上限 / 非空文案。缺省值不在这里落
 * （core loop 内置：启用、2 次）——本段整体可缺省。
 */
export function validateEmptyResponseConfig(
  emptyResponse: EmptyResponseConfig | undefined,
  errors: ConfigValidationError[] = [],
): ConfigValidationError[] {
  if (emptyResponse === undefined) return errors;
  const enabled = emptyResponse.enabled;
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    errors.push({
      path: 'emptyResponse.enabled',
      message: 'emptyResponse.enabled must be a boolean',
      value: enabled,
    });
  }
  const seamless = emptyResponse.seamless;
  if (seamless !== undefined && typeof seamless !== 'boolean') {
    errors.push({
      path: 'emptyResponse.seamless',
      message: 'emptyResponse.seamless must be a boolean',
      value: seamless,
    });
  }
  const maxRetries = emptyResponse.maxRetries;
  if (
    maxRetries !== undefined &&
    (typeof maxRetries !== 'number' ||
      !Number.isFinite(maxRetries) ||
      !Number.isInteger(maxRetries) ||
      maxRetries < 0 ||
      maxRetries > 10)
  ) {
    errors.push({
      path: 'emptyResponse.maxRetries',
      message: 'emptyResponse.maxRetries must be an integer in [0, 10]',
      value: maxRetries,
    });
  }
  const nudge = emptyResponse.nudge;
  if (nudge !== undefined && (typeof nudge !== 'string' || nudge.trim() === '')) {
    errors.push({
      path: 'emptyResponse.nudge',
      message: 'emptyResponse.nudge must be a non-empty string',
      value: nudge,
    });
  }
  return errors;
}
/**
 * 校验 mobile 块（q-mobile-ui-restructure D-1；移动底导配置）。
 *
 * 块形状：mobile 是对象。bottomNav（若有）值域全语义（JSON array / 有效 tab 词表 18 /
 * cap≤5 含 mine / 去重 / mine 常驻右末元素）单源 `parseMobileBottomNav`（../mobile.js
 * leaf，与写回层 `setUserConfigValue` 共享，宪15.5；q-addr-display 两 leaf 同步先例）。
 */
export function validateMobileSettings(
  mobile: MobileConfig,
  errors: ConfigValidationError[] = [],
): ConfigValidationError[] {
  if (!isPlainObject(mobile)) {
    errors.push({ path: 'mobile', message: 'mobile must be an object', value: mobile });
    return errors;
  }
  const bottomNav = (mobile as Record<string, unknown>).bottomNav;
  if (bottomNav !== undefined) {
    const result = parseMobileBottomNav(bottomNav);
    if (!result.ok) {
      errors.push({
        path: 'mobile.bottomNav',
        message: `mobile.bottomNav ${result.reason}`,
        value: bottomNav,
      });
    }
  }
  return errors;
}

/**
 * 校验 `usage_log` 段（q-gateway-run-level-usage-log）。
 *
 * 只判形状与范围：布尔 / 保留 1–365 天 / 单文件 1KiB–512MiB / compaction 子开关布尔。
 * 段整体可缺省（读取器落缺省：启用、14 天、64MB、compaction 启用）。
 */
export function validateUsageLogConfig(
  usageLog: UsageLogConfig | undefined,
  errors: ConfigValidationError[] = [],
): ConfigValidationError[] {
  if (usageLog === undefined) return errors;
  const enabled = usageLog.enabled;
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    errors.push({
      path: 'usageLog.enabled',
      message: 'usageLog.enabled must be a boolean',
      value: enabled,
    });
  }
  const retentionDays = usageLog.retentionDays;
  if (
    retentionDays !== undefined &&
    (typeof retentionDays !== 'number' ||
      !Number.isInteger(retentionDays) ||
      retentionDays < 1 ||
      retentionDays > 365)
  ) {
    errors.push({
      path: 'usageLog.retentionDays',
      message: 'usageLog.retentionDays must be an integer in [1, 365]',
      value: retentionDays,
    });
  }
  const maxFileBytes = usageLog.maxFileBytes;
  if (
    maxFileBytes !== undefined &&
    (typeof maxFileBytes !== 'number' ||
      !Number.isInteger(maxFileBytes) ||
      maxFileBytes < 1024 ||
      maxFileBytes > 512 * 1024 * 1024)
  ) {
    errors.push({
      path: 'usageLog.maxFileBytes',
      message: 'usageLog.maxFileBytes must be an integer in [1024, 536870912]',
      value: maxFileBytes,
    });
  }
  const compaction = usageLog.compaction;
  if (compaction !== undefined) {
    if (!isPlainObject(compaction)) {
      errors.push({
        path: 'usageLog.compaction',
        message: 'usageLog.compaction must be an object',
        value: compaction,
      });
    } else if (compaction.enabled !== undefined && typeof compaction.enabled !== 'boolean') {
      errors.push({
        path: 'usageLog.compaction.enabled',
        message: 'usageLog.compaction.enabled must be a boolean',
        value: compaction.enabled,
      });
    }
  }
  return errors;
}
