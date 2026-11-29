/**
 * Connect 域配置：transport / connect。
 * W1-4 纯移动自 types.ts（L934-950），零行为变更。
 */

/** Transport 配置（0.2；0.22.1 只剩 in-process） */
export interface TransportConfig {
  kind?: 'in-process';
  /** 缺省复用 VESSEL_GATEWAY_TOKEN / gateway token */
  token?: string;
}

/** 0.6：`--connect` 客户端配置（token/CA；URL 仍走 CLI/env） */
export interface ConnectConfig {
  /** gateway token；建议改用 tokenEnv */
  token?: string;
  /** 从该环境变量读取 token */
  tokenEnv?: string;
  /** 自签/私有 CA 文件（PEM） */
  caFile?: string;
}
