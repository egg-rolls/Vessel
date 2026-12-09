/**
 * Vessel 配置校验器 · unknown-keys 域（W1-1 纯移动自 validator.ts，零行为变更）
 * @module @vessel-agent/config
 */

import { isPlainObject, MCP_SERVER_KEYS, PRICING_MODEL_KEYS } from './shared.js';

/**
 * 检查配置是否有未知键（camelCase，由 loader 映射后产出的对象）。
 * @param config 配置对象
 * @param knownKeys 已知键列表
 * @returns 未知键列表
 */
export function findUnknownKeys(config: object, knownKeys: string[]): string[] {
  return Object.keys(config).filter((key) => !knownKeys.includes(key));
}

/** 已知的配置块键（camelCase，ADR-019）；用于嵌套未知键检查 */
export const KNOWN_BLOCK_KEYS: Readonly<Record<string, readonly string[]>> = {
  provider: [
    'name',
    'apiKey',
    'apiKeyEnv',
    'baseUrl',
    'model',
    'temperature',
    'maxTokens',
    'timeoutMs',
    'idleTimeoutMs',
    'promptCache',
  ],
  // model-registry 两面重构：models 块 = credentials / entries（§3/§4）。map 键（凭证 id /
  // 条目键 / wire model id）属数据不属配置键，未知键检查在 findUnknownNestedKeys 逐层做。
  // 旧 vendors/aliases 已删除：出现即未知键错误（validateModels 另附迁移指引）。
  models: ['default', 'credentials', 'entries'],
  'models.credentials': ['baseUrl', 'apiKeyEnv'],
  'models.entries': ['name', 'provider', 'mode', 'credential', 'pricing', 'param', 'info'],
  'models.entries.pricing': [
    'inputPerMillion',
    'outputPerMillion',
    'cacheReadPerMillion',
    'cacheWritePerMillion',
  ],
  'models.entries.param': ['temperature', 'maxTokens', 'topP', 'promptCache', 'extra'],
  // info 子树不做已知键收口（§10.3 未知键读容忍）；param.extra 是自由请求参数 map，同不收口。
  agent: [
    'name',
    'systemPrompt',
    'model',
    'temperature',
    'maxTokens',
    'cwd',
    'enabled',
    'defaultVisibility',
    'followReplies',
    'limits',
    'termination',
    'permissionMode',
    'readOnlyTools',
    'ownerId',
    'temporaryTtlHours',
    'inboxMaxMessages',
    'teamMemberLimit',
  ],
  session: ['backend', 'storagePath', 'maxHistory'],
  // 注入节奏框架：scopes 的键是 scope 词（数据不属配置键），未知词拒绝在
  // validateEnvInjection 里按 DEFAULT_ENV_CADENCE 做。
  envInjection: ['default', 'scopes', 'channels'],
  pricing: ['models'],
  permission: ['autoApprove', 'neverAutoApprove'],
  update: ['autoCheck', 'channel', 'source'],
  host: ['nodeId', 'nodeName'],
  scheduler: ['maxConcurrency', 'maxQueueSize', 'perBodySerial'],
  // 0.34：两级 body/session 租约。
  lease: ['ttlMs', 'renewMs'],
  transport: ['kind', 'token'],
  durable: ['enabled', 'backend', 'path', 'checkpointEvery'],
  // 0.55：`node:` 是这个块的唯一名字（`serve:` 段已移除，loader 读到直接报错）。
  node: [
    'hostname',
    'allowedOrigins',
    'port',
    'allowRemote',
    'tls',
    'token',
    'tokenEnv',
    'tokens',
    'pluginHttp',
    'proxySecretEnv',
    // q-restart-p2b：stop 侧 safepoint drain 配置面（mode/safepoint_budget_ms/auto_resume，
    // 子键未知校验 mirror node.tls，见 KNOWN_DRAIN_KEYS）。
    'drain',
  ],
  security: ['rootSecretEnv'],
  gateway: [
    'port',
    'hostname',
    'token',
    'tokenEnv',
    'allowedOrigins',
    'proxySecretEnv',
    'proxyNodes',
    'remoteShutdown',
    'remoteRespawn',
    'remotePortAllocation',
    'supervise',
    'enginePool',
    'webDist',
  ],
  // 0.56：WebUI 登录（嵌套 entries 由 validateAuthSettings 单独校验）。
  auth: [
    'enabled',
    'publicOrigin',
    'publicOrigins',
    'allowedHosts',
    'trustedProxies',
    'backends',
    'session',
    // 0.63：本机直连免登录（缺省 false）。
    'allowLoopbackAnonymous',
  ],
  // M4 P1：引擎控制 web 面开关（值域护栏在 validateEngineWebControlSettings）。
  engineWebControl: ['enabled', 'statusRatePerMinute'],
  // capability-approval M5：ask 块（值域护栏在 validateAskSettings）。
  // agent_answer.enabled＝非授权类 ask 上级应答总开关（缺省 false；A 档精确键）。
  ask: ['agentAnswer'],
  'ask.agentAnswer': ['enabled'],
  connect: ['token', 'tokenEnv', 'caFile'],
  // 0.61：`http.allowed_origins`（访问控制；缺省回落 auth.public_origins）。
  http: ['allowedOrigins'],
  attention: ['nodes'],
  hub: [
    'dataDir',
    'autoStart',
    'direction',
    'url',
    'caFile',
    'joinCodeEnv',
    'listen',
    'allowRemote',
    'tls',
    'allowedOrigins',
    'tokenEnv',
    'proxySecretEnv',
    'allowFileSecrets',
    'pairingTtlSeconds',
    'tokenTtlDays',
  ],
  federation: ['enabled', 'maxHops', 'rateLimitPerMinute', 'peers', 'allowFileSecrets'],
  evals: ['enabled', 'dir', 'outDir', 'allowNetwork'],
  feishu: [
    'enabled',
    'appId',
    'appSecret',
    'appSecretEnv',
    'domain',
    'allowedChatIds',
    'allowedUserIds',
    'mentionPolicy',
    'ackReaction',
    'sessionPrefix',
    'replyTimeoutMs',
    'maxReplyChars',
    'maxMembers',
  ],
  observability: ['eventHistory', 'metrics', 'showProcessErrors', 'log'],
  'observability.log': ['level', 'modules', 'color', 'format', 'time'],
  ui: [
    'language',
    'clearOnStart',
    'showReasoning',
    'statusBars',
    'verbosity',
    'showInternalEvents',
    'messageVisibility',
    'showArchived',
    'showRetiredSessions',
    'errorLevel',
    'askUser',
    'notify',
    'expandCards',
    'depthColor',
    // q-addr-display / q-addressstyle-config-gap：地址显示三档（值域护栏在 validateUi；
    // 此前漏登记 ⇒ yaml 写了 ui.address_style 会被未知键检查拒绝，config.set 写路径断）。
    'addressStyle',
  ],
  // q-msg-visibility：消息显示五 toggle（未知键由 findUnknownNestedKeys 报）。
  'ui.messageVisibility': ['reasoning', 'tools', 'environment', 'source', 'system'],
  // depth-color：会话卡树深度配色七键（值域护栏在 validateUi）。
  'ui.depthColor': [
    'enabled',
    'rootHue',
    'hueStep',
    'lightnessLight',
    'chromaLight',
    'lightnessDark',
    'chromaDark',
  ],
  trace: ['enabled', 'level', 'retentionDays', 'maxRuns', 'maxBytes', 'includeStreamChunks'],
  timeline: ['chunkFlushMs', 'archiveIntervalMs'],
  // 0.56：视觉（kill switch / 预算 / 精度 / 预处理 / blob 生命周期 / GC 定时）。
  // 加进 KNOWN_BLOCK_KEYS 之前这里是个洞：`vision:` 段写什么都无人校验（错拼的键
  // 静默不生效）。现在至少「不认识的键」会在启动时报出来。
  vision: [
    'disabled',
    'maxImagesPerRequest',
    'imageTokenBudgetRatio',
    'maxImageTokens',
    'detail',
    'preprocess',
    'orphanGraceHours',
    'imageBlobTtlDays',
    'blobGcEnabled',
    'blobGcIntervalHours',
    'blobGcDryRun',
  ],
  // q-empty-response：空响应兜底（开关 / 重试上限 / nudge 文案）。
  emptyResponse: ['enabled', 'seamless', 'maxRetries', 'nudge'],
  // q-gateway-run-level-usage-log：run 级 usage JSONL（总开关/保留/单文件上限/compaction 子开关）。
  usageLog: ['enabled', 'retentionDays', 'maxFileBytes', 'compaction'],
  'usageLog.compaction': ['enabled'],
  // auto-gc P1：自动回收（总开关 / 间隔 / 判老叠加 / 观察模式）。
  autoPrune: ['enabled', 'intervalHours', 'olderThanHours', 'dryRun'],
  // q-mobile-ui-restructure D-1：移动底导配置（YAML mobile.bottom_nav，string 携 JSON
  // array；值域护栏在 validateMobileSettings）。漏登记则 yaml 写了 mobile.bottom_nav
  // 会被未知键检查拒绝（q-addr-display 缺口先例戒）。
  mobile: ['bottomNav'],
};

