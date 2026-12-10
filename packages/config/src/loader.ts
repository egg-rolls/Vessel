/**
 * Vessel 配置加载器
 * @module @vessel-agent/config
 *
 * YAML 文件使用用户友好的 snake_case（api_key, base_url），TS 代码使用 camelCase（ADR-019）。
 * 加载器自动将 YAML 的 snake_case 键递归映射为 camelCase。
 *
 * 0.5 优先级（DECISION-010 §2.4 / §11.4）：
 * CLI > VESSEL_* env > project > user > default
 *
 * q-config-priority（用户裁定#3，**仅 dataDir**）：显式 `--user-config`
 * （`options.userConfigPath` 或 `VESSEL_USER_CONFIG`）且用户层写了 `data_dir` 时，
 * 责任链变为 CLI > 显式 user config.data_dir > env > project > default ——
 * 继承的 `VESSEL_DATA_DIR` 不得压过显式舰队配置。非显式（缺省加载）保持旧链
 * （生产 bootstrap 设 env 的场景零回归）。`VESSEL_DATA_DIR_CLI=1` 是内部 env 契约
 * （`--data-dir` 镜像 / supervisor/registry 注入伴生）：带标记的 `VESSEL_DATA_DIR`
 * 是 CLI 级显式覆盖，移入 CLI 层应用（仍最高优先）。其它键一律维持 env > config。
 *
 * 0.49 T4：tenant 块 / overlay / 单 id 输入已删除；解析结果 `tenantId` 是内部
 * 单公司常量（C0），不再是用户可配置维度。
 */

import { stat } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { DEFAULT_CONFIG, DEFAULT_TENANT_ID, defaultModelForProvider } from './defaults.js';
import { type EnvFileLoadInfo, loadEnvFiles } from './env-file.js';
import {
  hasLegacyModelsBlock,
  hasModelEntryAliases,
  migrateUserConfigModels,
} from './model-migration.js';
import { resolveEnvRefsInLayer } from './secrets.js';
import type {
  ConfigLayers,
  ConfigLoadOptions,
  ConfigSource,
  ConfigSources,
  ConfigValidationError,
  ConfigValidationResult,
  ConfigValidationWarning,
  ProviderConfig,
  UserConfig,
  VesselConfig,
} from './types.js';
import { deepMerge } from './utils.js';
import { findExplicitSecretPaths, validateConfig } from './validator.js';

type EnvMap = Record<string, string | undefined>;

/**
 * q-config-priority（用户裁定#3）：内部 env 契约 —— 值为 `'1'` 时表示伴生的
 * `VESSEL_DATA_DIR` 是 **CLI 级显式覆盖**（`cli.ts` 的 `--data-dir` 镜像、
 * supervisor/registry 的 `data_dir` 注入），不是沿启动链继承的环境变量。
 * loader 据此把它移入 CLI 层（最高优先），不被「显式 config > env」压过。
 * 设置方：`src/cli.ts`、`src/gateway/node-supervisor.ts`、
 * `src/cli/commands/gateway/gateway-command.ts`、`gateway-nodes-command.ts`。
 */
export const DATA_DIR_CLI_MARKER_ENV = 'VESSEL_DATA_DIR_CLI';

/** 非空白字符串（与 data-paths.nonEmpty 同口径）。 */
function nonEmptyStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/** 配置加载结果（0.5：sources / paths / tenantId；0.49 T4 删除 tenantOverlayKeys） */
export interface ConfigLoadResult {
  config: VesselConfig;
  validation: ConfigValidationResult;
  /** 叶子键（camelCase 点路径）→ 来源 */
  sources: ConfigSources;
  paths: { user: string; project: string };
  /** 内部单公司 id（C0：供路径段 / principal 使用，不是用户可配置维度） */
  tenantId: string;
  /**
   * `env_file` 的加载结果（**只有键名与计数，绝不含值**）。
   * 用于启动诊断：从哪个文件加载了几个键、哪些键因为真实 env 已存在而被保留。
   */
  envFiles?: EnvFileLoadInfo[];
  /**
   * q-ax-config（additive）：`options.captureLayers === true` 时附带各层贡献的
   * 键值快照（_env 已解析），供 `config explain` 逐层溯源。缺省不出现。
   */
  layers?: ConfigLayers;
}

/** 类型守卫：判断值是否为纯对象（非 null、非数组） */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function joinPath(prefix: string, key: string): string {
  return prefix === '' ? key : `${prefix}.${key}`;
}

/**
 * snake→camel 映射选项。
 * `preserveKey` 返回 true 时保留原键（用于用户自定义 map 键，如 mcp_servers 的
 * server 名、env/headers 的变量名）。
 */
export interface SnakeToCamelOptions {
  /** @param path 从根到当前对象的路径（已按 camelCase 转换） */
  preserveKey?: (path: string[], key: string) => boolean;
}

/**
 * 将对象的所有键从 snake_case 递归转为 camelCase。
 * 用于加载 YAML 配置后、合并前调用。
 */
export function snakeToCamel<T = unknown>(obj: unknown, options?: SnakeToCamelOptions): T;
export function snakeToCamel(obj: unknown, options?: SnakeToCamelOptions): unknown {
  return convertKeys(obj, [], options);
}

