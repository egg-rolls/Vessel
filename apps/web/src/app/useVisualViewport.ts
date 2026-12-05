import { useEffect } from 'react';

/**
 * iOS visual viewport：键盘弹出 / 收起时把可视高度写到根元素（`--vvh`），
 * 供 `--dock-max-h` 与 AppShell 根节点使用。不支持 `visualViewport` 的浏览器
 * 保持 CSS 里的 `100dvh` 回退。
 */
export function useVisualViewport(): void {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const root = document.documentElement;

    const update = () => {
      // scale<1（pinch 缩小）时夹到布局视口；键盘弹起 scale=1 时取值不变。
      const height = Math.min(viewport.height, window.innerHeight);
      root.style.setProperty('--vvh', `${Math.round(height)}px`);
      // 键盘 inset（q-mine-login-entry Q15，additive）：布局视口 − 可视高度 − 可视
      // 偏移，夹 ≥0；底置登录面落 backdrop padding-bottom（bottom 对 flex 子无效）。
      const inset = Math.max(0, window.innerHeight - height - viewport.offsetTop);
      root.style.setProperty('--kb-inset', `${Math.round(inset)}px`);
    };

    update();
    viewport.addEventListener('resize', update);
    viewport.addEventListener('scroll', update);
    return () => {
      viewport.removeEventListener('resize', update);
      viewport.removeEventListener('scroll', update);
      root.style.removeProperty('--vvh');
      root.style.removeProperty('--kb-inset');
    };
  }, []);
}
