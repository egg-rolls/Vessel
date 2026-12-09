/**
 * Vessel 配置校验器 · models 域（W1-1 纯移动自 validator.ts，零行为变更）
 * @module @vessel-agent/config
 */

import * as path from 'node:path';
import { ENV_CADENCE_VALUES, ENV_CHANNEL_VALUES, TEAM_ID_RE } from '@vessel-agent/core';
import { DEFAULT_ENV_CADENCE, PINNED_REQUEST_SCOPES } from '../env-injection.js';
import {
  hitsEntryRef,
  validateCredentialsBlock,
  validateEntriesBlock,
} from '../models-validation.js';
import { validateTeamPolicy } from '../team-policy.js';
import type {
  ConfigValidationError,
  ConfigValidationWarning,
  ContextConfig,
  EnvInjectionConfig,
  EvalsConfig,
  FederationConfig,
  FeishuConfig,
  KanbanConfig,
  ObservabilityConfig,
  PricingConfig,
  ProviderConfig,
  TeamConfigInput,
  TerminationConfig,
  UsageLimitsConfig,
} from '../types.js';
import {
  absoluteBaseUrlError,
  isPlainObject,
  isStringMap,
  MCP_SERVER_NAME_RE,
  NODE_ID_RE,
  validateEnvName,
} from './shared.js';

/** 校验 limits 块（顶层与 agent 子块共用） */
export function validateLimits(
  prefix: string,
  limits: UsageLimitsConfig,
  errors: ConfigValidationError[],
): void {
  const fields: Array<[string, number | undefined, string]> = [
    ['requestLimit', limits.requestLimit, 'Request limit'],
    ['inputTokensLimit', limits.inputTokensLimit, 'Input tokens limit'],
    ['outputTokensLimit', limits.outputTokensLimit, 'Output tokens limit'],
    ['totalCostLimit', limits.totalCostLimit, 'Total cost limit'],
  ];
  for (const [key, value, label] of fields) {
    if (value !== undefined && (typeof value !== 'number' || value < 0)) {
      errors.push({
        path: `${prefix}.${key}`,
        message: `${label} must be a non-negative number`,
        value,
      });
    }
  }
}
/** 校验 pricing 块（0.51：opt-in 模型价格表，单位 = 计价货币 / 百万 token） */
export function validatePricing(pricing: PricingConfig, errors: ConfigValidationError[]): void {
  if (!isPlainObject(pricing.models)) {
    errors.push({
      path: 'pricing.models',
      message: 'pricing.models must be an object keyed by provider.model',
      value: pricing.models,
    });
    return;
  }
  for (const [model, raw] of Object.entries(pricing.models)) {
    const prefix = `pricing.models.${model}`;
    if (model.trim() === '') {
      errors.push({ path: prefix, message: 'Model key must be a non-empty string' });
      continue;
    }
    if (!isPlainObject(raw)) {
      errors.push({ path: prefix, message: 'Model price must be an object', value: raw });
      continue;
    }
    const required: Array<[string, string]> = [
      ['inputPerMillion', 'Input price'],
      ['outputPerMillion', 'Output price'],
    ];
    for (const [key, label] of required) {
      const value = raw[key];
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        errors.push({
          path: `${prefix}.${key}`,
          message: `${label} must be a non-negative number (per 1M tokens)`,
          value,
        });
      }
    }
    for (const key of ['cacheReadPerMillion', 'cacheWritePerMillion'] as const) {
      const value = raw[key];
      if (
        value !== undefined &&
        (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
      ) {
        errors.push({
          path: `${prefix}.${key}`,
          message: 'Cache price must be a non-negative number (per 1M tokens)',
          value,
        });
      }
    }
  }
}

/**
 * 校验 models 块（两面重构 §3.3 / §4.4）：credentials / entries / default。
 * 元数据无密钥值：credential 是加密库引用 id，apiKeyEnv 是 env 间接引用。
 * 块缺省时 validateConfig 根本不进本分节（legacy 配置零误报）。
 * 旧 vendors/aliases 块已删除（§7 一次性迁移）：出现即报错 + 迁移指引。
 */
export function validateModels(
  models: Record<string, unknown>,
  provider: ProviderConfig | undefined,
  errors: ConfigValidationError[],
  warnings: ConfigValidationWarning[] = [],
): void {
  // 两面形状（§3.3 / §4.4）：凭证面 + 模型面；与旧 vendors/aliases 并存于迁移期。
  const credentials = isPlainObject(models.credentials) ? models.credentials : undefined;
  const entries = isPlainObject(models.entries) ? models.entries : undefined;
  if (models.credentials !== undefined && credentials === undefined) {
    errors.push({
      path: 'models.credentials',
      message: 'models.credentials must be an object (credential id -> { baseUrl, apiKeyEnv? })',
    });
  }
  if (credentials !== undefined) validateCredentialsBlock(credentials, errors);
  if (models.entries !== undefined && entries === undefined) {
    errors.push({
      path: 'models.entries',
      message: 'models.entries must be an object (entry key -> model entry)',
    });
  }
  if (entries !== undefined) {
    validateEntriesBlock(entries, credentials, errors, warnings);
  }
  // 已删除块（§7）：用户层首载自动迁移；项目层须手动迁移——出现即报错 + 指引。
  for (const removed of ['vendors', 'aliases'] as const) {
    if (models[removed] !== undefined) {
      errors.push({
        path: `models.${removed}`,
        message:
          `models.${removed} was removed by the model-registry two-face refactor ` +
          '(vendors/aliases -> models.credentials + models.entries). The user config is migrated ' +
          'automatically on first load; a project-layer file must be migrated manually ' +
          '(see docs/dev/design/model-registry-two-face-design.md §7).',
      });
    }
  }
  if (models.default !== undefined) {
    if (typeof models.default !== 'string' || models.default === '') {
      errors.push({
        path: 'models.default',
        message: 'models.default must be a non-empty ref string (an entry key)',
        value: models.default,
      });
    } else if (!hitsEntryRef(models.default, entries, provider)) {
      const registered = entries !== undefined ? Object.keys(entries).join(', ') : '';
      errors.push({
        path: 'models.default',
        message: `Ref "${models.default}" does not hit a registered entry; expected an entry key (registered entries: ${registered || '<none>'}).`,
        value: models.default,
      });
    }
  }
}

