/**
 * 名册树形派生（q-roster-depth2-visibility，纯函数、零副作用）。
 *
 * 事实源 = roster 数据（`teams.get` 顺序）+ `agents.list` join 的 `parentId`
 * （gateway/team-roster.ts）；本文件只做派生：parent_id → children、孤儿分组、
 * 占位行规格、折叠摘要计数。**行序单源**：输入顺序即服务端 roster 序
 * （live → last_seen desc → name），这里不另排序（B2）。
 *
 * 身份空间按节点分片（父链是节点内事实）⇒ 树按 node 分片构建。
 * 孤儿 = parentId 有值但父不在可见窗口（released / private fail-closed / 截断）
 * ⇒ 父占位行兜底，零静默丢（B1）；孤儿 ≠ join 缺口（缺口走 fallback，见
 * `rosterParentJoinComplete`）。
 */
import { nodeKeyOf } from '../../gateway/nodes';
import type { RosterAgent } from '../../gateway/team-roster';

export interface RosterTreeNode {
  agent: RosterAgent;
  /** 服务端真值 depth（旧 gateway 缺省 0，不缩进）。 */
  depth: number;
  children: RosterTreeNode[];
  /** 折叠摘要：全部后代数 / 其中 running 数（G4，计数 muted 由样式表达）。 */
  stats: { total: number; active: number };
}

/** 孤儿组：同一不可见父的可见子共享一个占位行；组序 = 首子 roster 序，置根后。 */
export interface RosterOrphanGroup {
  parentId: string;
  /** 占位行深度 = min(子深度) − 1；子按原 depth 挂其下，子树结构不变。 */
  depth: number;
  children: RosterTreeNode[];
}

export interface RosterTree {
  /** 节点分片，按输入中节点首次出现序。 */
  shards: { nodeKey: string; roots: RosterTreeNode[]; orphanGroups: RosterOrphanGroup[] }[];
}

function depthOf(agent: RosterAgent): number {
  return agent.member.depth ?? 0;
}

function statsOf(children: RosterTreeNode[]): { total: number; active: number } {
  let total = 0;
  let active = 0;
  for (const child of children) {
    total += 1 + child.stats.total;
    active += (child.agent.member.state === 'running' ? 1 : 0) + child.stats.active;
  }
  return { total, active };
}

/** 单节点内构树：输入序 = roster 序（单源，不重排）。 */
function buildShard(agents: readonly RosterAgent[]): {
  roots: RosterTreeNode[];
  orphanGroups: RosterOrphanGroup[];
} {
  const byId = new Map(agents.map((agent) => [agent.member.agent_id, agent]));
  // 环防御（F1，lead 裁）：分类前沿 parentId 上溯（限 byId 内），链上出现重复即判环
  // （自父 id→id 与多元环同判）；**环上及通向环的节点按 root 计（忽略其 parentId）**，
  // 与服务端 memberDepths「成环按根计」同口径（depth-color 设计 §4.1）。
  // 零静默丢：这些节点仍渲染为根行；toNode/statsOf/visibleRosterRows 不再无限递归。
  const cycleTainted = new Set<string>();
  for (const id of byId.keys()) {
    if (cycleTainted.has(id)) continue;
    const path: string[] = [];
    const seen = new Set<string>();
    let cur: string | undefined = id;
    while (cur && byId.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      path.push(cur);
      cur = byId.get(cur)?.parentId;
    }
    // 链尾回指链上节点（seen）或已知环节点 ⇒ 整条路径环上/通向环 ⇒ 按根计。
    if (cur && (seen.has(cur) || cycleTainted.has(cur))) {
      for (const pid of path) cycleTainted.add(pid);
    }
  }
  const kids = new Map<string, RosterAgent[]>();
  const roots: RosterAgent[] = [];
  const orphans: RosterAgent[] = [];
  for (const agent of agents) {
    // 环上/通向环节点忽略 parentId ⇒ 按 root 计（F1 同口径）。
    const parentId = cycleTainted.has(agent.member.agent_id) ? undefined : agent.parentId;
    if (parentId && byId.has(parentId)) {
      const list = kids.get(parentId);
      if (list) list.push(agent);
      else kids.set(parentId, [agent]);
    } else if (parentId) {
      orphans.push(agent);
    } else {
      roots.push(agent);
    }
  }
  const toNode = (agent: RosterAgent): RosterTreeNode => {
    const children = (kids.get(agent.member.agent_id) ?? []).map(toNode);
    return { agent, depth: depthOf(agent), children, stats: statsOf(children) };
  };
  // 孤儿分组：按缺失父 id 聚合；组序 = 首子出现序（orphans 本身即 roster 序）。
  const groups = new Map<string, RosterOrphanGroup>();
  for (const agent of orphans) {
    const parentId = agent.parentId as string;
    const node = toNode(agent);
    const group = groups.get(parentId);
    if (group) {
      group.children.push(node);
      group.depth = Math.min(group.depth, node.depth - 1);
    } else {
      groups.set(parentId, { parentId, depth: node.depth - 1, children: [node] });
    }
  }
  return { roots: roots.map(toNode), orphanGroups: [...groups.values()] };
}

