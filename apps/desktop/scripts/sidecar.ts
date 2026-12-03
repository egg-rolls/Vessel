/**
 * sidecar 引擎运行时 staging（B1 K1=S1：bun 二进制 + npm tarball）。
 *
 * 复用 npm 发布链（零第二套产物管线，宪法 15.5）：
 * - 发布集单源 = 仓根 scripts/publish-set.ts（动态枚举非 private workspace 子包）；
 * - 逐包 pack = scripts/pack-for-publish.ts（bun pm pack 按 lock 改写 workspace:*
 *   + node_modules/.bin 过滤 + 三闸 fail-fast）——与 release.yml publish-npm 同脚本；
 * - 安装形态 = release.yml「安装解析闸」同形：全部本地 tarball npm install 进
 *   staging（不触 registry 未发布版）；
 * - 判定者 = 产品自身运行时（staging bun 跑 vessel --version，exit code 判定，
 *   宪法 04:15）+ 版本单源闸（staging vessel-agent 版本 ≡ 根 package.json）。
 *
 * 产物布局（apps/desktop/sidecar/，gitignore；electron-builder extraResources
 * 拷入安装包 resources/sidecar）：
 *   sidecar/bun[.exe]                    当前 bun 可执行（打包机 = 目标平台，matrix 同平台）
 *   sidecar/engine/node_modules/vessel-agent/  npm 安装树（src/cli.ts 入口 + 全部依赖）
 *
 * 布局约束（首件实证）：electron-builder createFilter 硬排 copy 源**根级**
 * node_modules（util/filter.js:relative === 'node_modules' ⇒ false，与 filter
 * 无关）——故 npm 安装树必须嵌套一层（engine/），根级 node_modules 会被静默丢。
 *
 * 前置：apps/web/dist 必须已构建（根 tarball files 含 apps/web/dist；
 * release.yml 同口径先 build web）。缺失即 fail-loud 给出命令，不静默出残包。
 *
 * 用法：bun run scripts/sidecar.ts（package.ts 打包前自动调用）。
 *
 * @module @vessel-agent/desktop/scripts/sidecar
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';

const packageRoot = resolve(__dirname, '..');
const repoRoot = resolve(packageRoot, '..', '..');
const stagingDir = join(packageRoot, 'sidecar');

/** 跑外部命令，非 0 即抛（fail loud，不静默降级）。 */
function run(cmd: string, args: string[], cwd: string): string {
  const result = spawnSync(cmd, args, { cwd, encoding: 'utf8', shell: false });
  if (result.status !== 0) {
    throw new Error(
      `${cmd} ${args.join(' ')} failed (exit ${result.status ?? 'null'}):\n${result.stderr || result.stdout}`,
    );
  }
  return result.stdout;
}

function rootVersion(): string {
  const manifest = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
    version?: unknown;
  };
  if (typeof manifest.version !== 'string') throw new Error('root package.json version missing');
  return manifest.version;
}

/** 递归字节数（首件体积事实测读数，不写死估计）。 */
function treeBytes(dir: string): number {
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) stack.push(full);
      else total += statSync(full).size;
    }
  }
  return total;
}

