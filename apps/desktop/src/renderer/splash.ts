/**
 * 壳 splash 脚本（冻结规范 §2.3，D-D 裁可）：短暂品牌过渡，非首屏墙。
 * 正常态零输入零按钮零技术事实；引擎 ready ⇒ 主进程 navigate 自动消失。
 * 错误态 fail-loud 一行人话（i18n）+ 重试/引擎设置 linklike；raw 详情归
 * 引擎管理页诊断折叠（S5，splash 不 dump）。
 *
 * classic script 非模块（IIFE）；类型经 renderer/bridge.d.ts ambient 共享。
 *
 * @module @vessel-agent/desktop/renderer/splash
 */

(() => {
  const zh = (navigator.language || 'en').toLowerCase().startsWith('zh');
  const TEXT = {
    starting: zh ? '正在启动引擎…' : 'Starting engine…',
    connecting: zh ? '正在连接…' : 'Connecting…',
    stopping: zh ? '正在停止引擎…' : 'Stopping engine…',
    error: zh ? '引擎启动失败' : 'Engine failed to start',
    stopped: zh ? '引擎已停止' : 'Engine stopped',
    loadError: zh ? '页面加载失败' : 'Page failed to load',
    retry: zh ? '重试' : 'Retry',
    engineSettings: zh ? '引擎设置' : 'Engine settings',
  };

  function el<T extends HTMLElement>(id: string): T {
    const node = document.getElementById(id);
    if (node === null) throw new Error(`splash missing #${id}`);
    return node as T;
  }

  // S4 禁破图：onerror 兜底内联 SVG monogram（非破图 glyph 裸露）。
  const MONOGRAM =
    '<svg viewBox="0 0 64 64" role="img" aria-label="Vessel"><rect width="64" height="64" rx="14" fill="currentColor" opacity="0.12"/><text x="32" y="42" text-anchor="middle" font-size="30" font-family="sans-serif" fill="currentColor">V</text></svg>';
  for (const img of Array.from(document.images)) {
    img.addEventListener('error', () => {
      const span = document.createElement('span');
      span.innerHTML = MONOGRAM;
      const svg = span.firstElementChild;
      if (svg !== null) {
        svg.setAttribute('width', img.className === 'splash-mark' ? '64' : '22');
        svg.setAttribute('height', img.className === 'splash-mark' ? '64' : '22');
        img.replaceWith(svg);
      }
    });
  }

  async function main(): Promise<void> {
    const bridge = window.vesselDesktop;
    const status = el<HTMLParagraphElement>('status');
    const spinner = el<HTMLDivElement>('spinner');
    const actions = el<HTMLDivElement>('actions');
    const retryBtn = el<HTMLButtonElement>('retry');
    const engineBtn = el<HTMLButtonElement>('open-engine');
    retryBtn.textContent = TEXT.retry;
    engineBtn.textContent = TEXT.engineSettings;

    const showError = (message: string): void => {
      status.textContent = message;
      status.style.color = 'var(--danger)';
      spinner.hidden = true;
      actions.hidden = false;
    };

    if (bridge === undefined) {
      showError(TEXT.loadError);
      return;
    }

    const render = (state: DesktopEngineState): void => {
      switch (state.phase) {
        case 'running':
        case 'adopted':
          status.textContent = TEXT.connecting;
          status.style.color = '';
          spinner.hidden = false;
          actions.hidden = true;
          break;
        case 'stopping':
          status.textContent = TEXT.stopping;
          break;
        case 'error':
          // 人话一行（raw 详情归引擎管理页诊断，S5）。
          showError(TEXT.error);
          break;
        case 'absent':
          status.textContent = TEXT.stopped;
          status.style.color = '';
          spinner.hidden = true;
          actions.hidden = false;
          break;
        default:
          status.textContent = TEXT.starting;
          status.style.color = '';
          spinner.hidden = false;
          actions.hidden = true;
      }
    };

    retryBtn.addEventListener('click', () => {
      actions.hidden = true;
      spinner.hidden = false;
      status.style.color = '';
      status.textContent = TEXT.starting;
      void bridge.engineRetry().then((result) => {
        if (!result.ok) showError(TEXT.error);
      });
    });
    engineBtn.addEventListener('click', () => {
      void bridge.openEnginePage();
    });

    // did-fail-load 回跳带的错误（webui 不可达）：人话一行，不 dump 码。
    const loadError = new URLSearchParams(window.location.search).get('error');
    if (loadError !== null && loadError !== '') {
      showError(TEXT.loadError);
    }

    render(await bridge.getEngineState());
    bridge.onEngineState(render);
  }

  void main();
})();
