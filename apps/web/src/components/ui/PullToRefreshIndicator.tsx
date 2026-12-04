/**
 * 下拉刷新指示器（q-mobile-ui-restructure M4 / D-U4）——复用既有 vela-loading
 * sprite 轨（与 LoadingState 同一资产/动画，仅缩小尺寸），非新视觉语言。
 * 高度 = 阻力衰减位移（rubber-band）；刷新中固定高度 + sprite 踏步。
 * light/dark 双 img 由 feedback.css 主题档切换（与 States.tsx 同口径）。
 */
import velaLoading from '../../assets/mascot/vela-loading-128x64.png';
import velaLoadingDark from '../../assets/mascot/vela-loading-dark-128x64.png';
import { t } from '../../i18n';
import type { PullToRefreshState } from './usePullToRefresh';

/** 刷新中指示器固定高度（px）。 */
const REFRESH_HEIGHT = 48;

export function PullToRefreshIndicator({ state }: { state: PullToRefreshState }) {
  const { distance, ready, refreshing } = state;
  const height = refreshing ? REFRESH_HEIGHT : distance;
  if (height <= 0) return null;
  return (
    <div className="pull-refresh" style={{ height }} role="status" aria-live="polite">
      <div
        className="pull-refresh-spinner"
        style={{ opacity: refreshing ? 1 : Math.min(1, distance / 60) }}
        aria-hidden="true"
      >
        <div
          className="vela-loading vela-light"
          style={{ backgroundImage: `url(${velaLoading})` }}
        />
        <div
          className="vela-loading vela-dark"
          style={{ backgroundImage: `url(${velaLoadingDark})` }}
        />
      </div>
      <span className="sr-only">
        {refreshing
          ? t('common.loading')
          : ready
            ? t('mobile.pull.release')
            : t('mobile.pull.pull')}
      </span>
    </div>
  );
}
