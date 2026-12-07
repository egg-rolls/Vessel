/**
 * 「我的」页顶部头像卡（q-mobile-ui-restructure M2）。
 *
 * AccountMenu 内容的移动变体（复用 useAccountView 单源 + AccountAvatar + 既有 auth
 * 动作，零新凭据机制）：头像 + 显示名（16px semibold）+ 身份/节点/登录方式摘要 +
 * 登录/退出。L2 Card raised + radius-md，**无描边**（边界靠底色差，DESIGN §3）。
 * 与桌面浮层分治：这里是常驻卡片（非 popover），无开合/定位/焦点陷阱。
 */
import { useEffect, useRef, useState } from 'react';
import { useAuth } from '../../auth/AuthProvider';
import { ModalShell } from '../../components/Modal';
import { Badge, cn } from '../../components/ui';
import { t } from '../../i18n';
import { AccountAvatar } from './AccountAvatar';
import { NODE_STATE_KEY, NodeStateDot } from './AccountPanel';
import { MasterKeyForm } from './MasterKeyForm';
import { useAccountView } from './useAccountView';
import { useMasterKeyLogin } from './useMasterKeyLogin';

export function MobileAccountCard() {
  // 卡片常驻可见 ⇒ open=true（挂载即取数，与浮层「第一次打开才取」同口径）。
  const {
    identity,
    signedIn,
    authVisible,
    masterKeyAvailable,
    logoutError,
    strategies,
    currentNode,
    login,
    signOut,
  } = useAccountView(true);
  const { refresh } = useAuth();
  const [sheetOpen, setSheetOpen] = useState(false);
  const cardRef = useRef<HTMLElement | null>(null);
  // 状态机挂卡级（登录面外）：限速/锁定倒计时关闭重开沿用剩余时间（S13）。
  const mk = useMasterKeyLogin({
    onSuccess: () => {
      setSheetOpen(false);
      void refresh();
      // 成功焦点落头像卡（tabIndex=-1）+ 隐藏 live 区「已登录」（reviewer-b S7）。
      cardRef.current?.focus({ preventScroll: true });
    },
    onDisabled: () => {
      // master_key_disabled 竞态：关闭登录面 + 重探 status（入口随 available 消失）。
      setSheetOpen(false);
      void refresh();
    },
  });
  const displayName = identity.name !== '' ? identity.name : t('account.anonymous');

  /**
   * 登出两步确认（用户反馈：登出是裸红字且无防误触）。
   *
   * 第一下只「上膛」：钮变 danger 实底 + 文案换成「再点一次确认登出」，4s 不点自动
   * 退膛；第二下才真登出。移动端没有 hover，裸红字既看不出是按钮也防不住误触。
   */
  const [logoutArmed, setLogoutArmed] = useState(false);
  useEffect(() => {
    if (!logoutArmed) return;
    const timer = window.setTimeout(() => setLogoutArmed(false), 4000);
    return () => window.clearTimeout(timer);
  }, [logoutArmed]);
  // 登出后（signedIn 翻 false）钮消失，残留的上膛态一并清掉。
  useEffect(() => {
    if (!signedIn) setLogoutArmed(false);
  }, [signedIn]);

  const closeSheet = () => {
    if (mk.busy) return; // 验证中禁关（防半态）；×/遮罩/Esc 同门。
    setSheetOpen(false);
    mk.reset();
  };

  return (
    <section
      ref={cardRef}
      tabIndex={-1}
      className="flex flex-col gap-3 rounded-md bg-raised p-4 shadow-elev-1 focus:outline-none"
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
          {/* name === id 时只显示一行（S4/A6：master key 会话常见身份）。 */}
          {identity.id !== null && identity.id !== identity.name && (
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
          {/* 状态文案用 ink 而非 muted（用户反馈：在线态灰字对比度低）；状态色由点承担。 */}
          <span className="flex-none text-sm text-ink">{t(NODE_STATE_KEY[currentNode.state])}</span>
        </div>
      )}

      {/* 登录方式 + 退出（既有 auth 动作；auth 没启用且无 master key 的部署不造死按钮） */}
      {authVisible && (
        <div className="flex flex-wrap items-center gap-2">
          {/* 入口可点范围 = 仅「登录」钮（lead Q2 / a-B1）：卡 section 不可点。
              available=false（或缺省）⇒ 不渲染（非 disabled，安全约束 6）。 */}
          {!signedIn && masterKeyAvailable && (
            <button
              type="button"
              className="inline-flex min-h-touch items-center rounded-md bg-sunken px-3 text-sm text-ink transition-colors hover:bg-hover"
              onClick={() => setSheetOpen(true)}
            >
              {t('account.login')}
            </button>
          )}
          {/* C（canary 闸 3）：已登录不渲染策略钮（含 master-key）——会话已在，
              重登入口冗余；下方登出钮是唯一账号动作。 */}
          {!signedIn &&
            strategies?.map((strategy) => (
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
              className={cn(
                'inline-flex min-h-touch items-center rounded-md border px-3 text-sm transition-colors',
                logoutArmed
                  ? 'border-danger bg-danger-soft text-danger'
                  : 'border-line-strong bg-transparent text-danger hover:bg-danger-soft',
              )}
              onClick={() => {
                if (!logoutArmed) {
                  setLogoutArmed(true);
                  return;
                }
                setLogoutArmed(false);
                signOut();
              }}
            >
              {logoutArmed ? t('auth.logoutConfirm') : t('auth.logout')}
            </button>
          )}
        </div>
      )}

      {/* G-9：登出失败可见错误（不静默；文案不含凭据片段）。 */}
      {logoutError !== null && (
        <p role="alert" className="text-sm leading-normal text-danger">
          {t(logoutError)}
        </p>
      )}

      {/* 成功播报：隐藏 live 区（卡片身份变化本身是可见证据，不发 toast，Q13）。 */}
      {signedIn && (
        <span className="sr-only" role="status">
          {t('auth.masterKey.signedInLive')}
        </span>
      )}

      {/* 底置登录面：ModalShell align=end 变体（Q14 裁①，零新容器）；键盘 inset
          落 backdrop padding-bottom（Q15）；矮屏/横屏内部滚动主钮可达（B4）。 */}
      {sheetOpen && (
        <ModalShell
          label={t('auth.masterKey.title')}
          onClose={closeSheet}
          closeLabel={t('common.close')}
          closeDisabled={mk.busy}
          align="end"
          overlayClassName="mk-sheet-backdrop"
          className="max-h-full rounded-t-lg rounded-b-none p-4 [padding-bottom:calc(var(--space-4)+env(safe-area-inset-bottom))]"
        >
          <h2 className="pr-8 text-lg font-semibold leading-snug text-ink">
            {t('auth.masterKey.title')}
          </h2>
          <MasterKeyForm view={mk} />
        </ModalShell>
      )}
    </section>
  );
}
