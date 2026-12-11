/**
 * 插件加载器 —— 运行时扫描插件目录并动态 import 入口。
 *
 * 扫描顺序（同名插件先出现者胜出）：
 *   1. 仓库内 `plugins/<category>/<name>/`（内置插件，权威）；
 *   2. 项目目录 `./.vessel/plugins/`（扁平 `<name>/` 或 `<category>/<name>/`）；
 *   3. 用户目录 `~/.vessel/plugins/`（同上）；
 *   4. `node_modules/@vessel-agent/*`（仓库根与 cwd；跳过 core/config/tui/serve/permission）。
 *
 * 项目优先于用户：项目级插件覆盖同名用户级插件，仓库内插件覆盖两者。
 *
 * 放一个 `package.json` + 入口（`src/index.ts`，或 package.json 的 exports/main）即注册，
 * 无需改代码、无需构建步骤。默认导出须是 `Plugin`（含 `install()`）。
 *
 * 插件目录在进程启动时扫描一次（结果缓存），安装/移除后需重启进程。
 *
 * 0.43：`package.json.vessel` 清单（`src/plugin-manifest.ts`）把体验插件标记为
 * `mode: 'child'`——它们由宿主在子进程运行，**不得**被 in-process loader import。
 * 清单同时存在于旧 `.vessel/plugins/` 与 legacy `.vessel/mods/` 根下。
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Plugin } from '../../packages/core/src/index';
import { CORE_PLUGINS } from './core-plugins';
import {
  type PluginManifest,
  PluginManifestValidationError,
  validatePluginManifest,
} from './plugin-manifest';

const PLUGINS_DIR = fileURLToPath(new URL('../../plugins', import.meta.url));

/** 非插件 workspace 包：即使出现在 `node_modules/@vessel-agent` 也不注册 */
const NON_PLUGIN_PACKAGES: ReadonlySet<string> = new Set([
  'core',
  'agent',
  'config',
  'tui',
  'serve',
  'permission',
]);

/**
 * 默认导出是**工厂函数**而非 Plugin 实例的插件——它们需要装配层注入运行时依赖，
 * 由 bootstrap 自行构造。
 * `engine-client`（tools-engine P2）：无 install 注册面，工厂即插件面
 * （createEngineClient 由 bootstrap 构造；转发 handler 写回既有定义，不注册自有工具）。
 */
export const FACTORY_PLUGINS: ReadonlySet<string> = new Set([
  'mcp-client',
  'evals',
  'feishu',
  'engine-client',
]);

/**
 * R-34/R-33 共用「运行面核心子集」：**派生量，不是第二份名单**。
 *
 * `CORE_PLUGINS` 是 R-33（q-engine-availability-invariant）落地的核心插件单源
 * （`src/plugin/core-plugins.ts`，谁先落谁定名——R-33 先）。本常量只在**其旁**给出
 * 「core ∩ factory」的交集：这些插件既不受 `plugins[].enabled` 门控（`FACTORY_PLUGINS`
 * 在 `plugin-selection` 恒被排除、bootstrap 无条件构造），又没有 R-33 交付前的
 * 装配/传输态读数 ⇒ R-34 D3 只能 `applied:false` + `apply_verify_failed`（禁读登记位/
 * 显示位）。加成员必须回 `CORE_PLUGINS` / `FACTORY_PLUGINS` 单源，**禁在此另立名单**。
 */
export const CORE_RUNTIME_PLUGINS: ReadonlySet<string> = new Set(
  [...FACTORY_PLUGINS].filter((name) => CORE_PLUGINS.includes(name)),
);

/**
 * 只能显式启用的插件（opt-in）：默认集**不含**它们。现为**空集**——机制保留
 * （scaffold 设计 §6.4 落地后迁为 manifest `defaultEnabled` 声明，Set 作 legacy 兜底）。
 *
 * 0.56.1：`media` 已**转默认加载**（用户裁定「安装的插件默认开启」）。
 * 转默认的依据（与原 refs-pipeline.md §4「避免给所有用户加工具 schema」的顾虑逐条对上；
 * 该文档已不在树内，顾虑仅存注释转述）：
 * - `view` 恒可用（图片入 blob 池，主模型原生视觉）、`read`（文本直读）恒可用，
 *   均零外部后端——schema 成本是一个工具条目，与 web-tools 同量级；
 * - 零 CLI 后端时**优雅 idle**：warn 一次 + 仍注册缩减版工具（action enum 按实测
 *   后端收缩），不崩不刷屏；`describe` 未配置多模态桥时明确报错、不静默降级；
 * - 先例：`web-tools` 0.56 转默认（见下），media 的顾虑（schema 成本）弱于其当时
 *   的顾虑（花钱/外发）。
 * 想关掉：config.yaml 的 `plugins:` 里写 `- name: media` + `enabled: false`。
 */
