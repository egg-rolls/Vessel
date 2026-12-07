/**
 * 显式工作区绑定（active workspace）的**写时校验**（main 裁：最早失败点）。
 *
 * 只做三项（不多做）：
 * 1. 必须是**绝对路径**；
 * 2. 必须**存在且是目录**；
 * 3. **解析后落在该目录所属 git 仓库的主 checkout 内 ⇒ 拒**（主 checkout 由
 *    `git worktree list --porcelain` 的第一条 `worktree` 行给出；候选目录不是 git
 *    仓库 / git 不可用时本项不适用，按通过处理）。
 *
 * 刻意**不做**的事：不在这里判 allowed_roots / deny_paths（那是插件面
 * `plugins/tools/basic-tools/src/path-boundary.ts` 的单一真值源，agent/serve 层拿不到，
 * 也不新造第二套边界判定）——越界由 tool 时既有 path-boundary 兜底。
 *
 * 校验失败一律 **fail-loud**（create/update 直接拒），不做静默降级：目录被删 /
 * 路径写错时若静默回落，成员会在**预期之外**的目录里读写文件——正是丢文件类事故的形状。
 *
 * @module @vessel-agent/agent
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

import { isUsableDirectory } from './member-cwd.js';

export type ActiveWorkspaceErrorCode =
  | 'active_workspace_not_absolute'
  | 'active_workspace_not_a_directory'
  | 'active_workspace_is_main_checkout';

export type ActiveWorkspaceCheck =
  | { ok: true; value: string }
  | { ok: false; code: ActiveWorkspaceErrorCode; message: string };

/** 解析真实路径；失败（不存在 / 权限）时原样返回。 */
function realOrSelf(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return target;
  }
}

/**
 * WSL drvfs 路径（`/mnt/d/...`）→ Windows 盘符路径（`D:/...`）。
 *
 * 只在 win32 宿主需要：混合环境里 linked worktree 的 `.git` 文件可能是 WSL 写的
 * （`gitdir: /mnt/d/...`），Windows git / fs 读不懂 ⇒ 归一化后再用。
 */
function toHostPath(target: string): string {
  if (process.platform !== 'win32') return target;
  const matched = /^\/mnt\/([a-zA-Z])\/(.*)$/.exec(target);
  const letter = matched?.[1];
  const rest = matched?.[2];
  if (letter === undefined || rest === undefined) return target;
  return `${letter.toUpperCase()}:/${rest}`;
}

/**
 * fs-only：该目录所属 git 仓库的**主 checkout** 根（**不调用 git**）。
 *
 * - 向上找到 `.git` **目录** ⇒ 那就是主 checkout；
 * - 找到 `.git` **文件**（linked worktree）⇒ 读 `gitdir:` 行（`<mainRoot>/.git/worktrees/<name>`）
 *   ⇒ 主 checkout ＝ `dirname(dirname(gitdir))` 的父目录；
 * - 都找不到 ⇒ `undefined`。
 *
 * 为什么不直接 `git -C <dir> worktree list`：混合环境（WSL 写的 `.git` 文件 + Windows git）
 * 下 git 会在 linked worktree 里直接 `not a git repository`；fs 定位不依赖 git 读 `.git` 文件。
 */
