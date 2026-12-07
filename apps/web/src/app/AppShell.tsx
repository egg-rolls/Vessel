import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MessageBar, type MessageBarAction, type MessageBarItem } from '../components/MessageBar';
import { PaletteEntitiesProvider } from '../components/PaletteEntities';
import { useToast, useToastFeed } from '../components/ToastProvider';
import {
  pendingBarSummary,
  pendingBarTarget,
  pendingPermissionsOutsideView,
} from '../domains/chat/pending-permissions';
import { useNodeNames } from '../domains/nodes/useNodeNames';
import { rosterAttributionIndex } from '../domains/pending/attribution';
import { useConnection } from '../gateway/ConnectionProvider';
import { useNodes } from '../gateway/NodeProvider';
import { hubBaseBlockReason } from '../gateway/platform/hub';
import { t, useLocale } from '../i18n';
import type { PaletteItem } from '../state/palette';
import { applyTheme, readStoredTheme, THEME_KEY } from '../state/theme';
import { resourceData } from '../state/useResource';
import { useAgentStore } from '../stores/agentStore';
import { chatDraftKey, useComposerDraftStore } from '../stores/composerDraftStore';
import { useUiStore } from '../stores/uiStore';
import { AppBar } from './AppBar';
import { BottomNav } from './BottomNav';
import { DomainNav } from './DomainNav';
import { defaultNavCollapsed, navModeForWidth } from './layout';
import { MobileAppBar } from './MobileAppBar';
import type { PrimaryDomain } from './nav';
import { routeBreadcrumb } from './nav';
import { readNavPreference, writeNavPreference } from './nav-preference';
import { buildPaletteItems } from './palette-items';
import {
  composerDraftNonEmpty,
  ROTATE_FOLLOW_IDLE,
  type RotateFollowCandidate,
  type RotateFollowState,
  rotateFollowCancel,
  rotateFollowStart,
  rotateFollowSwitch,
  rotateFollowTick,
  viewingRetiredSession,
} from './rotate-follow';
import { DEFAULT_ROUTE, formatRoute, type Route } from './router';
import { ShellOverlays } from './ShellOverlays';
import { ShellRouteView } from './ShellRouteView';
import { shellNoticeItems } from './shellNoticeItems';
import { isPaletteShortcut, isSettingsShortcut, isSlashPaletteShortcut } from './shortcuts';
import { useDrawerA11y } from './useDrawerA11y';
import { useHashRoute } from './useHashRoute';
import { useInstallChip } from './useInstallChip';
import { probeHubNavStatus } from './useNavStatus';
import { useOutdatedBuild } from './useOutdatedBuild';
import { paneCssVars, type SidePaneKey, usePaneResize } from './usePaneResize';
import { useRouteSubscription } from './useRouteSubscription';
import { useViewportWidth } from './useViewportWidth';