/** `node.tls` / `hub.tls` 的已知键 */
const KNOWN_TLS_KEYS = ['certFile', 'keyFile'] as const;

/** `node.drain` 的已知键（q-restart-p2b；值校验在 validator/serve.ts）。 */
const KNOWN_DRAIN_KEYS = ['mode', 'safepointBudgetMs', 'autoResume'] as const;

/** hub.listen 的已知键 */
const KNOWN_HUB_LISTEN_KEYS = ['hostname', 'port'] as const;

export interface UnknownNestedKey {
  /** 完整路径（camelCase），如 `durable.foo` */
  path: string;
  key: string;
  block: string;
}

/**
 * 找出已知配置块内的未知键（以及 mcpServers 每个 server 内的未知键）。
 * 顶层未知键仍由 `findUnknownKeys` 负责。
 */
export function findUnknownNestedKeys(config: Record<string, unknown>): UnknownNestedKey[] {
  const unknown: UnknownNestedKey[] = [];

  for (const [block, known] of Object.entries(KNOWN_BLOCK_KEYS)) {
    const value = config[block];
    if (!isPlainObject(value)) continue;
    for (const key of Object.keys(value)) {
      if (!known.includes(key)) unknown.push({ path: `${block}.${key}`, key, block });
    }
  }

  const tls = isPlainObject(config.node) ? config.node.tls : undefined;
  if (isPlainObject(tls)) {
    for (const key of Object.keys(tls)) {
      if (!KNOWN_TLS_KEYS.includes(key as (typeof KNOWN_TLS_KEYS)[number])) {
        unknown.push({ path: `node.tls.${key}`, key, block: 'node.tls' });
      }
    }
  }

  // node.drain 子块（q-restart-p2b；与 node.tls 同一收口方式，typo 子键 hard error）。
  const drain = isPlainObject(config.node) ? config.node.drain : undefined;
  if (isPlainObject(drain)) {
    for (const key of Object.keys(drain)) {
      if (!KNOWN_DRAIN_KEYS.includes(key as (typeof KNOWN_DRAIN_KEYS)[number])) {
        unknown.push({ path: `node.drain.${key}`, key, block: 'node.drain' });
      }
    }
  }

  // observability.log 子块（modules 的键是事件名前缀，属数据不属配置键，不查未知）。
  const logBlock = isPlainObject(config.observability) ? config.observability.log : undefined;
  if (isPlainObject(logBlock)) {
    const knownLog = KNOWN_BLOCK_KEYS['observability.log'] ?? [];
    for (const key of Object.keys(logBlock)) {
      if (!knownLog.includes(key)) {
        unknown.push({ path: `observability.log.${key}`, key, block: 'observability.log' });
      }
    }
  }

  // ui.messageVisibility 子块（q-msg-visibility；与 observability.log 同一收口方式）。
  const mvBlock = isPlainObject(config.ui) ? config.ui.messageVisibility : undefined;
  if (isPlainObject(mvBlock)) {
    const knownMv = KNOWN_BLOCK_KEYS['ui.messageVisibility'] ?? [];
    for (const key of Object.keys(mvBlock)) {
      if (!knownMv.includes(key)) {
        unknown.push({ path: `ui.messageVisibility.${key}`, key, block: 'ui.messageVisibility' });
      }
    }
  }

  // ask.agentAnswer 子块（capability-approval M5；与 ui.messageVisibility 同一收口方式）。
  const askAgentAnswer = isPlainObject(config.ask) ? config.ask.agentAnswer : undefined;
  if (isPlainObject(askAgentAnswer)) {
    const knownAa = KNOWN_BLOCK_KEYS['ask.agentAnswer'] ?? [];
    for (const key of Object.keys(askAgentAnswer)) {
      if (!knownAa.includes(key)) {
        unknown.push({ path: `ask.agentAnswer.${key}`, key, block: 'ask.agentAnswer' });
      }
    }
  }

  if (isPlainObject(config.hub)) {
    const hubTls = config.hub.tls;
    if (isPlainObject(hubTls)) {
      for (const key of Object.keys(hubTls)) {
        if (!KNOWN_TLS_KEYS.includes(key as (typeof KNOWN_TLS_KEYS)[number])) {
          unknown.push({ path: `hub.tls.${key}`, key, block: 'hub.tls' });
        }
      }
    }
    const hubListen = config.hub.listen;
    if (isPlainObject(hubListen)) {
      for (const key of Object.keys(hubListen)) {
        if (!(KNOWN_HUB_LISTEN_KEYS as readonly string[]).includes(key)) {
          unknown.push({ path: `hub.listen.${key}`, key, block: 'hub.listen' });
        }
      }
    }
  }

  const servers = config.mcpServers;
  if (isPlainObject(servers)) {
    for (const [name, server] of Object.entries(servers)) {
      if (!isPlainObject(server)) continue;
      for (const key of Object.keys(server)) {
        if (!(MCP_SERVER_KEYS as readonly string[]).includes(key)) {
          unknown.push({ path: `mcpServers.${name}.${key}`, key, block: 'mcpServers' });
        }
      }
    }
  }

  const pricingModels = isPlainObject(config.pricing) ? config.pricing.models : undefined;
  if (isPlainObject(pricingModels)) {
    for (const [model, price] of Object.entries(pricingModels)) {
      if (!isPlainObject(price)) continue;
      for (const key of Object.keys(price)) {
        if (!(PRICING_MODEL_KEYS as readonly string[]).includes(key)) {
          unknown.push({ path: `pricing.models.${model}.${key}`, key, block: 'pricing.models' });
        }
      }
    }
  }

  // models.credentials.<id>（两面重构 §3.3：键是凭证 id，属数据；只查条目内字段名）。
  const modelsBlock = isPlainObject(config.models) ? config.models : undefined;
  const modelCredentials =
    modelsBlock !== undefined && isPlainObject(modelsBlock.credentials)
      ? modelsBlock.credentials
      : undefined;
  if (modelCredentials !== undefined) {
    const knownCredential = KNOWN_BLOCK_KEYS['models.credentials'] ?? [];
    for (const [credId, entry] of Object.entries(modelCredentials)) {
      if (!isPlainObject(entry)) continue;
      for (const key of Object.keys(entry)) {
        if (!knownCredential.includes(key)) {
          unknown.push({
            path: `models.credentials.${credId}.${key}`,
            key,
            block: 'models.credentials',
          });
        }
      }
    }
  }

  // models.entries.<id>（两面重构 §4.4）：条目字段 + pricing / param 子块收口；
  // info 与 param.extra 是自由 map（未知键读容忍 / 请求参数），不收口。
  const modelEntries =
    modelsBlock !== undefined && isPlainObject(modelsBlock.entries)
      ? modelsBlock.entries
      : undefined;
  if (modelEntries !== undefined) {
    const knownEntry = KNOWN_BLOCK_KEYS['models.entries'] ?? [];
    const knownPricing = KNOWN_BLOCK_KEYS['models.entries.pricing'] ?? [];
    const knownParam = KNOWN_BLOCK_KEYS['models.entries.param'] ?? [];
    for (const [entryKey, entry] of Object.entries(modelEntries)) {
      if (!isPlainObject(entry)) continue;
      for (const key of Object.keys(entry)) {
        if (!knownEntry.includes(key)) {
          unknown.push({ path: `models.entries.${entryKey}.${key}`, key, block: 'models.entries' });
        }
      }
      if (isPlainObject(entry.pricing)) {
        for (const key of Object.keys(entry.pricing)) {
          if (!knownPricing.includes(key)) {
            unknown.push({
              path: `models.entries.${entryKey}.pricing.${key}`,
              key,
              block: 'models.entries.pricing',
            });
          }
        }
      }
      if (isPlainObject(entry.param)) {
        for (const key of Object.keys(entry.param)) {
          if (!knownParam.includes(key)) {
            unknown.push({
              path: `models.entries.${entryKey}.param.${key}`,
              key,
              block: 'models.entries.param',
            });
          }
        }
      }
    }
  }

  return unknown;
}

