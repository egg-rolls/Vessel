/**
 * 壳 renderer 全局类型单源（ambient declaration）。
 *
 * 架构定位：壳自有页（connection/engine）的脚本是 **classic script 非模块**——
 * tsc CommonJS 产物的 `exports` _boilerplate 在浏览器 classic script 环境未定义
 * （B1 live 验实证 ReferenceError；P1 connection.js 同症潜伏）。故 renderer 文件
 * 不含 import/export（IIFE 包裹），类型经本 ambient 文件全局共享；preload 侧
 * 同消费这些全局类型（其 api 对象形状即桥暴露面单源）。
 *
 * @module @vessel-agent/desktop/renderer/bridge-types
 */

interface DesktopSettingsView {
  gatewayUrl: string;
  nodeId?: string;
  tokenPersistenceAvailable: boolean;
  tokenPersisted: boolean;
  platform: string;
  appVersion: string;
}

interface DesktopConnectionState {
  status: 'idle' | 'connecting' | 'connected' | 'error';
  gatewayUrl: string;
  nodeId?: string;
  nodeName?: string;
  proxyEnabled: boolean;
  error?: string;
  pendingCount: number;
}

interface SaveConnectionResult {
  ok: boolean;
  error?: string;
  persisted?: boolean;
}

/** 引擎状态投影（主进程 EngineState 同形；永不含 token）。 */
interface DesktopEngineState {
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

interface EngineActionResult {
  ok: boolean;
  error?: string;
}

/** preload 桥暴露面单源（renderer 两页共享同一 global 声明类型）。 */
interface VesselDesktopBridge {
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
  engineRetry(): Promise<EngineActionResult>;
  openEnginePage(): Promise<{ ok: boolean }>;
  /** 只读同步：壳平台（浏览器态无桥）。 */
  shellPlatform: string;
}

interface Window {
  vesselDesktop?: VesselDesktopBridge;
}
