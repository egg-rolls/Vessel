/**
 * 系统托盘：连接状态 + pending 计数 + 窗口显隐。
 *
 * pending 计数 = 壳主进程 gateway 连接的 interactions pending 集合
 * （permission + ask + 未读 notify，与 webui 导航徽标同口径，gateway-web.md
 * §permission-bridge）。这是桌面相对浏览器的真实增量：后台也有系统级可见性。
 *
 * 平台口径：mac 用 Tray.setTitle 显示计数；Win/Linux 无徽标 API ⇒ tooltip +
 * 上下文菜单首行计数（诚实降级，不假装系统徽标）。
 *
 * @module @vessel-agent/desktop/main/tray
 */

import { join } from 'node:path';
import { type BrowserWindow, Menu, nativeImage, Tray } from 'electron';
import type { GatewayState } from './gateway';

export interface TrayActions {
  showConnectionSettings: () => void;
  showPending: () => void;
  checkForUpdates: () => void;
  quit: () => void;
}

export class ShellTray {
  private tray: Tray | undefined;
  private state: GatewayState = {
    status: 'idle',
    gatewayUrl: '',
    proxyEnabled: false,
    pendingCount: 0,
  };

  constructor(
    private readonly getWindow: () => BrowserWindow | undefined,
    private readonly ensureWindow: () => BrowserWindow,
    private readonly actions: TrayActions,
  ) {}

  create(): void {
    const iconPath = join(__dirname, '..', '..', 'resources', 'icon.png');
    const icon = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 });
    this.tray = new Tray(icon);
    this.tray.setToolTip('Vessel');
    this.tray.on('click', () => this.toggleWindow());
    this.tray.on('double-click', () => this.showWindow());
    this.refresh();
  }

  update(state: GatewayState): void {
    this.state = state;
    this.refresh();
  }

  destroy(): void {
    this.tray?.destroy();
    this.tray = undefined;
  }

  private toggleWindow(): void {
    const win = this.getWindow();
    if (win?.isVisible() && win.isFocused()) {
      win.hide();
    } else {
      this.showWindow();
    }
  }

  private showWindow(): void {
    const win = this.ensureWindow();
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }

  private statusLabel(): string {
    const s = this.state;
    switch (s.status) {
      case 'connected':
        return `已连接 ${s.nodeName ?? s.nodeId ?? ''}（${s.gatewayUrl}）`;
      case 'connecting':
        return `连接中… ${s.gatewayUrl}`;
      case 'error':
        return `连接失败：${s.error ?? '未知错误'}`;
      default:
        return '未配置 gateway';
    }
  }

  private refresh(): void {
    if (this.tray === undefined) return;
    const count = this.state.pendingCount;
    const countLabel = count > 0 ? `待处理：${count} 条` : '待处理：0 条';
    this.tray.setToolTip(count > 0 ? `Vessel — ${count} 条待处理` : 'Vessel');
    if (process.platform === 'darwin') {
      this.tray.setTitle(count > 0 ? String(count) : '');
    }
    const menu = Menu.buildFromTemplate([
      { label: countLabel, enabled: false },
      { label: this.statusLabel(), enabled: false },
      { type: 'separator' },
      { label: '显示 Vessel', click: () => this.showWindow() },
      { label: '消息（待批）', click: () => this.actions.showPending() },
      { type: 'separator' },
      { label: '连接设置…', click: () => this.actions.showConnectionSettings() },
      { label: '检查更新…', click: () => this.actions.checkForUpdates() },
      { type: 'separator' },
      { label: '退出', click: () => this.actions.quit() },
    ]);
    this.tray.setContextMenu(menu);
  }
}
