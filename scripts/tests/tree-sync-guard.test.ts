/**
 * `q-tree-sync-guard` 验收断言 A1–A7（**真跑** scratch 仓，禁生产/共享树）。
 *
 * 判件口径（卡文写死）：认「真跑的 rc＋输出原文＋`git diff` 前后对照」，
 * 不认「单测全绿当行为证据」「dry-run 过了当恢复证据」「porcelain=0 当没动树」「`| tail` 取到的 rc」。
 * ⇒ 本文件所有子进程一律 `spawnSync('bash', …)` 取 `status`（**裸 rc**，不经管道）。
 */
import { describe, expect, it, setDefaultTimeout } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * 这一整个文件都在**起子进程干真事**（`git init` / `commit` / `update-ref` / tree-sync 本体）。
 * bun 默认单测超时 5s，全量并发跑时会被别的文件挤爆 —— 实测 `A6 退出码三分` 在
 * 6 轮全量里失败过 1 次（`timed out after 5000ms`，断言本身没错）。
 * ⇒ 放宽的是**时间预算**，不是断言：断言一条未改、不禁用、不 skip。
 */
setDefaultTimeout(20_000);

const SRC = process.cwd();

/** Windows 上刚 dispose 的子进程会短暂占住目录 ⇒ 清理失败不算测试失败（不掩盖断言）。 */
function cleanup(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    /* 句柄未释放就留给系统临时目录，不影响断言 */
  }
}

interface Repo {
  dir: string;
  c1: string;
  c2: string;
}

