/**
 * Serve 域配置：TLS / principal / token。
 * W1-4 纯移动自 types.ts（L569-598），零行为变更。
 */

/** `node.tls` 配置；cert/key 必须成对 */
export interface ServeTlsConfig {
  certFile?: string;
  keyFile?: string;
}

/** gateway principal 角色 */
export type PrincipalRole = 'read' | 'write' | 'admin';

/** S5：节点动态 token 的 scope（additive；静态 token 缺省） */
export type PrincipalScope = 'view' | 'exchange' | 'control' | 'admin';

/** 由 token 解析出的 principal（A-3 §10.4；0.49 T4 删除 tenant 维度） */
export interface Principal {
  role: PrincipalRole;
  /** S5：动态 token 的 scope；静态 token 缺省 */
  scope?: PrincipalScope;
  /** S5：control token 的 team 限制 */
  team_id?: string;
  /** S5：吊销 / 关闭 WS 用 */
  token_id?: string;
  /** S5：token 绑定的 hub */
  hub_id?: string;
}

/** `node.tokens` 的条目（A-3 §10.4；键为原始 token，永不打印） */
export interface ServeTokenEntry {
  role?: PrincipalRole;
}
