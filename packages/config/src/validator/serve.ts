/**
 * Vessel 配置校验器 · serve/http/gateway 域（W1-1 纯移动自 validator.ts，零行为变更）
 * @module @vessel-agent/config
 */

import type {
  ConfigValidationError,
  ConfigValidationWarning,
  GatewayConfig,
  NodeConfig,
  VesselConfig,
} from '../types.js';
import {
  allowedOriginError,
  closestKey,
  isLoopbackHostname,
  isPlainObject,
  publicOriginsEntryError,
  validateEnvName,
  wildcardOriginEntryError,
} from './shared.js';

const PLUGIN_HTTP_LIMIT_KEYS = [
  'maxBodyBytes',
  'maxResponseBytes',
  'timeoutMs',
  'idleTimeoutMs',
  'maxConnections',
  'maxFrameBytes',
] as const;

/** 0.48 M1：`node.plugin_http` 限额校验；`null` = 不限制。 */
function validatePluginHttpLimits(value: unknown, errors: ConfigValidationError[]): void {
  if (value === undefined) return;
  if (!isPlainObject(value)) {
    errors.push({
      path: 'node.pluginHttp',
      message: 'node.pluginHttp must be a mapping',
      value,
    });
    return;
  }
  for (const key of Object.keys(value)) {
    if (!(PLUGIN_HTTP_LIMIT_KEYS as readonly string[]).includes(key)) {
      errors.push({
        path: `node.pluginHttp.${key}`,
        message: `node.pluginHttp.${key} is not a known limit`,
      });
    }
  }
  for (const key of PLUGIN_HTTP_LIMIT_KEYS) {
    const raw = value[key];
    if (raw === undefined || raw === null) continue;
    const minimum = key === 'maxBodyBytes' || key === 'maxResponseBytes' ? 0 : 1;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < minimum) {
      errors.push({
        path: `node.pluginHttp.${key}`,
        message:
          `node.pluginHttp.${key} must be ${minimum === 0 ? 'a non-negative' : 'a positive'} ` +
          'integer, or null for unlimited',
        value: raw,
      });
    }
  }
}

/**
 * 校验 `node:` 块（schema 层；文件存在性由启动前检查）。
 * 非回环必须 `allowRemote: true`；TLS 必须 cert/key 成对。
 *
 * **错误路径一律写成 `node.*`**：`serve:` 段 0.55 起已不存在（loader 读到直接报错并
 * 要求改名），所以用户看到的键名必须和他能写的那一个一致 —— 报 `serve.port` 会把人
 * 指到一个已经被拒绝的块上。
 *
 * @param errors 可选的目标数组；缺省返回新数组
 */
