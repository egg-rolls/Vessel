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
  | 'active_workspace_is_main_checkout'
  /**
   * 批③（main 裁 ③）：绑定目录**严格**落在任一 worktree 根内且不等于该根。
   * own 要么等于某根、要么与所有根不相交——写期「受保护根优先于 own 豁免」才不会锁死合法绑定。
   */
  | 'active_workspace_inside_worktree'
  /**
   * 批③（main 裁 ④，纳入批② 候裁 1）：worktree 枚举失败（git 不可用／超时／解析失败）——
   * **fail-loud 拒绝**；仅「不是 git 仓库」放行（该项不适用）。
   */
  | 'active_workspace_enumeration_failed';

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

/**
 * 枚举失败原因（main 裁 ④）：**仅「非 git 仓库」放行**（视同无受保护根／校验项不适用）；
 * 其余（git 不可用／超时／解析失败）一律按**枚举失败**处理。
 */
export type WorktreeListFailure =
  | 'not_a_repo'
  | 'git_unavailable'
  | 'timeout'
  | 'parse_failed'
  /**
   * 闸1 必修 F2：存在**无法归一化为宿主绝对路径**的 root（如 WSL 原生 `/home/...`）——
   * 这种 root 与宿主路径永不相等 ⇒ `isWithin` 恒 false ⇒ **该 worktree 静默不受保护**。
   * 故按枚举失败处理（deny 模式 fail-loud／ask 回落），绝不静默放行。
   */
  | 'unnormalized_root';

export type WorktreeListResult =
  | { ok: true; listing: WorktreeListing }
  | { ok: false; reason: WorktreeListFailure };

interface CachedListing {
  listing: WorktreeListing;
  /** 失效判据：主 checkout `.git/worktrees` 目录 mtime（worktree add/remove 会改它）。 */
  worktreesDirMtimeMs: number | undefined;
  /**
   * 闸1 建议 F1：**正缓存 TTL 上界**（与负缓存同源 5s）——`git worktree move` 只重写
   * `<name>/gitdir` 与目标 `.git` 文件，**父目录 mtime 不变** ⇒ 仅靠 mtime 会漏；
   * 同 tick 内 add+remove 也可能漏。TTL 到期即重枚举。
   */
  expiresAt: number;
}

interface CachedFailure {
  reason: WorktreeListFailure;
  expiresAt: number;
}

const listingCache = new Map<string, CachedListing>();
/**
 * 批③（main 裁 ①/②＋闸1 F1）：worktree 枚举缓存的 TTL——**正/负缓存同源，写死 5s，不新增配置键**。
 * 负缓存避免每次工具调用都重试一次 git（每次最多 5s 超时）；正缓存 TTL 兜住
 * `git worktree move`（父目录 mtime 不变）与同 tick add+remove 的漏判。
 */
const CACHE_TTL_MS = 5000;
const failureCache = new Map<string, CachedFailure>();

/** 主 checkout 的 `.git/worktrees` 目录 mtime；目录不存在（无 linked worktree）⇒ undefined。 */
function worktreesDirMtimeMs(mainRoot: string | undefined): number | undefined {
  if (mainRoot === undefined) return undefined;
  try {
    return statSync(path.join(mainRoot, '.git', 'worktrees')).mtimeMs;
  } catch {
    return undefined;
  }
}

/** 把 execFileSync 的失败归类（main 裁 ④）：仅「不是 git 仓库」可放行。 */
function classifyGitFailure(error: unknown): WorktreeListFailure {
  const failure = error as { code?: unknown; signal?: unknown; killed?: unknown; stderr?: unknown };
  if (failure.code === 'ENOENT') return 'git_unavailable';
  if (failure.killed === true || failure.signal === 'SIGTERM') return 'timeout';
  const stderr = typeof failure.stderr === 'string' ? failure.stderr : String(failure.stderr ?? '');
  if (/not a git repository/i.test(stderr)) return 'not_a_repo';
  return 'git_unavailable';
}

/**
 * 把 git 输出的一条 root 归一化为**宿主绝对路径**；做不到 ⇒ `undefined`（闸1 必修 F2：
 * 未归一化的 root 会让该 worktree 静默不受保护，必须按枚举失败处理）。
 */
function normalizeRoot(value: string): string | undefined {
  const host = toHostPath(value);
  const hostAbsolute =
    process.platform === 'win32'
      ? /^[a-zA-Z]:[\\/]/.test(host) || host.startsWith('\\\\')
      : path.isAbsolute(host);
  if (!hostAbsolute) return undefined;
  return realOrSelf(host);
}

function enumerateWorktrees(cwd: string): WorktreeListResult {
  try {
    const out = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd,
      encoding: 'utf-8',
      // stderr 必须留管道：失败归类要区分「不是 git 仓库」与「git 不可用」。
      stdio: ['ignore', 'pipe', 'pipe'],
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
      const canonical = normalizeRoot(value);
      if (canonical === undefined) return { ok: false, reason: 'unnormalized_root' };
      if (!roots.includes(canonical)) roots.push(canonical);
    }
    if (roots.length === 0) return { ok: false, reason: 'parse_failed' };
    return { ok: true, listing: { mainRoot: roots[0], roots } };
  } catch (error) {
    return { ok: false, reason: classifyGitFailure(error) };
  }
}

