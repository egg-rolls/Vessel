/**
 * q-build-provenance：构建产物的**内容指纹**（不是 ref）。
 *
 * 事故（2026-12-11）：一次 `build:web` 的三项后置断言（`stale=false`／首页 200／资产 hash 变）
 * 全绿，但产物里没有目标改动——构建输入是**磁盘工作树**（索引停在旧 commit、缺 6 个文件），
 * 而 `build.json.commit` 取的是 `git rev-parse HEAD`（**ref**）。⇒ 「已部署」可被伪证。
 *
 * 两种指纹（同一算法，写死）：
 *   1. **dist_digest** ＝ 对 `apps/web/dist` 内全部文件（**排除 `build.json` 自身**，否则
 *      自指）按**相对路径**排序 → 逐文件 sha256 → 拼 `"<rel> <sha>\n"` 清单 → 再 sha256。
 *      与 cwd 无关：任何人任意目录重算同值 ⇒ 才认「同一产物」。
 *   2. **inputs_digest** ＝ 同算法作用于**构建输入集合的磁盘内容**（`src/**`、`index.html`、
 *      `vite.config.ts`、`package.json`、`tsconfig.json`、仓库根 `package.json`／`bun.lock`）。
 *      **必须读磁盘**：`git rev-parse <sha>:apps/web`／`git ls-tree` 的提交图值只描述 ref，
 *      覆盖不了 staged 删除/未提交差异——那正是本次事故的成因，明令禁止。
 *
 * `commit` 字段保留但只作 **ref** 记录（`commit_is_ref: true`），**不参与判定**；判定只认
 * dist_digest／inputs_digest／inputs_mismatch。
 *
 * 与 ops 的只读复算脚本（docs/dev/ops/dist-fingerprint.py）必须**逐字同算法**：相对路径用
 * `/` 分隔、清单行 `"<rel> <sha256>\n"`、按 rel 字典序排序、dist 侧排除顶层 `build.json`。
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/** 产物清单文件名：自身不进 dist_digest（自指会让复算不可能）。 */
export const BUILD_MANIFEST_NAME = 'build.json';

/** 输入集合（相对仓库根）：构建真正吃进产物的磁盘内容面。 */
export const WEB_INPUT_PATHS = [
  'apps/web/src',
  'apps/web/index.html',
  'apps/web/vite.config.ts',
  'apps/web/package.json',
  'apps/web/tsconfig.json',
  'package.json',
  'bun.lock',
] as const;

/** 输入集合在跑 `git status` 时的 pathspec（与 WEB_INPUT_PATHS 同源）。 */
export const WEB_INPUT_PATHSPEC = WEB_INPUT_PATHS;

export interface ProvenanceDigest {
  /** 内容指纹（hex sha256）。 */
  digest: string;
  /** 参与计算的文件数。 */
  files: number;
  /** `"<rel> <sha256>"` 行（已按 rel 排序）。 */
  manifest: string[];
}

export interface InputsProvenance extends ProvenanceDigest {
  /** 工作树输入与 HEAD 是否不一致（true ⇒ 本次构建输入不可用 ref 佐证）。 */
  mismatch: boolean;
  /** mismatch 的判据来源（`git status --porcelain` 原文行）。 */
  mismatchPaths: string[];
  /** mismatch 结论的来源：`git_status`（正常）／`git_unavailable`（无法证明一致 ⇒ fail-safe true）。 */
  mismatchSource: 'git_status' | 'git_unavailable';
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** 递归收集文件（跳过 node_modules 与给定后缀；默认都不跳）。 */
export function walkFiles(
  root: string,
  options: { skipDirs?: readonly string[]; skipSuffixes?: readonly string[] } = {},
): string[] {
  const skipDirs = new Set(options.skipDirs ?? []);
  const skipSuffixes = options.skipSuffixes ?? [];
  const out: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name)) visit(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (skipSuffixes.some((suffix) => entry.name.includes(suffix))) continue;
      out.push(full);
    }
  };
  visit(root);
  return out;
}