export function validateServeSettings(
  node: NodeConfig,
  errors: ConfigValidationError[] = [],
): ConfigValidationError[] {
  const { hostname, port, allowRemote, tls, token, tokenEnv, tokens } = node as Record<
    string,
    unknown
  >;
  // 0.55 P0：反代共享密钥的环境变量名（opt-in；只校验变量名形状，不读值）。
  validateEnvName('node.proxySecretEnv', (node as Record<string, unknown>).proxySecretEnv, errors);

  if (hostname !== undefined) {
    const invalid =
      typeof hostname !== 'string' ||
      hostname.trim() === '' ||
      /\s/.test(hostname) ||
      hostname.includes('/') ||
      hostname.includes('://');
    if (invalid) {
      errors.push({
        path: 'node.hostname',
        message: 'node.hostname must be a host name or IP address (no scheme or path)',
        value: hostname,
      });
    }
  }

  if (
    port !== undefined &&
    (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535)
  ) {
    errors.push({
      path: 'node.port',
      message: 'node.port must be an integer between 0 and 65535',
      value: port,
    });
  }

  if (allowRemote !== undefined && typeof allowRemote !== 'boolean') {
    errors.push({
      path: 'node.allowRemote',
      message: 'node.allowRemote must be a boolean',
      value: allowRemote,
    });
  }

  // 0.6：独立前端 Origin allowlist（YAML：node.allowed_origins）。
  const allowedOrigins = (node as Record<string, unknown>).allowedOrigins;
  if (allowedOrigins !== undefined) {
    if (!Array.isArray(allowedOrigins)) {
      errors.push({
        path: 'node.allowedOrigins',
        message: 'node.allowedOrigins must be an array of origins',
      });
    } else {
      allowedOrigins.forEach((origin, index) => {
        const message =
          typeof origin === 'string' ? allowedOriginError(origin) : 'origin must be a string';
        if (message !== null) {
          errors.push({
            path: `node.allowedOrigins[${index}]`,
            message: `node.allowedOrigins[${index}] ${message}`,
            // origin 不是密钥，可回显
            value: origin,
          });
        }
      });
    }
  }

  // 0.48 M1：插件 HTTP 反代限额（CONTRACT-0.48 §3.4）。
  validatePluginHttpLimits((node as Record<string, unknown>).pluginHttp, errors);

  // q-restart-p2a：node.drain.mode（缺省 safepoint；§11.3 裁定①）。
  const drain = (node as Record<string, unknown>).drain;
  if (drain !== undefined) {
    if (drain === null || typeof drain !== 'object' || Array.isArray(drain)) {
      errors.push({ path: 'node.drain', message: 'node.drain must be a mapping' });
    } else {
      const mode = (drain as Record<string, unknown>).mode;
      if (mode !== undefined && mode !== 'safepoint' && mode !== 'run-end') {
        errors.push({
          path: 'node.drain.mode',
          message: "node.drain.mode must be 'safepoint' or 'run-end'",
          value: mode,
        });
      }
      // q-restart-p2b：safepoint 硬预算（正整数毫秒）+ auto-resume 逃生门（布尔）。
      // camelized config 校验路（loader snakeToCamel）：读 camel 键，mirror node.tls.certFile；
      // message 文案引用户面 snake（safepoint_budget_ms/auto_resume，mirror tls 引 cert_file）。
      const budget = (drain as Record<string, unknown>).safepointBudgetMs;
      if (
        budget !== undefined &&
        (typeof budget !== 'number' || !Number.isInteger(budget) || budget < 1)
      ) {
        errors.push({
          path: 'node.drain.safepointBudgetMs',
          message: 'node.drain.safepoint_budget_ms must be a positive integer (milliseconds)',
          value: budget,
        });
      }
      const autoResume = (drain as Record<string, unknown>).autoResume;
      if (autoResume !== undefined && typeof autoResume !== 'boolean') {
        errors.push({
          path: 'node.drain.autoResume',
          message: 'node.drain.auto_resume must be a boolean',
          value: autoResume,
        });
      }
    }
  }

  if (
    typeof hostname === 'string' &&
    !/\s/.test(hostname) &&
    hostname.trim() !== '' &&
    !isLoopbackHostname(hostname) &&
    allowRemote !== true
  ) {
    errors.push({
      path: 'node.allowRemote',
      message:
        `Refusing to listen on non-loopback hostname "${hostname}": ` +
        'set node.allow_remote=true to expose the gateway.',
      value: allowRemote,
    });
  }

  // DECISION-014 §2.1：非回环必须 TLS；不提供明文逃生口。
  if (
    typeof hostname === 'string' &&
    !/\s/.test(hostname) &&
    hostname.trim() !== '' &&
    !isLoopbackHostname(hostname) &&
    allowRemote === true &&
    tls === undefined
  ) {
    errors.push({
      path: 'node.tls',
      message:
        `Refusing to expose non-loopback gateway "${hostname}" without TLS: ` +
        'set node.tls.cert_file and node.tls.key_file.',
    });
  }

  validateEnvName('node.tokenEnv', tokenEnv, errors);

  if (token !== undefined && (typeof token !== 'string' || token.trim() === '')) {
    // 不把 token 值放进 error
    errors.push({ path: 'node.token', message: 'node.token must be a non-empty string' });
  }

  if (tokens !== undefined) {
    if (!isPlainObject(tokens)) {
      errors.push({ path: 'node.tokens', message: 'node.tokens must be a mapping' });
    } else {
      for (const [rawToken, rawEntry] of Object.entries(tokens)) {
        // 永不把 token 键写进 error / message。
        if (rawToken.trim() === '') {
          errors.push({
            path: 'node.tokens',
            message: 'node.tokens must not contain an empty token key',
          });
          continue;
        }
        if (!isPlainObject(rawEntry)) {
          errors.push({
            path: 'node.tokens.<entry>',
            message: 'node.tokens entries must be objects',
          });
          continue;
        }
        const entry = rawEntry as { role?: unknown };
        if (
          entry.role !== undefined &&
          !['read', 'write', 'admin'].includes(entry.role as string)
        ) {
          errors.push({
            path: 'node.tokens.<entry>.role',
            message: 'node.tokens role must be "read", "write", or "admin"',
          });
        }
      }
    }
  }

  if (tls !== undefined) {
    if (!isPlainObject(tls)) {
      errors.push({ path: 'node.tls', message: 'node.tls must be an object', value: tls });
    } else {
      const cert = tls.certFile;
      const key = tls.keyFile;
      const certInvalid = typeof cert !== 'string' || cert.trim() === '';
      const keyInvalid = typeof key !== 'string' || key.trim() === '';
      if (certInvalid || keyInvalid) {
        if (certInvalid) {
          errors.push({
            path: 'node.tls.certFile',
            message: 'node.tls requires both cert_file and key_file',
            value: cert,
          });
        }
        if (keyInvalid) {
          errors.push({
            path: 'node.tls.keyFile',
            message: 'node.tls requires both cert_file and key_file',
            value: key,
          });
        }
      }
    }
  }

  return errors;
}