/**
 * 枚举 `cwd` 所属 git 仓库的**全部** worktree（**单源**：批② 写时校验与批③ 受保护根共用，
 * 禁止第二套 `git worktree list` 枚举）。
 *
 * 缓存按 `cwd`（realpath）键；失效判据＝主 checkout `.git/worktrees` 目录 mtime
 * （`git worktree add/remove` 必改它）。失败返回 `{ ok: false, reason }` 并进**短 TTL 负缓存**
 * （`NEGATIVE_TTL_MS`，写死 5s）；**调用方按 `reason` 决定放行与否**（main 裁 ④：
 * 仅 `not_a_repo` 放行）。
 */
export function listWorktrees(cwd: string): WorktreeListResult {
  const key = realOrSelf(cwd);
  const cached = listingCache.get(key);
  if (
    cached !== undefined &&
    Date.now() < cached.expiresAt &&
    cached.worktreesDirMtimeMs === worktreesDirMtimeMs(cached.listing.mainRoot)
  ) {
    return { ok: true, listing: cached.listing };
  }
  const failed = failureCache.get(key);
  if (failed !== undefined && Date.now() < failed.expiresAt) {
    return { ok: false, reason: failed.reason };
  }
  let result = enumerateWorktrees(toHostPath(key));
  if (!result.ok) {
    // 混合环境兜底：cwd 若是 linked worktree 且其 `.git` 文件是另一种路径方言（WSL 写的），
    // git 读不懂 ⇒ 用 fs 定位主 checkout，在**主 checkout** 枚举（同一仓库 ⇒ 同一列表）。
    const mainRoot = mainCheckoutRootFrom(key);
    if (mainRoot !== undefined) result = enumerateWorktrees(toHostPath(mainRoot));
  }
  if (!result.ok) {
    failureCache.set(key, { reason: result.reason, expiresAt: Date.now() + CACHE_TTL_MS });
    return result;
  }
  failureCache.delete(key);
  listingCache.set(key, {
    listing: result.listing,
    worktreesDirMtimeMs: worktreesDirMtimeMs(result.listing.mainRoot),
    expiresAt: Date.now() + CACHE_TTL_MS,
  });
  return result;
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
  const listed = listWorktrees(resolved);
  if (!listed.ok) {
    // main 裁 ④：仅「不是 git 仓库」放行（该项不适用）；其余一律 fail-loud 拒绝。
    if (listed.reason === 'not_a_repo') return { ok: true, value: resolved };
    return {
      ok: false,
      code: 'active_workspace_enumeration_failed',
      message: `active_workspace could not be validated: git worktree enumeration failed (${listed.reason})`,
    };
  }
  const main = listed.listing.mainRoot;
  if (main !== undefined && isInside(realOrSelf(main), resolved)) {
    return {
      ok: false,
      code: 'active_workspace_is_main_checkout',
      message: `active_workspace must not resolve into the main checkout: ${resolved} (main worktree: ${main})`,
    };
  }
  // main 裁 ③：绑定目录不得**严格**落在任一 worktree 根内（等于某根可以；与所有根不相交可以）。
  const container = listed.listing.roots.find(
    (root) => root !== resolved && isInside(root, resolved),
  );
  if (container !== undefined) {
    return {
      ok: false,
      code: 'active_workspace_inside_worktree',
      message: `active_workspace must not be a subdirectory of a worktree root: ${resolved} (worktree root: ${container})`,
    };
  }
  return { ok: true, value: resolved };
}

/** 本模块所在安装树的目录（定位本仓库用；不依赖 `process.cwd()`）。 */
const MODULE_DIR = import.meta.dir;

const warnedEnumerationFailures = new Set<WorktreeListFailure>();

/**
 * 批③（main 闸2 观测性小项）：provider 侧按 `reason` 记**一次**日志——**不改信封契约**
 * （`SerializedBoundary` 不带 reason），只让运维能区分 `git_unavailable`／`timeout`／
 * `parse_failed`／`unnormalized_root`（工具侧错误文案是通用的）。同一 reason 只记一次，避免刷屏。
 */
function warnEnumerationFailureOnce(reason: WorktreeListFailure): void {
  if (warnedEnumerationFailures.has(reason)) return;
  warnedEnumerationFailures.add(reason);
  console.warn(
    `[basic-tools.write_confine] 受保护根枚举失败（reason=${reason}）：` +
      'deny 模式将拒绝 activeWorkspace 之外的一切写；ask 模式回落 ask；off 不受影响。',
  );
}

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
 * - 枚举失败 ⇒ `protectedRoots: []` ＋ 按原因分流（main 裁 ④）：**仅「不是 git 仓库」**
 *   视同无受保护根（不标失败）；git 不可用／超时／解析失败 ⇒ **`enumerationFailed: true`**
 *   （工具侧据此 deny 模式返回 deny＋可见 reason、ask 模式回落 ask、off 不受限）。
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
  const primary = mainRoot === undefined ? undefined : listWorktrees(toHostPath(mainRoot));
  const listed = primary !== undefined && primary.ok ? primary : listWorktrees(MODULE_DIR);
  if (!listed.ok) {
    if (listed.reason !== 'not_a_repo') {
      warnEnumerationFailureOnce(listed.reason);
      return { protectedRoots: [], ownWorkspace: own, enumerationFailed: true };
    }
    return { protectedRoots: [], ownWorkspace: own };
  }
  return {
    protectedRoots: listed.listing.roots.filter((root) => root !== own),
    ownWorkspace: own,
  };
}
