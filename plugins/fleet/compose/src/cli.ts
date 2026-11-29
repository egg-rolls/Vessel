/**
 * vessel compose 四动词（local 执行面；设计 §3.4）。
 *
 * 组合层 = 编排的编排：逐舰队调 ctx.fleet（宿主注入的舰队层同一接缝），
 * 零 spawn / 零状态文件 / 不越层直调组件层（D3/D5/D6）。
 * 退出码：0 成功 / 1 运行期失败 / 2 用法错。
 */

import type { LocalCliContext } from '@vessel-agent/plugin-sdk';
import { createT, type T } from './i18n';
import {
  type ComposeFleet,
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

/** ps：逐舰队只读聚合盘点（头行 manifest 路径 + 逐舰队 dataDir，边界可见）。
 * 与 up/down 同一 positional 舰队子集选择面：只读指定舰队，缺省全舰队。 */
export async function ps(args: Args, ctx: LocalCliContext): Promise<number> {
  let manifest: ComposeManifest;
  let fleets: ComposeFleet[];
  try {
    manifest = await loadManifest(args);
    fleets = selectFleets(manifest, args.fleets);
  } catch (error) {
    ctx.printErr(error instanceof Error ? error.message : String(error));
    return 2;
  }
  const json = args.json === true;
  const entries: Record<string, unknown>[] = [];
  let failed = 0;
  if (!json) {
    ctx.print(`manifest: ${manifest.path}`);
    if (manifest.name !== undefined) ctx.print(`name: ${manifest.name}`);
  }
  for (const fleet of fleets) {
    const result = await ctx.fleet.status({
      userConfigPath: fleet.configPath,
      dataDir: fleet.dataDir,
      env: fleet.env,
      ...(json ? { json: true } : {}),
    });
    if (json) {
      let status: unknown = result.stdout;
      try {
        status = JSON.parse(result.stdout);
      } catch {
        // 非 JSON 输出原样保留（诚实透传）
      }
      entries.push({
        key: fleet.key,
        config: fleet.configPath,
        dataDir: fleet.dataDir,
        ...(fleet.codeDir !== undefined ? { codeDir: fleet.codeDir } : {}),
        env: fleet.env,
        exitCode: result.exitCode,
        status,
        ...(result.stderr.trim() !== '' ? { stderr: result.stderr } : {}),
      });
    } else {
      ctx.print(`fleet ${fleet.key} (data_dir: ${fleet.dataDir}):`);
      if (result.stdout.trim() !== '') ctx.print(result.stdout.trimEnd());
      if (result.stderr.trim() !== '') ctx.printErr(result.stderr.trimEnd());
    }
    if (result.exitCode !== 0) failed += 1;
  }
  if (json) {
    ctx.print(
      JSON.stringify(
        {
          manifest: manifest.path,
          ...(manifest.name !== undefined ? { name: manifest.name } : {}),
          fleets: entries,
        },
        null,
        2,
      ),
    );
  }
  return failed > 0 ? 1 : 0;
}

/** up：逐舰队幂等启动（声明顺序串行；失败继续不回滚；聚合 0/1/2）。 */
export async function up(args: Args, ctx: LocalCliContext): Promise<number> {
  const t = createT(ctx.env);
  let manifest: ComposeManifest;
  let fleets: ComposeFleet[];
  let timeoutMs: number | undefined;
  try {
    manifest = await loadManifest(args);
    fleets = selectFleets(manifest, args.fleets);
    timeoutMs = parseDurationMs(args.timeout);
  } catch (error) {
    ctx.printErr(error instanceof Error ? error.message : String(error));
    return 2;
  }
  if (fleets.length === 0) {
    ctx.print(t('up.noFleets'));
    return 0;
  }
  ctx.print(t('up.header', { path: manifest.path, n: fleets.length }));
  const interrupt = createInterruptGuard(ctx, t);
  let ok = 0;
  let failed = 0;
  try {
    for (const fleet of fleets) {
      if (interrupt.count() >= 2) {
        ctx.printErr(t('interrupt.upExit'));
        return 130;
      }
      // 预检（只读）：区分 started / skipped 摘要标签；实际态判定权威在舰队层四拍。
      const wasUp = await fleetGatewayUp(fleet, ctx);
      const code = await ctx.fleet.start({
        userConfigPath: fleet.configPath,
        dataDir: fleet.dataDir,
        ...(fleet.codeDir !== undefined ? { codeDir: fleet.codeDir } : {}),
        env: fleet.env,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      if (code === 0) {
        ctx.print(t(wasUp ? 'up.skipped' : 'up.started', { key: fleet.key }));
        ok += 1;
      } else {
        ctx.printErr(t('up.failed', { key: fleet.key, code }));
        failed += 1;
      }
    }
  } finally {
    interrupt.dispose();
  }
  ctx.print(t('up.summary', { ok, failed }));
  if (failed > 0) {
    ctx.printErr(t('up.fixHint'));
    ctx.printErr(t('up.codeHint'));
  }
  return failed > 0 ? 1 : 0;
}

/** down：逐舰队优雅停止（声明逆序串行；起始一次 S3 确认；--force 显式升级）。 */
export async function down(args: Args, ctx: LocalCliContext): Promise<number> {
  const t = createT(ctx.env);
  let manifest: ComposeManifest;
  let fleets: ComposeFleet[];
  let timeoutMs: number | undefined;
  try {
    manifest = await loadManifest(args);
    fleets = selectFleets(manifest, args.fleets);
    timeoutMs = parseDurationMs(args.timeout);
  } catch (error) {
    ctx.printErr(error instanceof Error ? error.message : String(error));
    return 2;
  }
  if (fleets.length === 0) {
    ctx.print(t('down.noFleets'));
    return 0;
  }
  const targets = [...fleets].reverse();
  const force = args.force === true;
  // S3：起始一次确认，列全部目标舰队 + dataDir（破坏性操作清单化）；--yes 跳过。
  if (args.yes !== true) {
    if (process.stdin.isTTY !== true) {
      ctx.printErr(t('down.nonInteractive'));
      return 1;
    }
    ctx.print(t('down.confirmTitle'));
    for (const fleet of targets) {
      ctx.print(`  ${fleet.key}  data_dir: ${fleet.dataDir}`);
    }
    if (force) ctx.print(t('down.forceLine'));
    const answer = await askConfirm(t('down.proceed'));
    if (answer !== 'y' && answer !== 'yes') {
      ctx.print(t('down.cancelled'));
      return 0;
    }
  }
  ctx.print(t('down.header', { path: manifest.path, n: targets.length }));
  const interrupt = createInterruptGuard(ctx, t);
  let ok = 0;
  let failed = 0;
  try {
    for (const fleet of targets) {
      if (interrupt.count() >= 2) {
        ctx.printErr(t('interrupt.downExit'));
        return 130;
      }
      const code = await ctx.fleet.stop({
        userConfigPath: fleet.configPath,
        dataDir: fleet.dataDir,
        env: fleet.env,
        yes: true, // 确认已在组合层做过（S3）
        ...(force ? { force: true } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      if (code === 0) {
        ctx.print(t('down.stopped', { key: fleet.key }));
        ok += 1;
      } else {
        ctx.printErr(t('down.failed', { key: fleet.key, code }));
        if (timeoutMs !== undefined) {
          ctx.printErr(t('down.drainHint', { ms: timeoutMs }));
        }
        failed += 1;
      }
    }
  } finally {
    interrupt.dispose();
  }
  ctx.print(t('down.summary', { ok, failed }));
  return failed > 0 ? 1 : 0;
}

// ── 编排辅助 ─────────────────────────────────────

/** Ctrl-C 守卫（L-053 镜像 topology §5.3）：首次提示，再次退出编排；不杀组件、不取消 drain。 */
function createInterruptGuard(
  ctx: LocalCliContext,
  t: T,
): { count: () => number; dispose: () => void } {
  let count = 0;
  const onSigint = (): void => {
    count += 1;
    if (count === 1) {
      ctx.printErr(t('interrupt.first'));
    }
  };
  process.on('SIGINT', onSigint);
  return { count: () => count, dispose: () => process.removeListener('SIGINT', onSigint) };
}

/** 只读预检：舰队 gateway 是否在跑（started/skipped 摘要标签用）。 */
async function fleetGatewayUp(fleet: ComposeFleet, ctx: LocalCliContext): Promise<boolean> {
  try {
    const result = await ctx.fleet.status({
      userConfigPath: fleet.configPath,
      dataDir: fleet.dataDir,
      env: fleet.env,
      json: true,
    });
    const report = JSON.parse(result.stdout) as { gateway?: Array<{ running?: boolean }> };
    return (report.gateway ?? []).some((entry) => entry.running === true);
  } catch {
    return false; // 预检失败不阻塞启动（实际态权威在舰队层）
  }
}

/** S3 交互确认（R10：插件自持 readline，builtin-only 边界内）。 */
async function askConfirm(question: string): Promise<string> {
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim().toLowerCase();
  } finally {
    rl.close();
  }
}