/**
 * `gateway.supervise` 的已知键（0.58）。
 *
 * 负一层嵌套不在 `KNOWN_BLOCK_KEYS` 的检查范围内，所以这里自己收口：写错一个
 * 字母（`probe_intervall`）必须报错，而不是静默退回缺省值。
 */
const KNOWN_GATEWAY_SUPERVISE_KEYS = [
  'enabled',
  'probeIntervalMs',
  'probeTimeoutMs',
  'failureThreshold',
  'maxRestartsPerHour',
  'backoffStartMs',
  'backoffMaxMs',
  'recoveryProbes',
] as const;

/** 数值型看门狗参数的合理区间（只挡笔误，不做业务判断）。 */
const SUPERVISE_NUMBER_BOUNDS: Readonly<Record<string, { min: number; max: number }>> = {
  probeIntervalMs: { min: 1, max: 3_600_000 },
  probeTimeoutMs: { min: 1, max: 3_600_000 },
  failureThreshold: { min: 1, max: 1_000 },
  maxRestartsPerHour: { min: 1, max: 10_000 },
  backoffStartMs: { min: 1, max: 3_600_000 },
  backoffMaxMs: { min: 1, max: 3_600_000 },
  recoveryProbes: { min: 1, max: 10_000 },
};

/**
 * 0.58：校验 `gateway.supervise` 块（父进程侧存活看门狗）。
 *
 * 只校验形状：`enabled` 是布尔，其余是正整数。具体语义（探活周期如何叠加退避）
 * 由 `src/gateway/watchdog.ts` 决定，这里不重复实现。
 */
function validateSuperviseSettings(
  supervise: unknown,
  errors: ConfigValidationError[] = [],
): ConfigValidationError[] {
  if (supervise === undefined) return errors;
  if (!isPlainObject(supervise)) {
    errors.push({ path: 'gateway.supervise', message: 'gateway.supervise must be an object' });
    return errors;
  }
  for (const key of Object.keys(supervise)) {
    if ((KNOWN_GATEWAY_SUPERVISE_KEYS as readonly string[]).includes(key)) continue;
    const suggestion = closestKey(key, [...KNOWN_GATEWAY_SUPERVISE_KEYS]);
    errors.push({
      path: `gateway.supervise.${key}`,
      message: suggestion
        ? `Unknown configuration key "gateway.supervise.${key}". Did you mean "${suggestion}"?`
        : `Unknown configuration key "gateway.supervise.${key}".`,
      value: key,
    });
  }
  const enabled = supervise.enabled;
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    errors.push({
      path: 'gateway.supervise.enabled',
      message: 'gateway.supervise.enabled must be a boolean',
      value: enabled,
    });
  }
  for (const [key, bounds] of Object.entries(SUPERVISE_NUMBER_BOUNDS)) {
    const value = supervise[key];
    if (value === undefined) continue;
    if (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < bounds.min ||
      value > bounds.max
    ) {
      errors.push({
        path: `gateway.supervise.${key}`,
        message: `gateway.supervise.${key} must be an integer between ${bounds.min} and ${bounds.max}`,
        value,
      });
    }
  }
  const start = supervise.backoffStartMs;
  const max = supervise.backoffMaxMs;
  if (typeof start === 'number' && typeof max === 'number' && start > max) {
    errors.push({
      path: 'gateway.supervise.backoffStartMs',
      message: 'gateway.supervise.backoffStartMs must not exceed gateway.supervise.backoffMaxMs',
      value: start,
    });
  }
  return errors;
}