/** 校验 termination 块（顶层与 agent 子块共用） */
export function validateTermination(
  prefix: string,
  termination: TerminationConfig,
  errors: ConfigValidationError[],
): void {
  const { maxIterations, maxRuntimeSeconds } = termination;
  if (maxIterations !== undefined) {
    if (typeof maxIterations !== 'number' || maxIterations <= 0) {
      errors.push({
        path: `${prefix}.maxIterations`,
        message: 'Max iterations must be a positive number',
        value: maxIterations,
      });
    }
  }
  if (maxRuntimeSeconds !== undefined) {
    if (typeof maxRuntimeSeconds !== 'number' || maxRuntimeSeconds <= 0) {
      errors.push({
        path: `${prefix}.maxRuntimeSeconds`,
        message: 'Max runtime seconds must be a positive number',
        value: maxRuntimeSeconds,
      });
    }
  }
}

/** 校验 context 块（0.34 S2：阈值与窗口配置的字段范围） */
export function validateContext(context: ContextConfig, errors: ConfigValidationError[]): void {
  const {
    maxTokens,
    maxMessages,
    autoCompact,
    compactThreshold,
    toolResultWhitelist,
    compositionRecord,
  } = context;

  if (
    maxTokens !== undefined &&
    (typeof maxTokens !== 'number' || !Number.isFinite(maxTokens) || maxTokens <= 0)
  ) {
    errors.push({
      path: 'context.maxTokens',
      message: 'Max tokens must be a positive number',
      value: maxTokens,
    });
  }

  if (
    maxMessages !== undefined &&
    (typeof maxMessages !== 'number' || !Number.isInteger(maxMessages) || maxMessages <= 0)
  ) {
    errors.push({
      path: 'context.maxMessages',
      message: 'context.maxMessages must be a positive integer',
      value: maxMessages,
    });
  }

  if (autoCompact !== undefined && typeof autoCompact !== 'boolean') {
    errors.push({
      path: 'context.autoCompact',
      message: 'context.autoCompact must be a boolean',
      value: autoCompact,
    });
  }

  if (
    compactThreshold !== undefined &&
    (typeof compactThreshold !== 'number' || !(compactThreshold > 0 && compactThreshold <= 1))
  ) {
    errors.push({
      path: 'context.compactThreshold',
      message: 'context.compactThreshold must be a number between 0 (exclusive) and 1 (inclusive)',
      value: compactThreshold,
    });
  }

  // q-tool-result-whitelist：数组 of {tool 非空字符串, action? 字符串}。
  // 显式 [] 合法（= 关闭白名单）；缺省合法（= core 内置默认）。
  if (toolResultWhitelist !== undefined) {
    if (!Array.isArray(toolResultWhitelist)) {
      errors.push({
        path: 'context.toolResultWhitelist',
        message: 'context.toolResultWhitelist must be an array of {tool, action?} rules',
        value: toolResultWhitelist,
      });
    } else {
      for (let index = 0; index < toolResultWhitelist.length; index += 1) {
        const rule = toolResultWhitelist[index] as unknown;
        const path = `context.toolResultWhitelist[${index}]`;
        if (typeof rule !== 'object' || rule === null || Array.isArray(rule)) {
          errors.push({
            path,
            message: `${path} must be an object with a non-empty "tool" string`,
            value: rule,
          });
          continue;
        }
        const record = rule as Record<string, unknown>;
        if (typeof record.tool !== 'string' || record.tool.length === 0) {
          errors.push({
            path: `${path}.tool`,
            message: `${path}.tool must be a non-empty string`,
            value: record.tool,
          });
        }
        if (record.action !== undefined && typeof record.action !== 'string') {
          errors.push({
            path: `${path}.action`,
            message: `${path}.action must be a string when present`,
            value: record.action,
          });
        }
      }
    }
  }

  // q-context-composition：布尔开关（缺省 = 开；显式 false = 关）。
  if (compositionRecord !== undefined && typeof compositionRecord !== 'boolean') {
    errors.push({
      path: 'context.compositionRecord',
      message: 'context.compositionRecord must be a boolean',
      value: compositionRecord,
    });
  }
}

/**
 * 校验 env_injection 块（注入节奏框架）：
 * - `default` 若存在必须 ∈ ENV_CADENCE_VALUES；
 * - `scopes` 每键：值 ∈ ENV_CADENCE_VALUES（含 'off'，P2）；键必须在 DEFAULT_ENV_CADENCE（拒未知词，防 typo）；
 * - 键 ∈ PINNED_REQUEST_SCOPES 且值 === 'request' ⇒ 报错拒绝（不静默钳制）；
 *   'off' 允许（D6：静默不破坏前缀不变量，只是模型不知情，UI 文案警示）；
 * - `channels` 每键（P2 轴 C）：值 ∈ ENV_CHANNEL_VALUES；键必须在 DEFAULT_ENV_CADENCE。
 */
