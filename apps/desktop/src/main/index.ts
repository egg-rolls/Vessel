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
import { app, type BrowserWindow, Menu } from 'electron';
import { ShellGateway } from './gateway';
import { registerIpcHandlers } from './ipc';
import { buildAppMenu } from './menu';
import { attachNotificationBridge } from './notifications';
import { loadSettings, loadToken } from './settings-store';
import { ShellTray } from './tray';
import { checkForUpdatesManual, startUpdateLoop } from './updater';
import { connectionPagePath, createMainWindow, focusAndNavigate } from './window';

// 单实例：第二实例聚焦既有窗口退出（大厂级桌面基本体验）。
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.setName('Vessel');
  // dev/packaged 统一 userData 目录名（dev 态 package name 是 @vessel-agent/desktop）。
  app.setPath('userData', join(app.getPath('appData'), 'vessel-desktop'));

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
    return win;
  };

  const gateway = new ShellGateway();
  let tray: ShellTray | undefined;

  const showConnectionSettings = (): void => {
    void ensureWindow().loadFile(connectionPagePath());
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
      showPending,
      checkForUpdates: checkForUpdatesManual,
      quit: () => app.quit(),
    };
    Menu.setApplicationMenu(buildAppMenu(win, actions));

    tray = new ShellTray(getWindow, ensureWindow, actions);
    tray.create();
    gateway.on('state', (state) => tray?.update(state));
    attachNotificationBridge(gateway, getWindow);
    registerIpcHandlers(gateway, getWindow);

    // 启动即按现态设置连接壳原生面（未配置 ⇒ idle，连接页引导）。
    const settings = loadSettings();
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

  app.on('before-quit', () => {
    gateway.teardown();
    tray?.destroy();
  });
}
