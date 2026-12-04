/**
 * 卡片长按上下文手势（q-mobile-ui-restructure M5 / D-U5）——移动 ⋯ 的唯一入口。
 *
 * pointerdown hold ~500ms 触发 onLongPress（开 ActionMenu）+ navigator.vibrate(10)
 * additive（平台支持时）；move>10px / pointerup / pointercancel 取消。滚动取消天然
 * 由 pointercancel 承接（卡片 touch-action 默认 auto，浏览器接管滚动手势即发
 * pointercancel）。仅 touch/pen 触发——桌面 mouse 走 hover ⋯（响应式分治，不抢占
 * 会话卡拖拽到输入框的鼠标便捷入口）。
 *
 * 长按触发后抑制本次 click（onClickCapture）：松手不再误进聊天子路由。
 * 纯 wiring hook（非新容器/组件面）；enabled=false（桌面）零行为零回归。
 */
import {
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useRef,
} from 'react';

/** 长按触发时长（D-U5 ~500ms，真机窗校准候 canary）。 */
const HOLD_MS = 500;
/** 位移取消阈值（px）。 */
const MOVE_CANCEL_PX = 10;

export interface LongPressHandlers {
  onPointerDown: (event: ReactPointerEvent) => void;
  onPointerMove: (event: ReactPointerEvent) => void;
  onPointerUp: (event: ReactPointerEvent) => void;
  onPointerCancel: (event: ReactPointerEvent) => void;
  onClickCapture: (event: ReactMouseEvent) => void;
}

export function useLongPress(onLongPress: () => void, enabled: boolean): LongPressHandlers {
  const timer = useRef<number | null>(null);
  const origin = useRef<{ x: number; y: number } | null>(null);
  const fired = useRef(false);
  const callback = useRef(onLongPress);
  callback.current = onLongPress;

  const clear = useCallback(() => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    origin.current = null;
  }, []);

  const onPointerDown = useCallback(
    (event: ReactPointerEvent) => {
      if (!enabled || event.pointerType === 'mouse' || event.button !== 0) return;
      fired.current = false;
      origin.current = { x: event.clientX, y: event.clientY };
      clear();
      timer.current = window.setTimeout(() => {
        timer.current = null;
        fired.current = true;
        // 触觉反馈 additive：平台支持时轻振 10ms（reduced-motion 无关）。
        navigator.vibrate?.(10);
        callback.current();
      }, HOLD_MS);
    },
    [enabled, clear],
  );

  const onPointerMove = useCallback(
    (event: ReactPointerEvent) => {
      if (origin.current === null) return;
      const dx = event.clientX - origin.current.x;
      const dy = event.clientY - origin.current.y;
      if (Math.hypot(dx, dy) > MOVE_CANCEL_PX) clear();
    },
    [clear],
  );

  const onPointerUp = useCallback(() => clear(), [clear]);
  const onPointerCancel = useCallback(() => clear(), [clear]);

  const onClickCapture = useCallback((event: ReactMouseEvent) => {
    if (!fired.current) return;
    // 长按已开菜单：抑制本次松手 click，防误进子路由。
    fired.current = false;
    event.preventDefault();
    event.stopPropagation();
  }, []);

  return { onPointerDown, onPointerMove, onPointerUp, onPointerCancel, onClickCapture };
}
