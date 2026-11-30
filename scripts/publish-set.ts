#!/usr/bin/env bun

/**
 * npm 发布集单一真相源：动态枚举非 private 的 workspace 子包。
 *
 * 背景（R4 演练 ✗3）：release.yml 曾手工维护 17 子包白名单，漏掉根依赖
 * engine-client / plugin-sdk（registry 404，发布后根包安装必坏）。白名单与
 * 「非 private 即可发布」口径漂移是根因，因此发布清单不再手工维护：
 *
 *   - release.yml publish-npm 跑 `bun run scripts/publish-set.ts` 取清单；
 *   - scripts/version.ts --check 用同一 collectPublishSet 做依赖闭包校验。
 *
 * 枚举范围 = `packages/*` + plugins 两级子目录（与 version.ts 的 MANIFEST_PATTERNS
 * 子包部分一致；apps/web 是 private 控制台资产，根包单独最后发布，均不在此列）。
 * 读各 package.json 的 `private` 标志：`private: true` 跳过，其余全部入集。
 *
 * 输出（stdout，TSV，按目录排序，子包先行；根包由 workflow 单独最后发布）：
 *   <dir>\t<name>\t<version>
 * version 取各包 manifest 自身值——plugin-sdk 走 ADR-102 独立版本线（1.0.0），
 * 不钉仓库 release 版本；其余包由 version.ts 写模式同步到引擎版本。
 *
 * 零第三方依赖（node:fs + Bun.Glob），CI 独立 checkout 补根安装后即可跑。
 */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const PUBLISH_PATTERNS = ['packages/*/package.json', 'plugins/*/*/package.json'];

export interface PublishPackage {
  /** 相对仓库根的包目录（POSIX 形式），如 `plugins/tools/engine-client`。 */
  dir: string;
  name: string;
  version: string;
}

/**
 * 枚举非 private workspace 子包。manifest 缺 name/version 时抛错（fail loud，
 * 不静默漏包——漏一个就是发布后安装 404）。
 */
export async function collectPublishSet(root: string): Promise<PublishPackage[]> {
  const paths = new Set<string>();
  for (const pattern of PUBLISH_PATTERNS) {
    const glob = new Bun.Glob(pattern);
    for await (const match of glob.scan({ cwd: root })) {
      // Glob 在 Windows 上返回反斜杠，统一成 POSIX 形式。
      paths.add(match.replaceAll('\\', '/'));
    }
  }

  const packages: PublishPackage[] = [];
  for (const path of [...paths].sort()) {
    if (!existsSync(join(root, path))) continue;
    const pkg = JSON.parse(await readFile(join(root, path), 'utf8')) as {
      name?: unknown;
      version?: unknown;
      private?: unknown;
    };
    if (pkg.private === true) continue;
    if (typeof pkg.name !== 'string' || typeof pkg.version !== 'string') {
      throw new Error(`${path}: non-private package must have string "name" and "version"`);
    }
    packages.push({
      dir: path.replace(/\/package\.json$/, ''),
      name: pkg.name,
      version: pkg.version,
    });
  }
  return packages;
}

if (import.meta.main) {
  const packages = await collectPublishSet(process.cwd());
  if (packages.length === 0) {
    console.error('publish set is empty: no non-private packages under packages/* + plugins/*/*');
    process.exit(1);
  }
  for (const pkg of packages) {
    console.log(`${pkg.dir}\t${pkg.name}\t${pkg.version}`);
  }
}
