/**
 * Vessel 配置类型定义
 * @module @vessel-agent/config
 *
 * 所有字段使用 camelCase（ADR-019）。config loader 自动将 YAML 的 snake_case 映射过来。
 */

import type { VesselConfig } from './types/root.js';

export * from './types/agent.js';
export * from './types/attention.js';
export * from './types/auth.js';
export * from './types/connect.js';
export * from './types/hub.js';
export * from './types/models.js';
export * from './types/node.js';
export * from './types/observability.js';
export * from './types/root.js';
export * from './types/runtime.js';
export * from './types/security.js';
export * from './types/serve.js';
export * from './types/team.js';
export * from './types/ui.js';

/** 配置来源（叶子级追踪） */
export type ConfigSource = 'cli' | 'env' | 'project' | 'user' | 'default';

/** 叶子键（camelCase 点路径）→ 来源 */
export type ConfigSources = Record<string, ConfigSource>;

/**
 * 脱敏后的来源映射：敏感路径（`node.tokens.*` / `*.apiKey` / `*.token`）
 * 的值是 `<set>` 而不是来源标签。
 */
export type RedactedConfigSources = Record<string, ConfigSource | '<set>'>;

/** 配置快照（A-3 §10.6；web 使用结构镜像或注入，不 import 本包） */
export interface ConfigSnapshot {
  schema_version: 1;
  /** 已脱敏 */
  config: VesselConfig;
  /** 基础层来源（敏感路径已脱敏） */
  sources: RedactedConfigSources;
  paths: { user: string; project: string };
}
