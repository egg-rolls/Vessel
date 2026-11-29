/**
 * Vessel 配置校验器
 * @module @vessel-agent/config
 */

import * as os from 'node:os';
import * as path from 'node:path';
import {
  describeRegisteredAuthKinds,
  getAuthStrategy,
  PASSWORD_STRATEGY_KIND,
  requiresPublicOrigin,
} from './auth-strategies/index.js';
import type {
  AttentionConfig,
  AuthConfig,
  AutoPruneConfig,
  ConfigValidationError,
  ConfigValidationResult,
  ConfigValidationWarning,
  EmptyResponseConfig,
  GatewayConfig,
  HubConfig,
  TimelineConfig,
  TraceConfig,
  VesselConfig,
  VisionConfig,
} from './types.js';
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
  validateGatewaySettings,
  validateHttpSettings,
  validateProxyNodesAgainstAuth,
  validateServeSettings,
  validateToolsEnginePoolConsistency,
  validateToolsEngineSettings,
} from './validator/serve.js';
import {
  absoluteBaseUrlError,
  allowedOriginError,
  closestKey,
  isLoopbackHostname,
  isPlainObject,
  MCP_SERVER_KEYS,
  NODE_ID_RE,
  PRICING_MODEL_KEYS,
  publicOriginError,
  publicOriginsEntryError,
  validateEnvName,
} from './validator/shared.js';

export {
  allowedOriginError,
  isLoopbackHostname,
  validateHttpSettings,
  validateModels,
  validateServeSettings,
};

/** S5.1：校验 node 侧 hub URL（绝对 http(s)、无 userinfo / path / query / hash、非回环须 https）。 */
function hubUrlError(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'must be an absolute http(s) URL';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return 'must use http or https';
  }
  if (url.username !== '' || url.password !== '') return 'must not contain userinfo';
  if (url.pathname !== '/' && url.pathname !== '') return 'must not contain a path';
  if (url.search !== '' || url.hash !== '') return 'must not contain query or hash';
  if (!isLoopbackHostname(url.hostname) && url.protocol !== 'https:') {
    return 'non-loopback hubs must use https';
  }
  return null;
}

