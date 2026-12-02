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
import type { ShellGateway } from './gateway';
import { checkGatewayUrl } from './security';
import {
  loadSettings,
  loadToken,
  saveSettings,
  saveToken,
  tokenPersistenceAvailable,
} from './settings-store';
import { connectionPagePath, navigateToGateway } from './window';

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

export function registerIpcHandlers(gateway: ShellGateway, getWindow: WindowGetter): void {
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

  ipcMain.handle('desktop:open-connection-page', (event): void => {
    // 只读导航请求也闸在壳页面/可信上下文：远程页不需要它（P1 无消费方）。
    if (!isShellConnectionPage(event)) return;
    const win = getWindow();
    if (win !== undefined) void win.loadFile(connectionPagePath());
  });

  // 连接状态推送：主进程 → 所有页面（只读，无敏感字段）。
  gateway.on('state', (state) => {
    const win = getWindow();
    if (win !== undefined) {
      win.webContents.send('desktop:connection-state', state);
    }
  });
}
