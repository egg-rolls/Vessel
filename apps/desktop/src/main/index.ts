/**
 * Vessel 桌面壳主进程入口（架构 A：顶层窗口加载 gateway 托管 webui）。
 *
 * 编排面：单实例锁 → 窗口（bounds 记忆/导航守卫）→ 菜单/tray（pending 计数）→
 * OS 通知桥 → 壳 gateway 连接（平台 token，ADR-101）→ IPC 最小桥 → auto-update
 * （Win Squirrel / mac+Linux 检查新版降级）。apps/web 与 packages/serve 零改动。
 *
 * 窗口生命周期：tray 常驻，关窗不退出（后台收通知）；tray/dock 再开时重建窗口。
 * IPC handler 与通知桥只注册一次，经窗口 getter 解析当前窗口（防重复注册/监听器泄漏）。
 *
 * @module @vessel-agent/desktop/main
 */

import { join } from 'node:path';
import { app, type BrowserWindow, dialog, Menu } from 'electron';
import { EngineSupervisor } from './engine';
import { ShellGateway } from './gateway';
import { registerIpcHandlers } from './ipc';
import { buildAppMenu } from './menu';
import { attachNotificationBridge } from './notifications';
import { checkGatewayUrl, isLoopbackHostname } from './security';
import { loadSettings, loadToken } from './settings-store';
import { ShellTray } from './tray';
import { checkForUpdatesManual, startUpdateLoop } from './updater';
import {
  connectionPagePath,
  createMainWindow,
  enginePagePath,
  focusAndNavigate,
  navigateToGateway,
} from './window';

