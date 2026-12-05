/**
 * 跨节点 Team / roster 聚合（0.24 Web IA）。
 *
 * 每个节点独立成功 / 失败：一个节点 401 / 网络失败不拒绝其它节点。
 * 数据只来自 canonical `teams.list` / `teams.get`；不消费 federation team-info，
 * 也不经 hub 代理正文。
 */
import type { NodeView } from './NodeProvider';
import { nodeKeyOf } from './nodes';
import type { TeamControl } from './team-control';
import type { AgentSummary, TeamMember, TeamSummary } from './types';

export interface NodeTeams {
  node: NodeView;
  ok: boolean;
  error?: string;
  code?: string;
  teams: readonly TeamSummary[];
}

export interface TeamRosterEntry {
  team: TeamSummary;
  members: readonly TeamMember[];
}

export interface NodeRoster extends NodeTeams {
  rosters: readonly TeamRosterEntry[];
  /**
   * canonical `agents.list` 条目（管理面口径）。
   *
   * 两处消费：`findMainSession` 解析默认会话（`agents.list` 里有从未跑过 run 的
   * `main`），以及补齐 Team roster 之外的成员。Team 页不消费。
   */
  agents?: readonly AgentSummary[];
  /** 列表成功、个别 Team 详情失败的个数（不伪装成空团队）。 */
  partialErrors: number;
  /** 本轮请求失败（节点级），或个别 Team 详情失败（team 级部分保留），但保留了上一次成功的 teams / rosters。 */
  stale?: boolean;
}

function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function fetchNodeTeams(node: NodeView, control: TeamControl): Promise<NodeTeams> {
  try {
    return { node, ok: true, teams: await control.listTeams() };
  } catch (error) {
    return {
      node,
      ok: false,
      teams: [],
      error: messageOf(error),
      ...(codeOf(error) ? { code: codeOf(error) } : {}),
    };
  }
}

export async function fetchAllNodeTeams(
  nodes: readonly NodeView[],
  teamControl: (node: NodeView) => TeamControl,
): Promise<NodeTeams[]> {
  return Promise.all(nodes.map((node) => fetchNodeTeams(node, teamControl(node))));
}

/** Teams 页 / Node 面板：列表 + 每个 Team 的 roster（最多 100 成员）。 */
export async function fetchNodeRoster(node: NodeView, control: TeamControl): Promise<NodeRoster> {
  // agents.list 与 Team 数据并行；旧 gateway 没有该方法时按空列表降级。
  const agentsPromise: Promise<readonly AgentSummary[]> = Promise.resolve()
    .then(() => control.listAgents())
    .catch(() => []);
  const list = await fetchNodeTeams(node, control);
  const agents = await agentsPromise;
  if (!list.ok) {
    return { ...list, rosters: [], agents, partialErrors: 0 };
  }
  const settled = await Promise.allSettled(
    list.teams.map(async (team) => ({
      team,
      members: (await control.getTeam(team.team_id, { members_limit: 100 })).members,
    })),
  );
  const rosters: TeamRosterEntry[] = [];
  let partialErrors = 0;
  for (const result of settled) {
    if (result.status === 'fulfilled') rosters.push(result.value);
    else partialErrors += 1;
  }
  return { ...list, rosters, agents, partialErrors };
}

function hasRosterData(roster: NodeRoster | undefined): roster is NodeRoster {
  if (!roster) return false;
  return roster.teams.length > 0 || roster.rosters.length > 0;
}

/**
 * 合并相邻两轮节点结果：失败节点保留上一轮成功数据并标 `stale`，
 * 成功节点清掉旧数据 / stale 标记。没有历史数据时才返回空列表（由 UI 报错）。
 *
 * team 级部分失败同族语义（G9a，条款 2 执法扩面）：节点 ok 但个别 `teams.get`
 * 失败时，失败 team 保留上一轮成功 entry（整 entry + stale），不再丢弃 team 归属
 * 导致详情页 `agent.team` flap；本轮 teams.list 已不存在的 team 不保留（已删除）。
 */
