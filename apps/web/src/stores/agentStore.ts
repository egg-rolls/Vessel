/**
 * Agent domain store: the cross-node roster (teams + members) and the agent
 * currently opened from the list. Roster entries carry each agent's engine
 * state / session id, which is the run/session summary shown by the list.
 */
import { create } from 'zustand';
import type { NodeView } from '../gateway/NodeProvider';
import { nodeKeyOf } from '../gateway/nodes';
import type { TeamControl } from '../gateway/team-control';
import {
  fetchNodeRoster,
  mergeNodeRosters,
  type NodeRoster,
  type RosterAgent,
} from '../gateway/team-roster';
import { type ResourceState, resourceData } from '../state/useResource';
import {
  beginStoreLoad,
  clearSwrCache,
  hydrateSwrCache,
  invalidateGeneration,
  isCurrentGeneration,
  nextGeneration,
  persistSwrCache,
  storeFailure,
  storeSuccess,
} from './store-resource';

interface AgentStoreState {
  roster: ResourceState<readonly NodeRoster[]>;
  /** Last agent opened from the roster; route still wins for deep links. */
  currentAgentId: string | null;
  loadRoster: (
    nodes: readonly NodeView[],
    teamControl: (node: NodeView) => TeamControl,
  ) => Promise<void>;
  selectAgent: (agentId: string | null) => void;
  reset: () => void;
}

const ROSTER_KEY = 'agent:roster';
/** G6 hydration 缓存域（vessel.swr.roster）；只读展示数据，NodeView 不含 token。 */
const ROSTER_CACHE_DOMAIN = 'roster';

/** 缓存形状闸：损坏 / 异形状缓存回落 idle，不阻塞首屏。 */
function isNodeRosterArray(data: unknown): boolean {
  return (
    Array.isArray(data) &&
    data.every(
      (entry) =>
        typeof entry === 'object' &&
        entry !== null &&
        'node' in entry &&
        'teams' in entry &&
        'rosters' in entry,
    )
  );
}

export const useAgentStore = create<AgentStoreState>()((set, get) => ({
  // G6：F5 后旧展示立现（hydrate 初值）+ loadRoster 立即背景 revalidate 静默换新。
  roster:
    hydrateSwrCache<readonly NodeRoster[]>(ROSTER_CACHE_DOMAIN, isNodeRosterArray) ??
    ({ status: 'idle' } as ResourceState<readonly NodeRoster[]>),
  currentAgentId: null,

  loadRoster: async (nodes, teamControl) => {
    if (nodes.length === 0) {
      set({ roster: storeSuccess([]) });
      return;
    }
    const previous = get().roster;
    const previousRosters = resourceData(previous) ?? [];
    const generation = nextGeneration(ROSTER_KEY);
    set({ roster: beginStoreLoad(previous) });
    try {
      const next = await Promise.all(nodes.map((node) => fetchNodeRoster(node, teamControl(node))));
      if (!isCurrentGeneration(ROSTER_KEY, generation)) return;
      // Single-node failure keeps its previous successful roster (no empty flicker).
      const merged = storeSuccess(mergeNodeRosters(previousRosters, next));
      set({ roster: merged });
      // G6：成功响应写展示缓存（updatedAt 与 store 同一时间戳）。
      if (merged.status === 'success') {
        persistSwrCache(ROSTER_CACHE_DOMAIN, merged.data, merged.updatedAt);
      }
    } catch (error) {
      if (!isCurrentGeneration(ROSTER_KEY, generation)) return;
      set({ roster: storeFailure(previous, error) });
    }
  },

  selectAgent: (agentId) => set({ currentAgentId: agentId }),

  reset: () => {
    invalidateGeneration(ROSTER_KEY);
    clearSwrCache(ROSTER_CACHE_DOMAIN);
    set({ roster: { status: 'idle' }, currentAgentId: null });
  },
}));

export function findRosterAgent(
  rosters: readonly NodeRoster[],
  nodeKey: string,
  agentId: string,
): RosterAgent | undefined {
  for (const roster of rosters) {
    if (nodeKeyOf(roster.node) !== nodeKey) continue;
    for (const entry of roster.rosters) {
      const member = entry.members.find((item) => item.agent_id === agentId);
      if (member) return { node: roster.node, team: entry.team, member };
    }
  }
  return undefined;
}
