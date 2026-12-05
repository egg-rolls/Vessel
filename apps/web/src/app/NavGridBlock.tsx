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
  /**
   * 已固定到底导（q-mine-pin-indicator）：显右上 12px thumbtack 角标（恒 --faint，
   * 装饰性 aria-hidden）+ aria-label 追加「已固定到底导」。缺省不渲染 ⇒ picker grid 零改。
   * 判定不在本组件：调用方按底导 tabs 单源派生后传入（MinePage）。
   */
  pinned?: boolean;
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
  pinned = false,
}: NavGridBlockProps) {
  const countText = count !== undefined && count > 0 ? t('nav.count', { count }) : undefined;
  const pinnedText = pinned ? t('mobile.bottomNav.pinnedToNav') : undefined;
  const accessibleName = [ariaLabel ?? label, pinnedText, countText].filter(Boolean).join(' · ');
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
      {/* 角标行槽（top/right 4、gap 4、槽高 20 = CountBadge h-5）：pin 在左、计数保持最右；
          无 pin 时行槽只含 CountBadge 且右对齐 ⇒ 与原「自身 absolute top-1 right-1」像素等价。 */}
      {(pinned || (count !== undefined && count > 0)) && (
        <span className="absolute top-1 right-1 flex min-h-5 items-center gap-1">
          {pinned && (
            <span className="inline-flex h-5 flex-none items-center text-faint" aria-hidden="true">
              <svg
                viewBox="3 2 10 12"
                className="size-3"
                fill="none"
                aria-hidden="true"
                focusable="false"
              >
                <path
                  d="M4 2h8v2h-1.5v3.6L12.5 10H8.75v4h-1.5v-4H3.5l2-2.4V4H4z"
                  fill="currentColor"
                  stroke="none"
                />
              </svg>
            </span>
          )}
          {count !== undefined && count > 0 && (
            <CountBadge
              count={count}
              label={countText ?? label}
              tone={active ? 'accent' : 'muted'}
            />
          )}
        </span>
      )}
    </button>
  );
}
