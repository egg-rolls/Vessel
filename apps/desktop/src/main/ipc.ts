/**
 * IPC 主进程侧：preload 桥的唯一对端。
 *
 * 最小暴露面（brief 硬约束）：只读状态对任意页面开放（P2 webui additive 桥检测
 * 用）；**变更类（saveConnection）只接受壳自有连接设置页**（file://）——
 * 远程 gateway 页面即使被攻破也不能把壳重配到恶意 origin（纵深防御，
 * checkGatewayUrl 之外的第二道闸）。
 *
 * @module @vessel-agent/desktop/main/ipc
 */

import { app, type BrowserWindow, type IpcMainInvokeEvent, ipcMain } from 'electron';
import type { EngineSupervisor } from './engine';
import type { ShellGateway } from './gateway';
import { checkGatewayUrl } from './security';
import {
  loadSettings,
  loadToken,
  saveSettings,
  saveToken,
  tokenPersistenceAvailable,
} from './settings-store';
import { enginePagePath, navigateToGateway } from './window';

type WindowGetter = () => BrowserWindow | undefined;

export interface ConnectionSettingsView {
  gatewayUrl: string;
  nodeId?: string;
  tokenPersistenceAvailable: boolean;
  tokenPersisted: boolean;
  platform: NodeJS.Platform;
  appVersion: string;
}

/** 变更类 IPC 的来源闸：只认壳自有连接设置页。 */
function isShellConnectionPage(event: IpcMainInvokeEvent): boolean {
  const url = event.senderFrame?.url ?? '';
  return url.startsWith('file://') && url.includes('connection.html');
}

/**
 * 引擎变更类 IPC 的来源闸（B1）：只认壳自有 file:// 页（引擎状态页/连接设置页）。
 * 远程 gateway 页被攻破也不能操纵引擎生死（probe §3.3 第 1 条，纵深防御第二道闸）；
 * 生死操作不经网络 RPC（本地 IPC 不经网络 RPC，node 侧 permission/归属闸独立）。
 */
function isShellOwnPage(event: IpcMainInvokeEvent): boolean {
  const url = event.senderFrame?.url ?? '';
  return (
    url.startsWith('file://') &&
    (url.includes('engine.html') || url.includes('connection.html') || url.includes('splash.html'))
  );
}

export function registerIpcHandlers(
  gateway: ShellGateway,
  getWindow: WindowGetter,
  engine: EngineSupervisor,
): void {
  ipcMain.handle('desktop:get-settings', (): ConnectionSettingsView => {
    const settings = loadSettings();
    return {
      gatewayUrl: settings.gatewayUrl,
      ...(settings.nodeId !== undefined ? { nodeId: settings.nodeId } : {}),
      tokenPersistenceAvailable: tokenPersistenceAvailable(),
      tokenPersisted: loadToken() !== null,
      platform: process.platform,
      appVersion: app.getVersion(),
    };
  });

  ipcMain.handle('desktop:get-connection-state', () => gateway.getState());

  ipcMain.handle(
    'desktop:save-connection',
    (event, input: unknown): { ok: boolean; error?: string; persisted?: boolean } => {
      if (!isShellConnectionPage(event)) {
        return { ok: false, error: 'forbidden: 连接设置只能从壳连接设置页修改' };
      }
      const record =
        typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
      const rawUrl = typeof record.gatewayUrl === 'string' ? record.gatewayUrl : '';
      const check = checkGatewayUrl(rawUrl);
      if (!check.ok) {
        return { ok: false, error: check.error ?? 'invalid gateway url' };
      }
      const token = typeof record.token === 'string' ? record.token.trim() : undefined;
      const nodeId =
        typeof record.nodeId === 'string' && record.nodeId !== '' ? record.nodeId : undefined;

      saveSettings({
        gatewayUrl: check.value,
        ...(nodeId !== undefined ? { nodeId } : {}),
      });
      let persisted: boolean | undefined;
      if (token !== undefined) {
        persisted = saveToken(token).persisted;
      }
      gateway.configure(check.value, loadToken() ?? '', nodeId);
      const win = getWindow();
      if (win !== undefined) navigateToGateway(win, check.value);
      return { ok: true, ...(persisted !== undefined ? { persisted } : {}) };
    },
  );

  // 连接状态推送：主进程 → 所有页面（只读，无敏感字段）。
  gateway.on('state', (state) => {
    const win = getWindow();
    if (win !== undefined) {
      win.webContents.send('desktop:connection-state', state);
    }
  });

  // ── B1 引擎控制面（probe §3.2 C1）──
  // 只读 engine-status 对任意页面开放（与 get-connection-state 同口径，
  // 供 P2 webui additive 桥检测）；投影永不含 token（token 边界 probe §3.3）。
  ipcMain.handle('desktop:engine-status', () => engine.getState());

  ipcMain.handle('desktop:engine-start', (event): Promise<{ ok: boolean; error?: string }> => {
    if (!isShellOwnPage(event)) {
      return Promise.resolve({ ok: false, error: 'forbidden: 引擎操作只能从壳自有页面发起' });
    }
    return engine.start();
  });

  ipcMain.handle('desktop:engine-stop', (event): Promise<{ ok: boolean; error?: string }> => {
    if (!isShellOwnPage(event)) {
      return Promise.resolve({ ok: false, error: 'forbidden: 引擎操作只能从壳自有页面发起' });
    }
    return engine.stop();
  });

  ipcMain.handle('desktop:engine-restart', (event): Promise<{ ok: boolean; error?: string }> => {
    if (!isShellOwnPage(event)) {
      return Promise.resolve({ ok: false, error: 'forbidden: 引擎操作只能从壳自有页面发起' });
    }
    return engine.restart();
  });

  // splash 错误态「重试」：重新探测分流（变更类，壳自有页闸）。
  ipcMain.handle('desktop:engine-retry', (event): Promise<{ ok: boolean; error?: string }> => {
    if (!isShellOwnPage(event)) {
      return Promise.resolve({ ok: false, error: 'forbidden: 引擎操作只能从壳自有页面发起' });
    }
    return engine.retry();
  });

  // 导航类（§2.5 裁准解）：webui 设置引擎节入口 → 壳自有引擎管理高级页。
  // 任意页可调（仅 loadFile 壳页，零引擎生命周期副作用，投影无 token）；
  // 真 start/stop/restart 仍在 file:// 管理页内（变更类闸红线不放宽）。
  ipcMain.handle('desktop:open-engine-page', (): { ok: boolean } => {
    const win = getWindow();
    if (win === undefined) return { ok: false };
    void win.loadFile(enginePagePath());
    return { ok: true };
  });

  // 引擎状态推送：主进程 → 所有页面（只读，无敏感字段）。
  engine.on('state', (state) => {
    const win = getWindow();
    if (win !== undefined) {
      win.webContents.send('desktop:engine-state', state);
    }
  });
}
