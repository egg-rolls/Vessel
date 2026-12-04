/**
 * 移动方形菜单块（q-mobile-ui-restructure M2/M3）。
 *
 * 「我的」页分区 grid 与底导定制 picker 可添加 grid 共用的方形块变体（复用第一，
 * 勿双份维护）：DomainIcon 20px + label 11.5px（--size-sm），raised + radius-md，
 * min-h 72px（触控 ≥44px 富余），active = accent-soft + accent-ink（底导 active 同语义），
 * badge 复用既有计数轨（CountBadge）。无描边（边界靠底色差，DESIGN §3）。
 */
import type { ReactNode } from 'react';
import { DomainIcon } from '../components/DomainIcon';
import { CountBadge } from '../components/ui';
import { cn } from '../components/ui/cn';
import { t } from '../i18n';
import type { Domain } from './router';

export interface NavGridBlockProps {
  icon: Domain;
  label: string;
  active?: boolean;
  /** 待处理计数（复用既有计数轨）；缺省不渲染徽标。 */
  count?: number;
  /** 状态点（hub/gateway/pluginHost 四档语义）；缺省不渲染。 */
  status?: ReactNode;
  onClick: () => void;
  /** 可达名（缺省 = label）；计数/状态并入 aria-label。 */
  ariaLabel?: string;
  /** 禁用（picker 可添加集：已选/达 cap 时不可点）。 */
  disabled?: boolean;
}

export function NavGridBlock({
  icon,
  label,
  active = false,
  count,
  status,
  onClick,
  ariaLabel,
  disabled = false,
}: NavGridBlockProps) {
  const countText = count !== undefined && count > 0 ? t('nav.count', { count }) : undefined;
  const accessibleName = [ariaLabel ?? label, countText].filter(Boolean).join(' · ');
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-current={active ? 'page' : undefined}
      aria-label={accessibleName}
      className={cn(
        'relative flex min-h-[72px] flex-col items-center justify-center gap-1.5 rounded-md px-1 py-2 text-center transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-45',
        active
          ? 'bg-accent-soft text-accent-ink'
          : 'bg-raised text-muted hover:bg-hover hover:text-ink',
      )}
    >
      {/* DomainIcon 缺省 18px；移动方形块统一 20px（size-5），不改共享组件本体。 */}
      <span className="inline-flex flex-none [&_svg]:size-5" aria-hidden="true">
        <DomainIcon domain={icon} />
      </span>
      <span className="line-clamp-2 text-sm leading-tight break-all">{label}</span>
      {status}
      {count !== undefined && count > 0 && (
        <CountBadge
          className="absolute top-1 right-1"
          count={count}
          label={countText ?? label}
          tone={active ? 'accent' : 'muted'}
        />
      )}
    </button>
  );
}
