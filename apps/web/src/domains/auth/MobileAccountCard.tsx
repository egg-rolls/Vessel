/**
 * 「我的」页顶部头像卡（q-mobile-ui-restructure M2）。
 *
 * AccountMenu 内容的移动变体（复用 useAccountView 单源 + AccountAvatar + 既有 auth
 * 动作，零新凭据机制）：头像 + 显示名（16px semibold）+ 身份/节点/登录方式摘要 +
 * 登录/退出。L2 Card raised + radius-md，**无描边**（边界靠底色差，DESIGN §3）。
 * 与桌面浮层分治：这里是常驻卡片（非 popover），无开合/定位/焦点陷阱。
 */
import { Badge } from '../../components/ui';
import { t } from '../../i18n';
import { AccountAvatar } from './AccountAvatar';
import { NODE_STATE_KEY, NodeStateDot } from './AccountPanel';
import { useAccountView } from './useAccountView';

export function MobileAccountCard() {
  // 卡片常驻可见 ⇒ open=true（挂载即取数，与浮层「第一次打开才取」同口径）。
  const { identity, signedIn, authVisible, strategies, currentNode, login, signOut } =
    useAccountView(true);
  const displayName = identity.name !== '' ? identity.name : t('account.anonymous');

  return (
    <section
      className="flex flex-col gap-3 rounded-md bg-raised p-4 shadow-elev-1"
      aria-label={t('account.panel')}
    >
      {/* 身份：头像 + 显示名 + id + 角色/团队徽标 */}
      <div className="flex items-center gap-3">
        <AccountAvatar
          name={identity.name}
          id={identity.id}
          avatarUrl={identity.avatarUrl}
          endpoint={signedIn}
          size="identity"
        />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-lg font-semibold text-ink">{displayName}</span>
          {identity.id !== null && (
            <span className="truncate font-mono text-2xs text-faint">{identity.id}</span>
          )}
          {(identity.role !== null || identity.team !== null) && (
            <div className="flex flex-wrap items-center gap-1">
              {identity.role !== null && (
                <Badge tone="neutral">{t('account.role', { role: identity.role })}</Badge>
              )}
              {identity.team !== null && (
                <Badge tone="neutral">{t('account.team', { team: identity.team })}</Badge>
              )}
            </div>
          )}
        </div>
      </div>

      {/* 当前节点（名字 + 状态点 + 状态文案） */}
      {currentNode !== null && (
        <div className="flex items-center gap-2 text-sm">
          <NodeStateDot state={currentNode.state} />
          <span className="min-w-0 flex-1 truncate text-ink">{currentNode.name}</span>
          <span className="flex-none text-xs text-muted">
            {t(NODE_STATE_KEY[currentNode.state])}
          </span>
        </div>
      )}

      {/* 登录方式 + 退出（既有 auth 动作；auth 没启用的部署不造死按钮） */}
      {authVisible && (
        <div className="flex flex-wrap items-center gap-2">
          {strategies?.map((strategy) => (
            <button
              key={strategy.id}
              type="button"
              className="inline-flex min-h-touch items-center rounded-md bg-sunken px-3 text-sm text-ink transition-colors hover:bg-hover"
              onClick={() => login(strategy)}
            >
              {strategy.label}
            </button>
          ))}
          {signedIn && (
            <button
              type="button"
              className="inline-flex min-h-touch items-center rounded-md bg-transparent px-3 text-sm text-danger transition-colors hover:bg-danger-soft"
              onClick={signOut}
            >
              {t('auth.logout')}
            </button>
          )}
        </div>
      )}
    </section>
  );
}
