/**
 * 壳打包入口：版本单源注入 + electron-builder 三平台 target。
 *
 * 版本单源（brief 硬约束，禁第二版本源）：读仓库根 package.json version，
 * 经 CLI `--config.extraMetadata.version` 注入打包产物——apps/desktop/package.json
 * 的 0.0.0 只是 npm 安装占位，不进发布物。
 *
 * electron-builder 经 **node 子进程**跑 CLI（不在 bun 进程内跑库）：
 * node-tar 在 bun 运行时下解压 toolset 会静默丢文件（icons-bundle 4 文件只落 2，
 * 本地实证），node 下正常。这是运行时兼容规避，不是功能降级。
 *
 * 用法：bun run scripts/package.ts [--win|--mac|--linux]（缺省 = 当前平台）。
 * mac dmg 只能在 macOS 构建；Win/Linux 产物本地可实证，mac 候 CI【待测】。
 *
 * @module @vessel-agent/desktop/scripts/package
 */

import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildMain } from './build';
import { generateIcons } from './generate-icons';
import { stageSidecar } from './sidecar';

const packageRoot = resolve(__dirname, '..');
const repoRoot = resolve(packageRoot, '..', '..');

function rootVersion(): string {
  const manifest = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
    version?: unknown;
  };
  const version = manifest.version;
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`root package.json version invalid: ${String(version)}`);
  }
  return version;
}

function platformFlags(argv: string[]): string[] {
  const wantWin = argv.includes('--win');
  const wantMac = argv.includes('--mac');
  const wantLinux = argv.includes('--linux');
  const none = !wantWin && !wantMac && !wantLinux;
  const flags: string[] = [];
  if (wantWin || (none && process.platform === 'win32')) flags.push('--win');
  if (wantMac || (none && process.platform === 'darwin')) flags.push('--mac');
  if (wantLinux || (none && process.platform === 'linux')) flags.push('--linux');
  return flags;
}

function main(): void {
  const version = rootVersion();
  console.log(`[desktop] packaging version ${version} (single source: root package.json)`);
  buildMain();
  generateIcons();
  // B1 K1=S1：引擎运行时 sidecar staging（bun + npm tarball，复用发布链）。
  // 前置 apps/web/dist 已构建（缺失即 fail-loud，不出残包）。
  stageSidecar();

  const flags = platformFlags(process.argv.slice(2));
  if (flags.length === 0) {
    throw new Error('no targets selected');
  }
  const cli = join(packageRoot, 'node_modules', 'electron-builder', 'cli.js');
  const args = [
    cli,
    ...flags,
    '--config',
    'electron-builder.yml',
    `--config.extraMetadata.version=${version}`,
    '--publish',
    'never',
  ];
  console.log(`[desktop] node ${args.join(' ')}`);
  const result = spawnSync('node', args, { cwd: packageRoot, stdio: 'inherit' });
  if (result.status !== 0) {
    throw new Error(`electron-builder failed with exit code ${result.status}`);
  }

  const outDir = join(packageRoot, 'out');
  console.log('[desktop] artifacts:');
  for (const name of readdirSync(outDir)) {
    const full = join(outDir, name);
    if (statSync(full).isFile()) {
      console.log(`  out/${name} (${statSync(full).size} bytes)`);
    } else {
      console.log(`  out/${name}/`);
    }
  }
}

main();
