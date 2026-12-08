/**
 * 会话读授权 canonical 谓词（q-ws-event-authz-gap P0，设计稿 §2）。WS events.subscribe /
 * SSE / sessions.get|composition|events / events.list 共用。可见性镜像 bindingViewerOf＋
 * registry canView（non-private 全员；private 仅 owner＋human 管理面 `*` 旁路〔C3〕；
 * agent／team-scoped 仍 fail-closed）＋team inTeamScope。事实源唯一＝agent.list。
 * 绑定 auth.enabled：false ⇒ 全放行（逐字节不变，除可见性语义）；
 * 不可判定 ⇒ not_found fail-closed；授权基础设施失败（agent 端口缺失/list 失败）⇒
 * not_supported/internal 可区分错误（闸1 C2，不得静默 not_found）。
 * @module @vessel-agent/serve/gateway/session-authz
 */
import type { PrincipalScope } from '@vessel-agent/config';
import type { AgentControlLike } from '../agent-control.js';
import { isTeamScopedPrincipal, isTeamScopedReadPrincipal, RpcError } from '../rpc.js';
import { ADMIN_VIEWER, isHumanPrincipal } from './methods/agents.js';
/**
 * AP-1/Q4：**人类特权判定**（收缩面·canonical·interactions 与后续批次共用）。
 *
 * - **人类**＝无 `agent_id` ∧ 非 `anonymous` ∧ **`connection!=='local'`** ∧ scope∉{control,team}
 *   ⇒ 浏览器人类经平台代理（http/ws）仍算人类；回环匿名与 in-process 桥面不算。
 * - **owner 传输**＝有 `agent_id` ∧ `role==='admin'` ∧ `scope==='admin'`
 *   （唯一生产者 `agent-owner-server.ownerPrincipal`·connection 为 `local` 也放行）。
 *
 * 残留洞（不由此函数闭合）：node token／平台凭据属**共享 secret**，持之者直连或以
 * `connection:'http'` 调用仍判人类（见 `q-static-admin-token-human-face`）。
 */
export function isHumanPrincipalForChannel(
  principal: SessionAuthzPrincipal & { anonymous?: boolean },
  connection: string | undefined,
): boolean {
  const scope = principal.scope as string | undefined;
  if (principal.agent_id !== undefined) {
    return principal.role === 'admin' && scope === 'admin';
  }
  if (principal.anonymous === true) return false;
  if (connection === 'local') return false;
  return scope !== 'control' && scope !== 'team';
}

export interface SessionAuthzPrincipal {
  role: 'read' | 'write' | 'admin';
  scope?: PrincipalScope;
  team_id?: string;
  agent_id?: string;
}
/**
 * C3 §7 S2′：`human-full`（缺省＝humans 全可见含 private）｜`hide-private`
 * （admin 开关＝humans 退回 0.28 口径，private 不可见）。类型保留＝additive，为
 * follow-up 批预留；hide-private 开关（config 键＋枚举面＋admin UI）整体＝follow-up
 * 批（读面与枚举面同批交付）。本批装配缝显式传 human-full，无 config 读路径。
 */
export type AdminPrivateVisibility = 'human-full' | 'hide-private';
export interface SessionAuthzDeps {
  enabled: boolean;
  adminPrivateVisibility?: AdminPrivateVisibility;
  agent?: AgentControlLike;
}
export interface SessionAuthz {
  enabled: boolean;
  canReadSession(principal: SessionAuthzPrincipal, sessionId: string): Promise<void>;
  /**
   * C1 批量口（search/runs per-hit/per-item 过滤）：一次 bindings map＋共享 decide，
   * 返回可见子集；不可见/无绑定 ⇒ 不在集内（调用方丢弃该项），不逐条 throw。
   * disabled ⇒ 全集（逐字节不变）；判定语义与 canReadSession 逐字一致。
   */
  filterVisible(
    principal: SessionAuthzPrincipal,
    sessionIds: readonly string[],
  ): Promise<Set<string>>;
  canUseGlobal(principal: SessionAuthzPrincipal): boolean;
}
/** ≡ agents.ts `isHumanAdmin(ctx)`（role==='admin' && agent_id undefined）；形状差＝本模块直收
 * principal（无 ctx）。共享单源抽取列 P1（闸1 C4 互引）。 */
function isHumanAdmin(p: SessionAuthzPrincipal): boolean {
  return p.role === 'admin' && p.agent_id === undefined;
}
function notFound(sessionId: string): RpcError {
  return new RpcError('not_found', 'Session not found', { resource: 'session', id: sessionId });
}
/** viewer 口径 ≡ sessions.ts `bindingViewerOf`（agent 自身／human=ADMIN_VIEWER／其它 undefined）。
 * C3：human 判定＝isHumanPrincipal（非 isHumanAdmin，后者误纳 team-scoped admin token）。
 * hide-private 时 human 不映射 `*`（fail-closed ⇒ private 不可见，0.28 口径）；缺省 human-full
 * 与 bindingViewerOf 逐字一致。team-scoped（无 agent_id）恒 undefined。 */
