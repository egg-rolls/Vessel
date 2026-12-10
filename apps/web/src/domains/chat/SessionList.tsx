import { type CSSProperties, Fragment, useEffect, useRef, useState } from 'react';
import { ActionMenu } from '../../components/ActionMenu';
import { EmptyState, ErrorState, LoadingState, StaleNotice } from '../../components/States';
import { normalizeStatus, statusLabel } from '../../components/StatusChip';
import { useToast } from '../../components/ToastProvider';
import { IconButton, Tooltip } from '../../components/Tooltip';
import {
  Button,
  CountBadge,
  Input,
  PullToRefreshIndicator,
  SearchInput,
  SidebarShell,
  useEnteringItemKeys,
  useLongPress,
  usePullToRefresh,
} from '../../components/ui';
import { relativeTime } from '../../format';
import type { NodeRoster } from '../../gateway/team-roster';
import type { SessionInfo, StatusKind } from '../../gateway/types';
import { t, useLocale } from '../../i18n';
import { closedAgentSessionIds } from '../../state/archive-visibility';
import { useDepthColor } from '../../state/depth-color';
import type { NodeFaultHint } from '../../state/node-reachability';
import { groupSessionsByDay, normalizeSessionTitle, sessionTitle } from '../../state/sessions';
import { avatarMonogram } from '../auth/avatar-initial';
import { ConnectPrompt, useConnectPromptVisible } from '../gateway/ConnectPrompt';
import { sessionPreviewText } from './session-preview';
import {
  SESSION_REF_MIME,
  type SessionRefChip,
  sessionRefAddressOf,
  sessionRefPayloadOf,
} from './session-ref';
import { loadSessionSeen, markSessionsSeen, unreadCountOf } from './session-unread';

// 会话列表的「已停用 · 待移除」徽标集合：实现在零依赖模块里（门禁探针也要用），
// 这里只做转发，保持原有 import 路径对消费方不变。
export { closedAgentSessionIds };

/**
 * 状态 → 头像**右上角圆点** class（用户新裁：圆点取代边框环·全部状态）。
 * 事实源＝`session.status`（`normalizeStatus` 归一，与 `StatusGlyph` 同一口径）；圆点只是派生展示。
 * 语义靠「颜色 × 形态」双通道：amber 未完成族／danger 错误族／ok 就绪／muted 中性终态；
 * 实心 vs 空心（未开始/不可达）vs 双层（等待确认）vs 尺寸档（进行中转场更小、终态更小）。
 * **零新色值**、**默认无动效**（用户裁：头像本体不做动画）；状态文本通道＝cue `aria-label`（不丢 `StatusGlyph` 语义）。
 * 退役 body 不叠点（JSX 侧 `cueLive` 门 ＋ CSS `.retired` 护栏双保险）。
 * 旧 `sct-ring-*` 环（含 running 3px 金环、`sct-ring-pulse`）已随本裁移除。
 */
/**
 * ## 16 态映射表（可及性决策凭据·闸1 R-1 要求进仓内权威处）
 *
 * 通道＝①形状（实心/空心/双层/斜杠）②尺寸（上下文 −1px）③颜色（amber/danger/ok/muted）
 * ④文本（cue `role=img` aria-label ＋ tooltip，既有通道不变）。
 *
 * | 状态 | 形状 | 尺寸 | 颜色 | 非颜色辅证 | 备注 |
 * |---|---|---|---|---|---|
 * | running | 实心 | 上下文(5/8px) | amber | 实心本体 | 与 connected/failed **仅颜色不同**⇒文本兜底 |
 * | queued | 空心 | 上下文 | amber | 空心（无斜杠） | 与 unreachable 由斜杠区分 |
 * | waiting | 双层 | 上下文 | amber | 外环+芯 | 唯一双层 |
 * | cancelling / resuming / interrupted | 实心 | 上下文 −1px | amber | 尺寸档 | 与 running 靠尺寸；三者彼此**仅文本区分** |
 * | completed | 实心 | 上下文 −1px | muted | 尺寸+中性色 | 与 cancelling **仅颜色不同**⇒文本兜底 |
 * | connected | 实心 | 上下文 | ok | — | 与 running/failed **仅颜色不同**⇒文本兜底 |
 * | failed / disconnected | 实心 | 上下文 | danger | — | 同上；两者彼此**仅文本区分** |
 * | unreachable | 空心+**斜杠** | max(上下文,6px) | danger | 斜杠＝断线 | 与 queued 由斜杠区分（**必需**非颜色通道） |
 * | cancelled | 空心 | 上下文 | muted | 空心+中性 | 与 queued **仅颜色不同**⇒文本兜底 |
 * | skipped / pending / disabled / unavailable | **无点** | — | — | 空串不渲染 | 「有/无点」本身即非颜色通道 |
 *
 * **分层原则**（闸1 收窄后的口径）：只有「用户需在作业中即时判别取舍」的成对状态
 * （`queued`↔`unreachable`、有↔无点）**必须**非颜色通道；其余仅颜色不同者**允许**，
 * 但必须在此表**显式记账**并由文本通道兜底 —— 不得默认静默。
 * 可辨性最终结论归**闸3 canary 视觉判件**（需 1× DPI 截图：running / queued /
 * unreachable(斜杠) / cancelled / 无点档 / waiting 双层 各一张）。
 */
