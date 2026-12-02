/**
 * 壳更新 —— 三平台统一「检查新版 → 引导手动下载」（用户裁 A，P1 验收口径
 * 「更新检查通知闭环」）：
 *
 * - **Win**：原 Squirrel.Windows + update.electronjs.org feed 自动更新路**移除**。
 *   feed 结构性不可达（release lead 官方源实证 BLOCKER）：update.electronjs.org
 *   服务端 updates.ts:416 跳过一切 prerelease release，且 tag 须裸 semver——
 *   本仓 desktop-v* tag + beta prerelease 旗标双杀，非「待测」而是不可达。
 *   包装产物 squirrel/nupkg/RELEASES 保留无害（未来 stable 线签名裁毕可复 feed，
 *   不预建）。
 * - **mac 未签名**：Squirrel.Mac 硬不可行（官方签名硬要求）。
 * - **Linux**：Electron 无内置 auto-update（AppImageUpdate 集成候后续卡）。
 *
 * 三平台同走 GitHub Releases API 检查（desktop-v* tag 过滤 + semver 比较，
 * 单源 checkViaReleases）：启动 + 每 6h 复查（未认证 API 60 次/小时/IP 限流）+
 * 菜单手动检查；发现新版弹窗引导前往 GitHub Releases 手动下载。
 *
 * 壳更新与 webui 更新双轴解耦：webui 随 gateway 部署即时更新（架构 A 天然，
 * build stamp 机制原样），壳只更新原生面。
 *
 * @module @vessel-agent/desktop/main/updater
 */

import { app, dialog, shell } from 'electron';

const REPO = 'egg-rolls/Vessel';
const RELEASES_API = `https://api.github.com/repos/${REPO}/releases?per_page=100`;
/** 三平台走 GitHub API（未认证 60 次/小时/IP），周期放宽到 6 小时防限流。 */
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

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

/** 三平台统一路径：检查新版 → 引导手动下载。manual=true 时「已是最新」也弹窗。 */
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
          : process.platform === 'win32'
            ? '当前版本线不提供自动更新（更新服务不支持 prerelease 版本）。请手动下载新安装包覆盖安装。'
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

/** 启动时调用：三平台统一首次检查 + 周期复查。 */
export function startUpdateLoop(): void {
  if (!app.isPackaged) return; // dev 态不检查（版本号是占位，比较无意义）。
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
  void checkViaReleases(true);
}