function mainCheckoutRootFrom(dir: string): string | undefined {
  let current = dir;
  for (;;) {
    const gitPath = path.join(current, '.git');
    try {
      const stat = statSync(gitPath);
      if (stat.isDirectory()) return current;
      if (stat.isFile()) {
        const content = readFileSync(gitPath, 'utf-8');
        const matched = /^gitdir:\s*(.+)$/m.exec(content);
        const gitdir = matched?.[1]?.trim();
        if (gitdir === undefined || gitdir === '') return undefined;
        const commonDir = path.dirname(path.dirname(gitdir));
        return path.dirname(commonDir);
      }
    } catch {
      // 没有 .git：继续上溯
    }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/** `git worktree list --porcelain` 的解析结果（第一条＝主 checkout）。 */
export interface WorktreeListing {
  /** 主 checkout 根（第一条 `worktree` 行；已 realpath）。 */
  mainRoot?: string;
  /** 全部 worktree 根（含主 checkout；已 realpath、去重、保序）。 */
  roots: string[];
}

interface CachedListing {
  listing: WorktreeListing;
  /** 失效判据：主 checkout `.git/worktrees` 目录 mtime（worktree add/remove 会改它）。 */
  worktreesDirMtimeMs: number | undefined;
}

const listingCache = new Map<string, CachedListing>();
/**
 * 批③（main 裁 ①）：枚举失败的**短 TTL 负缓存**——避免每次工具调用都重试一次 git
 * （每次最多 5s 超时）。TTL 到期后自然重试。
 */
const NEGATIVE_TTL_MS = 5000;
const failureCache = new Map<string, number>();

/** 主 checkout 的 `.git/worktrees` 目录 mtime；目录不存在（无 linked worktree）⇒ undefined。 */
function worktreesDirMtimeMs(mainRoot: string | undefined): number | undefined {
  if (mainRoot === undefined) return undefined;
  try {
    return statSync(path.join(mainRoot, '.git', 'worktrees')).mtimeMs;
  } catch {
    return undefined;
  }
}

function enumerateWorktrees(cwd: string): WorktreeListing | undefined {
  try {
    const out = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      windowsHide: true,
    });
    const roots: string[] = [];
    for (const line of out.split('\n')) {
      if (!line.startsWith('worktree ')) continue;
      const value = line.slice('worktree '.length).trim();
      if (value === '') continue;
      // 逐条归一化到宿主路径：混合环境（WSL 建的 worktree 记成 `/mnt/d/...`）下
      // 不归一化会让「自己的根剔除」与 `isWithin` 全部失配（保护静默失效）。
      const canonical = realOrSelf(toHostPath(value));
      if (!roots.includes(canonical)) roots.push(canonical);
    }
    if (roots.length === 0) return undefined;
    return { mainRoot: roots[0], roots };
  } catch {
    return undefined;
  }
}

/**
 * 枚举 `cwd` 所属 git 仓库的**全部** worktree（**单源**：批② 写时校验与批③ 受保护根共用，
 * 禁止第二套 `git worktree list` 枚举）。
 *
 * 缓存按 `cwd`（realpath）键；失效判据＝主 checkout `.git/worktrees` 目录 mtime
 * （`git worktree add/remove` 必改它）。非仓库 / git 不可用 ⇒ `undefined`，并进**短 TTL 负缓存**
 * （`NEGATIVE_TTL_MS`，main 裁 ①：避免每次工具调用都重试一次 git）；TTL 到期后自然重算。
 */
export function listWorktrees(cwd: string): WorktreeListing | undefined {
  const key = realOrSelf(cwd);
  const cached = listingCache.get(key);
  if (
    cached !== undefined &&
    cached.worktreesDirMtimeMs === worktreesDirMtimeMs(cached.listing.mainRoot)
  ) {
    return cached.listing;
  }
  const failedUntil = failureCache.get(key);
  if (failedUntil !== undefined && Date.now() < failedUntil) return undefined;
  const listing = enumerateWorktrees(key);
  const resolved =
    listing ??
    // 混合环境兜底：cwd 若是 linked worktree 且其 `.git` 文件是另一种路径方言（WSL 写的），
    // git 读不懂 ⇒ 用 fs 定位主 checkout，在**主 checkout** 枚举（同一仓库 ⇒ 同一列表）。
    (() => {
      const mainRoot = mainCheckoutRootFrom(key);
      return mainRoot === undefined ? undefined : enumerateWorktrees(toHostPath(mainRoot));
    })();
  if (resolved === undefined) {
    failureCache.set(key, Date.now() + NEGATIVE_TTL_MS);
    return undefined;
  }
  failureCache.delete(key);
  listingCache.set(key, {
    listing: resolved,
    worktreesDirMtimeMs: worktreesDirMtimeMs(resolved.mainRoot),
  });
  return resolved;
}