export function validateEnvInjection(
  envInjection: EnvInjectionConfig,
  errors: ConfigValidationError[],
): void {
  const { default: defaultCadence, scopes, channels } = envInjection;

  if (
    defaultCadence !== undefined &&
    !(ENV_CADENCE_VALUES as readonly string[]).includes(defaultCadence)
  ) {
    errors.push({
      path: 'envInjection.default',
      message: 'envInjection.default must be one of "request", "run", "off"',
      value: defaultCadence,
    });
  }

  if (scopes !== undefined) {
    for (const [scope, cadence] of Object.entries(scopes)) {
      const scopePath = `envInjection.scopes.${scope}`;
      if (!(scope in DEFAULT_ENV_CADENCE)) {
        errors.push({
          path: scopePath,
          message: `envInjection.scopes.${scope} is not a known scope (see DEFAULT_ENV_CADENCE)`,
          value: cadence,
        });
      }
      if (cadence === undefined) continue;
      if (
        typeof cadence !== 'string' ||
        !(ENV_CADENCE_VALUES as readonly string[]).includes(cadence)
      ) {
        errors.push({
          path: scopePath,
          message: 'envInjection.scopes values must be one of "request", "run", "off"',
          value: cadence,
        });
        continue;
      }
      if (cadence === 'request' && (PINNED_REQUEST_SCOPES as readonly string[]).includes(scope)) {
        errors.push({
          path: scopePath,
          message:
            scope === 'trim'
              ? 'envInjection.scopes.trim is pinned to "run" (segment-start freezing is a prefix invariant); "request" is not configurable ("off" is allowed)'
              : 'envInjection.scopes.model is pinned to "run" (model notice follows the EU first-run lifecycle); "request" is not configurable ("off" is allowed)',
          value: cadence,
        });
      }
    }
  }

  if (channels !== undefined) {
    for (const [scope, channel] of Object.entries(channels)) {
      const channelPath = `envInjection.channels.${scope}`;
      if (!(scope in DEFAULT_ENV_CADENCE)) {
        errors.push({
          path: channelPath,
          message: `envInjection.channels.${scope} is not a known scope (see DEFAULT_ENV_CADENCE)`,
          value: channel,
        });
      }
      if (channel === undefined) continue;
      if (
        typeof channel !== 'string' ||
        !(ENV_CHANNEL_VALUES as readonly string[]).includes(channel)
      ) {
        errors.push({
          path: channelPath,
          message: 'envInjection.channels values must be one of "model+ui", "ui-only"',
          value: channel,
        });
      }
    }
  }
}

/** 校验 evals 块（0.4） */
export function validateEvals(evals: EvalsConfig, errors: ConfigValidationError[]): void {
  const { enabled, dir, outDir, allowNetwork } = evals;

  if (enabled !== undefined && typeof enabled !== 'boolean') {
    errors.push({
      path: 'evals.enabled',
      message: 'evals.enabled must be a boolean',
      value: enabled,
    });
  }
  if (dir !== undefined && (typeof dir !== 'string' || dir.trim() === '')) {
    errors.push({ path: 'evals.dir', message: 'evals.dir must be a non-empty string', value: dir });
  }
  if (outDir !== undefined && (typeof outDir !== 'string' || outDir.trim() === '')) {
    errors.push({
      path: 'evals.outDir',
      message: 'evals.outDir must be a non-empty string',
      value: outDir,
    });
  }
  if (allowNetwork !== undefined && typeof allowNetwork !== 'boolean') {
    errors.push({
      path: 'evals.allowNetwork',
      message: 'evals.allowNetwork must be a boolean',
      value: allowNetwork,
    });
  }
}

/** 校验 kanban 块（q-kanban-view：任务看板查看器；只有 boardPath 一个键） */
export function validateKanban(kanban: KanbanConfig, errors: ConfigValidationError[]): void {
  if (typeof kanban !== 'object' || kanban === null || Array.isArray(kanban)) {
    errors.push({ path: 'kanban', message: 'kanban must be an object' });
    return;
  }
  const { boardPath } = kanban;
  if (boardPath !== undefined && (typeof boardPath !== 'string' || boardPath.trim() === '')) {
    errors.push({
      path: 'kanban.boardPath',
      message: 'kanban.boardPath must be a non-empty string',
      value: boardPath,
    });
  }
}

/**
 * teams 去重键（0.19 S3）：trim 后 `path.resolve`；仅 win32 忽略大小写。
 * 不做 `~` 展开——validator 没有该 helper，展开留给装配层。
 */
