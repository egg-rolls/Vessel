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
            key={part}
            className="rounded-xs bg-sunken px-0.75 font-mono text-xs whitespace-nowrap text-muted"
          >
            {t(part === '{cmdSet}' ? 'auth.masterKey.cmdSet' : 'auth.masterKey.cmdReset')}
          </code>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: 静态 i18n 模板片段，顺序恒定、无重排/增删
          <span key={index}>{part}</span>
        ),
      )}
    </span>
  );
}

/** 错误行：文案（11.5px danger）+ 原始码（mono，aria-hidden 防 TTS 逐字读码）。 */
function ErrorRow({ error, errId, box }: { error: MasterKeyError; errId: string; box: boolean }) {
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
      <span
        aria-hidden="true"
        className="break-all font-mono text-2xs leading-normal text-danger/80"
      >
        {error.code}
      </span>
    </div>
  );
}
export interface MasterKeyFormProps {
  view: MasterKeyLoginView;
  /** 错误载体：LoginPage 沿用既有错误框约定；移动面 / 浮层 = 行内。 */
  errStyle?: 'inline' | 'box';
  /** 桌面浮层 D1：输入 12.5px（无 iOS 放大问题）、主钮 36px；移动 = 16px / 44px。 */
  compact?: boolean;
}

export function MasterKeyForm({ view, errStyle = 'inline', compact = false }: MasterKeyFormProps) {
  const locale = useLocale();
  const inputId = useId();
  const errId = `${inputId}-err`;
  const { error, busy, retryAfter } = view;
  const invalid = error !== null && error.code === 'invalid_key';
  const waiting = retryAfter > 0;
  const disabledCode = error !== null && error.code === 'master_key_disabled';

  // 挂载即聚焦输入框（LoginPage 内联展开 / 浮层 D1；ModalShell 另走 data-autofocus）。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在挂载时聚焦一次（view 每渲染新对象）
  useEffect(() => {
    view.focusInput();
  }, []);

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    void view.submit();
  };

  return (
    <form onSubmit={onSubmit} className="flex min-w-0 flex-col gap-3" noValidate>
      <Field label={t('auth.masterKey.label')} htmlFor={inputId}>
        <div
          className={cn(
            'relative flex items-center',
            view.shown && 'mk-revealed',
            view.shown && invalid && 'mk-revealed-invalid',
          )}
        >
          <Input
            ref={view.inputRef}
            id={inputId}
            name="masterKey"
            type={view.shown ? 'text' : 'password'}
            value={view.value}
            onChange={(event) => view.setValue(event.target.value)}
            placeholder={t('auth.masterKey.placeholder')}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            inputMode="text"
            enterKeyHint="go"
            maxLength={256}
            data-autofocus
            invalid={invalid}
            aria-describedby={error !== null ? errId : undefined}
            disabled={busy}
            onAnimationEnd={view.clearShake}
            className={cn(
              'pr-15 font-mono text-lg',
              compact && 'text-md',
              view.shake && 'mk-shake',
            )}
          />
          {/* 显示/隐藏：只切 type，不改 value 语义、不自动复制（安全约束 4）。 */}
          <button
            type="button"
            className={cn(
              'absolute top-1/2 right-0 h-touch min-w-13 -translate-y-1/2 rounded-xs px-2.5 text-sm tracking-wide transition-colors',
              invalid ? 'bg-danger-soft' : 'bg-sunken',
              'text-accent-ink hover:bg-hover disabled:cursor-not-allowed disabled:opacity-45',
            )}
            aria-label={t(view.shown ? 'auth.masterKey.hideAria' : 'auth.masterKey.showAria')}
            disabled={busy}
            onClick={view.toggleShown}
          >
            {t(view.shown ? 'auth.masterKey.hide' : 'auth.masterKey.show')}
          </button>
        </div>
      </Field>
      {error !== null ? (
        <ErrorRow error={error} errId={errId} box={errStyle === 'box'} />
      ) : view.ready ? (
        <span role="status" className="text-sm leading-normal text-muted">
          {t('auth.masterKey.ready')}
        </span>
      ) : (
        <Hint />
      )}
      {/* 秒数走视觉隐藏 aria-live=polite（30/10/0 里程碑原地更新，B5①）。
          B（canary 闸 3）：区域延存至 ready——归零瞬间 waiting=false 若立即卸载，
          liveText 的「现在可以重试。」落不进任何 live 区（SR 不播）；可见 ready
          行 role=status 是随内容新挂载的，部分 SR 同样不播。文案不变。 */}
      {(waiting || view.ready) && (
        <span className="sr-only" aria-live="polite">
          {view.liveText}
        </span>
      )}
      <Button
        type="submit"
        variant="primary"
        disabled={busy || waiting || view.value.trim() === '' || disabledCode}
        className={cn(
          'w-full text-base',
          compact && 'min-h-9 text-sm',
          // 等待态：sunken 底 + ink 字、不降透明度（亮档对比达标，B5②）；禁用属性保留。
          waiting && 'bg-sunken text-ink disabled:opacity-100',
        )}
      >
        {busy
          ? t('auth.masterKey.verifying')
          : waiting
            ? t('auth.masterKey.wait', { duration: fmtDuration(retryAfter, locale) })
            : t('auth.login.submit')}
      </Button>
    </form>
  );
}
