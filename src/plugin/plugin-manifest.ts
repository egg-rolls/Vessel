/**
 * Plugin manifest — `package.json.vessel`（CONTRACT-0.43 §1）。
 *
 * 一个包同时是「能力插件」（in-process `Plugin`）还是「体验插件」（child process）
 * 由清单决定：带 `vessel.entry` + `vessel.contributes` 的包是 child 模式，其余仍是
 * 现有 in-process 插件。两种模式共用同一清单 / 发现 / 安装生命周期。
 *
 * 校验失败一律 fail-closed（不加载代码），错误码见 {@link PluginErrorCode}。
 *
 * 版本范围支持 `>=x` / `>x.y` / `<=x.y.z` 这类比较符（端点缺位补 0）与
 * `^` / `~`（标准语义）；空格分隔为 AND、`||` 分隔为 OR；`x` 单独出现等同
 * `=x.0.0`。不支持预发布排序（`1.0.0-beta`）——这些会报
 * `plugin_manifest_invalid`。semver 实现住在 @vessel-agent/plugin-sdk
 * （plugin-embed 契约 §7），这里 import + re-export，消费方不变。
 *
 * `engines.vessel` 版本门禁**只对外部插件**（`external: true`，非 repo 源）生效：
 * 内置 / 自研插件与引擎同仓同步发布，恒兼容，engines 可选且不做兼容性检查
 * （用户裁定；此前 `<1.0.0` 范围在引擎升 2.0.0 后把 5 个内置插件全部 fail-closed，
 * fb44a979 式「续命改范围」即是该多余检查的维护负担）。
 *
 * @module vessel/plugin-manifest
 */

import * as path from 'node:path';
import {
  isValidSemver,
  parseSemver,
  parseVersionRange,
  satisfiesComparator,
} from '@vessel-agent/plugin-sdk';
import type { PluginPortName, PluginScope } from '../../packages/core/src/index';
import { readPackageVersion } from '../shared/version';

export {
  compareSemver,
  isValidSemver,
  parseRangeVersion,
  parseSemver,
  parseVersionRange,
  satisfiesComparator,
  satisfiesVersionRange,
} from '@vessel-agent/plugin-sdk';

/** 清单 id：`[a-z0-9][a-z0-9-]{1,63}` */
export const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
/** `contributes.rpc[].name`：宿主注册为 `plugin.<id>.<name>`，不允许带点 */
export const PLUGIN_RPC_NAME_RE = /^[a-z][a-z0-9_-]*$/;
/** `contributes.pages[].component`：embed 模块的具名导出（JS 标识符形状） */
export const PLUGIN_COMPONENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export type PluginSide = 'backend' | 'ui' | 'both';

/** 内置导航组（宿主固定，不可被 mod 覆盖）：core 组 + plugins 组 */
export type PluginBuiltInNav =
  | 'chat'
  | 'network'
  | 'runs'
  | 'integrations'
  | 'status'
  | 'observe'
  | 'settings'
  | 'top'
  | 'plugins';
/** 页面导航组：内置组，或该 plugin 自己的 `plugin:<pluginId>` 自定义组 */
export type PluginPageNav = PluginBuiltInNav | `plugin:${string}`;

/** 0.45 图标白名单（宿主渲染的子集） */
export const PLUGIN_ICON_NAMES = [
  'chat',
  'hub',
  'gateway',
  'nodes',
  'teams',
  'agents',
  'runs',
  'tools',
  'mcp',
  'channels',
  'plugins',
  'observe',
  'settings',
  // GAP-4 图标对等：回形针（toolbar 附件语义；导航侧 Web 不认此名，自然回落）。
  'attach',
] as const;
export type PluginIconName = (typeof PLUGIN_ICON_NAMES)[number];

/** 自定义导航组；id 必须等于 `plugin:<pluginId>`，每个 plugin 最多一个 */
export interface PluginNavGroup {
  id: string;
  title: string;
  /** 宿主 i18n key；`title` 是 fallback */
  titleKey?: string;
  icon?: PluginIconName;
  order?: number;
}

/** 宿主支持的 i18n locale（导航 / 共享字符串） */
export type PluginLocale = 'en' | 'zh-CN';
/** `contributes.i18n`：locale → (key → 文案) */
export type PluginI18n = Partial<Record<PluginLocale, Record<string, string>>>;

export type PluginPanelSlot = 'run-detail' | 'session-detail' | 'nav';

export interface PluginPageContribution {
  id: string;
  title?: string;
  /** 宿主 i18n key（web 导航标签）；`title` 是 fallback */
  titleKey?: string;
  nav?: PluginPageNav;
  /** 0.45：导航图标，必须在 {@link PLUGIN_ICON_NAMES} 白名单内 */
  icon?: PluginIconName;
  order?: number;
  /** 相对 `ui.dir` 的静态入口（iframe 回退，必填） */
  entry: string;
  /**
   * plugin-embed 契约 §2：embed 模块的具名导出组件（embedded 档渲染它）。
   * 声明它必须同时有 `ui.embed`；isolated 档仍走 `entry` iframe。
   */
  component?: string;
}

export interface PluginCommandContribution {
  name: string;
  title?: string;
}

/** settings 只声明 JSON Schema 子集；宿主 v1 不自动渲染表单 */
export interface PluginSettingSchema {
  type?: string;
  description?: string;
  default?: unknown;
  [key: string]: unknown;
}

/** RPC 调用权限；缺省 read（E10 只开放 read / write） */
export type PluginRpcPermission = 'read' | 'write';

export interface PluginRpcContribution {
  name: string;
  description?: string;
  permission?: PluginRpcPermission;
}

export interface PluginPanelContribution {
  slot: PluginPanelSlot;
  id: string;
  /** 相对 `ui.dir` 的静态入口 */
  entry: string;
  order?: number;
}

/**
 * 输入框工具栏槽位（0.51 additive）。
 *
 * v1 只有会话 / 团队共用的 `composer` 一个槽位。点击三档：
 * - `action`（file-ref P3 additive）：插件 embed 模块具名导出，宿主注入
 *   ComposerEditorPort 调用——插件自持点击动作，宿主零功能名；
 * - `menu`：声明式 RPC 绑定菜单（q-thinking-plugin P3）；
 * - 缺省：宿主按 `id` 映射成宿主回调（插件拿不到宿主回调，无法内联执行）。
 */
export type PluginToolbarSlot = 'composer';

export interface PluginToolbarContribution {
  slot: PluginToolbarSlot;
  /** 宿主映射用的稳定 id；同一 plugin 内唯一。 */
  id: string;
  /** 按钮文字（宿主可覆盖）；必填，避免渲染无名按钮。 */
  label: string;
  /** 宿主 / 插件私有 i18n key；`label` 仍是 fallback。 */
  titleKey?: string;
  /** 白名单图标名（复用 {@link PLUGIN_ICON_NAMES}）。 */
  icon?: PluginIconName;
  order?: number;
  /**
   * 通用 RPC 绑定菜单（additive，q-thinking-plugin P3；设计 §4.7.2）。宿主渲染
   * 「声明式菜单按钮」，任何插件可用，宿主零插件专属代码。缺省 = 普通按钮（宿主
   * 按 id 映射回调）。违规 ⇒ 丢 menu 保留普通按钮声明（单项丢弃，既有口径）。
   */
  menu?: PluginToolbarMenu;
  /**
   * 插件自持点击动作（file-ref P3 additive）：embed 模块具名导出函数名，
   * 宿主点击时注入 ComposerEditorPort 调用（与 composer drop 槽同款接缝）。
   * 与 `menu` 互斥；须为 JS 标识符形状。违规 ⇒ 丢 action 保留普通按钮声明
   * （单项丢弃，既有口径）；无导出/无端口 ⇒ 宿主不渲染该条目（不渲染死按钮）。
   */
  action?: string;
}

/** 菜单档位项（静态档位表；文案走插件 i18n）。 */
export interface PluginToolbarMenuItem {
  /** 选中值（write 时以 valueKey 传回插件）；≤64 字符。 */
  value: string;
  /** 插件私有 i18n key；缺省渲染原值。 */
  labelKey?: string;
  /** 文案 fallback。 */
  label?: string;
}

/**
 * 通用 RPC 绑定菜单契约。read/write 须在本插件 contributes.rpc 白名单内且权限匹配
 * （read→read，write→write）——该校验在 Web 归一化层做（那里同时持有 rpc 白名单）。
 */
export interface PluginToolbarMenu {
  /** 读当前值的 RPC 裸名（permission=read）。 */
  read: string;
  /** 写选中值的 RPC 裸名（permission=write）。 */
  write: string;
  /** read 结果里取当前值的键；write 时以该键传选中值。 */
  valueKey: string;
  /** write 时宿主注入当前 session_id（插件拿不到宿主路由）。 */
  sessionScoped?: boolean;
  /** 静态档位表（≤16 项）。 */
  items: PluginToolbarMenuItem[];
}

/** 0.48 M1：`contributes.http[].method`（CONTRACT-0.48 §2） */
export type PluginHttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS';
/** 0.48 M1：HTTP 鉴权口径；缺省 `required` */
export type PluginHttpAuth = 'required' | 'none' | 'plugin';
/** 0.48 M1：HTTP 权限范围；缺省 `read` */
export type PluginHttpScope = 'read' | 'write' | 'admin';
/** 0.48 M1：`stream` 跳过 `maxResponseBytes`，只受 idle timeout 约束 */
export type PluginHttpResponseMode = 'buffered' | 'stream';
/** 0.48 M3：升级路由类型；v1 只支持 `websocket`（缺省 = 非升级路由） */
export type PluginHttpUpgrade = 'websocket';

/**
 * 0.48 M1：插件 HTTP 路由声明（CONTRACT-0.48 §2）。
 *
 * 路由由插件自己的 loopback 服务处理，因此没有 `handler`；`id` 只用于
 * 授权 / 冲突 / 审计。限额只能收紧宿主默认，实际 clamp 由宿主做。
 */
