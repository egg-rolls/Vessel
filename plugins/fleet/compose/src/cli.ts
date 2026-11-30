/**
 * vessel compose 四动词（local 执行面；设计 §3.4）。
 *
 * 组合层 = 编排的编排：逐舰队调 ctx.fleet（宿主注入的舰队层同一接缝），
 * 零 spawn / 零状态文件 / 不越层直调组件层（D3/D5/D6）。
 * 退出码：0 成功 / 1 运行期失败 / 2 用法错。
 */

import * as path from 'node:path';
import type { FleetInventoryReport, LocalCliContext } from '@vessel-agent/plugin-sdk';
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
 * 与 up/down 同一 positional 舰队子集选择面：只读指定舰队，缺省全舰队。
 *
 * q-fleet-registry P1：先读机器根索引定位（免逐舰队 loadConfig 猜端口）——
 * 输出 = 声明舰队 ∧ 索引条目 的并集视图（设计 §2.5）：
 * - 声明舰队：附索引定位 + 派生 state（status 读时派生不落盘，K6）；深读仍走
 *   ctx.fleet.status 冻结接缝（权威不变）；声明未注册 = 索引无条目（down/stale 由深读报）；
 * - 注册未声明：只读列出标 `unmanaged`，**不碰**（K3/K7：compose 只管声明内舰队，
 *   只读盘点 + 显式自注册 ≠ 隐式编排，K4 用户已确认）。
 * 索引缺失/损坏 fail-soft：退回纯 manifest 视图（与升级前行为一致）。 */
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
  // 先读索引（一次聚合，冷态可用）；失败不阻断 ps（索引非权威）。
  let inventory: FleetInventoryReport | undefined;
  try {
    inventory = await ctx.fleet.inventory();
  } catch {
    inventory = undefined;
  }
  const declaredDirs = fleets.map((fleet) => fleet.dataDir);
  const unmanaged = (inventory?.fleets ?? []).filter(
    (entry) => !declaredDirs.some((dir) => sameDataDirPath(dir, entry.data_dir)),
  );
  const entries: Record<string, unknown>[] = [];
  let failed = 0;
  if (!json) {
    ctx.print(`manifest: ${manifest.path}`);
    if (manifest.name !== undefined) ctx.print(`name: ${manifest.name}`);
    if (inventory !== undefined) ctx.print(`index: ${inventory.index_path}`);
  }
  for (const fleet of fleets) {
    const indexed = (inventory?.fleets ?? []).filter((entry) =>
      sameDataDirPath(fleet.dataDir, entry.data_dir),
    );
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
        index: indexed,
        ...(result.stderr.trim() !== '' ? { stderr: result.stderr } : {}),
      });
    } else {
      ctx.print(`fleet ${fleet.key} (data_dir: ${fleet.dataDir}):`);
      for (const entry of indexed) {
        ctx.print(
          `  index: ${entry.kind}/${entry.instance}  ${entry.state}  pid ${entry.pid}  port ${entry.port}` +
            (entry.node_id !== undefined ? `  node_id ${entry.node_id}` : '') +
            `  v${entry.version}`,
        );
      }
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
          ...(inventory !== undefined
            ? { index_path: inventory.index_path, index_present: inventory.index_present }
            : {}),
          fleets: entries,
          unmanaged,
        },
        null,
        2,
      ),
    );
  } else if (unmanaged.length > 0) {
    ctx.print(`unmanaged (registered but not declared; read-only, not touched):`);
    for (const entry of unmanaged) {
      ctx.print(
        `  ${entry.data_dir}  ${entry.kind}/${entry.instance}  ${entry.state}  pid ${entry.pid}  port ${entry.port}`,
      );
    }
  }
  return failed > 0 ? 1 : 0;
}

/** dataDir 相等判定（与宿主 fleet-index.sameDataDir 同口径：resolve + win32 忽略大小写）。 */
function sameDataDirPath(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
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
