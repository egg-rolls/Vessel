/**
 * 图标生成：品牌单源 = 仓库根 assets/Vessel.svg（与 webui publicDir 同源，
 * vite.config.ts:295-297 同款）。渲染 1024×1024 PNG → resources/icon.png；
 * electron-builder 打包时从它派生 Win .ico / mac .icns / Linux png。
 * 生成物 resources/icon.png 不入 git（构建产物，.gitignore）。
 *
 * @module @vessel-agent/desktop/scripts/generate-icons
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Resvg } from '@resvg/resvg-js';

const packageRoot = resolve(__dirname, '..');
const repoRoot = resolve(packageRoot, '..', '..');

export function generateIcons(): void {
  const svg = readFileSync(join(repoRoot, 'assets', 'Vessel.svg'), 'utf8');
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: 1024 },
  });
  const png = resvg.render().asPng();
  const outDir = join(packageRoot, 'resources');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'icon.png'), png);
  console.log(`[desktop] icon generated: resources/icon.png (${png.byteLength} bytes, 1024x1024)`);
}

if (import.meta.main) {
  generateIcons();
}
