/**
 * PWA 安装事实与频控（q-mobile-ux-p1 D3/D4）。src 根叶模块（build-info.ts 同款位置）：
 * app/（MessageBar chip）与 domains/settings/（ConnectionSection 常驻小节）共用同一份
 * 事实，不各存第二份状态（L-030）。
 *
 * 诚实引导原则（设计稿 §5.4）：
 * - iOS 无 beforeinstallprompt ⇒ 手动步骤文案，无假按钮；
 * - 安装态检测 = display-mode: standalone（navigator.standalone 兜底旧 iOS）；
 * - 频控记忆全在 localStorage / sessionStorage，不骚扰：第 2 次访问 + 连接 open
 *   才出一次性 chip；「不再提示」永久记忆；已安装永不出现。
 *
 * 存储失败（隐私模式 / 配额）一律 benign 降级：本次会话内仍按缺省事实工作。
 */

/** Chromium 系 beforeinstallprompt 事件（TS DOM lib 未收录，本地最小形状）。 */
export interface BeforeInstallPromptEvent extends Event {
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
  prompt(): Promise<void>;
}

const VISITS_KEY = 'vessel.pwa.visits';
const VISIT_COUNTED_KEY = 'vessel.pwa.visitCounted';
const DISMISSED_KEY = 'vessel.pwa.installDismissed';
const CHIP_SHOWN_KEY = 'vessel.pwa.chipShown';

/** 已安装（独立窗口）态：display-mode 单源 + 旧 iOS navigator.standalone 兜底。 */
export function isStandalone(): boolean {
  if (window.matchMedia('(display-mode: standalone)').matches) return true;
  return (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

/** 触摸设备判据（与 D6 hover-reveal 补偿同一判据：设备非宽度）。 */
export function isCoarsePointer(): boolean {
  return window.matchMedia('(pointer: coarse)').matches;
}

/** iOS（含 iPadOS 桌面 UA：Macintosh + 多点触摸）。 */
export function isIOS(): boolean {
  const ua = navigator.userAgent;
  if (/iphone|ipad|ipod/i.test(ua)) return true;
  return /macintosh/i.test(ua) && navigator.maxTouchPoints > 1;
}

function readNumber(key: string): number {
  try {
    const raw = localStorage.getItem(key);
    const value = raw === null ? 0 : Number.parseInt(raw, 10);
    return Number.isFinite(value) && value > 0 ? value : 0;
  } catch {
    // benign: 存储不可读 ⇒ 按 0 次访问处理（chip 不出，不打扰）。
    return 0;
  }
}

/**
 * 访问计数：每个标签页会话至多记一次（sessionStorage 闸），刷新不膨胀。
 * 已安装态不计数（chip 永不出现，计数无意义）。
 */
export function recordVisit(): void {
  if (isStandalone()) return;
  try {
    if (sessionStorage.getItem(VISIT_COUNTED_KEY) !== null) return;
    sessionStorage.setItem(VISIT_COUNTED_KEY, '1');
    localStorage.setItem(VISITS_KEY, String(readNumber(VISITS_KEY) + 1));
  } catch {
    // benign: 存储不可写 ⇒ 频控退化为「不出 chip」，安装指引常驻面不受影响。
  }
}

/** 「不再提示」永久记忆。 */
export function isInstallDismissed(): boolean {
  try {
    return localStorage.getItem(DISMISSED_KEY) !== null;
  } catch {
    // benign: 读不到记忆 ⇒ 按未 dismiss 处理（仍有第 2 次访问 + open 闸）。
    return false;
  }
}

export function dismissInstallForever(): void {
  try {
    localStorage.setItem(DISMISSED_KEY, '1');
  } catch {
    // benign: 写不进永久记忆 ⇒ 本会话闸仍在，下次会话可能再出（存储不可用的诚实降级）。
  }
}

/** 一次性 chip 的会话闸：每次会话至多 1 条（× 关闭只关本次会话）。 */
export function chipAlreadyShown(): boolean {
  try {
    return sessionStorage.getItem(CHIP_SHOWN_KEY) !== null;
  } catch {
    return false;
  }
}

export function markChipShown(): void {
  try {
    sessionStorage.setItem(CHIP_SHOWN_KEY, '1');
  } catch {
    // benign: 会话闸写不进 ⇒ 至多重复出现一条 info chip，无功能损害。
  }
}

/** chip 资格（不含连接 open——那是 AppShell 的实时事实）：第 2 次访问起。 */
export function installChipEligible(): boolean {
  return (
    isCoarsePointer() &&
    !isStandalone() &&
    !isInstallDismissed() &&
    !chipAlreadyShown() &&
    readNumber(VISITS_KEY) >= 2
  );
}

// ── beforeinstallprompt 捕获（Android Chrome / 桌面 Chromium 一键安装） ──────

let deferredPrompt: BeforeInstallPromptEvent | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/**
 * 尽早挂监听（main.tsx，React 挂载前）：beforeinstallprompt 可能在页面加载早期
 * 到达，晚挂会错过。事件只存一份（最新一次），preventDefault 阻止浏览器自带
 * mini-infobar（安装入口统一收进 ConnectionSection，设计稿 §5.4B）。
 */
export function captureInstallPrompt(): void {
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredPrompt = event as BeforeInstallPromptEvent;
    notify();
  });
  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    notify();
  });
}

export function getInstallPrompt(): BeforeInstallPromptEvent | null {
  return deferredPrompt;
}

/** 订阅 prompt 可用性变化（ConnectionSection 重渲染用）；返回退订函数。 */
export function subscribeInstallPrompt(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * 触发原生安装弹窗。'unavailable' = prompt 不可用（已 dismiss / 浏览器不支持 /
 * iOS）⇒ 调用方降级为手动步骤文案（诚实兜底链，不做假按钮）。
 */
export async function promptInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
  const prompt = deferredPrompt;
  if (prompt === null) return 'unavailable';
  await prompt.prompt();
  const choice = await prompt.userChoice;
  deferredPrompt = null;
  notify();
  return choice.outcome;
}