export function mergeNodeRosters(
  previous: readonly NodeRoster[],
  next: readonly NodeRoster[],
): NodeRoster[] {
  const previousByNode = new Map(previous.map((roster) => [nodeKeyOf(roster.node), roster]));
  return next.map((roster) => {
    const known = previousByNode.get(nodeKeyOf(roster.node));
    if (roster.ok) {
      if (roster.partialErrors > 0 && hasRosterData(known)) {
        const fresh = new Set(roster.rosters.map((entry) => entry.team.team_id));
        const listed = new Set(roster.teams.map((team) => team.team_id));
        const retained = known.rosters.filter(
          (entry) => listed.has(entry.team.team_id) && !fresh.has(entry.team.team_id),
        );
        if (retained.length > 0) {
          return { ...roster, rosters: [...roster.rosters, ...retained], stale: true };
        }
      }
      return { ...roster, stale: false };
    }
    if (!hasRosterData(known)) return { ...roster, stale: false };
    return {
      ...known,
      node: roster.node,
      ok: false,
      error: roster.error,
      ...(roster.code ? { code: roster.code } : {}),
      partialErrors: known.partialErrors,
      stale: true,
    };
  });
}

export interface RosterAgent {
  node: NodeView;
  /** Team 归属；来自 `agents.list` 且 roster 未覆盖时缺省。 */
  team?: TeamSummary;
  member: TeamMember;
  /**
   * 父 agent id（q-roster-depth2-visibility）：join canonical `agents.list` 的
   * `publicMember.parent_id` —— `teams.get` roster 条目只有 `depth` 没有 `parent_id`。
   *
   * 身份空间按节点分片（父链是节点内事实），join 只在本节点的 `agents.list` 内做。
   * 缺省 = 本节点 `agents.list` 未覆盖该成员 / 旧 gateway 无该字段 ⇒ 派生层不猜父子，
   * 改走 depth 分组 fallback（见 `rosterParentJoinComplete`）。
   */
  parentId?: string;
}

/** 本节点 `agents.list` 的 agent_id → parent_id（只收有父的条目）。 */
function parentIdsOf(roster: NodeRoster): Map<string, string> {
  const parents = new Map<string, string>();
  for (const entry of roster.agents ?? []) {
    const agentId = entry.id ?? entry.agent_id;
    if (agentId && entry.parent_id) parents.set(agentId, entry.parent_id);
  }
  return parents;
}

/**
 * 本节点 roster 的 parent_id join 是否完整（q-roster-depth2-visibility fallback 判据）。
 *
 * `depth > 0` 的成员必然有父（R-1 canary 只读核：parent_id 缺失全在 depth0 roots），
 * 所以「depth>0 却 join 不到 parent_id」= join 缺口 / 旧 gateway ⇒ 树形不可信，
 * 派生层必须按 depth 分组、不猜父子。判据读**整节点 roster**（与筛选无关），
 * 避免筛选变化让整屏在树 / 分组之间跳。
 */
export function rosterParentJoinComplete(roster: NodeRoster): boolean {
  const parents = parentIdsOf(roster);
  for (const entry of roster.rosters) {
    for (const member of entry.members) {
      if ((member.depth ?? 0) > 0 && !parents.has(member.agent_id)) return false;
    }
  }
  return true;
}

/** agents.list 条目 → TeamMember（Team roster 之外的补充行）。 */
function memberFromList(entry: AgentSummary): TeamMember | undefined {
  const agentId = entry.id ?? entry.agent_id;
  if (!agentId) return undefined;
  return {
    agent_id: agentId,
    ...(entry.name !== undefined ? { name: entry.name } : {}),
    ...(entry.session_id !== undefined ? { session_id: entry.session_id } : {}),
    membership: entry.membership ?? 'present',
    presence: entry.presence ?? 'gone',
    visibility: entry.visibility ?? 'private',
    ...(entry.state !== undefined ? { state: entry.state } : {}),
    ...(entry.role !== undefined ? { role: entry.role } : {}),
    ...(entry.owner !== undefined ? { owner: entry.owner } : {}),
    // 显式 pin 只读（model-registry A+B）；旧 gateway 缺失时不写键。
    ...(entry.model !== undefined ? { model: entry.model } : {}),
    // 树深度（depth-color D1）：服务端真值透传，不再丢弃；旧 gateway 缺失时不写键。
    ...(entry.depth !== undefined ? { depth: entry.depth } : {}),
  };
}

