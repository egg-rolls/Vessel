/**
 * 会话卡片第二行的 agent 标签 name@primary（0.52）。
 *
 * 背景：第二行原本只有两种形态 —— team 成员的 name@node:team（agentAddresses，只覆盖
 * role === 'member' 的 roster 成员）与其余 primary body 会话的裸 primary 徽标。裸 primary
 * 说的是「这条会话是某个 agent 的 primary body」，却没说**是谁**：一个节点上挂着几个
 * 临时成员 / 没入 Team 的 agent 时，卡片之间就分不清了。
 *
 * 这里只给「拿不到节点地址的非 team 成员 primary 会话」补 agent 名；team 成员的会话
 * 一个都不产出（它们的第二行必须还是节点地址，显示逻辑不受这条影响）。
 *
 * 为什么是纯函数 + 本地结构类型：门禁 scripts/check-session-agent-label.ts 在 Node 里
 * 直接 import 它，不能牵进 React / gateway（同 state/archive-visibility.ts 的分工）。
 */

/** roster 上的 live body（ExecutionUnitStatus 的最小结构）。 */
export interface LabelBody {
  session_id?: string | null;
  body_id?: string | null;
  primary?: boolean;
}

/** roster 条目（AgentSummary / TeamMember 的最小结构）。 */
export interface LabelAgent {
  id?: string | null;
  agent_id?: string | null;
  team_id?: string | null;
  name?: string | null;
  role?: string | null;
  owner?: string | null;
  session_id?: string | null;
  bodies?: readonly LabelBody[] | null;
  /** 已退役 body（0.52：`agents.list` / `TeamMember` 都带，rotate 之前的旧身体）。 */
  body_history?: readonly { session_id?: string | null }[] | null;
  /** 树深度（depth-color D1：服务端 parent 链真值，根 = 0）；老 gateway 缺省。 */
  depth?: number | null;
}

/** NodeRoster 的最小结构（与 gateway/team-roster.ts 同一形状）。 */
export interface LabelRoster {
  node?: { current?: boolean; name?: string | null } | null;
  agents?: readonly LabelAgent[] | null;
  rosters?:
    | readonly {
        team?: { team_id?: string | null } | null;
        members?: readonly LabelAgent[] | null;
      }[]
    | null;
}

/** roster 里那个 agent 所在的节点与团队（团队可为空 = 不属于任何 Team）。 */
export interface LabelAddress {
  node: string;
  team?: string;
}

/**
 * agent id → `{ node, team? }`（0.52）。
 *
 * 用户的原话是「旧 body 显示的是 `main@primary`，而不是 `main@Soulkiller:vessel`」——
 * 归属的第二行应该给出**地址**，而不是一个 `primary` 占位。地址由 roster 决定
 * （`node.name` + 所属 team），而 roster 里每个 agent 条目都带着自己的 `team_id`，
 * 所以「不知道团队」只应该是**真的没有团队**（未加入任何 Team / 临时成员），不是「没查」。
 *
 * 两个来源都收：`roster.agents`（节点上所有 agent）与 `rosters[].members`（团队成员）。
 * 后者优先 —— 成员条目带 `role`/`team_id`，比 agents 列表更权威。
 */
export function agentAddressesById(
  rosters: readonly LabelRoster[],
): ReadonlyMap<string, LabelAddress> {
  const addresses = new Map<string, LabelAddress>();
  const put = (id: string | undefined, address: LabelAddress, overwrite: boolean) => {
    if (id === undefined) return;
    if (!overwrite && addresses.has(id)) return;
    addresses.set(id, address);
  };
  for (const roster of rosters) {
    const node = trimId(roster.node?.name);
    if (!node) continue;
    for (const agent of roster.agents ?? []) {
      const team = trimId(agent.team_id);
      put(trimId(agent.id) ?? trimId(agent.agent_id), team ? { node, team } : { node }, false);
    }
    if (!roster.node?.current) continue;
    for (const team of roster.rosters ?? []) {
      const teamId = trimId(team.team?.team_id);
      for (const member of team.members ?? []) {
        put(
          trimId(member.id) ?? trimId(member.agent_id),
          teamId ? { node, team: teamId } : { node },
          true,
        );
      }
    }
  }
  return addresses;
}

