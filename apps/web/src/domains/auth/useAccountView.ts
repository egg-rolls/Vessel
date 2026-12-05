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
  /** master key 可发现性（A2）：false ⇒ 卡与现态完全一致（无入口无说明行）。 */
  masterKeyAvailable: boolean;
  /** 登出失败的可见错误文案键（G-9）；null = 无错误。 */
  logoutError: string | null;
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
  const {
    authEnabled,
    authenticated,
    masterKeyAvailable,
    user,
    loginLabel,
    startPath,
    loginKind,
    logout,
    logoutError,
  } = useAuth();
  const { mode, connectionState, selectPlatformNode } = useConnection();
  const { nodes } = useNodes();
  const data = useAccountData(open);

  // G-5 裁示②（reviewer-b B1）：master key 会话在 token 模式部署里 authEnabled
  // 保持 false、phase 仍是 disabled——signedIn 必须派生自会话事实本身
  // （authenticated && user），不被 phaseFor 的 authEnabled 闸吞掉。
  const signedIn = authenticated && user !== null;
  // auth 没启用且无 master key 的部署没有登录/登出可给（不造死按钮）。
  const authVisible = authEnabled || signedIn || masterKeyAvailable;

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
    // master key 不是跳转策略：它有专属入口与单字段表单（卡「登录」钮 / 浮层 D1 /
    // LoginPage 并列入口）。留在列表里会被 login() 当 OAuth startPath 整页跳转
    // 到 POST 端点（死路）——这里滤掉，显隐只消费 masterKeyAvailable。
    const withoutMasterKey = (list: readonly LoginStrategy[]) =>
      list.filter((strategy) => strategy.kind !== 'master-key');
    if (data.status === 'ok') return withoutMasterKey(data.strategies);
    if (data.status === 'idle' || data.status === 'loading') return null;
    // 降级策略带真实 kind：首后端是 master-key 时同样被 withoutMasterKey 滤掉
    // （入口统一走卡「登录」钮 sheet；合成 'unknown' 曾绕过过滤 ⇒ GET 跳 POST 死路）。
    const fallback = fallbackStrategy(loginLabel, startPath, loginKind);
    return fallback === null ? [] : withoutMasterKey([fallback]);
  }, [data.status, data.strategies, loginLabel, startPath, loginKind]);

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
    masterKeyAvailable,
    logoutError,
    strategies,
    currentNode,
    switchableNodes,
    login,
    signOut,
    selectNode,
  };
}