/** 展平为全局 agent 列表；一个成员只属于一个 Team。 */
export function flattenRoster(rosters: readonly NodeRoster[]): RosterAgent[] {
  const agents: RosterAgent[] = [];
  const seen = new Set<string>();
  for (const roster of rosters) {
    const parents = parentIdsOf(roster);
    for (const entry of roster.rosters) {
      for (const member of entry.members) {
        seen.add(`${nodeKeyOf(roster.node)}:${member.agent_id}`);
        const parentId = parents.get(member.agent_id);
        agents.push({
          node: roster.node,
          team: entry.team,
          member,
          ...(parentId ? { parentId } : {}),
        });
      }
    }
  }
  // Team roster 之外补齐 `agents.list` 里的成员（0.28：不再有 single 特例，
  // 判据是「roster 还没覆盖这个 agent」，见 needsListSupplement）。
  for (const roster of rosters) {
    const nodeKey = nodeKeyOf(roster.node);
    for (const entry of roster.agents ?? []) {
      if (!needsListSupplement(entry, seen, nodeKey)) continue;
      const member = memberFromList(entry);
      if (!member) continue;
      const key = `${nodeKey}:${member.agent_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // 补充行直接来自 `agents.list`，parent_id 就地可取。
      agents.push({
        node: roster.node,
        member,
        ...(entry.parent_id ? { parentId: entry.parent_id } : {}),
      });
    }
  }
  return agents;
}

export interface AgentFilter {
  nodeKey?: string;
  teamId?: string;
  /** 引擎状态（idle / running / waiting_permission / closed …）。 */
  state?: string;
  /** presence：live / gone。 */
  presence?: string;
  /**
   * 深度筛选（q-roster-depth2-visibility A5）：'2' = 深度≥2（口径 ≥，非 ==；
   * 未来 L3 同入此筛）。缺省 = 全部。URL 唯一事实源（router depth 参数）。
   */
  depth?: string;
}

/**
 * Team roster 之外还要补哪些 `agents.list` 条目。
 *
 * 0.28 前只补「无 Team 的 `single`」（`main`）；`single` 删掉后 `main` 是普通
 * 成员，`teams.get` 已经带出它，但 roster 有 `members_limit` 上限，且从未跑过 run
 * 的成员不保证出现在 roster 里。补齐条件因此改为「roster 没有这个 agent」：
 * 不再按 role 过滤（role 里已无 single），以 agent_id 去重。
 */
function needsListSupplement(entry: AgentSummary, seen: Set<string>, nodeKey: string): boolean {
  const agentId = entry.id ?? entry.agent_id;
  return agentId !== undefined && !seen.has(`${nodeKey}:${agentId}`);
}

export function matchesAgentFilter(agent: RosterAgent, filter: AgentFilter): boolean {
  if (filter.nodeKey && nodeKeyOf(agent.node) !== filter.nodeKey) return false;
  if (filter.teamId && agent.team?.team_id !== filter.teamId) return false;
  if (filter.state && agent.member.state !== filter.state) return false;
  if (filter.presence && agent.member.presence !== filter.presence) return false;
  // 深度≥N（'2' = 深度≥2）；非法值不筛（fail-open 到全部，URL 手改不致空屏误读）。
  if (filter.depth) {
    const min = Number(filter.depth);
    if (Number.isFinite(min) && (agent.member.depth ?? 0) < min) return false;
  }
  return true;
}

export function filterRosterAgents(
  agents: readonly RosterAgent[],
  filter: AgentFilter,
): RosterAgent[] {
  return agents.filter((agent) => matchesAgentFilter(agent, filter));
}

/** 过滤下拉的取值：按节点 / Team / state / presence 去重排序。 */
export function agentFilterOptions(agents: readonly RosterAgent[]): {
  nodes: { key: string; label: string }[];
  teams: { id: string; label: string }[];
  states: string[];
} {
  const nodes = new Map<string, string>();
  const teams = new Map<string, string>();
  const states = new Set<string>();
  for (const agent of agents) {
    nodes.set(nodeKeyOf(agent.node), agent.node.name);
    if (agent.team) teams.set(agent.team.team_id, agent.team.name || agent.team.team_id);
    if (agent.member.state) states.add(agent.member.state);
  }
  return {
    nodes: [...nodes]
      .map(([key, label]) => ({ key, label }))
      .sort((a, b) => a.label.localeCompare(b.label)),
    teams: [...teams]
      .map(([id, label]) => ({ id, label }))
      .sort((a, b) => a.label.localeCompare(b.label)),
    states: [...states].sort(),
  };
}
