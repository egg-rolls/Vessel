/**
 * 目录包含判定单源（root-lineage-protection 批提升）：child 是否落在 parent 之内
 * （含相等）；`..` 逃逸或跨盘绝对路径都算之外。
 *
 * 权威形原自 `src/runtime/tool-output-env.ts`（T2b 工具输出隔离），本叶为唯一本体
 * （sameDataDir 自 fleet-index 提升同先例）：packages/config 谱系校验与宿主工具输出
 * 卫生共用，勿另立 path.relative 副本（宪 15.5 零第二套）。宿主侧原出口保留
 * re-export，既有消费点零改动。
 *
 * 注记：本判定是**表示层**包含（resolve 后 relative）；跨表示（Windows/WSL 双形）
 * 与 junction/symlink 同树的规范化由消费方在比较前承担（见 config-backup-envelope
 * 谱系校验），本叶保持纯 path 语义零 fs。
 *
 * @module @vessel-agent/core/storage/within-dir
 */

import * as path from 'node:path';

/** child 是否落在 parent 之内（含相等）；`..` 逃逸或跨盘绝对路径都算之外。 */
export function isWithinDir(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}