export interface PluginHttpContribution {
  id: string;
  method: PluginHttpMethod;
  /** 绝对路径；支持 `:name` 单段参数 */
  path: string;
  auth: PluginHttpAuth;
  scope: PluginHttpScope;
  responseMode: PluginHttpResponseMode;
  timeoutMs?: number;
  maxBodyBytes?: number;
  maxResponseBytes?: number;
  /** 0.48 M3：声明为 WS 升级路由；method 必须是 GET。 */
  upgrade?: PluginHttpUpgrade;
  /** 0.48 M3：WS 应用帧 idle；只能收紧宿主默认（30s）。 */
  idleTimeoutMs?: number;
  /** 0.48 M3：WS 单帧上限；只能收紧宿主默认（1 MiB）。 */
  maxFrameBytes?: number;
  /** 0.48 M3：并发连接上限（HTTP 在途 + 打开的 WS）。 */
  maxConnections?: number;
}

/** 0.48 M2：CLI args 允许的 JSON Schema `type` 子集 */
export type PluginCliArgType = 'object' | 'string' | 'number' | 'integer' | 'boolean' | 'array';

/** 0.48 M2：CLI args 的 JSON Schema 子集（CONTRACT-0.48 §4） */
export interface PluginCliArgsSchema {
  type?: PluginCliArgType;
  description?: string;
  default?: unknown;
  enum?: unknown[];
  required?: string[];
  properties?: Record<string, PluginCliArgsSchema>;
  additionalProperties?: boolean;
  items?: PluginCliArgsSchema;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  /** fleet-compose D-2(a)：单字符短旗标别名（仅 property 级；如 short:'f' → -f） */
  short?: string;
  /** fleet-compose D-2(a)：位置参声明（仅 root 级；如 up [fleet...]） */
  positional?: PluginCliPositionalSpec;
}

/** fleet-compose D-2(a)：位置参规格——非 dash token 按声明顺序累积为数组 */
export interface PluginCliPositionalSpec {
  /** 解析结果键名（不得与 properties 键冲突） */
  name: string;
  description?: string;
  /** 逐值 coerce/校验子集（缺省 string） */
  items?: PluginCliArgsSchema;
  minItems?: number;
  maxItems?: number;
  /** true = 至少一个位置参必填 */
  required?: boolean;
}

/**
 * 0.48 M2：插件 CLI 命令声明。
 * execution='rpc'（缺省）：`handler` 必须是 `contributes.rpc` 里的裸名，经运行中 gateway 执行。
 * execution='local'（fleet-compose C1，K1=B/K2）：`handler` 是 `entry` 模块的导出函数名
 * （缺省 'run'），在 CLI 进程内执行；仅 builtin（repo 源）插件可用，外部插件 fail-closed。
 */
export interface PluginCliContribution {
  /** 首段必须等于 plugin id；插件不得覆盖内置命令 */
  path: string[];
  description?: string;
  args?: PluginCliArgsSchema;
  handler: string;
  /** 执行后端；缺省 'rpc'（既有行为零变化） */
  execution?: 'rpc' | 'local';
  /** local 必填：相对插件根的入口模块路径（禁绝对路径/穿越） */
  entry?: string;
}

export interface PluginContributions {
  /** 0.45：自定义导航组；每个 plugin 最多一个，id 固定 `plugin:<pluginId>` */
  navGroups?: PluginNavGroup[];
  /** 0.45 E9：宿主 i18n 文案（en / zh-CN） */
  i18n?: PluginI18n;
  pages?: PluginPageContribution[];
  commands?: PluginCommandContribution[];
  settings?: Record<string, PluginSettingSchema>;
  rpc?: PluginRpcContribution[];
  events?: string[];
  panels?: PluginPanelContribution[];
  /** 0.51 additive：输入框工具栏声明（declarative，点击由宿主映射） */
  toolbar?: PluginToolbarContribution[];
  /** file-ref-ux additive：输入框内嵌贡献（refs / drop / link 槽，embed 组件/处理器） */
  composer?: PluginComposerContribution[];
  /** 0.48 M1：宿主 loopback 反代的 HTTP 路由 */
  http?: PluginHttpContribution[];
  /** 0.48 M2：经 rpc handler 执行的 CLI 命令 */
  cli?: PluginCliContribution[];
}

export interface PluginPermissions {
  fs: string[];
  net: string[];
  process: boolean;
  secrets: boolean;
  events: string[];
  rpc: string[];
  /**
   * 0.51：申请的宿主端口名（闭集，见 core 的 `PluginPortName`）。
   *
   * 放在 `permissions` 而不是新开 `requires` 段：端口是能力，与 fs / net / events 同类，
   * 于是自动复用安装提示、`plugin list` 展示与 fail-closed 校验，不需要第二套授权语义。
   */
  ports: PluginPortName[];
}

export interface PluginDependency {
  plugins: string[];
  ordering: { after: string[]; before: string[] };
}

/**
 * plugin-embed 契约 §2：内嵌 React UI 声明（additive）。
 * entry / css 相对 `ui.dir`；runtime 是 semver range（支持 `^` / `~`）。
 */
export interface PluginUiEmbed {
  /** 必填；相对 ui.dir，必须 `.mjs` 结尾 */
  entry: string;
  /** 可选；相对 ui.dir，必须 `.css` 结尾 */
  css?: string;
  runtime: { react: string; sdk: string };
}

/** 规范化后的清单（缺省值已补齐） */
export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  /**
   * 引擎版本范围。外部插件必填且必须覆盖当前引擎版本；内置 / 自研插件可选、
   * 不参与兼容性检查（恒兼容）。缺省时不出现在规范化清单里。
   */
  engines?: { vessel: string };
  description?: string;
  side: PluginSide;
  /**
   * 0.51：宿主作用域，缺省 `'node'`。
   *
   * `'member'` 只对 in-process（能力插件）合法：child 没有 body 宿主，给它端口等于开一条
   * 反向 RPC 通道（报告 §2.7）。注意与 `plugins.catalog` 的 `scope`（发现来源
   * builtin/user/project/node_modules）**不是同一件事**，两者不要互相赋值。
   */
  scope: PluginScope;
  /**
   * 入口（相对包根）。child 模式必填；in-process 模式为空串 —— 那里的入口由
   * `package.json` 的 `exports` / `main` 解析，清单不重复声明。
   */
  entry: string;
  ui?: { dir: string; embed?: PluginUiEmbed };
  activationEvents: string[];
  contributes?: PluginContributions;
  permissions: PluginPermissions;
  dependencies: PluginDependency;
  /** 显式允许覆盖同 id 的内置插件 */
  override?: boolean;
  /**
   * 航司装配边界（airline S1，设计稿 §2）：纯管理插件标记，缺省 false。
   *
   * 声明 `managementOnly: true` = 本插件只有管理面（航司行政），**没有执行面**：
   * 不装进执行 pluginHost（tools/blocks 不入 run），装配层跳过
   * installPluginsIntoHost；管理面（RPC / 贡献 / UI）仍经双面桥现链暴露
   * （contributes.rpc / events 白名单 + WebUI plugin-sdk 宿主）。
   *
   * 声明契约：执行面插件（贡献 tools/blocks 或 provider 路由）**不得**声明本标记
   * （反证③：执行插件误留行政 ⇒ 双面桥边界重设计报 backend-arch 裁）。
   * child 体验插件本就不进执行 pluginHost（子进程由单实例 manager 宿主，
   * 管理面经平台代理桥接）；本标记对其为显式分类，装配行为零变化。
   */
  managementOnly?: boolean;
  /**
   * per-capability 生命周期声明（q-plugin-lifecycle §6.1，additive 可选）。
   * 真源是宿主 install 期注册面审计；本声明只允许比推导**更保守**（声明 restart 采纳，
   * 谎报 hot → warn + 取 restart，fail-honest）。缺省 = 完全由宿主推导。
   */
  lifecycle?: {
    toggle?: 'hot' | 'restart';
    settings?: 'hot' | 'restart';
    code?: 'hot' | 'restart';
  };
}

/** CONTRACT-0.43 §8 错误码（plugin_* 命名） */
export type PluginErrorCode =
  | 'plugin_manifest_invalid'
  | 'plugin_id_conflict'
  | 'plugin_version_incompatible'
  | 'plugin_dependency_missing'
  | 'plugin_cycle'
  | 'plugin_activation_failed'
  | 'plugin_timeout'
  | 'plugin_crashed'
  | 'plugin_payload_too_large'
  | 'plugin_permission_denied'
  | 'plugin_rpc_denied'
  | 'plugin_config_invalid'
  | 'plugin_event_dropped';

/** 清单解析 / 校验阶段可能产生的错误码 */
export type PluginManifestErrorCode =
  | 'plugin_manifest_invalid'
  | 'plugin_id_conflict'
  | 'plugin_version_incompatible'
  | 'plugin_dependency_missing'
  | 'plugin_cycle'
  | 'plugin_config_invalid';

export class PluginManifestValidationError extends Error {
  readonly code: PluginManifestErrorCode;

  constructor(code: PluginManifestErrorCode, message: string) {
    super(message);
    this.name = 'PluginManifestValidationError';
    this.code = code;
  }
}