export function validateAuthSettings(
  auth: AuthConfig,
  errors: ConfigValidationError[] = [],
  warnings: ConfigValidationWarning[] = [],
): ConfigValidationError[] {
  const raw = auth as Record<string, unknown>;

  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
    errors.push({ path: 'auth.enabled', message: 'auth.enabled must be a boolean' });
  }

  // 0.63：本机直连免登录。缺省 false 是安全默认；打开时出一句 warning 把代价说清楚
  // （单机开发可接受、共享机/公网部署不要开）。
  if (raw.allowLoopbackAnonymous !== undefined && typeof raw.allowLoopbackAnonymous !== 'boolean') {
    errors.push({
      path: 'auth.allowLoopbackAnonymous',
      message:
        'auth.allowLoopbackAnonymous must be a boolean (auth.allow_loopback_anonymous: true|false)',
      value: raw.allowLoopbackAnonymous,
    });
  } else if (raw.allowLoopbackAnonymous === true) {
    warnings.push({
      path: 'auth.allowLoopbackAnonymous',
      message:
        'auth.allow_loopback_anonymous is on: any process on this machine can reach the data ' +
        'plane without logging in (loopback socket + loopback Host, no proxy secret proof). ' +
        'Acceptable for single-user local development; do not enable on a shared host or a ' +
        'public deployment.',
    });
  }

  if (raw.publicOrigin !== undefined) {
    const message = publicOriginError(raw.publicOrigin);
    if (message !== null) {
      errors.push({
        path: 'auth.publicOrigin',
        message: `auth.publicOrigin ${message}`,
        value: raw.publicOrigin,
      });
    } else if (
      typeof raw.publicOrigin === 'string' &&
      raw.publicOrigin.trim().startsWith('http://')
    ) {
      const host = new URL(raw.publicOrigin.trim()).hostname;
      if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]') {
        warnings.push({
          path: 'auth.publicOrigin',
          message:
            'auth.publicOrigin uses http on a non-loopback host: session cookies will not be ' +
            'Secure. Use https:// for a public deployment.',
        });
      }
    }
  }

  if (raw.publicOrigins !== undefined) {
    if (!Array.isArray(raw.publicOrigins)) {
      errors.push({
        path: 'auth.publicOrigins',
        message:
          'auth.publicOrigins must be an array of origins, e.g. ["https://egg-rolls.top", ' +
          '"http://127.0.0.1:8642"]',
        value: raw.publicOrigins,
      });
    } else {
      if (raw.publicOrigins.length === 0) {
        warnings.push({
          path: 'auth.publicOrigins',
          message:
            'auth.publicOrigins is empty: no public origin is whitelisted ' +
            '(GitHub login needs at least one).',
        });
      }
      raw.publicOrigins.forEach((entry, index) => {
        const message = publicOriginsEntryError(entry);
        if (message === null) return;
        errors.push({
          path: `auth.publicOrigins[${index}]`,
          message:
            `auth.publicOrigins[${index}] ${message}. ` +
            'Example: auth.publicOrigins: ["https://egg-rolls.top", "http://127.0.0.1:8642"]',
          value: entry,
        });
      });
    }
  }

  const validateHostList = (path: string, value: unknown): void => {
    if (value === undefined) return;
    if (!Array.isArray(value)) {
      errors.push({ path, message: `${path} must be an array of hosts` });
      return;
    }
    value.forEach((entry, index) => {
      const ok = typeof entry === 'string' && entry.trim() !== '' && !/\s/.test(entry);
      if (!ok || (typeof entry === 'string' && entry.includes('://'))) {
        errors.push({
          path: `${path}[${index}]`,
          message: `${path}[${index}] must be a bare host[:port] (no scheme)`,
          value: entry,
        });
      }
    });
  };

  validateHostList('auth.allowedHosts', raw.allowedHosts);
  validateHostList('auth.trustedProxies', raw.trustedProxies);

  if (raw.backends !== undefined) {
    if (!Array.isArray(raw.backends)) {
      errors.push({ path: 'auth.backends', message: 'auth.backends must be an array' });
    } else {
      raw.backends.forEach((entry, index) => {
        const prefix = `auth.backends[${index}]`;
        if (!isPlainObject(entry)) {
          errors.push({ path: prefix, message: `${prefix} must be an object` });
          return;
        }
        const kind = entry.kind;
        // kind 缺省 = 缺省策略（github_oauth，0.56 P1 的写法）。
        const strategy = getAuthStrategy(typeof kind === 'string' ? kind : undefined);
        if (strategy === null) {
          errors.push({
            path: `${prefix}.kind`,
            message:
              `${prefix}.kind: ${JSON.stringify(kind)} is not a registered login backend. ` +
              `Registered kinds: ${describeRegisteredAuthKinds()}. ` +
              "Fix: change this backend's kind; to support a new provider add one strategy file " +
              'under packages/config/src/auth-strategies/ and register it in registry.ts ' +
              '(no change to this validator).',
            value: kind,
          });
        }
        if (strategy !== null && strategy.kind === PASSWORD_STRATEGY_KIND) {
          // 口令后端：hash / TOTP 密钥都只给**环境变量名**，值永不入配置。
          if (entry.username !== undefined && !isNonEmptyStringValue(entry.username)) {
            errors.push({
              path: `${prefix}.username`,
              message: `${prefix}.username must be a non-empty string`,
            });
          }
          if (entry.passwordHashEnv !== undefined) {
            validateEnvName(`${prefix}.passwordHashEnv`, entry.passwordHashEnv, errors);
          }
          if (entry.totpSecretEnv !== undefined) {
            validateEnvName(`${prefix}.totpSecretEnv`, entry.totpSecretEnv, errors);
          }
          for (const field of ['password', 'passwordHash', 'totpSecret', 'recoveryCodes']) {
            if (entry[field] === undefined) continue;
            errors.push({
              path: `${prefix}.${field}`,
              message:
                `${prefix}.${field} must not be stored in config. ` +
                'Fix: delete it — either set the password through the one-time bootstrap code ' +
                '(printed once at startup) or export an argon2id hash and point ' +
                `${prefix}.passwordHashEnv at that env var.`,
            });
          }
          if (entry.allowUserIds !== undefined) {
            // 口令后端的身份是登录名，没有白名单；配了就是误解了字段语义。
            errors.push({
              path: `${prefix}.allowUserIds`,
              message:
                `${prefix}.allowUserIds (kind: ${strategy.kind}): ${strategy.allowUserIdsShape.describe}. ` +
                'Fix: delete this field — the password backend allows exactly one login name ' +
                `(${prefix}.username)` +
                '; use an OAuth backend if you want an id allowlist.',
              value: entry.allowUserIds,
            });
          }
        } else if (strategy !== null) {
          const shape = strategy.allowUserIdsShape;
          if (!isNonEmptyStringValue(entry.clientId)) {
            errors.push({
              path: `${prefix}.clientId`,
              message: `${prefix}.clientId must be a non-empty string (the ${strategy.label} OAuth app client id)`,
            });
          }
          validateEnvName(`${prefix}.clientSecretEnv`, entry.clientSecretEnv, errors);
          if (entry.clientSecretEnv === undefined) {
            errors.push({
              path: `${prefix}.clientSecretEnv`,
              message: `${prefix}.clientSecretEnv is required: it holds the env var NAME of the client secret`,
            });
          }
          if (entry.allowUserIds !== undefined) {
            if (!Array.isArray(entry.allowUserIds) || entry.allowUserIds.length === 0) {
              errors.push({
                path: `${prefix}.allowUserIds`,
                message:
                  `${prefix}.allowUserIds (kind: ${strategy.kind}): must be a non-empty array of ` +
                  `${shape.describe}. Example: ${shape.examples[0] ?? 'n/a'}`,
              });
            } else {
              entry.allowUserIds.forEach((id, idIndex) => {
                const reason = shape.rejectReason(id);
                if (reason === null) return;
                errors.push({
                  path: `${prefix}.allowUserIds[${idIndex}]`,
                  message:
                    `${prefix}.allowUserIds[${idIndex}] (kind: ${strategy.kind}): ` +
                    `${JSON.stringify(id)} is not valid there — ${reason}. ` +
                    `Expected ${shape.describe}. Example: ${shape.examples[0] ?? 'n/a'}`,
                  value: id,
                });
              });
            }
          }
          if (entry.clientSecret !== undefined) {
            // 密钥不入配置：给出可照做的修复提示（不回显值）。
            errors.push({
              path: `${prefix}.clientSecret`,
              message:
                `${prefix}.clientSecret must not be stored in config. ` +
                `Fix: delete it, export the secret as an env var, and set ${prefix}.clientSecretEnv to that name.`,
            });
          }
        }
      });

      const backends = raw.backends.filter(isPlainObject);
      const enabledBackends = raw.enabled === false ? [] : backends;
      // 只有 OAuth 后端需要来源白名单（redirect_uri 的唯一来源）；口令后端不需要。
      // 判据来自注册表，不是这里的一份 kind 清单。
      const oauthBackends = enabledBackends.filter((entry) => {
        const strategy = getAuthStrategy(typeof entry.kind === 'string' ? entry.kind : undefined);
        return strategy !== null && requiresPublicOrigin(strategy.kind);
      });
      const hasPublicOrigins =
        raw.publicOrigin !== undefined ||
        (Array.isArray(raw.publicOrigins) && raw.publicOrigins.length > 0);
      if (oauthBackends.length > 0 && !hasPublicOrigins) {
        errors.push({
          path: 'auth.publicOrigins',
          message:
            'auth.publicOrigins (or auth.publicOrigin) is required when an OAuth backend is ' +
            'configured: it is the only source of the OAuth redirect_uri (never derived from request ' +
            'headers). Example: auth.publicOrigins: ["https://egg-rolls.top", "http://127.0.0.1:8642"]',
        });
      }
      if (enabledBackends.length > 0 && raw.enabled === undefined) {
        // 不是错误：只是让「我配了登录」这件事在启动日志里显式可见。
        warnings.push({
          path: 'auth',
          message: 'WebUI login is enabled (auth.backends): public requests need a session cookie.',
        });
      }
    }
  }

  if (raw.session !== undefined) {
    if (!isPlainObject(raw.session)) {
      errors.push({ path: 'auth.session', message: 'auth.session must be an object' });
    } else {
      const { idleMinutes, absoluteHours, persist } = raw.session;
      const isPositiveInt = (value: unknown): boolean =>
        typeof value === 'number' && Number.isInteger(value) && value > 0;
      if (idleMinutes !== undefined && !isPositiveInt(idleMinutes)) {
        errors.push({
          path: 'auth.session.idleMinutes',
          message: 'auth.session.idleMinutes must be a positive integer',
          value: idleMinutes,
        });
      }
      if (absoluteHours !== undefined && !isPositiveInt(absoluteHours)) {
        errors.push({
          path: 'auth.session.absoluteHours',
          message: 'auth.session.absoluteHours must be a positive integer',
          value: absoluteHours,
        });
      }
      if (persist !== undefined && typeof persist !== 'boolean') {
        errors.push({
          path: 'auth.session.persist',
          message: 'auth.session.persist must be a boolean',
        });
      }
    }
  }

  return errors;
}