export function AppShell() {
  const locale = useLocale();
  const { route, navigate, replace } = useHashRoute();
  // 设置弹窗是路由驱动浮层：背景保留上一个页面（chat 不重挂载、不丢滚动）。
  const backgroundRoute = useRef<Route>(DEFAULT_ROUTE);
  if (route.domain !== 'settings') backgroundRoute.current = route;
  const viewRoute = route.domain === 'settings' ? backgroundRoute.current : route;
  // 路由级订阅：Chat 会话页只回放本会话，Team / Runs 只收失效信号（契约 §4.1）。
  useRouteSubscription(route);
  const toast = useToast();
  const toastFeed = useToastFeed();
  const outdated = useOutdatedBuild();
  const {
    connectionState,
    hasToken,
    eventStore,
    lastError,
    tokenError,
    reconnectAttempt,
    stale,
    permissions,
    asks,
    notices,
    epoch,
    retry,
    dismissError,
    sessionInvalid,
    relogin,
    canRelogin,
    rotateCandidate,
    lifecycle,
    dismissLifecycle,
  } = useConnection();

  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState('');
  // M4 搜索终态（lead 裁 M4 绑定，替换 F2 palette interim）：移动 chat/teams 根页搜索钮
  // → scoped 过滤面 nonce（会话/团队列既有 controls 过滤面）；mine 根页仍走全局 palette。
  const [mobileSearchSignal, setMobileSearchSignal] = useState(0);
  const [entityMap, setEntityMap] = useState<ReadonlyMap<string, readonly PaletteItem[]>>(
    new Map(),
  );
  const [helpOpen, setHelpOpen] = useState(false);
  const [chatSessionsOpen, setChatSessionsOpen] = useState(false);
  const [navPreference] = useState<boolean | null>(() => readNavPreference());
  const hasNavPreference = useRef(navPreference !== null);
  const [navCollapsed, setNavCollapsed] = useState(
    () => navPreference ?? defaultNavCollapsed(window.innerWidth),
  );
  const [navDrawerOpen, setNavDrawerOpen] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const [pendingAction, setPendingAction] = useState<PaletteItem | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  const firstRoute = useRef(true);
  const routeKey = formatRoute(route);
  const lastEventVersion = useRef(-1);

  // 当前会话的权限/提问在 ChatView 的 Composer 槽位处理；其他会话只保留顶部提示条。
  const modalOpen = Boolean(pendingAction || helpOpen || route.domain === 'settings');
  // 归属解析要 roster（历史脏数据的上溯兑底）：外壳拿一次，顶部条 / 待批页共用同一份
  // store（`useAgentStore`），不为这条提示多开一路 RPC。
  const rosterState = useAgentStore((state) => state.roster);
  const loadRoster = useAgentStore((state) => state.loadRoster);
  const { nodes, teamControl } = useNodes();
  // 节点展示名：路由播报与顶栏面包屑同口径（名字优先，拿不到退 nodeKey 原文）。
  const nodeNames = useNodeNames();
  const rosters = useMemo(() => resourceData(rosterState) ?? [], [rosterState]);
  const attribution = useMemo(() => rosterAttributionIndex(rosters), [rosters]);
  // roster 只在 idle 时补一次：各域视图（chat / teams / agents / runs）自己也会加载，
  // 外壳这一步只为「待批页 / 非 chat 页」兜住归属解析所需的名单。
  useEffect(() => {
    if (rosterState.status !== 'idle' || nodes.length === 0) return;
    void loadRoster(nodes, teamControl);
  }, [rosterState.status, nodes, teamControl, loadRoster]);
  const otherPending = useMemo(
    () => pendingPermissionsOutsideView(permissions, route),
    [permissions, route],
  );
  const otherAsks = useMemo(() => pendingPermissionsOutsideView(asks, route), [asks, route]);
  // 侧栏「消息」计数：permission + ask + 未读通知全算 —— 消息页是三者总汇集，badge 与页面内容一致。
  const navCounts = useMemo<Partial<Record<PrimaryDomain, number>>>(
    () => ({ pending: permissions.length + asks.length + notices.length }),
    [permissions, asks, notices],
  );
  // compact bar 只跳会话；应答仍在目标会话的 Composer 槽位完成。
  const openPendingSession = useCallback(
    (sessionId: string) => navigate({ domain: 'chat', sessionId }),
    [navigate],
  );
  // 成员 bridge 的请求跳待批页（它们在会话页有守卫，进不去）。
  const openPendingPage = useCallback(
    (sessionId?: string) =>
      navigate({ domain: 'pending', ...(sessionId !== undefined ? { sessionId } : {}) }),
    [navigate],
  );

  // q-rotate-auto-follow（D4）：倒计时 overlay 的**唯一所有者**。状态机/守卫判据全在
  // app/rotate-follow.ts 纯函数单源；这里只喂事实（路由 / 草稿单源读，不镜像）并执行
  // 出口动作（既有 navigate 路由；lastSession 由 useChatSessions 既有 effect 自动写）。
  const [rotateFollow, setRotateFollow] = useState<RotateFollowState>(ROTATE_FOLLOW_IDLE);
  // 定时器回调读最新值的 ref（state 仍是唯一事实源；ref 只为避免每秒重建 interval）。
  const rotateFollowRef = useRef(rotateFollow);
  rotateFollowRef.current = rotateFollow;
  const rotateRouteRef = useRef(route);
  rotateRouteRef.current = route;
  // 候选只消费一次（按对象身份）：候选时刻不在看旧会话 ⇒ 之后切回也不补弹（V7）。
  const consumedRotateCandidate = useRef<RotateFollowCandidate | null>(null);
  useEffect(() => {
    if (rotateCandidate === null || consumedRotateCandidate.current === rotateCandidate) return;
    consumedRotateCandidate.current = rotateCandidate;
    // 守卫②候选时刻：chat 且正在看旧会话才跟随；别页不候选、不弹条、不拽人。
    if (!viewingRetiredSession(route, rotateCandidate.oldSessionId)) return;
    // 守卫③候选时刻：草稿单源读；非空 ⇒ 手动形态（无倒计时自动动作）。
    const draft =
      useComposerDraftStore.getState().drafts[chatDraftKey(rotateCandidate.oldSessionId)];
    setRotateFollow(rotateFollowStart(rotateCandidate, Date.now(), composerDraftNonEmpty(draft)));
  }, [rotateCandidate, route]);
  const rotateFollowCounting = rotateFollow.phase === 'countdown' && !rotateFollow.manual;
  useEffect(() => {
    if (!rotateFollowCounting) return;
    // 单 setInterval（1s tick）：仅非 manual countdown 存活；收条/到点/dispose 即清。
    const timer = window.setInterval(() => {
      const current = rotateFollowRef.current;
      if (current.phase !== 'countdown' || current.manual) return;
      // 守卫②③到点各重核一次（倒计时期间用户可能切页/开始打字）；不满足静默收条。
      const draft =
        useComposerDraftStore.getState().drafts[chatDraftKey(current.candidate.oldSessionId)];
      const result = rotateFollowTick(current, {
        now: Date.now(),
        viewingOldSession: viewingRetiredSession(
          rotateRouteRef.current,
          current.candidate.oldSessionId,
        ),
        composerNonEmpty: composerDraftNonEmpty(draft),
      });
      if (result.effect === 'switch') {
        navigate({ domain: 'chat', sessionId: current.candidate.newSessionId });
      }
      if (result.state !== current) setRotateFollow(result.state);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [rotateFollowCounting, navigate]);
  const switchRotateFollow = useCallback(() => {
    const current = rotateFollowRef.current;
    if (current.phase !== 'countdown') return;
    const result = rotateFollowSwitch(current);
    if (result.effect === 'switch') {
      navigate({ domain: 'chat', sessionId: current.candidate.newSessionId });
    }
    setRotateFollow(result.state);
  }, [navigate]);
  const dismissRotateFollow = useCallback(() => {
    setRotateFollow((prev) => rotateFollowCancel(prev));
  }, []);

  // 0.37：外壳只把持久提示与 toast feed 组合成 items，渲染固定在 AppBar 中心。
  const shellItems = shellNoticeItems({
    lastError,
    tokenError,
    stale,
    connectionState,
    reconnectAttempt,
    sessionInvalid,
    canRelogin,
    lifecycle,
    onDismissLifecycle: dismissLifecycle,
    onRelogin: relogin,
    onDismissError: dismissError,
    onRetry: retry,
    onOpenConnection: () => navigate({ domain: 'gateway' }),
  });

  const pendingSummary = pendingBarSummary(otherPending, otherAsks, attribution);
  // 跳转落点由归属解析给出：普通请求 → 会话页；成员 bridge → 待批页；解析不出 → 不给跳转。
  // 落点先算成 {label, run}：闭包里不再依赖 `pendingTarget` 的类型收窄（会话 id 也一并定下来，
  // 免得上面那条「agent 落点可以没有 sessionId」的差异漏到 onClick 里）。
  const pendingJump = ((): { label: string; run: () => void } | null => {
    const target = pendingBarTarget(pendingSummary);
    if (target === null) return null;
    if (target.domain === 'pending') {
      const sessionId = target.sessionId;
      return {
        label: t('pending.bar.goPending'),
        run: () => openPendingPage(sessionId),
      };
    }
    const sessionId = target.sessionId;
    return { label: t('permission.goTo'), run: () => openPendingSession(sessionId) };
  })();
  const pendingItem: MessageBarItem | null = pendingSummary.earliest
    ? {
        id: 'pending-requests',
        tone: 'info',
        text: pendingJump
          ? t('pending.bar.summary', { count: pendingSummary.count })
          : `${t('pending.bar.summary', { count: pendingSummary.count })} · ${t('pending.bar.unresolved')}`,
        ...(pendingJump
          ? { actions: [{ label: pendingJump.label, onClick: pendingJump.run }] }
          : {}),
      }
    : null;

  // 四态四种说法（0.58 三态 → 0.59 加「自动重建被关掉」）：**正在构建**时不给「刷新」
  // 按钮 —— 磁盘上还是旧产物，刷新那一刻什么都不会变，这正是用户被误导的地方（他照着
  // 点了刷新，看到的还是旧界面）。已构建好 ⇒ 刷新就够；连续失败 / 被禁用 ⇒ 不会有动作了。
  // 后两种的文案里**不给任何命令** —— 用产品的不是程序员。刷新永远由用户点，不自动 reload。
  const buildItem: MessageBarItem | null = ((): MessageBarItem | null => {
    if (outdated === undefined) return null;
    const reload: MessageBarAction = {
      label: t('webBuild.reload'),
      onClick: () => window.location.reload(),
    };
    if (outdated === 'building') {
      return {
        id: 'web-build-outdated',
        tone: 'warn',
        text: t('webBuild.building'),
        hint: t('webBuild.buildingHint'),
      };
    }
    if (outdated === 'stale') {
      // 连续失败到顶：**不给命令**（用户不一定是程序员），只给结果与下一步动作。
      return {
        id: 'web-build-outdated',
        tone: 'warn',
        text: t('webBuild.stale'),
        actions: [reload],
      };
    }
    if (outdated === 'disabled') {
      // 自动重建被显式关掉：它本来就不会自己好，说「失败」是错的，也不该叫人去刷新。
      return {
        id: 'web-build-outdated',
        tone: 'warn',
        text: t('webBuild.autobuildOff'),
      };
    }
    return {
      id: 'web-build-outdated',
      tone: 'warn',
      text: t('webBuild.outdated'),
      actions: [reload],
    };
  })();

  // q-rotate-auto-follow：可见倒计时条（守卫④）—— 复用 MessageBar，非第二份会话状态。
  // manual 形态（composer 非空）无倒计时，常驻直到用户显式 [立即切换]/[取消]。
  const rotateFollowItem: MessageBarItem | null = ((): MessageBarItem | null => {
    if (rotateFollow.phase !== 'countdown') return null;
    const { candidate, manual, secondsLeft } = rotateFollow;
    const name = candidate.name ?? candidate.agentId;
    return {
      id: 'rotate-follow',
      tone: 'info',
      text: manual
        ? t('rotateFollow.ready', { name })
        : t('rotateFollow.countdown', { seconds: secondsLeft, name }),
      actions: [
        { label: t('rotateFollow.switch'), onClick: switchRotateFollow },
        { label: t('common.cancel'), onClick: dismissRotateFollow },
      ],
      onDismiss: dismissRotateFollow,
    };
  })();

  // D3（q-mobile-ux-p1）：安装引导一次性 chip——第 2 次访问 + 连接 open 才出，
  // 「查看方法」深链设置弹窗连接分类安装小节；频控事实单源 src/pwa-install.ts。
  const installChip = useInstallChip({
    connectionOpen: connectionState === 'open' && hasToken,
    onOpenInstall: () =>
      navigate({ domain: 'settings', category: 'connection', focusKey: 'view.connection' }),
  });

  const messageItems: MessageBarItem[] = [
    ...shellItems,
    ...(pendingItem ? [pendingItem] : []),
    ...(buildItem ? [buildItem] : []),
    ...(rotateFollowItem ? [rotateFollowItem] : []),
    ...(installChip ? [installChip] : []),
    ...toastFeed.items.map((item) => ({
      id: `toast-${item.id}`,
      tone: item.kind,
      text: item.message,
      onDismiss: () => toastFeed.dismiss(item.id),
    })),
  ];

  const viewportWidth = useViewportWidth();
  // 每页的左列各是一个 pane：会话页是 sessions，团队页是 teamList。
  // chat 的显示宽度 / 居中手柄范围按当前页那条左列推算（两者可被拖成不同宽度）。
  const sidePane: SidePaneKey = route.domain === 'teams' ? 'teamList' : 'sessions';
  const panes = usePaneResize(sidePane);
  const navMode = navModeForWidth(viewportWidth, navCollapsed);
  // q-mobile-ui-restructure M2：≤680 = 移动壳（drawer 断点同口径）。移动顶栏替代桌面
  // AppBar 整带；侧栏抽屉退役（不渲染 DomainNav）；settings 整页渲染（非 overlay）。
  const isMobile = navMode === 'drawer';
  // 移动：settings/mine 都是主区整页 ⇒ shellViewRoute 直接用 route（桌面 settings 仍
  // 走 backgroundRoute overlay，viewRoute 不变）。
  const shellViewRoute = isMobile ? route : viewRoute;
  const navDrawerRef = useDrawerA11y({
    open: navDrawerOpen,
    onClose: () => setNavDrawerOpen(false),
    enabled: navMode === 'drawer',
    returnFocusId: 'nav-toggle',
  });
  const registerEntities = useCallback((source: string, items: readonly PaletteItem[]) => {
    setEntityMap((prev) => {
      if (items.length === 0) {
        if (!prev.has(source)) return prev;
        const next = new Map(prev);
        next.delete(source);
        return next;
      }
      const next = new Map(prev);
      next.set(source, items);
      return next;
    });
  }, []);
  const entities = useMemo(() => [...entityMap.values()].flat(), [entityMap]);

  // **0.52：DOM 主题只有一个写者 —— `storeTheme()`（写存储 + 同步 store + 应用 DOM）。**
  // 这里原来有一条 `useEffect(() => applyTheme(theme), [theme])`，它是「刷新后必变暗」的
  // 元凶级隐患：挂载时它会把 **store 里的值**（可能还没从存储初始化、或是某条旧路径设过的
  // 默认值 `dark`）盖到 DOM 上，而 `main.tsx` 刚按存储写好的 `light` 就被它覆盖了 ——
  // 真机上复现过：`localStorage=vessel.theme:'light'`，刷新后 `data-theme='dark'`。
  // 删掉它之后，能写 `<html data-theme>` 的只剩三处，且都以**存储值**为准：
  // `main.tsx`（首帧前）、`storeTheme()`（用户显式改）、下面的自愈（回到前台/跨标签页）。
  //
  // **主题以存储为准的自愈。** `data-theme` 不是只有这里会写：视觉设置页的 token 表
  // 在退化路径下会临时把 `<html data-theme="dark">`（`domains/design/tokens.ts`），
  // 插件宿主也可能按自己的上下文改它。一旦被改脏而没有还原，界面上没有任何东西会纠正，
  // 用户只能靠「再开一次设置弹窗拨主题」触发 uiStore.setTheme 的那次重放 ——
  // 这正是「切亮色 → 刷新/切页后变回暗色」表现出来的形状。
  // 所以这里在「回到前台 / 从往返缓存恢复 / 其它标签页改了偏好」时，按存储值重放一次
  // （幂等，纯读一次 localStorage，代价可忽略）。
  useEffect(() => {
    const reapply = () => {
      const stored = readStoredTheme(localStorage);
      if (useUiStore.getState().theme !== stored) useUiStore.setState({ theme: stored });
      applyTheme(stored);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === THEME_KEY) reapply();
    };
    const onVisibility = () => {
      if (!document.hidden) reapply();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener('pageshow', reapply);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('pageshow', reapply);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  // Hub 状态点：gateway 会话建立后（epoch ≥ 1）探一次，之后只随会话重建再探 —— 不轮询，
  // 失败也不自己重试。Hub 页自己会连（`useHubDirectory`），停在 Hub 页上不重复探；探测复用的
  // 是同一个 `HubSession`。
  // q-hub-health-csp-connect-src：epoch === 0 = 引导未完成，平台 `whoami` 的 hub origin 提示
  // 还没落（`setHubOriginHint` 在引导首拍），此时探测只会走回落并打一条假 warn ⇒ 不探。
  // 规则 2（`hub_origin` ∉ `hub_origins`）给一次可操作提示：已加载页面的 CSP 不随响应更新，
  // 只能刷新；§14（剔除 IPv6 字面量后集合为空／`hub_origin` 本身为 IPv6 字面量）给一次**不含
  // 「刷新」**的说明（CSP 不放行 IPv6 字面量，刷新无效）。每种原因每 session 只提示一次。
  const hubOriginToastShown = useRef<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: epoch / 当前路由只是「再探一次」的触发器
  useEffect(() => {
    if (route.domain === 'hub' || epoch === 0) return;
    void probeHubNavStatus();
    const blockReason = hubBaseBlockReason();
    if (
      (blockReason === 'inconsistent' ||
        blockReason === 'ipv6_only' ||
        blockReason === 'ipv6_actual') &&
      hubOriginToastShown.current !== blockReason
    ) {
      hubOriginToastShown.current = blockReason;
      toast.info(
        t(blockReason === 'inconsistent' ? 'hub.error.originChanged' : 'hub.error.originIpv6'),
      );
    }
  }, [epoch]);

  // 无显式偏好时，跨 1200 边界自动切换默认展开/折叠。
  useEffect(() => {
    if (hasNavPreference.current) return;
    setNavCollapsed(defaultNavCollapsed(viewportWidth));
  }, [viewportWidth]);

  useEffect(() => {
    if (navMode !== 'drawer') setNavDrawerOpen(false);
  }, [navMode]);

  // 路由切换：滚动回顶、焦点移到 main、播报；首次挂载不抢焦点。
  // biome-ignore lint/correctness/useExhaustiveDependencies: routeKey 是路由变化的稳定标识
  useEffect(() => {
    if (firstRoute.current) {
      firstRoute.current = false;
      return;
    }
    // 设置弹窗打开：焦点归弹窗（useModalA11y），不抢焦点/不滚背景。
    if (route.domain === 'settings') {
      setAnnouncement(t('nav.opened', { path: routeBreadcrumb(route, nodeNames) }));
      setNavDrawerOpen(false);
      setChatSessionsOpen(false);
      return;
    }
    window.scrollTo(0, 0);
    mainRef.current?.scrollTo?.(0, 0);
    mainRef.current?.focus();
    setAnnouncement(t('nav.opened', { path: routeBreadcrumb(route, nodeNames) }));
    setNavDrawerOpen(false);
    if (route.domain !== 'chat') setChatSessionsOpen(false);
  }, [routeKey]);

  // 运行终态播报（只播报 completed/failed/cancelled，不播报 token/流式内容）。
  // 直接订阅 store，避免每个 50ms 合批都让整个外壳重渲染。
  useEffect(() => {
    return eventStore.subscribe(() => {
      const snapshot = eventStore.getSnapshot();
      if (snapshot.version === lastEventVersion.current) return;
      lastEventVersion.current = snapshot.version;
      const recent = snapshot.entries.slice(-20);
      const terminal = [...recent]
        .reverse()
        .find(
          ({ event }) =>
            event.type === 'run.completed' ||
            event.type === 'run.failed' ||
            event.type === 'run.cancelled',
        );
      if (!terminal) return;
      const status =
        terminal.event.type === 'run.completed'
          ? t('status.completed')
          : terminal.event.type === 'run.failed'
            ? t('status.failed')
            : t('status.cancelled');
      setAnnouncement(t('app.announce.run', { id: terminal.event.run_id.slice(0, 12), status }));
    });
  }, [eventStore]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // Ctrl+, 开/关设置弹窗（优先于 modalOpen 守卫：弹窗打开时也要能关）。
      if (isSettingsShortcut(event)) {
        event.preventDefault();
        if (route.domain === 'settings') replace({ domain: 'chat' });
        else navigate({ domain: 'settings' });
        return;
      }
      if (modalOpen) return;
      if (isPaletteShortcut(event)) {
        event.preventDefault();
        setPaletteQuery('');
        setPaletteOpen((value) => !value);
        return;
      }
      if (isSlashPaletteShortcut(event)) {
        event.preventDefault();
        setPaletteQuery('>');
        setPaletteOpen(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [modalOpen, route.domain, navigate, replace]);

  const openHelp = useCallback(() => setHelpOpen(true), []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: locale 变化需要重算面板文案
  const paletteItems = useMemo<PaletteItem[]>(
    () => buildPaletteItems({ hasToken, connectionState, navigate, retry, toast, openHelp }),
    [connectionState, hasToken, locale, navigate, retry, toast, openHelp],
  );

  const closePalette = useCallback(() => setPaletteOpen(false), []);

  // 移动根页搜索钮：chat/teams 根 → scoped 过滤面 nonce；其余（mine 根）→ 全局 palette。
  const openMobileSearch = useCallback(() => {
    if (route.domain === 'chat' && !route.sessionId) {
      setMobileSearchSignal((value) => value + 1);
      return;
    }
    if (route.domain === 'teams' && !('teamId' in route)) {
      setMobileSearchSignal((value) => value + 1);
      return;
    }
    setPaletteQuery('');
    setPaletteOpen(true);
  }, [route]);

  // 破坏性动作离开面板后仍需二次确认；非破坏动作直接执行。
  const runPaletteItem = useCallback((item: PaletteItem) => {
    if (item.danger || item.confirm) {
      // 没有显式确认文案的破坏性动作也要有兜底确认，避免“点了没反应”。
      setPendingAction(
        item.confirm
          ? item
          : {
              ...item,
              confirm: {
                title: t('palette.confirm.executeTitle', { label: item.label }),
                body: t('palette.confirm.executeBody'),
                confirmLabel: t('palette.confirm.execute'),
              },
            },
      );
      return;
    }
    item.run();
  }, []);

  const openSessions = useCallback(() => {
    setNavDrawerOpen(false);
    setChatSessionsOpen(true);
  }, []);
  const closeSessions = useCallback(() => setChatSessionsOpen(false), []);
  // 移动抽屉退役（q-mobile-ui-restructure M2）：☰  toggle 已由移动顶栏移除，
  // toggleNavDrawer 随之退役（≤680 不渲染 DomainNav，导航由底导 + 我的页承接）。
  const toggleNavCollapsed = useCallback(() => {
    hasNavPreference.current = true;
    setNavCollapsed((value) => {
      const next = !value;
      writeNavPreference(next);
      return next;
    });
  }, []);

  return (
    <PaletteEntitiesProvider register={registerEntities}>
      <div
        className="flex h-[var(--vvh,100dvh)] min-h-0 flex-col"
        ref={panes.shellRef}
        style={paneCssVars(panes.layout)}
      >
        <button
          type="button"
          className="skip-link"
          onClick={() => {
            // 不用 href="#main"：hash 路由会把 #main 当成领域路由。
            mainRef.current?.focus();
          }}
        >
          {t('nav.jumpToMain')}
        </button>
        {isMobile ? (
          <MobileAppBar
            route={route}
            navigate={navigate}
            center={<MessageBar items={messageItems} />}
            onOpenPalette={openMobileSearch}
          />
        ) : (
          <AppBar
            route={route}
            navigate={navigate}
            center={<MessageBar items={messageItems} />}
            onOpenPalette={() => {
              setPaletteQuery('');
              setPaletteOpen(true);
            }}
            {...(route.domain === 'chat'
              ? { onToggleSessions: openSessions, sessionsOpen: chatSessionsOpen }
              : {})}
          />
        )}

        <div className="flex min-h-0 flex-auto">
          {/* 移动抽屉退役（☰ 已由移动顶栏移除）：≤680 不渲染侧栏，导航由底导 + 我的页承接。 */}
          {!isMobile && (
            <DomainNav
              route={route}
              navigate={navigate}
              mode={navMode}
              open={navDrawerOpen}
              onClose={() => setNavDrawerOpen(false)}
              onToggleCollapsed={toggleNavCollapsed}
              navRef={navDrawerRef}
              panes={panes}
              counts={navCounts}
            />
          )}
          {/* main 用 overflow-clip（非 hidden）：不成为滚动容器，聚焦 scroll-into-view 无法整体上抬主区 */}
          <main
            id="main"
            ref={mainRef}
            className="flex min-h-0 min-w-0 flex-auto flex-col overflow-clip focus:outline-none"
            tabIndex={-1}
            inert={navMode === 'drawer' && navDrawerOpen ? true : undefined}
          >
            <ShellRouteView
              route={shellViewRoute}
              navigate={navigate}
              chatSessionsOpen={chatSessionsOpen}
              onCloseSessions={closeSessions}
              panes={panes}
              mobile={isMobile}
              counts={navCounts}
              searchSignal={mobileSearchSignal}
            />
          </main>
        </div>

        {navMode === 'drawer' && navDrawerOpen && (
          <button
            type="button"
            className="drawer-backdrop"
            aria-label={t('nav.closeNav')}
            onClick={() => setNavDrawerOpen(false)}
          />
        )}

        <BottomNav route={route} navigate={navigate} />

        <div className="sr-only" aria-live="polite">
          {announcement}
        </div>

        <ShellOverlays
          paletteOpen={paletteOpen}
          paletteItems={paletteItems}
          entities={entities}
          paletteQuery={paletteQuery}
          onClosePalette={closePalette}
          onExecutePalette={runPaletteItem}
          helpOpen={helpOpen}
          onCloseHelp={() => setHelpOpen(false)}
          pendingAction={pendingAction}
          onClearPending={() => setPendingAction(null)}
          onConfirmPending={() => {
            const action = pendingAction;
            setPendingAction(null);
            action?.run();
          }}
          settingsRoute={
            // 移动：settings 整页（主区渲染），不走 overlay（DOM 证伪面⑥）。
            route.domain === 'settings' && !isMobile
              ? { focusKey: route.focusKey, query: route.query, category: route.category }
              : null
          }
          onCloseSettings={() => replace({ domain: 'chat' })}
          onNavigate={navigate}
        />
      </div>
    </PaletteEntitiesProvider>
  );
}
