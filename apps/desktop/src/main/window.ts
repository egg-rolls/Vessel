/**
 * 主窗口管理：架构 A 顶层窗口 loadURL(gateway origin)。
 *
 * 安全基线（brief 硬约束，Electron 官方 checklist 对远程内容的要求）：
 * - nodeIntegration off + contextIsolation on + sandbox on；
 * - 只加载用户显式配置且经 checkGatewayUrl 校验的 origin；
 * - will-navigate / setWindowOpenHandler 双守卫：离开 gateway origin 的导航
 *   一律拦截（http(s) 外链交 OS 浏览器，其余协议直接拒绝）；
 * - CSP 由 gateway 原样下发（frame-ancestors 'none' ⇒ 只能顶层窗口，禁 iframe 套壳）。
 *
 * gateway 未配置/不可达：显示壳自带连接设置页（file://，壳的职责面，
 * 非第二套 webui——probe §5.1）。
 *
 * @module @vessel-agent/desktop/main/window
 */

import { join } from 'node:path';
import { BrowserWindow, screen, shell } from 'electron';
import { checkGatewayUrl, isSameGatewayOrigin } from './security';
import { loadSettings, saveSettings, type WindowBounds } from './settings-store';

/** 最小尺寸 = rail 档以上（probe §4.1；apps/web/src/app/layout.ts 断点单源）。 */
const MIN_WIDTH = 940;
const MIN_HEIGHT = 600;
const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 800;

/** 连接设置页（壳自有轻量 HTML，编译产物旁路的静态资源）。 */
export function connectionPagePath(): string {
  return join(__dirname, '..', 'renderer', 'connection.html');
}

/** 引擎状态页（B1 auto-onboarding 首屏；连接页降级为其高级折叠区入口）。 */
export function enginePagePath(): string {
  return join(__dirname, '..', 'renderer', 'engine.html');
}

/** bounds 是否落在某个显示器工作区内（防拔屏/分辨率变更后窗口飞出屏幕）。 */
function boundsVisible(bounds: WindowBounds): boolean {
  return screen.getAllDisplays().some((display) => {
    const area = display.workArea;
    return (
      bounds.x >= area.x - 100 &&
      bounds.y >= area.y - 100 &&
      bounds.x < area.x + area.width &&
      bounds.y < area.y + area.height
    );
  });
}

export function createMainWindow(): BrowserWindow {
  const settings = loadSettings();
  const saved = settings.windowBounds;
  const restored = saved !== undefined && boundsVisible(saved) ? saved : undefined;

  const win = new BrowserWindow({
    width: restored?.width ?? DEFAULT_WIDTH,
    height: restored?.height ?? DEFAULT_HEIGHT,
    ...(restored !== undefined ? { x: restored.x, y: restored.y } : {}),
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    title: 'Vessel',
    icon: join(__dirname, '..', '..', 'resources', 'icon.png'),
    show: false,
    autoHideMenuBar: process.platform !== 'darwin',
    webPreferences: {
      preload: join(__dirname, '..', 'preload', 'index.js'),
      // —— 安全基线三件（远程内容硬约束）——
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });

  win.once('ready-to-show', () => win.show());

  // 窗口位置/尺寸记忆：close 时落 userData（非敏感设置）。
  win.on('close', () => {
    const bounds = win.getNormalBounds();
    saveSettings({ windowBounds: bounds });
  });

  // —— 导航守卫：主框架只允许留在已配置 gateway origin 内 ——
  // 子框架（插件 iframe 的 node origin 等）不在此闸：其边界由 gateway 下发的
  // CSP frame-src 原样管（壳不注入不修改，probe §2.4）。
  win.webContents.on('will-navigate', (details) => {
    if (!details.isMainFrame) return;
    const url = details.url;
    const current = loadSettings().gatewayUrl;
    // 连接设置页（file://）自身与 about:blank 初始态放行。
    if (url.startsWith('file://') || url === 'about:blank') return;
    if (current !== '' && isSameGatewayOrigin(url, current)) return;
    details.preventDefault();
    if (url.startsWith('http://') || url.startsWith('https://')) {
      void shell.openExternal(url);
    }
  });

  // 新窗口一律拒绝（webui 无 window.open 依赖，probe §2.5）；http(s) 外链交 OS 浏览器。
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  // 主框架加载失败（gateway 未起/不可达）⇒ 回引擎状态页（B1：壳职责面，
  // 引擎页含手动连接折叠区；连接页不再是首屏墙）。
  win.webContents.on(
    'did-fail-load',
    (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame) return;
      // -3 = ABORTED（用户/程序主动取消，如导航去连接页），不是故障。
      if (errorCode === -3) return;
      console.warn(`[desktop] load failed (${errorCode} ${errorDescription}): ${validatedURL}`);
      void win.loadFile(enginePagePath(), {
        query: { error: `${errorCode} ${errorDescription}` },
      });
    },
  );

  loadInitialContent(win);
  return win;
}

/**
 * 按现态设置决定首屏：已配置 origin ⇒ webui；否则引擎状态页（B1 零输入墙：
 * 首启自动检测/启动本地引擎，连接设置降级为引擎页高级折叠区）。
 */
export function loadInitialContent(win: BrowserWindow): void {
  const { gatewayUrl } = loadSettings();
  const check = checkGatewayUrl(gatewayUrl);
  if (gatewayUrl !== '' && check.ok) {
    void win.loadURL(check.value);
    return;
  }
  void win.loadFile(enginePagePath());
}

/** 设置保存后重载：origin 合法 ⇒ 顶层窗口加载 webui。 */
export function navigateToGateway(win: BrowserWindow, gatewayUrl: string): void {
  const check = checkGatewayUrl(gatewayUrl);
  if (!check.ok) {
    void win.loadFile(connectionPagePath(), { query: { error: check.error ?? 'invalid url' } });
    return;
  }
  void win.loadURL(check.value);
}

/** 通知点击深链：聚焦窗口 + hash 导航到待批页（webui hash 路由单源，零 webui 改动）。 */
export function focusAndNavigate(win: BrowserWindow, hash: string): void {
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  const { gatewayUrl } = loadSettings();
  const check = checkGatewayUrl(gatewayUrl);
  if (!check.ok) return;
  const target = `${check.value}/${hash}`;
  // 已在 webui ⇒ 只写 hash（hashchange 驱动路由，useHashRoute.ts 单源）；
  // 不在（连接页/加载失败）⇒ 整页加载。
  const currentUrl = win.webContents.getURL();
  if (isSameGatewayOrigin(currentUrl, check.value)) {
    void win.webContents.executeJavaScript(
      `window.location.hash = ${JSON.stringify(hash.replace(/^#/, ''))};`,
    );
    return;
  }
  void win.loadURL(target);
}
