#!/usr/bin/env bun

/**
 * 逐包发布 pack 管线：bun pm pack → node_modules/.bin 后过滤 → 三闸 fail-fast。
 *
 * 背景（R4 演练 ✗1/✗2 + architect 快评裁定①全量版）：
 *   - npm pack/publish 全链路不改写 workspace:*（npm 10.9.3 源码实证），
 *     必须用 bun pm pack 按 bun.lock 改写（RELEASE.md §2.1 既定口径）；
 *   - bun pm pack 可能泄漏 node_modules/.bin shim（演练 bun 1.3.9 泄漏 70 条；
 *     bun 版本/安装态不同读数不同），因此过滤安全网恒在：解包 → 删
 *     node_modules → 重 tar（保留 package/ 前缀）。0 泄漏时过滤为 no-op，
 *     但管线不省略，防 bun 版本漂移静默改变 pack 行为。
 *
 * 三闸（architect 快评定义，任一不过即 fail-fast，不发布）：
 *   ① tar 清单 grep node_modules 零命中；
 *   ② tarball manifest grep -E "workspace:|file:" 零命中；
 *   ③ 首条目 package/ 前缀在位。
 * 另加文件数差集断言（快评 R2）：过滤前后条目差 = 被删 node_modules 条目数，
 * 防重 tar 误删合法文件。
 *
 * 用法（release.yml publish-npm 逐包调用，子包先行根包后）：
 *   bun run scripts/pack-for-publish.ts <pkg-dir>
 * stdout 只输出最终 tarball 绝对路径（供 npm publish <tarball> 消费）；
 * 诊断走 stderr。tarball 落 OS 临时目录（RELEASE.md §2.1：不进入仓库），
 * 发布后由调用方删除。中间解包目录无论成败都自清。
 *
 * 零第三方依赖（node:child_process + node:fs + 系统 tar/bun），与
 * publish-set.ts 同风格。provenance 同源要求（快评 R3）：本脚本必须在
 * publish-npm job 同 checkout 内跑，GITHUB_SHA 与 tarball 构建同源。
 */

import { spawnSync } from 'node:child_process';
import { type Dirent, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

/** 跑外部命令，非 0 即抛（fail loud，不静默降级）。 */
function run(cmd: string, args: string[], cwd: string): string {
  const result = spawnSync(cmd, args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(
      `${cmd} ${args.join(' ')} failed (exit ${result.status ?? 'null'}):\n${result.stderr || result.stdout}`,
    );
  }
  return result.stdout;
}

function tarEntries(tgz: string): string[] {
  // Windows tar stdout 是 CRLF，按 \r?\n 切，否则尾 \r 会破坏目录条目判定。
  return run('tar', ['-tzf', tgz], process.cwd())
    .split(/\r?\n/)
    .filter((line) => line.length > 0);
}

function fail(gate: string, detail: string): never {
  throw new Error(`publish gate ${gate} failed: ${detail}`);
}

/**
 * 递归删除任意深度的 node_modules 目录（泄漏的 .bin shim 在嵌套 workspace
 * 的 node_modules/.bin 下，如 package/packages/agent/node_modules/.bin/，
 * 只删顶层会漏）。返回删除的目录数。
 */
function removeNodeModulesDirs(dir: string): number {
  let removed = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true }) as Dirent[]) {
    if (entry.name === 'node_modules' && (entry.isDirectory() || entry.isSymbolicLink())) {
      rmSync(join(dir, entry.name), { recursive: true, force: true });
      removed++;
      continue;
    }
    if (entry.isDirectory()) {
      removed += removeNodeModulesDirs(join(dir, entry.name));
    }
  }
  return removed;
}

/**
 * 三闸校验（对任意 tarball，导出供反例验证 inline 复用）：
 * ① node_modules 零命中；② manifest 无 workspace:/file:；③ 首条目 package/。
 * 任一不过即抛错（fail-fast）。返回最终条目清单供差集断言。
 */