export const SESSION_STATUS_DOT_CLASS: Record<StatusKind, string> = {
  // 进行中：实心 amber（默认尺寸＝随头像上下文：16px 头像 5px／32px 头像 8px）
  running: 'sct-cue-dot sct-cue-amber',
  // 排队（未开始）：空心 ⇒ 与实心区分，不依赖色相
  queued: 'sct-cue-dot sct-cue-amber sct-cue-hollow',
  // 等待确认：双层（外环＋芯）
  waiting: 'sct-cue-dot sct-cue-amber sct-cue-double',
  // 转场（取消中/恢复中/被中断）：实心 amber 小一档
  cancelling: 'sct-cue-dot sct-cue-amber sct-cue-sm',
  resuming: 'sct-cue-dot sct-cue-amber sct-cue-sm',
  interrupted: 'sct-cue-dot sct-cue-amber sct-cue-sm',
  // 已完成：muted 小一档（中性终态，弱化）
  completed: 'sct-cue-dot sct-cue-muted sct-cue-sm',
  // 就绪/在线
  connected: 'sct-cue-dot sct-cue-ok',
  // 错误族：实心 danger
  failed: 'sct-cue-dot sct-cue-danger',
  disconnected: 'sct-cue-dot sct-cue-danger',
  // 不可达：空心 + 斜杠（「断线」第二通道；闸1 M-1，最小 6px 保证斜杠可见）
  unreachable: 'sct-cue-dot sct-cue-danger sct-cue-hollow sct-cue-slash',
  // 已取消：空心 muted
  cancelled: 'sct-cue-dot sct-cue-muted sct-cue-hollow',
  // 以下四态**无点**（空串＝不渲染点元素；CSS 亦要求 `.sct-cue-dot` 才显示）
  skipped: '',
  pending: '',
  disabled: '',
  unavailable: '',
}; /**
 * 会话 → agent 地址 `name@node:team`。
 *
 * 只认当前节点的 roster，且成员必须显式 `role: 'member'`、带 session_id / name /
 * team_id；temporary / 旧 gateway 缺字段一律不显示第二行。
 */
export function sessionAgentAddresses(rosters: readonly NodeRoster[]): ReadonlyMap<string, string> {
  const addresses = new Map<string, string>();
  for (const roster of rosters) {
    if (!roster.node.current || !roster.node.name) continue;
    for (const entry of roster.rosters) {
      const teamId = entry.team.team_id;
      if (!teamId) continue;
      for (const member of entry.members) {
        if (member.role !== 'member') continue;
        if (!member.session_id || !member.name) continue;
        addresses.set(member.session_id, `${member.name}@${roster.node.name}:${teamId}`);
      }
    }
  }
  return addresses;
}

/**
 * 会话 → 「所属 agent 已停用」。
 *
 * 为什么按 roster 反查：`SessionInfo` 不带 agent 归属，只有 `teams.get` 的成员行握着
 * `session_id`。反查口径与 `sessionAgentAddresses` 一致（只认当前节点），并且
 * **反查不到就不标**——会话可能在别的节点、可能被 roster 窗口截断、旧 gateway 也可能
 * 没有这条记录，漏标只是少一个徽标，误标却会让人以为自己的会话要没了。
 *
 * 会话本身永不隐藏（0.51 裁决）：agent 没了但历史还在，隐藏等于把找回入口弄丢。
 */

/**
 * 卡片上的紧凑相对时间：只到「N 分钟前 / N 小时前 / N 天前 / 刚刚」。
 *
 * 复用 format.ts 的 `relativeTime`（纯函数）再走 `t()`；只把「N 小时 M 分」收成
 * 「N 小时」—— 卡片右上角一个 token 的位置，放不下两个数字。
 */
function compactRelative(ts: number | undefined): string | null {
  const rel = relativeTime(ts);
  if (rel === null) return null;
  if (rel.key === 'time.hoursMinutesAgo') return t('time.hoursAgo', { count: rel.params.count });
  return t(rel.key, 'params' in rel ? rel.params : undefined);
}

