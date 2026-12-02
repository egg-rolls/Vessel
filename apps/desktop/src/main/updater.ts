/**
 * 壳自动更新 —— 分平台诚实口径（lead-release-prep 会签硬条件）：
 *
 * - **Win**：Squirrel.Windows（electron-builder `squirrel` target，26 起独立模块
 *   electron-builder-squirrel-windows）+ Electron 内置 autoUpdater。**未签名可工作**
 *   （Squirrel.Windows 不强制签名）。
 *   feed = update.electronjs.org（public repo + GitHub Releases 免费服务，
 *   probe §6 已实证 egg-rolls/Vessel public）；它按平台过滤资产，npm release
 *   （只有 latest.json）不会干扰桌面 feed。启动检查 + 每 10 分钟复查，
 *   下载完成弹窗重启。【feed 闭环待 desktop.yml CI 首跑 + 首个 desktop-v* release 实证】
 * - **mac 未签名**：Squirrel.Mac 硬不可行（官方签名硬要求）⇒ 降级
 *   「检查新版 → 引导手动下载」（GitHub Releases API 过滤 desktop-v* tag）。
 * - **Linux**：Electron 无内置 auto-update ⇒ 同 mac 检查新版降级
 *   （AppImageUpdate 集成候后续卡）。
 *
 * 壳更新与 webui 更新双轴解耦：webui 随 gateway 部署即时更新（架构 A 天然，
 * build stamp 机制原样），壳只更新原生面。
 *
 * @module @vessel-agent/desktop/main/updater
 */

import { app, autoUpdater, dialog, shell } from 'electron';

const REPO = 'egg-rolls/Vessel';
const RELEASES_API = `https://api.github.com/repos/${REPO}/releases?per_page=30`;
const CHECK_INTERVAL_MS = 10 * 60 * 1000;
/** mac/Linux 走 GitHub API（未认证 60 次/小时/IP），周期放宽到 6 小时防限流。 */
const MANUAL_ONLY_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** desktop-v* tag → 版本；其余 tag（npm v*）返回 null。 */
function desktopTagVersion(tag: string): string | null {
  return tag.startsWith('desktop-v') ? tag.slice('desktop-v'.length) : null;
}

/**
 * 语义版本比较（本仓 tag 形态：X.Y.Z[-prerelease.N]）。
 * 返回 >0 = a 更新。prerelease < 同版本正式版；prerelease 段按点分逐段比
 * （数字段数值比，字母段字典比）——与 semver 核心口径一致，不引第三方依赖。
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

/** mac/Linux 降级路径：检查新版 → 引导手动下载。manual=true 时「已是最新」也弹窗。 */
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

/** Win Squirrel feed（update.electronjs.org，public repo 免费）。 */
function winFeedUrl(): string {
  return `https://update.electronjs.org/${REPO}/${process.platform}-${process.arch}/${app.getVersion()}`;
}

let winUpdaterReady = false;

function setupWinUpdater(): void {
  if (winUpdaterReady) return;
  winUpdaterReady = true;
  autoUpdater.setFeedURL({ url: winFeedUrl() });
  autoUpdater.on('update-downloaded', (_event, _releaseNotes, releaseName) => {
    void dialog
      .showMessageBox({
        type: 'info',
        title: '更新已就绪',
        message: `新版本 ${releaseName} 已下载完成。`,
        detail: '重启 Vessel 后生效。',
        buttons: ['立即重启', '稍后'],
        defaultId: 0,
        cancelId: 1,
      })
      .then((result) => {
        if (result.response === 0) autoUpdater.quitAndInstall();
      });
  });
  autoUpdater.on('error', (error) => {
    // 自动检查失败只留痕（网络抖动常见）；手动检查的报错走 checkForUpdates 的 catch。
    console.warn('[desktop] autoUpdater error:', error.message);
  });
}

/** 启动时调用：按平台接线 + 首次检查 + 周期复查。 */
export function startUpdateLoop(): void {
  if (!app.isPackaged) return; // dev 态不检查（Squirrel 只认安装态）。
  if (process.platform === 'win32') {
    setupWinUpdater();
    try {
      autoUpdater.checkForUpdates();
    } catch (error) {
      console.warn('[desktop] initial update check failed:', error);
    }
    setInterval(() => {
      try {
        autoUpdater.checkForUpdates();
      } catch (error) {
        console.warn('[desktop] periodic update check failed:', error);
      }
    }, CHECK_INTERVAL_MS);
    return;
  }
  void checkViaReleases(false);
  setInterval(() => void checkViaReleases(false), MANUAL_ONLY_INTERVAL_MS);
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
    setupWinUpdater();
    // Squirrel 的「无更新」是 204 静默；手动检查给一个即时反馈窗。
    void dialog.showMessageBox({
      type: 'info',
      title: '检查更新',
      message: '正在后台检查更新…',
      detail: '发现新版本会自动下载，完成后提示重启。',
    });
    try {
      autoUpdater.checkForUpdates();
    } catch (error) {
      console.warn('[desktop] manual update check failed:', error);
    }
    return;
  }
  void checkViaReleases(true);
}
