/**
 * Vessel 配置校验器 · 内部共享 helper（W1-1 纯移动自 validator.ts；内部文件，不进 barrel）
 * @module @vessel-agent/config
 */

import type { ConfigValidationError } from '../types.js';

/** Agent/Node ID 字符集（DECISION-005 U1：不含 `:`） */
export const NODE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** 合法环境变量名（_env 间接引用） */
export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** MCP server 名字符集（用于 `mcp__<server>__<tool>`） */
export const MCP_SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** 允许的 loopback 主机名 */

/** 是否为纯对象（非数组、非 null） */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 是否为 string→string 的映射 */
export function isStringMap(value: unknown): value is Record<string, string> {
  return (
    isPlainObject(value) &&
    Object.entries(value).every(([key, v]) => key.trim() !== '' && typeof v === 'string')
  );
}

/**
 * 是否为回环主机名。
 * 与 web/§4.3 一致：localhost、127.0.0.0/8、::1、[::1]。
 */
export function isLoopbackHostname(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (normalized === 'localhost' || normalized === '::1' || normalized === '[::1]') return true;
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(normalized);
  return match?.slice(1).every((part) => Number(part) <= 255) === true;
}
/** pricing.models.<model> 的已知键（0.51） */
export const PRICING_MODEL_KEYS = [
  'inputPerMillion',
  'outputPerMillion',
  'cacheReadPerMillion',
  'cacheWritePerMillion',
] as const;
/** mcpServers 中单个 server 的已知键 */
export const MCP_SERVER_KEYS = [
  'transport',
  'command',
  'args',
  'env',
  'url',
  'headers',
  'enabled',
  'connectTimeoutMs',
  'toolTimeoutMs',
  'toolPrefix',
  'autoApproveTools',
] as const;
/** 绝对 http(s) base URL 规则；`label` 只用于错误文案。 */
export function absoluteBaseUrlError(value: string, label: string): string | null {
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
    return `non-loopback ${label} must use https`;
  }
  return null;
}
/** 校验 `_env` 字段：空串视为未设置（交给解析层），其余必须匹配环境变量名 */
export function validateEnvName(
  path: string,
  value: unknown,
  errors: ConfigValidationError[],
): void {
  if (value === undefined || value === '') return;
  if (typeof value !== 'string' || !ENV_NAME_RE.test(value)) {
    errors.push({
      path,
      message: `${path} must be a valid environment variable name`,
    });
  }
}
