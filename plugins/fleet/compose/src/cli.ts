/**
 * vessel compose 四动词（local 执行面；设计 §3.4）。
 *
 * 组合层 = 编排的编排：逐舰队调 ctx.fleet（宿主注入的舰队层同一接缝），
 * 零 spawn / 零状态文件 / 不越层直调组件层（D3/D5/D6）。
 * 退出码：0 成功 / 1 运行期失败 / 2 用法错。
 */

import type { LocalCliContext } from '@vessel-agent/plugin-sdk';
import {
  type ComposeManifest,
  loadComposeManifest,
  parseDurationMs,
  selectFleets,
} from './manifest';

type Args = Record<string, unknown>;

function manifestPathArg(args: Args): string {
  return typeof args.file === 'string' ? args.file : 'vessel-compose.yaml';
}

/** 用法错（exit 2）：manifest/选择/参数问题。 */
class UsageError extends Error {}

async function loadManifest(args: Args) {
  try {
    return await loadComposeManifest(manifestPathArg(args));
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

/** config：解析 + 校验 + 规范化输出（干跑，零副作用）。 */
export async function config(args: Args, ctx: LocalCliContext): Promise<number> {
  let manifest: ComposeManifest;
  try {
    manifest = await loadManifest(args);
  } catch (error) {
    ctx.printErr(error instanceof Error ? error.message : String(error));
    return 2;
  }
  ctx.print(`manifest: ${manifest.path}`);
  if (manifest.name !== undefined) ctx.print(`name: ${manifest.name}`);
  for (const fleet of manifest.fleets) {
    ctx.print(`fleet ${fleet.key}:`);
    ctx.print(`  config: ${fleet.configPath}`);
    ctx.print(`  data_dir: ${fleet.dataDir}`);
    if (fleet.codeDir !== undefined) ctx.print(`  code_dir: ${fleet.codeDir}`);
    for (const [key, value] of Object.entries(fleet.env)) {
      ctx.print(`  env.${key}: ${value}`);
    }
  }
  return 0;
}

/** ps：聚合盘点（只读）——C2.2 实现。 */
export async function ps(_args: Args, ctx: LocalCliContext): Promise<number> {
  ctx.printErr('compose ps: not implemented in this step (C2.2)');
  return 1;
}

/** up：逐舰队幂等启动（声明顺序串行）——C2.3 实现。 */
export async function up(_args: Args, ctx: LocalCliContext): Promise<number> {
  ctx.printErr('compose up: not implemented in this step (C2.3)');
  return 1;
}

/** down：逐舰队优雅停止（声明逆序串行 + S3 确认）——C2.3 实现。 */
export async function down(_args: Args, ctx: LocalCliContext): Promise<number> {
  ctx.printErr('compose down: not implemented in this step (C2.3)');
  return 1;
}

// C2.2/C2.3 消费预留（避免 unused 告警的临时引用；实现步替换）。
void parseDurationMs;
void selectFleets;
