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
 *   跨进程不可达 ⇒ 人类调用者 id/name **单源复用** M4 P1 审计 who 的 `principalAuditKey`
 *   （engine-audit.ts：token_id 非空优先 → role[@team] → role，零硬编码哨兵、零第二派生）；
 *   agent 调用者（owner 传输带 agent_id）报 agent 身份。**派生同源、呈现不同**：审计 who
 *   经 `hashPrincipalKey` 哈希落盘，本方法 id/name 明文（UI 账号浮层需可读；main 终裁 ACCEPT）。
 *   id/name 与 HTTP whoami subject 的严格一致＝诚实界＋follow-up（平台→node 身份转发设计，
 *   触发＝需要严格一致时）。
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
import { principalAuditKey } from '../../engine-audit.js';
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

/**
 * caller principal → identity（单源 ctx.principal，无第二身份表）。
 *
 * id/name 派生（零硬编码哨兵字面量、零第二派生函数）：
 * - agent 调用者（owner 传输带 agent_id）⇒ id = agent_id；
 * - 无 agent_id 者 ⇒ **import 复用** `principalAuditKey`（engine-audit.ts，M4 P1 审计 who
 *   同口径：token_id 非空优先 → role[@team]（team_id 非空）→ role），避免「role=read 却
 *   id=部署哨兵」的误导。**派生同源、呈现不同**：审计 who＝hashPrincipalKey(派生值)（哈希，
 *   审计/日志/事件禁明文）；本方法 id/name＝派生值明文（UI 需可读，勿再哈希；main 终裁 ACCEPT）。
 * - name 与 id 同源（name = id）；role 恒 principal.role（判据主项，单源不改）。
 * - 人类判定口径对齐 C3 `isHumanPrincipal`（agent_id 缺省 ∧ scope 非 control/team；该谓词属
 *   在途 C3 批，本模块不 import，避免跨批耦合）。派生式构造性保证 team-scoped/control 凭据
 *   不被呈现为人类部署主人身份：动态凭据带 token_id ⇒ id=token_id；team-scoped ⇒ team_id
 *   非空 ⇒ id=role@team（带 team 后缀，非裸 role）。
 *
 * 诚实界＋follow-up：
 * - id/name 与 HTTP whoami subject 的严格一致未保证——平台会话用户名/id 跨进程不可达
 *   （代理剥 cookie、覆写 Authorization），需平台→node 身份转发设计；触发＝需要严格一致时。
 * - role 与 HTTP whoami **不同源**：HTTP identity.role 恒部署主人语义（routes.ts whoamiResponse）、
 *   principalOf roles 取值域＝owner／部署主人两值；本方法 role=凭据授予角色，取值域
 *   read/write/部署主人三档 ⇒ 仅部署主人 token 子集重合（read/write token 场景两面读数不同，见毕报探针）。
 * - agent 分支今日不可达（未来态）：owner 传输（agent-owner-server ownerPrincipal）虽带
 *   agent_id，但其方法表不含 auth.*；今日无可达 auth.whoami 的传输携带 agent_id，
 *   本分支仅 handler 级合成 ctx 可验。
 */
function identityOf(principal: RpcMethodContext['principal']): NonNullable<AuthWhoami['identity']> {
  const id = principal.agent_id ?? principalAuditKey(principal);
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
          // RPC 面恒 token 语义（回环匿名也是 token 派生 principal，role 随凭据，不是 cookie 会话）。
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
