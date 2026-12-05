import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { t } from '../i18n';
import { iconButtonClass, Tooltip } from './Tooltip';
import { cn } from './ui/cn';

export interface ActionMenuItem {
  id: string;
  label: string;
  danger?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

/**
 * 行级 `⋯` 菜单：aria-haspopup/expanded、方向键移动、Enter 执行、
 * Esc/点击外部关闭并把焦点还给触发按钮。
 */
export function ActionMenu({
  label = t('common.moreActions'),
  items,
  disabled = false,
  className,
  trigger,
  open: openProp,
  onOpenChange,
}: {
  label?: string;
  items: readonly ActionMenuItem[];
  disabled?: boolean;
  /** 追加到触发器容器的布局 / 显隐类（如列表 hover 显隐）。 */
  className?: string;
  /** 触发器内容（缺省 ⋯）：q-tool-card-slot 复制菜单用 copy 图标，形态不变。 */
  trigger?: ReactNode;
  /** 受控 open（q-mobile-ui-restructure M5 长按触发）；缺省 = 内部态（桌面 hover ⋯ 逐字不变）。 */
  open?: boolean;
  /** 受控 open 变更回调（与 open 配对；缺省不通知）。 */
  onOpenChange?: (open: boolean) => void;
}) {
  const [internalOpen, setInternalOpen] = useState(false);
  const controlled = openProp !== undefined;
  const open = controlled ? openProp : internalOpen;
  const setOpen = (next: boolean | ((value: boolean) => boolean)) => {
    const value = typeof next === 'function' ? next(open) : next;
    if (!controlled) setInternalOpen(value);
    onOpenChange?.(value);
  };
  // effect 内读最新 setOpen（ref 镜像）：deps 仍只 [open]，不随每渲染重建监听。
  const setOpenRef = useRef(setOpen);
  setOpenRef.current = setOpen;
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    const menu = menuRef.current;
    const buttons = () => [
      ...(menu?.querySelectorAll<HTMLButtonElement>('button:not([disabled])') ?? []),
    ];
    buttons()[0]?.focus();

    const onPointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (menu?.contains(target) || buttonRef.current?.contains(target)) return;
      setOpenRef.current(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpenRef.current(false);
        buttonRef.current?.focus();
        return;
      }
      const list = buttons();
      if (list.length === 0) return;
      const index = list.indexOf(document.activeElement as HTMLButtonElement);
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        list[(index + 1 + list.length) % list.length]?.focus();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        list[(index - 1 + list.length) % list.length]?.focus();
      } else if (event.key === 'Home') {
        event.preventDefault();
        list[0]?.focus();
      } else if (event.key === 'End') {
        event.preventDefault();
        list[list.length - 1]?.focus();
      }
    };
    // pointerdown（非 mousedown）：移动长按开菜单后，松手合成的兼容性 mousedown
    // 不再误关菜单（真实 pointerdown 才判外点）；桌面外点关闭语义不变。
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <span className={cn('relative inline-flex flex-none', className)}>
      <Tooltip label={label}>
        <button
          ref={buttonRef}
          type="button"
          className={iconButtonClass}
          aria-label={label}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          disabled={disabled}
          onClick={() => setOpen((value) => !value)}
        >
          {trigger ?? <span aria-hidden="true">⋯</span>}
        </button>
      </Tooltip>
      {open && (
        <div
          ref={menuRef}
          id={menuId}
          className="absolute right-0 top-full z-20 mt-1 flex min-w-40 flex-col rounded-lg bg-raised p-1 shadow-elev-3"
          role="menu"
          aria-label={label}
        >
          {items.map((item) => (
            <button
              key={item.id}
              type="button"
              className={cn(
                'rounded-md bg-transparent px-2.5 py-2 text-left text-sm text-ink transition-colors hover:bg-hover disabled:opacity-45 pointer-coarse:min-h-touch',
                item.danger && 'text-danger hover:bg-danger-soft',
              )}
              role="menuitem"
              disabled={item.disabled}
              onClick={() => {
                setOpen(false);
                item.onSelect();
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </span>
  );
}
