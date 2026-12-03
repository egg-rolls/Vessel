/**
 * preload 最小桥：`window.vesselDesktop`（additive）。
 *
 * 无桥时 webui 行为逐字不变（webui P1 零改动，不检测本桥；P2 才 additive 消费）。
 * 暴露面 = 连接设置页所需的读/写 + 只读连接状态；不暴露任意 IPC/Node/路径能力。
 * sandbox + contextIsolation 下经 contextBridge 冻结对象跨世界传递。
 *
 * @module @vessel-agent/desktop/preload
 */

import { contextBridge, ipcRenderer } from 'electron';

export interface DesktopConnectionState {
  status: 'idle' | 'connecting' | 'connected' | 'error';
  gatewayUrl: string;
  nodeId?: string;
  nodeName?: string;
  proxyEnabled: boolean;
  error?: string;
  pendingCount: number;
}

export interface DesktopSettingsView {
  gatewayUrl: string;
  nodeId?: string;
  tokenPersistenceAvailable: boolean;
  tokenPersisted: boolean;
  platform: string;
  appVersion: string;
}

export interface SaveConnectionResult {
  ok: boolean;
  error?: string;
  persisted?: boolean;
}

/** 引擎状态投影（主进程 EngineState 同形；永不含 token）。 */
export interface DesktopEngineState {
  phase: 'absent' | 'starting' | 'running' | 'adopted' | 'stopping' | 'error';
  gatewayUrl: string;
  dataDir: string;
  port: number;
  configPath: string;
  pid?: number;
  version?: string;
  error?: string;
  logTail: string;
  logPath: string;
  sidecarAvailable: boolean;
  restartCount: number;
}

export interface EngineActionResult {
  ok: boolean;
  error?: string;
}

/** preload 桥暴露面单源（renderer 两页共享同一 global 声明类型）。 */
export interface VesselDesktopBridge {
  getSettings(): Promise<DesktopSettingsView>;
  getConnectionState(): Promise<DesktopConnectionState>;
  onConnectionState(callback: (state: DesktopConnectionState) => void): () => void;
  saveConnection(input: {
    gatewayUrl: string;
    token?: string;
    nodeId?: string;
  }): Promise<SaveConnectionResult>;
  getEngineState(): Promise<DesktopEngineState>;
  onEngineState(callback: (state: DesktopEngineState) => void): () => void;
  engineStart(): Promise<EngineActionResult>;
  engineStop(): Promise<EngineActionResult>;
  engineRestart(): Promise<EngineActionResult>;
}

const api: VesselDesktopBridge = {
  /** 只读：壳版本/平台/凭据持久化能力（连接页明示文案用）。 */
  getSettings: (): Promise<DesktopSettingsView> => ipcRenderer.invoke('desktop:get-settings'),
  /** 只读：壳原生面 gateway 连接状态（tray 同源）。 */
  getConnectionState: (): Promise<DesktopConnectionState> =>
    ipcRenderer.invoke('desktop:get-connection-state'),
  /** 只读订阅：状态变化推送。返回退订函数。 */
  onConnectionState: (callback: (state: DesktopConnectionState) => void): (() => void) => {
    const listener = (_event: unknown, state: DesktopConnectionState): void => callback(state);
    ipcRenderer.on('desktop:connection-state', listener);
    return () => ipcRenderer.removeListener('desktop:connection-state', listener);
  },
  /** 变更：保存连接设置（主进程侧闸在壳连接设置页 + checkGatewayUrl 双校验）。 */
  saveConnection: (input: {
    gatewayUrl: string;
    token?: string;
    nodeId?: string;
  }): Promise<SaveConnectionResult> => ipcRenderer.invoke('desktop:save-connection', input),
  /** 只读：引擎状态机投影（任意页面可消费，P2 webui additive 桥检测用）。 */
  getEngineState: (): Promise<DesktopEngineState> => ipcRenderer.invoke('desktop:engine-status'),
  /** 只读订阅：引擎状态变化推送。返回退订函数。 */
  onEngineState: (callback: (state: DesktopEngineState) => void): (() => void) => {
    const listener = (_event: unknown, state: DesktopEngineState): void => callback(state);
    ipcRenderer.on('desktop:engine-state', listener);
    return () => ipcRenderer.removeListener('desktop:engine-state', listener);
  },
  /** 变更：启动引擎（主进程侧闸在壳自有 file:// 页；幂等，adopt 不重复 spawn）。 */
  engineStart: (): Promise<EngineActionResult> => ipcRenderer.invoke('desktop:engine-start'),
  /** 变更：停止引擎（只停壳 spawn 的；adopt 默认不停，K3）。 */
  engineStop: (): Promise<EngineActionResult> => ipcRenderer.invoke('desktop:engine-stop'),
  /** 变更：重启引擎（stop→start；adopt 拒绝）。 */
  engineRestart: (): Promise<EngineActionResult> => ipcRenderer.invoke('desktop:engine-restart'),
};

contextBridge.exposeInMainWorld('vesselDesktop', api);
