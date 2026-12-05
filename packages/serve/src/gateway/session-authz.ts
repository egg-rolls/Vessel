/**
 * 会话读授权 canonical 谓词（q-ws-event-authz-gap P0，设计稿 §2）。WS events.subscribe /
 * SSE / sessions.get|composition|events / events.list 共用。可见性镜像 bindingViewerOf＋
 * registry canView（non-private 全员；private 仅 owner；ADMIN_VIEWER 0.28 不旁路 private）＋
 * team inTeamScope。事实源唯一＝agent.list。绑定 auth.enabled：false ⇒ 全放行（逐字节不变）；
 * 不可判定 ⇒ not_found fail-closed。
 * @module @vessel-agent/serve/gateway/session-authz
 */
import type { AgentControlLike } from '../agent-control.js';
import { RpcError } from '../rpc.js';
import { ADMIN_VIEWER } from './methods/agents.js';
export interface SessionAuthzPrincipal {
  role: 'read' | 'write' | 'admin';
  scope?: string;
  team_id?: string;
  agent_id?: string;
}
/** 待裁①取值（main ask 81349604 默认对齐 0.28；最终取值待用户答＋闸2，勿代裁）。 */
export type AdminPrivateVisibility = 'aligned-0.28' | 'legacy-full';
export interface SessionAuthzDeps {
  enabled: boolean;
  adminPrivateVisibility?: AdminPrivateVisibility;
  agent?: AgentControlLike;
}
export interface SessionAuthz {
  enabled: boolean;
  canReadSession(principal: SessionAuthzPrincipal, sessionId: string): Promise<void>;
  canUseGlobal(principal: SessionAuthzPrincipal): boolean;
}
function isHumanAdmin(p: SessionAuthzPrincipal): boolean {
  return p.role === 'admin' && p.agent_id === undefined;
}
function isTeamScoped(p: SessionAuthzPrincipal): boolean {
  return p.scope === 'control' && typeof p.team_id === 'string' && p.team_id.length > 0;
}
function notFound(sessionId: string): RpcError {
  return new RpcError('not_found', 'Session not found', { resource: 'session', id: sessionId });
}
export function createSessionAuthz(deps: SessionAuthzDeps): SessionAuthz {
  const { enabled } = deps;
  const adminPrivate = deps.adminPrivateVisibility ?? 'aligned-0.28';
  async function bindings(viewer?: string): Promise<Map<string, { id: string; team_id?: string }>> {
    const map = new Map<string, { id: string; team_id?: string }>();
    if (!deps.agent) return map;
    let members: Awaited<ReturnType<AgentControlLike['list']>>;
    // benign: 解析失败按空映射 fail-closed（不可判定⇒not_found）。
    try {
      members = await deps.agent.list(viewer === undefined ? {} : { viewer });
    } catch {
      return map;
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
      // 待裁① legacy-full＝维持现状（admin 全可见含 private）；aligned-0.28 走镜像口径。
      if (isHumanAdmin(principal) && adminPrivate === 'legacy-full') return;
      const viewer = principal.agent_id ?? (isHumanAdmin(principal) ? ADMIN_VIEWER : undefined);
      const binding = (await bindings(viewer)).get(sessionId);
      if (binding === undefined) throw notFound(sessionId);
      if (isTeamScoped(principal) && binding.team_id !== principal.team_id)
        throw notFound(sessionId);
    },
    canUseGlobal(principal) {
      return !enabled || isHumanAdmin(principal);
    },
  };
}