/** 跨节点 roster → 树（按 node 分片；每片内 roots + 孤儿组，孤儿组置根后）。 */
export function buildRosterTree(agents: readonly RosterAgent[]): RosterTree {
  const byNode = new Map<string, RosterAgent[]>();
  for (const agent of agents) {
    const key = nodeKeyOf(agent.node);
    const list = byNode.get(key);
    if (list) list.push(agent);
    else byNode.set(key, [agent]);
  }
  const shards = [...byNode].map(([nodeKey, list]) => ({ nodeKey, ...buildShard(list) }));
  return { shards };
}

/** 可见行（键盘导航 / roving tabindex 单源）：与渲染同序——根 → 孤儿组，折叠剪子。 */
export interface RosterVisibleRow {
  key: string;
  kind: 'member' | 'placeholder';
  depth: number;
  parentKey: string | null;
  hasChildren: boolean;
  collapsed: boolean;
  agent?: RosterAgent;
}

export function visibleRosterRows(
  tree: RosterTree,
  collapsed: ReadonlySet<string>,
  rowKeyOf: (agent: RosterAgent) => string,
): RosterVisibleRow[] {
  const rows: RosterVisibleRow[] = [];
  const walk = (node: RosterTreeNode, parentKey: string | null) => {
    const key = rowKeyOf(node.agent);
    const isCollapsed = collapsed.has(key);
    rows.push({
      key,
      kind: 'member',
      depth: node.depth,
      parentKey,
      hasChildren: node.children.length > 0,
      collapsed: isCollapsed,
      agent: node.agent,
    });
    if (!isCollapsed) for (const child of node.children) walk(child, key);
  };
  for (const shard of tree.shards) {
    for (const node of shard.roots) walk(node, null);
    for (const group of shard.orphanGroups) {
      const key = `ph:${shard.nodeKey}:${group.parentId}`;
      rows.push({
        key,
        kind: 'placeholder',
        depth: group.depth,
        parentKey: null,
        hasChildren: false,
        collapsed: false,
      });
      for (const child of group.children) walk(child, key);
    }
  }
  return rows;
}

/**
 * fallback（join 缺口 / 旧 gateway）：按**实际 depth** 动态分组，深者置顶（N4：
 * 勿写死 L2 / min(depth,2)——未来 L3 须有自己的段头）。段头已表达 depth ⇒
 * 行内不再加 L 徽标（A8 三重重复，lead 裁⑥）。组内保持 roster 序（单源）。
 */
export function groupRosterByDepth(
  agents: readonly RosterAgent[],
): { depth: number; agents: RosterAgent[] }[] {
  const groups = new Map<number, RosterAgent[]>();
  for (const agent of agents) {
    const depth = depthOf(agent);
    const list = groups.get(depth);
    if (list) list.push(agent);
    else groups.set(depth, [agent]);
  }
  return [...groups]
    .map(([depth, list]) => ({ depth, agents: list }))
    .sort((a, b) => b.depth - a.depth);
}