/** 会话列表里用得上的唯一字段。 */
export interface LabelSession {
  session_id?: string | null;
}

function trimId(value: string | null | undefined): string | undefined {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed === '' ? undefined : trimmed;
}

/** body_id 恒等于 session_id；旧 gateway 可能只带其中一个。 */
function bodySessionId(body: LabelBody): string | undefined {
  return trimId(body.session_id) ?? trimId(body.body_id);
}

/**
 * agent / member 的 primary body session id。
 *
 * 与 main-session.ts 的 primaryBodySessions 同口径：bodies 里 primary === true 的那条优先
 * （rotate 窗口 / 旧 gateway 精确），否则退回条目自己的 session_id（当前 gateway 的每个
 * agent 恰好一具 live body，session_id 就是 primary body session）。
 */
function primaryBodySessionId(agent: LabelAgent): string | undefined {
  const primaryBody = (agent.bodies ?? []).find((body) => body.primary === true);
  const fromBody = primaryBody ? bodySessionId(primaryBody) : undefined;
  return fromBody ?? trimId(agent.session_id);
}

/**
 * roster 条目口径：是不是 team 成员（第二行由节点地址负责）。
 *
 * 与 domains/team/role.ts 的 roleOf 同一口径：显式 role 优先（single 是旧口径的 member），
 * 缺 role 时 owner 有值 = 0.27 起的 contractor（temporary），否则就是成员。
 */
function rosterEntryIsTeamMember(entry: LabelAgent): boolean {
  const role = entry.role ?? undefined;
  if (role !== undefined) return role === 'member' || role === 'single';
  return entry.owner == null;
}

/**
 * agents.list 口径：同上，只多一条 —— role / owner / team_id 全缺失的 agent 是「未加入任何
 * Team」。roleOf 会把它推断成 member（它假设入参一定在 roster 里），这里必须当**非**成员
 * 处理，否则未绑定 agent 的会话永远补不上名字。
 */
function listedAgentIsTeamMember(agent: LabelAgent): boolean {
  const role = agent.role ?? undefined;
  if (role !== undefined) return role === 'member' || role === 'single';
  if (agent.owner != null) return false;
  return agent.team_id != null;
}

/**
 * roster + 会话列表 -> session_id 到 name@primary 的映射。
 *
 * - 只产出「非 team 成员的 primary body 会话」；team 成员（含 rosters[].members 里出现的
 *   成员会话）一个都不产出 —— 它们的第二行必须还是节点地址 / 原徽标；
 * - agent.name 为空 / 缺失时**不产出**：宁可不显示，也不要出现半个 @primary，渲染自然
 *   落回原来的 primary 徽标；
 * - sessions 缺省 = 不过滤；给了就只为列表里真实存在的会话产出（列表外的没人渲染）；
 * - primaryWord 由调用方传 t('team.member.primaryBadge')（en / zh-CN 都是 primary），这里
 *   缺省成同一个词，纯函数不碰 i18n，也不新增任何 i18n key。
 */
/**
 * 已退役 body 的会话 -> 名字标签（0.52）。
 *
 * rotate 换身体之后，旧 body 的 session 仍在会话列表里，但 `bodies[]` 只列 live body、
 * `primaryBodySessions` 也只认 primary ⇒ 这类会话的第二行**一片空白**（用户报的「子标题为空」
 * 最常见的一种）。归属信息就在 `body_history[]` 里，只是没人读。
 *
 * `formatName` 由调用方给（`{{name}}（旧身体）` 这种带 locale 的写法），纯函数不碰 i18n。
 * 已经作为 live body 出现的 session 不会被标成旧身体 —— 迟到的 `body_history` 不许覆盖现状。
 */
