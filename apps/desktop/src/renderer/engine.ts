/**
 * 引擎状态页脚本（壳自有页面，非 webui）。经 preload 桥读引擎状态投影 +
 * 发起启动/停止/重启（变更类，主进程侧 senderFrame 闸在壳自有页）。
 * 无桥（理论上不可能——preload 恒注入）时页面明示不可用，不静默假成功。
 *
 * classic script 非模块（IIFE）：tsc CJS exports boilerplate 在浏览器未定义
 * （B1 live 验实证）；类型经 renderer/bridge.d.ts ambient 全局共享。
 *
 * @module @vessel-agent/desktop/renderer/engine
 */

(() => {
  function el<T extends HTMLElement>(id: string): T {
    const node = document.getElementById(id);
    if (node === null) throw new Error(`engine page missing #${id}`);
    return node as T;
  }

  function phaseLabel(state: DesktopEngineState): {
    text: string;
    tone: 'ok' | 'busy' | 'err' | '';
  } {
    switch (state.phase) {
      case 'running':
        return { text: '引擎运行中（壳管理）——正在进入 Web 控制台…', tone: 'ok' };
      case 'adopted':
        return {
          text: '引擎运行中（外部/CLI 启动，壳只连接）——正在进入 Web 控制台…',
          tone: 'ok',
        };
      case 'starting':
        return { text: '引擎启动中…（首次启动需初始化数据根，请稍候）', tone: 'busy' };
      case 'stopping':
        return { text: '引擎停止中（优雅 drain，活跃会话收口后退出）…', tone: 'busy' };
      case 'error':
        return { text: '引擎异常', tone: 'err' };
      default:
        return { text: '引擎未启动', tone: '' };
    }
  }

  async function main(): Promise<void> {
    const bridge = window.vesselDesktop;
    const dot = el<HTMLSpanElement>('phase-dot');
    const label = el<HTMLSpanElement>('phase-label');
    const errorEl = el<HTMLParagraphElement>('error');
    const startBtn = el<HTMLButtonElement>('start');
    const stopBtn = el<HTMLButtonElement>('stop');
    const restartBtn = el<HTMLButtonElement>('restart');
    const logTail = el<HTMLPreElement>('log-tail');
    const logDetails = el<HTMLDetailsElement>('log-details');
    const footer = el<HTMLParagraphElement>('footer');

    if (bridge === undefined) {
      errorEl.hidden = false;
      errorEl.textContent = '桌面桥不可用（preload 未注入）——请重装或报告问题。';
      startBtn.disabled = true;
      stopBtn.disabled = true;
      restartBtn.disabled = true;
      return;
    }

    const settings = await bridge.getSettings();
    footer.textContent = `Vessel 桌面版 ${settings.appVersion} · ${settings.platform}`;

    // 加载失败回跳时带的错误（did-fail-load query）。
    const loadError = new URLSearchParams(window.location.search).get('error');
    if (loadError !== null && loadError !== '') {
      errorEl.hidden = false;
      errorEl.textContent = `页面加载失败：${loadError}`;
    }

    const render = (state: DesktopEngineState): void => {
      const phase = phaseLabel(state);
      label.textContent = phase.text;
      dot.className = `dot ${phase.tone}`.trim();
      el<HTMLDListElement>('fact-datadir').textContent = state.dataDir || '—';
      el<HTMLDListElement>('fact-port').textContent = state.port > 0 ? String(state.port) : '—';
      el<HTMLDListElement>('fact-pid').textContent =
        state.pid !== undefined ? String(state.pid) : '—';
      el<HTMLDListElement>('fact-version').textContent = state.version ?? '—';
      el<HTMLDListElement>('fact-config').textContent = state.configPath || '—';
      errorEl.hidden = state.error === undefined || state.error === '';
      errorEl.textContent = state.error ?? '';
      logTail.textContent = state.logTail !== '' ? state.logTail : '（暂无输出）';
      if (state.phase === 'error' && state.logTail !== '') logDetails.open = true;
      // 按钮可用性：健康态禁启动；adopt 禁停/重启（谁 spawn 谁负责，K3）；
      // 在途操作全禁（幂等闸在主进程，页面同步明示）。
      const healthy = state.phase === 'running' || state.phase === 'adopted';
      const busy = state.phase === 'starting' || state.phase === 'stopping';
      startBtn.disabled = healthy || busy || !state.sidecarAvailable;
      stopBtn.disabled = state.phase !== 'running';
      restartBtn.disabled = state.phase !== 'running';
      if (!state.sidecarAvailable && !healthy) {
        errorEl.hidden = false;
        errorEl.textContent =
          (state.error !== undefined && state.error !== '' ? `${state.error}\n` : '') +
          '引擎运行时（sidecar）缺失：安装包不完整或开发态未准备（bun run scripts/sidecar.ts）。';
      }
    };

    const showError = (message: string): void => {
      errorEl.hidden = message === '';
      errorEl.textContent = message;
    };

    const act = (button: HTMLButtonElement, run: () => Promise<EngineActionResult>): void => {
      button.addEventListener('click', () => {
        void (async () => {
          button.disabled = true;
          showError('');
          try {
            const result = await run();
            if (!result.ok) showError(result.error ?? '操作失败');
          } catch (error) {
            showError(error instanceof Error ? error.message : String(error));
          }
          // 状态推送会刷新按钮可用性；此处不手动恢复（render 单源）。
        })();
      });
    };
    act(startBtn, () => bridge.engineStart());
    act(stopBtn, () => bridge.engineStop());
    act(restartBtn, () => bridge.engineRestart());

    render(await bridge.getEngineState());
    bridge.onEngineState(render);
  }

  void main();
})();