export function stageSidecar(): void {
  const version = rootVersion();
  const webDist = join(repoRoot, 'apps', 'web', 'dist', 'index.html');
  if (!existsSync(webDist)) {
    throw new Error(
      'apps/web/dist missing — build the web console first:\n' +
        '  bun install --frozen-lockfile   (repo root)\n' +
        '  cd apps/web && npm ci && npm run build',
    );
  }

  // bun 可执行 = 当前运行时（package.ts 经 bun 跑；matrix 各平台本机打包）。
  const bunSource = process.execPath;
  if (!basename(bunSource).toLowerCase().startsWith('bun')) {
    throw new Error(`sidecar staging must run under bun (process.execPath=${bunSource})`);
  }

  console.log('[sidecar] enumerating publish set (single source: scripts/publish-set.ts)');
  const publishOut = run('bun', [join(repoRoot, 'scripts', 'publish-set.ts')], repoRoot);
  const entries = publishOut
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const [dir, name] = line.split('\t');
      return { dir, name };
    });
  if (entries.length === 0) throw new Error('publish set is empty');

  console.log(`[sidecar] packing ${entries.length + 1} tarballs (scripts/pack-for-publish.ts)`);
  rmSync(stagingDir, { recursive: true, force: true });
  // 嵌套 engine/：electron-builder 硬排 copy 源根级 node_modules（首件实证）。
  const engineDir = join(stagingDir, 'engine');
  const tarballDir = join(engineDir, '.tarballs');
  mkdirSync(tarballDir, { recursive: true });
  const localTarballs: Array<{ name: string; file: string }> = [];
  try {
    for (const { dir, name } of [...entries, { dir: '.', name: 'vessel-agent' }]) {
      const tgz = run('bun', [join(repoRoot, 'scripts', 'pack-for-publish.ts'), dir], repoRoot)
        .trim()
        .split(/\r?\n/)
        .pop();
      if (tgz === undefined || tgz === '') throw new Error(`pack produced no tarball for ${dir}`);
      // tarball 移入 staging/.tarballs（安装期本地引用；装毕删，node_modules 已物化）。
      const file = basename(tgz);
      copyFileSync(tgz, join(tarballDir, file));
      rmSync(resolve(tgz, '..'), { recursive: true, force: true });
      localTarballs.push({ name, file });
    }

    // 安装形态（release.yml 安装解析闸意图：纯本地 tarball，不触 registry）：
    // bun pm pack 按 bun.lock 改写 workspace:*——lock 与 manifest 版本漂移时
    // 改写出的精确旧版会令 npm 从 registry 拉旧子包（基线实证 beta.4 vs beta.5）。
    // overrides 强制全部 workspace 子包解析到本地 tarball（file: 协议，装时物化），
    // 保证 sidecar 纯由当前源码构建；漂移本身归发布线 lock-sync 裁定（终报上报）。
    const overrides: Record<string, string> = {};
    const dependencies: Record<string, string> = {};
    for (const { name, file } of localTarballs) {
      const spec = `file:./.tarballs/${file}`;
      overrides[name] = spec;
      if (name === 'vessel-agent') dependencies[name] = spec;
    }
    writeFileSync(
      join(engineDir, 'package.json'),
      `${JSON.stringify({ name: 'vessel-sidecar-staging', private: true, dependencies, overrides }, null, 2)}\n`,
    );
    console.log('[sidecar] npm install local tarballs (overrides force local resolution)');
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    run(npm, ['install', '--prefix', engineDir, '--no-audit', '--no-fund'], repoRoot);
  } finally {
    rmSync(tarballDir, { recursive: true, force: true });
  }

  // bun 二进制入 staging（平台可执行名）。
  const bunName = process.platform === 'win32' ? 'bun.exe' : 'bun';
  copyFileSync(bunSource, join(stagingDir, bunName));
  if (process.platform !== 'win32') {
    chmodSync(join(stagingDir, bunName), 0o755);
  }

  // 版本单源闸 + 产品运行时判定（exit code 说话，零断言脚本）。
  const installedManifest = JSON.parse(
    readFileSync(join(engineDir, 'node_modules', 'vessel-agent', 'package.json'), 'utf8'),
  ) as { version?: unknown };
  if (installedManifest.version !== version) {
    throw new Error(
      `sidecar version mismatch: installed ${String(installedManifest.version)} != root ${version}`,
    );
  }
  const cliPath = join(engineDir, 'node_modules', 'vessel-agent', 'src', 'cli.ts');
  const probe = spawnSync(join(stagingDir, bunName), [cliPath, '--version'], {
    cwd: stagingDir,
    encoding: 'utf8',
  });
  if (probe.status !== 0) {
    throw new Error(
      `sidecar vessel --version failed (exit ${probe.status ?? 'null'}):\n${probe.stderr || probe.stdout}`,
    );
  }
  console.log(`[sidecar] vessel --version → ${probe.stdout.trim()}`);

  const bytes = treeBytes(stagingDir);
  console.log(
    `[sidecar] staged ${stagingDir} (${bytes} bytes = ${(bytes / 1024 / 1024).toFixed(1)} MiB, bun ${run(join(stagingDir, bunName), ['--version'], stagingDir).trim()})`,
  );
}

if (import.meta.main) {
  stageSidecar();
}
