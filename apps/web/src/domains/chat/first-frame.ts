/**
 * 首屏骨架判定（`q-frontend-realtime-roster` R2）。
 *
 * ## 要解决的问题（用户原话）
 * 「打开会话先只有 ask 卡、正文后到」—— 提问卡 / 许可卡来自**另一个数据源**
 * （`ask-answered` / 权限请求），它们先到就先画；而时间线还在取历史，于是首屏是
 * 「一张 ask 卡 + 大片空白」，正文几百毫秒后才补上。这在观感上等于「这会话是空的 /
 * 卡住了」，而实际上只是**正文未就绪**。
 *
 * ## 收口口径
 * 只要「时间线里一条条目都没有」且「还没拿到 detail（或正在取历史）」且「没出错」，
 * 就先给骨架；一旦拿到内容就不再换屏（重连 / 重订阅时实时内容还在，换屏本身就是闪烁）。
 * 同时有 `FIRST_FRAME_SKELETON_TIMEOUT_MS` 放行：真·空会话（detail 永远不来）不能
 * 永远停在骨架上。
 *
 * ## 边界
 * 本判定**不改变任何取数行为**，只决定「空窗期画什么」。ask/许可卡照常渲染 —— 它们
 * 与骨架同屏，而不是被骨架挤掉。
 *
 * @module domains/chat/first-frame
 */

import { useEffect, useRef, useState } from 'react';

/** 骨架最长挂多久（超过就放行到 EmptyState，避免「一直转圈」）。 */
export const FIRST_FRAME_SKELETON_TIMEOUT_MS = 8_000;

export interface FirstFrameSkeletonInput {
  /** 正在取历史（`hydrating`）。 */
  hydrating: boolean;
  /** 会话 detail 已经到手（`detailSessionId !== undefined`）。 */
  detailLoaded: boolean;
  /** 时间线里是否已有内容（`hasTranscript`）。 */
  hasTranscript: boolean;
  /** 已物化条目数（`items.length`）。 */
  itemCount: number;
  /** 取历史的错误（有错时交给 ErrorState，不挂骨架）。 */
  hydrateError: string | undefined;
  /** 已经超时（见 {@link useFirstFrameTimeout}）。 */
  timedOut: boolean;
}

/**
 * 纯函数：首屏是否该画骨架。顺序＝先排除「不该画的」，再排除「有内容的」，最后判在途。
 */
export function shouldShowFirstFrameSkeleton(input: FirstFrameSkeletonInput): boolean {
  // 出错 ⇒ ErrorState 负责，骨架会把错误盖住。
  if (input.hydrateError !== undefined) return false;
  // 已经有内容 / 有转录 ⇒ 一律不换屏（否则重连会闪）。
  if (input.hasTranscript || input.itemCount > 0) return false;
  // 空窗太久 ⇒ 放行，让 EmptyState 说话。
  if (input.timedOut) return false;
  // 在途：正在取历史，或 detail 还没到（首帧最常见的就是这个）。
  return input.hydrating || !input.detailLoaded;
}

/**
 * 「空窗已经持续超过 `ms`」的布尔位；`active` 变 false 会立刻复位。
 *
 * 用 `setTimeout` 而不是 `setInterval`：只需要翻一次。
 */
export function useFirstFrameTimeout(
  active: boolean,
  ms = FIRST_FRAME_SKELETON_TIMEOUT_MS,
): boolean {
  const [timedOut, setTimedOut] = useState(false);
  const activeRef = useRef(active);
  activeRef.current = active;
  useEffect(() => {
    if (!active) {
      setTimedOut(false);
      return;
    }
    const timer = window.setTimeout(() => {
      if (activeRef.current) setTimedOut(true);
    }, ms);
    return () => window.clearTimeout(timer);
  }, [active, ms]);
  return timedOut;
}
