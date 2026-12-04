/**
 * 账号视图单源（q-mobile-ui-restructure M2 抽取）。
 *
 * 身份 / 登录策略 / 当前节点 / 可切换节点 / 登录·登出·切节点动作的派生逻辑单源，
 * 供桌面 AccountMenu 浮层与移动「我的」页头像卡（MobileAccountCard）共用——
 * 勿双份维护（宪 15.5）。浮层开合 / 定位 / 触发器等 popover 专属态仍归 AccountMenu；
 * 本 hook 只回 raw 动作（不关浮层），调用方自行包装 close。
 *
 * 数据两条路（契约先行 + 降级可用）与原 AccountMenu 逐字一致：
 * - 汇总接口 auth.whoami 一次拿全身份/团队/节点/登录策略；
 * - 拿不到 ⇒ /auth/status 身份 + 首个后端当唯一登录动作 + useNodes 节点列表。
 */
import { useCallback, useMemo } from 'react';
import { useAuth } from '../../auth/AuthProvider';
import { useConnection } from '../../gateway/ConnectionProvider';
import { useNodes } from '../../gateway/NodeProvider';
import type { ConnectionState } from '../../gateway/node';
import type { AccountIdentity, AccountNodeView, NodeDotState } from './AccountPanel';
import { fallbackStrategy, type LoginStrategy } from './auth-summary';
import { useAccountData } from './useAccountData';

/** 当前节点的状态点看**活连接**（不是 registry 里可能过期的 status）。 */
function liveNodeState(state: ConnectionState): NodeDotState {
  switch (state) {
    case 'open':
      return 'up';
    case 'connecting':
    case 'reconnecting':
      return 'connecting';
    case 'closed':
    case 'error':
      return 'down';
    default:
      return 'unknown';
  }
}

export interface AccountView {
  identity: AccountIdentity;
  signedIn: boolean;
  authVisible: boolean;
  /** null = 还不知道（首次取数中）；[] = 确实没有登录方式。 */
  strategies: readonly LoginStrategy[] | null;
  currentNode: AccountNodeView | null;
  switchableNodes: readonly AccountNodeView[];
  /** raw 动作（不关浮层）；调用方包装 close。 */
  login: (strategy: LoginStrategy) => void;
  signOut: () => void;
  selectNode: (nodeId: string) => void;
}

export function useAccountView(open: boolean): AccountView {
  const { phase, authEnabled, user, loginLabel, startPath, logout } = useAuth();
  const { mode, connectionState, selectPlatformNode } = useConnection();
  const { nodes } = useNodes();
  const data = useAccountData(open);

  const signedIn = phase === 'authenticated' && user !== null;
  // auth 没启用的部署没有登录/登出可给（不造死按钮）。
  const authVisible = authEnabled || signedIn;

  const identity = useMemo<AccountIdentity>(() => {
    const summary = data.summary;
    if (summary !== null) {
      return {
        name: summary.identity.name,
        id: summary.identity.id,
        role: summary.identity.role,
        team: summary.team?.name ?? null,
        avatarUrl: summary.identity.avatarUrl,
      };
    }
    const fallbackName = (user?.username ?? '').trim();
    return {
      name: fallbackName !== '' ? fallbackName : (user?.id ?? ''),
      id: user?.id ?? null,
      role: null,
      team: null,
      avatarUrl: null,
    };
  }, [data.summary, user]);

  const strategies = useMemo<readonly LoginStrategy[] | null>(() => {
    if (data.status === 'ok') return data.strategies;
    if (data.status === 'idle' || data.status === 'loading') return null;
    const fallback = fallbackStrategy(loginLabel, startPath);
    return fallback === null ? [] : [fallback];
  }, [data.status, data.strategies, loginLabel, startPath]);

  const currentNode = useMemo<AccountNodeView | null>(() => {
    const live = nodes.find((node) => node.current) ?? null;
    if (live !== null) {
      return {
        id: live.nodeId ?? live.name,
        name: live.name,
        state: liveNodeState(connectionState),
      };
    }
    const summary = data.summary?.node ?? null;
    if (summary !== null) return { id: summary.id, name: summary.name, state: summary.state };
    return null;
  }, [nodes, connectionState, data.summary]);

  const switchableNodes = useMemo<AccountNodeView[]>(() => {
    if (mode !== 'platform') return [];
    return nodes.map((node) => ({
      id: node.nodeId ?? node.name,
      name: node.name,
      state: node.status ?? 'unknown',
    }));
  }, [mode, nodes]);

  const login = useCallback(
    (strategy: LoginStrategy) => {
      if (strategy.startPath !== null) {
        window.location.assign(strategy.startPath);
        return;
      }
      void logout();
    },
    [logout],
  );

  const signOut = useCallback(() => {
    void logout();
  }, [logout]);

  const selectNode = useCallback(
    (nodeId: string) => {
      selectPlatformNode(nodeId);
    },
    [selectPlatformNode],
  );

  return {
    identity,
    signedIn,
    authVisible,
    strategies,
    currentNode,
    switchableNodes,
    login,
    signOut,
    selectNode,
  };
}
