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

/**
 * S5：节点动态 token 的 scope（additive；静态 token 缺省）。
 * `'team'`＝agent/team-scoped 凭据的**读可见性域**（q-agent-team-scoped-credential-model
 * §8.1，additive 扩项）：与 `'control'`（控制面 team-scoped）语义不同、互不复用。
 */
export type PrincipalScope = 'view' | 'exchange' | 'control' | 'admin' | 'team';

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
  /**
   * agent/team-scoped 凭据绑定的 agent 身份（q-agent-team-scoped-credential-model §8.1，
   * additive 扩项）。agent-scoped 必有；纯 team-scoped 缺省。在场 ⇒ isHumanPrincipal=false
   * ⇒ 永不具备 human-admin 能力（canUseGlobal=false）。静态/human token 缺省（路径不变）。
   */
  agent_id?: string;
}

/** `node.tokens` 的条目（A-3 §10.4；键为原始 token，永不打印） */
export interface ServeTokenEntry {
  role?: PrincipalRole;
}