// ── tools-engine P1 加固：engine 池双开关校验（形状 + 一致性） ─────────────

/** gateway.engine_pool 已知键（supervise 同口径：负一层嵌套在这里自己收口）。 */
const KNOWN_ENGINE_POOL_KEYS = ['size', 'maxInflight', 'rssSoftLimitMb', 'instance'] as const;

/** tools_engine 已知键（当前仅 mode；未知键报错，不静默忽略）。 */
const KNOWN_TOOLS_ENGINE_KEYS = ['mode'] as const;

/** tools_engine.mode 合法枚举（缺省 child = 零回归）。 */
const TOOLS_ENGINE_MODES = ['child', 'pool'] as const;

/**
 * 校验 `gateway.engine_pool` 块（engine 池 S1）。
 *
 * size 整数 ≥0，开时 ≥2（size=1 原装配期 fail-fast 前移到校验期，启动即报错）；
 * maxInflight 正整数；rssSoftLimitMb 正数；instance 非空字符串（进目录名，禁路径分隔符）。
 * 未知键报错（错拼的键不再静默不生效，supervise 先例）。
 */
function validateEnginePoolSettings(
  enginePool: unknown,
  errors: ConfigValidationError[] = [],
): ConfigValidationError[] {
  if (enginePool === undefined) return errors;
  if (!isPlainObject(enginePool)) {
    errors.push({ path: 'gateway.enginePool', message: 'gateway.enginePool must be an object' });
    return errors;
  }
  for (const key of Object.keys(enginePool)) {
    if ((KNOWN_ENGINE_POOL_KEYS as readonly string[]).includes(key)) continue;
    const suggestion = closestKey(key, [...KNOWN_ENGINE_POOL_KEYS]);
    errors.push({
      path: `gateway.enginePool.${key}`,
      message: suggestion
        ? `Unknown configuration key "gateway.enginePool.${key}". Did you mean "${suggestion}"?`
        : `Unknown configuration key "gateway.enginePool.${key}".`,
      value: key,
    });
  }
  const size = enginePool.size;
  if (size !== undefined) {
    if (typeof size !== 'number' || !Number.isInteger(size) || size < 0) {
      errors.push({
        path: 'gateway.enginePool.size',
        message: 'gateway.enginePool.size must be an integer >= 0 (0 = pool disabled)',
        value: size,
      });
    } else if (size === 1) {
      errors.push({
        path: 'gateway.enginePool.size',
        message:
          'engine_pool_invalid_size: gateway.enginePool.size must be >= 2 when enabled (size=1 is not a pool)',
        value: size,
      });
    }
  }
  const maxInflight = enginePool.maxInflight;
  if (
    maxInflight !== undefined &&
    (typeof maxInflight !== 'number' || !Number.isInteger(maxInflight) || maxInflight < 1)
  ) {
    errors.push({
      path: 'gateway.enginePool.maxInflight',
      message: 'gateway.enginePool.maxInflight must be a positive integer',
      value: maxInflight,
    });
  }
  const rssSoftLimitMb = enginePool.rssSoftLimitMb;
  if (
    rssSoftLimitMb !== undefined &&
    (typeof rssSoftLimitMb !== 'number' || !Number.isFinite(rssSoftLimitMb) || rssSoftLimitMb <= 0)
  ) {
    errors.push({
      path: 'gateway.enginePool.rssSoftLimitMb',
      message: 'gateway.enginePool.rssSoftLimitMb must be a positive number (MB)',
      value: rssSoftLimitMb,
    });
  }
  const instance = enginePool.instance;
  if (
    instance !== undefined &&
    (typeof instance !== 'string' ||
      instance.trim() === '' ||
      instance.includes('/') ||
      instance.includes('\\') ||
      instance.includes('\0'))
  ) {
    errors.push({
      path: 'gateway.enginePool.instance',
      message:
        'gateway.enginePool.instance must be a non-empty string without path separators (used in the pool directory name)',
      value: instance,
    });
  }
  return errors;
}

