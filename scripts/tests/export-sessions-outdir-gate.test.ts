/**
 * `session-corpus-pii` · A3 写盘前守卫（`gateOutDir`）——**在夹具自建的临时 git 仓里两向验证**，
 * 不依赖本机布局（`/data/` 的 ignore 在外仓，不能拿来当测试锚）。
 *
 * 守卫语义（PM 2026-12-13 裁）：产物目录必须被**它所在仓**的 `.gitignore` 覆盖 ⇒ 放行；
 * 未被覆盖 ⇒ 拒绝写盘；目录在**任何仓之外** ⇒ 默认拒绝（`--allow-outside-repo` 才放行）；
 * `git` 不可用 ⇒ 同样拒绝（fail-closed，绝不静默通过）。
 *
 * 判别力：
 * - 删掉 `runExport` 里的 `gateOutDir` 调用（A6② 产品级变异）⇒「仓内未 ignore 必须拒绝」红；
 * - 夹具里删掉 `.gitignore` 规则（夹具级变异）⇒「仓内已 ignore 放行」红；
 * - 把 `allowOutsideRepo` 默认值改成 true ⇒「仓外默认拒绝」红。
 */
import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExportGateError, gateOutDir, runExport } from '../export-sessions';

const NOW = Date.parse('2026-12-13T12:00:00Z');
const TS = Date.parse('2026-12-10T10:00:00Z');

async function makeRepo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'gate-repo-'));
  const init = spawnSync('git', ['init', '-q'], { cwd: root, encoding: 'utf8' });
  if (init.status !== 0) throw new Error(`git init 失败: ${init.stderr ?? ''}`);
  return root;
}

/** 造一个最小会话目录（导出只需要 `timeline.ndjson`）。 */
async function makeSessions(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'gate-sessions-'));
  const dir = join(root, 'dddddddd-4444');
  await mkdir(dir, { recursive: true });
  const frames = [
    {
      type: 'user.message',
      ts: TS,
      data: { message: { role: 'user', content: '夹具正文。', message_id: 'm-1' } },
    },
  ];
  await writeFile(
    join(dir, 'timeline.ndjson'),
    `${frames.map((frame) => JSON.stringify(frame)).join('\n')}\n`,
    'utf8',
  );
  return root;
}

describe('A3 写盘前守卫：仓内必须被 .gitignore 覆盖', () => {
  it('仓内但未 ignore ⇒ 拒绝写盘（ExportGateError: out_dir_not_ignored），一个文件都不写', async () => {
    const repo = await makeRepo();
    const sessions = await makeSessions();
    const outDir = join(repo, 'corpus');
    try {
      let code: string | undefined;
      try {
        await runExport({ sessionsDir: sessions, outDir, sinceDays: 7, dryRun: false, nowMs: NOW });
      } catch (error) {
        expect(error).toBeInstanceOf(ExportGateError);
        code = (error as ExportGateError).code;
      }
      expect(code).toBe('out_dir_not_ignored');
      expect(existsSync(outDir)).toBe(false); // 连目录都不许建
      expect(gateOutDir(outDir).ok).toBe(false);
    } finally {
      await rm(repo, { recursive: true, force: true });
      await rm(sessions, { recursive: true, force: true });
    }
  }, 60_000);

  it('仓内且已 ignore ⇒ 放行并写出文件（守卫不误伤正常路径）', async () => {
    const repo = await makeRepo();
    const sessions = await makeSessions();
    const outDir = join(repo, 'corpus');
    try {
      await writeFile(join(repo, '.gitignore'), '/corpus/\n', 'utf8');
      expect(gateOutDir(outDir).ok).toBe(true);
      const summary = await runExport({
        sessionsDir: sessions,
        outDir,
        sinceDays: 7,
        dryRun: false,
        nowMs: NOW,
      });
      expect(summary.files.length).toBeGreaterThan(0);
      expect(existsSync(summary.files[0] as string)).toBe(true);
    } finally {
      await rm(repo, { recursive: true, force: true });
      await rm(sessions, { recursive: true, force: true });
    }
  }, 60_000);

  it('任何仓之外 ⇒ 默认拒绝；--allow-outside-repo 才放行', async () => {
    const sessions = await makeSessions();
    const outDir = await mkdtemp(join(tmpdir(), 'gate-outside-'));
    const target = join(outDir, 'corpus');
    try {
      const outside = gateOutDir(target);
      expect(outside.ok).toBe(false);
      expect(outside.code).toBe('out_dir_not_in_repo');
      let code: string | undefined;
      try {
        await runExport({
          sessionsDir: sessions,
          outDir: target,
          sinceDays: 7,
          dryRun: false,
          nowMs: NOW,
        });
      } catch (error) {
        code = (error as ExportGateError).code;
      }
      expect(code).toBe('out_dir_not_in_repo');
      // 显式逃生口（默认关）才放行。
      expect(gateOutDir(target, { allowOutsideRepo: true }).ok).toBe(true);
      const summary = await runExport({
        sessionsDir: sessions,
        outDir: target,
        sinceDays: 7,
        dryRun: false,
        nowMs: NOW,
        allowOutsideRepo: true,
      });
      expect(summary.files.length).toBeGreaterThan(0);
    } finally {
      await rm(sessions, { recursive: true, force: true });
      await rm(outDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('git 不可用 ⇒ fail-closed（git_unavailable），不静默放行', () => {
    const result = gateOutDir(tmpdir(), { gitBinary: 'git-does-not-exist-on-purpose' });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('git_unavailable');
  });
});
