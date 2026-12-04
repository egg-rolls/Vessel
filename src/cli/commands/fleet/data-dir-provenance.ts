/**
 * P3（q-product-robustness-guardrails，审计 H6）：破坏段（stop/restart 真停）前显式渲染
 * dataDir provenance + 条件响亮警示。**非交互**（--yes/--force 语义保留，不加确认）。
 *
 * 复用 loadConfig 既有 provenance 追踪（`sources[key]`=default/user/project/env/cli，
 * `paths.user/project`）——零新追踪面。H6 feed：VESSEL_USER_CONFIG env（可能继承宿主值）
 * 显式标注暴露穿透（os.homedir 沙箱但 config loader 读宿主 user config 即穿透）。
 * 条件响亮 warn：dataDir 来源=project 层且不在 cwd 树内（潜在跨境）⇒ 警示（非每次，
 * 设计 P3 反证：仅 dataDir≠预期树时 warn 防噪声）。
 *
 * @module vessel/fleet/data-dir-provenance
 */

import * as path from 'node:path';
import type { ConfigSources } from '../../../../packages/config/src/index';
import { expandHome } from '../../../data/data-paths';
import { t } from '../../../i18n';
import { isWithinDir } from '../../../runtime/tool-output-env';
import { ui } from '../../output';

/**
 * 渲染 dataDir provenance（破坏段前调用）。sources 缺省（注入 config，provenance 未追踪）
 * ⇒ 不渲染（inventory 标题已显示 dataDir；内部调用方非 CLI UX 面）。
 */
export function renderDataDirProvenance(input: {
  dataDir: string;
  sources?: ConfigSources;
  paths?: { user: string; project: string };
  env: Record<string, string | undefined>;
  print: (line: string) => void;
  printErr: (line: string) => void;
}): void {
  const { dataDir, sources, paths, env, print, printErr } = input;
  if (sources === undefined) return;
  const layer = sources.dataDir ?? 'default';
  let source: string;
  switch (layer) {
    case 'user':
      source = `user (${paths?.user ?? '?'})`;
      break;
    case 'project':
      source = `project (${paths?.project ?? 'vessel.yaml'})`;
      break;
    case 'env': {
      // H6 复发教训③：显式标 VESSEL_DATA_DIR env raw 值（可能继承生产值），非仅来源层名。
      const rawEnvDataDir = (env.VESSEL_DATA_DIR ?? '').trim();
      source =
        rawEnvDataDir !== ''
          ? `env (VESSEL_DATA_DIR=${rawEnvDataDir})`
          : 'env (data_dir _env 引用解析)';
      break;
    }
    case 'cli':
      source = 'cli (--data-dir)';
      break;
    default:
      source = 'default';
  }
  print(ui.info(t('fleet.provenance.title', { dataDir, source })));
  // H6 feed：user config 经 VESSEL_USER_CONFIG env（--user-config argv 内部亦落此 env，
  // cli.ts:386）⇒ 显式标注 config 来源路径，暴露继承宿主值的穿透面。
  const userConfigEnv = (env.VESSEL_USER_CONFIG ?? '').trim();
  if (userConfigEnv !== '') {
    print(ui.info(t('fleet.provenance.configEnv', { path: path.resolve(userConfigEnv) })));
  }
  // 条件响亮 warn：project 层 dataDir 不在 cwd 树内 ⇒ 潜在跨境（防误停宿主）。
  if (layer === 'project' && !isWithinDir(process.cwd(), path.resolve(expandHome(dataDir)))) {
    printErr(
      ui.warn(
        t('fleet.provenance.projectWarn', {
          projectPath: paths?.project ?? 'vessel.yaml',
          cwd: process.cwd(),
        }),
      ),
    );
  }
}