function viewerOf(
  p: SessionAuthzPrincipal,
  adminPrivate: AdminPrivateVisibility,
): string | undefined {
  if (p.agent_id !== undefined) return p.agent_id;
  if (!isHumanPrincipal(p)) return undefined;
  return adminPrivate === 'human-full' ? ADMIN_VIEWER : undefined;
}
/** 共享 decide（canReadSession ≡ filterVisible 唯一判定）：binding 在场（agent.list 已按
 * viewer 过滤＝镜像 registry canView）＋team-scoped 同 team。team 过滤对**两类** team-scoped
 * principal 生效：control 控制面（isTeamScopedPrincipal，逐字不变）＋读可见性域
 * （isTeamScopedReadPrincipal，scope:'team'，AW-1 新增并列谓词）。human/role-only 与 control
 * 路径行为恒等（两谓词互斥：scope 不可能同时 'control' 与 'team'）；scope:'team' 缺 team_id
 * 的畸形 principal 两谓词皆不成立 ⇒ 沿用旧放行，由签发强制 team_id（条件 4）兜底拒签。 */
function decide(
  p: SessionAuthzPrincipal,
  binding: { id: string; team_id?: string } | undefined,
): boolean {
  // AP-1/Q4 必修②：**匿名一律无权**（非 team 分支此前会放行任意绑定会话）。
  if ((p as { anonymous?: boolean }).anonymous === true) return false;
  if (binding === undefined) return false;
  return (
    (!isTeamScopedPrincipal(p) && !isTeamScopedReadPrincipal(p)) || binding.team_id === p.team_id
  );
}
export function createSessionAuthz(deps: SessionAuthzDeps): SessionAuthz {
  const { enabled } = deps;
  const adminPrivate = deps.adminPrivateVisibility ?? 'human-full';
  /** ≡ sessions.ts `sessionAgentBindings` 遍历（live＋body_history、first-wins、viewer 透传）；
   * 本表只投影 {id, team_id}（授权判定）。失败政策刻意不同（闸1 C2）：那表是 enhance
   * fail-soft（空映射）；本表是授权 fail-loud——端口缺失 ⇒ not_supported、list 失败 ⇒
   * internal（均冻结码），不得静默返空（否则全会话 not_found，形如「全会话不存在」）。 */
  async function bindings(viewer?: string): Promise<Map<string, { id: string; team_id?: string }>> {
    const map = new Map<string, { id: string; team_id?: string }>();
    if (!deps.agent) {
      throw new RpcError('not_supported', 'Session authorization requires the agent control port');
    }
    let members: Awaited<ReturnType<AgentControlLike['list']>>;
    try {
      members = await deps.agent.list(viewer === undefined ? {} : { viewer });
    } catch (error) {
      throw new RpcError('internal', 'Session authorization unavailable: agent list failed', {
        cause: error instanceof Error ? error.message : String(error),
      });
    }
    for (const m of members ?? []) {
      if (!m || typeof m.id !== 'string') continue;
      const live = typeof m.session_id === 'string' ? m.session_id : '';
      if (live !== '' && !map.has(live)) map.set(live, { id: m.id, team_id: m.team_id });
      for (const body of m.body_history ?? []) {
        const retired = typeof body?.session_id === 'string' ? body.session_id : '';
        if (retired === '' || retired === live || map.has(retired)) continue;
        map.set(retired, { id: m.id, team_id: m.team_id });
      }
    }
    return map;
  }
  return {
    enabled,
    async canReadSession(principal, sessionId) {
      if (!enabled) return;
      // C3 §7 S2′：human-full（缺省）＝human（admin 与非 admin）全可见含 private＋
      // unbound/超窗 retired（early-return 绕过 bindings）；hide-private 走镜像口径（private 不可见）。
      if (isHumanPrincipal(principal) && adminPrivate === 'human-full') return;
      const binding = (await bindings(viewerOf(principal, adminPrivate))).get(sessionId);
      if (!decide(principal, binding)) throw notFound(sessionId);
    },
    async filterVisible(principal, sessionIds) {
      if (!enabled) return new Set(sessionIds);
      if (isHumanPrincipal(principal) && adminPrivate === 'human-full') return new Set(sessionIds);
      const map = await bindings(viewerOf(principal, adminPrivate));
      const visible = new Set<string>();
      for (const id of sessionIds) if (decide(principal, map.get(id))) visible.add(id);
      return visible;
    },
    canUseGlobal(principal) {
      return !enabled || isHumanAdmin(principal);
    },
  };
}