function convertKeys(
  obj: unknown,
  path: string[],
  options: SnakeToCamelOptions | undefined,
): unknown {
  if (Array.isArray(obj)) return obj.map((item) => convertKeys(item, path, options));
  if (!isRecord(obj)) return obj;
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    const camelKey =
      options?.preserveKey?.(path, key) === true
        ? key
        : key.replace(/_([a-z])/g, (_: string, c: string) => c.toUpperCase());
    result[camelKey] = convertKeys(value, [...path, camelKey], options);
  }
  return result;
}

/**
 * 需要原样保留键名的 map 路径（0.5）：
 * - mcpServers 第一层：server 名
 * - mcpServers.<name>.env / .headers：环境变量 / HTTP 头名
 * - node.tokens：token 原文
 * - pricing.models：模型名（常含 `/`、`.`，不能按 snake_case 改写）
 * - observability.log.modules：事件名前缀（`bash_job` 这类下划线是名字的一部分）
 * - models.vendors / models.aliases：旧块 map 键（**仅迁移机器读旧 yaml 时用**，§7；
 *   注册面已删除 vendors/aliases）
 * - models.vendors.<id>.models：wire model id（可含 `/`、`.`、`_`，同 pricing.models；迁移读用）
 * - models.credentials / models.entries：凭证 id / 条目键（两面重构 §3/§4，原样保留）
 * - models.entries.<id>.param.extra 子树：自由请求参数 map 键（原样保留）；
 *   .info 已知键走 snake→camel，未知键读容忍原样保留（§10.3）
 * - plugins[].config 子树（含嵌套）：插件 settings 键 = manifest settings 字段名
 *   （snake_case，如 thinking-intensity 的 default_level / budget_high），同属
 *   用户自定义 map 键。注意 convertKeys 数组递归不追加索引，故 plugins[] 元素内
 *   的 path 形如 ['plugins', 'config', …]（path[1] 即 'config'，无索引段）。
 */
export function preserveConfigMapKeys(path: string[], key: string): boolean {
  if (path[0] === 'mcpServers') {
    if (path.length === 1) return true;
    return path.length === 3 && (path[2] === 'env' || path[2] === 'headers');
  }
  if (path[0] === 'plugins' && path.length >= 2 && path[1] === 'config') return true;
  if (path[0] === 'node' && path.length === 2 && path[1] === 'tokens') return true;
  if (path[0] === 'pricing' && path.length === 2 && path[1] === 'models') return true;
  if (path[0] === 'models') {
    if (
      path.length === 2 &&
      (path[1] === 'vendors' ||
        path[1] === 'aliases' ||
        path[1] === 'credentials' ||
        path[1] === 'entries')
    ) {
      return true;
    }
    if (path.length === 4 && path[1] === 'vendors' && path[3] === 'models') return true;
    // 两面重构：entries.<id>.param.extra 子树 map 键原样保留（自由请求参数）。
    if (path.length >= 5 && path[1] === 'entries' && path[3] === 'param' && path[4] === 'extra') {
      return true;
    }
    // entries.<id>.info：已知键走 snake→camel（display_name/context_window/max_output_tokens），
    // 未知键读容忍原样保留（§10.3）；更深层（capabilities 内未知键等）一律保留。
    if (path.length >= 4 && path[1] === 'entries' && path[3] === 'info') {
      if (path.length > 4) return true;
      return key !== 'display_name' && key !== 'context_window' && key !== 'max_output_tokens';
    }
  }
  if (
    path[0] === 'observability' &&
    path.length === 3 &&
    path[1] === 'log' &&
    path[2] === 'modules'
  ) {
    return true;
  }
  return false;
}

/**
 * 兼容导出：mcpServers map 键保留（保留 0.4 的公开 API）。
 * 新代码请用 `preserveConfigMapKeys`。
 */
export function preserveMcpMapKeys(path: string[], key: string): boolean {
  if (path[0] === 'mcpServers') return preserveConfigMapKeys(path, key);
  return false;
}

/**
 * 获取用户配置目录
 * - Windows: %USERPROFILE%/.vessel/
 * - macOS/Linux: ~/.vessel/
 */
export function getUserConfigDir(): string {
  return path.join(os.homedir(), '.vessel');
}

/**
 * 获取用户配置文件路径
 */
/**
 * 用户配置路径（`~/.vessel/config.yaml`）。
 *
 * `VESSEL_USER_CONFIG` 可以整体替换它 —— 这是给**隔离运行**用的（同一台机器上跑
 * 第二套环境、或端到端验证「用户什么都没配」）。`vessel --user-config <path>`
 * 就是把参数落到这个环境变量上，从而对所有命令、以及它们 spawn 的子进程
 * （daemon / node / hub）一致生效。
 *
 * 注意：显式指定时**必须存在**，`loadConfig` 会对「显式给了但读不到」直接报错
 * —— 否则会出现「以为验的是空配置，其实还是读了真配置」这种假绿。
 */
export function getUserConfigPath(): string {
  const override = (process.env.VESSEL_USER_CONFIG ?? '').trim();
  if (override !== '') return path.resolve(override);
  return path.join(getUserConfigDir(), 'config.yaml');
}

