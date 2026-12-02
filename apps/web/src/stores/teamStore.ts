/**
 * Team domain store: per-node team lists and team detail / members windows.
 *
 * Detail state is keyed by `node:team:variant` so the summary used by the
 * detail header (`limit=1`) never clobbers the chat window's member/message
 * limits. Lists are keyed by node and shared by the Teams page and node rows.
 * Subscription registries are keyed by `node:agent` (SWR §7 G9b), same
 * ResourceState shape family as details — single source for SubscriptionPanel.
 */
import { create } from 'zustand';
import type { NodeView } from '../gateway/NodeProvider';
import { nodeKeyOf } from '../gateway/nodes';
import type { TeamControl } from '../gateway/team-control';
import { fetchNodeTeams, type NodeTeams } from '../gateway/team-roster';
import type {
  MessageRef,
  SubscriptionListResult,
  TeamCreateInput,
  TeamDetail,
  TeamPostResult,
  TeamSummary,
  TeamUpdateInput,
} from '../gateway/types';
import { type ResourceState, resourceData } from '../state/useResource';
import {
  beginStoreLoad,
  clearSwrCache,
  hydrateSwrCache,
  isCurrentGeneration,
  nextGeneration,
  persistSwrCache,
  storeFailure,
  storeSuccess,
} from './store-resource';

/** Which consumer owns a detail window (prevents limit clobbering). */
export type TeamDetailVariant = 'summary' | 'chat' | 'member';

export interface TeamDetailOptions {
  limit?: number;
  members_limit?: number;
}

interface TeamStoreState {
  lists: Record<string, ResourceState<NodeTeams>>;
  details: Record<string, ResourceState<TeamDetail>>;
  /**
   * Per-agent subscription registries (SWR §7 G9b): keyed `node:agent`, same
   * ResourceState shape family as `details` — the panel derives its view from
   * this single source instead of a local useState copy (constitution 15.5).
   */
  subscriptions: Record<string, ResourceState<SubscriptionListResult>>;
  loadList: (node: NodeView, control: TeamControl) => Promise<void>;
  loadAllLists: (
    nodes: readonly NodeView[],
    teamControl: (node: NodeView) => TeamControl,
  ) => Promise<void>;
  loadDetail: (
    nodeKey: string,
    teamId: string,
    control: Pick<TeamControl, 'getTeam'>,
    options?: TeamDetailOptions,
    variant?: TeamDetailVariant,
  ) => Promise<void>;
  loadSubscriptions: (
    nodeKey: string,
    agentId: string,
    control: Pick<TeamControl, 'listSubscriptions'>,
  ) => Promise<void>;
  post: (
    control: Pick<TeamControl, 'postTeam'>,
    input: {
      team_id: string;
      content: string;
      mentions?: string[];
      /** 附件引用（0.52）：随 @ 投递写成成员侧 core `Message.refs`，也写进 Team 日志并回显在回执。 */
      refs?: MessageRef[];
    },
  ) => Promise<TeamPostResult>;
  update: (
    control: Pick<TeamControl, 'updateTeam'>,
    input: TeamUpdateInput,
  ) => Promise<TeamSummary>;
  create: (
    control: Pick<TeamControl, 'createTeam'>,
    input: TeamCreateInput,
  ) => Promise<TeamSummary>;
  archive: (control: Pick<TeamControl, 'archiveTeam'>, teamId: string) => Promise<TeamSummary>;
  setSpawnFrozen: (
    control: Pick<TeamControl, 'setSpawnFrozen'>,
    teamId: string,
    frozen: boolean,
  ) => Promise<TeamSummary>;
  reset: () => void;
}

export function teamDetailKey(nodeKey: string, teamId: string, variant: TeamDetailVariant): string {
  return `${nodeKey}:${teamId}:${variant}`;
}

/** Subscription registry key (SWR §7 G9b): per-agent, node-scoped like details. */
export function teamSubscriptionsKey(nodeKey: string, agentId: string): string {
  return `${nodeKey}:${agentId}`;
}

function listGenerationKey(nodeKey: string): string {
  return `team:list:${nodeKey}`;
}

function detailGenerationKey(key: string): string {
  return `team:detail:${key}`;
}

function subscriptionsGenerationKey(key: string): string {
  return `team:subs:${key}`;
}

/** G6 hydration 缓存域（vessel.swr.teamLists）：只缓存列表级 NodeTeams 展示数据；
 * details（成员/消息正文）与 subscriptions 不入缓存。形状闸损坏缓存回落空 record。 */