export function sessionAgentRetiredLabels(
  rosters: readonly LabelRoster[],
  sessions: readonly LabelSession[] | undefined,
  formatName: (name: string) => string,
): ReadonlyMap<string, string> {
  const listed = sessions
    ? new Set(
        sessions
          .map((session) => trimId(session.session_id))
          .filter((id): id is string => id !== undefined),
      )
    : undefined;

  const live = new Set<string>();
  const labels = new Map<string, string>();
  const entries: LabelAgent[] = [];
  for (const roster of rosters) {
    for (const agent of roster.agents ?? []) entries.push(agent);
    for (const team of roster.rosters ?? []) {
      for (const member of team.members ?? []) entries.push(member);
    }
  }
  for (const entry of entries) {
    for (const body of entry.bodies ?? []) {
      const sessionId = bodySessionId(body);
      if (sessionId) live.add(sessionId);
    }
    const primary = primaryBodySessionId(entry);
    if (primary) live.add(primary);
  }

  for (const entry of entries) {
    const name = trimId(entry.name);
    if (!name) continue;
    for (const body of entry.body_history ?? []) {
      const sessionId = trimId(body.session_id);
      if (sessionId === undefined) continue;
      if (live.has(sessionId)) continue;
      if (listed && !listed.has(sessionId)) continue;
      if (labels.has(sessionId)) continue;
      labels.set(sessionId, formatName(name));
    }
  }
  return labels;
}

export function sessionAgentLabels(
  rosters: readonly LabelRoster[],
  sessions?: readonly LabelSession[],
  primaryWord?: string,
): ReadonlyMap<string, string> {
  const word = trimId(primaryWord) ?? 'primary';

  // 1. team 成员的会话：地址算不算得出来都一律不碰。
  const memberSessions = new Set<string>();
  for (const roster of rosters) {
    for (const entry of roster.rosters ?? []) {
      for (const member of entry.members ?? []) {
        if (!rosterEntryIsTeamMember(member)) continue;
        const sessionId = primaryBodySessionId(member);
        if (sessionId) memberSessions.add(sessionId);
      }
    }
  }

  const listed = sessions
    ? new Set(
        sessions
          .map((session) => trimId(session.session_id))
          .filter((id): id is string => id !== undefined),
      )
    : undefined;

  // 2. 非 team 成员的 primary body：补名字。先到先得，不覆盖已有标签。
  const labels = new Map<string, string>();
  for (const roster of rosters) {
    for (const agent of roster.agents ?? []) {
      if (listedAgentIsTeamMember(agent)) continue;
      const sessionId = primaryBodySessionId(agent);
      if (!sessionId) continue;
      if (memberSessions.has(sessionId)) continue;
      if (listed && !listed.has(sessionId)) continue;
      const name = trimId(agent.name);
      if (!name) continue;
      if (labels.has(sessionId)) continue;
      labels.set(sessionId, `${name}@${word}`);
    }
  }
  return labels;
}

/**
 * roster + 会话列表 -> session_id 到树深度的映射（depth-color D1）。
 *
 * 与 sessionAgentLabels / sessionAgentRetiredLabels 同一遍历骨架（bodies /
 * body_history / primaryBodySessionId 复用）：现役 body 与退役 body 都产出深度——
 * 退役档的值供 D3 裁定备用（当前灰档不消费，状态语义优先）。
 *
 * depth 是服务端 parent 链真值（LabelAgent.depth 透传），**前端不重算 parent 链**
 * （单一事实源，设计稿 §4.1）。老 gateway 不下发 ⇒ 不产出 ⇒ 不着色（回落 accent-ink）。
 *
 * - depth 缺失 / 非有限数 / 负值 ⇒ 不产出；
 * - sessions 缺省 = 不过滤；给了就只为列表里真实存在的会话产出；
 * - live body 优先：迟到的 body_history 不许覆盖现役会话的深度（与 retiredLabels 同口径）。
 */
