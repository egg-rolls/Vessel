/**
 * master key 单字段表单（q-mine-login-entry §3.2-§3.7）——移动登录面 / LoginPage
 * 并列入口 / 桌面浮层 D1 **同一份字段与状态机**（零第二套；状态机 = useMasterKeyLogin）。
 *
 * 载体差异只有两处：错误呈现（行内 vs LoginPage 既有错误框）与字号档
 * （移动 16px 防 iOS 聚焦放大 / 桌面浮层 12.5px）。容器不新造：移动 = ModalShell
 * 底置变体（Q14 裁①），LoginPage / 浮层 = 原地内联。
 *
 * @module web/domains/auth/MasterKeyForm
 */
import { type FormEvent, useEffect, useId } from 'react';
import { Button, Field, Input } from '../../components/ui';
import { cn } from '../../components/ui/cn';
import { t, useLocale } from '../../i18n';
import { fmtDuration, type MasterKeyError, type MasterKeyLoginView } from './useMasterKeyLogin';

/** G-6 权威 hint：{cmdSet}/{cmdReset} 渲染为 mono <code>（勿提日志/config/env）。 */
function Hint() {
  const parts = t('auth.masterKey.hint').split(/(\{cmdSet\}|\{cmdReset\})/);
  return (
    <span className="text-sm leading-normal text-muted wrap-anywhere">
      {parts.map((part, index) =>
        part === '{cmdSet}' || part === '{cmdReset}' ? (
          <code
            key={index}
            className="rounded-xs bg-sunken px-0.75 font-mono text-xs whitespace-nowrap text-muted"
          >
            {t(part === '{cmdSet}' ? 'auth.masterKey.cmdSet' : 'auth.masterKey.cmdReset')}
          </code>
        ) : (
          part
        ),
      )}
    </span>
  );
}

/** 错误行：文案（11.5px danger）+ 原始码（mono，aria-hidden 防 TTS 逐字读码）。 */
function ErrorRow({
  error,
  errId,
  box,
}: {
  error: MasterKeyError;
  errId: string;
  box: boolean;
}) {
  return (
    <div
      id={errId}
      role="alert"
      className={cn(
        'flex flex-col gap-1',
        box && 'rounded-sm border border-danger/40 bg-danger-soft px-3 py-2',
      )}
    >
      <span className="text-sm leading-normal text-danger">{t(error.messageKey)}</span>
      <span aria-hidden="true" className="break-all font-mono text-2xs leading-normal text-danger/80">
        {error.code}
      </span>
    </div>
  );
}