/**
 * auth.whoami node RPC（forge auth-whoami-rpc：canary mine-login 闸3 缺口补缺）。
 *
 * 前端账号浮层 `fetchAuthSummary` 以本方法为唯一数据源（web auth-summary
 * AUTH_SUMMARY_METHOD）；代理模式经平台代理 `/nodes/<id>/v1/rpc` 到达这里。
 * 本方法是**调用方既有 RPC principal 的只读投影**，形状复用 HTTP whoami 的冻结
 * 契约 `AuthWhoami`（auth/routes.ts，type-only 引用，零运行时耦合）：
 *
 * - 同源纪律（K1a）：identity/principal 全部派生自 `ctx.principal`（gateway 鉴权层
 *   token→principal 的唯一真相），不另造第二角色表、不虚构会话 subject。node 侧不认
 *   cookie（平台代理剥 cookie、Authorization 覆写为 node token），平台会话的用户名/id
 *   跨进程不可达 ⇒ 人类调用者按单用户语义报部署 admin 身份（与 HTTP whoami
 *   identity.role:'admin' 同一语义）；agent 调用者（owner 传输带 agent_id）报 agent 身份。
 * - principal 块沿用 `principalOf` 语义（A4）：roles=[本次凭据授予的角色]、
 *   permissions 恒 []（明示预留、零求值）、credential_id 仅 master-key 有（node token ⇒ null）。
 * - node 事实由 gateway 注入（nodeInfo 同源）；team/登录后端不归 node 宿主 ⇒ null/[]（不猜不编）。
 *
 * auth.enabled 闸：未启用**零注册**（方法表/manifest 逐字节不变，零暴露/零注入）。
 * 命名空间投影是静态 const（L-075 import 期判据）；方法缺席时 node 侧照旧
 * method_not_found（fail-closed，与 jobs/kanban 未注入先例同口径）。
 *
 * @module @vessel-agent/serve/gateway/methods/auth
 */

import type { AuthWhoami } from '../../auth/routes.js';
import type { RpcMethodContext, RpcMethodDefinition } from '../../rpc.js';

/**
 * 本模块方法名的静态命名空间投影（q-rpc-namespace-single-source，L-075 structural）。
 * 必须与下方 createAuthMethods 返回的方法名首段一致；平台代理白名单经
 * `gateway/methods/rpc-namespaces.ts` 从这里派生——新增命名空间只改这一处。
 */
export const AUTH_RPC_NAMESPACES = ['auth'] as const;

/** auth.whoami 装配注入（组合根给 enabled 闸；node 事实缺省由 gateway nodeInfo 同源供给）。 */
export interface AuthMethodsDeps {
  /** auth.enabled 闸：仅 true 注册方法（未启用逐字节不变）。 */
  enabled?: boolean;
  /** node 运行期事实；缺省由装配层（gateway）用 nodeInfo 投影注入。 */
  node?: () => { id: string; name: string; state: string } | null;
}

/** caller principal → identity（单源 ctx.principal，无第二身份表）。 */
function identityOf(principal: RpcMethodContext['principal']): NonNullable<AuthWhoami['identity']> {
  // agent 身份（owner 传输）：id 即 agent 自身；人类调用者：node token 不携带用户名，
  // 单用户语义 ⇒ 部署 admin（不虚构平台会话 subject）。
  const id = principal.agent_id ?? 'admin';
  return { id, name: id, role: principal.role, avatarUrl: null };
}

export function createAuthMethods(deps: AuthMethodsDeps): RpcMethodDefinition[] {
  if (deps.enabled !== true) return [];
  return [
    {
      name: 'auth.whoami',
      permission: 'read',
      handler: (_params, ctx) => {
        const identity = identityOf(ctx.principal);
        const body: AuthWhoami = {
          identity,
          node: deps.node?.() ?? null,
          // team / 登录后端不归 node 宿主：不猜、不编（前端据此降级）。
          team: null,
          backends: [],
          // RPC 面恒 token 语义（回环匿名也是派生 admin principal，不是 cookie 会话）。
          auth_mode: 'bearer',
          // principalOf 语义（A4）：roles=[本次凭据授予的角色]；permissions 预留恒空；credential_id 仅 master-key（node token ⇒ null）。
          principal: {
            user_id: identity.id,
            roles: [ctx.principal.role],
            permissions: [],
            auth_backend: 'node-token',
            credential_id: null,
          },
        };
        return body;
      },
    },
  ];
}
