/**
 * fleet-compose C1：插件 CLI local 执行后端（K1=B / K2 builtin-only）。
 *
 * `contributes.cli[].execution === 'local'` 的命令在 CLI 进程内执行 entry 导出函数，
 * 不经运行中 gateway（冷启动悖论解除：compose up 负责把 gateway 拉起来）。
 *
 * 约束（CONTRACT-plugin-local-cli）：
 * - 仅 builtin（repo 源）插件；外部插件在 manifest 校验层 fail-closed，此处纵深复核；
 * - entry 相对插件根、禁穿越（manifest 校验 + 此处 containment 复核）；
 * - 生命周期权威留宿主：FleetClient 适配器接线 startFleetCommand / stopFleetCommand /
 *   fleetStatusCommand 冻结接缝，插件零 spawn / 零状态文件；
 * - 逐舰队显式 config/env 注入（D-3）：边界变量镜像 process.env（cli.ts 入口先例），
 *   spawn 时刻快照后 finally 恢复；不继承编排进程 env 的舰队边界值；
 * - 审计复用 plugin.cli.invoke（加法 execution:'local'）。
 *
 * @module vessel/plugin-cli-local
 */

import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DATA_DIR_CLI_MARKER_ENV, loadConfig } from '../../../../packages/config/src/index';
import type {
  FleetClient,
  FleetCommandResult,
  FleetInventoryOptions,
  FleetInventoryReport,
  FleetStartOptions,
  FleetStatusOptions,
  FleetStopOptions,
  LocalCliContext,
  LocalCliHandler,
} from '../../../../packages/plugin-sdk/src/index';
import { resolveDataDir } from '../../../data/data-paths';
import { createCliLogger } from '../../../observability/logging';
import type { PluginCliContribution } from '../../../plugin/plugin-manifest';
import { ui } from '../../output';
import { type FleetInventory, fleetInventory } from '../fleet/fleet-inventory';
import { fleetStatusCommand } from '../fleet/fleet-status-command';
import { type StartFleetOptions, startFleetCommand } from '../fleet/start-command';
import { type StopFleetOptions, stopFleetCommand } from '../fleet/stop-command';
import type { PluginCliCommandResult } from './plugin-cli-command';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ── 投影 ↔ 权威签名编译期互锁（漂移 = 编译红；D-4/D-5/D-6）─────────────
type AssertExtends<A, B extends A> = B;
export type _StartInterlock = AssertExtends<
  Pick<FleetStartOptions, 'dataDir' | 'codeDir' | 'env' | 'timeoutMs'>,
  Pick<StartFleetOptions, 'dataDir' | 'codeDir' | 'env' | 'timeoutMs'>
>;
export type _StopInterlock = AssertExtends<
  Pick<FleetStopOptions, 'yes' | 'selector' | 'timeoutMs' | 'force' | 'dataDir' | 'env'>,
  Pick<StopFleetOptions, 'yes' | 'selector' | 'timeoutMs' | 'force' | 'dataDir' | 'env'>
>;
export type _StatusResultInterlock = AssertExtends<
  FleetCommandResult,
  { exitCode: number; stdout: string; stderr: string }
>;
// q-fleet-registry P1：inventory 投影 ↔ 权威形状互锁（漂移 = 编译红）。
export type _InventoryInterlock = AssertExtends<FleetInventoryReport, FleetInventory>;

// ── 逐舰队 env 镜像（D-3：cli.ts:364-371 入口先例的 in-process 等价）─────