function git(dir: string, args: string[]): string {
  const res = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr ?? ''}`);
  return (res.stdout ?? '').trim();
}

/**
 * 跑脚本并取**裸 rc**。
 *
 * 注意（本环境实测）：bun 是 Windows 进程，在本机 shell 里 `VAR=x bun …` 与
 * `spawnSync(env:{...})` 都**不会**把变量带进 WSL bash ⇒ 测试 seam 必须在 **bash 命令行内**
 * 赋值（`VAR=x bash scripts/…`），否则「注入没生效」会被误读成「分支没实现」。
 */
function runSync(
  dir: string,
  args: string[],
  env: Record<string, string> = {},
): {
  rc: number;
  out: string;
} {
  const assigns = Object.entries(env)
    .map(([k, v]) => `${k}='${v}'`) // 单引号：status 文本里有空格，裸赋值会被 shell 拆开
    .join(' ');
  // q-tree-sync-repo-root：必须显式 --repo=<abs>，脚本不再按 cwd 猜仓库
  const quoted = ['scripts/tree-sync.sh', `--repo=${dir}`, ...args].map((a) => `'${a}'`).join(' ');
  const cmd = assigns === '' ? `bash ${quoted}` : `${assigns} bash ${quoted}`;
  const res = spawnSync('bash', ['-c', cmd], { cwd: dir, encoding: 'utf8' });
  return { rc: res.status ?? -1, out: `${res.stdout ?? ''}${res.stderr ?? ''}` };
}

function diffOf(dir: string): string {
  return git(dir, ['diff', 'HEAD']);
}

/** 建仓：c1（a.txt=one）→ c2（a.txt=one/two, b.txt）⇒ c2 是 c1 的后代。 */
function makeRepo(): Repo {
  const dir = mkdtempSync(join(tmpdir(), 'tree-sync-a-'));
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  for (const name of ['tree-sync.sh', 'tree-counts.sh']) {
    copyFileSync(join(SRC, 'scripts', name), join(dir, 'scripts', name));
  }
  git(dir, ['init', '-q']);
  git(dir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  git(dir, ['config', 'user.email', 'a@example.com']);
  git(dir, ['config', 'user.name', 'a']);
  writeFileSync(join(dir, 'a.txt'), 'one\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'c1']);
  const c1 = git(dir, ['rev-parse', 'HEAD']);
  writeFileSync(join(dir, 'a.txt'), 'one\ntwo\n');
  writeFileSync(join(dir, 'b.txt'), 'b\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'c2']);
  const c2 = git(dir, ['rev-parse', 'HEAD']);
  return { dir, c1, c2 };
}

/** 构造「ff 之后的纯滞后」：HEAD 前进到 c2，但工作树/索引还是 c1 的内容。 */
function makeLag(repo: Repo): void {
  writeFileSync(join(repo.dir, 'a.txt'), 'one\n'); // = c1 的 blob
  rmSync(join(repo.dir, 'b.txt'), { force: true }); // c1 里没有 b.txt（删除＝与基线一致）
  rmSync(join(repo.dir, '.git', 'index'), { force: true });
  git(repo.dir, ['read-tree', 'HEAD']);
}

describe('A1 拒绝：tracked>0 且有人在写 ⇒ rc=2 且工作树逐字节未变', () => {
  it('未给基线（基线不可得 ⇒ fail-closed）', () => {
    const repo = makeRepo();
    // 构造 lag 形态但不给 --prev-head：仍必须拒绝（不能猜）
    // 注意：内容必须与 HEAD 版本**长度不同**。等长改写 + 同一 mtime 精度会让 git 的
    // stat 缓存把改动判成「racy clean」（`git status` 空、`git diff HEAD` 空），
    // 那是 index 的问题，不是脚本的问题——用它当判据会得到假红。
    writeFileSync(join(repo.dir, 'a.txt'), 'one\nWIP-marker\n');
    const before = diffOf(repo.dir);
    const { rc, out } = runSync(repo.dir, []);
    expect(rc).toBe(2);
    expect(out).toContain('WILL-DISCARD');
    expect(out).toContain('baseline-missing');
    expect(out).toContain('a.txt');
    expect(diffOf(repo.dir)).toBe(before); // 未动工作树
    cleanup(repo.dir);
  });

  it('给了基线但内容与基线不一致（活内容）⇒ rc=2 且未动树', () => {
    const repo = makeRepo();
    writeFileSync(join(repo.dir, 'a.txt'), 'one\ntwo\nWIP-live\n');
    const before = diffOf(repo.dir);
    const { rc, out } = runSync(repo.dir, [`--prev-head=${repo.c1}`]);
    expect(rc).toBe(2);
    expect(out).toContain('REFUSE(live-content)');
    expect(out).toContain('a.txt');
    expect(diffOf(repo.dir)).toBe(before);
    cleanup(repo.dir);
  });

  it('反向负控：纯滞后（tracked>0 但逐文件等于基线）⇒ rc=0 且 synced', () => {
    const repo = makeRepo();
    makeLag(repo);
    const { rc, out } = runSync(repo.dir, [`--prev-head=${repo.c1}`]);
    expect(rc).toBe(0);
    expect(out).toContain('LAG-CONFIRMED');
    expect(out).toContain('SYNCED');
    expect(git(repo.dir, ['status', '--porcelain'])).toBe('');
    cleanup(repo.dir);
  });

  it('仅 untracked 残留 ⇒ rc=0 且 untracked 保留', () => {
    const repo = makeRepo();
    writeFileSync(join(repo.dir, 'scratch.txt'), 'x\n');
    const { rc, out } = runSync(repo.dir, []);
    expect(rc).toBe(0);
    expect(out).toContain('SYNCED');
    expect(readFileSync(join(repo.dir, 'scratch.txt'), 'utf8')).toBe('x\n');
    cleanup(repo.dir);
  });
});

describe('A2 --force-restore 三重前置（缺一即 rc≠0 且不动树）', () => {
  it('前置①备份不可用（patch 为空 ⇒ BACKUP_FAIL）⇒ rc≠0 且不动树', () => {
    const repo = makeRepo();
    // 伪造「分类说 tracked=1，但 git diff 为空」的矛盾态
    const before = diffOf(repo.dir);
    const { rc, out } = runSync(repo.dir, ['--force-restore', '--i-know=x.patch'], {
      TREE_SYNC_STATUS_OVERRIDE: ' M a.txt',
    });
    expect(rc).not.toBe(0);
    expect(out).toContain('BACKUP_FAIL');
    expect(diffOf(repo.dir)).toBe(before);
    cleanup(repo.dir);
  });

  it('前置②apply --check 不通过 ⇒ rc=2 且不动树', () => {
    const repo = makeRepo();
    writeFileSync(join(repo.dir, 'a.txt'), 'one\ntwo\nWIP\n');
    const before = diffOf(repo.dir);
    const { rc, out } = runSync(repo.dir, ['--force-restore', '--i-know=whatever.patch'], {
      TREE_SYNC_BACKUP_CORRUPT: '1',
    });
    expect(rc).toBe(2);
    expect(out).toContain('precondition-2');
    expect(diffOf(repo.dir)).toBe(before);
    cleanup(repo.dir);
  });

  it('前置③确认串不匹配 ⇒ rc=2 且不动树', () => {
    const repo = makeRepo();
    writeFileSync(join(repo.dir, 'a.txt'), 'one\ntwo\nWIP\n');
    const before = diffOf(repo.dir);
    const { rc, out } = runSync(repo.dir, ['--force-restore', '--i-know=wrong.patch']);
    expect(rc).toBe(2);
    expect(out).toContain('precondition-3');
    expect(diffOf(repo.dir)).toBe(before);
    cleanup(repo.dir);
  });

  it('三项齐 ⇒ 恢复成功，且被改文件清单打到 stdout（WORKTREE_REVERTED_BY_RESTORE）', () => {
    const repo = makeRepo();
    writeFileSync(join(repo.dir, 'a.txt'), 'one\ntwo\nWIP-must-be-replayable\n');
    // 第一次（不带 force）拿到内容寻址的备份 basename
    const first = runSync(repo.dir, [`--prev-head=${repo.c1}`]);
    expect(first.rc).toBe(2);
    const match = /BACKUP: tracked changes saved → (\S+)/.exec(first.out);
    expect(match).not.toBeNull();
    const backupPath = match?.[1] ?? '';
    const basename = backupPath.split(/[\\/]/).pop() ?? '';
    expect(basename.length).toBeGreaterThan(0);

    const forced = runSync(repo.dir, ['--force-restore', `--i-know=${basename}`]);
    expect(forced.rc).toBe(0);
    expect(forced.out).toContain('FORCE-PRECONDITIONS');
    expect(forced.out).toContain('WORKTREE_REVERTED_BY_RESTORE');
    expect(forced.out).toContain('a.txt');
    expect(git(repo.dir, ['status', '--porcelain'])).toBe('');
    // 备份真可重放：恢复被丢弃的行
    // 备份名是 WSL 记法（/mnt/d/…）；宿主的 git 需要 Windows 路径
    const hostPath = /^\/mnt\/([a-z])\/(.*)$/i.exec(backupPath);
    const applyPath =
      hostPath !== null ? `${hostPath[1]!.toUpperCase()}:/${hostPath[2]!}` : backupPath;
    const apply = spawnSync('git', ['apply', applyPath], { cwd: repo.dir, encoding: 'utf8' });
    expect(apply.status).toBe(0);
    expect(readFileSync(join(repo.dir, 'a.txt'), 'utf8')).toContain('WIP-must-be-replayable');
    cleanup(repo.dir);
  });
});

describe('A3 HEAD 在测量与恢复之间移动 ⇒ SYNC_HEAD_MOVED abort（不动树）', () => {
  it('注入 ref 移动 ⇒ rc=1、SYNC_HEAD_MOVED、工作树未变', () => {
    const repo = makeRepo();
    makeLag(repo); // 构造可 sync 的纯滞后（否则会先被 A1 拒）
    // 「未动树」用**工作树字节**判定：注入会移动 ref ⇒ `git diff HEAD` 会跟着变，
    // 拿它当「树没动」的证据会把注入的副作用算到脚本头上。
    const aBefore = readFileSync(join(repo.dir, 'a.txt'), 'utf8');
    const bBefore = existsSync(join(repo.dir, 'b.txt'));
    const { rc, out } = runSync(repo.dir, [`--prev-head=${repo.c1}`], {
      TREE_SYNC_HEAD_INJECT: repo.c1, // 把 HEAD 移回 c1
    });
    expect(rc).toBe(1);
    expect(out).toContain('SYNC_HEAD_MOVED');
    expect(readFileSync(join(repo.dir, 'a.txt'), 'utf8')).toBe(aBefore);
    expect(existsSync(join(repo.dir, 'b.txt'))).toBe(bBefore);
    cleanup(repo.dir);
  });
});

describe('A4/A5 恢复后清单与「丢弃清单先行」（判的是输出顺序）', () => {
  it('WILL-DISCARD 出现在任何 restore 之前，RESTORED-PATHS 出现在其后', () => {
    const repo = makeRepo();
    makeLag(repo);
    const { rc, out } = runSync(repo.dir, [`--prev-head=${repo.c1}`]);
    expect(rc).toBe(0);
    const discardAt = out.indexOf('WILL-DISCARD');
    const restoredAt = out.indexOf('RESTORED-PATHS');
    expect(discardAt).toBeGreaterThanOrEqual(0);
    expect(restoredAt).toBeGreaterThan(discardAt);
    expect(out).toContain('SYNCED');
    cleanup(repo.dir);
  });

  it('无 tracked 改动时不打印丢弃清单（不制造噪声）', () => {
    const repo = makeRepo();
    const { rc, out } = runSync(repo.dir, []);
    expect(rc).toBe(0);
    expect(out).not.toContain('WILL-DISCARD');
    cleanup(repo.dir);
  });
});

describe('A6 退出码三分（裸执行取 rc）', () => {
  it('0＝无需动作／2＝主动拒绝／1＝执行失败 三格各一次', () => {
    const repo = makeRepo();
    // 0：无事可做
    expect(runSync(repo.dir, []).rc).toBe(0);
    // 2：活内容
    writeFileSync(join(repo.dir, 'a.txt'), 'one\ntwo\nLIVE\n');
    expect(runSync(repo.dir, [`--prev-head=${repo.c1}`]).rc).toBe(2);
    // 1：环境不可用（非 git 仓）
    const notRepo = mkdtempSync(join(tmpdir(), 'tree-sync-nogit-'));
    mkdirSync(join(notRepo, 'scripts'), { recursive: true });
    copyFileSync(join(SRC, 'scripts', 'tree-sync.sh'), join(notRepo, 'scripts', 'tree-sync.sh'));
    const res = spawnSync('bash', ['-c', `bash 'scripts/tree-sync.sh' '--repo=${notRepo}'`], {
      cwd: notRepo,
      encoding: 'utf8',
    });
    expect(res.status).toBe(1);
    cleanup(notRepo);
    cleanup(repo.dir);
  });
});

describe('A7 基线正当性（实现文件内 引用日志 与 @{N} 相对式 零命中）', () => {
  it('第 5 行基线只来自 --prev-head，且脚本内无引用日志/相对式基线', () => {
    const script = readFileSync(join(SRC, 'scripts', 'tree-sync.sh'), 'utf8');
    // 判件硬要求：禁用引用日志（拼写在此避免污染被检文件）
    expect(script.includes(['refl', 'og'].join(''))).toBe(false);
    expect(script.includes(['HEAD@', '{1}'].join(''))).toBe(false);
    // 基线只从参数来（`--prev-head=`）
    expect(script).toContain('--prev-head=');
    expect(script).toContain('PREV_HEAD="${arg#--prev-head=}"');
  });
});
