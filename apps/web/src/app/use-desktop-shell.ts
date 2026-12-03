/**
 * 桌面壳桥消费 hook（additive，架构 A：浏览器态无桥 ⇒ 一切附加面不生效）。
 *
 * - useDesktopShell：壳态判定 + 平台（AppBar drag/内衬闸用，D-A）。
 * - useEngineState：引擎状态投影订阅（ambient chip / 设置引擎节用，§2.4/§2.5）；
 *   只读，永不含 token；浏览器态返回 undefined（面不渲染）。
 *
 * @module @vessel-agent/web/app/use-desktop-shell
 */

import { useEffect, useState } from 'react';

export function useDesktopShell(): { shell: boolean; platform: string } {
  const bridge = typeof window !== 'undefined' ? window.vesselDesktop : undefined;
  return { shell: bridge !== undefined, platform: bridge?.shellPlatform ?? '' };
}

export function useEngineState(): DesktopEngineStateProjection | undefined {
  const [state, setState] = useState<DesktopEngineStateProjection | undefined>(undefined);
  useEffect(() => {
    const bridge = window.vesselDesktop;
    if (bridge === undefined) return;
    let alive = true;
    void bridge.getEngineState().then((next) => {
      if (alive) setState(next);
    });
    const off = bridge.onEngineState((next) => setState(next));
    return () => {
      alive = false;
      off();
    };
  }, []);
  return state;
}
