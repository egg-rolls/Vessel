/**
 * Attention 域配置：多节点注意力（S9.4）。
 * W1-4 纯移动自 types.ts（L951-973），零行为变更。
 */

/**
 * 多节点 attention 的节点（S9.4）。
 *
 * token 只从 `tokenEnv` 指向的环境变量读取，**不接受内联 token**；
 * 每节点独立凭据，不与 `connect` / `node` 的 token 互相回退。
 */
export interface AttentionNodeConfig {
  /** `--node <name>` 选择器；同一配置内唯一 */
  name: string;
  /** 节点 gateway URL（非回环必须 https） */
  url: string;
  /** 人类 token（gateway / team token）所在环境变量名 */
  tokenEnv?: string;
  /** 期望的 node_id；配置后使用前用 `health.get` 校验 */
  nodeId?: string;
  /** 自签/私有 CA 文件（PEM） */
  caFile?: string;
}

/** 多节点 attention 配置（S9.4） */
export interface AttentionConfig {
  nodes?: AttentionNodeConfig[];
}
