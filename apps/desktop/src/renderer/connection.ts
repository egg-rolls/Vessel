/**
 * 连接设置页脚本（壳自有页面，非 webui）。经 preload 桥读写连接设置；
 * 无桥（理论上不可能——preload 恒注入）时页面明示不可用，不静默假成功。
 *
 * classic script 非模块（IIFE）：tsc CJS exports boilerplate 在浏览器未定义
 * （B1 live 验实证，P1 同症潜伏修复）；类型经 renderer/bridge.d.ts ambient 共享。
 *
 * @module @vessel-agent/desktop/renderer/connection
 */

(() => {
  // S4 禁破图：onerror 兜底 monogram（品牌资产路径失效时非破图 glyph 裸露）。
  for (const img of Array.from(document.images)) {
    img.addEventListener('error', () => {
      const span = document.createElement('span');
      span.innerHTML =
        '<svg viewBox="0 0 64 64" width="22" height="22" role="img" aria-label="Vessel"><rect width="64" height="64" rx="14" fill="currentColor" opacity="0.12"/><text x="32" y="42" text-anchor="middle" font-size="30" font-family="sans-serif" fill="currentColor">V</text></svg>';
      const svg = span.firstElementChild;
      if (svg !== null) img.replaceWith(svg);
    });
  }

  function el<T extends HTMLElement>(id: string): T {
    const node = document.getElementById(id);
    if (node === null) throw new Error(`connection page missing #${id}`);
    return node as T;
  }

  function statusText(state: DesktopConnectionState): string {
    switch (state.status) {
      case 'connected':
        return `壳原生面已连接：${state.nodeName ?? state.nodeId ?? ''} · 待处理 ${state.pendingCount} 条`;
      case 'connecting':
        return '壳原生面连接中…';
      case 'error':
        return `壳原生面连接失败：${state.error ?? '未知错误'}`;
      default:
        return '壳原生面未连接';
    }
  }

  async function main(): Promise<void> {
    const bridge = window.vesselDesktop;
    const urlInput = el<HTMLInputElement>('gateway-url');
    const tokenInput = el<HTMLInputElement>('platform-token');
    const tokenHint = el<HTMLParagraphElement>('token-hint');
    const notice = el<HTMLParagraphElement>('persistence-notice');
    const errorEl = el<HTMLParagraphElement>('error');
    const statusEl = el<HTMLParagraphElement>('status');
    const saveBtn = el<HTMLButtonElement>('save');
    const clearBtn = el<HTMLButtonElement>('clear-token');
    const footer = el<HTMLParagraphElement>('footer');

    if (bridge === undefined) {
      errorEl.hidden = false;
      errorEl.textContent = '桌面桥不可用（preload 未注入）——请重装或报告问题。';
      saveBtn.disabled = true;
      return;
    }

    const showError = (message: string): void => {
      errorEl.hidden = message === '';
      errorEl.textContent = message;
    };

    // 加载失败回跳时带的错误（did-fail-load query）。
    const loadError = new URLSearchParams(window.location.search).get('error');
    if (loadError !== null && loadError !== '') {
      showError(`页面加载失败：${loadError}`);
    }

    const settings = await bridge.getSettings();
    urlInput.value = settings.gatewayUrl;
    footer.textContent = `Vessel 桌面版 ${settings.appVersion} · ${settings.platform}`;

    // 分平台凭据持久化明示（brief 硬约束：mac 未签名版不记住凭据）。
    if (!settings.tokenPersistenceAvailable) {
      notice.hidden = false;
      notice.textContent =
        settings.platform === 'darwin'
          ? '未签名版不记住凭据：平台 token 只保存在内存，每次启动需重新输入。'
          : '当前桌面环境无系统密钥服务（libsecret/kwallet），凭据只保存在内存，每次启动需重新输入。';
    }
    if (settings.tokenPersisted) {
      tokenInput.placeholder = '已保存凭据（留空保持不变）';
      clearBtn.hidden = false;
    }

    const renderState = (state: DesktopConnectionState): void => {
      statusEl.textContent = statusText(state);
    };
    renderState(await bridge.getConnectionState());
    bridge.onConnectionState(renderState);

    saveBtn.addEventListener('click', () => {
      void (async () => {
        saveBtn.disabled = true;
        showError('');
        try {
          const token = tokenInput.value.trim();
          const result = await bridge.saveConnection({
            gatewayUrl: urlInput.value,
            // 留空 = 不动已存凭据；显式清除走「清除已存凭据」按钮。
            ...(token !== '' ? { token } : {}),
          });
          if (!result.ok) {
            showError(result.error ?? '保存失败');
            return;
          }
          tokenInput.value = '';
          if (result.persisted === false && token !== '') {
            notice.hidden = false;
            notice.textContent = '凭据已保存在内存（未持久化）：下次启动需重新输入。';
          }
          if (result.persisted === true) {
            clearBtn.hidden = false;
            tokenInput.placeholder = '已保存凭据（留空保持不变）';
          }
          // 保存成功 ⇒ 主进程已导航去 gateway；本页即将被替换，无需额外动作。
        } catch (error) {
          showError(error instanceof Error ? error.message : String(error));
        } finally {
          saveBtn.disabled = false;
        }
      })();
    });

    clearBtn.addEventListener('click', () => {
      void (async () => {
        const result = await bridge.saveConnection({
          gatewayUrl: urlInput.value === '' ? settings.gatewayUrl : urlInput.value,
          token: '',
        });
        if (result.ok) {
          clearBtn.hidden = true;
          tokenInput.placeholder = '本地回环匿名部署可留空';
          tokenHint.textContent = '已清除保存的凭据。';
        } else {
          showError(result.error ?? '清除失败');
        }
      })();
    });
  }

  void main();
})();