/** 该目录所属 git 仓库的**主 worktree**；非仓库 / git 不可用 ⇒ `undefined`（本项不适用）。 */
function mainWorktreeOf(dir: string): string | undefined {
  return listWorktrees(dir)?.mainRoot;
}

/** `child` 是否等于 `parent` 或落在其下（两条路径都已 realpath；win32 比较天然大小写不敏感）。 */
function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * 校验一个显式绑定目录。
 *
 * 成功时返回**解析后的绝对路径**（realpath；调用方据此落记录，避免后续比较漂移）。
 */
export function checkActiveWorkspace(candidate: string): ActiveWorkspaceCheck {
  const value = candidate.trim();
  if (value === '' || !path.isAbsolute(value)) {
    return {
      ok: false,
      code: 'active_workspace_not_absolute',
      message: `active_workspace must be an absolute path: ${candidate}`,
    };
  }
  if (!isUsableDirectory(value)) {
    return {
      ok: false,
      code: 'active_workspace_not_a_directory',
      message: `active_workspace must be an existing directory: ${value}`,
    };
  }
  const resolved = realOrSelf(value);
  const main = mainWorktreeOf(resolved);
  if (main !== undefined && isInside(realOrSelf(main), resolved)) {
    return {
      ok: false,
      code: 'active_workspace_is_main_checkout',
      message: `active_workspace must not resolve into the main checkout: ${resolved} (main worktree: ${main})`,
    };
  }
  return { ok: true, value: resolved };
}

/** 本模块所在安装树的目录（定位本仓库用；不依赖 `process.cwd()`）。 */
const MODULE_DIR = import.meta.dir;

/**
 * 批③：写类越根保护的**受保护根**派生（main 裁 a/b/e/①/②）。
 *
 * - 枚举**在主 checkout 的 repo root 跑**（先由本安装树定位主 checkout，再在主 checkout
 *   枚举；**不在成员 cwd 跑**），全量列表为准（含 `fleets/*`，不特判）。
 * - 仅当成员有**显式** `activeWorkspace` 时才有受保护根；缺省（未绑定）⇒ 空数组
 *   （共享主 checkout 不算受保护根）。
 * - 受保护根＝**除 `own` 本身以外的全部 worktree 根**（含主 checkout）。main 裁 ②：
 *   **他人 worktree 根与主 checkout 优先于 own 豁免**——own 豁免只对「不落在任何其他
 *   worktree 根内」的路径生效（因此把 `activeWorkspace` 绑到包含他人 worktree 的父目录
 *   也不能绕过保护；若 own 只是某个 worktree 的子目录，则该 worktree 根仍在保护集内）。
 * - 枚举失败（非仓库 / git 不可用 / 超时）⇒ `protectedRoots: []` ＋ **`enumerationFailed: true`**
 *   （main 裁 ①：工具侧据此 deny 模式 fail-loud、ask 模式回落 ask、off 不受限）。
 */
export function protectedRootsFor(activeWorkspace: string | undefined): {
  protectedRoots: string[];
  ownWorkspace?: string;
  enumerationFailed?: boolean;
} {
  if (activeWorkspace === undefined || activeWorkspace.trim() === '') {
    return { protectedRoots: [] };
  }
  const own = realOrSelf(activeWorkspace.trim());
  // main 裁 (a)：**在主 checkout 的 repo root 枚举**（不在成员 cwd）。主 checkout 由 fs 定位
  // （不依赖 git 读 linked worktree 的 `.git` 文件——混合环境下它可能是另一种路径方言）；
  // 定位失败才退回「在本安装树枚举」（同一仓库 ⇒ 同一列表）。
  const mainRoot = mainCheckoutRootFrom(MODULE_DIR);
  const listing =
    mainRoot === undefined
      ? listWorktrees(MODULE_DIR)
      : (listWorktrees(toHostPath(mainRoot)) ?? listWorktrees(MODULE_DIR));
  if (listing === undefined) {
    return { protectedRoots: [], ownWorkspace: own, enumerationFailed: true };
  }
  return {
    protectedRoots: listing.roots.filter((root) => root !== own),
    ownWorkspace: own,
  };
}