function teamWorkspaceKey(workspace: string): string {
  const resolved = path.resolve(workspace.trim());
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 校验 teams 块（0.19 S3；全局配置，tenant overlay 不允许） */
export function validateTeams(teams: unknown, errors: ConfigValidationError[]): void {
  if (!Array.isArray(teams)) {
    errors.push({ path: 'teams', message: 'teams must be an array' });
    return;
  }

  const seen = new Set<string>();
  teams.forEach((raw, index) => {
    const prefix = `teams[${index}]`;
    if (!isPlainObject(raw)) {
      errors.push({ path: prefix, message: 'team entry must be an object' });
      return;
    }
    const team = raw as Partial<TeamConfigInput>;

    if (typeof team.workspace !== 'string' || team.workspace.trim() === '') {
      errors.push({
        path: `${prefix}.workspace`,
        message: 'team workspace must be a non-empty string',
        value: team.workspace,
      });
    } else {
      const key = teamWorkspaceKey(team.workspace);
      if (seen.has(key)) {
        errors.push({
          path: `${prefix}.workspace`,
          message: `duplicate team workspace "${team.workspace.trim()}"`,
          value: team.workspace.trim(),
        });
      } else {
        seen.add(key);
      }
    }

    if (team.name !== undefined && (typeof team.name !== 'string' || team.name.trim() === '')) {
      errors.push({
        path: `${prefix}.name`,
        message: 'team name must be a non-empty string',
        value: team.name,
      });
    }
    if (
      team.description !== undefined &&
      (typeof team.description !== 'string' || team.description.trim() === '')
    ) {
      errors.push({
        path: `${prefix}.description`,
        message: 'team description must be a non-empty string',
        value: team.description,
      });
    }
    if (team.policy !== undefined) {
      if (!isPlainObject(team.policy)) {
        errors.push({
          path: `${prefix}.policy`,
          message: 'team policy must be an object',
          value: team.policy,
        });
      } else {
        for (const issue of validateTeamPolicy(team.policy)) {
          errors.push({
            path:
              issue.field === undefined ? `${prefix}.policy` : `${prefix}.policy.${issue.field}`,
            message: issue.message,
          });
        }
      }
    }
  });
}

/** federation peer 允许的键（camelCase；YAML snake 已由 loader 转换）。 */
const FEDERATION_PEER_KEYS = new Set([
  'nodeId',
  'teamId',
  'name',
  'url',
  'tokenEnv',
  'tokenSecret',
  'caFile',
  'direction',
  'localTeamId',
  'allowDirectory',
  'token',
]);

/**
 * q-federation-peer-alias：peers 别名形状。
 *
 * 与 `NODE_ID_RE` 同形（别名要么当 2 段、要么当 3 段的 node 段，两处都得收得下），
 * 大小写不敏感匹配，所以这里只做形状检查、不强制小写。
 */
const PEER_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * 校验 federation 块（S7；全局，tenant overlay 不允许）。
 *
 * 默认拒绝：未知字段不参与放行；明文 `token` 明确拒绝，只接受 `tokenEnv`。
 */
export function validateFederation(
  federation: unknown,
  errors: ConfigValidationError[],
  hostNodeId: string | undefined,
): void {
  if (!isPlainObject(federation)) {
    errors.push({ path: 'federation', message: 'federation must be an object' });
    return;
  }
  const { enabled, maxHops, rateLimitPerMinute, peers, allowFileSecrets } =
    federation as Partial<FederationConfig>;

  if (enabled !== undefined && typeof enabled !== 'boolean') {
    errors.push({
      path: 'federation.enabled',
      message: 'federation.enabled must be a boolean',
      value: enabled,
    });
  }
  if (allowFileSecrets !== undefined && typeof allowFileSecrets !== 'boolean') {
    errors.push({
      path: 'federation.allowFileSecrets',
      message: 'federation.allowFileSecrets must be a boolean',
      value: allowFileSecrets,
    });
  }
  if (
    maxHops !== undefined &&
    (typeof maxHops !== 'number' || !Number.isInteger(maxHops) || maxHops < 1 || maxHops > 16)
  ) {
    errors.push({
      path: 'federation.maxHops',
      message: 'federation.maxHops must be an integer between 1 and 16',
      value: maxHops,
    });
  }
  if (
    rateLimitPerMinute !== undefined &&
    (typeof rateLimitPerMinute !== 'number' ||
      !Number.isInteger(rateLimitPerMinute) ||
      rateLimitPerMinute < 1 ||
      rateLimitPerMinute > 600)
  ) {
    errors.push({
      path: 'federation.rateLimitPerMinute',
      message: 'federation.rateLimitPerMinute must be an integer between 1 and 600',
      value: rateLimitPerMinute,
    });
  }
  if (peers === undefined) return;
  if (!Array.isArray(peers)) {
    errors.push({ path: 'federation.peers', message: 'federation.peers must be an array' });
    return;
  }

  const seen = new Set<string>();
  // q-federation-peer-alias：别名唯一性（大小写不敏感，与解析侧匹配口径一致）。
  const seenAliases = new Map<string, string>();
  peers.forEach((raw, index) => {
    const base = `federation.peers[${index}]`;
    if (!isPlainObject(raw)) {
      errors.push({ path: base, message: `${base} must be an object` });
      return;
    }
    const peer = raw as Record<string, unknown>;

    for (const key of Object.keys(peer)) {
      if (FEDERATION_PEER_KEYS.has(key)) continue;
      errors.push({
        path: `${base}.${key}`,
        message: `${base}.${key} is not a valid federation peer key`,
      });
    }

    if (peer.token !== undefined) {
      errors.push({
        path: `${base}.token`,
        message: `${base}.token is not allowed; use tokenEnv`,
      });
    }

    let nodeId: string | undefined;
    if (typeof peer.nodeId !== 'string' || !NODE_ID_RE.test(peer.nodeId)) {
      errors.push({
        path: `${base}.nodeId`,
        message: `${base}.node_id must match ${NODE_ID_RE.source}`,
      });
    } else {
      nodeId = peer.nodeId;
      if (hostNodeId !== undefined && peer.nodeId === hostNodeId) {
        errors.push({
          path: `${base}.nodeId`,
          message: `${base}.node_id must not equal this node's node_id`,
        });
      }
    }

    let teamId: string | undefined;
    if (typeof peer.teamId !== 'string' || !TEAM_ID_RE.test(peer.teamId)) {
      errors.push({
        path: `${base}.teamId`,
        message: `${base}.team_id must match ${TEAM_ID_RE.source}`,
      });
    } else {
      teamId = peer.teamId;
    }

    if (
      peer.localTeamId !== undefined &&
      (typeof peer.localTeamId !== 'string' || !TEAM_ID_RE.test(peer.localTeamId))
    ) {
      errors.push({
        path: `${base}.localTeamId`,
        message: `${base}.localTeamId must match ${TEAM_ID_RE.source}`,
      });
    }

    // q-federation-peer-alias：可选对端别名。空串视同未登记（不占名、不报错），
    // 非空则必须与 node_id 同形（2 段当 team 段 / 3 段当 node 段都要收得下）。
    if (peer.name !== undefined) {
      if (typeof peer.name !== 'string') {
        errors.push({
          path: `${base}.name`,
          message: `${base}.name must be a string`,
          value: peer.name,
        });
      } else if (peer.name.trim() !== '') {
        const alias = peer.name.trim();
        if (!PEER_ALIAS_RE.test(alias)) {
          errors.push({
            path: `${base}.name`,
            message: `${base}.name must match ${PEER_ALIAS_RE.source}`,
          });
        } else {
          const key = alias.toLowerCase();
          const owner = seenAliases.get(key);
          if (owner === undefined) {
            seenAliases.set(
              key,
              nodeId === undefined || teamId === undefined ? '' : `${nodeId}:${teamId}`,
            );
          } else {
            // 重复别名 = 别名不可用于寻址（解析侧会 fail-loud）。配置期就报错，
            // 让用户改配置，而不是等到发送时才发现。
            errors.push({
              path: `${base}.name`,
              message:
                `duplicate federation peer alias "${alias}"` +
                (owner !== '' ? ` (also registered by ${owner})` : ''),
            });
          }
        }
      }
    }

    const direction = peer.direction;
    if (
      direction !== undefined &&
      direction !== 'in' &&
      direction !== 'out' &&
      direction !== 'both'
    ) {
      errors.push({
        path: `${base}.direction`,
        message: `${base}.direction must be "in", "out", or "both"`,
      });
    }
    const needsUrl = direction !== 'in';
    if (peer.url === undefined) {
      if (needsUrl) {
        errors.push({
          path: `${base}.url`,
          message: `${base}.url is required when direction includes out`,
        });
      }
    } else if (typeof peer.url !== 'string' || peer.url.trim() === '') {
      errors.push({ path: `${base}.url`, message: `${base}.url must be a non-empty string` });
    } else {
      const message = federationUrlError(peer.url);
      if (message !== null) errors.push({ path: `${base}.url`, message: `${base}.url ${message}` });
    }

    // token 来源二选一：tokenEnv（env 名）或 tokenSecret:true（node SecretStore）。
    if (peer.tokenSecret !== undefined && typeof peer.tokenSecret !== 'boolean') {
      errors.push({
        path: `${base}.tokenSecret`,
        message: `${base}.token_secret must be a boolean`,
        value: peer.tokenSecret,
      });
    }
    if (peer.tokenSecret === true) {
      if (peer.tokenEnv !== undefined) {
        errors.push({
          path: `${base}.tokenEnv`,
          message: `${base}.tokenEnv must not be combined with token_secret; use one token source`,
        });
      }
    } else if (typeof peer.tokenEnv !== 'string' || peer.tokenEnv === '') {
      errors.push({
        path: `${base}.tokenEnv`,
        message: `${base}.tokenEnv is required (or set token_secret: true)`,
      });
    } else {
      validateEnvName(`${base}.tokenEnv`, peer.tokenEnv, errors);
    }

    if (
      peer.caFile !== undefined &&
      (typeof peer.caFile !== 'string' || peer.caFile.trim() === '')
    ) {
      errors.push({ path: `${base}.caFile`, message: `${base}.caFile must be a non-empty string` });
    }

    if (peer.allowDirectory !== undefined && typeof peer.allowDirectory !== 'boolean') {
      errors.push({
        path: `${base}.allowDirectory`,
        message: `${base}.allow_directory must be a boolean`,
        value: peer.allowDirectory,
      });
    }

    if (nodeId !== undefined && teamId !== undefined) {
      const key = `${nodeId}\u0000${teamId}`;
      if (seen.has(key)) {
        errors.push({
          path: `${base}.teamId`,
          message: `duplicate federation peer "${nodeId}:${teamId}"`,
        });
      } else {
        seen.add(key);
      }
    }
  });
}

/** 校验 feishu 块（0.4；0.4 已移除单 agent_id） */
export function validateFeishu(
  feishu: FeishuConfig,
  errors: ConfigValidationError[],
  warnings: ConfigValidationWarning[],
): void {
  const {
    enabled,
    appId,
    appSecret,
    domain,
    allowedChatIds,
    allowedUserIds,
    mentionPolicy,
    ackReaction,
    sessionPrefix,
    replyTimeoutMs,
    maxReplyChars,
    maxMembers,
  } = feishu;

  if (enabled !== undefined && typeof enabled !== 'boolean') {
    errors.push({
      path: 'feishu.enabled',
      message: 'feishu.enabled must be a boolean',
      value: enabled,
    });
  }
  if (appId !== undefined && typeof appId !== 'string') {
    errors.push({ path: 'feishu.appId', message: 'feishu.appId must be a string', value: appId });
  }
  if (appSecret !== undefined && typeof appSecret !== 'string') {
    // 不把 secret 值放进 error
    errors.push({ path: 'feishu.appSecret', message: 'feishu.appSecret must be a string' });
  }
  validateEnvName('feishu.appSecretEnv', feishu.appSecretEnv, errors);
  if (domain !== undefined && domain !== 'feishu' && domain !== 'lark') {
    errors.push({
      path: 'feishu.domain',
      message: 'feishu.domain must be "feishu" or "lark"',
      value: domain,
    });
  }
  if (
    allowedChatIds !== undefined &&
    (!Array.isArray(allowedChatIds) ||
      allowedChatIds.some((id) => typeof id !== 'string' || id.trim() === ''))
  ) {
    errors.push({
      path: 'feishu.allowedChatIds',
      message: 'feishu.allowedChatIds must be an array of non-empty strings',
      value: allowedChatIds,
    });
  }
  if (
    allowedUserIds !== undefined &&
    (!Array.isArray(allowedUserIds) ||
      allowedUserIds.some((id) => typeof id !== 'string' || id.trim() === ''))
  ) {
    errors.push({
      path: 'feishu.allowedUserIds',
      message: 'feishu.allowedUserIds must be an array of non-empty strings',
      value: allowedUserIds,
    });
  }
  if (mentionPolicy !== undefined && mentionPolicy !== 'mention-only' && mentionPolicy !== 'all') {
    errors.push({
      path: 'feishu.mentionPolicy',
      message: 'feishu.mentionPolicy must be "mention-only" or "all"',
      value: mentionPolicy,
    });
  }
  if (ackReaction !== undefined && typeof ackReaction !== 'boolean') {
    errors.push({
      path: 'feishu.ackReaction',
      message: 'feishu.ackReaction must be a boolean',
      value: ackReaction,
    });
  }
  if (
    sessionPrefix !== undefined &&
    (typeof sessionPrefix !== 'string' ||
      sessionPrefix.trim() === '' ||
      /\s/.test(sessionPrefix) ||
      sessionPrefix.includes(':') ||
      sessionPrefix.includes('/') ||
      sessionPrefix.includes('\\'))
  ) {
    errors.push({
      path: 'feishu.sessionPrefix',
      message: 'feishu.sessionPrefix must be non-empty without ":" or path separators',
      value: sessionPrefix,
    });
  }
  // P1-A6（D2=b）：sessionPrefix 已无运行时消费（成员寻址由 id feishu_<chat_id> 承担），
  // 标 deprecated；保留校验以兼容旧 yaml，下个大版本删除。
  if (sessionPrefix !== undefined) {
    warnings.push({
      path: 'feishu.sessionPrefix',
      message:
        'feishu.session_prefix is deprecated and has no runtime effect (member addressing uses ' +
        'id feishu_<chat_id>); it is kept for backward compatibility and will be removed in the ' +
        'next major version. Remove it from your config.',
      value: sessionPrefix,
    });
  }
  if (
    replyTimeoutMs !== undefined &&
    (!Number.isInteger(replyTimeoutMs) || replyTimeoutMs < 1 || replyTimeoutMs > 86400000)
  ) {
    errors.push({
      path: 'feishu.replyTimeoutMs',
      message: 'feishu.replyTimeoutMs must be an integer between 1 and 86400000',
      value: replyTimeoutMs,
    });
  }
  if (
    maxReplyChars !== undefined &&
    (!Number.isInteger(maxReplyChars) || maxReplyChars < 1 || maxReplyChars > 100000)
  ) {
    errors.push({
      path: 'feishu.maxReplyChars',
      message: 'feishu.maxReplyChars must be an integer between 1 and 100000',
      value: maxReplyChars,
    });
  }
  if (
    maxMembers !== undefined &&
    (!Number.isInteger(maxMembers) || maxMembers < 1 || maxMembers > 64)
  ) {
    errors.push({
      path: 'feishu.maxMembers',
      message: 'feishu.maxMembers must be an integer between 1 and 64',
      value: maxMembers,
    });
  }

  // 启用态必填：env 已在 loader 合并，这里只看最终 config。
  if (enabled === true) {
    if (typeof appId !== 'string' || appId.trim() === '') {
      errors.push({
        path: 'feishu.appId',
        message: 'feishu.appId is required when feishu.enabled is true',
      });
    }
    if (typeof appSecret !== 'string' || appSecret.trim() === '') {
      errors.push({
        path: 'feishu.appSecret',
        message: 'feishu.appSecret is required when feishu.enabled is true',
      });
    }
  }
}

/** observability.log 允许值（与 core log-hub / ObservabilityLogConfig 一致） */
const LOG_LEVELS: readonly string[] = ['debug', 'info', 'warn', 'error'];
const LOG_COLORS: readonly string[] = ['auto', 'always', 'never'];
const LOG_FORMATS: readonly string[] = ['pretty', 'json'];
const LOG_TIMES: readonly string[] = ['auto', 'none', 'clock', 'iso'];
/** modules 的键是事件名前缀（小写域段；连字符等不合法，最长前缀匹配按点分段）。 */
const LOG_MODULE_PREFIX = /^[a-z][a-z0-9_.]*$/;

/** 校验 observability.log（枚举 + modules 映射；未知键由 findUnknownNestedKeys 报） */
function validateObservabilityLog(log: unknown, errors: ConfigValidationError[]): void {
  if (!isPlainObject(log)) {
    errors.push({
      path: 'observability.log',
      message: 'observability.log must be an object',
      value: log,
    });
    return;
  }
  const enumField = (key: string, allowed: readonly string[]): void => {
    const value = log[key];
    if (value !== undefined && (typeof value !== 'string' || !allowed.includes(value))) {
      errors.push({
        path: `observability.log.${key}`,
        message: `observability.log.${key} must be one of ${allowed.join(' | ')}`,
        value,
      });
    }
  };
  enumField('level', LOG_LEVELS);
  enumField('color', LOG_COLORS);
  enumField('format', LOG_FORMATS);
  enumField('time', LOG_TIMES);
  if (log.modules === undefined) return;
  if (!isPlainObject(log.modules)) {
    errors.push({
      path: 'observability.log.modules',
      message: 'observability.log.modules must be a map of event-name prefix to level',
      value: log.modules,
    });
    return;
  }
  for (const [prefix, level] of Object.entries(log.modules)) {
    if (!LOG_MODULE_PREFIX.test(prefix)) {
      errors.push({
        path: `observability.log.modules.${prefix}`,
        message:
          'observability.log.modules keys must be lowercase event-name prefixes matching ^[a-z][a-z0-9_.]*$',
        value: prefix,
      });
    }
    if (typeof level !== 'string' || !LOG_LEVELS.includes(level)) {
      errors.push({
        path: `observability.log.modules.${prefix}`,
        message: `observability.log.modules.${prefix} must be one of ${LOG_LEVELS.join(' | ')}`,
        value: level,
      });
    }
  }
}

/** 校验 observability 块（0.4；0.14 showProcessErrors；日志中枢 log） */
export function validateObservability(
  observability: ObservabilityConfig,
  errors: ConfigValidationError[],
): void {
  const { eventHistory, metrics, showProcessErrors, log } = observability;

  if (eventHistory !== undefined && (!Number.isInteger(eventHistory) || eventHistory < 0)) {
    errors.push({
      path: 'observability.eventHistory',
      message: 'observability.eventHistory must be a non-negative integer',
      value: eventHistory,
    });
  }
  if (metrics !== undefined && typeof metrics !== 'boolean') {
    errors.push({
      path: 'observability.metrics',
      message: 'observability.metrics must be a boolean',
      value: metrics,
    });
  }
  if (showProcessErrors !== undefined && typeof showProcessErrors !== 'boolean') {
    errors.push({
      path: 'observability.showProcessErrors',
      message: 'observability.showProcessErrors must be a boolean',
      value: showProcessErrors,
    });
  }
  if (log !== undefined) validateObservabilityLog(log, errors);
}

/** `ui.statusBars` 允许值（0.13） */
const UI_STATUS_BARS: ReadonlySet<string> = new Set(['top', 'bottom', 'both', 'none']);

/** `ui.verbosity` 允许值（0.14） */
const UI_VERBOSITY: ReadonlySet<string> = new Set(['minimal', 'normal', 'debug']);

/** `ui.errorLevel` 允许值（0.14） */
const UI_ERROR_LEVELS: ReadonlySet<string> = new Set(['user', 'all']);

/** `ui.addressStyle` 允许值（q-addr-display；与 agent 包 ADDRESS_STYLES 同步） */
const UI_ADDRESS_STYLES: ReadonlySet<string> = new Set(['name', 'compact', 'full']);

/**
 * `ui.depthColor.*` number 键值域（depth-color §6.1）：L 上/下界由全 360 色相
 * WCAG 对比度实证锁定（light ≤0.51 / dark ≥0.73，全 C 值域边界压力档仍 ≥4.5:1）。
 * 与 serve config.set NUMBER_KEYS / CLI ui-settings 白名单同界。
 */
const UI_DEPTH_COLOR_RANGES: Readonly<
  Record<string, { min: number; max: number; maxExclusive?: boolean }>
> = {
  rootHue: { min: 0, max: 360, maxExclusive: true },
  hueStep: { min: 0, max: 360 },
  lightnessLight: { min: 0.3, max: 0.51 },
  chromaLight: { min: 0, max: 0.37 },
  lightnessDark: { min: 0.73, max: 0.95 },
  chromaDark: { min: 0, max: 0.37 },
};

/** 校验 ui 块（0.8.5 language；0.11 clearOnStart；0.11.1 showReasoning；0.13/0.14 可见性；0.15 askUser） */
export function validateUi(ui: Record<string, unknown>, errors: ConfigValidationError[]): void {
  if (!isPlainObject(ui)) {
    errors.push({ path: 'ui', message: 'ui must be an object', value: ui });
    return;
  }
  if (ui.language !== undefined && typeof ui.language !== 'string') {
    errors.push({
      path: 'ui.language',
      message: 'ui.language must be a string',
      value: ui.language,
    });
  }
  if (ui.clearOnStart !== undefined && typeof ui.clearOnStart !== 'boolean') {
    errors.push({
      path: 'ui.clearOnStart',
      message: 'ui.clearOnStart must be a boolean',
      value: ui.clearOnStart,
    });
  }
  if (ui.showReasoning !== undefined && typeof ui.showReasoning !== 'boolean') {
    errors.push({
      path: 'ui.showReasoning',
      message: 'ui.showReasoning must be a boolean',
      value: ui.showReasoning,
    });
  }
  if (
    ui.statusBars !== undefined &&
    (typeof ui.statusBars !== 'string' || !UI_STATUS_BARS.has(ui.statusBars))
  ) {
    errors.push({
      path: 'ui.statusBars',
      message: 'ui.statusBars must be one of "top", "bottom", "both", "none"',
      value: ui.statusBars,
    });
  }
  if (
    ui.verbosity !== undefined &&
    (typeof ui.verbosity !== 'string' || !UI_VERBOSITY.has(ui.verbosity))
  ) {
    errors.push({
      path: 'ui.verbosity',
      message: 'ui.verbosity must be one of "minimal", "normal", "debug"',
      value: ui.verbosity,
    });
  }
  if (ui.showInternalEvents !== undefined && typeof ui.showInternalEvents !== 'boolean') {
    errors.push({
      path: 'ui.showInternalEvents',
      message: 'ui.showInternalEvents must be a boolean',
      value: ui.showInternalEvents,
    });
  }
  // q-msg-visibility：消息显示五 toggle（缺省 = 现行默认行为；system 回退旧键）。
  if (ui.messageVisibility !== undefined) {
    if (!isPlainObject(ui.messageVisibility)) {
      errors.push({
        path: 'ui.messageVisibility',
        message: 'ui.messageVisibility must be an object',
        value: ui.messageVisibility,
      });
    } else {
      for (const key of ['reasoning', 'tools', 'environment', 'source', 'system'] as const) {
        const value = ui.messageVisibility[key];
        if (value !== undefined && typeof value !== 'boolean') {
          errors.push({
            path: `ui.messageVisibility.${key}`,
            message: `ui.messageVisibility.${key} must be a boolean`,
            value,
          });
        }
      }
    }
  }
  if (ui.showArchived !== undefined && typeof ui.showArchived !== 'boolean') {
    errors.push({
      path: 'ui.showArchived',
      message: 'ui.showArchived must be a boolean',
      value: ui.showArchived,
    });
  }
  // q-retired-session-toggle：会话卡片列表是否显示退休会话（缺省 false = 隐藏）。
  if (ui.showRetiredSessions !== undefined && typeof ui.showRetiredSessions !== 'boolean') {
    errors.push({
      path: 'ui.showRetiredSessions',
      message: 'ui.showRetiredSessions must be a boolean',
      value: ui.showRetiredSessions,
    });
  }
  if (
    ui.errorLevel !== undefined &&
    (typeof ui.errorLevel !== 'string' || !UI_ERROR_LEVELS.has(ui.errorLevel))
  ) {
    errors.push({
      path: 'ui.errorLevel',
      message: 'ui.errorLevel must be one of "user", "all"',
      value: ui.errorLevel,
    });
  }
  if (ui.expandCards !== undefined && typeof ui.expandCards !== 'boolean') {
    errors.push({
      path: 'ui.expandCards',
      message: 'ui.expandCards must be a boolean',
      value: ui.expandCards,
    });
  }
  if (ui.askUser !== undefined && typeof ui.askUser !== 'boolean') {
    errors.push({
      path: 'ui.askUser',
      message: 'ui.askUser must be a boolean',
      value: ui.askUser,
    });
  }
  if (ui.notify !== undefined && typeof ui.notify !== 'boolean') {
    errors.push({
      path: 'ui.notify',
      message: 'ui.notify must be a boolean',
      value: ui.notify,
    });
  }
  if (
    ui.addressStyle !== undefined &&
    (typeof ui.addressStyle !== 'string' || !UI_ADDRESS_STYLES.has(ui.addressStyle))
  ) {
    errors.push({
      path: 'ui.addressStyle',
      message: 'ui.addressStyle must be one of "name", "compact", "full"',
      value: ui.addressStyle,
    });
  }
  // depth-color：会话卡树深度配色（值域 = 对比度护栏，§6.1/§7.2 实证锁定）。
  if (ui.depthColor !== undefined) {
    if (!isPlainObject(ui.depthColor)) {
      errors.push({
        path: 'ui.depthColor',
        message: 'ui.depthColor must be an object',
        value: ui.depthColor,
      });
    } else {
      const depthColor = ui.depthColor;
      if (depthColor.enabled !== undefined && typeof depthColor.enabled !== 'boolean') {
        errors.push({
          path: 'ui.depthColor.enabled',
          message: 'ui.depthColor.enabled must be a boolean',
          value: depthColor.enabled,
        });
      }
      for (const [key, range] of Object.entries(UI_DEPTH_COLOR_RANGES)) {
        const value = depthColor[key];
        if (value === undefined) continue;
        const upperOk =
          typeof value === 'number' &&
          (range.maxExclusive === true ? value < range.max : value <= range.max);
        if (typeof value !== 'number' || !Number.isFinite(value) || value < range.min || !upperOk) {
          errors.push({
            path: `ui.depthColor.${key}`,
            message: `ui.depthColor.${key} must be a number in [${range.min}, ${range.max}${range.maxExclusive === true ? ')' : ']'}`,
            value,
          });
        }
      }
    }
  }
}
/** 校验单个 MCP server 配置 */
export function validateMcpServer(
  name: string,
  raw: unknown,
  errors: ConfigValidationError[],
  warnings: ConfigValidationWarning[],
): void {
  const prefix = `mcpServers.${name}`;

  if (!MCP_SERVER_NAME_RE.test(name)) {
    errors.push({
      path: prefix,
      message: `MCP server name "${name}" must be 1-64 chars of [A-Za-z0-9_-]`,
      value: name,
    });
  }

  if (!isPlainObject(raw)) {
    errors.push({
      path: prefix,
      message: `${prefix} must be an object`,
      value: raw,
    });
    return;
  }

  const cfg = raw as Record<string, unknown>;
  const transport = cfg.transport;
  if (transport !== 'stdio' && transport !== 'http') {
    errors.push({
      path: `${prefix}.transport`,
      message: `${prefix}.transport must be "stdio" or "http"`,
      value: transport,
    });
  }

  const commandInvalid = typeof cfg.command !== 'string' || cfg.command.trim() === '';
  if (transport === 'stdio' && commandInvalid) {
    errors.push({
      path: `${prefix}.command`,
      message: `${prefix}.command is required for transport "stdio"`,
      value: cfg.command,
    });
  }
  if (transport === 'stdio' && cfg.url !== undefined) {
    warnings.push({
      path: `${prefix}.url`,
      message: `${prefix}.url is ignored for transport "stdio"`,
      value: cfg.url,
    });
  }

  const urlInvalid = typeof cfg.url !== 'string' || !/^https?:\/\//.test(cfg.url);
  if (transport === 'http' && urlInvalid) {
    errors.push({
      path: `${prefix}.url`,
      message: `${prefix}.url must be an http(s) URL for transport "http"`,
      value: cfg.url,
    });
  }
  if (
    transport === 'http' &&
    (cfg.command !== undefined || cfg.args !== undefined || cfg.env !== undefined)
  ) {
    warnings.push({
      path: `${prefix}.command`,
      message: `${prefix}.command/args/env are ignored for transport "http"`,
      value: cfg.command,
    });
  }

  if (cfg.args !== undefined) {
    if (!Array.isArray(cfg.args) || cfg.args.some((v) => typeof v !== 'string')) {
      errors.push({
        path: `${prefix}.args`,
        message: `${prefix}.args must be an array of strings`,
        value: cfg.args,
      });
    }
  }
  if (cfg.env !== undefined && !isStringMap(cfg.env)) {
    errors.push({
      path: `${prefix}.env`,
      message: `${prefix}.env must be a mapping of non-empty names to strings`,
      value: cfg.env,
    });
  }
  if (cfg.headers !== undefined && !isStringMap(cfg.headers)) {
    errors.push({
      path: `${prefix}.headers`,
      message: `${prefix}.headers must be a mapping of non-empty names to strings`,
      value: cfg.headers,
    });
  }
  if (cfg.enabled !== undefined && typeof cfg.enabled !== 'boolean') {
    errors.push({
      path: `${prefix}.enabled`,
      message: `${prefix}.enabled must be a boolean`,
      value: cfg.enabled,
    });
  }
  if (cfg.toolPrefix !== undefined && typeof cfg.toolPrefix !== 'boolean') {
    errors.push({
      path: `${prefix}.toolPrefix`,
      message: `${prefix}.toolPrefix must be a boolean`,
      value: cfg.toolPrefix,
    });
  }
  for (const key of ['connectTimeoutMs', 'toolTimeoutMs'] as const) {
    const value = cfg[key];
    if (value !== undefined && (!Number.isInteger(value) || (value as number) <= 0)) {
      errors.push({
        path: `${prefix}.${key}`,
        message: `${prefix}.${key} must be a positive integer`,
        value,
      });
    }
  }
  if (cfg.autoApproveTools !== undefined) {
    if (
      !Array.isArray(cfg.autoApproveTools) ||
      cfg.autoApproveTools.some((v) => typeof v !== 'string')
    ) {
      errors.push({
        path: `${prefix}.autoApproveTools`,
        message: `${prefix}.autoApproveTools must be an array of strings`,
        value: cfg.autoApproveTools,
      });
    }
  }
}
/** S7：federation peer URL；与节点 URL 同规则。 */
function federationUrlError(value: string): string | null {
  return absoluteBaseUrlError(value, 'federation peers');
}
