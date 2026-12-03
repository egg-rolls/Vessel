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
import type { EngineState } from './engine';
import type { GatewayState } from './gateway';

export interface TrayActions {
  showConnectionSettings: () => void;
  showEngineStatus: () => void;
  restartEngine: () => void;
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
  private engineState: EngineState | undefined;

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

  /** B1：引擎状态机投影（引擎状态行 + 重启入口可用性）。 */
  updateEngine(state: EngineState): void {
    this.engineState = state;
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

  private engineLabel(): string {
    const e = this.engineState;
    if (e === undefined) return '引擎：未管理（远端连接模式）';
    switch (e.phase) {
      case 'running':
        return `引擎：运行中（壳管理，pid ${e.pid ?? '?'}）`;
      case 'adopted':
        return `引擎：运行中（外部启动，只连接，pid ${e.pid ?? '?'}）`;
      case 'starting':
        return '引擎：启动中…';
      case 'stopping':
        return '引擎：停止中（drain）…';
      case 'error':
        return `引擎：异常（${e.error ?? '未知'}）`;
      default:
        return '引擎：未启动';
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
    const engineRunning = this.engineState?.phase === 'running';
    const menu = Menu.buildFromTemplate([
      { label: countLabel, enabled: false },
      { label: this.statusLabel(), enabled: false },
      { label: this.engineLabel(), enabled: false },
      { type: 'separator' },
      { label: '显示 Vessel', click: () => this.showWindow() },
      { label: '消息（待批）', click: () => this.actions.showPending() },
      { type: 'separator' },
      { label: '引擎状态…', click: () => this.actions.showEngineStatus() },
      {
        label: '重启引擎',
        enabled: engineRunning,
        click: () => this.actions.restartEngine(),
      },
      { label: '连接设置…', click: () => this.actions.showConnectionSettings() },
      { label: '检查更新…', click: () => this.actions.checkForUpdates() },
      { type: 'separator' },
      { label: '退出', click: () => this.actions.quit() },
    ]);
    this.tray.setContextMenu(menu);
  }
}