// 单实例：第二实例聚焦既有窗口退出（大厂级桌面基本体验）。
// 实例隔离钩子（dev/验证用，缺省行为不变）：VESSEL_DESKTOP_INSTANCE_SUFFIX
// 非空 ⇒ userData 加后缀（锁键＝取锁时 userData，故须在取锁前设）。
const instanceSuffix = process.env.VESSEL_DESKTOP_INSTANCE_SUFFIX ?? '';
if (instanceSuffix !== '') {
  app.setPath('userData', join(app.getPath('appData'), `vessel-desktop${instanceSuffix}`));
}
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.setName('Vessel');
  // dev/packaged 统一 userData 目录名（dev 态 package name 是 @vessel-agent/desktop）。
  app.setPath('userData', join(app.getPath('appData'), `vessel-desktop${instanceSuffix}`));

  let mainWindow: BrowserWindow | undefined;
  const getWindow = (): BrowserWindow | undefined =>
    mainWindow !== undefined && !mainWindow.isDestroyed() ? mainWindow : undefined;

  const ensureWindow = (): BrowserWindow => {
    const existing = getWindow();
    if (existing !== undefined) return existing;
    const win = createMainWindow();
    mainWindow = win;
    win.on('closed', () => {
      mainWindow = undefined;
    });
    // B1：引擎已健康（'ready' 先于窗口重建触发）⇒ 直进 webui，不滞引擎页。
    const engineUrl = engine.getState().gatewayUrl;
    if (engineUrl !== '') navigateToGateway(win, engineUrl);
    return win;
  };

  const gateway = new ShellGateway();
  const engine = new EngineSupervisor();
  let tray: ShellTray | undefined;

  const showConnectionSettings = (): void => {
    void ensureWindow().loadFile(connectionPagePath());
  };

  const showEngineStatus = (): void => {
    void ensureWindow().loadFile(enginePagePath());
  };

  const showPending = (): void => {
    focusAndNavigate(ensureWindow(), '#/pending');
  };

  app.on('second-instance', () => {
    const win = ensureWindow();
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });

  app.whenReady().then(() => {
    // 远程内容安全基线之兜底：任何 webContents 都不允许 <webview> attach。
    app.on('web-contents-created', (_event, contents) => {
      contents.on('will-attach-webview', (event) => event.preventDefault());
    });

    const win = ensureWindow();

    const actions = {
      showConnectionSettings,
      showEngineStatus,
      restartEngine: () => {
        void engine.restart();
      },
      showPending,
      checkForUpdates: checkForUpdatesManual,
      quit: () => app.quit(),
    };
    Menu.setApplicationMenu(buildAppMenu(win, actions));

    tray = new ShellTray(getWindow, ensureWindow, actions);
    tray.create();
    gateway.on('state', (state) => tray?.update(state));
    engine.on('state', (state) => tray?.updateEngine(state));
    attachNotificationBridge(gateway, getWindow);
    registerIpcHandlers(gateway, getWindow, engine);

    // B1 auto-onboarding：未配置 origin（首启）或已配置回环 origin ⇒ 引擎自管
    // （检测→adopt/spawn 分流）；远端 origin ⇒ 尊重现态纯连接壳（probe §5）。
    const settings = loadSettings();
    const originCheck = checkGatewayUrl(settings.gatewayUrl);
    const autoEngine =
      settings.gatewayUrl === '' ||
      (originCheck.ok && isLoopbackHostname(new URL(originCheck.value).hostname));
    if (autoEngine) {
      // 引擎就绪 ⇒ 壳原生面连接 + 顶层窗口进 webui（token 只在主进程内流转）。
      engine.on('ready', ({ gatewayUrl, token }) => {
        gateway.configure(gatewayUrl, token, settings.nodeId);
        const current = getWindow();
        if (current !== undefined) navigateToGateway(current, gatewayUrl);
      });
      // 引擎停止/异常 ⇒ 壳原生面复位；停在 webui 的窗口回引擎页。
      engine.on('state', (state) => {
        if (state.phase === 'absent' || state.phase === 'error') {
          gateway.configure('', '');
          const current = getWindow();
          if (
            current !== undefined &&
            state.phase === 'absent' &&
            current.webContents.getURL().startsWith('http')
          ) {
            void current.loadFile(enginePagePath());
          }
        }
      });
      engine.bootstrap();
    }
    // 启动即按现态设置连接壳原生面（未配置 ⇒ idle，引擎页引导/自启）。
    gateway.configure(settings.gatewayUrl, loadToken() ?? '', settings.nodeId);

    startUpdateLoop();

    app.on('activate', () => {
      // mac：dock 点击 ⇒ 确保窗口可见。
      const next = ensureWindow();
      next.show();
    });
  });

  // tray 常驻：关窗不退出（后台继续收通知）；退出走 tray/菜单「退出」。
  app.on('window-all-closed', () => {
    // 有 tray 即常驻；tray 创建失败（无系统托盘的 Linux 环境）时退回关窗即退。
    if (tray === undefined) app.quit();
  });

  // B1 退出清理（K3/L-053）：壳 spawn 的引擎 ⇒ vessel stop drain 预算+如实报告；
  // adopt 引擎默认不停（谁 spawn 谁负责）。drain 服务端自治，壳不承诺「退出=立即停」。
  // 收口用 app.exit（确定性）：before-quit 内异步 app.quit() 重入会被 Electron
  // 吞没（live 验实证 Browser.close 路径首 quit 滞留）；清理在本路径显式完成。
  let quitPrepared = false;
  app.on('before-quit', (event) => {
    if (quitPrepared) return;
    event.preventDefault();
    void (async () => {
      const report = await engine.prepareQuit();
      if (report.action === 'failed') {
        // fail-loud：停止失败让用户裁（仍要退出 = 引擎留跑，如实告知）。
        const choice = await dialog.showMessageBox({
          type: 'warning',
          title: '引擎停止失败',
          message: '引擎未能优雅停止',
          detail: `${report.message}\n\n仍要退出吗？引擎进程将继续运行（可稍后用 CLI 停止）。`,
          buttons: ['仍要退出', '取消'],
          defaultId: 1,
          cancelId: 1,
        });
        if (choice.response === 1) {
          engine.resume();
          return;
        }
      } else if (report.message !== '') {
        console.log(`[desktop] quit: ${report.message}`);
      }
      quitPrepared = true;
      getWindow()?.close(); // bounds 记忆（close handler 落 userData）
      engine.dispose();
      gateway.teardown();
      tray?.destroy();
      app.exit(0);
    })();
  });
}
