import { type ReactNode, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { IconButton } from './Tooltip';
import { cn } from './ui/cn';

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * body 滚动锁用引用计数：嵌套弹窗（例如抽屉里的确认框）关闭内层时不能提前解锁。
 * overflow 用 `hidden`（不是 `clip`），保留桌面端滚动条宽度，避免布局跳动。
 */
let scrollLockCount = 0;
let previousBodyOverflow = '';

function lockBodyScroll(): void {
  if (typeof document === 'undefined') return;
  if (scrollLockCount === 0) {
    previousBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
  }
  scrollLockCount += 1;
}

function unlockBodyScroll(): void {
  if (typeof document === 'undefined' || scrollLockCount === 0) return;
  scrollLockCount -= 1;
  if (scrollLockCount === 0) document.body.style.overflow = previousBodyOverflow;
}

/**
 * 弹窗可访问性：初始焦点、Tab 焦点圈、Esc 关闭、关闭后恢复触发元素焦点。
 * 打开期间锁 body 滚动；返回容器 ref（挂到 dialog 元素上）。
 */
export function useModalA11y(onClose: () => void) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const root = containerRef.current;
    lockBodyScroll();
    const focusables = () =>
      root
        ? [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
            (element) => element.offsetParent !== null || element === document.activeElement,
          )
        : [];

    const preferred = root?.querySelector<HTMLElement>('[data-autofocus]');
    // 没有任何可聚焦元素时把焦点放到面板本身（tabIndex=-1），焦点不留在遮罩外。
    (preferred ?? focusables()[0] ?? root)?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const items = focusables();
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      previous?.focus();
      unlockBodyScroll();
    };
  }, []);

  return containerRef;
}

export type ModalSize = 'sm' | 'md' | 'lg' | 'xl';

const MODAL_WIDTH: Record<ModalSize, string> = {
  sm: 'max-w-modal-sm',
  md: 'max-w-modal-md',
  lg: 'max-w-modal-lg',
  xl: 'max-w-modal-xl',
};

export function ModalShell({
  id,
  label,
  describedBy,
  onClose,
  closeOnBackdrop = true,
  closeLabel,
  size = 'md',
  className = '',
  bodyClassName = '',
  align = 'center',
  overlayClassName = '',
  closeDisabled = false,
  children,
}: {
  /** 弹层的 DOM id：给触发按钮的 `aria-controls` 用（不传则没有 id）。 */
  id?: string;
  label: string;
  describedBy?: string;
  onClose: () => void;
  closeOnBackdrop?: boolean;
  /** 提供时在右上角渲染关闭按钮；不传则保持原有布局。 */
  closeLabel?: string;
  /** 语义宽度：sm 420 / md 620 / lg 760（tokens.css）。 */
  size?: ModalSize;
  className?: string;
  /** 追加到滚动主体容器的类；只在需要改滚动结构时传（如命令面板）。 */
  bodyClassName?: string;
  /**
   * backdrop 纵向对齐（additive，q-mine-login-entry Q14 裁①）：`end` = 底置
   * （items-end，移动登录面）；缺省 `center` 现行为不变。零新容器组件。
   */
  align?: 'center' | 'end';
  /** 追加到 backdrop 的类（additive）：如键盘 inset 落 padding-bottom（Q15）。 */
  overlayClassName?: string;
  /** 关闭钮可见禁用态（additive）：降透明度 + aria-disabled，点击拦截（验证中防半态）。 */
  closeDisabled?: boolean;
  children: ReactNode;
}) {
  const dialogRef = useModalA11y(onClose);
  // portal 到 body：抽屉 / 网格 / 任意 transform 祖先都不能成为 fixed 的包含块，
  // 也不会用 overflow 裁掉遮罩或对话框。
  const dialog = (
    // biome-ignore lint/a11y/noStaticElementInteractions: backdrop mousedown closes the modal
    <div
      className={cn(
        'modal-fade fixed inset-0 z-modal flex h-dvh w-screen justify-center overflow-y-auto overscroll-contain bg-scrim modal-pad',
        align === 'end' ? 'items-end' : 'items-center',
        overlayClassName,
      )}
      onMouseDown={(event) => {
        if (closeOnBackdrop && event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        id={id}
        className={cn(
          'modal-rise relative flex max-h-[min(86dvh,var(--modal-max-h))] w-full flex-col gap-3 overflow-hidden rounded-lg bg-raised p-5 shadow-elev-4 forced-colors:border max-compact:p-4',
          MODAL_WIDTH[size],
          className,
        )}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        aria-describedby={describedBy}
        tabIndex={-1}
      >
        <div
          className={cn(
            'flex min-h-0 flex-col gap-3 overflow-y-auto overscroll-contain p-1 -m-1',
            bodyClassName,
          )}
        >
          {children}
        </div>
        {closeLabel ? (
          <IconButton
            className={cn(
              'absolute right-2 top-2',
              closeDisabled && 'cursor-not-allowed opacity-45',
            )}
            label={closeLabel}
            aria-disabled={closeDisabled || undefined}
            onClick={() => {
              if (!closeDisabled) onClose();
            }}
          >
            ×
          </IconButton>
        ) : null}
      </div>
    </div>
  );
  return typeof document === 'undefined' ? dialog : createPortal(dialog, document.body);
}