/**
 * 校验 `tools_engine` 块（engine 池 S1 双开关之二）。
 *
 * mode 枚举 child/pool（缺省 child）；非法值 / 未知键启动报错，
 * 不再静默回落 child（bootstrap 的 `=== 'pool'` 判定对任何错拼都无声走 child）。
 */
export function validateToolsEngineSettings(
  toolsEngine: unknown,
  errors: ConfigValidationError[] = [],
): ConfigValidationError[] {
  if (toolsEngine === undefined) return errors;
  if (!isPlainObject(toolsEngine)) {
    errors.push({ path: 'toolsEngine', message: 'toolsEngine must be an object' });
    return errors;
  }
  for (const key of Object.keys(toolsEngine)) {
    if ((KNOWN_TOOLS_ENGINE_KEYS as readonly string[]).includes(key)) continue;
    const suggestion = closestKey(key, [...KNOWN_TOOLS_ENGINE_KEYS]);
    errors.push({
      path: `toolsEngine.${key}`,
      message: suggestion
        ? `Unknown configuration key "toolsEngine.${key}". Did you mean "${suggestion}"?`
        : `Unknown configuration key "toolsEngine.${key}".`,
      value: key,
    });
  }
  const mode = toolsEngine.mode;
  if (
    mode !== undefined &&
    (typeof mode !== 'string' || !(TOOLS_ENGINE_MODES as readonly string[]).includes(mode))
  ) {
    errors.push({
      path: 'toolsEngine.mode',
      message: 'toolsEngine.mode must be one of "child", "pool" (default "child")',
      value: mode,
    });
  }
  return errors;
}

/**
 * M4 P1：校验 `engine_web_control` 块（引擎控制 web 面独立开关）。
 * enabled 布尔（缺省 false）；statusRatePerMinute 整数 1..600（federation.rateLimitPerMinute
 * 同口径：非法值 fail-closed，0 不表示不限制）。未知键由 KNOWN_BLOCK_KEYS 收口。
 */
export function validateEngineWebControlSettings(
  engineWebControl: unknown,
  errors: ConfigValidationError[] = [],
): ConfigValidationError[] {
  if (engineWebControl === undefined) return errors;
  if (!isPlainObject(engineWebControl)) {
    errors.push({ path: 'engineWebControl', message: 'engineWebControl must be an object' });
    return errors;
  }
  const enabled = engineWebControl.enabled;
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    errors.push({
      path: 'engineWebControl.enabled',
      message: 'engineWebControl.enabled must be a boolean (default false)',
      value: enabled,
    });
  }
  const rate = engineWebControl.statusRatePerMinute;
  if (
    rate !== undefined &&
    (typeof rate !== 'number' || !Number.isInteger(rate) || rate < 1 || rate > 600)
  ) {
    errors.push({
      path: 'engineWebControl.statusRatePerMinute',
      message: 'engineWebControl.statusRatePerMinute must be an integer between 1 and 600',
      value: rate,
    });
  }
  return errors;
}

/**
 * capability-approval M5：校验 `ask` 块（非授权类 ask 的上级 agent 应答开关）。
 * agent_answer.enabled 布尔（缺省 false＝关，行为＝M4 现态全部人类）。
 * 未知键由 KNOWN_BLOCK_KEYS 收口；该键为 A 档精确键（agent 写路径硬拒）。
 */
export function validateAskSettings(
  ask: unknown,
  errors: ConfigValidationError[] = [],
): ConfigValidationError[] {
  if (ask === undefined) return errors;
  if (!isPlainObject(ask)) {
    errors.push({ path: 'ask', message: 'ask must be an object' });
    return errors;
  }
  const agentAnswer = ask.agentAnswer;
  if (agentAnswer !== undefined && !isPlainObject(agentAnswer)) {
    errors.push({ path: 'ask.agentAnswer', message: 'ask.agentAnswer must be an object' });
    return errors;
  }
  if (isPlainObject(agentAnswer)) {
    const enabled = agentAnswer.enabled;
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      errors.push({
        path: 'ask.agentAnswer.enabled',
        message: 'ask.agentAnswer.enabled must be a boolean (default false)',
        value: enabled,
      });
    }
  }
  return errors;
}