/** 已知的配置键（camelCase，ADR-019） */
export const KNOWN_CONFIG_KEYS = [
  'apiKey',
  'apiKeyEnv',
  'dataDir',
  'envFile',
  'trace',
  'timeline',
  'provider',
  // model-registry P0：models 注册表（厂商 / 模型 / 别名元数据，无密钥值）。
  'models',
  'agent',
  'guardrails',
  'hooks',
  'limits',
  'termination',
  'pricing',
  'session',
  'context',
  // 注入节奏框架（YAML `env_injection`）；缺省 = 内置默认表，零回归。
  'envInjection',
  // 0.56：视觉段（刻意没有 `enable` 键：支持即直通，`disabled` 是 kill switch）。
  'vision',
  // auto-gc P1：自动回收段（YAML `auto_prune`；缺省开启，显式 false 才关）。
  'autoPrune',
  // q-empty-response：空响应兜底段（YAML `empty_response`；缺省 = 启用、重试 2 次）。
  'emptyResponse',
  // q-gateway-run-level-usage-log：run 级 usage JSONL（YAML `usage_log`；缺省启用）。
  'usageLog',
  'permission',
  'plugins',
  'update',
  'host',
  'scheduler',
  'lease',
  'transport',
  'connect',
  'attention',
  'mcpServers',
  'durable',
  // 0.55：`node:` 是唯一的块名（`serve:` 已移除，由 loader 单独报错并要求改名）。
  'node',
  // 0.56：单一根密钥覆盖点（`security.root_secret_env`）。
  'security',
  'gateway',
  'toolsEngine',
  'auth',
  // M4 P1：引擎控制 web 面独立开关（YAML engine_web_control；缺省 false）。
  'engineWebControl',
  // capability-approval M5：ask 块（YAML ask；agent_answer.enabled 缺省 false）。
  'ask',
  // 0.61：访问控制（浏览器能不能发 RPC），与 `auth.public_origins` 的 redirect_uri 来源分开。
  'http',
  'hub',
  'evals',
  'kanban',
  'feishu',
  'observability',
  'ui',
  // q-mobile-ui-restructure D-1：移动底导配置段（YAML mobile）。
  'mobile',
  'teams',
  'federation',
];