const TEAM_LISTS_CACHE_DOMAIN = 'teamLists';

function isTeamListsRecord(data: unknown): boolean {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return false;
  return Object.values(data).every(
    (entry) => typeof entry === 'object' && entry !== null && 'status' in entry,
  );
}

export const useTeamStore = create<TeamStoreState>()((set, get) => ({
  // G6：F5 后旧团队列表立现 + loadList 立即背景 revalidate 静默换新。
  lists:
    hydrateSwrCache<Record<string, ResourceState<NodeTeams>>>(
      TEAM_LISTS_CACHE_DOMAIN,
      isTeamListsRecord,
    )?.data ?? {},
  details: {},
  subscriptions: {},

  loadList: async (node, control) => {
    const key = nodeKeyOf(node);
    const previous = get().lists[key];
    const generation = nextGeneration(listGenerationKey(key));
    set((state) => ({ lists: { ...state.lists, [key]: beginStoreLoad(previous) } }));
    try {
      const result = await fetchNodeTeams(node, control);
      if (!isCurrentGeneration(listGenerationKey(key), generation)) return;
      const next = storeSuccess(result);
      set((state) => ({ lists: { ...state.lists, [key]: next } }));
      // G6：成功响应写列表展示缓存（整 record，updatedAt 取本次成功时间戳）。
      if (next.status === 'success') {
        persistSwrCache(TEAM_LISTS_CACHE_DOMAIN, get().lists, next.updatedAt);
      }
    } catch (error) {
      if (!isCurrentGeneration(listGenerationKey(key), generation)) return;
      set((state) => ({ lists: { ...state.lists, [key]: storeFailure(previous, error) } }));
    }
  },

  loadAllLists: async (nodes, teamControl) => {
    await Promise.all(nodes.map((node) => get().loadList(node, teamControl(node))));
  },

  loadDetail: async (nodeKey, teamId, control, options = {}, variant = 'chat') => {
    const key = teamDetailKey(nodeKey, teamId, variant);
    const previous = get().details[key];
    const generation = nextGeneration(detailGenerationKey(key));
    set((state) => ({ details: { ...state.details, [key]: beginStoreLoad(previous) } }));
    try {
      const data = await control.getTeam(teamId, options);
      if (!isCurrentGeneration(detailGenerationKey(key), generation)) return;
      set((state) => ({ details: { ...state.details, [key]: storeSuccess(data) } }));
    } catch (error) {
      if (!isCurrentGeneration(detailGenerationKey(key), generation)) return;
      set((state) => ({ details: { ...state.details, [key]: storeFailure(previous, error) } }));
    }
  },

  loadSubscriptions: async (nodeKey, agentId, control) => {
    const key = teamSubscriptionsKey(nodeKey, agentId);
    const previous = get().subscriptions[key];
    const generation = nextGeneration(subscriptionsGenerationKey(key));
    set((state) => ({
      subscriptions: { ...state.subscriptions, [key]: beginStoreLoad(previous) },
    }));
    try {
      const data = await control.listSubscriptions(agentId);
      if (!isCurrentGeneration(subscriptionsGenerationKey(key), generation)) return;
      set((state) => ({ subscriptions: { ...state.subscriptions, [key]: storeSuccess(data) } }));
    } catch (error) {
      if (!isCurrentGeneration(subscriptionsGenerationKey(key), generation)) return;
      set((state) => ({
        subscriptions: { ...state.subscriptions, [key]: storeFailure(previous, error) },
      }));
    }
  },

  post: (control, input) => control.postTeam(input),
  update: (control, input) => control.updateTeam(input),
  create: (control, input) => control.createTeam(input),
  archive: (control, teamId) => control.archiveTeam(teamId),
  setSpawnFrozen: (control, teamId, frozen) => control.setSpawnFrozen(teamId, frozen),

  reset: () => {
    clearSwrCache(TEAM_LISTS_CACHE_DOMAIN);
    set({ lists: {}, details: {}, subscriptions: {} });
  },
}));

/** Read a team list entry without subscribing to unrelated nodes. */
export function useTeamListState(
  node: Pick<NodeView, 'name' | 'nodeId'>,
): ResourceState<NodeTeams> | undefined {
  return useTeamStore((state) => state.lists[nodeKeyOf(node)]);
}

export function teamListData(state: ResourceState<NodeTeams> | undefined): NodeTeams | undefined {
  return state === undefined ? undefined : resourceData(state);
}