export interface PluginManifestOptions {
  /** mod / 插件包目录；用于 entry / ui.dir 越界检查 */
  baseDir: string;
  /** 当前 Vessel 版本；缺省读根 package.json */
  vesselVersion?: string;
  /** 已知插件 id；提供时检查 `dependencies.plugins` 是否缺失 */
  knownPluginIds?: Iterable<string>;
  /**
   * 0.48 M4：外部插件（非 `repo` 源）。提供为 true 时，`contributes.http[].path`
   * 必须落在 `/plugins/<own-id>/<至少一个非空段>` 命名空间内（CONTRACT-0.48 §6.1）。
   * 缺省 false（内置插件沿用 M1 规则）。
   *
   * 同时决定 `engines.vessel` 版本门禁：外部插件必填且必须覆盖当前引擎版本
   * （fail-closed）；内置 / 自研插件（缺省 false）engines 可选、恒兼容，不做检查。
   */
  external?: boolean;
  /**
   * 0.48 M1：宿主保留的 HTTP 路由。条目使用与 `contributes.http[].path` 相同的
   * 语法；末尾 `/*` 表示前缀子树（如 `/v1/*`）。提供时，形状相同的插件路由、
   * 或落在保留前缀下的插件路由校验失败。不提供时只做结构校验（assembly 后续传入）。
   */
  reservedHttpRoutes?: Iterable<string>;
  /**
   * 0.48 M2：宿主内置 CLI 命令名。提供时插件 id 不得占用这些名字
   * （`contributes.cli[].path[0]` 必须等于 plugin id，因此同时覆盖 CLI 命名空间）。
   * 不提供时只做结构校验（CLI 后续传入）。
   */
  reservedCliNames?: Iterable<string>;
  /**
   * 0.51：清单所属执行形态。缺省 `'child'`。
   *
   * - `'child'`：体验插件 —— `entry` 必填（宿主 spawn 要用），`scope: 'member'` 非法；
   * - `'in-process'`：能力插件 —— 入口由 `package.json` 的 exports/main 解析，
   *   `entry` 可缺省（缺省为空串），成员面（`scope` / `permissions.ports`）只在这条分支合法。
   *
   * 分开的理由不是「两种清单」，而是 entry 的必填性与 scope 的合法性本就由执行形态决定；
   * 让校验器知道形态，比在调用方各写一遍 if 更不容易漏（0.51 期 0.5 补的就是这个洞）。
   */
  mode?: 'child' | 'in-process';
}

export type PluginManifestValidation =
  | { ok: true; manifest: PluginManifest }
  | { ok: false; error: PluginManifestValidationError };

function fail(code: PluginManifestErrorCode, message: string): never {
  throw new PluginManifestValidationError(code, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    fail('plugin_manifest_invalid', `${field} must be a non-empty string`);
  }
  return value;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') fail('plugin_manifest_invalid', `${field} must be a string`);
  return value;
}

function optionalNumber(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail('plugin_manifest_invalid', `${field} must be a finite number`);
  }
  return value;
}

function stringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) {
    fail('plugin_manifest_invalid', `${field} must be an array of strings`);
  }
  return value.map((item, index) => requireString(item, `${field}[${index}]`));
}

// ── 路径与事件白名单 ────────────────────────────────────────────────────────

/** entry / ui.dir 必须留在包目录内 */
function isContainedPath(baseDir: string, value: string): boolean {
  if (value.trim() === '' || path.isAbsolute(value)) return false;
  const base = path.resolve(baseDir);
  const resolved = path.resolve(base, value);
  const relative = path.relative(base, resolved);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

/** 相对 ui.dir 的静态入口：不允许绝对路径 / `..` 越界 */
function isSafeRelativePath(value: string): boolean {
  if (value.trim() === '' || path.isAbsolute(value)) return false;
  const normalized = path.normalize(value);
  return normalized !== '.' && normalized !== '..' && !normalized.startsWith(`..${path.sep}`);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** `llm.*` 这类权限模式匹配事件名 */
function globMatches(pattern: string, value: string): boolean {
  const regexp = new RegExp(`^${escapeRegExp(pattern).replace(/\\\*/g, '.*')}$`);
  return regexp.test(value);
}

// ── 权限 / 贡献点 ───────────────────────────────────────────────────────────

/**
 * 可申请的宿主端口名（闭集）。**加一个名字 = 改契约**（ADR-099 §2），
 * 与 core 的 `PluginPortName` 必须同步 —— 两份不一致时以这里为准拒绝，
 * 绝不「先放过、装上了再说」。
 */
const PLUGIN_PORT_NAMES: readonly PluginPortName[] = ['inbox'];

function readPorts(raw: unknown): PluginPortName[] {
  if (raw === undefined) return [];
  const names = stringArray(raw, 'permissions.ports');
  const seen = new Set<PluginPortName>();
  for (const name of names) {
    if (!(PLUGIN_PORT_NAMES as readonly string[]).includes(name)) {
      fail(
        'plugin_manifest_invalid',
        `permissions.ports "${name}" is not a known port (${PLUGIN_PORT_NAMES.join(', ')})`,
      );
    }
    // 重复声明不算错（不新增失败面），但收窄成一份：下游按集合语义用（贡献必须 ⊆ 声明）。
    seen.add(name as PluginPortName);
  }
  return [...seen];
}

/** `vessel.scope`：缺省 `'node'`（0.51 之前的全部插件都是这个） */
function readScope(raw: unknown): PluginScope {
  if (raw === undefined) return 'node';
  if (raw !== 'node' && raw !== 'member') {
    fail('plugin_manifest_invalid', 'scope must be node | member');
  }
  return raw;
}

function readPermissions(raw: unknown): PluginPermissions {
  if (raw === undefined) {
    return { fs: [], net: [], process: false, secrets: false, events: [], rpc: [], ports: [] };
  }
  if (!isRecord(raw)) fail('plugin_manifest_invalid', 'permissions must be an object');

  const fs = raw.fs === undefined ? [] : stringArray(raw.fs, 'permissions.fs');
  const net = raw.net === undefined ? [] : stringArray(raw.net, 'permissions.net');
  const events = raw.events === undefined ? [] : stringArray(raw.events, 'permissions.events');
  const rpc = raw.rpc === undefined ? [] : stringArray(raw.rpc, 'permissions.rpc');
  const ports = readPorts(raw.ports);

  const process =
    raw.process === undefined ? false : readBoolean(raw.process, 'permissions.process');
  const secrets =
    raw.secrets === undefined ? false : readBoolean(raw.secrets, 'permissions.secrets');

  return { fs, net, process, secrets, events, rpc, ports };
}

function readBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') fail('plugin_manifest_invalid', `${field} must be a boolean`);
  return value;
}

const BUILT_IN_NAVS: ReadonlySet<string> = new Set([
  'chat',
  'network',
  'runs',
  'integrations',
  'status',
  'observe',
  'settings',
  'top',
  'plugins',
]);

function isBuiltInNav(value: unknown): value is PluginBuiltInNav {
  return typeof value === 'string' && BUILT_IN_NAVS.has(value);
}

function readIcon(value: unknown, field: string): PluginIconName | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !(PLUGIN_ICON_NAMES as readonly string[]).includes(value)) {
    fail(
      'plugin_manifest_invalid',
      `${field} "${String(value)}" is not in the icon whitelist (${PLUGIN_ICON_NAMES.join(', ')})`,
    );
  }
  return value as PluginIconName;
}

/** page.nav：内置组，或该 plugin 自己的 `plugin:<pluginId>`；跨 plugin 引用非法 */
function readPageNav(value: unknown, pluginId: string, field: string): PluginPageNav {
  if (isBuiltInNav(value)) return value;
  if (typeof value === 'string' && value.startsWith('plugin:')) {
    const own = `plugin:${pluginId}`;
    if (value !== own) {
      fail(
        'plugin_manifest_invalid',
        `${field} "${value}" references another plugin's nav group (expected "${own}")`,
      );
    }
    return value as PluginPageNav;
  }
  fail('plugin_manifest_invalid', `${field} is invalid (built-in nav or "plugin:${pluginId}")`);
}

/** navGroups：每个 plugin 最多一个，id 固定 `plugin:<pluginId>`，内置 id 保留 */
function readNavGroups(value: unknown, pluginId: string): PluginNavGroup[] {
  if (!Array.isArray(value)) {
    fail('plugin_manifest_invalid', 'contributes.navGroups must be an array');
  }
  if (value.length > 1) {
    fail('plugin_manifest_invalid', 'contributes.navGroups allows at most one group per plugin');
  }
  const seen = new Set<string>();
  return value.map((item, index) => {
    const field = `contributes.navGroups[${index}]`;
    if (!isRecord(item)) fail('plugin_manifest_invalid', `${field} must be an object`);
    const id = requireString(item.id, `${field}.id`);
    if (isBuiltInNav(id)) {
      fail('plugin_manifest_invalid', `${field}.id "${id}" is a reserved built-in nav group`);
    }
    const own = `plugin:${pluginId}`;
    if (id !== own) {
      fail('plugin_manifest_invalid', `${field}.id must equal "${own}"`);
    }
    if (seen.has(id)) fail('plugin_manifest_invalid', `duplicate nav group id "${id}"`);
    seen.add(id);
    const title = requireString(item.title, `${field}.title`);
    const titleKey =
      item.titleKey === undefined ? undefined : requireString(item.titleKey, `${field}.titleKey`);
    const icon = readIcon(item.icon, `${field}.icon`);
    const order = optionalNumber(item.order, `${field}.order`);
    return {
      id,
      title,
      ...(titleKey !== undefined ? { titleKey } : {}),
      ...(icon !== undefined ? { icon } : {}),
      ...(order !== undefined ? { order } : {}),
    };
  });
}

function readPages(
  value: unknown,
  pluginId: string,
  hasUiEmbed: boolean,
): PluginPageContribution[] {
  if (!Array.isArray(value)) fail('plugin_manifest_invalid', 'contributes.pages must be an array');
  const seen = new Set<string>();
  return value.map((item, index) => {
    const field = `contributes.pages[${index}]`;
    if (!isRecord(item)) fail('plugin_manifest_invalid', `${field} must be an object`);
    const id = requireString(item.id, `${field}.id`);
    if (seen.has(id)) fail('plugin_manifest_invalid', `duplicate page id "${id}"`);
    seen.add(id);
    const entry = requireString(item.entry, `${field}.entry`);
    if (!isSafeRelativePath(entry)) {
      fail('plugin_manifest_invalid', `${field}.entry must stay inside ui.dir`);
    }
    // plugin-embed 契约 §2：component 是 embed 模块的具名导出；声明它必须有 ui.embed。
    const component = optionalString(item.component, `${field}.component`);
    if (component !== undefined) {
      if (!PLUGIN_COMPONENT_RE.test(component)) {
        fail(
          'plugin_manifest_invalid',
          `${field}.component must match ${PLUGIN_COMPONENT_RE.source}`,
        );
      }
      if (!hasUiEmbed) {
        fail('plugin_manifest_invalid', `${field}.component requires ui.embed`);
      }
    }
    const title = optionalString(item.title, `${field}.title`);
    const titleKey =
      item.titleKey === undefined ? undefined : requireString(item.titleKey, `${field}.titleKey`);
    const order = optionalNumber(item.order, `${field}.order`);
    const nav =
      item.nav === undefined ? undefined : readPageNav(item.nav, pluginId, `${field}.nav`);
    const icon = readIcon(item.icon, `${field}.icon`);
    return {
      id,
      ...(title !== undefined ? { title } : {}),
      ...(titleKey !== undefined ? { titleKey } : {}),
      ...(nav !== undefined ? { nav } : {}),
      ...(icon !== undefined ? { icon } : {}),
      ...(order !== undefined ? { order } : {}),
      entry,
      ...(component !== undefined ? { component } : {}),
    };
  });
}