export function SessionList({
  sessions,
  hiddenCount,
  listReset,
  selectedId,
  draftActive,
  pendingBySession,
  // inflightBySession 仍留在 props 类型里（会话排序用它，调用方照传），
  // 但卡片上的「运行中」徽标已删，所以这里不再解构它。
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
  mobile = false,
  searchSignal = 0,
  onRefresh,
}: {
  sessions: readonly SessionInfo[];
  hiddenCount: number;
  /** 入场判定 reset 身份（epoch:渲染窗口:查询）：重连 / 显示更多 / 搜索换屏
   *  都重认「首屏」，只有之后 live 追加的会话才播入场（防整屏闪）。 */
  listReset: string;
  selectedId: string | null;
  draftActive: boolean;
  /** 每个会话的待处理权限/提问数量；其他会话只显示徽标，不渲染卡片。 */
  pendingBySession?: ReadonlyMap<string, number>;
  /**
   * 0.56：`session_id -> 'running' | 'queued'`，**权威**在飞状态
   * （`health.get.runtime.scheduler`，见 `state/sessions.ts#inflightFromScheduler`）。
   * 只用它画「运行中」标记；**不**参与排序 —— 排序由 `useStableSessionOrder` 冻结，
   * 否则 run 起止会让卡片换位（跳动）。
   */
  inflightBySession?: ReadonlyMap<string, 'running' | 'queued'>;
  /** 当前会话待回答的 ask 条数（会话分区「待批」按钮的计数）。 */
  pendingAskCount?: number;
  /** 打开待批汇集页（带当前会话作为默认展开项）。 */
  onOpenPending?: () => void;
  /** session_id → `name@node:team`；只包含显式 member 的当前节点 roster。 */
  agentAddresses?: ReadonlyMap<string, string>;
  /** agent id -> { node, team? }：第二行给「地址」而不是  占位（0.52）。 */
  agentAddressesById?: ReadonlyMap<string, { node: string; team?: string }>;
  /**
   * session_id → 树深度（depth-color D1：roster 反查档）。主路径是 session.agent.depth
   * （服务端绑定）；老 gateway 无 agent 字段时回落到这里。都没有 ⇒ 不着色（accent-ink）。
   */
  agentDepths?: ReadonlyMap<string, number>;
  /**
   * session_id → 成员角色（q-member-depth D-3：roster 反查档）。主路径是
   * session.agent.role（服务端绑定）；老 gateway 缺省时回落到这里。
   * temporary ⇒ 地址子标题 data-role + 60% opacity；都没有 ⇒ 不加（零回归）。
   */
  agentRoles?: ReadonlyMap<string, 'member' | 'temporary'>;
  /**
   * session_id → `名字@primary`：非 team 成员（临时成员 / 未加入 Team / 不在本 team 的
   * agent）的 primary body 会话。只在拿不到节点地址时顶上，团队成员一个都没有。
   */
  agentLabels?: ReadonlyMap<string, string>;
  /** 已退役 body 的会话：'名字（旧身体）'，灰色（0.52）。 */
  agentRetiredLabels?: ReadonlyMap<string, string>;
  /**
   * R-26（q-node-fault-domain）：会话 → 所属 node 的故障提示（消费侧门控后）。
   * 仅故障 node 上的会话有条目（每卡恰 1 条 inline 提示）；其它 node / 无快照 /
   * 四非故障态 ⇒ 无条目。恢复（事件或快照对账）⇒ 条目消失，提示自动撤下。
   */
  nodeFaultBySession?: ReadonlyMap<string, NodeFaultHint>;
  /**
   * 0.27 默认会话入口（`main` 的 primary body）：只在它还没出现在列表行里时补一行，
   * 让空态也有明确的“默认会话”可点。`bodyCount` 用于提示同 agent 还有别的 body。
   */
  defaultSession?: { sessionId: string; label: string; bodyCount: number };
  /** 0.27：属于某 agent primary body 的会话（`bodies[].primary`）；缺省不显示徽标。 */
  primarySessionIds?: ReadonlySet<string>;
  query: string;
  onQueryChange: (value: string) => void;
  /** 服务端搜索命中的片段；query 非空时优先展示。 */
  searchSnippets?: ReadonlyMap<string, string>;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  hasToken: boolean;
  onSelect: (sessionId: string) => void;
  onNew: () => void;
  onRename: (sessionId: string, title: string) => Promise<boolean>;
  onDelete: (session: SessionInfo) => void;
  /** ⋯/长按菜单第 2 项「引用此会话」（cross-platform-parity A）：与桌面拖拽同一
   *  useChatSubmit.addSessionRef 包装（去重静默 / cap 8 toast 均既有语义）。 */
  onAddSessionRef: (chip: SessionRefChip) => boolean;
  onViewRuns: (sessionId: string) => void;
  /** ⋯ 菜单第 3 项「查看信息」（q-session-detail-card D1）：整页详情，只读。 */
  onViewInfo: (session: SessionInfo) => void;
  onShowMore: () => void;
  compact: boolean;
  onCloseDrawer: () => void;
  onOpenConnection: () => void;
  /** 断线时禁用重命名/删除，保留只读动作。 */
  writesDisabled: boolean;
  /** 命令面板触发当前会话行内重命名；每次递增。 */
  renameSignal: number;
  /** ≤680 移动卡片列整页（q-mobile-ui-restructure M4）：搜索面/下拉刷新/卡片密度。 */
  mobile?: boolean;
  /** 移动顶栏搜索钮 nonce → 开会话 scoped 过滤面（renameSignal 同族）。 */
  searchSignal?: number;
  /** 下拉刷新真重拉（retryLoad=loadSessions force）；缺省不启用下拉。 */
  onRefresh?: () => void;
}) {
  useLocale();
  const toast = useToast();
  // 树深度配色（depth-color）：configStore 快照驱动，保存即生效；enabled=false /
  // depth 缺省 ⇒ hueOf 返回 undefined ⇒ 不加变量，CSS 回落 accent-ink（零回归）。
  const { hueOf } = useDepthColor();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [renameError, setRenameError] = useState<string | null>(null);
  const committing = useRef(false);
  const renameRef = useRef<HTMLInputElement | null>(null);
  // 搜索中不插入默认会话行，避免“无匹配”被一条非搜索结果掩盖；
  // 是否已在列表里出现由调用方判断（它拿得到完整列表，这里只有窗口化的行）。
  const showDefault = defaultSession !== undefined && !query.trim();

  // M4 移动搜索面：顶栏搜索钮 nonce → 开过滤面 + focus（复用既有 controls SearchInput）。
  // searchOpen 初值随 query：带活跃过滤返回根页时过滤面可见（防隐形过滤）。
  const [searchOpen, setSearchOpen] = useState(mobile && query.trim() !== '');
  const searchRef = useRef<HTMLInputElement | null>(null);
  // ref 初值=当前 signal：remount 不自动开面（仅后续 nonce 递增触发）。
  const lastSearchSignal = useRef(searchSignal);
  useEffect(() => {
    if (!mobile || searchSignal === lastSearchSignal.current) return;
    lastSearchSignal.current = searchSignal;
    setSearchOpen(true);
  }, [mobile, searchSignal]);
  useEffect(() => {
    if (mobile && searchOpen) searchRef.current?.focus();
  }, [mobile, searchOpen]);
  const closeSearch = () => {
    onQueryChange('');
    setSearchOpen(false);
  };

  // M4 下拉刷新（D-U4）：接管移动滚动区，真重拉走 onRefresh（retryLoad force）。
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pull = usePullToRefresh(
    scrollRef,
    onRefresh ?? (() => {}),
    mobile && onRefresh !== undefined,
  );

  // M5 长按上下文菜单（D-U5）：移动长按卡片 → 受控 open 对应卡 ActionMenu（items≡⋯ 集）。
  // 单 hook + pressedSession ref 认卡（map 内不另调 hook）；桌面 mouse 不触发（hover ⋯ 保留）。
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null);
  const pressedSession = useRef<string | null>(null);
  const longPress = useLongPress(() => {
    if (pressedSession.current !== null) setMenuOpenId(pressedSession.current);
  }, mobile);

  // M6 未连中央提示（移动根页 additive 空态；已配已连永不见）。
  const promptVisible = useConnectPromptVisible();

  // 入场判定（motion.css 契约 ①）：首屏整批 = 历史不播，之后 live 追加的会话才挂
  // `.motion-appear`。reset 身份含渲染窗口与查询：showMore 翻出的历史页、搜索换屏
  // 都重认首屏；排序 / 置顶重排不改 key，天然不重播（useStableSessionOrder 冻结位置）。
  const isEntering = useEnteringItemKeys(sessions, (session) => session.session_id, listReset);

  // 未读数（用户反馈：会话列表无未读数）：本浏览器已读基线 → message_count 超出部分。
  // 语义边界见 session-unread.ts：只对本浏览器成立；首次见到的会话把当前条数记为
  // 基线（历史消息不算未读）；正在看的会话（active）恒 0 并随刷新持续推到当前条数。
  const [seen, setSeen] = useState(loadSessionSeen);
  useEffect(() => {
    setSeen((prev) => {
      const firstSight = sessions
        .filter((session) => !(session.session_id in prev))
        .map((session) => ({ sessionId: session.session_id, messageCount: session.message_count }));
      const active = sessions.find((session) => session.session_id === selectedId);
      const entries =
        active === undefined
          ? firstSight
          : [...firstSight, { sessionId: active.session_id, messageCount: active.message_count }];
      return entries.length === 0 ? prev : markSessionsSeen(prev, entries);
    });
  }, [sessions, selectedId]);

  useEffect(() => {
    if (!editingId) return;
    renameRef.current?.focus();
    renameRef.current?.select();
  }, [editingId]);

  const startRename = (session: SessionInfo) => {
    setEditingId(session.session_id);
    setDraft(sessionTitle(session));
    setRenameError(null);
  };

  // 命令面板 → 行内重命名；只在 signal 变化时触发，轮询刷新不会重开编辑器。
  const lastRenameSignal = useRef(0);
  useEffect(() => {
    if (renameSignal === lastRenameSignal.current) return;
    lastRenameSignal.current = renameSignal;
    if (writesDisabled || !selectedId) return;
    const target = sessions.find((session) => session.session_id === selectedId);
    if (!target) return;
    setEditingId(target.session_id);
    setDraft(sessionTitle(target));
    setRenameError(null);
  }, [renameSignal, sessions, selectedId, writesDisabled]);

  const cancelRename = () => {
    setEditingId(null);
    setDraft('');
    setRenameError(null);
  };

  const commitRename = async (sessionId: string) => {
    if (committing.current) return;
    const title = normalizeSessionTitle(draft);
    if (!title) {
      setRenameError(t('chat.sessionList.renameEmpty'));
      return;
    }
    committing.current = true;
    const ok = await onRename(sessionId, title);
    committing.current = false;
    if (ok) cancelRename();
    else setRenameError(t('chat.sessionList.renameFailed'));
  };

  const copyId = (sessionId: string) => {
    if (!navigator.clipboard?.writeText) {
      toast.error(t('common.clipboardUnsupported'));
      return;
    }
    void navigator.clipboard
      .writeText(sessionId)
      .then(() => toast.success(t('chat.session.copiedId')))
      .catch((error: unknown) =>
        toast.error(error instanceof Error ? error.message : String(error)),
      );
  };

  return (
    <SidebarShell
      as="div"
      title={t('chat.sessionList.title')}
      {...(mobile ? { className: 'mobile-page', scrollRef } : {})}
      actions={
        <>
          {pendingAskCount !== undefined && pendingAskCount > 0 && onOpenPending !== undefined && (
            <Button
              type="button"
              size="small"
              onClick={onOpenPending}
              aria-label={t('pending.entry.label', { count: pendingAskCount })}
            >
              {t('pending.entry')}
              <CountBadge count={pendingAskCount} />
            </Button>
          )}
          <Button type="button" size="small" variant="primary" onClick={onNew}>
            {t('chat.sessionList.new')}
          </Button>
          {compact && !mobile && (
            <IconButton label={t('nav.closeSessions')} onClick={onCloseDrawer}>
              ×
            </IconButton>
          )}
        </>
      }
      controls={
        mobile ? (
          searchOpen ? (
            <div className="flex items-center gap-2">
              <SearchInput
                ref={searchRef}
                value={query}
                onChange={onQueryChange}
                placeholder={t('chat.sessionList.search')}
                ariaLabel={t('chat.sessionList.search')}
              />
              <IconButton label={t('mobile.search.close')} onClick={closeSearch}>
                ×
              </IconButton>
            </div>
          ) : null
        ) : (
          <SearchInput
            value={query}
            onChange={onQueryChange}
            placeholder={t('chat.sessionList.search')}
            ariaLabel={t('chat.sessionList.search')}
          />
        )
      }
    >
      {mobile && <PullToRefreshIndicator state={pull} />}
      {mobile && promptVisible ? (
        <ConnectPrompt onOpen={onOpenConnection} />
      ) : (
        <>
          {error && sessions.length > 0 && (
            <StaleNotice message={t('common.staleData', { detail: error })} onRetry={onRetry} />
          )}
          {error && sessions.length === 0 ? (
            <ErrorState message={error} onRetry={onRetry} />
          ) : !hasToken ? (
            <EmptyState
              title={t('chat.sessionList.noConnection')}
              action={
                <Button type="button" onClick={onOpenConnection}>
                  {t('common.configureConnection')}
                </Button>
              }
            />
          ) : loading && sessions.length === 0 ? (
            <LoadingState label={t('chat.sessionList.loading')} />
          ) : sessions.length === 0 && !showDefault ? (
            query.trim() ? (
              <EmptyState
                title={t('chat.sessionList.noMatch', { query: query.trim() })}
                action={
                  <Button type="button" onClick={() => onQueryChange('')}>
                    {t('common.clearSearch')}
                  </Button>
                }
              />
            ) : (
              <EmptyState
                title={t('chat.sessionList.empty')}
                action={
                  <Button type="button" variant="primary" onClick={onNew}>
                    {t('common.newSession')}
                  </Button>
                }
              />
            )
          ) : (
            <>
              {showDefault && defaultSession && (
                <div
                  className={`session-row default ${
                    defaultSession.sessionId === selectedId ? 'active' : ''
                  }`.trim()}
                >
                  <button
                    type="button"
                    className="session-main"
                    aria-current={defaultSession.sessionId === selectedId ? 'true' : undefined}
                    onClick={() => onSelect(defaultSession.sessionId)}
                  >
                    <span className="session-title">
                      <span className="session-title-text">{defaultSession.label}</span>
                    </span>
                    <span className="session-agent">
                      {defaultSession.bodyCount > 1
                        ? t('team.member.liveBodies', { count: defaultSession.bodyCount })
                        : t('team.member.currentBody')}
                    </span>
                  </button>
                </div>
              )}
              {draftActive && (
                <div className="session-row draft active motion-appear">
                  <div className="session-main">
                    <span className="session-title">{t('chat.draft.title')}</span>
                    <span className="session-preview">{t('chat.draft.meta')}</span>
                  </div>
                </div>
              )}
              {groupSessionsByDay(sessions).map((group) => (
                <Fragment key={group.key || 'unknown'}>
                  {group.label && <div className="sidebar-group-label">{group.label}</div>}
                  {group.sessions.map((session) => {
                    const active = session.session_id === selectedId;
                    const editing = editingId === session.session_id;
                    const title = sessionTitle(session);
                    const pendingCount = pendingBySession?.get(session.session_id) ?? 0;
                    // R-26：该会话所属 node 的故障提示（ChatView 按 roster 节点归属派生）。
                    const nodeFault = nodeFaultBySession?.get(session.session_id);
                    const agentAddress = agentAddresses?.get(session.session_id);
                    // 四级第二行（0.52）：
                    // 1) 节点地址（只有 roster 有 `node:team`，团队成员的显示一个字都不变）；
                    // 2) **会话自带归属**（`session.agent`，additive）：现役 ⇒ `名字@primary` 主题色，
                    //    已退役 body ⇒ 同样文本、灰色（颜色承载状态，不另造一套读法）。
                    //    这是唯一不依赖反查的一档 ——
                    //    rotate 之前的旧身体会话、跨节点会话、agent 已从 roster 消失的会话都靠它；
                    // 3) 老 gateway 没下发归属 ⇒ 回落到 roster 反查（`agentLabels` / `agentRetiredLabels`）；
                    // 4) 都查不到 ⇒ 原来的 primary 徽标。
                    const ownAgent = session.agent;
                    const ownAgentName = ownAgent?.name?.trim();
                    const agentLabel =
                      agentAddress || ownAgentName
                        ? undefined
                        : agentLabels?.get(session.session_id);
                    // 地址栏：能查到节点就写 `节点:team`，查不到团队就是 `节点:primary`，
                    // 连节点都不知道才退回裸 `primary`（用户 2026-11-13：旧 body 显示
                    // `main@primary` 是错的，应该是 `main@Soulkiller:vessel`）。
                    const ownAgentAddress =
                      ownAgent === undefined ? undefined : agentAddressesById?.get(ownAgent.id);
                    const ownAgentScope =
                      ownAgentAddress === undefined
                        ? t('team.member.primaryBadge')
                        : `${ownAgentAddress.node}:${ownAgentAddress.team ?? t('team.member.primaryBadge')}`;
                    const ownAgentTitle =
                      agentAddress || ownAgentName === undefined
                        ? undefined
                        : `${ownAgentName}@${ownAgentScope}`;
                    const ownAgentLive = ownAgent?.primary === true;
                    const agentRetiredLabel =
                      agentAddress || ownAgentTitle || agentLabel
                        ? undefined
                        : agentRetiredLabels?.get(session.session_id);
                    const agentPrimaryBadge =
                      !agentAddress &&
                      !ownAgentTitle &&
                      !agentLabel &&
                      !agentRetiredLabel &&
                      primarySessionIds?.has(session.session_id) === true;
                    // 树深度着色（depth-color D1/D3/D5）：主路径 session.agent.depth，
                    // 回落 roster 反查；仅三个**现役地址档** span 消费（退役/徽标灰档不加
                    // 变量——状态语义优先）。hueOf 在 enabled=false / depth 缺省时返回
                    // undefined ⇒ 无 data-depth / --depth-h ⇒ CSS 保持 accent-ink。
                    const depth = session.agent?.depth ?? agentDepths?.get(session.session_id);
                    const depthHue = hueOf(depth);
                    const depthProps =
                      depthHue === undefined
                        ? {}
                        : {
                            'data-depth': depth,
                            style: { '--depth-h': String(depthHue) } as CSSProperties,
                          };
                    // 深度缩进（q-member-depth D-2/D-7）：会话行按 depth 缩进，cap 4 防深层
                    // 挤压；保留日分组 / 搜索平铺（不做树重排）。与 hue 开关独立：depth 有值
                    // 即缩进（depth-color enabled 只管色相）。缺省 / 0 ⇒ 不缩进（零回归）。
                    const depthIndent =
                      depth !== undefined && depth > 0
                        ? ({
                            paddingLeft: `calc(min(${depth}, 4) * var(--session-depth-step))`,
                          } as CSSProperties)
                        : undefined;
                    // 临时成员 opacity（q-member-depth D-3）：主路径 session.agent.role，
                    // 回落 roster 反查；只 temporary 加 data-role（member 是默认档不加属性）。
                    // 与 depth hue 正交：同一 span 两属性，前端不重算 parent 链。
                    const agentRole = session.agent?.role ?? agentRoles?.get(session.session_id);
                    const roleProps = agentRole === 'temporary' ? { 'data-role': 'temporary' } : {};
                    // 最小 agent cue（q-session-card-preview S5 · 用户裁 Q4/Q6-Q10）：
                    // 身份**单源** —— 复用上面四级第二行已派生的同一批事实（session.agent
                    // 主路径 + roster 反查回落），不新增第二套反查 / 副本；首字母复用生产
                    // avatarMonogram（无第二份规则），色相 / temporary 复用 depthProps /
                    // roleProps（hueOf 单源）。cross-platform-parity B：三端同画（原
                    // mobile 门已解除），规格同移动 FINAL，零新断点 / 零新色值。
                    const cueName =
                      ownAgentName ||
                      agentAddress?.split('@')[0]?.trim() ||
                      agentLabel?.split('@')[0]?.trim() ||
                      agentRetiredLabel?.split('@')[0]?.trim();
                    // 无 name 退 id；都没有 ⇒ null ⇒ 不画 cue（E-G15 / D12）。
                    const cueMonogram = avatarMonogram(cueName, ownAgent?.id);
                    // 现役 / 退役与第二行同一口径：地址档与 roster 现役档 ⇒ 现役；
                    // body_history 反查档 ⇒ 退役；只剩 session.agent ⇒ 按 primary 判。
                    const cueLive =
                      agentAddress !== undefined || agentLabel !== undefined
                        ? true
                        : agentRetiredLabel === undefined && ownAgentLive;
                    const snippet = query.trim()
                      ? searchSnippets?.get(session.session_id)
                      : undefined;
                    const preview =
                      snippet ??
                      (session.preview && session.preview !== session.title ? session.preview : '');
                    // 列表卡只有一行副行：原始 markdown 记号与 federation 信封头在这里
                    // 纯文本化（用户反馈：预览泄漏原始 markdown 与 federation 信封）。
                    const previewText = sessionPreviewText(preview);
                    // 最后一条消息的时刻；旧数据无 timestamp 时退会话 updated_at。
                    const lastAt = session.last_message?.at ?? session.updated_at;
                    const timeText = compactRelative(lastAt);
                    // 未读数：active 行恒 0（正在看），其余 = message_count − 本地已读基线。
                    const unread = active
                      ? 0
                      : unreadCountOf(seen, session.session_id, session.message_count);
                    // session-card-title S5 指示 1：卡标题 = agent 名＋@team（会话名转非展示）。
                    // 名复用 cueName（四级派生单源，不新增反查）；无 agent ⇒ 兜底 sessionTitle
                    // （无 @ 段、无 cue，与现态逐字一致）。退役名灰档（is-retired）。
                    const cardName = cueName ?? title;
                    const cardRetired = cueMonogram !== null && !cueLive;
                    // @team：地址档取 `name@node:team` 的 team；session.agent 档按 id 查地址
                    // （team 缺 ⇒ @primary 复用既有键；节点未知 ⇒ 不画 @）；roster `名字@primary`
                    // 档（含退役）取 primary。全部复用上方既有派生，零新反查。
                    const cardTeam = agentAddress
                      ? agentAddress.split('@')[1]?.split(':').pop()
                      : ownAgentName !== undefined
                        ? ownAgentAddress === undefined
                          ? undefined
                          : (ownAgentAddress.team ?? t('team.member.primaryBadge'))
                        : (agentLabel ?? agentRetiredLabel)?.split('@')[1];
                    // 指示 2 案 2：状态环 class（退役不叠环）＋状态文本通道（cue aria-label，
                    // 不丢原 StatusGlyph 可及语义）。
                    const ringClass = cueLive
                      ? SESSION_STATUS_DOT_CLASS[normalizeStatus(session.status)]
                      : '';
                    // S5 搜索命中提示：query 命中会话名而卡面显 agent 名 ⇒ 副行临时改显
                    // 会话名＋mark（清 query 恢复 last_message）；搜索逻辑本身零改。
                    const trimmedQuery = query.trim();
                    const titleHitIndex = trimmedQuery
                      ? title.toLowerCase().indexOf(trimmedQuery.toLowerCase())
                      : -1;
                    // preview 只进 title tooltip，不再占一行布局。manual 时尾部追加既有
                    // named 文案（零新键）——「已命名」ICON 退出卡面后的线索承载之一。
                    const titleTooltipBase = previewText ? `${title} — ${previewText}` : title;
                    const titleTooltip =
                      session.title_source === 'manual'
                        ? `${titleTooltipBase}｜${t('chat.sessionList.named')}`
                        : titleTooltipBase;
                    return (
                      // biome-ignore lint/a11y/noStaticElementInteractions: 拖拽会话卡到输入框是鼠标便捷入口（点击选中仍在内部 button 上，键盘流不变）
                      <div
                        className={`session-row group ${active ? 'active' : ''} ${
                          isEntering(session.session_id) ? 'motion-appear' : ''
                        }`.trim()}
                        key={session.session_id}
                        style={depthIndent}
                        onPointerDown={(event) => {
                          pressedSession.current = session.session_id;
                          longPress.onPointerDown(event);
                        }}
                        onPointerMove={longPress.onPointerMove}
                        onPointerUp={longPress.onPointerUp}
                        onPointerCancel={longPress.onPointerCancel}
                        onClickCapture={longPress.onClickCapture}
                        // 会话卡可拖拽到输入框成为引用 chip（session-ref.ts）。重命名编辑中
                        // 禁用拖拽：那时拖的是选中文本，不是会话。点击选中行为不变。
                        draggable={!editing}
                        onDragStart={(event) => {
                          const payload = sessionRefPayloadOf(
                            session,
                            agentAddressesById,
                            agentAddresses,
                          );
                          event.dataTransfer.setData(SESSION_REF_MIME, JSON.stringify(payload));
                          // 纯文本回落：拖到外部编辑器时至少留下可读的会话地址。
                          const address = sessionRefAddressOf(payload);
                          event.dataTransfer.setData(
                            'text/plain',
                            address !== undefined ? `${payload.title} (${address})` : payload.title,
                          );
                          event.dataTransfer.effectAllowed = 'copy';
                        }}
                      >
                        {editing ? (
                          <div className="session-rename">
                            <Input
                              ref={renameRef}
                              value={draft}
                              aria-label={t('chat.sessionList.idLabel')}
                              onFocus={(event) => event.currentTarget.select()}
                              onChange={(event) => {
                                setDraft(event.target.value);
                                setRenameError(null);
                              }}
                              onKeyDown={(event) => {
                                if (event.key === 'Enter') {
                                  event.preventDefault();
                                  void commitRename(session.session_id);
                                } else if (event.key === 'Escape') {
                                  event.preventDefault();
                                  cancelRename();
                                }
                              }}
                              onBlur={() => void commitRename(session.session_id)}
                            />
                            {renameError && (
                              <span className="text-xs text-danger leading-snug" role="alert">
                                {renameError}
                              </span>
                            )}
                          </div>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="session-main"
                              aria-current={active ? 'true' : undefined}
                              onClick={() => onSelect(session.session_id)}
                            >
                              <span className="session-title">
                                {/* 最小 agent cue＋状态环（session-card-title S5 指示 2 案 2）：
                                    StatusGlyph 退出卡标题行（双圆噪声消解），状态由环表达
                                    （环色＋环样式微差，非仅颜色，WCAG 1.4.1）。cue 改
                                    role=img aria-label=状态文案（agent 名）——原 StatusGlyph
                                    可及语义不丢；退役空心不叠环（aria-hidden，状态留 tooltip）。
                                    depth 色相 / temporary .6 三通道保留（hueOf 单源）。 */}
                                {cueMonogram !== null && (
                                  <span
                                    className={
                                      cueLive
                                        ? `session-agent-cue ${ringClass}`.trim()
                                        : 'session-agent-cue retired'
                                    }
                                    {...(cueLive
                                      ? {
                                          role: 'img',
                                          'aria-label': `${statusLabel(session.status)}（${cueName}）`,
                                          ...depthProps,
                                          ...roleProps,
                                        }
                                      : { 'aria-hidden': true })}
                                  >
                                    {cueMonogram}
                                  </span>
                                )}
                                {/* 卡标题 = agent 名（--ink）＋@team（--muted 更小，4ch 地板）。
                                    会话名转非展示：tooltip（会话名—preview＋manual named 文案）
                                    ＋「查看信息」页 h1＋标题来源行承载。无 agent 兜底 = 会话名。 */}
                                <Tooltip label={titleTooltip}>
                                  <span
                                    className={cardRetired ? 'sct-name is-retired' : 'sct-name'}
                                  >
                                    {cardName}
                                  </span>
                                </Tooltip>
                                {cardTeam !== undefined && cardTeam !== '' && (
                                  <span className="sct-team">
                                    <span className="sct-at">@</span>
                                    <span className="sct-team-text">{cardTeam}</span>
                                  </span>
                                )}
                                {/* a11y：agent 名并入卡片可及名（sr-only 既有工具类，零新 token；
                                    与 cue / 地址档同一显示名派生，单源）。 */}
                                {cueName && <span className="sr-only">{cueName}</span>}
                                {/* S5：「已命名」ICON 退出卡面（title_source=manual 线索迁移至
                                    tooltip 尾部 named 文案＋信息页「标题来源」行）。 */}
                                {/* 0.55.1：删掉「运行中」文字徽标（用户判定为多余设计）。
                                位置本身已经表达这件事（开始时顶到最前），而 run 结束后卡片留在原位、
                                徽标消失反而会让人以为「刚结束的那个还在跑」。要信息就去看会话里的运行态。 */}
                                {pendingCount > 0 && (
                                  <Tooltip
                                    label={t('chat.session.pending', { count: pendingCount })}
                                  >
                                    <span className="session-pending-badge">
                                      <span aria-hidden="true">{pendingCount}</span>
                                      <span className="sr-only">
                                        {t('chat.session.pending', { count: pendingCount })}
                                      </span>
                                    </span>
                                  </Tooltip>
                                )}
                                {/* 右上角：最后一条消息的相对时间 + 未读数（用户反馈：会话列表
                                    无时间戳与未读数）。时间不抢标题：--muted、tabular-nums、
                                    flex-none，靠 margin-left:auto 贴右缘；未读徽标在它右侧。 */}
                                {timeText !== null && (
                                  <time
                                    className="session-time"
                                    dateTime={new Date(lastAt).toISOString()}
                                  >
                                    {timeText}
                                  </time>
                                )}
                                {unread > 0 && (
                                  <span className="session-unread-badge">
                                    <span aria-hidden="true">{unread > 99 ? '99+' : unread}</span>
                                    <span className="sr-only">
                                      {t('chat.session.unread', { count: unread })}
                                    </span>
                                  </span>
                                )}
                              </span>
                              {/* 副行（Q1=(a) 后端派生 last_message，契约 5db14d4d）：
                                  normal 行第二行 = 最新对话消息 preview。复用既有
                                  .session-preview（--size-md 12.5 + --muted，base 给
                                  line-height 1.45 / nowrap / ellipsis ⇒ 零新 CSS 值）。纯文本、
                                  无 role 前缀/图标、无「最新/最后一条」文案、不做 UI 侧与标题
                                  去重（「非首轮」语义由后端保证）；truncated 由 CSS 省略号承载。
                                  整字段缺省 ⇒ 无副行（D4 不塌行、标题居中）。
                                  cross-platform-parity B②（A 案）：去 mobile 门，桌面第二行
                                  由 agent 地址替换为 last_message（地址两档 CSS 隐藏，完整
                                  地址在既有「查看信息」页承载）；draft / 默认会话行不变。 */}
                              {/* S5 搜索命中提示：query 命中会话名而卡面显 agent 名 ⇒ 副行
                                  临时改显会话名＋mark（复用 .session-preview mark 既有样式，
                                  零新组件/零新键）；清 query 恢复 last_message。 */}
                              {titleHitIndex >= 0 ? (
                                <span className="session-preview" data-hit="title">
                                  {title.slice(0, titleHitIndex)}
                                  <mark>
                                    {title.slice(
                                      titleHitIndex,
                                      titleHitIndex + trimmedQuery.length,
                                    )}
                                  </mark>
                                  {title.slice(titleHitIndex + trimmedQuery.length)}
                                </span>
                              ) : (
                                session.last_message && (
                                  <span className="session-preview">
                                    {sessionPreviewText(session.last_message.text)}
                                  </span>
                                )
                              )}
                              {agentAddress && (
                                <span
                                  className="session-agent session-agent-address"
                                  {...depthProps}
                                  {...roleProps}
                                >
                                  {agentAddress}
                                </span>
                              )}
                              {ownAgentTitle && (
                                <span
                                  className={
                                    ownAgentLive
                                      ? 'session-agent session-agent-address'
                                      : 'session-agent session-agent-primary'
                                  }
                                  {...(ownAgentLive ? { ...depthProps, ...roleProps } : {})}
                                >
                                  {ownAgentTitle}
                                </span>
                              )}
                              {agentLabel && (
                                // 非 team 成员（临时成员 / 未加入 Team / 不在本 team 的 agent）：
                                // 拿不到节点地址，但用户得看得出卡片是谁的 —— primary 一词仍复用
                                // t('team.member.primaryBadge')，不新增 i18n key。
                                // 现役 ⇒ 主题色（与节点地址同一抹），表达「还活着、可派活」。
                                <span
                                  className="session-agent session-agent-address"
                                  {...depthProps}
                                  {...roleProps}
                                >
                                  {agentLabel}
                                </span>
                              )}
                              {agentRetiredLabel && (
                                // 已退役 body 的会话：rotate 之前的旧身体。灰色，与 primary 徽标同档 ——
                                // 它只说明「这具身体当时是谁」，不再代表一个能派活的对象。
                                <span className="session-agent session-agent-primary">
                                  {agentRetiredLabel}
                                </span>
                              )}
                              {agentPrimaryBadge && (
                                <span className="session-agent session-agent-primary">
                                  {t('team.member.primaryBadge')}
                                </span>
                              )}
                              {/* R-26 node 故障提示（layer3）：仅故障 node 的会话卡出 1 条，
                                  复用 .session-preview 副行排版＋.text-danger 既有语义色
                                  （零新 CSS/色值）；恢复后条目消失自动撤下。 */}
                              {nodeFault !== undefined && (
                                <span
                                  className="session-preview text-danger"
                                  data-testid={`session-node-fault:${session.session_id}`}
                                >
                                  {t('chat.sessionList.nodeFault', {
                                    node: nodeFault.name ?? nodeFault.nodeId ?? '',
                                  })}
                                </span>
                              )}
                            </button>
                            <ActionMenu
                              className="session-card-menu items-center pr-1 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:opacity-100"
                              label={t('chat.sessionList.actions', { title })}
                              {...(mobile
                                ? {
                                    open: menuOpenId === session.session_id,
                                    onOpenChange: (value: boolean) =>
                                      setMenuOpenId(value ? session.session_id : null),
                                  }
                                : {})}
                              items={[
                                {
                                  id: 'rename',
                                  label: t('chat.sessionList.rename'),
                                  disabled: writesDisabled,
                                  onSelect: () => startRename(session),
                                },
                                {
                                  // 引用此会话（cross-platform-parity A · 菜单第 2 项，
                                  // rename 后 copyId 前）：桌面 ⋯ 与移动长按同一份 items
                                  // （零分叉）。payload 派生与拖拽 onDragStart 同一函数；
                                  // 只写 draft store 不插正文锚（移动列表页 composer 未
                                  // 挂载，chip 走既有 ComposerAttachments 回落渲染）。
                                  id: 'reference',
                                  label: t('chat.sessionList.reference'),
                                  onSelect: () => {
                                    onAddSessionRef(
                                      sessionRefPayloadOf(
                                        session,
                                        agentAddressesById,
                                        agentAddresses,
                                      ),
                                    );
                                  },
                                },
                                {
                                  id: 'copy',
                                  label: t('chat.session.copyId'),
                                  onSelect: () => copyId(session.session_id),
                                },
                                {
                                  id: 'info',
                                  label: t('chat.sessionList.viewInfo'),
                                  onSelect: () => onViewInfo(session),
                                },
                                {
                                  id: 'runs',
                                  label: t('chat.sessionList.viewRuns'),
                                  onSelect: () => onViewRuns(session.session_id),
                                },
                                {
                                  id: 'delete',
                                  label: t('chat.sessionList.delete'),
                                  danger: true,
                                  disabled: writesDisabled,
                                  onSelect: () => onDelete(session),
                                },
                              ]}
                            />
                          </>
                        )}
                      </div>
                    );
                  })}
                </Fragment>
              ))}
              {hiddenCount > 0 && (
                <button type="button" className="load-more" onClick={onShowMore}>
                  {t('chat.sessionList.showMore', { count: hiddenCount })}
                </button>
              )}
            </>
          )}
        </>
      )}
    </SidebarShell>
  );
}