/**
 * engine 池根目录（**隔离 seam 在取值处生效**；q-pool-sweep-isolation-breach）。
 *
 * 派生序：
 * 1. `VESSEL_USER_CONFIG` 显式（trim 非空）⇒ 该**配置文件所在目录**
 *    （`path.dirname(path.resolve(override))`）—— 与 `getUserConfigPath()` 同缝同源：
 *    同一个 env、同一个 `path.resolve` 口径，`--user-config` 隔离的实例于是有自己的池根；
 * 2. 否则 ⇒ `getUserConfigDir()`（生产机器根，**逐字旧行为**）。
 *
 * 为什么不是直接改 `getUserConfigDir()`：那个函数的语义是「生产机器根」，其余消费面
 * （data-paths 守卫 / config-backup 的 production|isolated 判定 / data-dir-config-guard /
 * doc-subscription 迁移 / config init 默认 target）依赖它 —— 全局改会连带移动那些根，
 * 非 additive。
 *
 * 为什么不用 `resolveIsolatedConfigRoot()`（data-paths）：它多一条「`VESSEL_DATA_DIR`
 * 树外 ⇒ dataDir」分支 —— 而 `VESSEL_DATA_DIR` 在**正常路径**下恒被设置（data 根与配置根
 * 本就分离），照搬会把生产缺省池目录挪走（非零回归）。本函数只认隔离显式指定的配置根。
 *
 * 真实事故（2026-12-10 12:49Z）：隔离 scratch gateway start 的池清扫读生产
 * `~/.vessel/engine-pool`，按共享 routing manifest 判「上一纪元 owned」terminate 2 个
 * 生产在活 pool engine。四处池目录派生（gateway poolDir / gateway sweepPoolDir /
 * bootstrap node mode=pool / stop poolDirFor）一律改经本函数。
 *
 * @param env 缺省 `process.env`（daemon / node / hub 子进程继承同一 seam；单测可注入）
 */
export function getEnginePoolRoot(env: Record<string, string | undefined> = process.env): string {
  const override = (env.VESSEL_USER_CONFIG ?? '').trim();
  if (override !== '') return path.dirname(path.resolve(override));
  return getUserConfigDir();
}

/**
 * 从 YAML 文件加载并解析配置，做 snake→camel 映射。
 * 文件不存在（ENOENT）、空文档（0 字节/纯空白/仅注释）或根节点不是对象时返回 fallback；
 * 其它读取/解析错误向上抛出（DECISION-020 §R1.3：不得静默回落默认配置）。
 */
async function loadYamlConfig<T>(filePath: string, fallback: T): Promise<T> {
  let content: string;
  try {
    content = await Bun.file(filePath).text();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    throw error;
  }

  const parsed: unknown = parseYaml(content);
  // parseYaml('') / 纯空白 → null；标量/数组不是合法配置根节点。
  if (parsed === null || parsed === undefined || !isRecord(parsed)) {
    return fallback;
  }
  return snakeToCamel<T>(parsed, { preserveKey: preserveConfigMapKeys });
}

/** 把 YAML / IO 错误转成带文件路径（与行号）的校验错误。 */
function configFileError(filePath: string, error: unknown): ConfigValidationError {
  const message = error instanceof Error ? error.message : String(error);
  // yaml 的 YAMLParseError.message 首行形如
  // `Map keys must be unique at line 2, column 1:`，已包含位置。
  const firstLine = message.split('\n', 1)[0] ?? 'Unknown parse error';
  return { path: filePath, message: `YAML parse error: ${firstLine}` };
}

/** 文件是否存在（只判存在，不读内容；ENOENT → false）。 */
async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