function isPanelSlot(value: unknown): value is PluginPanelSlot {
  return value === 'run-detail' || value === 'session-detail' || value === 'nav';
}

function isToolbarSlot(value: unknown): value is PluginToolbarSlot {
  return value === 'composer';
}

/**
 * `contributes.toolbar[]`（0.51 additive）：declarative 按钮声明。
 *
 * 与 panels 的区别：没有 `entry`（不挂 iframe），只声明「宿主工具栏上有一个
 * 按钮」。点击三档：action（插件 embed 具名导出，宿主注入端口调用）/ menu
 * （RPC 绑定菜单）/ 缺省宿主按 id 映射；宿主没有对应动作时该按钮不会渲染。
 */
function readToolbar(value: unknown, hasUiEmbed: boolean): PluginToolbarContribution[] {
  if (!Array.isArray(value))
    fail('plugin_manifest_invalid', 'contributes.toolbar must be an array');
  const seen = new Set<string>();
  return value.map((item, index) => {
    const field = `contributes.toolbar[${index}]`;
    if (!isRecord(item)) fail('plugin_manifest_invalid', `${field} must be an object`);
    if (!isToolbarSlot(item.slot)) {
      fail('plugin_manifest_invalid', `${field}.slot is invalid (composer)`);
    }
    const id = requireString(item.id, `${field}.id`);
    if (seen.has(id)) fail('plugin_manifest_invalid', `duplicate toolbar id "${id}"`);
    seen.add(id);
    const label = requireString(item.label, `${field}.label`);
    const titleKey =
      item.titleKey === undefined ? undefined : requireString(item.titleKey, `${field}.titleKey`);
    const icon = readIcon(item.icon, `${field}.icon`);
    const order = optionalNumber(item.order, `${field}.order`);
    const menu = readToolbarMenu(item.menu, `${field}.menu`);
    let action: string | undefined;
    if (item.action !== undefined) {
      action = requireString(item.action, `${field}.action`);
      if (!PLUGIN_COMPONENT_RE.test(action)) {
        fail('plugin_manifest_invalid', `${field}.action must match ${PLUGIN_COMPONENT_RE.source}`);
      }
      if (menu !== undefined) {
        fail('plugin_manifest_invalid', `${field}.action and menu are mutually exclusive`);
      }
      if (!hasUiEmbed) {
        fail('plugin_manifest_invalid', `${field}.action requires ui.embed`);
      }
    }
    return {
      slot: item.slot,
      id,
      label,
      ...(titleKey !== undefined ? { titleKey } : {}),
      ...(icon !== undefined ? { icon } : {}),
      ...(order !== undefined ? { order } : {}),
      ...(menu !== undefined ? { menu } : {}),
      ...(action !== undefined ? { action } : {}),
    };
  });
}

/** 菜单档位项上限 / 值长度上限（设计 §4.7.2）。 */
const TOOLBAR_MENU_MAX_ITEMS = 16;
const TOOLBAR_MENU_MAX_VALUE_LEN = 64;

// ── contributes.composer（file-ref-ux additive）─────────────────────────
//
// 输入框**内嵌**贡献点（与 declarative toolbar 互补）：插件经 embed 模块贡献
// 原子卡片渲染器（refs 槽）/ OS 文件 drop+paste 处理器（drop 槽）/ 消息 markdown
// link 增强器（link 槽）。宿主只认通用接缝，不认识任何具体功能名；插件撤离 ⇒
// 贡献随声明式加载机制消失（A9）。

/** composer 内嵌槽位闭集。 */
export type PluginComposerSlot = 'refs' | 'drop' | 'link';

export interface PluginComposerContribution {
  slot: PluginComposerSlot;
  /** refs / link 槽：token / link 的 scheme（如 `vessel-ref`）；宿主按 scheme 分流。 */
  scheme?: string;
  /** refs / link 槽：embed 模块具名导出组件（JS 标识符形状）。 */
  component?: string;
  /** drop 槽：embed 模块具名导出处理器函数。 */
  handler?: string;
  order?: number;
}

/** scheme 形状：小写字母开头，字母数字连字符（保留私有 scheme，现实 URL 不会用）。 */
const COMPOSER_SCHEME_RE = /^[a-z][a-z0-9-]{0,31}$/;

function isComposerSlot(value: unknown): value is PluginComposerSlot {
  return value === 'refs' || value === 'drop' || value === 'link';
}

/**
 * `contributes.composer[]` 校验：refs/link 必须 scheme + component，drop 必须
 * handler；component / handler 都是 embed 具名导出 ⇒ 声明它们必须有 ui.embed
 * （与 pages.component 同一 fail-closed 口径）。
 */
function readComposer(value: unknown, hasUiEmbed: boolean): PluginComposerContribution[] {
  if (!Array.isArray(value)) {
    fail('plugin_manifest_invalid', 'contributes.composer must be an array');
  }
  return value.map((item, index) => {
    const field = `contributes.composer[${index}]`;
    if (!isRecord(item)) fail('plugin_manifest_invalid', `${field} must be an object`);
    if (!isComposerSlot(item.slot)) {
      fail('plugin_manifest_invalid', `${field}.slot is invalid (refs | drop | link)`);
    }
    const order = optionalNumber(item.order, `${field}.order`);
    if (item.slot === 'drop') {
      const handler = requireString(item.handler, `${field}.handler`);
      if (!PLUGIN_COMPONENT_RE.test(handler)) {
        fail(
          'plugin_manifest_invalid',
          `${field}.handler must match ${PLUGIN_COMPONENT_RE.source}`,
        );
      }
      if (!hasUiEmbed) {
        fail('plugin_manifest_invalid', `${field}.handler requires ui.embed`);
      }
      return { slot: item.slot, handler, ...(order !== undefined ? { order } : {}) };
    }
    const scheme = requireString(item.scheme, `${field}.scheme`);
    if (!COMPOSER_SCHEME_RE.test(scheme)) {
      fail('plugin_manifest_invalid', `${field}.scheme must match ${COMPOSER_SCHEME_RE.source}`);
    }
    const component = requireString(item.component, `${field}.component`);
    if (!PLUGIN_COMPONENT_RE.test(component)) {
      fail(
        'plugin_manifest_invalid',
        `${field}.component must match ${PLUGIN_COMPONENT_RE.source}`,
      );
    }
    if (!hasUiEmbed) {
      fail('plugin_manifest_invalid', `${field}.component requires ui.embed`);
    }
    return { slot: item.slot, scheme, component, ...(order !== undefined ? { order } : {}) };
  });
}

/**
 * 校验通用 RPC 绑定菜单形状（additive）。违规 ⇒ 返回 undefined（丢 menu 保留普通
 * 按钮声明，单项丢弃口径）。read/write ∈ rpc 白名单 + 权限匹配的校验在 Web 归一化层
 * （那里同时持有 rpc 白名单）；这里只校验形状。
 */
function readToolbarMenu(value: unknown, _field: string): PluginToolbarMenu | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return undefined;
  const read = typeof value.read === 'string' ? value.read.trim() : '';
  const write = typeof value.write === 'string' ? value.write.trim() : '';
  const valueKey = typeof value.valueKey === 'string' ? value.valueKey.trim() : '';
  if (read === '' || write === '' || valueKey === '') return undefined;
  if (!Array.isArray(value.items) || value.items.length === 0) return undefined;
  const items: PluginToolbarMenuItem[] = [];
  for (const raw of value.items) {
    if (items.length >= TOOLBAR_MENU_MAX_ITEMS) break;
    if (!isRecord(raw)) continue;
    const itemValue = typeof raw.value === 'string' ? raw.value.trim() : '';
    if (itemValue === '' || itemValue.length > TOOLBAR_MENU_MAX_VALUE_LEN) continue;
    const labelKey =
      typeof raw.labelKey === 'string' && raw.labelKey.trim() !== ''
        ? raw.labelKey.trim()
        : undefined;
    const label =
      typeof raw.label === 'string' && raw.label.trim() !== '' ? raw.label.trim() : undefined;
    items.push({
      value: itemValue,
      ...(labelKey !== undefined ? { labelKey } : {}),
      ...(label !== undefined ? { label } : {}),
    });
  }
  if (items.length === 0) return undefined;
  const sessionScoped = value.sessionScoped === true;
  return { read, write, valueKey, ...(sessionScoped ? { sessionScoped } : {}), items };
}

function readCommands(value: unknown): PluginCommandContribution[] {
  if (!Array.isArray(value)) {
    fail('plugin_manifest_invalid', 'contributes.commands must be an array');
  }
  const seen = new Set<string>();
  return value.map((item, index) => {
    const field = `contributes.commands[${index}]`;
    if (!isRecord(item)) fail('plugin_manifest_invalid', `${field} must be an object`);
    const name = requireString(item.name, `${field}.name`);
    if (seen.has(name)) fail('plugin_manifest_invalid', `duplicate command name "${name}"`);
    seen.add(name);
    const title = optionalString(item.title, `${field}.title`);
    return { name, ...(title !== undefined ? { title } : {}) };
  });
}

