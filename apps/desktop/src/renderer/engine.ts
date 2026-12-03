/**
 * 引擎管理高级页脚本（file://，§2.5 裁准解）：真 start/stop/restart 在此
 * （变更类 IPC senderFrame 闸放行）；状态机可用性 + tooltip 说明原因；
 * 技术事实归「高级诊断」默认折叠（S5 唯一归处）；主表面人话状态。
 * 非启动屏——入口：webui 设置引擎节 / tray / 菜单 / splash 错误态。
 *
 * classic script 非模块（IIFE）；类型经 renderer/bridge.d.ts ambient 共享。
 *
 * @module @vessel-agent/desktop/renderer/engine
 */

(() => {
  const zh = (navigator.language || 'en').toLowerCase().startsWith('zh');
  const T = {
    title: zh ? '引擎' : 'Engine',
    diag: zh ? '高级诊断' : 'Advanced diagnostics',
    remote: zh ? '连接远端网关…' : 'Connect to a remote gateway…',
    remoteDesc: zh
      ? '开发者模式可手动连接任意 gateway（CLI 已启动的引擎会自动被识别）。'
      : 'Developer mode: connect to any gateway manually (a running CLI engine is auto-detected).',
    remoteLink: zh ? '打开连接设置…' : 'Open connection settings…',
    start: zh ? '启动引擎' : 'Start engine',
    stop: zh ? '停止引擎' : 'Stop engine',
    restart: zh ? '重启引擎' : 'Restart engine',
    checking: zh ? '检测中…' : 'Checking…',
    noBridge: zh
      ? '桌面桥不可用（preload 未注入）——请重装或报告问题。'
      : 'Desktop bridge unavailable.',
    sidecarMissing: zh
      ? '引擎运行时（sidecar）缺失：安装包不完整或开发态未准备。'
      : 'Engine runtime (sidecar) missing: incomplete install or dev staging not prepared.',
    phases: {
      running: zh ? '引擎运行中' : 'Engine running',
      adopted: zh ? '引擎运行中（外部启动）' : 'Engine running (external)',
      starting: zh ? '引擎启动中…' : 'Starting engine…',
      stopping: zh ? '引擎停止中…' : 'Stopping engine…',
      error: zh ? '引擎异常' : 'Engine error',
      absent: zh ? '引擎已停止' : 'Engine stopped',
    } as Record<string, string>,
    descs: {
      running: zh
        ? '桌面壳自动管理本地引擎，无需手动操作。'
        : 'Managed automatically by the desktop shell.',
      adopted: zh
        ? '引擎由外部（CLI）启动，壳只连接不管理（谁启动谁负责）。'
        : 'Started externally (CLI); the shell only connects (owner manages it).',
      starting: zh
        ? '首次启动需初始化数据根，请稍候。'
        : 'First start initializes the data root; please wait.',
      stopping: zh
        ? '优雅 drain：活跃会话收口后退出。'
        : 'Graceful drain: active sessions finish first.',
      error: zh
        ? '详情见下方诊断；可重试或检查日志。'
        : 'See diagnostics below; retry or check logs.',
      absent: zh ? '点击「启动引擎」恢复本地引擎。' : 'Click "Start engine" to bring it back.',
    } as Record<string, string>,
    reasons: {
      healthyStart: zh ? '引擎已在运行' : 'Engine already running',
      busy: zh ? '引擎操作进行中' : 'Engine operation in progress',
      adoptStop: zh
        ? '外部启动的引擎不由壳停止（谁启动谁负责）'
        : 'Externally started engine is not stopped by the shell',
      notRunning: zh ? '引擎未在运行' : 'Engine not running',
      noSidecar: zh ? '引擎运行时缺失' : 'Engine runtime missing',
    },
  };

  function el<T extends HTMLElement>(id: string): T {
    const node = document.getElementById(id);
    if (node === null) throw new Error(`engine page missing #${id}`);
    return node as T;
  }

  // S4 禁破图：onerror 兜底 monogram。
  for (const img of Array.from(document.images)) {
    img.addEventListener('error', () => {
      const span = document.createElement('span');
      span.innerHTML =
        '<svg viewBox="0 0 64 64" width="22" height="22" role="img" aria-label="Vessel"><rect width="64" height="64" rx="14" fill="currentColor" opacity="0.12"/><text x="32" y="42" text-anchor="middle" font-size="30" font-family="sans-serif" fill="currentColor">V</text></svg>';
      const svg = span.firstElementChild;
      if (svg !== null) img.replaceWith(svg);
    });
  }

  async function main(): Promise<void> {
    const bridge = window.vesselDesktop;
    el<HTMLHeadingElement>('engine-title').textContent = T.title;
    el<HTMLElement>('diag-summary').textContent = T.diag;
    el<HTMLElement>('remote-summary').textContent = T.remote;
    el<HTMLParagraphElement>('remote-desc').textContent = T.remoteDesc;
    el<HTMLAnchorElement>('remote-link').textContent = T.remoteLink;
    const startBtn = el<HTMLButtonElement>('start');
    const stopBtn = el<HTMLButtonElement>('stop');
    const restartBtn = el<HTMLButtonElement>('restart');
    startBtn.textContent = T.start;
    stopBtn.textContent = T.stop;
    restartBtn.textContent = T.restart;

    const dot = el<HTMLSpanElement>('phase-dot');
    const label = el<HTMLSpanElement>('phase-label');
    const desc = el<HTMLParagraphElement>('phase-desc');
    const errorEl = el<HTMLParagraphElement>('error');
    const facts = el<HTMLDivElement>('diag-facts');
    const logTail = el<HTMLDivElement>('log-tail');
    const footer = el<HTMLParagraphElement>('footer');

    if (bridge === undefined) {
      errorEl.hidden = false;
      errorEl.textContent = T.noBridge;
      startBtn.disabled = true;
      stopBtn.disabled = true;
      restartBtn.disabled = true;
      return;
    }

    const settings = await bridge.getSettings();
    footer.textContent = `Vessel ${settings.appVersion} · ${settings.platform}`;

    const render = (state: DesktopEngineState): void => {
      const tone =
        state.phase === 'running' || state.phase === 'adopted'
          ? 'ok'
          : state.phase === 'starting' || state.phase === 'stopping'
            ? 'busy'
            : state.phase === 'error'
              ? 'err'
              : '';
      dot.className = `dot ${tone}`.trim();
      label.textContent = T.phases[state.phase] ?? T.checking;
      desc.textContent = T.descs[state.phase] ?? '';
      errorEl.hidden = state.error === undefined || state.error === '';
      errorEl.textContent = state.error ?? '';

      // 状态机可用性 + tooltip 原因（§2.5）。
      const healthy = state.phase === 'running' || state.phase === 'adopted';
      const busy = state.phase === 'starting' || state.phase === 'stopping';
      startBtn.disabled = healthy || busy || !state.sidecarAvailable;
      startBtn.title = healthy
        ? T.reasons.healthyStart
        : busy
          ? T.reasons.busy
          : !state.sidecarAvailable
            ? T.reasons.noSidecar
            : '';
      stopBtn.disabled = state.phase !== 'running';
      stopBtn.title =
        state.phase === 'adopted'
          ? T.reasons.adoptStop
          : state.phase !== 'running'
            ? T.reasons.notRunning
            : '';
      restartBtn.disabled = state.phase !== 'running';
      restartBtn.title = restartBtn.disabled
        ? state.phase === 'adopted'
          ? T.reasons.adoptStop
          : T.reasons.notRunning
        : '';

      if (!state.sidecarAvailable && !healthy) {
        errorEl.hidden = false;
        errorEl.textContent =
          (state.error !== undefined && state.error !== '' ? `${state.error}\n` : '') +
          T.sidecarMissing;
      }

      // S5：技术事实唯一归处——诊断折叠区（默认折叠，HTML 无 open）。
      facts.textContent = [
        `phase: ${state.phase}`,
        `dataDir: ${state.dataDir}`,
        `port: ${state.port}`,
        `pid: ${state.pid ?? '—'}`,
        `version: ${state.version ?? '—'}`,
        `config: ${state.configPath}`,
        `restarts: ${state.restartCount}`,
        `sidecar: ${state.sidecarAvailable ? 'ok' : 'missing'}`,
      ].join('\n');
      logTail.textContent = state.logTail !== '' ? state.logTail : '—';
    };

    const act = (button: HTMLButtonElement, run: () => Promise<EngineActionResult>): void => {
      button.addEventListener('click', () => {
        void (async () => {
          button.disabled = true;
          try {
            const result = await run();
            if (!result.ok) {
              errorEl.hidden = false;
              errorEl.textContent = result.error ?? 'operation failed';
            }
          } catch (error) {
            errorEl.hidden = false;
            errorEl.textContent = error instanceof Error ? error.message : String(error);
          }
          // 状态推送刷新可用性（render 单源）。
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
