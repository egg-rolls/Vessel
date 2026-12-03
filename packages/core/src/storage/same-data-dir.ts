/**
 * dataDir 相等判定单源（L3-04 契约叶批 / L1-N3）：resolve 后比较；win32 忽略大小写。
 *
 * core 零依赖叶（仅 node:path 内置）：权威形原自 `src/gateway/fleet-index.ts`
 * （sameHostName 先例），本叶为唯一本体；宿主 / CLI / compose 插件一律 import
 * 派生，勿另立 path.relative 形或裸 !== 副本（win32 大小写分歧会误拒）。
 *
 * @module @vessel-agent/core/storage/same-data-dir
 */

import * as path from 'node:path';

/** dataDir 相等判定：resolve 后比较；win32 忽略大小写（sameHostName 先例）。 */
export function sameDataDir(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}
