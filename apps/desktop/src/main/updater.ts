/**
 * 壳更新 —— 分平台路（q-desktop-win-nsis-installer main 裁 squirrel→nsis）：
 *
 * - **Win**：NSIS 包装器 + electron-updater 自动更新**配对**（release 会签
 *   硬条件②）。github provider + allowPrerelease 直 fetch GitHub Release 资产
 *   latest.yml，绕开 update.electronjs.org feed 结构性 BLOCKER（服务端
 *   updates.ts:416 跳过一切 prerelease release + tag 须裸 semver，desktop-v*
 *   tag + beta prerelease 旗标双杀，release lead 官方源实证）。全量下载更新
 *   （NSIS 无 Squirrel delta 增量，标准体验优先 main 裁）；feed = github
 *   provider custom 扩展点子类（desktop-v* tag 命名空间适配，单源
 *   update-provider.ts）+ allowPrerelease。下载毕提示重启安装
 *   （quitAndInstall），退出时亦自动安装（autoInstallOnAppQuit 缺省 true）。
 * - **mac 未签名**：Squirrel.Mac 硬不可行（官方签名硬要求）⇒ 检查新版引导
 *   手动下载（用户裁 A 降级不变）。
 * - **Linux**：Electron 无内置 auto-update（AppImageUpdate 集成候后续卡）
 *   ⇒ 同 mac 降级。
 *
 * mac/Linux 同走 GitHub Releases API 检查（desktop-v* tag 过滤 + semver 比较，
 * 单源 checkViaReleases）：启动 + 每 6h 复查（未认证 API 60 次/小时/IP 限流）+
 * 菜单手动检查；发现新版弹窗引导前往 GitHub Releases 手动下载。
 *
 * 壳更新与 webui 更新双轴解耦：webui 随 gateway 部署即时更新（架构 A 天然，
 * build stamp 机制原样），壳只更新原生面。
 *
 * @module @vessel-agent/desktop/main/updater
 */

import { app, dialog, shell } from 'electron';
import { autoUpdater } from 'electron-updater';
import { desktopFeedOptions } from './update-provider';

const REPO = 'egg-rolls/Vessel';
const RELEASES_API = `https://api.github.com/repos/${REPO}/releases?per_page=100`;
/** GitHub API 未认证 60 次/小时/IP，周期放宽到 6 小时防限流（Win electron-updater 同 API 面）。 */
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** desktop-v* tag → 版本；其余 tag（npm v*）返回 null。 */
function desktopTagVersion(tag: string): string | null {
  return tag.startsWith('desktop-v') ? tag.slice('desktop-v'.length) : null;
}

/**
 * 语义版本比较（本仓 tag 形态：X.Y.Z[-prerelease.N]）。
 * 返回 >0 = a 更新。prerelease < 同版本正式版；prerelease 段按点分逐段比
 * （数字段数值比，字母段字典比）——与 semver 核心口径一致，不引第三方依赖。
 * mac/Linux 手动路消费；Win 版本比较归 electron-updater（semver 库）。
 */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string): { nums: number[]; pre: string[] } => {
    const [core, pre] = v.split('-', 2);
    return {
      nums: (core ?? '').split('.').map((n) => Number.parseInt(n, 10) || 0),
      pre: pre !== undefined ? pre.split('.') : [],
    };
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa.nums[i] ?? 0) - (pb.nums[i] ?? 0);
    if (diff !== 0) return diff;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i += 1) {
    const sa = pa.pre[i];
    const sb = pb.pre[i];
    if (sa === undefined) return -1;
    if (sb === undefined) return 1;
    const na = Number.parseInt(sa, 10);
    const nb = Number.parseInt(sb, 10);
    const bothNumeric =
      !Number.isNaN(na) && !Number.isNaN(nb) && /^\d+$/.test(sa) && /^\d+$/.test(sb);
    if (bothNumeric) {
      if (na !== nb) return na - nb;
    } else if (sa !== sb) {
      return sa < sb ? -1 : 1;
    }
  }
  return 0;
}

interface ReleaseInfo {
  tag_name: string;
  html_url: string;
  prerelease: boolean;
}

/** GitHub Releases 里最新的 desktop-v* release（跳过 npm release）。 */
async function latestDesktopRelease(): Promise<ReleaseInfo | null> {
  const response = await fetch(RELEASES_API, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'vessel-desktop' },
  });
  if (!response.ok) throw new Error(`GitHub Releases API HTTP ${response.status}`);
  const releases = (await response.json()) as ReleaseInfo[];
  for (const release of releases) {
    if (desktopTagVersion(release.tag_name) !== null) return release;
  }
  return null;
}