const I18N_LOCALES: ReadonlySet<string> = new Set(['en', 'zh-CN']);
const I18N_KEY_RE = /^[a-z0-9][a-z0-9._-]*$/;
const I18N_FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const I18N_MAX_KEYS = 200;
const I18N_MAX_VALUE_LENGTH = 200;

function readI18n(value: unknown): PluginI18n {
  if (!isRecord(value)) fail('plugin_manifest_invalid', 'contributes.i18n must be an object');
  const out: PluginI18n = {};
  for (const [locale, dictionary] of Object.entries(value)) {
    if (!I18N_LOCALES.has(locale)) {
      fail(
        'plugin_manifest_invalid',
        `contributes.i18n.${locale} is not a supported locale (en | zh-CN)`,
      );
    }
    if (!isRecord(dictionary)) {
      fail('plugin_manifest_invalid', `contributes.i18n.${locale} must be an object`);
    }
    const keys = Object.keys(dictionary);
    if (keys.length > I18N_MAX_KEYS) {
      fail(
        'plugin_manifest_invalid',
        `contributes.i18n.${locale} allows at most ${I18N_MAX_KEYS} keys`,
      );
    }
    const normalized: Record<string, string> = {};
    for (const key of keys) {
      if (!I18N_KEY_RE.test(key)) {
        fail(
          'plugin_manifest_invalid',
          `contributes.i18n.${locale} key "${key}" must match ${I18N_KEY_RE.source}`,
        );
      }
      if (I18N_FORBIDDEN_KEYS.has(key)) {
        fail('plugin_manifest_invalid', `contributes.i18n.${locale} key "${key}" is reserved`);
      }
      const text = dictionary[key];
      if (typeof text !== 'string' || text.trim() === '') {
        fail(
          'plugin_manifest_invalid',
          `contributes.i18n.${locale}.${key} must be a non-empty string`,
        );
      }
      if (text.length > I18N_MAX_VALUE_LENGTH) {
        fail(
          'plugin_manifest_invalid',
          `contributes.i18n.${locale}.${key} must be at most ${I18N_MAX_VALUE_LENGTH} chars`,
        );
      }
      normalized[key] = text;
    }
    out[locale as PluginLocale] = normalized;
  }
  return out;
}

function readSettings(value: unknown): Record<string, PluginSettingSchema> {
  if (!isRecord(value)) fail('plugin_manifest_invalid', 'contributes.settings must be an object');
  const out: Record<string, PluginSettingSchema> = {};
  for (const [key, schema] of Object.entries(value)) {
    if (key.trim() === '') fail('plugin_manifest_invalid', 'settings keys must be non-empty');
    if (!isRecord(schema)) {
      fail('plugin_manifest_invalid', `contributes.settings.${key} must be an object`);
    }
    if (schema.type !== undefined && typeof schema.type !== 'string') {
      fail('plugin_manifest_invalid', `contributes.settings.${key}.type must be a string`);
    }
    if (schema.description !== undefined && typeof schema.description !== 'string') {
      fail('plugin_manifest_invalid', `contributes.settings.${key}.description must be a string`);
    }
    out[key] = { ...schema };
  }
  return out;
}

function readRpc(value: unknown): PluginRpcContribution[] {
  if (!Array.isArray(value)) fail('plugin_manifest_invalid', 'contributes.rpc must be an array');
  const seen = new Set<string>();
  return value.map((item, index) => {
    const field = `contributes.rpc[${index}]`;
    if (!isRecord(item)) fail('plugin_manifest_invalid', `${field} must be an object`);
    const name = requireString(item.name, `${field}.name`);
    if (!PLUGIN_RPC_NAME_RE.test(name)) {
      fail(
        'plugin_manifest_invalid',
        `${field}.name "${name}" must match ${PLUGIN_RPC_NAME_RE.source}`,
      );
    }
    if (seen.has(name)) fail('plugin_manifest_invalid', `duplicate rpc name "${name}"`);
    seen.add(name);
    const description = optionalString(item.description, `${field}.description`);
    let permission: PluginRpcPermission = 'read';
    if (item.permission !== undefined) {
      if (item.permission !== 'read' && item.permission !== 'write') {
        fail('plugin_manifest_invalid', `${field}.permission must be read | write`);
      }
      permission = item.permission;
    }
    return {
      name,
      ...(description !== undefined ? { description } : {}),
      permission,
    };
  });
}

function readPanels(value: unknown): PluginPanelContribution[] {
  if (!Array.isArray(value)) fail('plugin_manifest_invalid', 'contributes.panels must be an array');
  return value.map((item, index) => {
    const field = `contributes.panels[${index}]`;
    if (!isRecord(item)) fail('plugin_manifest_invalid', `${field} must be an object`);
    if (!isPanelSlot(item.slot)) fail('plugin_manifest_invalid', `${field}.slot is invalid`);
    const id = requireString(item.id, `${field}.id`);
    const entry = requireString(item.entry, `${field}.entry`);
    if (!isSafeRelativePath(entry)) {
      fail('plugin_manifest_invalid', `${field}.entry must stay inside ui.dir`);
    }
    const order = optionalNumber(item.order, `${field}.order`);
    return { slot: item.slot, id, entry, ...(order !== undefined ? { order } : {}) };
  });
}

// ── 0.48 扩展面：HTTP 路由 / CLI 命令 ─────────────────────────────────────

const PLUGIN_HTTP_METHODS: readonly PluginHttpMethod[] = [
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
];
const PLUGIN_HTTP_AUTHS: readonly PluginHttpAuth[] = ['required', 'none', 'plugin'];
const PLUGIN_HTTP_SCOPES: readonly PluginHttpScope[] = ['read', 'write', 'admin'];
const PLUGIN_HTTP_RESPONSE_MODES: readonly PluginHttpResponseMode[] = ['buffered', 'stream'];
const PLUGIN_HTTP_UPGRADES: readonly PluginHttpUpgrade[] = ['websocket'];

/** 静态段允许字符（DESIGN-0.48 §3.1）：`[A-Za-z0-9._~/-]`，参数段另支持 `:` */
const HTTP_STATIC_SEGMENT_RE = /^[A-Za-z0-9._~-]+$/;
/** `:name` 单段参数；name 以字母开头 */
const HTTP_PARAM_SEGMENT_RE = /^:[A-Za-z][A-Za-z0-9_]*$/;
const CLI_PATH_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

const CLI_ARG_TYPES: readonly PluginCliArgType[] = [
  'object',
  'string',
  'number',
  'integer',
  'boolean',
  'array',
];
/** 只接受这些 JSON Schema 关键字；其余一律视为越界 */
const CLI_ARG_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'type',
  'description',
  'default',
  'enum',
  'required',
  'properties',
  'additionalProperties',
  'items',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'short',
  'positional',
]);
const CLI_ARG_RESERVED_NAMES: ReadonlySet<string> = new Set(['help', 'version', '__proto__']);
const CLI_ARG_MAX_DEPTH = 8;

function readEnum<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    fail('plugin_manifest_invalid', `${field} must be one of: ${allowed.join(' | ')}`);
  }
  return value as T;
}

function optionalFiniteNumber(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail('plugin_manifest_invalid', `${field} must be a finite number`);
  }
  return value;
}

function optionalNonNegativeInteger(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    fail('plugin_manifest_invalid', `${field} must be a non-negative integer`);
  }
  return value;
}

/** 限额字段只校验正整数；能否放宽由宿主 clamp（CONTRACT-0.48 §2） */
function optionalPositiveInteger(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    fail('plugin_manifest_invalid', `${field} must be a positive integer`);
  }
  return value;
}

/**
 * 解析插件 / 保留路由路径，返回参数名归一化后的形状（参数段 → `:`）。
 *
 * 规则：绝对路径；禁止空段、`.` / `..`、query / fragment、通配 `*`；
 * 参数必须是 `:name` 单段且同一路由内不重复。静态段与参数段形状不同，
 * 因此 `/hub/directory` 与 `/hub/:id` 不冲突（静态段优先的注册语义由宿主实现）。
 */
function parseHttpRoutePath(value: string, field: string): string {
  if (!value.startsWith('/')) {
    fail('plugin_manifest_invalid', `${field} must be an absolute path starting with "/"`);
  }
  if (value.includes('?') || value.includes('#')) {
    fail('plugin_manifest_invalid', `${field} must not contain a query or fragment`);
  }
  if (value.includes('*')) {
    fail('plugin_manifest_invalid', `${field} must not contain wildcards`);
  }
  if (value === '/') return '/';
  if (value.endsWith('/')) {
    fail('plugin_manifest_invalid', `${field} must not contain an empty segment`);
  }

  const params = new Set<string>();
  const shape: string[] = [];
  const segments = value.slice(1).split('/');
  for (const segment of segments) {
    if (segment === '') {
      fail('plugin_manifest_invalid', `${field} must not contain an empty segment`);
    }
    if (segment === '.' || segment === '..') {
      fail('plugin_manifest_invalid', `${field} must not contain "." or ".." segments`);
    }
    if (segment.startsWith(':')) {
      if (!HTTP_PARAM_SEGMENT_RE.test(segment)) {
        fail(
          'plugin_manifest_invalid',
          `${field} segment "${segment}" must be a ":name" single-segment parameter`,
        );
      }
      const name = segment.slice(1);
      if (params.has(name)) {
        fail('plugin_manifest_invalid', `${field} repeats parameter ":${name}"`);
      }
      params.add(name);
      shape.push(':');
      continue;
    }
    if (!HTTP_STATIC_SEGMENT_RE.test(segment)) {
      fail(
        'plugin_manifest_invalid',
        `${field} segment "${segment}" must match ${HTTP_STATIC_SEGMENT_RE.source}`,
      );
    }
    shape.push(segment);
  }
  return `/${shape.join('/')}`;
}

interface ReservedHttpRoutes {
  /** 精确形状 */
  exact: ReadonlySet<string>;
  /** 前缀子树基底（不含末尾 `/`） */
  prefixes: readonly string[];
}

