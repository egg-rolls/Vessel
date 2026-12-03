import type { CSSProperties, ReactNode } from 'react';
import { WEB_BUILD } from '../build-info';
import { Tooltip } from '../components/Tooltip';
import { agentsListHash, agentTargetHash } from '../domains/agents/agent-url';
import { useAgentBreadcrumb } from '../domains/agents/useAgentBreadcrumb';
import { AccountMenu } from '../domains/auth/AccountMenu';
import { useNodeNames } from '../domains/nodes/useNodeNames';
import { t, useLocale } from '../i18n';
import { Breadcrumb } from './Breadcrumb';
import { LanguageToggle } from './LanguageToggle';
import { type BreadcrumbSegment, routeBreadcrumbSegments } from './nav';
import type { Route } from './router';
import { useDesktopShell } from './use-desktop-shell';

export function AppBar({
  route,
  onOpenPalette,
  onToggleSessions,
  sessionsOpen = false,
  onToggleNav,
  navOpen = false,
  navigate,
  center,
}: {
  route: Route;
  onOpenPalette: () => void;
  onToggleSessions?: () => void;
  sessionsOpen?: boolean;
  onToggleNav?: () => void;
  navOpen?: boolean;
  navigate: (route: Route) => void;
  /** AppBar 中心插槽：外壳用它挂 MessageBar。 */
  center?: ReactNode;
}) {
  useLocale();
  // 壳态判定（D-A additive 闸；浏览器态 shell=false ⇒ 附加面零生效）。
  const { shell, platform } = useDesktopShell();
  // 节点展示名（问题3）：节点详情面包屑显示名字而非 node id；拿不到退 nodeKey 原文。
  const nodeNames = useNodeNames();
  // agent 深链不在壳层 Route 里：面包屑补出「智能体 › <名字>」，全段可点击。
  const agentBreadcrumb = useAgentBreadcrumb();
  // 统一分段面包屑（q-breadcrumb-clickable）：agent 深链与壳层路由共用 Breadcrumb。
  const breadcrumbSegments: BreadcrumbSegment[] = agentBreadcrumb
    ? [
        { label: t('breadcrumb.agents'), hash: agentsListHash(window.location.hash) },
        { label: agentBreadcrumb.name, hash: agentTargetHash(agentBreadcrumb.target) },
      ]
    : routeBreadcrumbSegments(route, nodeNames);
  const drawerToggle = onToggleSessions
    ? {
        id: 'sessions-toggle',
        controls: 'chat-sessions',
        label: sessionsOpen ? t('nav.closeSessions') : t('nav.openSessions'),
        open: sessionsOpen,
        onClick: onToggleSessions,
      }
    : onToggleNav
      ? {
          id: 'nav-toggle',
          controls: 'domain-nav',
          label: navOpen ? t('nav.closeNav') : t('nav.openNav'),
          open: navOpen,
          onClick: onToggleNav,
        }
      : null;

  return (
    <header
      className="flex h-[var(--appbar-h)] flex-none items-center gap-3 bg-surface px-5 max-compact:gap-2 max-compact:px-3"
      // D-A additive（冻结规范 §2.2）：壳态 AppBar 即标题栏单带——根 drag +
      // 交互子 no-drag 岛（desktop-shell.css）+ 平台内衬（G3 裁：W3C WCO
      // env(titlebar-area-*) 优先，固定 mac 72px / Win/Linux 138px 兜底）。
      // 浏览器态无 bridge ⇒ 无属性无 inline ⇒ 逐字不变（架构 A 回归判据）。
      {...(shell
        ? {
            'data-desktop-shell': 'true',
            'data-shell-platform': platform,
            style: {
              WebkitAppRegion: 'drag',
              ...(platform === 'darwin' ? { paddingLeft: 'env(titlebar-area-x, 72px)' } : {}),
              ...(platform === 'win32' || platform === 'linux'
                ? {
                    paddingRight:
                      'calc(100vw - env(titlebar-area-x, 0px) - env(titlebar-area-width, calc(100vw - 138px)))',
                  }
                : {}),
            } as CSSProperties,
          }
        : {})}
    >
      {drawerToggle && (
        <Tooltip label={drawerToggle.label}>
          <button
            id={drawerToggle.id}
            type="button"
            className="hidden size-9 flex-none items-center justify-center rounded-full bg-transparent text-base text-muted transition-colors duration-150 hover:bg-hover max-wide:inline-flex pointer-coarse:size-touch"
            aria-label={drawerToggle.label}
            aria-expanded={drawerToggle.open}
            aria-controls={drawerToggle.controls}
            onClick={drawerToggle.onClick}
          >
            <span aria-hidden="true">☰</span>
          </button>
        </Tooltip>
      )}
      <img
        // publicDir 直拷品牌资产无内容哈希；旧浏览器 HTTP 缓存（修长 max-age 前）
        // 不会因服务端改 no-cache 而失效。带构建戳 query：每次构建换新 URL 即绕过
        // 旧缓存条目。stamp 与 index.html favicon 同源（vite STAMP，见 vite.config.ts）。
        src={`/Vessel.svg?v=${encodeURIComponent(WEB_BUILD.builtAt)}`}
        alt=""
        aria-hidden="true"
        className="h-6 w-auto flex-none max-compact:h-5"
      />
      <span
        className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap font-serif text-xl font-semibold text-ink"
        aria-live="polite"
      >
        <Breadcrumb segments={breadcrumbSegments} navigate={navigate} />
      </span>

      <div className="flex min-w-0 flex-1 justify-center px-2 max-compact:px-1">{center}</div>

      <LanguageToggle />

      <Tooltip label="Ctrl/Cmd+K">
        <button
          type="button"
          className="inline-flex min-w-45 items-center gap-2 rounded-full bg-sunken py-1.5 pl-3 pr-2 text-sm text-muted transition-colors duration-150 hover:bg-hover hover:text-ink max-compact:min-w-0 max-compact:px-2.5 pointer-coarse:min-h-touch"
          onClick={onOpenPalette}
          aria-keyshortcuts="Control+K Meta+K"
        >
          <span className="font-mono text-md" aria-hidden="true">
            ⌕
          </span>
          <span className="flex-1 text-left max-compact:hidden">{t('nav.searchOrCommand')}</span>
          <kbd className="kbd max-compact:hidden">⌘K</kbd>
        </button>
      </Tooltip>

      {/* 裁定⑤：设置入口常驻右上角，替换原 gateway 状态按钮
          （gateway 在线状态只留左侧栏 nav-status 四档点色；断连有 StaleNotice/MessageBar 兜底）。 */}
      <Tooltip label={`${t('nav.settings')} (Ctrl+,)`}>
        <button
          type="button"
          className="inline-flex size-9 flex-none items-center justify-center rounded-full bg-transparent text-base text-muted transition-colors duration-150 hover:bg-hover hover:text-ink pointer-coarse:size-touch"
          aria-label={t('nav.settings')}
          aria-keyshortcuts="Control+, Meta+,"
          onClick={() => navigate({ domain: 'settings' })}
        >
          <span aria-hidden="true">⚙</span>
        </button>
      </Tooltip>

      {/* 0.6x：最右侧的账号入口（头像浮层：身份 / 节点 / 登录方式 / 设置 / 登出）。
          取代原来的 SessionChip：登录与登出只留这一个入口。 */}
      <AccountMenu navigate={navigate} />
    </header>
  );
}