export const OPT_IN_PLUGINS: ReadonlySet<string> = new Set<string>([
  // 0.56：`web-tools` 已**转默认加载**（任何会话都能用 web_search / web_fetch）。
  // 转默认的依据（与 0.52 当时的顾虑逐条对上）：
  // - `web_fetch` 缺省后端仍是 `local`：免费、每一跳都过 SSRF 与 robots，
  //   `approval: guarded | locked` + `domain_allowlist` 已落地；
  // - 会花钱/会外发内容的后端（deepseek 抓取、计费搜索）只在**显式配置或 key 在位**
  //   时才被选中，且全程过三道闸（每 run 配额 / 日上限 / 熔断）与内容定界；
  // - 缺 key 时工具**依然在**：调用时报 `provider_auth_failed` 并点名要设哪个
  //   环境变量，而不是让模型以为「这个能力不存在」。
  // 想关掉：config.yaml 的 `plugins:` 里写 `- name: web-tools` + `enabled: false`。
]);

/**
 * 由描述符集构造「兼容别名 → 规范名」映射（只含声明了别名的条目）。
 * 选择层用它把 config 里按旧包短名书写的插件名归一到清单 id（规范名），
 * 保证显式 `plugins[]` / 声明式条目与装载名单同一口径。
 */
export function pluginAliasMap(descriptors: readonly PluginDescriptor[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const descriptor of descriptors) {
    for (const alias of descriptor.aliases ?? []) {
      if (!map.has(alias)) map.set(alias, descriptor.name);
    }
  }
  return map;
}

/** 插件来源 */
export type PluginSource = 'repo' | 'user' | 'project' | 'node_modules';

/** 运行模式：能力插件 in-process；体验插件（vessel 清单 + entry + contributes）child */
export type PluginMode = 'in-process' | 'child';

/** child 模式发现优先级（CONTRACT-0.43 §6：project > user > 内置） */
const SOURCE_PRIORITY: Record<PluginSource, number> = {
  project: 3,
  user: 2,
  repo: 1,
  node_modules: 0,
};

/** 扫描根 */
export interface PluginRoot {
  dir: string;
  source: PluginSource;
  /** category = `<category>/<name>`；flat = `<name>`；auto = 两者都试 */
  layout: 'category' | 'flat' | 'auto';
}

/** 加载器选项（测试可注入 roots） */
export interface PluginLoaderOptions {
  repoDir?: string;
  /** 显式扫描根；提供时忽略其它选项 */
  roots?: PluginRoot[];
}

export interface PluginDescriptor {
  /**
   * 规范名，即调用 `load()` 时用的 key：声明了 `vessel` 清单（id）时为清单 id，
   * 否则为包短名（package.json name 去掉 scope）。
   *
   * 为什么以清单 id 为准（金丝雀终验 issue-①）：child 模式一直用 `manifest.id`，
   * 而 in-process 此前只用包短名 —— skills 包名 `@vessel-agent/plugin-skills`、
   * 清单 id / `Plugin.name` / 装配层配置键却都是 `skills`，于是显式
   * `plugins: [{name: skills}]` 匹配不到描述符 → `load_failed`。统一后
   * 「config plugins[].name = 清单 id = Plugin.name = RPC canonical id」一条线。
   */
  name: string;
  /**
   * 兼容别名（additive）：清单 id 与包短名不一致时，包短名进别名表
   * （如 skills 的 `plugin-skills`）。旧配置 / `vessel plugin enable plugin-skills`
   * 物化出的默认集仍按短名书写，选择与装载经别名归一到规范名，不打死存量配置。
   */
  aliases?: readonly string[];
  /** 分类目录名（仓库内）或来源标签（用户/项目/node_modules） */
  category: string;
  version: string;
  description?: string;
  /** 模块入口的绝对路径（child 模式为 `vessel.entry` 解析后的路径） */
  entry: string;
  /** 插件包根目录的绝对路径（child 子进程 cwd / ui.dir 基准） */
  dir: string;
  /** 0.6.1：插件来源 */
  source: PluginSource;
  /** 0.43：in-process = 能力插件；child = 体验插件（由宿主 spawn，不经 loader import） */
  mode: PluginMode;
  /** 0.43：child 模式的 `package.json.vessel` 清单 */
  manifest?: PluginManifest;
  /**
   * 0.51：in-process 模式解析出的清单（只在包声明了清单字段时出现）。
   *
   * 与 `manifest` 分开而不是复用同一个字段：既有消费者把 `manifest` 当「child 清单」
   * 用（`plugin-host-assembly` / `serve` 的 catalog / `plugin list` 的贡献摘要），
   * 给 in-process 描述符塞一个 manifest 会顺手改变那些输出 —— 0.51 期 0 要求行为零变化。
   */
  capabilityManifest?: PluginManifest;
  /** 0.43：in-process 插件覆盖同 id 内置插件时，package.json 的 `vessel.override` */
  override?: boolean;
  /**
   * 航司装配边界（airline S1，设计稿 §2）：清单 `managementOnly: true` 的显式透传。
   * 纯管理插件留航司行政——装配层据此跳过执行 pluginHost 安装
   * （installPluginsIntoHost）；管理面仍经双面桥现链（rpc/events 白名单）暴露。
   * child 与 in-process 两模式同口径（各自清单解析出同一标记）。
   */
  managementOnly?: true;
}