/** 镜像边界变量 + manifest env 到 process.env；返回恢复函数（spawn 快照后调用）。 */
function mirrorFleetEnv(
  options: { userConfigPath?: string; env?: Record<string, string | undefined> },
  dataDir: string | undefined,
): () => void {
  const saved: Array<[string, string | undefined]> = [];
  const set = (key: string, value: string | undefined): void => {
    saved.push([key, process.env[key]]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  if (options.userConfigPath !== undefined) set('VESSEL_USER_CONFIG', options.userConfigPath);
  if (dataDir !== undefined) {
    set('VESSEL_DATA_DIR', dataDir);
    set(DATA_DIR_CLI_MARKER_ENV, '1');
  }
  for (const [key, value] of Object.entries(options.env ?? {})) set(key, value);
  return () => {
    for (const [key, value] of saved.reverse()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

/** 显式 config 加载（userConfigPath 在案时）；校验错误诚实抛出，不静默回落。 */
async function loadFleetConfig(
  userConfigPath: string | undefined,
  fleetEnv: Record<string, string | undefined>,
) {
  if (userConfigPath === undefined) return undefined;
  const loaded = await loadConfig({ userConfigPath, env: fleetEnv });
  if (loaded.validation.errors.length > 0) {
    throw new Error(
      loaded.validation.errors.map((error) => `${error.path}: ${error.message}`).join('; '),
    );
  }
  return loaded.config;
}

/** FleetClient 适配器：compose 面向投影 → 冻结接缝（生命周期权威留宿主）。 */
function buildFleetClient(
  baseEnv: Record<string, string | undefined>,
  print: (line: string) => void,
  printErr: (line: string) => void,
): FleetClient {
  return {
    async start(options: FleetStartOptions): Promise<number> {
      const fleetEnv = { ...baseEnv, ...options.env };
      const config = await loadFleetConfig(options.userConfigPath, fleetEnv);
      const dataDir =
        options.dataDir ?? (config !== undefined ? resolveDataDir(config, fleetEnv) : undefined);
      const restore = mirrorFleetEnv(options, dataDir);
      try {
        return await startFleetCommand({
          ...(config !== undefined ? { config } : {}),
          ...(dataDir !== undefined ? { dataDir } : {}),
          ...(options.codeDir !== undefined ? { codeDir: options.codeDir } : {}),
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          env: fleetEnv,
          print,
          printErr,
        });
      } finally {
        restore();
      }
    },
    async stop(options: FleetStopOptions): Promise<number> {
      const fleetEnv = { ...baseEnv, ...options.env };
      const config = await loadFleetConfig(options.userConfigPath, fleetEnv);
      const dataDir =
        options.dataDir ?? (config !== undefined ? resolveDataDir(config, fleetEnv) : undefined);
      const restore = mirrorFleetEnv(options, dataDir);
      try {
        return await stopFleetCommand({
          ...(config !== undefined ? { config } : {}),
          ...(dataDir !== undefined ? { dataDir } : {}),
          ...(options.yes !== undefined ? { yes: options.yes } : {}),
          ...(options.selector !== undefined ? { selector: options.selector } : {}),
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          ...(options.force !== undefined ? { force: options.force } : {}),
          env: fleetEnv,
          print,
          printErr,
        });
      } finally {
        restore();
      }
    },
    async status(options: FleetStatusOptions): Promise<FleetCommandResult> {
      const fleetEnv = { ...baseEnv, ...options.env };
      const config = await loadFleetConfig(options.userConfigPath, fleetEnv);
      const dataDir =
        options.dataDir ?? (config !== undefined ? resolveDataDir(config, fleetEnv) : undefined);
      const restore = mirrorFleetEnv(options, dataDir);
      try {
        return await fleetStatusCommand({
          ...(config !== undefined ? { config } : {}),
          ...(dataDir !== undefined ? { dataDir } : {}),
          ...(options.json !== undefined ? { json: options.json } : {}),
          env: fleetEnv,
        });
      } finally {
        restore();
      }
    },
    async inventory(options: FleetInventoryOptions = {}): Promise<FleetInventoryReport> {
      // 机器级只读盘点：不逐舰队 loadConfig（索引定位免猜端口），不镜像 env。
      return await fleetInventory({
        env: baseEnv,
        ...(options.indexPath !== undefined ? { indexPath: options.indexPath } : {}),
      });
    },
  };
}

// ── local 执行入口 ─────────────────────────────────

export interface LocalCliRunParams {
  pluginId: string;
  pluginDir: string;
  source: string;
  command: PluginCliContribution;
  args: Record<string, unknown>;
  env: Record<string, string | undefined>;
  writeOut: (text: string) => void;
  writeErr: (text: string) => void;
  tenantId: string;
}

/** 执行 local 命令：entry 动态 import → handler(args, ctx) → 退出码透传 + 审计。 */
export async function runLocalCliCommand(
  params: LocalCliRunParams,
): Promise<PluginCliCommandResult> {
  const startedAt = Date.now();
  const audit = (outcome: string, extra: Record<string, unknown> = {}): void => {
    try {
      createCliLogger().debug('plugin.cli.invoke', {
        plugin: params.pluginId,
        command: params.command.path.join('.'),
        outcome,
        execution: 'local',
        durationMs: Date.now() - startedAt,
        tenant: params.tenantId,
        ...extra,
      });
    } catch {
      // 审计不得改变命令语义
    }
  };
  const fail = (message: string): PluginCliCommandResult => {
    params.writeErr(ui.err(message));
    audit('error');
    return { handled: true, exitCode: 1 };
  };

  // K2 纵深复核：local 仅 builtin（manifest 校验层已 fail-closed）。
  if (params.source !== 'repo') {
    return fail(
      'plugin_manifest_invalid: execution "local" is only allowed for builtin (repo) plugins',
    );
  }
  const entryRel = params.command.entry;
  if (entryRel === undefined) {
    return fail('plugin_manifest_invalid: local command is missing entry');
  }
  const entryFile = path.resolve(params.pluginDir, entryRel);
  const relative = path.relative(params.pluginDir, entryFile);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    return fail(`plugin_manifest_invalid: entry "${entryRel}" escapes the plugin directory`);
  }

  let mod: Record<string, unknown>;
  try {
    mod = (await import(pathToFileURL(entryFile).href)) as Record<string, unknown>;
  } catch (error) {
    return fail(`plugin_local_entry_failed: ${errorMessage(error)}`);
  }
  const handler = mod[params.command.handler];
  if (typeof handler !== 'function') {
    return fail(
      `plugin_local_entry_failed: export "${params.command.handler}" is not a function in ${entryRel}`,
    );
  }

  const ctx: LocalCliContext = {
    env: { ...params.env },
    print: params.writeOut,
    printErr: params.writeErr,
    fleet: buildFleetClient(params.env, params.writeOut, params.writeErr),
  };
  try {
    const result = await (handler as LocalCliHandler)(params.args, ctx);
    if (typeof result !== 'number' || !Number.isInteger(result)) {
      return fail('plugin_local_handler_invalid: handler must return an integer exit code');
    }
    audit(result === 0 ? 'ok' : 'error', { exitCode: result });
    return { handled: true, exitCode: result };
  } catch (error) {
    return fail(`plugin_local_failed: ${errorMessage(error)}`);
  }
}