/** 保留路由：精确条目 + `/*` 后缀前缀条目；从宿主路由表派生，不手写 */
function readReservedHttpRoutes(
  value: Iterable<string> | undefined,
): ReservedHttpRoutes | undefined {
  if (value === undefined) return undefined;
  const exact = new Set<string>();
  const prefixes: string[] = [];
  let index = 0;
  for (const route of value) {
    if (route.endsWith('/*')) {
      const base = route.slice(0, -2);
      prefixes.push(base === '' ? '/' : parseHttpRoutePath(base, `reservedHttpRoutes[${index}]`));
    } else {
      exact.add(parseHttpRoutePath(route, `reservedHttpRoutes[${index}]`));
    }
    index += 1;
  }
  return { exact, prefixes };
}

function isReservedHttpRoute(shape: string, reserved: ReservedHttpRoutes): boolean {
  if (reserved.exact.has(shape)) return true;
  return reserved.prefixes.some(
    (prefix) => prefix === '/' || shape === prefix || shape.startsWith(`${prefix}/`),
  );
}

function readHttp(
  value: unknown,
  reserved: ReservedHttpRoutes | undefined,
  pluginId: string,
  external: boolean,
): PluginHttpContribution[] {
  if (!Array.isArray(value)) fail('plugin_manifest_invalid', 'contributes.http must be an array');
  const seenIds = new Set<string>();
  const seenRoutes = new Set<string>();
  return value.map((item, index) => {
    const field = `contributes.http[${index}]`;
    if (!isRecord(item)) fail('plugin_manifest_invalid', `${field} must be an object`);

    const id = requireString(item.id, `${field}.id`);
    if (seenIds.has(id)) fail('plugin_manifest_invalid', `duplicate http id "${id}"`);
    seenIds.add(id);

    const method = readEnum(item.method, PLUGIN_HTTP_METHODS, `${field}.method`);
    const routePath = requireString(item.path, `${field}.path`);
    const shape = parseHttpRoutePath(routePath, `${field}.path`);
    const routeKey = `${method} ${shape}`;
    if (seenRoutes.has(routeKey)) {
      fail(
        'plugin_manifest_invalid',
        `${field} duplicates another route (same method and path shape: ${routeKey})`,
      );
    }
    seenRoutes.add(routeKey);
    // 0.48 M4：外部插件只能占用自己的 `/plugins/<own-id>/` 命名空间。
    const ownPrefix = `/plugins/${pluginId}/`;
    const ownNamespace = external && shape.startsWith(ownPrefix) && shape.length > ownPrefix.length;
    if (external && !ownNamespace) {
      fail(
        'plugin_manifest_invalid',
        `${field}.path "${routePath}" must match /plugins/${pluginId}/<segment>`,
      );
    }
    if (reserved !== undefined && !ownNamespace && isReservedHttpRoute(shape, reserved)) {
      fail(
        'plugin_manifest_invalid',
        `${field}.path "${routePath}" conflicts with a reserved host route`,
      );
    }
    // plugin-embed 契约 §2：`/plugins/<id>/ui/**` 是 embed 静态资源保留命名空间，
    // 动态路由不得占用首段 `ui`（防遮蔽静态服务 / 被平台代理误转发）。
    const ownUiPrefix = `/plugins/${pluginId}/ui`;
    if (shape === ownUiPrefix || shape.startsWith(`${ownUiPrefix}/`)) {
      fail(
        'plugin_manifest_invalid',
        `${field}.path "${routePath}" must not use the reserved "ui" segment under /plugins/${pluginId}/`,
      );
    }

    const auth =
      item.auth === undefined
        ? 'required'
        : readEnum(item.auth, PLUGIN_HTTP_AUTHS, `${field}.auth`);
    const scope =
      item.scope === undefined
        ? 'read'
        : readEnum(item.scope, PLUGIN_HTTP_SCOPES, `${field}.scope`);
    const responseModeRaw =
      item.responseMode === undefined
        ? undefined
        : readEnum(item.responseMode, PLUGIN_HTTP_RESPONSE_MODES, `${field}.responseMode`);

    // 0.48 M3：升级路由 fail-closed（CONTRACT-0.48 §3.2）。
    const upgrade =
      item.upgrade === undefined
        ? undefined
        : readEnum(item.upgrade, PLUGIN_HTTP_UPGRADES, `${field}.upgrade`);
    if (upgrade !== undefined) {
      if (method !== 'GET') {
        fail('plugin_manifest_invalid', `${field}.upgrade requires method "GET"`);
      }
      // 显式 buffered 与 WS 升级冲突；缺省按 stream 归一化（§3.1）。
      if (responseModeRaw === 'buffered') {
        fail(
          'plugin_manifest_invalid',
          `${field}.responseMode must not be "buffered" for upgrades`,
        );
      }
    }
    const responseMode =
      upgrade !== undefined ? (responseModeRaw ?? 'stream') : (responseModeRaw ?? 'buffered');

    const timeoutMs = optionalPositiveInteger(item.timeoutMs, `${field}.timeoutMs`);
    const maxBodyBytes = optionalPositiveInteger(item.maxBodyBytes, `${field}.maxBodyBytes`);
    const maxResponseBytes = optionalPositiveInteger(
      item.maxResponseBytes,
      `${field}.maxResponseBytes`,
    );
    const idleTimeoutMs = optionalPositiveInteger(item.idleTimeoutMs, `${field}.idleTimeoutMs`);
    const maxFrameBytes = optionalPositiveInteger(item.maxFrameBytes, `${field}.maxFrameBytes`);
    const maxConnections = optionalPositiveInteger(item.maxConnections, `${field}.maxConnections`);

    return {
      id,
      method,
      path: routePath,
      auth,
      scope,
      responseMode,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
      ...(maxResponseBytes !== undefined ? { maxResponseBytes } : {}),
      ...(upgrade !== undefined ? { upgrade } : {}),
      ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
      ...(maxFrameBytes !== undefined ? { maxFrameBytes } : {}),
      ...(maxConnections !== undefined ? { maxConnections } : {}),
    };
  });
}

