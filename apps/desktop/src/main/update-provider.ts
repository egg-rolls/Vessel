/**
 * electron-updater github provider 的 desktop-v* tag 命名空间适配器。
 *
 * 背景（红发现，electron-updater 6.8.11 现装源码实证）：stock GitHubProvider
 * 的 allowPrerelease 选择循环以 `semver.valid(tag)` 为闸（GitHubProvider.js:69）
 * ——desktop-v* 前缀 tag 非裸 semver，**整条被跳过**；唯一可选中的 npm v* tag
 * 资产里没有 latest.yml ⇒ ERR_UPDATER_CHANNEL_FILE_NOT_FOUND。两发布线
 * （npm v* / desktop desktop-v*）同仓共存，tag 命名空间不可合并（同号冲突）。
 *
 * 适配（官方 custom provider 扩展点，providerFactory.js:56-63）：继承
 * GitHubProvider，选择/channel/semver/release-notes 逻辑**全量复用父类**，
 * 仅在三个网络边界做 tag 命名空间翻译：
 * 1. Atom feed（httpRequest）：整条剔除 npm 线条目（选择域 = 仅 desktop 线，
 *    消两线发布时序依赖；stable-current 首条目分支无 semver 闸，废 tag 不够）
 *    + desktop-v* → v*（进父类 semver/channel 可选域）；
 * 2. channel file 请求（createRequestOptions）：下载径 v* → desktop-v* 还原
 *    （latest.yml 实在 desktop-v* tag 资产下）；
 * 3. resolveFiles：同还原（installer/blockmap 下载 URL；blockmap URL 由
 *    fileInfo.url 派生，随还原）。
 *
 * allowPrerelease=true（updater.ts 设置）驱动父类 prerelease 选择循环；
 * beta channel 文件（beta.yml）不存在时父类自动回落 latest.yml 单源
 * （GitHubProvider.js:138-141）。本模块零 electron import（纯 provider 逻辑）。
 *
 * @module @vessel-agent/desktop/main/update-provider
 */

import type { CancellationToken, CustomPublishOptions } from 'builder-util-runtime';
import type { OutgoingHttpHeaders, RequestOptions } from 'node:http';
import { URL } from 'node:url';
import { GitHubProvider } from 'electron-updater/out/providers/GitHubProvider';

/** 下载径 tag 还原：裸 v* → desktop-v*（资产真实 tag 前缀）。 */
const DOWNLOAD_PATH_PREFIX = '/releases/download/v';
const DESKTOP_DOWNLOAD_PATH_PREFIX = '/releases/download/desktop-v';

/**
 * Atom feed 选择域收敛 = 仅 desktop 线：
 * 1. 整条剔除 npm 线条目（link href 裸 `/tag/v` 前缀；`/tag/desktop-v` 不含
 *    该子串，两域不相交）——父类 stable-current 首条目分支**无 semver 闸**，
 *    仅废 tag 不够，必须出选择域；
 * 2. desktop-v* → 裸 v*（进父类 semver/channel 逻辑）。
 * beta channel 循环与首条目分支两路皆确定选中最新 desktop release，
 * 与两线发布时序无关。
 */
function rewriteFeedTags(feedXml: string): string {
  return feedXml
    .replace(/<entry>[\s\S]*?<\/entry>/g, (entry) => {
      const href = /<link[^>]*href="([^"]*)"/.exec(entry)?.[1];
      return href !== undefined && href.includes('/tag/v') ? '' : entry;
    })
    .replaceAll('/tag/desktop-v', '/tag/v');
}

/** 下载 URL tag 还原（只动 /releases/download/ 段，atom/API 径不触）。 */
function restoreDownloadUrl(url: URL): URL {
  if (!url.pathname.includes(DOWNLOAD_PATH_PREFIX)) return url;
  const fixed = new URL(url.href);
  fixed.pathname = fixed.pathname.replace(DOWNLOAD_PATH_PREFIX, DESKTOP_DOWNLOAD_PATH_PREFIX);
  return fixed;
}

type GithubUpdateInfo = Parameters<GitHubProvider['resolveFiles']>[0];
type ResolvedFiles = ReturnType<GitHubProvider['resolveFiles']>;

export class DesktopGitHubProvider extends GitHubProvider {
  /** Atom feed：tag 命名空间翻译（选择域 = 仅 desktop 线，裸 semver 形）。 */
  protected override async httpRequest(
    url: URL,
    headers?: OutgoingHttpHeaders | null,
    cancellationToken?: CancellationToken,
  ): Promise<string | null> {
    const raw = await super.httpRequest(url, headers, cancellationToken);
    if (raw != null && url.pathname.endsWith('.atom')) return rewriteFeedTags(raw);
    return raw;
  }

  /** channel file（latest.yml）请求 URL：还原 desktop-v* 真实 tag。 */
  protected override createRequestOptions(
    url: URL,
    headers?: OutgoingHttpHeaders | null,
  ): RequestOptions {
    return super.createRequestOptions(restoreDownloadUrl(url), headers);
  }

  /** installer/blockmap 下载 URL：同还原（父类 getBaseDownloadPath 私有，出口补译）。 */
  override resolveFiles(updateInfo: GithubUpdateInfo): ResolvedFiles {
    return super.resolveFiles(updateInfo).map((file) => ({
      ...file,
      url: restoreDownloadUrl(file.url),
    }));
  }
}

/** setFeedURL 入参（custom 扩展点 + github owner/repo；repo 身份单源 REPO）。 */
export function desktopFeedOptions(repo: string): CustomPublishOptions {
  const [owner, name] = repo.split('/');
  return {
    provider: 'custom',
    owner,
    repo: name,
    // 构造器形参 GithubOptions 与 CustomPublishOptions 的 provider 字面量互斥
    //（TS 逆变闸）；运行时 providerFactory 原样透传 options（owner/repo 在位），
    // 父类构造器只读 owner/repo/host 等 github 字段，不读 provider 字面量。
    updateProvider: DesktopGitHubProvider as unknown as CustomPublishOptions['updateProvider'],
  };
}