/**
 * tools-engine P1 加固：双开关一致性交叉校验（fail-loud，不静默）。
 *
 * 双开关：`gateway.engine_pool.size>0`（gateway 建池）+ `tools_engine.mode=pool`（node 直连池）。
 * 非法组合的危害：
 * - size>0 + mode=child → M+1 双跑空转（池 M 个 engine + 每 node 一个 child）；
 * - mode=pool + size=0 → node PoolTransport 无池可连，全工具 fail-closed 静默。
 *
 * 作用域声明（诚实边界）：validator 一次只看同一份 config。分离部署（gateway 配置与
 * node 配置两份文件）下单侧缺省是合法形态，给 warning 提示而非 error；双开关同份可见
 * 且矛盾时 error。单文件部署（缺省 node / canary）双开关同份，交叉校验全覆盖。
 */
export function validateToolsEnginePoolConsistency(
  config: VesselConfig,
  errors: ConfigValidationError[],
  warnings: ConfigValidationWarning[],
): void {
  const gatewayBlock = isPlainObject(config.gateway) ? config.gateway : undefined;
  const enginePool =
    gatewayBlock !== undefined && isPlainObject(gatewayBlock.enginePool)
      ? gatewayBlock.enginePool
      : undefined;
  const toolsEngineBlock = isPlainObject(config.toolsEngine) ? config.toolsEngine : undefined;
  const rawSize = enginePool?.size;
  const size = typeof rawSize === 'number' && Number.isInteger(rawSize) ? rawSize : 0;
  // 有效开池 = size≥2（size=1 由形状校验报 invalid_size，装配期也不建池；
  // 这里按「真的会建池」判双跑，避免对非法 size 再叠一条误导性 warning）。
  const poolEnabled = size >= 2;
  const mode = toolsEngineBlock?.mode;

  // size>0 + 显式 child（或 toolsEngine 块在但 mode 缺省=child）→ M+1 双跑，error。
  if (poolEnabled && toolsEngineBlock !== undefined && mode !== 'pool') {
    errors.push({
      path: 'toolsEngine.mode',
      message:
        'toolsEngine.mode must be "pool" when gateway.enginePool.size > 0 ' +
        '(child + pool runs M+1 engines: the shared pool plus a per-node child)',
      value: mode,
    });
  }
  // size>0 + 本份无 toolsEngine → 分离部署 gateway 侧合法；单文件部署即双跑，warning 提示。
  if (poolEnabled && toolsEngineBlock === undefined) {
    warnings.push({
      path: 'gateway.enginePool.size',
      message:
        'gateway.enginePool.size > 0 but tools_engine.mode is not set in this config; ' +
        'if this config also drives a node (single-file deployment), the node runs a child engine ' +
        'alongside the pool (M+1 double run). Set tools_engine.mode: pool on the node side.',
    });
  }
  // mode=pool + 显式 size=0/缺省（enginePool 块在）→ 无池可连全工具 fail-closed，error。
  if (mode === 'pool' && enginePool !== undefined && !poolEnabled) {
    errors.push({
      path: 'gateway.enginePool.size',
      message:
        'gateway.enginePool.size must be > 0 (>= 2) when toolsEngine.mode = "pool" ' +
        '(otherwise the node has no pool to connect to and every tool fails closed)',
      value: rawSize,
    });
  }
  // mode=pool + 本份有 gateway 段但无 engine_pool → 单文件部署漏配池，warning 提示。
  // （本份无 gateway 段 = 分离部署 node 侧配置，池在平台侧开，合法，不出声。）
  if (mode === 'pool' && enginePool === undefined && gatewayBlock !== undefined) {
    warnings.push({
      path: 'toolsEngine.mode',
      message:
        'toolsEngine.mode = "pool" but gateway.enginePool is not configured in this config; ' +
        'enable the pool (gateway.enginePool.size >= 2) on the gateway side, ' +
        'or every tool fails closed.',
    });
  }
}

