/**
 * Vessel 配置校验器 · auth 域（W1-1 纯移动自 validator.ts，零行为变更）
 * @module @vessel-agent/config
 */

import {
  describeRegisteredAuthKinds,
  getAuthStrategy,
  PASSWORD_STRATEGY_KIND,
  requiresPublicOrigin,
} from '../auth-strategies/index.js';
import type { AuthConfig, ConfigValidationError, ConfigValidationWarning } from '../types.js';
import {
  isNonEmptyStringValue,
  isPlainObject,
  publicOriginError,
  publicOriginsEntryError,
  validateEnvName,
} from './shared.js';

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

  // C3 §7 S2′：human 对 private 可见性开关（缺省 human-full）。只接受两值。
  if (
    raw.adminPrivateVisibility !== undefined &&
    raw.adminPrivateVisibility !== 'human-full' &&
    raw.adminPrivateVisibility !== 'hide-private'
  ) {
    errors.push({
      path: 'auth.adminPrivateVisibility',
      message:
        "auth.adminPrivateVisibility must be 'human-full' (default) or 'hide-private' " +
        '(auth.admin_private_visibility)',
      value: raw.adminPrivateVisibility,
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