function isJsonPrimitive(value: unknown): boolean {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

function validateCliArgName(name: string, field: string): void {
  if (name.startsWith('-')) {
    fail('plugin_manifest_invalid', `${field} "${name}" must not start with "-"`);
  }
  if (CLI_ARG_RESERVED_NAMES.has(name)) {
    fail('plugin_manifest_invalid', `${field} "${name}" is reserved`);
  }
}

/** fleet-compose D-2(a)：位置参规格校验（root 级；name 不得与 properties 键冲突） */
function readCliPositional(
  value: unknown,
  field: string,
  properties: Record<string, PluginCliArgsSchema> | undefined,
): PluginCliPositionalSpec {
  if (!isRecord(value)) fail('plugin_manifest_invalid', `${field} must be an object`);
  const name = requireString(value.name, `${field}.name`);
  validateCliArgName(name, `${field}.name`);
  if (properties !== undefined && Object.hasOwn(properties, name)) {
    fail('plugin_manifest_invalid', `${field}.name "${name}" collides with a property`);
  }
  const out: PluginCliPositionalSpec = { name };
  if (value.description !== undefined) {
    out.description = requireString(value.description, `${field}.description`);
  }
  if (value.items !== undefined) {
    out.items = readCliArgsSchema(value.items, `${field}.items`, 1);
  }
  const minItems = optionalNonNegativeInteger(value.minItems, `${field}.minItems`);
  const maxItems = optionalNonNegativeInteger(value.maxItems, `${field}.maxItems`);
  if (minItems !== undefined && maxItems !== undefined && minItems > maxItems) {
    fail('plugin_manifest_invalid', `${field}.minItems must not exceed maxItems`);
  }
  if (minItems !== undefined) out.minItems = minItems;
  if (maxItems !== undefined) out.maxItems = maxItems;
  if (value.required !== undefined) {
    if (typeof value.required !== 'boolean') {
      fail('plugin_manifest_invalid', `${field}.required must be a boolean`);
    }
    out.required = value.required;
  }
  return out;
}

/** 校验 CLI args 的 JSON Schema 子集；越界关键字 / 类型一律 fail-closed */
function readCliArgsSchema(value: unknown, field: string, depth = 0): PluginCliArgsSchema {
  if (depth > CLI_ARG_MAX_DEPTH) {
    fail(
      'plugin_manifest_invalid',
      `${field} is nested too deeply (max depth ${CLI_ARG_MAX_DEPTH})`,
    );
  }
  if (!isRecord(value)) fail('plugin_manifest_invalid', `${field} must be an object`);
  for (const key of Object.keys(value)) {
    if (!CLI_ARG_ALLOWED_KEYS.has(key)) {
      fail('plugin_manifest_invalid', `${field}.${key} is not in the CLI args schema subset`);
    }
  }

  const out: PluginCliArgsSchema = {};
  if (value.type !== undefined) out.type = readEnum(value.type, CLI_ARG_TYPES, `${field}.type`);
  if (value.description !== undefined) {
    if (typeof value.description !== 'string') {
      fail('plugin_manifest_invalid', `${field}.description must be a string`);
    }
    out.description = value.description;
  }
  if (value.default !== undefined) out.default = value.default;

  if (value.enum !== undefined) {
    if (!Array.isArray(value.enum) || value.enum.length === 0) {
      fail('plugin_manifest_invalid', `${field}.enum must be a non-empty array`);
    }
    value.enum.forEach((entry, index) => {
      if (!isJsonPrimitive(entry)) {
        fail(
          'plugin_manifest_invalid',
          `${field}.enum[${index}] must be a string, number, boolean, or null`,
        );
      }
    });
    out.enum = [...value.enum];
  }

  if (value.required !== undefined) {
    if (!Array.isArray(value.required)) {
      fail('plugin_manifest_invalid', `${field}.required must be an array of strings`);
    }
    out.required = value.required.map((name, index) => {
      const text = requireString(name, `${field}.required[${index}]`);
      validateCliArgName(text, `${field}.required[${index}]`);
      return text;
    });
  }

  if (value.properties !== undefined) {
    if (!isRecord(value.properties)) {
      fail('plugin_manifest_invalid', `${field}.properties must be an object`);
    }
    const properties: Record<string, PluginCliArgsSchema> = {};
    const seenShorts = new Set<string>();
    for (const [name, schema] of Object.entries(value.properties)) {
      validateCliArgName(name, `${field}.properties`);
      const property = readCliArgsSchema(schema, `${field}.properties.${name}`, depth + 1);
      if (property.short !== undefined) {
        if (seenShorts.has(property.short)) {
          fail(
            'plugin_manifest_invalid',
            `${field}.properties duplicate short flag "-${property.short}"`,
          );
        }
        seenShorts.add(property.short);
      }
      properties[name] = property;
    }
    out.properties = properties;
  }

  // fleet-compose D-2(a)：位置参仅 root 级；键名不得与 properties 冲突。
  if (value.positional !== undefined) {
    if (depth !== 0) {
      fail('plugin_manifest_invalid', `${field}.positional is only allowed at the args root`);
    }
    out.positional = readCliPositional(value.positional, `${field}.positional`, out.properties);
  }

  if (value.additionalProperties !== undefined) {
    if (typeof value.additionalProperties !== 'boolean') {
      fail('plugin_manifest_invalid', `${field}.additionalProperties must be a boolean`);
    }
    out.additionalProperties = value.additionalProperties;
  }

  // fleet-compose D-2(a)：短旗标仅 property 级（depth>=1），单字符字母。
  if (value.short !== undefined) {
    if (depth === 0) {
      fail('plugin_manifest_invalid', `${field}.short is only allowed on properties`);
    }
    if (typeof value.short !== 'string' || !/^[a-zA-Z]$/.test(value.short)) {
      fail('plugin_manifest_invalid', `${field}.short must be a single letter`);
    }
    out.short = value.short;
  }

  if (value.items !== undefined) {
    out.items = readCliArgsSchema(value.items, `${field}.items`, depth + 1);
  }

  const minimum = optionalFiniteNumber(value.minimum, `${field}.minimum`);
  const maximum = optionalFiniteNumber(value.maximum, `${field}.maximum`);
  if (minimum !== undefined && maximum !== undefined && minimum > maximum) {
    fail('plugin_manifest_invalid', `${field}.minimum must not exceed maximum`);
  }
  if (minimum !== undefined) out.minimum = minimum;
  if (maximum !== undefined) out.maximum = maximum;

  const minLength = optionalNonNegativeInteger(value.minLength, `${field}.minLength`);
  const maxLength = optionalNonNegativeInteger(value.maxLength, `${field}.maxLength`);
  if (minLength !== undefined && maxLength !== undefined && minLength > maxLength) {
    fail('plugin_manifest_invalid', `${field}.minLength must not exceed maxLength`);
  }
  if (minLength !== undefined) out.minLength = minLength;
  if (maxLength !== undefined) out.maxLength = maxLength;

  const minItems = optionalNonNegativeInteger(value.minItems, `${field}.minItems`);
  const maxItems = optionalNonNegativeInteger(value.maxItems, `${field}.maxItems`);
  if (minItems !== undefined && maxItems !== undefined && minItems > maxItems) {
    fail('plugin_manifest_invalid', `${field}.minItems must not exceed maxItems`);
  }
  if (minItems !== undefined) out.minItems = minItems;
  if (maxItems !== undefined) out.maxItems = maxItems;

  return out;
}

function readCli(
  value: unknown,
  pluginId: string,
  rpcNames: ReadonlySet<string>,
  external: boolean,
): PluginCliContribution[] {
  if (!Array.isArray(value)) fail('plugin_manifest_invalid', 'contributes.cli must be an array');
  const seenPaths = new Set<string>();
  return value.map((item, index) => {
    const field = `contributes.cli[${index}]`;
    if (!isRecord(item)) fail('plugin_manifest_invalid', `${field} must be an object`);

    const rawPath = item.path;
    if (!Array.isArray(rawPath) || rawPath.length === 0) {
      fail('plugin_manifest_invalid', `${field}.path must be a non-empty array`);
    }
    const cliPath = rawPath.map((segment, segmentIndex) => {
      const text = requireString(segment, `${field}.path[${segmentIndex}]`);
      if (!CLI_PATH_SEGMENT_RE.test(text)) {
        fail(
          'plugin_manifest_invalid',
          `${field}.path[${segmentIndex}] "${text}" must match ${CLI_PATH_SEGMENT_RE.source}`,
        );
      }
      return text;
    });
    if (cliPath[0] !== pluginId) {
      fail('plugin_manifest_invalid', `${field}.path[0] must equal plugin id "${pluginId}"`);
    }
    const pathKey = cliPath.join(' ');
    if (seenPaths.has(pathKey)) {
      fail('plugin_manifest_invalid', `duplicate cli path "${pathKey}"`);
    }
    seenPaths.add(pathKey);

    const description = optionalString(item.description, `${field}.description`);
    const execution =
      item.execution === undefined
        ? 'rpc'
        : readEnum(item.execution, ['rpc', 'local'] as const, `${field}.execution`);
    let entry: string | undefined;
    if (execution === 'local') {
      // K2 fail-closed：local 执行面仅 builtin（repo 源）插件可用；外部插件一律拒绝。
      if (external) {
        fail(
          'plugin_manifest_invalid',
          `${field}.execution "local" is only allowed for builtin (repo) plugins`,
        );
      }
      entry = requireString(item.entry, `${field}.entry`);
      if (!isSafeRelativePath(entry)) {
        fail(
          'plugin_manifest_invalid',
          `${field}.entry "${entry}" must be a relative path inside the plugin directory`,
        );
      }
    } else if (item.entry !== undefined) {
      fail('plugin_manifest_invalid', `${field}.entry requires execution "local"`);
    }
    // local：handler = entry 导出函数名（缺省 'run'），豁免 rpc 成员校验；rpc：原样必填+成员校验。
    const handler =
      execution === 'local' && item.handler === undefined
        ? 'run'
        : requireString(item.handler, `${field}.handler`);
    if (!PLUGIN_RPC_NAME_RE.test(handler)) {
      fail(
        'plugin_manifest_invalid',
        `${field}.handler "${handler}" must match ${PLUGIN_RPC_NAME_RE.source}`,
      );
    }
    if (execution === 'rpc' && !rpcNames.has(handler)) {
      fail(
        'plugin_manifest_invalid',
        `${field}.handler "${handler}" must have a matching contributes.rpc entry`,
      );
    }

    const args =
      item.args === undefined ? undefined : readCliArgsSchema(item.args, `${field}.args`);
    return {
      path: cliPath,
      ...(description !== undefined ? { description } : {}),
      ...(args !== undefined ? { args } : {}),
      handler,
      ...(item.execution === undefined ? {} : { execution }),
      ...(entry !== undefined ? { entry } : {}),
    };
  });
}

function readContributions(
  raw: unknown,
  permissions: PluginPermissions,
  pluginId: string,
  options: PluginManifestOptions,
  hasUiEmbed: boolean,
): PluginContributions | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) fail('plugin_manifest_invalid', 'contributes must be an object');

  const out: PluginContributions = {};
  if (raw.navGroups !== undefined) out.navGroups = readNavGroups(raw.navGroups, pluginId);
  if (raw.i18n !== undefined) out.i18n = readI18n(raw.i18n);
  if (raw.pages !== undefined) out.pages = readPages(raw.pages, pluginId, hasUiEmbed);
  if (raw.commands !== undefined) out.commands = readCommands(raw.commands);
  if (raw.settings !== undefined) out.settings = readSettings(raw.settings);
  if (raw.rpc !== undefined) out.rpc = readRpc(raw.rpc);
  if (raw.events !== undefined) {
    out.events = stringArray(raw.events, 'contributes.events');
  }
  if (raw.panels !== undefined) out.panels = readPanels(raw.panels);
  if (raw.toolbar !== undefined) out.toolbar = readToolbar(raw.toolbar, hasUiEmbed);
  if (raw.composer !== undefined) out.composer = readComposer(raw.composer, hasUiEmbed);
  if (raw.http !== undefined) {
    out.http = readHttp(
      raw.http,
      readReservedHttpRoutes(options.reservedHttpRoutes),
      pluginId,
      options.external === true,
    );
  }

  // 命令执行走 rpc：每个 command 必须有同名 rpc 方法（CONTRACT §2.2）。
  const rpcNames = new Set((out.rpc ?? []).map((entry) => entry.name));
  // CLI 命令：rpc 执行时 handler 必须是已声明的裸方法名（CONTRACT-0.48 §2）；
  // local 执行（fleet-compose C1）仅 builtin 插件，external fail-closed 在 readCli 内。
  if (raw.cli !== undefined) {
    out.cli = readCli(raw.cli, pluginId, rpcNames, options.external === true);
  }
  for (const command of out.commands ?? []) {
    if (!rpcNames.has(command.name)) {
      fail(
        'plugin_manifest_invalid',
        `contributes.commands "${command.name}" must have a matching contributes.rpc entry`,
      );
    }
  }

  // 订阅事件必须是 permissions.events 的子集（支持 `llm.*` 前缀模式）。
  for (const event of out.events ?? []) {
    if (!permissions.events.some((pattern) => globMatches(pattern, event))) {
      fail(
        'plugin_manifest_invalid',
        `contributes.events "${event}" is not allowed by permissions.events`,
      );
    }
  }

  return out;
}

function readDependencies(raw: unknown): PluginDependency {
  const empty: PluginDependency = { plugins: [], ordering: { after: [], before: [] } };
  if (raw === undefined) return empty;
  if (!isRecord(raw)) fail('plugin_manifest_invalid', 'dependencies must be an object');

  const plugins = raw.plugins === undefined ? [] : stringArray(raw.plugins, 'dependencies.plugins');
  let after: string[] = [];
  let before: string[] = [];
  if (raw.ordering !== undefined) {
    if (!isRecord(raw.ordering)) {
      fail('plugin_manifest_invalid', 'dependencies.ordering must be an object');
    }
    if (raw.ordering.after !== undefined) {
      after = stringArray(raw.ordering.after, 'dependencies.ordering.after');
    }
    if (raw.ordering.before !== undefined) {
      before = stringArray(raw.ordering.before, 'dependencies.ordering.before');
    }
  }
  return { plugins, ordering: { after, before } };
}