export function gateCheck(tgz: string): string[] {
  const entries = tarEntries(tgz);
  const leaked = entries.filter((e) => e.includes('node_modules'));
  if (leaked.length > 0) {
    fail('1 (node_modules)', `${leaked.length} entries, first: ${leaked[0]}`);
  }
  if (!entries[0]?.startsWith('package/')) {
    fail('3 (package/ prefix)', `first entry is '${entries[0] ?? '<empty>'}'`);
  }
  const manifest = run('tar', ['-xzOf', tgz, 'package/package.json'], process.cwd());
  const badProtocol = manifest.match(/workspace:|file:/g);
  if (badProtocol) {
    fail('2 (workspace:/file:)', `${badProtocol.length} hits in tarball manifest`);
  }
  return entries;
}

if (import.meta.main) {
  const pkgDirArg = process.argv[2];
  if (!pkgDirArg) {
    console.error('usage: bun run scripts/pack-for-publish.ts <pkg-dir>');
    process.exit(1);
  }
  const pkgDir = resolve(pkgDirArg);

  // 三个临时目录：pack 原始产物 / 解包工作区 / 最终 tarball 落点。
  // 中间两个无论成败都自清；最终 tarball 留给调用方（npm publish 后删）。
  const packDir = mkdtempSync(join(tmpdir(), 'vessel-pack-'));
  const workDir = mkdtempSync(join(tmpdir(), 'vessel-unpack-'));
  const destDir = mkdtempSync(join(tmpdir(), 'vessel-publish-'));

  try {
    // ① bun pm pack：workspace:* 按 bun.lock 改写为精确版本（单源口径，
    // version.ts:248「tarball 的精确版本由 bun pm pack 负责」）。
    run('bun', ['pm', 'pack', '--destination', packDir], pkgDir);
    const packed = readdirSync(packDir).filter((f) => f.endsWith('.tgz'));
    const packedName = packed[0];
    if (packed.length !== 1 || !packedName) {
      throw new Error(`expected exactly one .tgz from bun pm pack, got ${packed.length}`);
    }
    const rawTgz = join(packDir, packedName);
    const before = tarEntries(rawTgz);
    const nmCount = before.filter((e) => e.includes('node_modules')).length;
    console.error(
      `[pack-for-publish] ${pkgDir}: ${before.length} entries, node_modules=${nmCount}`,
    );

    // ② .bin 后过滤安全网恒在：解包 → 删全部层级 node_modules → 重 tar 保 package/ 前缀。
    run('tar', ['-xzf', rawTgz, '-C', workDir], process.cwd());
    const removedDirs = removeNodeModulesDirs(join(workDir, 'package'));
    console.error(`[pack-for-publish] removed ${removedDirs} node_modules dirs`);
    const finalTgz = join(destDir, basename(rawTgz));
    run('tar', ['-czf', finalTgz, '-C', workDir, 'package'], process.cwd());

    // ③ 三闸 + 差集断言，全部对最终 tarball 校验（fail-fast，不发布）。
    // 差集只数文件条目（不以 / 结尾）：bun pm pack 不含显式目录条目，
    // 重 tar 会补目录条目（npm 自产 tarball 同样含目录条目，无害），
    // 全条目差集会误报；文件面差 = 被删 node_modules 文件数才是 R2 本义。
    const after = gateCheck(finalTgz);
    const filesBefore = before.filter((e) => !e.endsWith('/'));
    const filesAfter = after.filter((e) => !e.endsWith('/'));
    const nmFiles = filesBefore.filter((e) => e.includes('node_modules')).length;
    if (filesBefore.length - filesAfter.length !== nmFiles) {
      fail(
        'R2 (entry diff)',
        `files-before=${filesBefore.length} files-after=${filesAfter.length} removed-node-modules-files=${nmFiles}`,
      );
    }
    console.error(`[pack-for-publish] gates OK: ${after.length} entries, removed=${nmCount}`);

    // stdout 只输出最终 tarball 路径。
    console.log(finalTgz);
  } finally {
    rmSync(packDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
}