/** 同算法核心：按相对 root 的 posix 路径排序 → 逐文件 sha256 → 清单再 sha256。 */
export function fingerprint(files: readonly string[], root: string): ProvenanceDigest {
  const rows = files
    .map((file) => [relative(root, file).split('\\').join('/'), sha256File(file)] as const)
    .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0));
  const manifest = rows.map(([rel, sha]) => `${rel} ${sha}`);
  const digest = createHash('sha256')
    .update(`${manifest.join('\n')}\n`)
    .digest('hex');
  return { digest, files: rows.length, manifest };
}

/** dist 侧：全部文件，**排除顶层 `build.json`**。 */
export function collectDistFiles(distDir: string): string[] {
  return walkFiles(distDir).filter(
    (file) => relative(distDir, file).split('\\').join('/') !== BUILD_MANIFEST_NAME,
  );
}

export function computeDistProvenance(distDir: string): ProvenanceDigest {
  return fingerprint(collectDistFiles(distDir), distDir);
}

/** 输入侧：磁盘内容（src 跳过 node_modules 与 `.test.`/`.map`，与 ops 复算脚本同口径）。 */
export function collectInputFiles(repoRoot: string): string[] {
  const files: string[] = [];
  for (const rel of WEB_INPUT_PATHS) {
    const absolute = join(repoRoot, rel);
    try {
      const stat = statSync(absolute);
      if (stat.isDirectory()) {
        files.push(
          ...walkFiles(absolute, { skipDirs: ['node_modules'], skipSuffixes: ['.test.', '.map'] }),
        );
      } else {
        files.push(absolute);
      }
    } catch {
      // 输入路径允许缺失（例如发布 tarball 没有 bun.lock）；缺失即不进指纹。
    }
  }
  return files;
}

export function computeInputsProvenance(repoRoot: string): ProvenanceDigest {
  return fingerprint(collectInputFiles(repoRoot), repoRoot);
}

/** inputs_mismatch 结论（A3）：工作树输入与 HEAD 是否一致。 */
export interface InputsMismatch {
  /** true ⇒ 不能拿 ref 当内容凭证（脏输入或 git 不可用都算 true，fail-safe）。 */
  mismatch: boolean;
  /** 与输入集合相交的 porcelain 原文行（最多 20 条由调用方裁剪展示，判定用完整集合）。 */
  paths: string[];
  /** 结论来源：`git_status` 正常；`git_unavailable` 无法证明一致 ⇒ fail-safe true。 */
  source: 'git_status' | 'git_unavailable';
}

/**
 * 判定输入是否与 HEAD 一致（A3 的 fail-loud 面）。
 *
 * `exec` 注入：默认实现是 `execSync(cmd, { cwd })`（vite 插件里注入），测试注入伪执行器
 * ⇒ 两条分支（clean/dirty && git 不可用）都可机检，不需要真 git 环境。
 * 判据＝`git status --porcelain=v1 -- <输入 pathspec>` 与输入集合相交（staged/未提交/未跟踪
 * 都算）：**提交图（rev-parse/ls-tree）不能替代本判据**（那正是事故成因）。
 */
export function evaluateInputsMismatch(
  repoRoot: string,
  exec: (command: string, cwd: string) => string,
): InputsMismatch {
  try {
    const porcelain = exec(
      `git status --porcelain=v1 -- ${WEB_INPUT_PATHSPEC.join(' ')}`,
      repoRoot,
    );
    const paths = dirtyInputPaths(porcelain, WEB_INPUT_PATHSPEC);
    return { mismatch: paths.length > 0, paths, source: 'git_status' };
  } catch {
    return { mismatch: true, paths: [], source: 'git_unavailable' };
  }
}

/** `git status --porcelain=v1` 输出 → 与输入集合相交的原始行（判 inputs_mismatch）。 */
export function dirtyInputPaths(porcelain: string, inputs: readonly string[]): string[] {
  const wanted = inputs.map((p) => p.split('\\').join('/'));
  return porcelain
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line !== '')
    .filter((line) => {
      const path = line.slice(3).split('\\').join('/');
      return wanted.some((want) => path === want || path.startsWith(`${want}/`));
    });
}
