/**
 * 下拉刷新（q-mobile-ui-restructure M4 / D-U4）——移动列表根页 touch 手势。
 *
 * rubber-band 阈值防误触：只在滚动容器 scrollTop===0 且单指向下拉时接管；
 * 位移经阻力系数衰减（rubber-band），越过阈值松手才真重拉（onRefresh 由调用方
 * 接既有 force 重取轨——会话 retryLoad / 团队 refreshCurrent，非仅 spinner）。
 * 横向主导 / 滚动中 / 多指一律取消，防滚动误触。spinner 视觉复用既有 vela-loading 轨。
 *
 * 纯 wiring hook（非新容器/组件面）：touch 监听 passive:false 才能 preventDefault
 * 抑制原生 overscroll；enabled=false（桌面/抽屉档）零监听零回归。
 */
import { type RefObject, useEffect, useRef, useState } from 'react';

/** 松手触发阈值（阻力衰减后的 px）。 */
const TRIGGER_PX = 60;
/** 下拉位移上限（阻力衰减后）。 */
const MAX_PX = 92;
/** rubber-band 阻力系数：手指位移 × 系数 = 视觉位移（越拉越沉）。 */
const RESISTANCE = 0.5;
/** 判定横向主导的斜率闸（|dx| > |dy| × 系数 ⇒ 取消，交给原生横滚/缘手势）。 */
const HORIZONTAL_RATIO = 1.2;

export interface PullToRefreshState {
  /** 阻力衰减后的下拉位移（px），驱动指示器高度。 */
  distance: number;
  /** 已越过阈值（松手即刷新）——指示器「释放刷新」态。 */
  ready: boolean;
  /** 正在重拉（onRefresh 进行中）。 */
  refreshing: boolean;
}

export function usePullToRefresh(
  scrollRef: RefObject<HTMLElement | null>,
  onRefresh: () => void | Promise<void>,
  enabled: boolean,
): PullToRefreshState {
  const [distance, setDistance] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const startY = useRef<number | null>(null);
  const startX = useRef(0);
  const tracking = useRef(false);
  const busy = useRef(false);
  // touchend 读最新位移判阈值（ref 镜像，避免 distance 进 deps 致手势中重订阅丢事件）。
  const distanceRef = useRef(0);
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !enabled) return;

    const reset = () => {
      tracking.current = false;
      startY.current = null;
      distanceRef.current = 0;
      setDistance(0);
    };

    const onTouchStart = (event: TouchEvent) => {
      if (busy.current || event.touches.length !== 1) return;
      // 只在列表顶端接管；非顶端交给原生滚动。
      if (el.scrollTop > 0) return;
      const touch = event.touches[0];
      if (!touch) return;
      startY.current = touch.clientY;
      startX.current = touch.clientX;
      tracking.current = true;
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!tracking.current || startY.current === null) return;
      const touch = event.touches[0];
      if (!touch) return;
      const dy = touch.clientY - startY.current;
      const dx = touch.clientX - startX.current;
      // 横向主导 / 上拉 / 已滚离顶端 ⇒ 取消（防滚动误触）。
      if (Math.abs(dx) > Math.abs(dy) * HORIZONTAL_RATIO || dy <= 0 || el.scrollTop > 0) {
        reset();
        return;
      }
      // 下拉接管：抑制原生 overscroll，rubber-band 衰减位移。
      if (event.cancelable) event.preventDefault();
      const next = Math.min(MAX_PX, dy * RESISTANCE);
      distanceRef.current = next;
      setDistance(next);
    };

    const onTouchEnd = () => {
      if (!tracking.current) return;
      const reached = distanceRef.current >= TRIGGER_PX;
      reset();
      if (!reached || busy.current) return;
      busy.current = true;
      setRefreshing(true);
      void Promise.resolve(onRefreshRef.current()).finally(() => {
        busy.current = false;
        setRefreshing(false);
      });
    };

    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    el.addEventListener('touchend', onTouchEnd);
    el.addEventListener('touchcancel', reset);
    return () => {
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      el.removeEventListener('touchcancel', reset);
    };
    // deps 稳定（distance 走 ref 镜像）：手势进行中不重订阅，防丢 touch 事件。
  }, [scrollRef, enabled]);

  return { distance, ready: distance >= TRIGGER_PX, refreshing };
}