/** 展开 `~` 并解析为绝对路径（用于 hub data dir 冲突检查）。 */
function comparablePath(value: string): string {
  const expanded =
    value === '~'
      ? os.homedir()
      : value.startsWith('~/') || value.startsWith('~\\')
        ? path.join(os.homedir(), value.slice(2))
        : value;
  const resolved = path.resolve(expanded);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isNonEmptyStringValue(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * 校验 hub 块（S5；schema 层，文件存在性由启动前检查）。
 *
 * `direction: 'node'` 为 gateway 出站加入 hub（S5.1）。非回环必须同时满足
 * `allowRemote=true`、TLS cert/key 成对、非空 `tokenEnv`（fail-closed）。
 * node 角色的 `url` / `caFile` / `joinCodeEnv` 只在出现时校验。
 */
export function validateHubSettings(
  hub: HubConfig,
  errors: ConfigValidationError[] = [],
  globalDataDir?: string,
): ConfigValidationError[] {
  const {
    dataDir,
    autoStart,
    direction,
    url,
    caFile,
    joinCodeEnv,
    listen,
    allowRemote,
    tls,
    allowedOrigins,
    tokenEnv,
    proxySecretEnv,
    allowFileSecrets,
    pairingTtlSeconds,
    tokenTtlDays,
  } = hub as unknown as Record<string, unknown>;

  if (dataDir !== undefined) {
    if (!isNonEmptyStringValue(dataDir)) {
      errors.push({
        path: 'hub.dataDir',
        message: 'hub.dataDir must be a non-empty string',
        value: dataDir,
      });
    } else if (dataDir.includes('\0')) {
      errors.push({ path: 'hub.dataDir', message: 'hub.dataDir must not contain NUL' });
    } else if (
      isNonEmptyStringValue(globalDataDir) &&
      comparablePath(dataDir) === comparablePath(globalDataDir)
    ) {
      errors.push({
        path: 'hub.data_dir',
        message: 'hub_data_dir_conflict: hub.dataDir must differ from dataDir',
      });
    }
  }

  if (autoStart !== undefined && typeof autoStart !== 'boolean') {
    errors.push({
      path: 'hub.autoStart',
      message: 'hub.autoStart must be a boolean',
      value: autoStart,
    });
  }

  if (direction !== undefined && direction !== 'node') {
    errors.push({
      path: 'hub.direction',
      message: 'hub.direction must be "node"',
      value: direction,
    });
  }

  // S5.1 node 角色：url 只在出现时校验形状；join 前 state 也可提供，故不强制。
  if (url !== undefined) {
    if (typeof url !== 'string' || url.trim() === '') {
      errors.push({
        path: 'hub.url',
        message: 'hub.url must be a non-empty string',
        value: url,
      });
    } else if (url.includes('\0')) {
      errors.push({ path: 'hub.url', message: 'hub.url must not contain NUL' });
    } else {
      const message = hubUrlError(url);
      if (message !== null) {
        errors.push({ path: 'hub.url', message: `hub.url ${message}`, value: url });
      }
    }
  }

  if (caFile !== undefined) {
    if (!isNonEmptyStringValue(caFile)) {
      errors.push({
        path: 'hub.caFile',
        message: 'hub.caFile must be a non-empty string',
        value: caFile,
      });
    } else if (caFile.includes('\0')) {
      errors.push({ path: 'hub.caFile', message: 'hub.caFile must not contain NUL' });
    }
  }

  if (joinCodeEnv !== undefined && typeof joinCodeEnv !== 'string') {
    errors.push({
      path: 'hub.joinCodeEnv',
      message: 'hub.joinCodeEnv must be a string',
      value: joinCodeEnv,
    });
  } else {
    validateEnvName('hub.joinCodeEnv', joinCodeEnv, errors);
  }

  let listenHostname: unknown;
  if (listen !== undefined) {
    if (!isPlainObject(listen)) {
      errors.push({ path: 'hub.listen', message: 'hub.listen must be an object' });
    } else {
      listenHostname = listen.hostname;
      if (listen.hostname !== undefined) {
        const invalid =
          typeof listen.hostname !== 'string' ||
          listen.hostname.trim() === '' ||
          /\s/.test(listen.hostname) ||
          listen.hostname.includes('/') ||
          listen.hostname.includes('://');
        if (invalid) {
          errors.push({
            path: 'hub.listen.hostname',
            message: 'hub.listen.hostname must be a host name or IP address (no scheme or path)',
            value: listen.hostname,
          });
        }
      }
      if (
        listen.port !== undefined &&
        (typeof listen.port !== 'number' ||
          !Number.isInteger(listen.port) ||
          listen.port < 0 ||
          listen.port > 65535)
      ) {
        errors.push({
          path: 'hub.listen.port',
          message: 'hub.listen.port must be an integer between 0 and 65535',
          value: listen.port,
        });
      }
    }
  }

  if (allowRemote !== undefined && typeof allowRemote !== 'boolean') {
    errors.push({
      path: 'hub.allowRemote',
      message: 'hub.allowRemote must be a boolean',
      value: allowRemote,
    });
  }

  let tlsComplete = false;
  if (tls !== undefined) {
    if (!isPlainObject(tls)) {
      errors.push({ path: 'hub.tls', message: 'hub.tls must be an object' });
    } else {
      const certValid = tls.certFile === undefined || isNonEmptyStringValue(tls.certFile);
      const keyValid = tls.keyFile === undefined || isNonEmptyStringValue(tls.keyFile);
      if (!certValid) {
        errors.push({
          path: 'hub.tls.certFile',
          message: 'hub.tls.certFile must be a non-empty string',
        });
      }
      if (!keyValid) {
        errors.push({
          path: 'hub.tls.keyFile',
          message: 'hub.tls.keyFile must be a non-empty string',
        });
      }
      const hasCert = tls.certFile !== undefined;
      const hasKey = tls.keyFile !== undefined;
      if (hasCert !== hasKey) {
        errors.push({
          path: 'hub.tls',
          message: 'hub.tls requires both certFile and keyFile',
        });
      }
      tlsComplete = isNonEmptyStringValue(tls.certFile) && isNonEmptyStringValue(tls.keyFile);
    }
  }

  if (allowedOrigins !== undefined) {
    if (!Array.isArray(allowedOrigins)) {
      errors.push({
        path: 'hub.allowedOrigins',
        message: 'hub.allowedOrigins must be an array of origins',
      });
    } else {
      allowedOrigins.forEach((origin, index) => {
        const message =
          typeof origin === 'string' ? allowedOriginError(origin) : 'origin must be a string';
        if (message !== null) {
          errors.push({
            path: `hub.allowedOrigins[${index}]`,
            message: `hub.allowedOrigins[${index}] ${message}`,
            value: origin,
          });
        }
      });
    }
  }

  if (tokenEnv !== undefined && typeof tokenEnv !== 'string') {
    errors.push({
      path: 'hub.tokenEnv',
      message: 'hub.tokenEnv must be a string',
      value: tokenEnv,
    });
  } else {
    validateEnvName('hub.tokenEnv', tokenEnv, errors);
  }
  // 0.55 P0：hub 反代共享密钥的环境变量名（opt-in；只校验变量名形状，不读值）。
  validateEnvName('hub.proxySecretEnv', proxySecretEnv, errors);

  if (allowFileSecrets !== undefined && typeof allowFileSecrets !== 'boolean') {
    errors.push({
      path: 'hub.allowFileSecrets',
      message: 'hub.allowFileSecrets must be a boolean',
      value: allowFileSecrets,
    });
  }

  if (
    pairingTtlSeconds !== undefined &&
    (typeof pairingTtlSeconds !== 'number' ||
      !Number.isInteger(pairingTtlSeconds) ||
      pairingTtlSeconds < 60 ||
      pairingTtlSeconds > 3600)
  ) {
    errors.push({
      path: 'hub.pairingTtlSeconds',
      message: 'hub.pairingTtlSeconds must be an integer between 60 and 3600',
      value: pairingTtlSeconds,
    });
  }

  // 0.61：node token 有效期（天）。区间只挡笔误：0 天会让 token 立刻过期。
  if (
    tokenTtlDays !== undefined &&
    (typeof tokenTtlDays !== 'number' ||
      !Number.isInteger(tokenTtlDays) ||
      tokenTtlDays < 1 ||
      tokenTtlDays > 365)
  ) {
    errors.push({
      path: 'hub.tokenTtlDays',
      message: 'hub.tokenTtlDays must be an integer between 1 and 365',
      value: tokenTtlDays,
    });
  }

  if (isNonEmptyStringValue(listenHostname) && !isLoopbackHostname(listenHostname)) {
    if (allowRemote !== true) {
      errors.push({
        path: 'hub.allowRemote',
        message:
          `Refusing to listen on non-loopback hostname "${listenHostname}": ` +
          'set hub.allowRemote=true to expose the hub.',
        value: allowRemote,
      });
    } else {
      if (!tlsComplete) {
        errors.push({
          path: 'hub.tls',
          message:
            `Refusing to expose non-loopback hub "${listenHostname}" without TLS: ` +
            'set hub.tls.certFile and hub.tls.keyFile.',
        });
      }
      if (!isNonEmptyStringValue(tokenEnv)) {
        errors.push({
          path: 'hub.tokenEnv',
          message: 'Remote hub requires a non-empty hub.tokenEnv resolved from the environment',
        });
      }
    }
  }

  return errors;
}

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

/** 顶层密钥字段（YAML camelCase 路径）；只返回路径，不返回任何值。 */
export function findExplicitSecretPaths(config: Record<string, unknown>, prefix = ''): string[] {
  const found: string[] = [];
  const at = (path: string): string => (prefix === '' ? path : `${prefix}.${path}`);
  const check = (holder: unknown, key: string, path: string): void => {
    if (!isPlainObject(holder)) return;
    const value = holder[key];
    if (value !== undefined && value !== null && value !== '') found.push(at(path));
  };

  check(config, 'apiKey', 'apiKey');
  check(config.provider, 'apiKey', 'provider.apiKey');
  check(config.feishu, 'appSecret', 'feishu.appSecret');
  check(config.node, 'token', 'node.token');
  check(config.gateway, 'token', 'gateway.token');
  check(config.transport, 'token', 'transport.token');
  check(config.connect, 'token', 'connect.token');
  if (isPlainObject(config.node) && isPlainObject(config.node.tokens)) {
    if (Object.keys(config.node.tokens).length > 0) found.push(at('node.tokens'));
  }
  return found;
}

/** 0.49 T4（R4）：已删除的 tenant 配置键 → 启动 fail-fast。 */
export interface RemovedTenantConfigKey {
  path: string;
  /** 逐项修复提示；不回显 token 值 */
  message: string;
}

/**
 * 找出 T4 删除的 tenant 配置键（R4）。
 *
 * 这些键不再被静默忽略：旧配置与旧 token 映射必须由用户显式删除，否则启动
 * 失败并逐项给出修复提示。token 键是密钥，不在 path / message 里回显。
 */
export function findRemovedTenantConfigKeys(
  config: Record<string, unknown>,
): RemovedTenantConfigKey[] {
  const removed: RemovedTenantConfigKey[] = [];

  if (Object.hasOwn(config, 'tenant')) {
    removed.push({
      path: 'tenant',
      message:
        'The "tenant" configuration block was removed in 0.49: this node serves a single company. ' +
        'Fix: delete the whole "tenant:" block (tenant.default / tenant.tenants / overlay / quota are no longer read).',
    });
  }

  const node = isPlainObject(config.node) ? config.node : undefined;
  if (node === undefined) return removed;

  if (Object.hasOwn(node, 'adminToken')) {
    removed.push({
      path: 'node.adminToken',
      message:
        'node.adminToken was removed in 0.49. ' +
        'Fix: delete node.adminToken and put the admin client token under node.tokens as `<token>: { role: admin }`.',
    });
  }
  if (Object.hasOwn(node, 'adminTokenEnv')) {
    removed.push({
      path: 'node.adminTokenEnv',
      message:
        'node.adminTokenEnv was removed in 0.49. ' +
        'Fix: delete node.adminTokenEnv and put the admin client token under node.tokens as `<token>: { role: admin }`.',
    });
  }

  if (isPlainObject(node.tokens)) {
    Object.values(node.tokens).forEach((entry, index) => {
      if (!isPlainObject(entry) || !Object.hasOwn(entry, 'tenantId')) return;
      removed.push({
        path: `node.tokens.<entry#${index + 1}>.tenantId`,
        message:
          'node.tokens[*].tenantId was removed in 0.49: every token belongs to this node. ' +
          'Fix: delete the tenantId key from the token entry and keep only role.',
      });
    });
  }

  return removed;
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
 * `dualWrite` 只收布尔：写成 `"false"` 字符串会让「开关关」变成「开关开」，
 * 那是本单最不能出的错（ADR-105 要求开关关时旧链路逐字节不变）。
 */
function validateTimeline(timeline: TimelineConfig, errors: ConfigValidationError[]): void {
  const { dualWrite, chunkFlushMs, archiveIntervalMs } = timeline;

  if (dualWrite !== undefined && typeof dualWrite !== 'boolean') {
    errors.push({
      path: 'timeline.dualWrite',
      message: 'timeline.dualWrite must be a boolean',
      value: dualWrite,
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
 * 校验 Vessel 配置。所有字段为 camelCase（ADR-019）。
 * @param config 配置对象
 * @returns 校验结果
 */
export function validateConfig(config: VesselConfig): ConfigValidationResult {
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

  // 校验 0.54 A timeline（双写开关；缺省 = 关，消费 DEFAULT_TIMELINE_OPTIONS）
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
    'promptCache',
  ],
  // model-registry 两面重构：models 块 = credentials / entries（§3/§4）。map 键（凭证 id /
  // 条目键 / wire model id）属数据不属配置键，未知键检查在 findUnknownNestedKeys 逐层做。
  // 旧 vendors/aliases 已删除：出现即未知键错误（validateModels 另附迁移指引）。
  models: ['default', 'credentials', 'entries'],
  'models.credentials': ['baseUrl', 'apiKeyEnv'],
  'models.entries': ['name', 'alias', 'provider', 'mode', 'credential', 'pricing', 'param', 'info'],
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
  timeline: ['dualWrite', 'chunkFlushMs', 'archiveIntervalMs'],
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
  // auto-gc P1：自动回收（总开关 / 间隔 / 判老叠加 / 观察模式）。
  autoPrune: ['enabled', 'intervalHours', 'olderThanHours', 'dryRun'],
};

/** `node.tls` / `hub.tls` 的已知键 */
const KNOWN_TLS_KEYS = ['certFile', 'keyFile'] as const;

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
  // 0.61：访问控制（浏览器能不能发 RPC），与 `auth.public_origins` 的 redirect_uri 来源分开。
  'http',
  'hub',
  'evals',
  'kanban',
  'feishu',
  'observability',
  'ui',
  'teams',
  'federation',
];
