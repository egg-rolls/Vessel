/**
 * 桌面壳桥 ambient 类型（webui 侧 additive 消费面，架构 A 张力核可）。
 *
 * 桥仅壳 preload 注入（window.vesselDesktop）；浏览器态无桥 ⇒ 一切 additive
 * 面（AppBar drag/内衬/引擎 chip/设置引擎节）不生效，逐字不变（D-A 回归判据）。
 * 类型与 apps/desktop/src/renderer/bridge.d.ts 同形（投影只读，永不含 token）；
 * 壳侧是暴露面权威，此处是消费侧最小子集投影。
 */

interface DesktopEngineStateProjection {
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

interface VesselDesktopBridge {
  getSettings(): Promise<{ gatewayUrl: string; platform: string; appVersion: string }>;
  getEngineState(): Promise<DesktopEngineStateProjection>;
  onEngineState(callback: (state: DesktopEngineStateProjection) => void): () => void;
  /** 导航类：开壳自有引擎管理高级页（零生命周期副作用）。 */
  openEnginePage(): Promise<{ ok: boolean }>;
  /** 只读同步：壳平台（内衬/闸用）。 */
  shellPlatform: string;
}

interface Window {
  vesselDesktop?: VesselDesktopBridge;
}
