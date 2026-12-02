/**
 * 壳打包入口：版本单源注入 + electron-builder 三平台 target。
 *
 * 版本单源（brief 硬约束，禁第二版本源）：读仓库根 package.json version，
 * 经 extraMetadata.version 注入打包产物——apps/desktop/package.json 的
 * 0.0.0 只是 npm 安装占位，不进发布物。
 *
 * 用法：bun run scripts/package.ts [--win|--mac|--linux]（缺省 = 当前平台）。
 * mac dmg 只能在 macOS 构建；Win/Linux 产物本地可实证，mac 候 CI【待测】。
 *
 * @module @vessel-agent/desktop/scripts/package
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Arch, build, Platform } from 'electron-builder';
import { parse } from 'yaml';
import { buildMain } from './build';
import { generateIcons } from './generate-icons';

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

function targetsFor(argv: string[]): Map<Platform, Map<Arch, string[]>> {
  const wantWin = argv.includes('--win');
  const wantMac = argv.includes('--mac');
  const wantLinux = argv.includes('--linux');
  const none = !wantWin && !wantMac && !wantLinux;
  const targets = new Map<Platform, Map<Arch, string[]>>();
  if (wantWin || (none && process.platform === 'win32')) {
    targets.set(Platform.WINDOWS, Platform.WINDOWS.createTarget('squirrel.windows', Arch.x64));
  }
  if (wantMac || (none && process.platform === 'darwin')) {
    targets.set(Platform.MAC, Platform.MAC.createTarget('dmg', Arch.arm64, Arch.x64));
  }
  if (wantLinux || (none && process.platform === 'linux')) {
    targets.set(Platform.LINUX, Platform.LINUX.createTarget('AppImage', Arch.x64));
  }
  return targets;
}

async function main(): Promise<void> {
  const version = rootVersion();
  console.log(`[desktop] packaging version ${version} (single source: root package.json)`);
  buildMain();
  generateIcons();

  const config = parse(readFileSync(join(packageRoot, 'electron-builder.yml'), 'utf8')) as Record<
    string,
    unknown
  >;
  config.extraMetadata = { version };

  const targets = targetsFor(process.argv.slice(2));
  if (targets.size === 0) {
    throw new Error('no targets selected');
  }
  const outputs = await build({ config, targets, publish: 'never' });

  console.log('[desktop] artifacts:');
  for (const file of outputs) {
    const size = statSync(file).size;
    console.log(`  ${file} (${size} bytes)`);
  }
  const outDir = join(packageRoot, 'out');
  for (const name of readdirSync(outDir)) {
    console.log(`  out/${name}`);
  }
}

void main();
