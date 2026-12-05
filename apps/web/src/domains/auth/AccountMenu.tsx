/**
 * 头部栏最右侧的账号入口：圆形头像 + 点击弹出浮层（0.6x）。
 *
 * 取代 0.56 的 `SessionChip`（「已登录为 X」+ 登出两个散件）：登录 / 登出 / 切换账号
 * 现在只有一个入口，且状态与节点信息在同一个浮层里。浮层内容见 `AccountPanel`。
 *
 * 身份 / 策略 / 节点 / 动作派生单源 = `useAccountView`（与移动「我的」页头像卡共用，
 * q-mobile-ui-restructure M2）；本组件只保留浮层专属态（开合 / 定位 / 触发器 / 焦点）。
 *
 * 交互：点击外部关闭、Esc 关闭、焦点陷阱、`aria-haspopup="dialog"` + `aria-expanded`、
 * 方向键在行间移动、关掉后焦点回触发器（`useAccountPopover`）。
 *
 * @module web/domains/auth/AccountMenu
 */

import { useCallback, useId, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Route } from '../../app/router';
import { useAuth } from '../../auth/AuthProvider';
import { Tooltip } from '../../components/Tooltip';
import { t } from '../../i18n';
import { AccountAvatar } from './AccountAvatar';
import { AccountPanel } from './AccountPanel';
import type { LoginStrategy } from './auth-summary';
import { useAccountPopover } from './useAccountPopover';
import { useAccountView } from './useAccountView';
import { useMasterKeyLogin } from './useMasterKeyLogin';

export function AccountMenu({ navigate }: { navigate: (route: Route) => void }) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const { triggerRef, panelRef, position } = useAccountPopover({ open, onClose: close });
  const panelId = useId();
  const {
    identity,
    signedIn,
    authVisible,
    masterKeyAvailable,
    strategies,
    currentNode,
    switchableNodes,
    login,
    signOut,
    selectNode,
  } = useAccountView(open);
  const { refresh } = useAuth();
  // D1 状态机挂菜单级（浮层外）：开合沿用限速/锁定剩余时间（S13 同口径）。
  const masterKeyView = useMasterKeyLogin({
    onSuccess: () => {
      close();
      void refresh();
    },
    onDisabled: () => {
      close();
      void refresh();
    },
  });

  const runLogin = useCallback(
    (strategy: LoginStrategy) => {
      close();
      login(strategy);
    },
    [close, login],
  );

  const runSignOut = useCallback(() => {
    close();
    signOut();
  }, [close, signOut]);

  const runSettings = useCallback(() => {
    close();
    navigate({ domain: 'settings' });
  }, [close, navigate]);

  const runSelectNode = useCallback(
    (nodeId: string) => {
      close();
      selectNode(nodeId);
    },
    [close, selectNode],
  );

  const displayName = identity.name !== '' ? identity.name : null;
  const triggerLabel = signedIn
    ? t('account.trigger.signedIn', { user: displayName ?? t('account.anonymous') })
    : t('account.trigger.anonymous');

  return (
    <>
      <Tooltip label={triggerLabel}>
        <button
          ref={triggerRef}
          type="button"
          // 与头部栏其它圆形控件同尺寸 / 同交互（`size-9`、`rounded-full`、hover 叠色）。
          className="inline-flex size-9 flex-none items-center justify-center rounded-full bg-transparent text-base transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface focus-visible:outline-none pointer-coarse:size-touch"
          aria-label={triggerLabel}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          onClick={() => {
            setOpen((value) => !value);
          }}
        >
          <AccountAvatar
            name={identity.name}
            id={identity.id}
            avatarUrl={identity.avatarUrl}
            endpoint={signedIn}
          />
        </button>
      </Tooltip>
      {open && position !== null
        ? createPortal(
            <AccountPanel
              panelId={panelId}
              panelRef={panelRef}
              position={position}
              identity={identity}
              signedIn={signedIn}
              authVisible={authVisible}
              masterKeyAvailable={masterKeyAvailable}
              masterKeyView={masterKeyView}
              strategies={strategies}
              currentNode={currentNode}
              nodes={switchableNodes}
              onSelectNode={runSelectNode}
              onLogin={runLogin}
              onSignOut={runSignOut}
              onSettings={runSettings}
            />,
            document.body,
          )
        : null}
    </>
  );
}
