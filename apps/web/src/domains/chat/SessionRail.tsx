import { memo, type RefObject } from 'react';
import type { PaneResizeApi } from '../../app/usePaneResize';
import { ResizeHandle } from '../../components/ResizeHandle';
import type { SessionInfo } from '../../gateway/types';
import { t } from '../../i18n';
import type { NodeFaultHint } from '../../state/node-reachability';
import { SessionList } from './SessionList';
import type { SessionRefChip } from './session-ref';

/**
 * 左侧会话栏：列表 + 分栏拖拽 + compact 抽屉遮罩。
 * 纯展示；查询、选中、重命名、删除等动作由 ChatView 注入。
 *
 * **memo**（st-F1 拆订阅）：流式期 ChatView 每 50ms 重渲染，但会话栏的 props
 * （会话窗口 / 徽标表 / 稳定回调）几乎从不变 —— 整棵跳过，20Hz 节拍不再波及会话列表。
 */
export const SessionRail = memo(function SessionRail({
  sessions,
  hiddenCount,
  listReset,
  selectedId,
  draftActive,
  pendingBySession,
  inflightBySession,
  pendingAskCount,
  onOpenPending,
  agentAddresses,
  agentAddressesById,
  agentDepths,
  agentRoles,
  agentLabels,
  agentRetiredLabels,
  nodeFaultBySession,
  defaultSession,
  primarySessionIds,
  query,
  onQueryChange,
  searchSnippets,
  loading,
  error,
  onRetry,
  hasToken,
  onSelect,
  onNew,
  onRename,
  onDelete,
  onAddSessionRef,
  onViewRuns,
  onViewInfo,
  onShowMore,
  compact,
  onCloseDrawer,
  onOpenConnection,
  writesDisabled,
  renameSignal,
  sessionsOpen,
  drawerRef,
  panes,
  mobile = false,
  searchSignal = 0,
  onRefresh,
}: {
  sessions: readonly SessionInfo[];
  hiddenCount: number;
  /** 会话卡入场判定的 reset 身份（epoch:渲染窗口:查询）：变了重认「首屏」，
   *  重连 / 显示更多 / 搜索换屏都不算追加（motion.css 契约，防整屏闪）。 */
  listReset: string;
  selectedId: string | null;
  draftActive: boolean;
  pendingBySession: ReadonlyMap<string, number>;
  /** 0.56：权威在飞状态（只画徽标，不参与排序）。 */
  inflightBySession?: ReadonlyMap<string, 'running' | 'queued'>;
  /** 当前会话待回答的 ask 条数；0 时不渲染「待批」入口。 */
  pendingAskCount?: number;
  onOpenPending?: () => void;
  agentAddresses: ReadonlyMap<string, string>;
  agentAddressesById: ReadonlyMap<string, { node: string; team?: string }>;
  /** 会话 → 树深度（depth-color D1：roster 反查档；主路径是 session.agent.depth）。 */
  agentDepths: ReadonlyMap<string, number>;
  /** 会话 → 成员角色（q-member-depth D-3：roster 反查档；主路径是 session.agent.role）。 */
  agentRoles: ReadonlyMap<string, 'member' | 'temporary'>;
  /** 非 team 成员 primary 会话的第二行：`名字@primary`（拿不到节点地址时才有值）。 */
  agentLabels: ReadonlyMap<string, string>;
  agentRetiredLabels: ReadonlyMap<string, string>;
  /** R-26：会话 → 所属 node 故障提示（仅故障 node 的会话有条目；恢复自动撤下）。 */
  nodeFaultBySession?: ReadonlyMap<string, NodeFaultHint>;
  /** 归属到已停用 agent 的会话 id：只用来加「待移除」标记，不参与过滤。 */
  defaultSession?: { sessionId: string; label: string; bodyCount: number };
  primarySessionIds: ReadonlySet<string>;
  query: string;
  onQueryChange: (value: string) => void;
  searchSnippets?: ReadonlyMap<string, string>;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  hasToken: boolean;
  onSelect: (sessionId: string) => void;
  onNew: () => void;
  onRename: (sessionId: string, title: string) => Promise<boolean>;
  onDelete: (session: SessionInfo) => void;
  /** ⋯/长按菜单「引用此会话」→ useChatSubmit.addSessionRef（cross-platform-parity A）。 */
  onAddSessionRef: (chip: SessionRefChip) => boolean;
  onViewRuns: (sessionId: string) => void;
  /** ⋯ 菜单第 3 项「查看信息」→ 会话信息整页（q-session-detail-card）。 */
  onViewInfo: (session: SessionInfo) => void;
  onShowMore: () => void;
  compact: boolean;
  onCloseDrawer: () => void;
  onOpenConnection: () => void;
  writesDisabled: boolean;
  renameSignal: number;
  sessionsOpen: boolean;
  drawerRef: RefObject<HTMLElement | null>;
  panes: PaneResizeApi;
  /** ≤680 移动整页（非抽屉）：静态卡片列，suppress 抽屉 a11y/遮罩/手柄（M4）。 */
  mobile?: boolean;
  /** 移动顶栏搜索钮 nonce → 会话 scoped 过滤面。 */
  searchSignal?: number;
  /** 下拉刷新真重拉（sessionsApi.retryLoad）。 */
  onRefresh?: () => void;
}) {
  const drawerA11y =
    compact && !mobile ? { role: 'dialog' as const, 'aria-modal': sessionsOpen } : {};

  return (
    <>
      <aside
        {...drawerA11y}
        ref={drawerRef}
        id="chat-sessions"
        className={`chat-session-column ${mobile ? 'mobile-page' : ''} ${sessionsOpen ? 'open' : ''}`.trim()}
        aria-label={t('chat.main.sessionsLabel')}
        inert={compact && !mobile && !sessionsOpen ? true : undefined}
        aria-hidden={compact && !mobile && !sessionsOpen ? true : undefined}
      >
        <SessionList
          sessions={sessions}
          hiddenCount={hiddenCount}
          listReset={listReset}
          selectedId={selectedId}
          draftActive={draftActive}
          pendingBySession={pendingBySession}
          inflightBySession={inflightBySession}
          {...(pendingAskCount !== undefined ? { pendingAskCount } : {})}
          {...(onOpenPending !== undefined ? { onOpenPending } : {})}
          agentAddresses={agentAddresses}
          agentAddressesById={agentAddressesById}
          agentDepths={agentDepths}
          agentRoles={agentRoles}
          agentLabels={agentLabels}
          agentRetiredLabels={agentRetiredLabels}
          {...(nodeFaultBySession !== undefined ? { nodeFaultBySession } : {})}
          defaultSession={defaultSession}
          primarySessionIds={primarySessionIds}
          query={query}
          onQueryChange={onQueryChange}
          searchSnippets={searchSnippets}
          loading={loading}
          error={error}
          onRetry={onRetry}
          hasToken={hasToken}
          onSelect={onSelect}
          onNew={onNew}
          onRename={onRename}
          onDelete={onDelete}
          onAddSessionRef={onAddSessionRef}
          onViewRuns={onViewRuns}
          onViewInfo={onViewInfo}
          onShowMore={onShowMore}
          compact={compact}
          onCloseDrawer={onCloseDrawer}
          onOpenConnection={onOpenConnection}
          writesDisabled={writesDisabled}
          renameSignal={renameSignal}
          mobile={mobile}
          searchSignal={searchSignal}
          {...(onRefresh !== undefined ? { onRefresh } : {})}
        />
        {!mobile && !panes.disabled('sessions') && (
          <ResizeHandle
            pane="sessions"
            api={panes}
            label={t('resize.sessions')}
            className="resize-handle resize-handle-sessions"
          />
        )}
      </aside>

      {compact && !mobile && sessionsOpen && (
        <button
          type="button"
          className="drawer-backdrop"
          aria-label={t('nav.closeSessions')}
          onClick={onCloseDrawer}
        />
      )}
    </>
  );
});