/** 读取目录下的子目录名；目录不存在返回空 */
function readDirs(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return [];
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 从 package.json 解析入口；找不到返回 null */
function resolveEntry(base: string, pkg: Record<string, unknown>): string | null {
  const candidates: string[] = [];
  const exportsField = pkg.exports;
  if (typeof exportsField === 'string') {
    candidates.push(exportsField);
  } else if (isRecord(exportsField)) {
    const dot = exportsField['.'];
    if (typeof dot === 'string') {
      candidates.push(dot);
    } else if (isRecord(dot)) {
      for (const key of ['bun', 'import', 'default', 'require']) {
        const value = dot[key];
        if (typeof value === 'string') candidates.push(value);
      }
    }
  }
  if (typeof pkg.module === 'string') candidates.push(pkg.module);
  if (typeof pkg.main === 'string') candidates.push(pkg.main);
  candidates.push('src/index.ts', 'index.ts');

  for (const candidate of candidates) {
    const resolved = path.resolve(base, candidate);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) return resolved;
  }
  return null;
}

const warnedManifestFailures = new Set<string>();

/** 清单校验失败：告警一次，且不加载代码（fail-closed） */
function warnManifestFailure(base: string, error: PluginManifestValidationError): void {
  const key = `${error.code}:${base}`;
  if (warnedManifestFailures.has(key)) return;
  warnedManifestFailures.add(key);
  console.warn(`[${error.code}] ${base}: ${error.message}`);
}

/**
 * 宿主向插件转发的裸指定符白名单（0.64）。白名单之外的裸导入一律不给转发，
 * 走标准 ESM 解析（找不到就是找不到，不许由宿主悄悄兜底）。
 *
 * 入选标准只有一条：**插件拿到第二个副本会出事**（`instanceof`、单例注册表、事件/枚举
 * 字符串常量、类型守卫），或者插件在 user 作用域下**必然**需要它。当前三项：
 * - `@vessel-agent/core`：枚举/常量/类身份（`HookType`、事件名、`AgentError` 一类）；
 * - `@vessel-agent/agent`：`AgentError` 等运行时类的 `instanceof` 判定；
 * - `@vessel-agent/basic-tools`：路径边界工具（`evaluatePath` / `buildPathBoundary`），
 *   仓内多个插件在运行时直接用，且要跟宿主同一套边界语义。
 *
 * 加新包之前先回答「第二个副本会不会出问题」；会才加。`@vessel-agent/plugin-ui` 不在此列：
 * 它只被 web 产物（浏览器侧打包）使用，不走宿主的 ESM 解析。
 */
export const HOST_SHARED_PACKAGES: readonly string[] = [
  '@vessel-agent/core',
  '@vessel-agent/agent',
  '@vessel-agent/basic-tools',
];

/** 待转发包的宿主侧包根目录（包名 → 绝对路径）；解析过一次就缓存。 */
const hostPackageRoots = new Map<string, string | null>();
/** 已经建好转发缝的插件目录（避免重复 stat） */
const specifierFarmReady = new Set<string>();