export function sessionAgentDepths(
  rosters: readonly LabelRoster[],
  sessions?: readonly LabelSession[],
): ReadonlyMap<string, number> {
  const listed = sessions
    ? new Set(
        sessions
          .map((session) => trimId(session.session_id))
          .filter((id): id is string => id !== undefined),
      )
    : undefined;

  const depths = new Map<string, number>();
  const put = (sessionId: string | undefined, depth: number) => {
    if (sessionId === undefined) return;
    if (listed && !listed.has(sessionId)) return;
    if (depths.has(sessionId)) return;
    depths.set(sessionId, depth);
  };

  for (const roster of rosters) {
    const entries: LabelAgent[] = [...(roster.agents ?? [])];
    for (const team of roster.rosters ?? []) entries.push(...(team.members ?? []));
    for (const entry of entries) {
      const depth = entry.depth;
      if (typeof depth !== 'number' || !Number.isFinite(depth) || depth < 0) continue;
      for (const body of entry.bodies ?? []) put(bodySessionId(body), depth);
      put(primaryBodySessionId(entry), depth);
      for (const body of entry.body_history ?? []) put(trimId(body.session_id), depth);
    }
  }
  return depths;
}

/**
 * roster + 会话列表 -> session_id 到成员角色的映射（q-member-depth D-3）。
 *
 * 与 sessionAgentDepths 同一遍历骨架（bodies / body_history / primaryBodySessionId
 * 复用）：现役 body 与退役 body 都产出——退役档不消费（灰档状态语义优先，
 * depth-color D3 同口径）。
 *
 * role 是服务端 record.role 真值（LabelAgent.role 透传），与 depth 正交两维单源：
 * hue = depth 维（parent 链派生）、opacity = role 维（本映射），同一 span 两属性，
 * **前端不重算 parent 链**。老 gateway 不下发 ⇒ 不产出 ⇒ 不加 opacity。
 *
 * - 只认 member / temporary（single 是旧口径的 member，归一 member，与
 *   rosterEntryIsTeamMember 同口径）；缺失 / 其他值 ⇒ 不产出（不从 owner 猜第二套）；
 * - sessions 缺省 = 不过滤；给了就只为列表里真实存在的会话产出；
 * - live body 优先：迟到的 body_history 不许覆盖现役会话的角色。
 */
export function sessionAgentRoles(
  rosters: readonly LabelRoster[],
  sessions?: readonly LabelSession[],
): ReadonlyMap<string, 'member' | 'temporary'> {
  const listed = sessions
    ? new Set(
        sessions
          .map((session) => trimId(session.session_id))
          .filter((id): id is string => id !== undefined),
      )
    : undefined;

  const roles = new Map<string, 'member' | 'temporary'>();
  const put = (sessionId: string | undefined, role: 'member' | 'temporary') => {
    if (sessionId === undefined) return;
    if (listed && !listed.has(sessionId)) return;
    if (roles.has(sessionId)) return;
    roles.set(sessionId, role);
  };

  for (const roster of rosters) {
    const entries: LabelAgent[] = [...(roster.agents ?? [])];
    for (const team of roster.rosters ?? []) entries.push(...(team.members ?? []));
    for (const entry of entries) {
      const raw = entry.role;
      const role =
        raw === 'temporary'
          ? 'temporary'
          : raw === 'member' || raw === 'single'
            ? 'member'
            : undefined;
      if (role === undefined) continue;
      for (const body of entry.bodies ?? []) put(bodySessionId(body), role);
      put(primaryBodySessionId(entry), role);
      for (const body of entry.body_history ?? []) put(trimId(body.session_id), role);
    }
  }
  return roles;
}
