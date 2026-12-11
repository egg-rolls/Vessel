/**
 * q-build-provenance 回归（纯函数·零进程/零端口）：
 *
 * 判据（卡 A1/A2/A3）：
 * 1. **同算法跨目录可复算**：同一份内容复制到另一个绝对路径，digest 必须相同（相对路径口径）；
 *    内容/文件集变化 ⇒ digest 变（可区分）。
 * 2. **dist 侧排除 `build.json` 自身**：改 build.json 不改 dist_digest（否则第三方复算不可能）。
 * 3. **输入侧读磁盘内容**：src 下 `.test.`/`.map`/`node_modules` 不进输入集合；仓根
 *    package.json/bun.lock 进集合（与 ops 复算脚本同口径）。
 * 4. **inputs_mismatch 判据**：porcelain 行与输入集合相交才计入（无关路径不算）。
 */
import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  computeDistProvenance,
  computeInputsProvenance,
  dirtyInputPaths,
  evaluateInputsMismatch,
  fingerprint,
} from '../../apps/web/src/buildprov/build-provenance';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'vessel-build-prov-'));
}

function writeFile(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

describe('build-provenance 指纹', () => {
  it('同一内容放到不同绝对路径 ⇒ digest 相同（与 cwd/绝对路径无关）', () => {
    const a = tempDir();
    const b = tempDir();
    try {
      writeFile(a, 'index.js', 'console.log(1)\n');
      writeFile(a, 'assets/x.css', 'body{}\n');
      writeFile(b, 'index.js', 'console.log(1)\n');
      writeFile(b, 'assets/x.css', 'body{}\n');
      expect(computeDistProvenance(a).digest).toBe(computeDistProvenance(b).digest);
    } finally {
      rmSync(a, { recursive: true, force: true });
      rmSync(b, { recursive: true, force: true });
    }
  });

  it('内容变 ⇒ digest 变；文件名变 ⇒ digest 变（可区分，不是恒等）', () => {
    const root = tempDir();
    try {
      writeFile(root, 'index.js', 'console.log(1)\n');
      const before = computeDistProvenance(root).digest;
      writeFile(root, 'index.js', 'console.log(2)\n');
      const after = computeDistProvenance(root).digest;
      expect(after).not.toBe(before);
      writeFile(root, 'index.js', 'console.log(1)\n');
      writeFile(root, 'renamed.js', 'console.log(1)\n');
      expect(computeDistProvenance(root).digest).not.toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('dist_digest 排除 build.json 自身：改 build.json 不改指纹（第三方可复算）', () => {
    const root = tempDir();
    try {
      writeFile(root, 'index.js', 'console.log(1)\n');
      writeFile(root, 'build.json', '{"a":1}\n');
      const first = computeDistProvenance(root).digest;
      writeFile(root, 'build.json', '{"a":2}\n');
      expect(computeDistProvenance(root).digest).toBe(first);
      expect(computeDistProvenance(root).files).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('输入集合＝磁盘内容：src 纳入、.test./.map/node_modules 排除、仓根 package.json/bun.lock 纳入', () => {
    const repo = tempDir();
    try {
      writeFile(repo, 'apps/web/src/app.ts', 'export const a = 1;\n');
      writeFile(repo, 'apps/web/src/app.test.ts', 'test();\n');
      writeFile(repo, 'apps/web/src/app.map', '{}\n');
      writeFile(repo, 'apps/web/src/node_modules/dep/index.js', 'dep();\n');
      writeFile(repo, 'apps/web/index.html', '<html></html>\n');
      writeFile(repo, 'apps/web/vite.config.ts', 'export default {};\n');
      writeFile(repo, 'apps/web/package.json', '{}\n');
      writeFile(repo, 'apps/web/tsconfig.json', '{}\n');
      writeFile(repo, 'package.json', '{}\n');
      writeFile(repo, 'bun.lock', 'lock\n');
      const prov = computeInputsProvenance(repo);
      const rels = prov.manifest.map((line) => {
        const [rel] = line.split(' ');
        if (rel === undefined) throw new Error(`bad manifest line: ${line}`);
        return rel;
      });
      expect(rels).toContain('apps/web/src/app.ts');
      expect(rels).toContain('apps/web/index.html');
      expect(rels).toContain('apps/web/vite.config.ts');
      expect(rels).toContain('apps/web/package.json');
      expect(rels).toContain('apps/web/tsconfig.json');
      expect(rels).toContain('package.json');
      expect(rels).toContain('bun.lock');
      expect(rels.some((rel) => rel.includes('.test.'))).toBe(false);
      expect(rels.some((rel) => rel.includes('.map'))).toBe(false);
      expect(rels.some((rel) => rel.includes('node_modules'))).toBe(false);
      // 清单行格式：`<rel> <sha256>`，且 digest 只由清单决定（可重算）。
      expect(prov.manifest.every((line) => /^[^ ]+ [0-9a-f]{64}$/.test(line))).toBe(true);
      const abs = rels.map((rel) => join(repo, rel));
      expect(fingerprint(abs, repo).digest).toBe(prov.digest);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('dirtyInputPaths：只认输入集合内的行（无关路径不计）', () => {
    const porcelain = [
      ' M apps/web/src/app.ts',
      '?? apps/web/src/new.ts',
      'M  package.json',
      ' M docs/readme.md',
      ' M apps/web/dist/index.js',
    ].join('\n');
    const dirty = dirtyInputPaths(porcelain, ['apps/web/src', 'package.json']);
    expect(dirty).toHaveLength(3);
    expect(dirty.join('\n')).not.toContain('docs/readme.md');
    expect(dirty.join('\n')).not.toContain('apps/web/dist');
  });

  it('evaluateInputsMismatch：干净树 ⇒ false；脏输入 ⇒ true＋路径；git 不可用 ⇒ fail-safe true', () => {
    const clean = evaluateInputsMismatch('/repo', () => '');
    expect(clean).toEqual({ mismatch: false, paths: [], source: 'git_status' });
    const dirty = evaluateInputsMismatch('/repo', () =>
      [' M apps/web/src/app.ts', ' M docs/x.md'].join('\n'),
    );
    expect(dirty.mismatch).toBe(true);
    expect(dirty.source).toBe('git_status');
    expect(dirty.paths).toEqual([' M apps/web/src/app.ts']);
    const noGit = evaluateInputsMismatch('/repo', () => {
      throw new Error('git unavailable');
    });
    expect(noGit).toEqual({ mismatch: true, paths: [], source: 'git_unavailable' });
  });
});
