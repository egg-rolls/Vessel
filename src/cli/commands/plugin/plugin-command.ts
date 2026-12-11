/**
 * `vessel plugin list|install <path>|remove <name>|enable <name>|disable <name>`（0.6.1 E9）。
 *
 * 只操作本地目录：安装目标固定为用户插件目录
 * `VESSEL_PLUGINS_DIR` → `~/.vessel/plugins`。不做市场、不联网、不解析依赖。
 * 安装/移除后需重启进程（插件目录启动时扫描一次）。
 *
 * @module vessel/plugin-command
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  configChangeAuditPath,
  createConfigChangeAudit,
  getUserConfigPath,
  loadConfig,
  type PluginConfig,
} from '../../../../packages/config/src/index';
import { resolveDataDir } from '../../../data/data-paths';
import {
  declarativePluginEntries,
  factoryPluginDisplayEnabled,
  pluginEntryEnabled,
  setPluginEnabled,
} from '../../../plugin/plugin-config';
import {
  defaultPluginRoots,
  FACTORY_PLUGINS,
  type PluginDescriptor,
  PluginLoader,
} from '../../../plugin/plugin-loader';
import { resolvePluginSelection, warnExternalPluginsOnce } from '../../../plugin/plugin-selection';
import type { PluginCommandArgs } from '../../args';
import { resolveControlPlaneTarget } from '../../control-plane-target';
import { ui } from '../../output';

/** 与 CLI 解析一致的插件短名（防止路径穿越） */
const PLUGIN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface PluginCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** 测试注入（CLI 调用只用第一个参数） */
export interface PluginCommandOptions {
  env?: Record<string, string | undefined>;
  configPath?: string;
  userConfigPath?: string;
  /** 覆盖用户插件目录（缺省 VESSEL_PLUGINS_DIR / ~/.vessel/plugins） */
  userDir?: string;
}

