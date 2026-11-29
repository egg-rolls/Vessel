/**
 * Vessel 配置校验器 · hub 域（W1-1 纯移动自 validator.ts，零行为变更）
 * @module @vessel-agent/config
 */

import * as os from 'node:os';
import * as path from 'node:path';
import type { ConfigValidationError, HubConfig } from '../types.js';
import {
  allowedOriginError,
  isLoopbackHostname,
  isNonEmptyStringValue,
  isPlainObject,
  validateEnvName,
} from './shared.js';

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
