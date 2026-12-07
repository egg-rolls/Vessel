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
import { realpathSync } from 'node:fs';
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

/** 该目录所属 git 仓库的**主 worktree**；非仓库 / git 不可用 ⇒ `undefined`（本项不适用）。 */
function mainWorktreeOf(dir: string): string | undefined {
  try {
    const out = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: dir,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      windowsHide: true,
    });
    const first = out.split('\n').find((line) => line.startsWith('worktree '));
    const value = first === undefined ? '' : first.slice('worktree '.length).trim();
    return value === '' ? undefined : value;
  } catch {
    return undefined;
  }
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
