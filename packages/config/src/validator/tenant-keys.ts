/**
 * Vessel 配置校验器 · tenant-keys 域（W1-1 纯移动自 validator.ts，零行为变更）
 * @module @vessel-agent/config
 */

import { isPlainObject } from './shared.js';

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
