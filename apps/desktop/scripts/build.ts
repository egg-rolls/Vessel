/**
 * 壳构建：tsc 编译 main/preload/renderer → dist/，并拷贝静态 HTML。
 * 产物形态：dist/main/index.js（package.json main）+ dist/preload/index.js +
 * dist/renderer/connection.{html,js}。dist/ 全量 gitignore（构建产物）。
 *
 * @module @vessel-agent/desktop/scripts/build
 */

import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const packageRoot = resolve(__dirname, '..');

export function buildMain(): void {
  const tscEntry = require.resolve('typescript/bin/tsc');
  const result = spawnSync(process.execPath, [tscEntry, '-p', 'tsconfig.json'], {
    cwd: packageRoot,
    stdio: 'inherit',
  });
  if (result.status !== 0) {
    throw new Error(`tsc failed with exit code ${result.status}`);
  }
  // 静态 HTML 不经 tsc；拷贝到 dist/renderer 与编译产物同目录。
  const srcRenderer = join(packageRoot, 'src', 'renderer');
  const outRenderer = join(packageRoot, 'dist', 'renderer');
  mkdirSync(outRenderer, { recursive: true });
  for (const name of readdirSync(srcRenderer)) {
    if (name.endsWith('.html')) {
      copyFileSync(join(srcRenderer, name), join(outRenderer, name));
    }
  }
}

if (import.meta.main) {
  buildMain();
}
