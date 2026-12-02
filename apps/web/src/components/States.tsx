import type { ReactNode } from 'react';
import velaMain from '../assets/mascot/vela-64.png';
import velaMainDark from '../assets/mascot/vela-dark-64.png';
import velaLoading from '../assets/mascot/vela-loading-128x64.png';
import velaLoadingDark from '../assets/mascot/vela-loading-dark-128x64.png';
import velaSad from '../assets/mascot/vela-sad-64.png';
import velaSadDark from '../assets/mascot/vela-sad-dark-64.png';
import velaWave from '../assets/mascot/vela-wave-64.png';
import velaWaveDark from '../assets/mascot/vela-wave-dark-64.png';
import { t } from '../i18n';
import { Button, cn } from './ui';

/** 状态块外壳：迁移后统一由 L1 token utilities 组成。 */
const stateShell = 'flex flex-col gap-2 rounded-md bg-sunken px-5 py-7';
/**
 * 居中空态（用户裁定）：图标 + 主文案 + 副文案 + 行动全部水平居中，
 * 与待批页「没有待批的提问」同一口径。错误 / 重试 / 空态卡统一走此样式；
 * LoadingState（骨架行需撑满宽度，仅 mascot+label 居中）与 StaleNotice（行内横条）除外。
 */
const stateCentered = 'items-center text-center';
const stateIcon = 'flex-none text-lg leading-none text-muted';
const stateTitle = 'font-serif text-lg leading-snug text-ink';
const stateDesc = 'max-w-prose text-md leading-relaxed text-muted wrap-anywhere';
const stateAction = 'mt-1 flex flex-wrap gap-2';

/**
 * 吉祥物插图槽（设计稿 nautilus-mascot-design §4）：Vela 像素资产是五态组件的
 * **槽位内容**，不是新组件、不改 props 契约。light/dark 双 img 由 CSS 按主题档
 * 切换（styles/components/feedback.css）；64px 原生资产整数倍（2×=128px）放大 +
 * image-rendering: pixelated 保像素锐利。装饰图 aria-hidden + alt=""；承载语义
 * 时 role="img" + 已翻译 aria-label（i18n 宿主 messages）。
 */
function VelaArt({
  light,
  dark,
  semantic = false,
  className,
}: {
  light: string;
  dark: string;
  semantic?: boolean;
  className?: string;
}) {
  // 属性显式书写（不 spread）：biome useAltText 静态可见 alt/aria-label。
  // 语义图 = 外层 span role="img"+已翻译 aria-label（img 元素自带 role 冗余，
  // biome noRedundantRoles）；内层 light/dark 双 img 装饰态 aria-hidden+alt=""。
  if (semantic) {
    return (
      <span role="img" aria-label={t('mascot.velaAlt')} className={cn('inline-flex', className)}>
        <img
          src={light}
          className="vela-art vela-light"
          width={128}
          height={128}
          aria-hidden="true"
          alt=""
        />
        <img
          src={dark}
          className="vela-art vela-dark"
          width={128}
          height={128}
          aria-hidden="true"
          alt=""
        />
      </span>
    );
  }
  return (
    <>
      <img
        src={light}
        className={cn('vela-art vela-light', className)}
        width={128}
        height={128}
        aria-hidden="true"
        alt=""
      />
      <img
        src={dark}
        className={cn('vela-art vela-dark', className)}
        width={128}
        height={128}
        aria-hidden="true"
        alt=""
      />
    </>
  );
}

/** 空态：居中吉祥物挥手插图 + 一句解释 + 一个主行动。 */
export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div className={cn('state-empty', stateShell, stateCentered)}>
      {/* 挥手欢迎（§4.3）：情绪软化不承载信息；mx-1+mb-4 补足插图四周留白 ≥24px */}
      <VelaArt light={velaWave} dark={velaWaveDark} className="mx-1 mb-4" />
      <p className={stateTitle}>{title}</p>
      {description && <p className={stateDesc}>{description}</p>}
      {action && <div className={stateAction}>{action}</div>}
    </div>
  );
}