/**
 * 0.49：校验平台 gateway 块（CONTRACT-0.49 §3.1）。
 * 与 `node:` 分区：不复用字段；origin 规则复用 `allowedOriginError`。
 * token 值永不写入 error / message。
 */
export function validateGatewaySettings(
  gateway: GatewayConfig,
  errors: ConfigValidationError[] = [],
): ConfigValidationError[] {
  const { port, hostname, token, tokenEnv, allowedOrigins } = gateway as Record<string, unknown>;

  if (port !== undefined) {
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535) {
      errors.push({
        path: 'gateway.port',
        message: 'gateway.port must be an integer between 0 and 65535',
        value: port,
      });
    }
  }

  if (hostname !== undefined) {
    const invalid =
      typeof hostname !== 'string' ||
      hostname.trim() === '' ||
      /\s/.test(hostname) ||
      hostname.includes('/') ||
      hostname.includes('://');
    if (invalid) {
      errors.push({
        path: 'gateway.hostname',
        message: 'gateway.hostname must be a host name or IP address (no scheme or path)',
        value: hostname,
      });
    }
  }

  if (token !== undefined && (typeof token !== 'string' || token.trim() === '')) {
    // 不把 token 值放进 error
    errors.push({ path: 'gateway.token', message: 'gateway.token must be a non-empty string' });
  }

  validateEnvName('gateway.tokenEnv', tokenEnv, errors);
  // 0.55 P0：反代共享密钥的环境变量名（opt-in；只校验变量名形状，不读值）。
  validateEnvName(
    'gateway.proxySecretEnv',
    (gateway as Record<string, unknown>).proxySecretEnv,
    errors,
  );

  // 0.58：代理开关只能显式布尔（写字符串 "false" 会被当成真值，那种错必须当场报）。
  const proxyNodes = (gateway as Record<string, unknown>).proxyNodes;
  if (proxyNodes !== undefined && typeof proxyNodes !== 'boolean') {
    errors.push({
      path: 'gateway.proxyNodes',
      message: 'gateway.proxyNodes must be a boolean (true = 平台代理 node；false = 直连回退)',
    });
  }

  // Q4-C：远程停止开关同口径只认显式布尔（缺省 false；消费端 === true 判定）。
  const remoteShutdown = (gateway as Record<string, unknown>).remoteShutdown;
  if (remoteShutdown !== undefined && typeof remoteShutdown !== 'boolean') {
    errors.push({
      path: 'gateway.remoteShutdown',
      message:
        'gateway.remoteShutdown must be a boolean (true = 允许非回环 gateway.shutdown；缺省 false)',
    });
  }

  // q-start-semantics：远程重拉开关同口径只认显式布尔（独立于 remoteShutdown；缺省 false）。
  const remoteRespawn = (gateway as Record<string, unknown>).remoteRespawn;
  if (remoteRespawn !== undefined && typeof remoteRespawn !== 'boolean') {
    errors.push({
      path: 'gateway.remoteRespawn',
      message:
        'gateway.remoteRespawn must be a boolean (true = 允许非回环 gateway.nodes.respawn；缺省 false)',
    });
  }

  // airline S2b：远程 port 仲裁开关同口径只认显式布尔（独立于 remoteShutdown/remoteRespawn；缺省 false）。
  const remotePortAllocation = (gateway as Record<string, unknown>).remotePortAllocation;
  if (remotePortAllocation !== undefined && typeof remotePortAllocation !== 'boolean') {
    errors.push({
      path: 'gateway.remotePortAllocation',
      message:
        'gateway.remotePortAllocation must be a boolean (true = 允许非回环 platform.nodes.allocatePort；缺省 false)',
    });
  }

  // q-config-priority（用户裁定#2）：静态产物目录只认非空字符串（路径存在性由
  // 启动期 index.html fail-fast 判，这里不碰文件系统）。
  const webDist = (gateway as Record<string, unknown>).webDist;
  if (webDist !== undefined && (typeof webDist !== 'string' || webDist.trim() === '')) {
    errors.push({
      path: 'gateway.webDist',
      message: 'gateway.webDist must be a non-empty string (path to the web dist directory)',
    });
  }

  validateSuperviseSettings((gateway as Record<string, unknown>).supervise, errors);
  // tools-engine P1 加固：engine_pool 形状（size=1 / 错拼键启动即报，不静默）。
  validateEnginePoolSettings((gateway as Record<string, unknown>).enginePool, errors);

  if (allowedOrigins !== undefined) {
    if (!Array.isArray(allowedOrigins)) {
      errors.push({
        path: 'gateway.allowedOrigins',
        message: 'gateway.allowedOrigins must be an array of origins',
      });
    } else {
      allowedOrigins.forEach((origin, index) => {
        const message =
          typeof origin === 'string' ? allowedOriginError(origin) : 'origin must be a string';
        if (message !== null) {
          errors.push({
            path: `gateway.allowedOrigins[${index}]`,
            message: `gateway.allowedOrigins[${index}] ${message}`,
            // origin 不是密钥，可回显
            value: origin,
          });
        }
      });
    }
  }

  return errors;
}
/**
 * `http.allowed_origins` 的单条校验：非通配条目与 `public_origins` **完全同一套**；
 * 只有端口通配这一处分叉（这里收，`public_origins` 拒）—— 见两处函数上的注释。
 */