/** 用户插件目录：VESSEL_PLUGINS_DIR → ~/.vessel/plugins */
export function resolveUserPluginsDir(
  env: Record<string, string | undefined> = process.env,
): string {
  const configured = env.VESSEL_PLUGINS_DIR;
  const dir =
    typeof configured === 'string' && configured.trim() !== ''
      ? configured
      : path.join(os.homedir(), '.vessel', 'plugins');
  return path.resolve(dir);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * best-effort：配置落盘后让运行中的 gateway 立即 `plugins.reload`。
 * 没有 gateway / 多实例 / 连接失败都返回 false，绝不让 CLI 失败。
 */
async function requestGatewayPluginReload(options: PluginCommandOptions): Promise<boolean> {
  try {
    const resolved = await resolveControlPlaneTarget({
      ...(options.env !== undefined ? { env: options.env } : {}),
    });
    if (!resolved.ok) return false;
    try {
      await resolved.target.request('plugins.reload');
      return true;
    } finally {
      await resolved.target.close();
    }
  } catch {
    return false;
  }
}

/** 0.43：child 插件的贡献点摘要（只用于列表展示；完整清单走 --json） */
function contributionSummary(descriptor: PluginDescriptor): Record<string, number> {
  const contributes = descriptor.manifest?.contributes;
  if (contributes === undefined) return {};
  const summary: Record<string, number> = {};
  if (contributes.pages !== undefined) summary.pages = contributes.pages.length;
  if (contributes.commands !== undefined) summary.commands = contributes.commands.length;
  if (contributes.settings !== undefined) {
    summary.settings = Object.keys(contributes.settings).length;
  }
  if (contributes.rpc !== undefined) summary.rpc = contributes.rpc.length;
  if (contributes.events !== undefined) summary.events = contributes.events.length;
  if (contributes.panels !== undefined) summary.panels = contributes.panels.length;
  if (contributes.toolbar !== undefined) summary.toolbar = contributes.toolbar.length;
  return summary;
}

function formatContributions(summary: Record<string, number>): string {
  const entries = Object.entries(summary);
  return entries.length === 0 ? '-' : entries.map(([name, count]) => `${name}:${count}`).join(' ');
}

/**
 * child 插件的启用状态：覆盖层语义（0.56.1）——条目缺省 = 启用，只有显式
 * `enabled: false` 才关。与宿主装配 pluginEnabledInConfig 共用 pluginEntryEnabled，
 * 消除「宿主加载了、CLI 显示 no」的两套口径。
 */
function pluginEnabledByConfig(name: string, configured: PluginConfig[] | undefined): boolean {
  return pluginEntryEnabled(configured, name);
}

/** 从 plugin 目录的 package.json 读取短名；不合法返回错误 */
function readPluginName(
  sourceDir: string,
): { ok: true; name: string } | { ok: false; error: string } {
  const pkgPath = path.join(sourceDir, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    return { ok: false, error: `Not a plugin directory (missing package.json): ${sourceDir}` };
  }
  let pkg: unknown;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
  } catch (error) {
    return {
      ok: false,
      error: `Invalid package.json in ${sourceDir}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  if (!isRecord(pkg) || typeof pkg.name !== 'string' || pkg.name === '') {
    return { ok: false, error: `package.json in ${sourceDir} has no "name"` };
  }
  const name = pkg.name.replace(/^@[^/]+\//, '');
  if (!PLUGIN_NAME_RE.test(name)) {
    return { ok: false, error: `Invalid plugin name "${name}"` };
  }
  return { ok: true, name };
}

/** 是否有可解析的入口（src/index.ts 或 package.json 指向的文件） */
function hasEntry(sourceDir: string): boolean {
  if (fs.existsSync(path.join(sourceDir, 'src', 'index.ts'))) return true;
  if (fs.existsSync(path.join(sourceDir, 'index.ts'))) return true;
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(sourceDir, 'package.json'), 'utf-8'),
    ) as Record<string, unknown>;
    const candidates: string[] = [];
    if (typeof pkg.main === 'string') candidates.push(pkg.main);
    if (typeof pkg.module === 'string') candidates.push(pkg.module);
    if (typeof pkg.exports === 'string') {
      candidates.push(pkg.exports);
    } else if (isRecord(pkg.exports)) {
      const dot = pkg.exports['.'];
      if (typeof dot === 'string') {
        candidates.push(dot);
      } else if (isRecord(dot)) {
        for (const key of ['bun', 'import', 'default', 'require']) {
          const value = dot[key];
          if (typeof value === 'string') candidates.push(value);
        }
      }
    }
    return candidates.some((candidate) => fs.existsSync(path.resolve(sourceDir, candidate)));
  } catch {
    return false;
  }
}

/** 构造扫描器：用实际 userDir 替换默认用户目录（测试隔离） */
function makeLoader(userDir: string): PluginLoader {
  const roots = defaultPluginRoots();
  const userIndex = roots.findIndex((root) => root.source === 'user');
  if (userIndex >= 0) roots[userIndex] = { dir: userDir, source: 'user', layout: 'auto' };
  return new PluginLoader({ roots });
}

/** 读取启用状态（不构造 runtime） */
async function readEnabledNames(options: PluginCommandOptions): Promise<{
  names: Set<string>;
  configured: PluginConfig[] | undefined;
}> {
  const env = options.env ?? process.env;
  const { config } = await loadConfig({
    ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
    ...(options.userConfigPath !== undefined ? { userConfigPath: options.userConfigPath } : {}),
    env,
  });
  const declarative = declarativePluginEntries(config);
  const loader = makeLoader(options.userDir ?? resolveUserPluginsDir(env));
  const selection = resolvePluginSelection(
    loader,
    config.plugins,
    Boolean(env.VESSEL_DEBUG),
    declarative,
    env,
  );
  warnExternalPluginsOnce(selection.external);
  const names = new Set(selection.names);
  // 工厂式插件不进 PluginLoader 名单，但确有启用语义；列表按实际装配标注
  // （0.56.1：与面板基础行共用 factoryPluginDisplayEnabled，同一口径）。
  for (const name of FACTORY_PLUGINS) {
    if (factoryPluginDisplayEnabled(config, name)) names.add(name);
  }
  if (config.provider?.name) names.add(`provider-${config.provider.name}`);
  return { names, configured: config.plugins };
}

/** 执行 plugin 子命令 */
export async function runPluginCommand(
  command: PluginCommandArgs,
  options: PluginCommandOptions = {},
): Promise<PluginCommandResult> {
  const userDir = options.userDir ?? resolveUserPluginsDir(options.env ?? process.env);

  if (command.kind === 'list') {
    try {
      const loader = makeLoader(userDir);
      const { names, configured } = await readEnabledNames(options);
      const rows = loader.list().map((descriptor) => ({
        // 0.43：child 插件的用户可见 id 来自清单；in-process 插件声明清单时同样
        // 用清单 id（金丝雀终验 issue-① 统一），未声明清单才用包短名。
        id: descriptor.name,
        name: descriptor.name,
        version: descriptor.version,
        category: descriptor.category,
        source: descriptor.source,
        mode: descriptor.mode,
        entry: descriptor.entry,
        // child 插件不在 in-process selection 名单里：按配置（缺省启用）判断。
        enabled:
          descriptor.mode === 'child'
            ? pluginEnabledByConfig(descriptor.name, configured)
            : names.has(descriptor.name),
        contributions: contributionSummary(descriptor),
      }));

      if (command.json) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ plugins: rows }, null, 2),
          stderr: '',
        };
      }
      if (rows.length === 0) {
        return { exitCode: 0, stdout: ui.dim('No plugins found.'), stderr: '' };
      }

      const nameWidth = Math.max(4, ...rows.map((row) => row.name.length));
      const sourceWidth = Math.max(6, ...rows.map((row) => row.source.length));
      const categoryWidth = Math.max(8, ...rows.map((row) => row.category.length));
      const modeWidth = Math.max(4, ...rows.map((row) => row.mode.length));
      const lines = [
        ui.section(`Plugins (${rows.length}; user dir: ${userDir}):`),
        `  ${'NAME'.padEnd(nameWidth)}  ${'SOURCE'.padEnd(sourceWidth)}  ${'MODE'.padEnd(modeWidth)}  ${'CATEGORY'.padEnd(categoryWidth)}  ${'VERSION'.padEnd(8)}  ENABLED  CONTRIBUTIONS`,
      ];
      for (const row of rows) {
        lines.push(
          `  ${row.name.padEnd(nameWidth)}  ${row.source.padEnd(sourceWidth)}  ${row.mode.padEnd(modeWidth)}  ${row.category.padEnd(categoryWidth)}  ${row.version.padEnd(8)}  ${row.enabled ? 'yes' : 'no'}  ${formatContributions(row.contributions)}`,
        );
      }
      return { exitCode: 0, stdout: lines.join('\n'), stderr: '' };
    } catch (error) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
      };
    }
  }

  if (command.kind === 'install') {
    const sourceDir = path.resolve(process.cwd(), command.path);
    if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) {
      return { exitCode: 1, stdout: '', stderr: `Not a directory: ${sourceDir}` };
    }
    if (!hasEntry(sourceDir)) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `Plugin has no resolvable entry (src/index.ts or package.json main): ${sourceDir}`,
      };
    }
    const named = readPluginName(sourceDir);
    if (!named.ok) return { exitCode: 1, stdout: '', stderr: named.error };
    const destination = path.join(userDir, named.name);

    const sourceResolved = path.resolve(sourceDir);
    if (sourceResolved === path.resolve(destination)) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `Plugin is already installed at ${destination}`,
      };
    }
    if (fs.existsSync(destination) && !command.force) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `Plugin "${named.name}" already exists at ${destination} (use --force to replace)`,
      };
    }

    try {
      fs.mkdirSync(userDir, { recursive: true });
      if (fs.existsSync(destination)) fs.rmSync(destination, { recursive: true, force: true });
      fs.cpSync(sourceDir, destination, {
        recursive: true,
        force: true,
        filter: (src) => path.basename(src) !== '.git',
      });
      let configured: PluginConfig[] | undefined;
      try {
        ({ configured } = await readEnabledNames(options));
      } catch {
        // 配置无效不影响安装本身；只给出通用提示。
      }
      // 0.56.1 覆盖层语义：装的插件默认开启；只有显式 enabled:false 才需要再启用。
      const explicitlyOff = configured?.some(
        (entry) => entry.name === named.name && entry.enabled === false,
      );
      return {
        exitCode: 0,
        stdout: [
          ui.ok(`Installed "${named.name}" -> ${destination}`),
          explicitlyOff
            ? 'It is explicitly disabled in plugins: (enabled: false); run "vessel plugin enable" to load it.'
            : 'Restart Vessel to load it (installed plugins load by default).',
        ].join('\n'),
        stderr: '',
      };
    } catch (error) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
      };
    }
  }

  if (command.kind === 'enable' || command.kind === 'disable') {
    if (!PLUGIN_NAME_RE.test(command.name)) {
      return { exitCode: 1, stdout: '', stderr: `Invalid plugin name: ${command.name}` };
    }
    const configPath = options.userConfigPath ?? getUserConfigPath();
    try {
      // R-34 D5（q-r34-missing-faces）：写面三元组落 config-audit 单源
      // （applied:false＋note registry_face_only——登记位写成功 ≠ 已生效）。
      // 审计接缝 best-effort：解析失败不阻断写盘（审计缺失不得打断配置生效）。
      let audit: ReturnType<typeof createConfigChangeAudit> | undefined;
      try {
        const env = options.env ?? process.env;
        const { config } = await loadConfig({
          ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
          ...(options.userConfigPath !== undefined
            ? { userConfigPath: options.userConfigPath }
            : {}),
          env,
        });
        audit = createConfigChangeAudit({
          file: configChangeAuditPath(resolveDataDir(config, env)),
        });
      } catch {
        audit = undefined;
      }
      // 0.56.1 覆盖层语义：只写目标单条，不再物化全量默认集
      // （物化会漂移且静默排除此后新装的插件，见 setPluginEnabled 注释）。
      await setPluginEnabled(command.name, command.kind === 'enable', {
        configPath,
        attribution: { kind: 'cli', confidence: 'authoritative' },
        ...(audit !== undefined ? { audit } : {}),
      });
      const reloaded = await requestGatewayPluginReload(options);
      return {
        exitCode: 0,
        stdout: `${command.kind === 'enable' ? 'Enabled' : 'Disabled'} "${command.name}" in ${configPath}.\n${
          reloaded
            ? 'Running gateway reloaded its plugins.'
            : 'No gateway reload (restart Vessel or rely on the plugin watcher).'
        }`,
        stderr: '',
      };
    } catch (error) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // remove
  if (!PLUGIN_NAME_RE.test(command.name)) {
    return { exitCode: 1, stdout: '', stderr: `Invalid plugin name: ${command.name}` };
  }
  const destination = path.join(userDir, command.name);
  if (!fs.existsSync(destination)) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Plugin "${command.name}" is not installed in ${userDir}`,
    };
  }

  try {
    fs.rmSync(destination, { recursive: true, force: false });
    return {
      exitCode: 0,
      stdout: `Removed "${command.name}" from ${userDir}.\nRestart Vessel to apply.`,
      stderr: '',
    };
  } catch (error) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
    };
  }
}
