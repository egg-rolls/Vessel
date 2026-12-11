/**
 * boot_commit —— 本进程启动时运行的代码 checkout 的 git HEAD（ADR-110 决定3）。
 *
 * 语义写死（PM 验收口径）：
 * - **boot 时冻结**：调用方（`startGateway`）只在进程构造时读一次，随 nodeInfo 暴露；
 *   调用时**禁重读**（checkout 后续前进不影响本进程已运行的代码身份）。
 * - **无 git = `undefined`，不臆造**：发布 tarball、未装 git、目录不是 checkout 时返回
 *   `undefined`，health.get node 不带该字段（不知道≠不一致）。
 * - 读法优先 `git rev-parse --short HEAD`（与 CLI 侧 `readGitCommit()` 同步口径，保证
 *   `preflight deploy.running_commit` 可与 `checkout_commit` 直接对照）；git 二进制不可用
 *   （PATH 缺失 / worktree 的 `gitdir` 是异平台绝对路径）时**直接读 git 元数据文件**兜底
 *   （`.git` 文件 → `commondir` → `HEAD` → ref / `packed-refs`），前缀宽度取 8（本仓
 *   `--short` 实测宽度；仓库变大 auto abbrev 变化属已知边界，cross 源相减本就不允许）。
 *
 * 为什么在本包内单独实现而不 import 根仓 `src/shared/version.ts`：`@vessel-agent/serve`
 * 是被根仓依赖的独立 workspace 包，反向依赖根仓会造成循环；两处都只是同一 git 读法的
 * 薄封装，判据口径由本注释与版本读取处共同钉住。
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 兜底路径的前缀宽度（本仓 `git rev-parse --short` 实测 8 位）。 */
const SHORT_COMMIT_WIDTH = 8;

/** 从 `startDir` 向上找带 `.git` 的目录（worktree 的 `.git` 是文件也算）。 */
function findRepoRoot(startDir: string): string | undefined {
  let dir = startDir;
  for (let depth = 0; depth < 32; depth += 1) {
    if (existsSync(join(dir, '.git'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  return undefined;
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * 兜底路径的路径互认：WSL/Windows 混合环境（本仓开发与 CI 常态）下，WSL git 写的
 * `gitdir: /mnt/d/...` 在 Windows 进程里不可读，反之亦然 ⇒ 优先取存在的那一侧。
 * 只影响只读兜底（git 二进制可用时永远走 git）；两侧都不存在则原样返回（后续读失败）。
 */
function resolveExistingPath(candidate: string, baseDir: string): string {
  const abs = isAbsolute(candidate) ? candidate : resolve(baseDir, candidate);
  if (existsSync(abs)) return abs;
  const wsl = /^\/mnt\/([a-zA-Z])\/(.*)$/.exec(abs);
  const drive = wsl?.[1];
  const rest = wsl?.[2];
  if (drive !== undefined && rest !== undefined) {
    const win = `${drive.toUpperCase()}:\\${rest.replace(/\//g, '\\')}`;
    if (existsSync(win)) return win;
  }
  return abs;
}

/** `.git` 目录（worktree 时跟随 `gitdir:` 文件，再跟随 `commondir`）。 */
function resolveGitDirs(root: string): { gitDir: string; commonDir: string } | undefined {
  const dotGit = join(root, '.git');
  let gitDir = dotGit;
  try {
    if (!statSync(dotGit).isDirectory()) {
      const text = readText(dotGit);
      const ref = text === undefined ? undefined : /^gitdir:\s*(.+)$/m.exec(text)?.[1]?.trim();
      if (ref === undefined || ref === '') return undefined;
      gitDir = resolveExistingPath(ref, root);
    }
  } catch {
    return undefined;
  }
  // linked worktree：refs 在 common dir（`commondir` 相对 gitDir）。
  const common = readText(join(gitDir, 'commondir'))?.trim();
  const commonDir =
    common === undefined || common === '' ? gitDir : resolveExistingPath(common, gitDir);
  return { gitDir, commonDir };
}

/** 直接读 git 元数据得 HEAD（完整 sha）；任何一步缺失 ⇒ undefined。 */
function readHeadFromFiles(root: string): string | undefined {
  const dirs = resolveGitDirs(root);
  if (dirs === undefined) return undefined;
  const head = readText(join(dirs.gitDir, 'HEAD'))?.trim();
  if (head === undefined || head === '') return undefined;
  if (/^[0-9a-f]{40,64}$/i.test(head)) return head; // detached HEAD
  const ref = /^ref:\s*(.+)$/.exec(head)?.[1]?.trim();
  if (ref === undefined || ref === '') return undefined;
  // ref 先在 common dir（普通分支/共享 refs），再退 gitDir（worktree 私有面）。
  for (const dir of [dirs.commonDir, dirs.gitDir]) {
    const sha = readText(join(dir, ref))?.trim();
    if (sha !== undefined && /^[0-9a-f]{40,64}$/i.test(sha)) return sha;
  }
  const packed = readText(join(dirs.commonDir, 'packed-refs'));
  if (packed !== undefined) {
    for (const line of packed.split('\n')) {
      if (line.startsWith('#') || line.startsWith('^')) continue;
      const space = line.indexOf(' ');
      if (space <= 0) continue;
      if (line.slice(space + 1).trim() !== ref) continue;
      const sha = line.slice(0, space).trim();
      if (/^[0-9a-f]{40,64}$/i.test(sha)) return sha;
    }
  }
  return undefined;
}

/**
 * 读 `moduleDir` 所属 checkout 的 git HEAD（short）。不可用 ⇒ `undefined`。
 *
 * 默认从本模块文件位置向上找 checkout 根：进程 cwd 可能是用户工作区，不能作依据；
 * 运行的是本文件所在的包/仓，模块位置才是代码身份的正确锚点。
 */
export function resolveBootCommit(
  moduleDir: string = dirname(fileURLToPath(import.meta.url)),
): string | undefined {
  const root = findRepoRoot(moduleDir);
  if (root === undefined) return undefined;
  // 发布形态防护：模块装在**用户项目**的 node_modules 里时，向上找到的 .git 是用户项目仓，
  // 那份 HEAD 不是本代码的身份（不能拿用户项目 commit 冒充 boot 身份）⇒ 一律 undefined。
  // bun/pnpm workspace 的软链在运行期会解析成真实路径（不含 node_modules），开发态不受影响。
  const rel = relative(root, moduleDir).split(/[\\/]/);
  if (rel.includes('node_modules')) return undefined;
  try {
    const out = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      // Windows：git 是控制台程序，后台读取时不要弹可见窗。
      windowsHide: true,
    }).trim();
    if (out.length > 0) return out;
  } catch {
    // 落到下面的元数据文件兜底（git 二进制不可用 ≠ 不知道 HEAD）。
  }
  const sha = readHeadFromFiles(root);
  return sha === undefined ? undefined : sha.slice(0, SHORT_COMMIT_WIDTH);
}