/** 读取原始顶层对象；只有 ENOENT 当缺省，其它读取/解析错误记入 validation。 */
async function loadRawConfig(
  filePath: string,
): Promise<{ raw: Record<string, unknown>; error?: ConfigValidationError }> {
  try {
    return { raw: await loadYamlConfig<Record<string, unknown>>(filePath, {}) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { raw: {} };
    return { raw: {}, error: configFileError(filePath, error) };
  }
}

/**
 * 从项目配置文件（如 ./vessel.yaml）加载配置。
 * @param filePath 配置文件路径
 * @returns 配置对象，文件不存在时返回 {}
 */
export async function loadConfigFromFile(filePath: string): Promise<VesselConfig> {
  return loadYamlConfig<VesselConfig>(filePath, {} as VesselConfig);
}

/**
 * 从用户配置目录加载 API Key 和 provider 偏好
 * (~/.vessel/config.yaml)。解析失败时静默降级为 {}。
 */
export async function loadUserConfig(userConfigPath?: string): Promise<UserConfig> {
  const filePath = userConfigPath ?? getUserConfigPath();

  try {
    return await loadYamlConfig<UserConfig>(filePath, {} as UserConfig);
  } catch {
    return {};
  }
}

/**
 * 从环境变量加载配置
 * @param prefix 环境变量前缀
 * @param env 环境变量来源（缺省 process.env）
 * @returns 配置对象
 */
export function loadConfigFromEnv(
  prefix = 'VESSEL_',
  env: EnvMap = process.env,
): Partial<VesselConfig> {
  const config: Partial<VesselConfig> = {};

  // API Key
  const apiKey = getEnvVar(env, `${prefix}API_KEY`);
  if (apiKey) {
    config.apiKey = apiKey;
  }

  // Provider
  const providerName = getEnvVar(env, `${prefix}PROVIDER`);
  const providerModel = getEnvVar(env, `${prefix}MODEL`);
  const providerBaseUrl = getEnvVar(env, `${prefix}BASE_URL`);
  const providerApiKey = getEnvVar(env, `${prefix}PROVIDER_API_KEY`);

  // PROVIDER_API_KEY 只配置了 provider 级 Key 时，同时回填顶层 apiKey——
  // bootstrap 只从顶层读 Key，否则这个变量会被静默忽略。
  if (providerApiKey && !config.apiKey) {
    config.apiKey = providerApiKey;
  }

  // A3：`name` 只在显式 VESSEL_PROVIDER 时写入。这里返回的是 env 层，
  // 后续与 project/user/default 深合并；若为其它字段凭空补 `openai`，
  // 会把项目配置里的 provider.name（如 anthropic）覆盖掉。
  const hasProviderFields =
    Boolean(providerName) ||
    Boolean(providerModel) ||
    Boolean(providerBaseUrl) ||
    Boolean(providerApiKey);
  const envProvider: Partial<ProviderConfig> = {};
  if (providerName) envProvider.name = providerName;
  if (providerModel) envProvider.model = providerModel;
  if (providerBaseUrl) envProvider.baseUrl = providerBaseUrl;
  // 兼容 0.x：provider 级 Key 之外的顶层 VESSEL_API_KEY 也回填到 provider。
  const providerEnvApiKey = providerApiKey ?? apiKey;
  if (hasProviderFields && providerEnvApiKey) envProvider.apiKey = providerEnvApiKey;

  // Temperature
  const temperature = getEnvVar(env, `${prefix}TEMPERATURE`);
  if (temperature) {
    const temp = Number.parseFloat(temperature);
    if (!Number.isNaN(temp)) envProvider.temperature = temp;
  }

  // Max tokens
  const maxTokens = getEnvVar(env, `${prefix}MAX_TOKENS`);
  if (maxTokens) {
    const tokens = Number.parseInt(maxTokens, 10);
    if (!Number.isNaN(tokens)) envProvider.maxTokens = tokens;
  }

  if (Object.keys(envProvider).length > 0) {
    config.provider = envProvider as ProviderConfig;
  }

  // 飞书凭据（0.4）：env 优先于配置文件；空串视为未设置，不覆盖文件值。
  const feishuAppId = getEnvVar(env, `${prefix}FEISHU_APP_ID`);
  const feishuAppSecret = getEnvVar(env, `${prefix}FEISHU_APP_SECRET`);
  if (feishuAppId || feishuAppSecret) {
    config.feishu = {
      ...(feishuAppId ? { appId: feishuAppId } : {}),
      ...(feishuAppSecret ? { appSecret: feishuAppSecret } : {}),
    };
  }

  // 0.6.1：session backend（file / sqlite / memory）。非法值留给 validator 报错。
  const sessionBackend = getEnvVar(env, `${prefix}SESSION_BACKEND`);
  if (sessionBackend !== undefined && sessionBackend.trim() !== '') {
    config.session = {
      ...(config.session ?? {}),
      backend: sessionBackend.trim() as NonNullable<VesselConfig['session']>['backend'],
    };
  }

  // 0.6.1：插件启停（逗号分隔的插件名；整体替换 YAML 列表，符合 env > config）。
  const pluginsRaw = getEnvVar(env, `${prefix}PLUGINS`);
  if (pluginsRaw !== undefined && pluginsRaw.trim() !== '') {
    config.plugins = pluginsRaw
      .split(',')
      .map((name) => name.trim())
      .filter((name) => name !== '')
      .map((name) => ({ name, enabled: true }));
  }

  // 0.5：全局数据根。VESSEL_TENANT 不写入 config，只参与 tenant 解析。
  const dataDir = getEnvVar(env, `${prefix}DATA_DIR`);
  if (dataDir) {
    config.dataDir = dataDir;
  }

  // 0.6：connect 客户端 token / CA。CLI 层由 `cliOverrides` 覆盖；
  // `VESSEL_GATEWAY_TOKEN` 作为 token 的最后 env 回退（与 0.6 行为一致）。
  const connectToken = getEnvVar(env, `${prefix}CONNECT_TOKEN`);
  const gatewayToken = getEnvVar(env, `${prefix}GATEWAY_TOKEN`);
  const connectCa = getEnvVar(env, `${prefix}CONNECT_CA`);
  if (connectToken || gatewayToken || connectCa) {
    config.connect = {
      ...(connectToken ? { token: connectToken } : gatewayToken ? { token: gatewayToken } : {}),
      ...(connectCa ? { caFile: connectCa } : {}),
    };
  }

  return config;
}

/**
 * 合并配置（深度合并）
 * @param base 基础配置
 * @param override 覆盖配置
 * @returns 合并后的配置
 */
export function mergeConfig(base: VesselConfig, override: Partial<VesselConfig>): VesselConfig {
  return deepMerge(
    base as Record<string, unknown>,
    override as Record<string, unknown>,
  ) as VesselConfig;
}

/** 删除某个叶子/子树的所有来源记录（对象被整体替换时） */
function removeSourcePrefix(sources: ConfigSources, prefix: string): void {
  for (const key of Object.keys(sources)) {
    if (key === prefix || key.startsWith(`${prefix}.`)) delete sources[key];
  }
}

/**
 * 应用一层配置并记录叶子来源。
 * - 对象递归；数组/标量整体替换（与 deepMerge 一致）；
 * - undefined 不覆盖；对象本身不出现在 sources；
 * - 就地修改 base 并返回。
 */
export function applyLayerWithSources(
  base: VesselConfig,
  layer: Partial<VesselConfig>,
  source: ConfigSource,
  sources: ConfigSources,
  prefix = '',
): VesselConfig {
  applyLayerRecord(
    base as Record<string, unknown>,
    layer as Record<string, unknown>,
    source,
    sources,
    prefix,
  );
  return base;
}

function applyLayerRecord(
  target: Record<string, unknown>,
  layer: Record<string, unknown>,
  source: ConfigSource,
  sources: ConfigSources,
  prefix: string,
): void {
  for (const [key, value] of Object.entries(layer)) {
    if (value === undefined) continue;
    const fullPath = joinPath(prefix, key);
    const current = target[key];

    if (isRecord(value)) {
      if (isRecord(current)) {
        applyLayerRecord(current, value, source, sources, fullPath);
      } else {
        const created: Record<string, unknown> = {};
        target[key] = created;
        applyLayerRecord(created, value, source, sources, fullPath);
      }
      continue;
    }

    if (isRecord(current)) removeSourcePrefix(sources, fullPath);
    target[key] = structuredClone(value);
    sources[fullPath] = source;
  }
}

/** camelCase 键 → YAML snake_case。**只用于文案**（解析从不依赖它）。 */
function yamlKeyOf(camel: string): string {
  return camel.replace(/[A-Z]/g, (char) => `_${char.toLowerCase()}`);
}

/**
 * 0.55：**`serve:` 段已移除** —— 读到就报错，绝不静默生效、也绝不静默丢弃。
 *
 * 为什么是错误而不是警告：`serve:` 是 0.3 时代这个块的旧名（`vessel serve` 命令 0.49
 * 就不存在了），0.55 起用户层唯一的块名是 `node:`。留着「照旧生效 + 一条警告」等于让同一
 * 份字段有两个名字，而两条读法迟早会在某处漂开（`doctor` 看一个、启动看另一个）。
 *
 * 三条硬约束：
 * 1. **失败，不是降级**：本函数把 `serve:` 整块从这一层**摘掉**（不让任何一条键生效），
 *    同时返回一条 error —— 调用方把它并进 validation，启动直接结束；
 * 2. **文案必须可照做**：逐键列出 `serve.<x> -> node.<x>`（snake_case，就是用户 YAML 里
 *    写的那几个字），用户复制改名即可，不必来查文档；不回显任何 token 值（`serve.tokens`
 *    的键就是 token 本身，所以**只列键名，不列内容**）；
 * 3. **判据只在层上**：用户层 / 项目层各自判各自的那一份，报错文案带层名 —— 两层可能
 *    都写了，用户需要知道去改哪个文件。
 *
 * @param layer snake→camel 之后的层（`serve` / `node` 都是块名，转换不影响它们）
 * @param label 人类可读的来源名（"user config" / "project config"），进文案。
 */
function rejectServeBlock(
  layer: Record<string, unknown>,
  label: string,
): { layer: Record<string, unknown>; error?: ConfigValidationError } {
  if (layer.serve === undefined) return { layer };
  const block = isRecord(layer.serve) ? (layer.serve as Record<string, unknown>) : undefined;
  const keys = block === undefined ? [] : Object.keys(block);
  const renames =
    keys.length === 0
      ? 'serve -> node'
      : keys.map((key) => `serve.${yamlKeyOf(key)} -> node.${yamlKeyOf(key)}`).join(', ');
  const { serve: _dropped, ...rest } = layer;
  return {
    layer: rest,
    error: {
      path: 'serve',
      message:
        `The "serve:" block in the ${label} was removed in 0.55 (the block is called "node:" ` +
        'now, and there has been no "vessel serve" command since 0.49). This is an error, not ' +
        'a warning: nothing from this block was applied. ' +
        `Fix: in that file rename each key, values unchanged — ${renames}. ` +
        'The keys and their meaning are identical (hostname / port / allow_remote / tls / ' +
        'token / token_env / tokens / allowed_origins / plugin_http / proxy_secret_env), so ' +
        'this is a pure rename of the block label.',
    },
  };
}

/** 用户配置中出现的 legacy provider 键（snake_case 名称，用于 warning）。 */
function legacyProviderKeys(user: Record<string, unknown>): string[] {
  const keys: string[] = [];
  const has = (key: string): boolean => Object.hasOwn(user, key);
  if (has('defaultProvider')) keys.push('default_provider');
  if (has('defaultModel')) keys.push('default_model');
  if (has('providers')) keys.push('providers');
  return keys;
}

/**
 * 0.4 legacy 用户键 → VesselConfig 层。
 * 白名单：default_provider / default_model / providers（camelCase 等价）。
 */
function legacyUserLayer(user: Record<string, unknown>): Partial<VesselConfig> {
  const layer: Partial<VesselConfig> = {};

  if (typeof user.apiKey === 'string' && user.apiKey !== '') {
    layer.apiKey = user.apiKey;
  }

  const providers = isRecord(user.providers) ? user.providers : undefined;
  const defaultProvider =
    typeof user.defaultProvider === 'string' ? user.defaultProvider : undefined;
  const providerName = defaultProvider ?? (providers ? Object.keys(providers)[0] : undefined);

  if (providerName !== undefined && providers && isRecord(providers[providerName])) {
    const provider = providers[providerName] as Record<string, unknown>;
    const model =
      (typeof user.defaultModel === 'string' ? user.defaultModel : undefined) ??
      (typeof provider.model === 'string' ? provider.model : undefined);
    layer.provider = {
      name: defaultProvider ?? providerName,
      ...(typeof provider.apiKey === 'string' ? { apiKey: provider.apiKey } : {}),
      ...(typeof provider.baseUrl === 'string' ? { baseUrl: provider.baseUrl } : {}),
      ...(model !== undefined ? { model } : {}),
    };
  } else if (defaultProvider !== undefined) {
    layer.provider = { name: defaultProvider };
  }

  return layer;
}

/** 去掉 legacy-only 键，剩余的完整 VesselConfig 键作为 user 层 */
function fullUserLayer(user: Record<string, unknown>): Record<string, unknown> {
  const layer: Record<string, unknown> = { ...user };
  delete layer.defaultProvider;
  delete layer.defaultModel;
  delete layer.providers;
  return layer;
}

/** 项目层显式密钥 → error（A-3 §10.6；消息不带值） */
function projectSecretErrors(layer: Record<string, unknown>): ConfigValidationError[] {
  return findExplicitSecretPaths(layer).map((path) => ({
    path,
    message: 'Project config must not contain secrets; use the _env form instead',
  }));
}

/**
 * 0.56：加载 `env_file`（配置里只写路径，值留在文件里）。
 *
 * 时机：**在 env 层之前**——否则从 env 读的键（`VESSEL_*`、插件自身的 key）拿不到文件里的值。
 * 优先级：**真实环境变量 > 文件**（文件只填空缺，显式 `export` 仍然赢）。
 * 显式配置的路径读不到 ⇒ error，不静默跳过（"以为加载了其实没有" 的排查成本太高）。
 */
async function applyEnvFiles(
  configured: string | string[] | undefined,
  env: EnvMap,
): Promise<{
  files: EnvFileLoadInfo[];
  errors: ConfigValidationError[];
  warnings: ConfigValidationWarning[];
}> {
  if (configured === undefined) return { files: [], errors: [], warnings: [] };
  const result = await loadEnvFiles(configured, { target: env });
  const warnings: ConfigValidationWarning[] = [];
  for (const file of result.files) {
    for (const issue of file.issues) {
      // 只带文件名/行号/键名，不带值
      warnings.push({
        path: 'envFile',
        message: `${path.basename(file.path)} line ${issue.line}: ${issue.message} (ignored)`,
      });
    }
  }
  return {
    files: result.files,
    errors: result.errors.map((error) => ({ path: 'envFile', message: error.message })),
    warnings,
  };
}

/**
 * 加载配置（综合加载）
 * 优先级：CLI flag > env (VESSEL_*) > vessel.yaml > ~/.vessel/config.yaml > 安全默认
 * @param options 加载选项
 * @returns 配置对象、校验结果、来源与内部单公司 id
 */
export async function loadConfig(options: ConfigLoadOptions = {}): Promise<ConfigLoadResult> {
  const env: EnvMap = options.env ?? process.env;
  const envPrefix = options.envPrefix ?? 'VESSEL_';
  const projectPath = options.configPath ?? 'vessel.yaml';
  // `options.userConfigPath`（程序入口显式给）或 `VESSEL_USER_CONFIG`（CLI
  // `--user-config` 落到这里，好让 spawn 的子进程也一致）：两者都算「显式指定」，
  // 显式指定但文件不存在 → 报错，**绝不**静默回落成空配置（那会读出真配置还以为在验空配置）。
  const explicitUserPath = (() => {
    const fromOption = options.userConfigPath;
    if (fromOption !== undefined && fromOption.trim() !== '') return path.resolve(fromOption);
    const fromEnv = (env.VESSEL_USER_CONFIG ?? '').trim();
    return fromEnv !== '' ? path.resolve(fromEnv) : undefined;
  })();
  const userPath = explicitUserPath ?? getUserConfigPath();

  const sources: ConfigSources = {};
  const preErrors: ConfigValidationError[] = [];
  const preWarnings: ConfigValidationWarning[] = [];

  // q-ax-config：逐层快照（仅 captureLayers 显式开启时记录；不改变合并语义）。
  const layers: ConfigLayers | undefined = options.captureLayers
    ? { default: {}, user: {}, project: {}, env: {}, cli: {} }
    : undefined;
  const captureLayer = (target: keyof ConfigLayers, layer: Partial<VesselConfig>): void => {
    if (layers === undefined) return;
    layers[target] = deepMerge(
      layers[target] as Record<string, unknown>,
      structuredClone(layer) as Record<string, unknown>,
    ) as Partial<VesselConfig>;
  };

  // 1. 默认配置（source=default）
  const config = applyLayerWithSources({} as VesselConfig, DEFAULT_CONFIG, 'default', sources);
  captureLayer('default', DEFAULT_CONFIG);

  // 2. 用户层：legacy 映射 + 完整 config 键（source=user）
  let userFile = await loadRawConfig(userPath);
  if (userFile.error) preErrors.push(userFile.error);
  if (explicitUserPath !== undefined && !(await pathExists(explicitUserPath))) {
    preErrors.push({
      path: 'user_config',
      message:
        `user config ${explicitUserPath} does not exist. ` +
        'It was given explicitly (--user-config or VESSEL_USER_CONFIG), so it must exist; ' +
        'refusing to fall back — an empty/missing explicit file almost always means you are ' +
        'still validating the real config by accident. Create it (an empty file is fine) or ' +
        'drop the flag.',
    });
  }
  let rawUser = userFile.raw;
  // §7 一次性迁移钩子（H7 首载自动）：models.vendors/aliases → credentials+entries；
  // entries[].alias → alias=条目键合并（q-model-alias-key-merge：alias 引用的
  // pins/default 重写为条目键 + alias 字段删）。withConfigLock 内执行（已在锁内则
  // 原地免嵌套）；幂等（无触发面 no-op）；失败 fail-fast（.bak 完好）。迁移序必在
  // validator 拒 alias 之前（首载钩子先于校验）；迁移后重读用户层，后续层叠/校验走新形状。
  if (hasLegacyModelsBlock(rawUser) || hasModelEntryAliases(rawUser)) {
    const report = await migrateUserConfigModels({ configPath: userPath, env });
    if (report !== undefined) {
      preWarnings.push({
        path: 'models',
        message:
          'model registry migrated: vendors/aliases -> credentials + entries; entry alias merged into the entry key (one-shot; ' +
          'report: <dataDir>/model-registry-migration.json; backup: config.yaml.pre-model-registry.bak)',
      });
      userFile = await loadRawConfig(userPath);
      rawUser = userFile.raw;
    }
  }
  // 同层出现新版 `provider:` 时 legacy 键整体忽略（DECISION-020 §R1.4）。
  const hasNewProvider = isRecord(rawUser.provider);
  const legacyKeys = legacyProviderKeys(rawUser);
  if (!hasNewProvider) {
    const legacyLayer = legacyUserLayer(rawUser);
    applyLayerWithSources(config, legacyLayer, 'user', sources);
    captureLayer('user', legacyLayer);
  }
  if (legacyKeys.length > 0) {
    preWarnings.push({
      path: 'provider',
      message: hasNewProvider
        ? `Legacy provider keys (${legacyKeys.join(', ')}) are ignored because "provider:" is configured in the same file.`
        : `Legacy provider keys (${legacyKeys.join(', ')}) are deprecated; migrate to the "provider:" block.`,
    });
  }

  const fullUser = fullUserLayer(rawUser);
  // 0.55：`serve:` 段已移除 —— 读到就报错并摘掉整块（详见 `rejectServeBlock`）。
  const userLayer = rejectServeBlock(fullUser, 'user config');
  if (userLayer.error !== undefined) preErrors.push(userLayer.error);
  const resolvedUser = resolveEnvRefsInLayer(userLayer.layer as Partial<VesselConfig>, env);
  applyLayerWithSources(config, resolvedUser.layer, 'user', sources);
  captureLayer('user', resolvedUser.layer);
  for (const key of Object.keys(resolvedUser.resolved)) sources[key] = 'env';
  preErrors.push(...resolvedUser.errors);

  // 3. 项目层：./vessel.yaml（source=project；_env 按层解析）
  const projectFile = await loadRawConfig(projectPath);
  if (projectFile.error) preErrors.push(projectFile.error);
  const rawProject = projectFile.raw;
  // 项目层旧块不自动迁移（config 写路径只落用户层）：fail-loud + 手动迁移指引。
  if (hasLegacyModelsBlock(rawProject)) {
    preErrors.push({
      path: 'models.vendors',
      message:
        'project-layer models.vendors/aliases are not auto-migrated (config writes go to the user layer); ' +
        'migrate this file manually to models.credentials + models.entries ' +
        '(see docs/dev/design/model-registry-two-face-design.md §7)',
    });
  }
  const projectLayer = rejectServeBlock(rawProject, 'project config');
  if (projectLayer.error !== undefined) preErrors.push(projectLayer.error);
  const resolvedProject = resolveEnvRefsInLayer(projectLayer.layer as Partial<VesselConfig>, env);
  applyLayerWithSources(config, resolvedProject.layer, 'project', sources);
  captureLayer('project', resolvedProject.layer);
  for (const key of Object.keys(resolvedProject.resolved)) sources[key] = 'env';
  preErrors.push(...resolvedProject.errors);
  preErrors.push(...projectSecretErrors(projectLayer.layer));

  // 3.5 `env_file`：密钥文件 → 环境变量（真实 env 优先）。必须早于 env 层（第 5 步），
  //     否则 `VESSEL_*` 与插件 key 都读不到文件里的值。
  const envFiles = await applyEnvFiles(config.envFile, env);
  preErrors.push(...envFiles.errors);
  preWarnings.push(...envFiles.warnings);

  // 4. 单公司 id：T4 删除 tenant 块 / --tenant / VESSEL_TENANT 输入后，
  //    解析结果固定为内部常量（C0），仅供路径段与 principal 使用。
  const tenantId = DEFAULT_TENANT_ID;

  // 5. env 层（source=env）
  const envConfig = loadConfigFromEnv(envPrefix, env);
  const resolvedEnv = resolveEnvRefsInLayer(envConfig, env);
  // q-config-priority（用户裁定#3）：data_dir 责任链 CLI > 显式 config > env > default。
  // - 带 DATA_DIR_CLI_MARKER_ENV 标记的 VESSEL_DATA_DIR 是 CLI 级显式覆盖
  //   （--data-dir 镜像 / supervisor/registry 注入）→ 从 env 层摘出，第 6 步按 cli 应用；
  // - 显式 --user-config 且用户层写了 data_dir → 继承的 VESSEL_DATA_DIR 不得压过它：
  //   从 env 层摘出，env 层之后重断言 user 值（同时压过 project 层）。
  // 非显式加载保持 env 优先（生产 bootstrap 零回归）；其它键不受本段影响。
  const envDataDir = nonEmptyStr(resolvedEnv.layer.dataDir);
  const cliMirroredDataDir = env[DATA_DIR_CLI_MARKER_ENV] === '1' ? envDataDir : undefined;
  const explicitUserDataDir =
    explicitUserPath !== undefined && cliMirroredDataDir === undefined
      ? nonEmptyStr(resolvedUser.layer.dataDir)
      : undefined;
  let envLayer = resolvedEnv.layer;
  if (
    envDataDir !== undefined &&
    (cliMirroredDataDir !== undefined || explicitUserDataDir !== undefined)
  ) {
    const { dataDir: _moved, ...rest } = envLayer;
    envLayer = rest;
  }
  applyLayerWithSources(config, envLayer, 'env', sources);
  captureLayer('env', envLayer);
  for (const key of Object.keys(resolvedEnv.resolved)) sources[key] = 'env';
  preErrors.push(...resolvedEnv.errors);
  if (explicitUserDataDir !== undefined) {
    config.dataDir = explicitUserDataDir;
    // 用户层 data_dir 若经 _env 引用解析而来，来源如实标 env（与第 2 步同口径）。
    sources.dataDir = Object.hasOwn(resolvedUser.resolved, 'dataDir') ? 'env' : 'user';
  }

  // 6. CLI 层（source=cli）：CLI 镜像 data_dir 先应用，`defaults`（deprecated）次之，
  //    `cliOverrides` 最后覆盖（--data-dir 主路径经 buildCliConfigOverrides 走这里）。
  const cliLayers: Array<Partial<VesselConfig> | undefined> = [
    ...(cliMirroredDataDir !== undefined ? [{ dataDir: cliMirroredDataDir }] : []),
    options.defaults,
    options.cliOverrides,
  ];
  for (const cliLayer of cliLayers) {
    if (!cliLayer) continue;
    const resolvedCli = resolveEnvRefsInLayer(cliLayer, env);
    applyLayerWithSources(config, resolvedCli.layer, 'cli', sources);
    captureLayer('cli', resolvedCli.layer);
    for (const key of Object.keys(resolvedCli.resolved)) sources[key] = 'env';
    preErrors.push(...resolvedCli.errors);
  }

  // 7. provider-aware 默认 model：只给已知 provider 补默认。
  if (config.provider && !config.provider.model) {
    const fallback = defaultModelForProvider(config.provider.name ?? 'openai');
    if (fallback) {
      config.provider.model = fallback;
      sources['provider.model'] = 'default';
    }
  }

  // 7.5 feishu appSecretEnv 启动接线（P1-A1，与 doctor feishu_credentials 同口径）：
  //     env 层（第 5 步）只合并 VESSEL_FEISHU_*；appSecretEnv 指向的变量必须在此
  //     解析进 appSecret，否则「doctor 全绿但启动必败」——validator 的启用必填校验
  //     与 resolveFeishuOptions 都只看 appSecret。
  //     优先序：VESSEL_FEISHU_APP_SECRET > env[appSecretEnv] > 显式 appSecret。
  {
    const feishu = config.feishu;
    const secretEnvName = nonEmptyStr(feishu?.appSecretEnv);
    if (feishu !== undefined && secretEnvName !== undefined) {
      const vesselSecret = nonEmptyStr(getEnvVar(env, `${envPrefix}FEISHU_APP_SECRET`));
      const namedSecret = nonEmptyStr(getEnvVar(env, secretEnvName));
      if (vesselSecret === undefined && namedSecret !== undefined) {
        config.feishu = { ...feishu, appSecret: namedSecret };
        sources['feishu.appSecret'] = 'env';
      }
    }
  }

  // 7.6 transport.token 废弃警告（DECISION-020 §R1.9；q-transport-token-fallback）：
  //     服务端从不接受它作 gateway 凭据，客户端末位兜底已删——该键如今无运行时
  //     消费面。字段本轮保留（连类型废属跨域契约另裁），读到即警告迁移路径；
  //     硬错误（rejectServeBlock 式）为废弃期满后的二阶段候另裁。先例：legacy
  //     provider 键警告（本文件 legacyKeys 段）。
  if (nonEmptyStr(config.transport?.token) !== undefined) {
    preWarnings.push({
      path: 'transport.token',
      message:
        'transport.token is deprecated and no longer used as a gateway credential ' +
        '(the server never accepted it; the client fallback was removed). ' +
        'Migrate to node.token / node.token_env / VESSEL_GATEWAY_TOKEN, ' +
        'or remove it and rely on the derived token.',
    });
  }

  // 8. 校验配置（含未知键、项目密钥、已删除的 tenant 键 fail-fast）
  const validation = validateConfig(config, { modelPrices: options.modelPrices });
  if (preErrors.length > 0) {
    validation.errors.push(...preErrors);
    validation.valid = validation.errors.length === 0;
  }
  if (preWarnings.length > 0) validation.warnings.push(...preWarnings);

  return {
    config,
    validation,
    sources,
    paths: { user: userPath, project: projectPath },
    tenantId,
    ...(envFiles.files.length > 0 ? { envFiles: envFiles.files } : {}),
    ...(layers !== undefined ? { layers } : {}),
  };
}

/**
 * 获取环境变量
 * @param env 环境变量来源
 * @param name 变量名
 * @returns 变量值或 undefined
 */
function getEnvVar(env: EnvMap, name: string): string | undefined {
  return env[name];
}