// ── 入口 ────────────────────────────────────────────────────────────────────

/**
 * `entry` 的必填性由执行形态决定：child 必须声明（spawn 要用），in-process 由
 * `package.json` 的 `exports` / `main` 解析，清单里不重复写（写了也照样做越界检查）。
 */
function readManifestEntry(raw: unknown, options: PluginManifestOptions): string {
  if (options.mode === 'in-process') {
    if (raw === undefined) return '';
    if (raw === '') return '';
    const entry = requireString(raw, 'entry');
    if (!isContainedPath(options.baseDir, entry)) {
      fail('plugin_manifest_invalid', 'entry must stay inside the plugin directory');
    }
    return entry;
  }
  const entry = requireString(raw, 'entry');
  if (!isContainedPath(options.baseDir, entry)) {
    fail('plugin_manifest_invalid', 'entry must stay inside the plugin directory');
  }
  return entry;
}

/** 解析并校验清单；失败抛 {@link PluginManifestValidationError} */
export function parsePluginManifest(raw: unknown, options: PluginManifestOptions): PluginManifest {
  if (!isRecord(raw)) fail('plugin_manifest_invalid', 'vessel manifest must be an object');

  const id = requireString(raw.id, 'id');
  if (!PLUGIN_ID_RE.test(id)) {
    fail('plugin_manifest_invalid', `id "${id}" must match ${PLUGIN_ID_RE.source}`);
  }
  const name = requireString(raw.name, 'name');
  const version = requireString(raw.version, 'version');
  if (!isValidSemver(version)) {
    fail(
      'plugin_manifest_invalid',
      `version "${version}" is not a valid semver (x.y.z with optional -prerelease/+build metadata)`,
    );
  }

  // engines.vessel 版本门禁只对外部插件生效（external: true，非 repo 源）。
  // 内置 / 自研插件与引擎同仓同步发布，恒兼容：engines 可选，声明了也只做形状
  // 校验、不做兼容性检查；外部插件保持必填 + fail-closed 版本保护。
  const external = options.external === true;
  let engines: { vessel: string } | undefined;
  if (external || raw.engines !== undefined) {
    if (!isRecord(raw.engines)) fail('plugin_manifest_invalid', 'engines must be an object');
    const vesselRange = requireString(raw.engines.vessel, 'engines.vessel');
    const parsedRange = parseVersionRange(vesselRange);
    if (!parsedRange) {
      fail(
        'plugin_manifest_invalid',
        `engines.vessel "${vesselRange}" is unsupported (use >=x.y / >=x.y.z comparators or ^x.y / ~x.y)`,
      );
    }
    if (external) {
      const currentVersion = options.vesselVersion ?? readPackageVersion();
      const current = parseSemver(currentVersion);
      if (
        current &&
        !parsedRange.some((alternative) =>
          alternative.every((comparator) => satisfiesComparator(current, comparator)),
        )
      ) {
        fail(
          'plugin_version_incompatible',
          `plugin "${id}" requires vessel ${vesselRange}, current ${currentVersion}`,
        );
      }
    }
    engines = { vessel: vesselRange };
  }

  const entry = readManifestEntry(raw.entry, options);

  let side: PluginSide = 'both';
  if (raw.side !== undefined) {
    if (raw.side !== 'backend' && raw.side !== 'ui' && raw.side !== 'both') {
      fail('plugin_manifest_invalid', 'side must be backend | ui | both');
    }
    side = raw.side;
  }

  const description = optionalString(raw.description, 'description');

  // 航司装配边界（airline S1）：纯管理插件标记；非 boolean 声明 fail-closed。
  let managementOnly = false;
  if (raw.managementOnly !== undefined) {
    if (typeof raw.managementOnly !== 'boolean') {
      fail('plugin_manifest_invalid', 'managementOnly must be a boolean');
    }
    managementOnly = raw.managementOnly;
  }

  let ui: { dir: string; embed?: PluginUiEmbed } | undefined;
  if (raw.ui !== undefined) {
    if (!isRecord(raw.ui)) fail('plugin_manifest_invalid', 'ui must be an object');
    const dir = requireString(raw.ui.dir, 'ui.dir');
    if (!isContainedPath(options.baseDir, dir)) {
      fail('plugin_manifest_invalid', 'ui.dir must stay inside the plugin directory');
    }
    ui = { dir };
    // plugin-embed 契约 §2：ui.embed 声明内嵌 React UI（additive，fail-closed）。
    if (raw.ui.embed !== undefined) {
      if (!isRecord(raw.ui.embed)) fail('plugin_manifest_invalid', 'ui.embed must be an object');
      const entry = requireString(raw.ui.embed.entry, 'ui.embed.entry');
      if (!entry.endsWith('.mjs') || !isSafeRelativePath(entry)) {
        fail(
          'plugin_manifest_invalid',
          'ui.embed.entry must be a relative .mjs path inside ui.dir',
        );
      }
      const css = optionalString(raw.ui.embed.css, 'ui.embed.css');
      if (css !== undefined && (!css.endsWith('.css') || !isSafeRelativePath(css))) {
        fail('plugin_manifest_invalid', 'ui.embed.css must be a relative .css path inside ui.dir');
      }
      if (!isRecord(raw.ui.embed.runtime)) {
        fail('plugin_manifest_invalid', 'ui.embed.runtime must be an object');
      }
      const react = requireString(raw.ui.embed.runtime.react, 'ui.embed.runtime.react');
      const sdk = requireString(raw.ui.embed.runtime.sdk, 'ui.embed.runtime.sdk');
      if (parseVersionRange(react) === null) {
        fail(
          'plugin_manifest_invalid',
          `ui.embed.runtime.react "${react}" is not a supported semver range`,
        );
      }
      if (parseVersionRange(sdk) === null) {
        fail(
          'plugin_manifest_invalid',
          `ui.embed.runtime.sdk "${sdk}" is not a supported semver range`,
        );
      }
      ui.embed = { entry, ...(css !== undefined ? { css } : {}), runtime: { react, sdk } };
    }
  }

  const activationEvents =
    raw.activationEvents === undefined ? [] : stringArray(raw.activationEvents, 'activationEvents');

  // 插件 id 就是 CLI 命名空间首段：不得占用内置命令名（CONTRACT-0.48 §2）。
  if (options.reservedCliNames !== undefined && new Set(options.reservedCliNames).has(id)) {
    fail('plugin_manifest_invalid', `id "${id}" conflicts with a built-in CLI command`);
  }

  const permissions = readPermissions(raw.permissions);
  const contributes = readContributions(
    raw.contributes,
    permissions,
    id,
    options,
    ui?.embed !== undefined,
  );
  const dependencies = readDependencies(raw.dependencies);

  // 0.51：宿主作用域与端口。三条交叉校验都是 fail-closed，失败即不加载代码。
  const scope = readScope(raw.scope);
  if (options.mode !== 'in-process' && scope === 'member') {
    // child 没有 body 宿主：给它端口等于开一条反向 RPC 通道（报告 §2.7）。
    // 这条同时挡掉「有 vessel.entry 的包声明 scope: 'member'」。
    fail(
      'plugin_manifest_invalid',
      "scope 'member' requires an in-process plugin (child plugins run in a separate process and have no member body)",
    );
  }
  if (permissions.ports.length > 0 && scope !== 'member') {
    // 端口只属于成员身体：node 作用域的插件拿不到 body，申请端口是没有对象的请求，
    // 静默忽略会让「声明过才给」变成空话 —— 直接拒绝。
    fail(
      'plugin_manifest_invalid',
      "permissions.ports is only allowed with scope 'member' (ports are bound to a member body)",
    );
  }

  if (raw.override !== undefined && typeof raw.override !== 'boolean') {
    fail('plugin_manifest_invalid', 'override must be a boolean');
  }

  // per-capability 生命周期声明（additive 可选）：每个能力只认 hot|restart。
  // 形状非法 fail-closed；语义约束（只允许更保守）由宿主推导层 reconcile，不在这里。
  let lifecycle: PluginManifest['lifecycle'];
  if (raw.lifecycle !== undefined) {
    if (!isRecord(raw.lifecycle)) fail('plugin_manifest_invalid', 'lifecycle must be an object');
    const parsed: NonNullable<PluginManifest['lifecycle']> = {};
    for (const capability of ['toggle', 'settings', 'code'] as const) {
      const value = (raw.lifecycle as Record<string, unknown>)[capability];
      if (value === undefined) continue;
      if (value !== 'hot' && value !== 'restart') {
        fail('plugin_manifest_invalid', `lifecycle.${capability} must be "hot" or "restart"`);
      }
      parsed[capability] = value;
    }
    lifecycle = parsed;
  }

  if (options.knownPluginIds !== undefined) {
    const known = new Set(options.knownPluginIds);
    for (const dependency of dependencies.plugins) {
      if (!known.has(dependency)) {
        fail(
          'plugin_dependency_missing',
          `plugin "${id}" depends on missing plugin "${dependency}"`,
        );
      }
    }
  }

  return {
    id,
    name,
    version,
    ...(engines !== undefined ? { engines } : {}),
    ...(description !== undefined ? { description } : {}),
    side,
    scope,
    entry,
    ...(ui !== undefined ? { ui } : {}),
    activationEvents,
    ...(contributes !== undefined ? { contributes } : {}),
    permissions,
    dependencies,
    ...(raw.override === true ? { override: true } : {}),
    ...(managementOnly ? { managementOnly: true } : {}),
    ...(lifecycle !== undefined ? { lifecycle } : {}),
  };
}

/** 非抛出版本：解析 / 校验失败返回 `{ ok: false, error }` */
export function validatePluginManifest(
  raw: unknown,
  options: PluginManifestOptions,
): PluginManifestValidation {
  try {
    return { ok: true, manifest: parsePluginManifest(raw, options) };
  } catch (error) {
    if (error instanceof PluginManifestValidationError) return { ok: false, error };
    throw error;
  }
}
