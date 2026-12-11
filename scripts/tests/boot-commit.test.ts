/**
 * boot_commit（ADR-110 决定3 / q-upgrade-loop）回归：
 *
 * 判据（PM 验收口径）：
 * 1. 读法＝模块所属 checkout 的 git HEAD（优先 `git rev-parse --short HEAD`；git 二进制
 *    不可用时读 git 元数据文件兜底）——保证 preflight `running_commit` 可与
 *    `checkout_commit` 直接对照；
 * 2. 无 git ⇒ `undefined`，**不臆造**（发布 tarball / 非 checkout 目录必须返回 undefined）。
 *
 * 零进程/零端口：只读 git 元数据文件与本地临时目录。
 */
import { describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBootCommit } from '../../packages/serve/src/boot-commit';

const SHA_A = '0123456789abcdef0123456789abcdef01234567';
const SHA_B = 'fedcba9876543210fedcba9876543210fedcba98';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'vessel-boot-commit-'));
}

describe('resolveBootCommit', () => {
  it('普通 checkout（.git 是目录 + HEAD→ref + refs 文件）⇒ 前缀 8 位', () => {
    const root = tempDir();
    try {
      mkdirSync(join(root, '.git', 'refs', 'heads'), { recursive: true });
      writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      writeFileSync(join(root, '.git', 'refs', 'heads', 'main'), `${SHA_A}\n`);
      expect(resolveBootCommit(join(root, 'src'))).toBe(SHA_A.slice(0, 8));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('linked worktree（.git 是 gitdir 文件 + commondir）⇒ 读 common dir 的 refs', () => {
    const repo = tempDir();
    try {
      const mainGit = join(repo, '.git');
      mkdirSync(join(mainGit, 'refs', 'heads'), { recursive: true });
      writeFileSync(join(mainGit, 'refs', 'heads', 'main'), `${SHA_B}\n`);
      const wtGit = join(mainGit, 'worktrees', 'wt');
      mkdirSync(wtGit, { recursive: true });
      writeFileSync(join(wtGit, 'HEAD'), 'ref: refs/heads/main\n');
      writeFileSync(join(wtGit, 'commondir'), '../..\n');
      const wt = join(repo, 'wt');
      mkdirSync(join(wt, 'src'), { recursive: true });
      writeFileSync(join(wt, '.git'), `gitdir: ${wtGit}\n`);
      expect(resolveBootCommit(join(wt, 'src'))).toBe(SHA_B.slice(0, 8));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('packed-refs 分支（ref 未落 loose 文件）⇒ 仍可读', () => {
    const root = tempDir();
    try {
      mkdirSync(join(root, '.git'), { recursive: true });
      writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      writeFileSync(
        join(root, '.git', 'packed-refs'),
        `# pack-refs with: peeled fully-peeled sorted\n${SHA_A} refs/heads/main\n`,
      );
      expect(resolveBootCommit(join(root, 'src'))).toBe(SHA_A.slice(0, 8));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('非 checkout 目录（无 .git）⇒ undefined（不知道≠不一致，不臆造）', () => {
    const dir = tempDir();
    try {
      expect(resolveBootCommit(dir)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('模块在用户项目 node_modules 内 ⇒ undefined（不拿用户项目 HEAD 冒充本代码身份）', () => {
    const root = tempDir();
    try {
      mkdirSync(join(root, '.git', 'refs', 'heads'), { recursive: true });
      writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      writeFileSync(join(root, '.git', 'refs', 'heads', 'main'), `${SHA_A}\n`);
      // 模拟 `npm install` 形态：模块位于用户项目的 node_modules 下（该项目的 .git 在父目录）。
      const modDir = join(root, 'node_modules', '@vessel-agent', 'serve', 'src');
      mkdirSync(modDir, { recursive: true });
      expect(resolveBootCommit(modDir)).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('本仓：ambient git 可用时与 `git rev-parse --short HEAD` 同值；不可用则仍给 8 位前缀', () => {
    const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
    const pkgSrc = join(import.meta.dir, '../../packages/serve/src');
    let gitHead: string | undefined;
    try {
      gitHead = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      // WSL worktree + Windows bun：gitdir 是异平台绝对路径，ambient git 读不了 ⇒ 走兜底。
      gitHead = undefined;
    }
    const commit = resolveBootCommit(pkgSrc);
    expect(commit).toBeDefined();
    if (gitHead !== undefined) {
      expect(commit).toBe(gitHead);
    } else {
      // 显式分支（不静默跳过）：ambient git 读不了异平台 gitdir 时走文件兜底，
      // 兜底结果必须是 8 位 hex 前缀（fake-repo 三例已单独覆盖 ref/packed/worktree 解析）。
      expect(commit ?? '').toMatch(/^[0-9a-f]{8}$/);
    }
  });
});
