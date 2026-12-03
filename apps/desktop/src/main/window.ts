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
import { BrowserWindow, nativeTheme, screen, shell } from 'electron';
import { checkGatewayUrl, isSameGatewayOrigin } from './security';
import { loadSettings, saveSettings, type WindowBounds } from './settings-store';

/** 最小尺寸 = rail 档以上（probe §4.1；apps/web/src/app/layout.ts 断点单源）。 */
const MIN_WIDTH = 940;
const MIN_HEIGHT = 600;
const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 800;

/**
 * 窗口 chrome token（D-A：titleBarOverlay 原生窗控色随主题）。
 * 值权威 = apps/web/src/styles/tokens.css（--surface/--ink/--bg 亮/暗档）；
 * 主进程原生 API 需字面值（非 CSS 消费面），改皮时与 tokens.css 同步。
 */
const CHROME = {
  light: { surface: '#ffffff', ink: '#101012', bg: '#f7f7f8' },
  dark: { surface: '#121214', ink: '#f2f2f3', bg: '#0b0b0c' },
};
/** overlay 高度 = --appbar-h（tokens.css:122，单带合一）。 */
const APPBAR_H = 56;

function chromeTokens(): { surface: string; ink: string; bg: string } {
  return nativeTheme.shouldUseDarkColors ? CHROME.dark : CHROME.light;
}

/** 连接设置页（壳自有轻量 HTML，高级手动连接面，非启动必经）。 */
export function connectionPagePath(): string {
  return join(__dirname, '..', 'renderer', 'connection.html');
}

/** 引擎管理高级页（file://，设置引擎节入口可达；非启动屏，§2.5 裁准解）。 */
export function enginePagePath(): string {
  return join(__dirname, '..', 'renderer', 'engine.html');
}

/** 壳 splash（短暂品牌过渡，零输入零 dump，ready 即 navigate 消失，§2.3）。 */
export function splashPagePath(): string {
  return join(__dirname, '..', 'renderer', 'splash.html');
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

  const chrome = chromeTokens();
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
    // D-A 定案（冻结规范 §2.2）：frameless 单带——OS 标题栏隐去，原生窗控
    // overlay 嵌 AppBar 右段（保 Win11 snap/双击最大化/a11y，零自绘第二套 chrome）；
    // mac hidden 显 traffic lights（左内衬 webui AppBar additive 预留）。
    titleBarStyle: 'hidden',
    ...(process.platform !== 'darwin'
      ? {
          titleBarOverlay: {
            color: chrome.surface,
            symbolColor: chrome.ink,
            height: APPBAR_H,
          },
        }
      : {}),
    backgroundColor: chrome.bg,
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

  // 主题切换 ⇒ 原生窗控/底同步（tokens.css 亮/暗档值）。
  const onThemeUpdated = (): void => {
    if (win.isDestroyed()) return;
    const next = chromeTokens();
    win.setBackgroundColor(next.bg);
    if (process.platform !== 'darwin') {
      win.setTitleBarOverlay({ color: next.surface, symbolColor: next.ink, height: APPBAR_H });
    }
  };
  nativeTheme.on('updated', onThemeUpdated);
  win.on('closed', () => nativeTheme.removeListener('updated', onThemeUpdated));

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

  // 主框架加载失败（gateway 未起/不可达）⇒ 回 splash 错误态（人话一行+重试/
  // 引擎设置入口；raw 详情归引擎管理页诊断，S5）。
  win.webContents.on(
    'did-fail-load',
    (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame) return;
      // -3 = ABORTED（用户/程序主动取消，如导航去连接页），不是故障。
      if (errorCode === -3) return;
      console.warn(`[desktop] load failed (${errorCode} ${errorDescription}): ${validatedURL}`);
      void win.loadFile(splashPagePath(), {
        query: { error: `${errorCode} ${errorDescription}` },
      });
    },
  );

  loadInitialContent(win);
  return win;
}

/**
 * 首屏（S1 零输入墙）：已配置 origin ⇒ webui；否则壳 splash（短暂品牌过渡）——
 * EngineSupervisor 后台透明自管，ready ⇒ navigateToGateway 直进 webui，
 * splash 随 navigate 自动消失（非首屏墙，§2.3）。
 */
export function loadInitialContent(win: BrowserWindow): void {
  const { gatewayUrl } = loadSettings();
  const check = checkGatewayUrl(gatewayUrl);
  if (gatewayUrl !== '' && check.ok) {
    void win.loadURL(check.value);
    return;
  }
  void win.loadFile(splashPagePath());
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