function httpAllowedOriginsEntryError(value: unknown): string | null {
  if (typeof value === 'string' && value.trim().endsWith(':*')) {
    return wildcardOriginEntryError(value.trim());
  }
  return publicOriginsEntryError(value);
}

/**
 * 0.62：`gateway.proxy_nodes: false` 与「启用了 WebUI 登录」是一对互相拆台的组合。
 *
 * 关掉平台代理后，浏览器只能靠 `platform.nodes.credentials` 去拿 node token —— 而那个端点
 * **只发给持平台 token 的客户端**（`mode === 'token'`），浏览器拿到的是
 * `platform_token_required`。于是它要么连不上 node，要么得有人在连接设置里手工粘平台 token。
 *
 * 这不是**错误**（关代理是受支持的老形态），所以只告警；但部署者必须知道代价是
 * 「WebUI 数据面默认不可用」。文案刻意不给命令行：说清代价与出路即可。
 */
export function validateProxyNodesAgainstAuth(
  config: VesselConfig,
  warnings: ConfigValidationWarning[],
): void {
  if (config.gateway?.proxyNodes !== false) return;
  const auth = config.auth;
  if (auth === undefined || auth.enabled === false) return;
  if (!Array.isArray(auth.backends) || auth.backends.length === 0) return;
  warnings.push({
    path: 'gateway.proxyNodes',
    message:
      'gateway.proxyNodes: false 关掉了平台代理：浏览器拿不到 node token' +
      '（platform.nodes.credentials 只发给持平台 token 的客户端），WebUI 的数据面请求会 401，' +
      '除非有人在连接设置里手工粘平台 token。删掉这一行（或设为 true）之后，浏览器才会走 ' +
      '/nodes/<node_id>/ 前缀。',
  });
}

/**
 * 0.61：校验 `http` 块。
 *
 * 目前只有 `allowed_origins`（**访问控制**：浏览器能不能发 RPC）。它与
 * `auth.public_origins`（`redirect_uri` 的来源选择）是两件事：
 * - 非通配条目的判定**完全相同**（同一份 `publicOriginsEntryError`）；
 * - **只有这一处**接受回环端口通配 `http://127.0.0.1:*`（`public_origins` 拒）。
 *
 * 未配置不是错误：缺省回落到 `auth.public_origins` + 回环通配三条。
 */
export function validateHttpSettings(
  http: Record<string, unknown>,
  errors: ConfigValidationError[] = [],
): ConfigValidationError[] {
  const allowedOrigins = http.allowedOrigins;
  if (allowedOrigins === undefined) return errors;
  if (!Array.isArray(allowedOrigins)) {
    errors.push({
      path: 'http.allowedOrigins',
      message:
        'http.allowedOrigins must be an array of origins, e.g. ["http://127.0.0.1:*", ' +
        '"http://localhost:*", "https://egg-rolls.top"]',
      value: allowedOrigins,
    });
    return errors;
  }
  allowedOrigins.forEach((entry, index) => {
    const message = httpAllowedOriginsEntryError(entry);
    if (message === null) return;
    errors.push({
      path: `http.allowedOrigins[${index}]`,
      message: `http.allowedOrigins[${index}] ${message}`,
      value: entry,
    });
  });
  return errors;
}