/** 首次加载：带标签的占位行，不显示空态。 */
export function LoadingState({ label, rows = 3 }: { label?: string; rows?: number }) {
  return (
    <div className={cn('state-loading', stateShell)} aria-busy="true" aria-live="polite">
      {/* 页面级 loading 吉祥物（§4.2）：2 帧 sprite steps(2) 循环，reduced-motion 静态帧 0；
          行内小尺寸 loading 不用吉祥物（spinner 沿用）。装饰图 aria-hidden。 */}
      <div
        className="vela-loading vela-light self-center"
        style={{ backgroundImage: `url(${velaLoading})` }}
        aria-hidden="true"
      />
      <div
        className="vela-loading vela-dark self-center"
        style={{ backgroundImage: `url(${velaLoadingDark})` }}
        aria-hidden="true"
      />
      {/* label 与 mascot 中轴对齐：self-center 收缩盒居中 + text-center 断行居中；
          骨架行容器不加居中，保持撑满宽度（stateCentered 排除原因不变）。 */}
      <p className={cn(stateDesc, 'self-center text-center')}>{label ?? t('common.loading')}</p>
      <div className="mt-1.5 flex flex-col gap-2" aria-hidden="true">
        {Array.from({ length: Math.max(1, rows) }, (_, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: 固定数量的占位行
          <span className="skeleton-pulse h-3 rounded-full bg-sunken" key={index} />
        ))}
      </div>
    </div>
  );
}

/** 错误：居中难过态插图 + 摘要 + Retry；role=alert 但不抢焦点。title 缺省是通用加载失败文案。 */
export function ErrorState({
  message,
  onRetry,
  retryLabel,
  action,
  title,
}: {
  message: string;
  onRetry?: () => void;
  retryLabel?: string;
  action?: ReactNode;
  title?: string;
}) {
  return (
    <div
      className={cn('state-error', stateShell, stateCentered, 'bg-danger-soft text-danger')}
      role="alert"
    >
      {/* 难过态（§4.4）：同情不恐吓；吉祥物保持青族本色，错误语义由文案+tone 承担 */}
      <VelaArt light={velaSad} dark={velaSadDark} className="mx-1 mb-4" />
      <p className={cn(stateTitle, 'text-danger')}>{title ?? t('common.loadFailed')}</p>
      <p className={cn(stateDesc, 'font-mono text-sm text-danger')}>{message}</p>
      {(onRetry || action) && (
        <div className={stateAction}>
          {onRetry && <Button onClick={onRetry}>{retryLabel ?? t('common.retry')}</Button>}
          {action}
        </div>
      )}
    </div>
  );
}

/**
 * 能力未启用/无权限：原因 + 如何启用，不提供「重试」。内容同样水平居中。
 * `variant="page"` 用于整页能力页：额外垂直居中、主形象插图（语义图），不改变文字颜色。
 */
export function NotEnabledState({
  title,
  reason,
  hint,
  action,
  variant = 'inline',
}: {
  title: string;
  reason?: string;
  hint?: string;
  action?: ReactNode;
  variant?: 'inline' | 'page';
}) {
  const page = variant === 'page';
  return (
    <div
      className={cn(
        'state-not-enabled',
        stateShell,
        stateCentered,
        page && 'min-h-60 justify-center px-6 py-12',
      )}
    >
      {/* 整页能力页：主形象承载语义（role=img+已翻译 aria-label）；行内态保留 ? 图标 */}
      {page ? (
        <VelaArt light={velaMain} dark={velaMainDark} semantic className="mx-1 mb-4" />
      ) : (
        <span className={stateIcon} aria-hidden="true">
          ?
        </span>
      )}
      <p className={cn(stateTitle, page && 'text-xl')}>{title}</p>
      {reason && <p className={stateDesc}>{reason}</p>}
      {hint && <p className="font-mono text-sm text-faint">{hint}</p>}
      {action && <div className={stateAction}>{action}</div>}
    </div>
  );
}

/** 有旧数据但更新失败/离线：不阻塞内容；一次性提示可传 `onDismiss` 关闭。 */
export function StaleNotice({
  message,
  onRetry,
  onDismiss,
}: {
  message: string;
  onRetry?: () => void;
  onDismiss?: () => void;
}) {
  return (
    <div
      className="stale-notice flex flex-wrap items-center gap-2.5 rounded-sm bg-warn-soft px-3 py-2 text-sm text-warn"
      role="status"
    >
      <span className="flex-none text-lg leading-none text-warn" aria-hidden="true">
        !
      </span>
      {/* 提示正文可能带原始错误细节（长路径 / 长 URL / 长 mono 段）：在 flex 行里
          必须能收缩并断行，否则会把承载它的滚动容器撑出横向滚动条。 */}
      <span className="min-w-0 wrap-anywhere">{message}</span>
      {onRetry && (
        <Button variant="link" className="text-warn hover:text-warn" onClick={onRetry}>
          {t('common.refresh')}
        </Button>
      )}
      {onDismiss && (
        <Button
          variant="link"
          className="text-warn hover:text-warn"
          onClick={onDismiss}
          aria-label={t('common.closeNotice')}
        >
          {t('common.close')}
        </Button>
      )}
    </div>
  );
}