/**
 * 解析宿主自己的包根目录：从**本模块**出发解析包的入口，再上溯到最近的 package.json。
 *
 * 「从本模块出发」是关键：插件目录不在宿主的 `node_modules` 上溯链里，但宿主自己在，
 * 所以这里拿到的一定是宿主真正加载的那份；交给插件同一路径 ⇒ 同一模块实例。
 */
function hostPackageRoot(pkgName: string): string | null {
  const cached = hostPackageRoots.get(pkgName);
  if (cached !== undefined) return cached;

  let resolved: string | null = null;
  try {
    resolved = fileURLToPath(import.meta.resolve(pkgName));
  } catch {
    resolved = null;
  }
  if (resolved === null) {
    hostPackageRoots.set(pkgName, null);
    return null;
  }
  let dir = path.dirname(resolved);
  for (let depth = 0; depth < 8; depth += 1) {
    const pkgJson = path.join(dir, 'package.json');
    if (fs.existsSync(pkgJson)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(pkgJson, 'utf-8')) as { name?: unknown };
        if (parsed.name === pkgName) {
          hostPackageRoots.set(pkgName, dir);
          return dir;
        }
      } catch {
        // 继续上溯
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  hostPackageRoots.set(pkgName, null);
  return null;
}

/**
 * 从错误里抠出「找不到的裸指定符」。
 *
 * bun / node 的 `ERR_MODULE_NOT_FOUND` 文案不同，但都带着那个 specifier 的引号形式；
 * 抠不出来就返回 null（调用方按原错误抛出，不做二次包装）。
 */
function missingSpecifierOf(error: unknown): string | null {
  const message = error instanceof Error ? error.message : String(error);
  const match =
    /(?:Cannot find module|Cannot find package|Cannot resolve)[^\n]*?['"]([^'"]+)['"]/.exec(
      message,
    );
  return match?.[1] ?? null;
}

/** `spec` 是否在白名单包（含其子路径，如 `@vessel-agent/core/session`）之内 */
function hostSharedPackageOf(spec: string): string | null {
  for (const pkg of HOST_SHARED_PACKAGES) {
    if (spec === pkg || spec.startsWith(`${pkg}/`)) return pkg;
  }
  return null;
}

/**
 * 在插件目录下建**裸指定符转发缝**：`<pluginDir>/node_modules/<pkg>` → 宿主的包根。
 *
 * 为什么是文件系统软链而不是 loader hook / import map：插件由普通动态 `import()` 加载，
 * 全仓没有 import map、没有 bunfig、没有自定义 loader；而 ESM 解析天生会从发起模块
 * 逐级上溯 `node_modules`。把宿主那份包挂在插件目录的 `node_modules` 下，等于给这个
 * 插件补了一段「上溯链」，**零运行时钩子**，且因为两边 realpath 相同 ⇒ 同一模块实例
 * （`import()` 会解析软链，不会加载第二份）。
 *
 * **必须在第一次 `import()` 之前建**（不能「失败后再补」）：bun 1.3.9 会缓存一次解析
 * 失败，同一进程里重试同一个入口仍然抛 `Cannot find module` —— 实测如此。
 *
 * `source === 'repo'` 时跳过：仓库内插件上溯一定能碰到 `<repo>/node_modules`，不需要、
 * 也不该往源码树里写 `node_modules`。
 */
function ensureSpecifierFarm(descriptor: PluginDescriptor): void {
  if (descriptor.source === 'repo') return;
  if (specifierFarmReady.has(descriptor.dir)) return;
  const farmDir = path.join(descriptor.dir, 'node_modules');
  for (const pkg of HOST_SHARED_PACKAGES) {
    const linkPath = path.join(farmDir, ...pkg.split('/'));
    if (fs.existsSync(linkPath)) continue;
    const target = hostPackageRoot(pkg);
    if (target === null) continue;
    try {
      fs.mkdirSync(path.dirname(linkPath), { recursive: true });
      // Windows 上目录软链要特权，junction 不需要；POSIX 上 'junction' 等价于 'dir'。
      fs.symlinkSync(target, linkPath, 'junction');
    } catch {
      // 插件目录只读等情况下静默放弃：import 会失败，错误文案由 pluginDependencyError 给出。
    }
  }
  specifierFarmReady.add(descriptor.dir);
}

/**
 * 加载插件入口，带**裸指定符解析缝**（0.64）。
 *
 * 两种结果：
 * 1. 正常：直接返回模块空间；
 * 2. 缺包：抛一个**说人话**的错误，点名「插件 X 依赖 Y，宿主未提供」，而不是把
 *    bun 的 `Cannot find module` 原样丢给用户。白名单包会先补转发缝（这就是
 *    「.tgz 插件不自带 core」能跑起来的唯一机制）。
 */
/** cache-busted 入口的唯一序号（`loadFresh` 用；进程级递增，保证每次都是新模块记录）。 */
let freshInstanceSeq = 0;

async function importPluginEntry(descriptor: PluginDescriptor): Promise<unknown> {
  ensureSpecifierFarm(descriptor);
  const href = pathToFileURL(descriptor.entry).href;
  try {
    return await import(href);
  } catch (error) {
    const missing = missingSpecifierOf(error);
    if (missing === null) throw error;
    throw pluginDependencyError(descriptor, missing, error);
  }
}

/** 「插件依赖宿主没提供的东西」——把 bun 的裸错误换成可归因的说明。 */
function pluginDependencyError(descriptor: PluginDescriptor, spec: string, cause: unknown): Error {
  const shared = hostSharedPackageOf(spec);
  const where = `plugin "${descriptor.name}" (${descriptor.source}: ${descriptor.dir})`;
  const detail = cause instanceof Error ? cause.message : String(cause);
  if (shared !== null) {
    const provided = HOST_SHARED_PACKAGES.join(', ');
    return new Error(
      `${where} depends on "${spec}", which the host does not provide. ` +
        `Host-provided (shared single instance): ${provided}. ` +
        `Underlying error: ${detail}`,
      { cause },
    );
  }
  return new Error(
    `${where} depends on "${spec}", which the host does not provide. ` +
      'A .tgz plugin must ship its own runtime dependencies; only ' +
      `${HOST_SHARED_PACKAGES.join(', ')} are forwarded by the host. ` +
      `Underlying error: ${detail}`,
    { cause },
  );
}

/**
 * in-process 包的清单校验（0.51 期 0.5）。
 *
 * 补的是这样一个洞：`readPlugin` 此前只在 `vessel.entry` 非空（child 分支）时调
 * `validatePluginManifest`，于是 in-process 包**没有任何清单校验层** —— `vessel.scope` /
 * `permissions.ports` 这类「声明过才给」的字段在校验层面不存在，声明错了照样装进来。
 *
 * 边界：只写了 `vessel.override` 的包**不校验**。那是 0.43 起的「覆盖内置插件」标记，
 * 不是清单；要求它补全 id / name / version / engines 会把既有的覆盖式插件全部打死，
 * 而 0.51 期 0 的硬约束是加载行为不变。校验范围因此是「声明了清单字段的包」。
 *
 * @returns 解析出的清单；未声明清单字段时 undefined；校验失败时 null（不加载代码）
 */
function readInProcessManifest(
  vessel: Record<string, unknown> | undefined,
  base: string,
  source: PluginSource,
): PluginManifest | null | undefined {
  if (vessel === undefined) return undefined;
  const declaresManifest = Object.keys(vessel).some((key) => key !== 'override');
  if (!declaresManifest) return undefined;
  const result = validatePluginManifest(vessel, {
    baseDir: base,
    // 外部插件（非 repo 源）走 external 口径：HTTP 面只能占自己的 /plugins/<id>/ 命名空间。
    external: source !== 'repo',
    mode: 'in-process',
  });
  if (!result.ok) {
    warnManifestFailure(base, result.error);
    return null;
  }
  return result.manifest;
}

/** 读取单个插件目录；不合格返回 null */
function readPlugin(base: string, category: string, source: PluginSource): PluginDescriptor | null {
  const pkgPath = path.join(base, 'package.json');
  if (!fs.existsSync(pkgPath)) return null;

  let pkg: Record<string, unknown>;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as Record<string, unknown>;
  } catch {
    // 坏的 package.json，跳过
    return null;
  }
  if (!isRecord(pkg)) return null;

  const rawName = typeof pkg.name === 'string' ? pkg.name : '';
  const shortName = rawName.replace(/^@[^/]+\//, '') || path.basename(base);
  if (source === 'node_modules' && NON_PLUGIN_PACKAGES.has(shortName)) return null;

  // 体验插件：vessel.entry + contributes 同时存在时才走 child 模式。
  const vessel = isRecord(pkg.vessel) ? pkg.vessel : undefined;
  const hasChildEntry = typeof vessel?.entry === 'string' && vessel.entry.trim() !== '';
  if (vessel !== undefined && hasChildEntry) {
    if (vessel.contributes !== undefined && !isRecord(vessel.contributes)) {
      warnManifestFailure(
        base,
        new PluginManifestValidationError(
          'plugin_manifest_invalid',
          'contributes must be an object',
        ),
      );
      return null;
    }
    if (isRecord(vessel.contributes)) {
      const result = validatePluginManifest(vessel, {
        baseDir: base,
        // 0.48 M4：外部插件的 HTTP 面只能占用自己的 `/plugins/<id>/` 命名空间。
        external: source !== 'repo',
      });
      if (!result.ok) {
        warnManifestFailure(base, result.error);
        return null;
      }
      const manifest = result.manifest;
      const description =
        manifest.description ?? (typeof pkg.description === 'string' ? pkg.description : undefined);
      return {
        name: manifest.id,
        category,
        version: manifest.version,
        ...(description !== undefined ? { description } : {}),
        entry: path.resolve(base, manifest.entry),
        dir: path.resolve(base),
        source,
        mode: 'child',
        manifest,
        ...(manifest.managementOnly === true ? { managementOnly: true } : {}),
      };
    }
  }

  const entry = resolveEntry(base, pkg);
  if (!entry) return null;
  // 0.51 期 0.5：in-process 包也走清单校验（`null` = 校验失败，fail-closed 不加载代码）。
  const capabilityManifest = readInProcessManifest(vessel, base, source);
  if (capabilityManifest === null) return null;
  const override = vessel?.override === true;
  // 规范名与 child 分支同口径：声明了清单 id 就用 id（skills → 'skills'），
  // 包短名与 id 不一致时进别名表（'plugin-skills'），存量配置按短名仍可装载。
  const manifestId = capabilityManifest?.id;
  return {
    name: manifestId ?? shortName,
    category,
    version: typeof pkg.version === 'string' ? pkg.version : '0.0.0',
    ...(typeof pkg.description === 'string' ? { description: pkg.description } : {}),
    entry,
    dir: path.resolve(base),
    source,
    mode: 'in-process',
    ...(capabilityManifest !== undefined ? { capabilityManifest } : {}),
    ...(manifestId !== undefined && manifestId !== shortName ? { aliases: [shortName] } : {}),
    ...(override ? { override: true } : {}),
    ...(capabilityManifest?.managementOnly === true ? { managementOnly: true } : {}),
  };
}

/** 扫描一个根；支持 category/flat/auto 三种布局 */
function scanRoot(root: PluginRoot): PluginDescriptor[] {
  const out: PluginDescriptor[] = [];
  const top = readDirs(root.dir);

  for (const child of top) {
    const childDir = path.join(root.dir, child);
    const isPlugin = fs.existsSync(path.join(childDir, 'package.json'));

    if (root.layout === 'flat' || (root.layout === 'auto' && isPlugin)) {
      const descriptor = readPlugin(childDir, root.source, root.source);
      if (descriptor) out.push(descriptor);
      continue;
    }

    if (root.layout === 'category' || root.layout === 'auto') {
      for (const nested of readDirs(childDir)) {
        const descriptor = readPlugin(path.join(childDir, nested), child, root.source);
        if (descriptor) out.push(descriptor);
      }
    }
  }

  return out;
}

/** 默认扫描根；同名去重由 `PluginLoader.scan()` 负责 */
export function defaultPluginRoots(repoDir: string = PLUGINS_DIR): PluginRoot[] {
  const repoRoot = path.dirname(repoDir);
  const roots: PluginRoot[] = [
    { dir: repoDir, source: 'repo', layout: 'category' },
    { dir: path.join(process.cwd(), '.vessel', 'plugins'), source: 'project', layout: 'auto' },
    { dir: path.join(os.homedir(), '.vessel', 'plugins'), source: 'user', layout: 'auto' },
    // legacy / optional：旧 mod 目录仍可发现（CONTRACT-0.43 §6）；对外统一叫 plugin。
    { dir: path.join(process.cwd(), '.vessel', 'mods'), source: 'project', layout: 'auto' },
    { dir: path.join(os.homedir(), '.vessel', 'mods'), source: 'user', layout: 'auto' },
    {
      dir: path.join(repoRoot, 'node_modules', '@vessel-agent'),
      source: 'node_modules',
      layout: 'flat',
    },
    {
      dir: path.join(process.cwd(), 'node_modules', '@vessel-agent'),
      source: 'node_modules',
      layout: 'flat',
    },
  ];

  const seen = new Set<string>();
  return roots.filter((root) => {
    const key = path.resolve(root.dir);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * 插件加载器。扫描结果默认缓存（插件目录在进程生命周期内通常不变）；
 * `gateway.reload` 可用 `refresh()` 让下一次 `list()` 重新扫描。
 */
export class PluginLoader {
  private readonly roots: PluginRoot[];
  private cached?: PluginDescriptor[];

  constructor(options: PluginLoaderOptions | string = {}) {
    if (typeof options === 'string') {
      this.roots = [{ dir: options, source: 'repo', layout: 'category' }];
    } else if (options.roots !== undefined) {
      this.roots = options.roots;
    } else {
      this.roots = defaultPluginRoots(options.repoDir);
    }
  }

  /**
   * 丢弃扫描缓存，下一次 `list()` 重新扫描插件目录（0.12 DECISION-023 §2.3）。
   * 只影响目录发现：已安装插件、pluginHost 与正在跑的 run 不受影响。
   */
  refresh(): void {
    this.cached = undefined;
  }

  /**
   * 重新扫描所有发现根并返回新描述符（不重启进程）。
   * 先丢弃缓存，保证不会拿到旧结果；已加载的插件实例不受影响。
   */
  rescan(): PluginDescriptor[] {
    this.refresh();
    return this.list();
  }

  /** 全部插件（含 provider 与工厂式），按名字排序；同名先出现者胜出 */
  list(): PluginDescriptor[] {
    this.cached ??= this.scan();
    return this.cached;
  }

  /** 0.43：child 模式（体验插件）描述符；由宿主 spawn，不经 in-process import */
  getChildMods(): PluginDescriptor[] {
    return this.list().filter((descriptor) => descriptor.mode === 'child');
  }

  /** 0.43：in-process（能力插件）描述符 */
  getInProcessPlugins(): PluginDescriptor[] {
    return this.list().filter((descriptor) => descriptor.mode === 'in-process');
  }

  /** LLM provider 插件名 */
  getProviders(): string[] {
    return this.list()
      .filter(
        (descriptor) => descriptor.mode === 'in-process' && descriptor.category === 'provider',
      )
      .map((descriptor) => descriptor.name);
  }

  /** 可直接 `load()` 的插件名：排除 provider（单独装配）、工厂式与 child 插件 */
  getAvailablePlugins(): string[] {
    return this.list()
      .filter(
        (descriptor) =>
          descriptor.mode === 'in-process' &&
          descriptor.category !== 'provider' &&
          !FACTORY_PLUGINS.has(descriptor.name),
      )
      .map((descriptor) => descriptor.name);
  }

  /** 按规范名或兼容别名查描述符（别名 = 与清单 id 不一致的包短名）。 */
  private findDescriptor(name: string): PluginDescriptor | undefined {
    return this.list().find((d) => d.name === name || d.aliases?.includes(name) === true);
  }

  /**
   * 原样加载插件模块（不要求 default 是 Plugin）。
   * 工厂式插件（如 `@vessel-agent/mcp-client` 的 `createMcpPlugin`）由装配层自行构造。
   * child 插件（体验插件）不得 import；未知插件或 import 失败返回 null。
   */
  async loadModule(name: string): Promise<unknown | null> {
    const descriptor = this.findDescriptor(name);
    if (!descriptor || descriptor.mode === 'child') return null;

    try {
      return await importPluginEntry(descriptor);
    } catch (e) {
      console.warn(`Failed to load plugin module "${name}": ${e instanceof Error ? e.message : e}`);
      return null;
    }
  }

  /**
   * 加载 in-process 插件；未知插件、child 插件、或默认导出不是 Plugin 时返回
   * null / undefined（child 插件返回 undefined，表示「不是 in-process 模块」）。
   */
  async load(name: string): Promise<Plugin | null | undefined> {
    const descriptor = this.findDescriptor(name);
    if (!descriptor) return null;
    if (descriptor.mode === 'child') return undefined;

    try {
      const mod = (await importPluginEntry(descriptor)) as { default?: unknown };
      const plugin = mod.default as Plugin | undefined;
      if (!plugin || typeof plugin.install !== 'function') {
        console.warn(`Plugin "${name}" has no default export with install(). Skipping.`);
        return null;
      }
      return plugin;
    } catch (e) {
      console.warn(`Failed to load plugin "${name}": ${e instanceof Error ? e.message : e}`);
      return null;
    }
  }

  /**
   * 加载一个**全新**插件实例（q-plugin-lifecycle §6.3，cache-busted import）。
   *
   * 热应用的旁路装配用它拿新模块实例，而不是 `load()` 的进程级单例：旁路 re-install
   * 单例会把 watcher / store 等内部状态再建一份却不 dispose 旧的（R-C 泄漏），还会触碰
   * 真实宿主共享的那份实例。给入口 URL 追加唯一 query → ESM 视为新模块重新求值，
   * `export default createXPlugin()` 产出新实例；而插件对宿主包 / 自身相对文件的 import
   * 仍解析到共享模块（query 只挂在入口），共享态（如 pii vault）不被复制。
   *
   * 与 `load()` 同口径：未知 / child / 无 install 默认导出返回 null/undefined。
   */
  async loadFresh(name: string): Promise<Plugin | null | undefined> {
    const descriptor = this.findDescriptor(name);
    if (!descriptor) return null;
    if (descriptor.mode === 'child') return undefined;
    try {
      ensureSpecifierFarm(descriptor);
      freshInstanceSeq += 1;
      const href = `${pathToFileURL(descriptor.entry).href}?vessel_fresh=${freshInstanceSeq}`;
      const mod = (await import(href)) as { default?: unknown };
      const plugin = mod.default as Plugin | undefined;
      if (!plugin || typeof plugin.install !== 'function') {
        console.warn(`Plugin "${name}" has no default export with install(). Skipping.`);
        return null;
      }
      return plugin;
    } catch (e) {
      console.warn(`Failed to load plugin "${name}": ${e instanceof Error ? e.message : e}`);
      return null;
    }
  }

  private scan(): PluginDescriptor[] {
    const byName = new Map<string, PluginDescriptor>();
    const inProcessCandidates = new Map<string, PluginDescriptor[]>();
    const childCandidates = new Map<string, PluginDescriptor[]>();

    const collect = (
      target: Map<string, PluginDescriptor[]>,
      descriptor: PluginDescriptor,
    ): void => {
      const list = target.get(descriptor.name) ?? [];
      list.push(descriptor);
      target.set(descriptor.name, list);
    };

    for (const root of this.roots) {
      for (const descriptor of scanRoot(root)) {
        collect(descriptor.mode === 'child' ? childCandidates : inProcessCandidates, descriptor);
      }
    }

    // 两种模式统一优先级（CONTRACT-0.43 §6）：project > user > 内置 > node_modules。
    // 同 id 高优先级胜出；覆盖内置插件必须在 package.json 声明 `vessel.override: true`。
    for (const [id, candidates] of inProcessCandidates) {
      byName.set(id, resolveSourceConflict(id, candidates));
    }

    // 同 id 同时是 in-process 与 child 时保持确定性：保留 in-process 并告警。
    for (const [id, candidates] of childCandidates) {
      const winner = resolveSourceConflict(id, candidates);
      const existing = byName.get(id);
      if (existing !== undefined) {
        console.warn(
          `[plugin_id_conflict] "${id}" is both an in-process plugin (${existing.source}) and a child plugin (${winner.source}); keeping the in-process plugin.`,
        );
        continue;
      }
      byName.set(id, winner);
    }

    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }
}

/** 同 id 冲突：高优先级胜出；覆盖内置插件必须显式 override */
function resolveSourceConflict(id: string, candidates: PluginDescriptor[]): PluginDescriptor {
  const sorted = [...candidates].sort(
    (a, b) => (SOURCE_PRIORITY[b.source] ?? 0) - (SOURCE_PRIORITY[a.source] ?? 0),
  );
  const first = sorted[0];
  if (first === undefined) throw new Error(`no candidates for plugin "${id}"`);
  let winner = first;
  const builtin = sorted.find((descriptor) => descriptor.source === 'repo');
  const overrides = winner.manifest?.override === true || winner.override === true;
  if (builtin !== undefined && winner.source !== 'repo' && !overrides) {
    console.warn(
      `[plugin_id_conflict] plugin "${id}" from ${winner.source} overrides a built-in without "vessel.override": true; keeping the built-in.`,
    );
    winner = builtin;
  } else if (sorted.length > 1) {
    const shadowed = sorted
      .filter((descriptor) => descriptor !== winner)
      .map((descriptor) => descriptor.source)
      .join(', ');
    console.warn(`[plugin_id_conflict] plugin "${id}" from ${winner.source} shadows ${shadowed}.`);
  }
  return winner;
}
