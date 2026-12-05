/**
 * K1a 入口：bun scripts/gen-rpc-catalog.ts [--check]
 * 生成＝读单源（gateway.ts 装配 / proxy-config DENIED / gateway-rpc.md 声明表）
 * → 纯函数 → 写 additive 产物；--check＝重算并与盘上产物逐字节比对，
 * 陈旧/缺失 ⇒ exit 1 显式报（勿静默用旧产物）。核心变换全在 rpc-catalog/ 纯函数面。
 * 产物：docs/architecture/rpc-catalog.json ＋ rpc-catalog.openrpc.json。
 */
import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildCapabilityManifest } from '../packages/serve/src/rpc';
import { buildCatalog } from './rpc-catalog/catalog';
import { collectMethodTable } from './rpc-catalog/collect';
import { buildOpenRpc } from './rpc-catalog/openrpc';
import { extractDeclared, extractDenied } from './rpc-catalog/source-scan';

const repoRoot = path.resolve(import.meta.dir, '..');
const CATALOG_PATH = 'docs/architecture/rpc-catalog.json';
const OPENRPC_PATH = 'docs/architecture/rpc-catalog.openrpc.json';

/** 产物经 biome format（stdin）定形——格式化单源＝门禁同一把尺，幂等可比对。 */
function formatJson(content: string, filePath: string): string {
  const run = spawnSync('bun', ['x', '@biomejs/biome', 'format', '--stdin-file-path', filePath], {
    input: content,
    encoding: 'utf8',
    cwd: repoRoot,
  });
  if (run.status !== 0) throw new Error(`biome format failed for ${filePath}: ${run.stderr}`);
  return run.stdout;
}

async function generate(): Promise<{ catalog: string; openrpc: string; summary: string }> {
  const table = await collectMethodTable(repoRoot);
  const pkg = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8')) as {
    version: string;
  };
  // version 与生产装配同源（cli.ts readPackageVersion）；tools/plugins 是运行期
  // 插件态，不进静态目录（判据①只核方法面）。
  const manifest = buildCapabilityManifest({ version: pkg.version, table });
  const denied = extractDenied(
    await readFile(path.join(repoRoot, 'packages/serve/src/platform/proxy-config.ts'), 'utf8'),
  );
  const declared = extractDeclared(
    await readFile(path.join(repoRoot, 'docs/architecture/gateway-rpc.md'), 'utf8'),
  );
  const catalog = buildCatalog({ manifest, denied, declared });
  const openrpc = buildOpenRpc(manifest, catalog);
  return {
    catalog: formatJson(`${JSON.stringify(catalog, null, 2)}\n`, CATALOG_PATH),
    openrpc: formatJson(`${JSON.stringify(openrpc, null, 2)}\n`, OPENRPC_PATH),
    summary:
      `implemented=${catalog.counts.implemented} declared=${catalog.counts.declared} ` +
      `denied=${catalog.counts.denied} ghosts=${catalog.counts.ghosts} ` +
      `unregistered=${catalog.counts.unregistered} ${catalog.schema_hash}`,
  };
}

async function main(): Promise<number> {
  const fresh = await generate();
  if (process.argv.includes('--check')) {
    for (const [rel, content] of [
      [CATALOG_PATH, fresh.catalog],
      [OPENRPC_PATH, fresh.openrpc],
    ] as const) {
      const disk = await readFile(path.join(repoRoot, rel), 'utf8').catch(() => null);
      if (disk !== content) {
        console.error(
          `STALE: ${rel} differs from regenerated single-source output; rerun generator`,
        );
        return 1;
      }
    }
    console.log(`fresh: ${fresh.summary}`);
    return 0;
  }
  await writeFile(path.join(repoRoot, CATALOG_PATH), fresh.catalog, 'utf8');
  await writeFile(path.join(repoRoot, OPENRPC_PATH), fresh.openrpc, 'utf8');
  console.log(`written: ${CATALOG_PATH} + ${OPENRPC_PATH}\n${fresh.summary}`);
  return 0;
}

process.exit(await main());