/** mac/Linux 降级路：检查新版 → 引导手动下载。manual=true 时「已是最新」也弹窗。 */
async function checkViaReleases(manual: boolean): Promise<void> {
  try {
    const release = await latestDesktopRelease();
    const version = release !== null ? desktopTagVersion(release.tag_name) : null;
    if (release === null || version === null) {
      if (manual) {
        await dialog.showMessageBox({
          type: 'info',
          title: '检查更新',
          message: '尚未发布桌面版 release。',
          detail: '发布后可在 GitHub Releases 下载最新安装包。',
        });
      }
      return;
    }
    if (compareVersions(version, app.getVersion()) <= 0) {
      if (manual) {
        await dialog.showMessageBox({
          type: 'info',
          title: '检查更新',
          message: `已是最新版本（${app.getVersion()}）。`,
        });
      }
      return;
    }
    const result = await dialog.showMessageBox({
      type: 'info',
      title: '发现新版本',
      message: `Vessel 桌面版 ${version} 已发布（当前 ${app.getVersion()}）。`,
      detail:
        process.platform === 'darwin'
          ? '未签名版不支持自动更新（Squirrel.Mac 要求签名）。请手动下载新安装包覆盖安装。'
          : 'Linux 无内置自动更新。请手动下载新 AppImage 替换旧文件。',
      buttons: ['前往下载', '稍后'],
      defaultId: 0,
      cancelId: 1,
    });
    if (result.response === 0) {
      void shell.openExternal(release.html_url);
    }
  } catch (error) {
    if (manual) {
      await dialog.showMessageBox({
        type: 'warning',
        title: '检查更新失败',
        message: error instanceof Error ? error.message : String(error),
      });
    } else {
      console.warn('[desktop] update check failed:', error);
    }
  }
}

// ── Win：electron-updater（NSIS 配对，github provider + allowPrerelease）──

/** 手动检查旗标：事件回调区分手动（无更新/失败也弹窗）与自动（静默日志）。 */
let winManualCheck = false;
let winEventsWired = false;

function wireWinUpdaterEvents(): void {
  if (winEventsWired) return;
  winEventsWired = true;
  autoUpdater.on('update-available', (info) => {
    void dialog.showMessageBox({
      type: 'info',
      title: '发现新版本',
      message: `Vessel 桌面版 ${info.version} 开始后台下载（当前 ${app.getVersion()}）。`,
      detail: '下载完成后将提示重启安装。',
      buttons: ['知道了'],
    });
  });
  autoUpdater.on('update-not-available', () => {
    if (winManualCheck) {
      void dialog.showMessageBox({
        type: 'info',
        title: '检查更新',
        message: `已是最新版本（${app.getVersion()}）。`,
      });
    }
    winManualCheck = false;
  });
  autoUpdater.on('update-downloaded', (info) => {
    winManualCheck = false;
    void dialog
      .showMessageBox({
        type: 'info',
        title: '更新已就绪',
        message: `Vessel 桌面版 ${info.version} 已下载完成。`,
        detail: '立即重启安装，或稍后退出时自动安装。',
        buttons: ['立即重启安装', '稍后'],
        defaultId: 0,
        cancelId: 1,
      })
      .then((result) => {
        if (result.response === 0) autoUpdater.quitAndInstall();
      });
  });
  autoUpdater.on('error', (error) => {
    if (winManualCheck) {
      void dialog.showMessageBox({
        type: 'warning',
        title: '检查更新失败',
        message: error.message,
      });
    } else {
      console.warn('[desktop] update check failed:', error);
    }
    winManualCheck = false;
  });
}

/** Win 检查入口：autoDownload/autoInstallOnAppQuit 缺省 true（下载+退出安装）。 */
function checkWinUpdates(manual: boolean): void {
  winManualCheck = manual;
  // rejection 与 error 事件同源（事件侧已给反馈）；catch 仅防 unhandled rejection。
  autoUpdater.checkForUpdates().catch((error: unknown) => {
    console.warn('[desktop] update check failed:', error);
  });
}

/** 启动时调用：Win electron-updater / mac+Linux 检查通知，首次 + 周期复查。 */
export function startUpdateLoop(): void {
  if (!app.isPackaged) return; // dev 态不检查（版本号是占位，比较无意义）。
  if (process.platform === 'win32') {
    // desktop-v* tag 命名空间适配（stock github provider semver 闸跳过前缀
    // tag，红发现见 update-provider.ts）：官方 custom 扩展点注入子类，
    // owner/repo 与 mac/Linux 路同单源 REPO。app-update.yml（publish 段生成）
    // 为打包元数据面；运行时 feed 以本 setFeedURL 为准（custom 构造器不可序列化）。
    autoUpdater.setFeedURL(desktopFeedOptions(REPO));
    // beta prerelease 线：allowPrerelease 使 github provider 纳入 prerelease
    // release（feed BLOCKER 绕行核心旗标）；latest.yml 单源（beta.yml 回落）。
    autoUpdater.allowPrerelease = true;
    // 全量 NSIS installer（非 web installer）：免 web installer 分支+警告。
    autoUpdater.disableWebInstaller = true;
    autoUpdater.logger = console;
    wireWinUpdaterEvents();
    checkWinUpdates(false);
    setInterval(() => checkWinUpdates(false), CHECK_INTERVAL_MS);
    return;
  }
  void checkViaReleases(false);
  setInterval(() => void checkViaReleases(false), CHECK_INTERVAL_MS);
}

/** 菜单「检查更新…」入口（manual：无更新/失败也给反馈）。 */
export function checkForUpdatesManual(): void {
  if (!app.isPackaged) {
    void dialog.showMessageBox({
      type: 'info',
      title: '检查更新',
      message: '开发态（未打包）不检查更新。',
    });
    return;
  }
  if (process.platform === 'win32') {
    checkWinUpdates(true);
    return;
  }
  void checkViaReleases(true);
}
