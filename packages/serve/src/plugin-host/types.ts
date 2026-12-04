/**
 * 体验型 plugin 宿主契约的结构镜像（CONTRACT-0.43）。
 *
 * 这里**不** import `src/`（loader / manifest parser）也不 import core 的 plugin 类型：
 * assembly 把已解析、已校验的 descriptor 注入进来，serve 只消费结构字段。
 * 做法与 `metrics.ts` 的 `MetricsSnapshot` 镜像一致。
 *
 * @module @vessel-agent/serve/plugin-host
 */

import type { RpcDynamicMethodSource } from '../rpc.js';
import type { PluginHttpDeclaration } from './http.js';

/** 错误码（CONTRACT-0.43 §8；日志 / 状态用，不是 RPC 信封 code） */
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

/** 运行状态（`vessel plugin list` 的 status 列） */
export type PluginRuntimeStatus =
  | 'disabled'
  | 'invalid'
  | 'inactive'
  | 'starting'
  | 'active'
  | 'unhealthy'
  | 'stopped';

/** manifest 的 side 字段 */
export type PluginSide = 'backend' | 'ui' | 'both';

/**
 * 核心导航分组 key（稳定，不随 i18n 变化）；plugin 不可占用这些 id。
 * E6：chat / network / runs / integrations / status 也是核心分组。
 */
export const PLUGIN_BUILTIN_NAV = [
  'chat',
  'network',
  'runs',
  'integrations',
  'status',
  'top',
  'plugins',
  'observe',
  'settings',
] as const;

/** 内置导航分组 id */
export type PluginBuiltinNav = (typeof PLUGIN_BUILTIN_NAV)[number];

/**
 * 页面导航分区：内置分组或本 plugin 自己的 `plugin:<pluginId>`。
 * 跨 plugin 分组由运行时校验拒绝（`plugin_manifest_invalid`）。
 */
export type PluginNav = PluginBuiltinNav | `plugin:${string}`;

/** web 现有图标白名单（CONTRACT-0.43 §2.9；不接受任意 SVG）。 */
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
  // GAP-4 图标对等：回形针（toolbar 附件语义；与 src/plugin/plugin-manifest 同口径）。
  'attach',
] as const;

/** 白名单图标名 */
export type PluginIconName = (typeof PLUGIN_ICON_NAMES)[number];

/** 支持的插件私有 i18n locale（CONTRACT-0.43 §2.11 E9）。 */
export const PLUGIN_I18N_LOCALES = ['en', 'zh-CN'] as const;

export type PluginLocale = (typeof PLUGIN_I18N_LOCALES)[number];

/** 插件私有字典：按 locale 保存，不合并宿主 catalog。 */
export type PluginI18n = Partial<Record<PluginLocale, Record<string, string>>>;

/** `contributes.navGroups[]`（v1 每个 plugin 最多一个） */
export interface PluginNavGroup {
  /** 必须是 `plugin:<pluginId>`。 */
  id: string;
  title: string;
  /** i18n key（可选）；title 仍是 fallback。 */
  titleKey?: string;
  icon?: PluginIconName;
  order?: number;
}

/**
 * plugin-embed 契约 §2：`ui.embed` 声明（manifest 侧已校验，这里结构镜像）。
 * entry / css 相对 `ui.dir`；runtime 是 semver range。
 */
export interface PluginUiEmbed {
  entry: string;
  css?: string;
  runtime: { react: string; sdk: string };
}

/** 静态 UI 挂载点 */
export interface PluginStaticMount {
  /** manifest id */
  id: string;
  /** 已解析的绝对路径；资产只从这里向下取。 */
  uiDir: string;
  /** plugin-embed 契约 §5：embed 入口（相对 uiDir）；响应 no-cache。 */
  embedEntry?: string;
  /** plugin-embed 契约 §5：embed CSS（相对 uiDir）；响应 no-cache。 */
  embedCss?: string;
}

/** `contributes.pages[]` */
export interface PluginPageContribution {
  id: string;
  title: string;
  /** i18n key（可选）；与 title 一起透传到 plugins.list contributions。 */
  titleKey?: string;
  nav?: PluginNav;
  icon?: PluginIconName;
  order?: number;
  /** 相对 `ui.dir` 的入口文件。 */
  entry: string;
  /** plugin-embed 契约 §2：embed 模块的具名导出组件（embedded 档）。 */
  component?: string;
}

/** `contributes.panels[]` */
export interface PluginPanelContribution {
  slot: string;
  id: string;
  title?: string;
  order?: number;
  entry: string;
}

/**
 * `contributes.toolbar[]`（0.51 additive）：输入框工具栏的 declarative 按钮。
 *
 * 没有 `entry`：插件不挂 iframe，只声明 id + 文案。点击三档：action（插件
 * embed 具名导出，宿主注入端口调用）/ menu（RPC 绑定菜单）/ 缺省宿主按 id 映射。
 */
export interface PluginToolbarContribution {
  slot: string;
  id: string;
  label: string;
  titleKey?: string;
  icon?: PluginIconName;
  order?: number;
  /** 通用 RPC 绑定菜单（additive，q-thinking-plugin P3）；缺省 = 普通按钮。 */
  menu?: PluginToolbarMenu;
  /**
   * 插件自持点击动作（file-ref P3 additive）：embed 具名导出函数名，与 menu
   * 互斥，须 JS 标识符形状 + ui.embed（fail-closed，与 composer handler 同款）。
   */
  action?: string;
}

/** 菜单档位项（additive）。 */
export interface PluginToolbarMenuItem {
  value: string;
  labelKey?: string;
  label?: string;
}

/** 通用 RPC 绑定菜单契约（additive；read/write 须在本插件 rpc 白名单且权限匹配）。 */
export interface PluginToolbarMenu {
  read: string;
  write: string;
  valueKey: string;
  sessionScoped?: boolean;
  items: PluginToolbarMenuItem[];
}

/** `contributes.commands[]` */
export interface PluginCommandContribution {
  name: string;
  title: string;
}

/** `contributes.rpc[]` */
export interface PluginRpcContribution {
  /** 只能是 `[a-z][a-z0-9_-]*`；宿主拼接为 `plugin.<id>.<name>`。 */
  name: string;
  description?: string;
  /** 调用方权限；缺省 read（contract §2.4 / §2.12 E10）。 */
  permission?: 'read' | 'write';
}

/**
 * TI5-5 additive：`plugins.list` rpc wire 的对象条目（携带调用方权限）。
 * 只在 permission='write' 时发射；read / 缺省仍是 bare string（E1 canonical）。
 * web 读侧双形状容忍（string 缺省 read，对象读 permission）。
 */
export interface PluginRpcWireEntry {
  name: string;
  permission?: 'read' | 'write';
}

/** `contributes`（只保留宿主需要的键） */
export interface PluginManifestContributions {
  /** 插件私有字典；只允许 en / zh-CN。 */
  i18n?: PluginI18n;
  /** v1 最多一个自定义分组：`plugin:<pluginId>`。 */
  navGroups?: PluginNavGroup[];
  pages?: PluginPageContribution[];
  panels?: PluginPanelContribution[];
  toolbar?: PluginToolbarContribution[];
  /** file-ref-ux additive：输入框内嵌贡献（refs / drop / link 槽）。 */
  composer?: Array<{
    slot: string;
    scheme?: string;
    component?: string;
    handler?: string;
    order?: number;
  }>;
  commands?: PluginCommandContribution[];
  rpc?: PluginRpcContribution[];
  events?: string[];
  settings?: Record<string, unknown>;
  /** 0.48 M1：插件 HTTP 路由声明（CONTRACT-0.48 §2）。 */
  http?: PluginHttpDeclaration[];
}

/** `permissions` */
export interface PluginPermissions {
  fs?: string[];
  net?: string[];
  process?: boolean;
  secrets?: boolean;
  events?: string[];
  rpc?: string[];
}

/** 依赖声明（校验由 loader 负责，宿主只读取覆盖顺序） */
export interface PluginDependencies {
  plugins?: string[];
  ordering?: { after?: string[]; before?: string[] };
}

/**
 * 已由 loader 解析 / 校验的 plugin 描述。
 *
 * `pluginDir` / `entry` / `uiDir` 都是**绝对路径**，由 loader 经 realpath 解析；
 * 宿主仍会对 entry / uiDir 做 containment 复检（fail-closed）。
 */
export interface PluginDescriptor {
  id: string;
  name: string;
  version: string;
  side?: PluginSide;
  /**
   * 航司装配边界（airline S1，设计稿 §2）：纯管理插件标记（manifest 透传，additive）。
   * 管理面分类对宿主可见；执行面安装闸在装配层（loader descriptor →
   * installPluginsIntoHost 名单），child 宿主行为零变化（本就不进执行 pluginHost）。
   * 不进 reload 指纹（分类标记非运行参数，变更不触发子进程重激活）。
   */
  managementOnly?: boolean;
  /** 子进程入口（绝对路径，Bun 可直接执行的 TS / JS）。 */
  entry: string;
  /** plugin 包根目录（绝对路径，作为子进程 cwd）。 */
  pluginDir: string;
  /** 静态 UI 目录（绝对路径，可选）。 */
  uiDir?: string;
  /** plugin-embed 契约 §2：manifest `ui.embed`（assembly 透传，可选）。 */
  uiEmbed?: PluginUiEmbed;
  /**
   * plugin-embed 契约 §1：config `plugins[].trust_ui`（assembly 透传）。
   * 缺省 = isolated；builtin 不看它（descriptor.builtin 直接 embedded）。
   */
  trustUi?: 'embedded';
  activationEvents?: string[];
  contributes?: PluginManifestContributions;
  permissions?: PluginPermissions;
  dependencies?: PluginDependencies;
  /** 初始启用状态；缺省 true。 */
  enabled?: boolean;
  /** 内置插件（随 release 发布，可信）；`auth: none/plugin` 只允许内置。 */
  builtin?: boolean;
  /**
   * 已解析的 settings 值（config `plugins[].config`，assembly 透传）。
   * q-plugin-lifecycle §6.5 P2：进 reload 指纹 —— settings 变化 → 指纹变 → 子进程
   * 重激活（spawn 期 env 注入新值），child settings 转热（非 gateway 重启）。
   * 与 `contributes.settings`（schema）不同：这是用户配置的实际值。
   */
  settings?: Record<string, unknown>;
}

/** `plugins.list` 的 E1 渲染字段（contract §2.7） */
export interface PluginRenderContributions {
  /** E5：自定义分组（v1 最多一个），按 order 升序。 */
  navGroups: Array<{
    id: string;
    title: string;
    titleKey?: string;
    icon?: PluginIconName;
    order: number;
  }>;
  /** 校验后的插件私有字典（原样透传；插件作用域，不合并宿主 catalog）。 */
  i18n?: PluginI18n;
  pages: Array<{
    id: string;
    title: string;
    titleKey?: string;
    nav: PluginNav;
    icon?: PluginIconName;
    order: number;
    entry: string;
    route: string;
    /** plugin-embed 契约 §3：embed 具名导出组件（additive）。 */
    component?: string;
  }>;
  panels: Array<{
    slot: string;
    id: string;
    title?: string;
    order: number;
    entry: string;
    route: string;
  }>;
  /** 0.51 additive：输入框工具栏声明（declarative，无 entry）。 */
  toolbar: Array<{
    slot: string;
    id: string;
    label: string;
    titleKey?: string;
    icon?: PluginIconName;
    order: number;
    menu?: PluginToolbarMenu;
    /** file-ref P3 additive：插件自持点击动作（embed 具名导出）。 */
    action?: string;
  }>;
  /** file-ref-ux additive：输入框内嵌贡献（refs / drop / link 槽；embed 组件/处理器）。 */
  composer?: Array<{
    slot: string;
    scheme?: string;
    component?: string;
    handler?: string;
    order: number;
  }>;
  commands: Array<{ name: string; title: string }>;
  /**
   * E1 amendment：bare RPC 方法名，供 web iframe bridge 做白名单。
   * TI5-5 additive：write 方法发 `{name, permission:'write'}` 对象携带权限真相
   * （web toolbarMenuOf 的 write 校验需要）；read / 缺省方法保持 bare string
   * （E1 canonical 逐字节不变）。旧 string-only 消费方对对象条目 fail-closed
   * 跳过——它们缺省 read，本来就不该调 write 方法。
   */
  rpc: Array<string | PluginRpcWireEntry>;
  /**
   * S3 additive（vscode-settings-design §4.2）：manifest contributes.settings
   * 的 UI 元数据 spec（loader 已校验形状，原样透传，同 i18n 处理方式）。
   * 旧 gateway 不返回 → Web 归一化得空数组 → 扩展组不渲染。
   */
  settings?: Record<string, PluginSettingSpec>;
}

/**
 * 插件设置项 spec（§4.1）：现状 {type, description?, default?} 继续合法；
 * 扩展字段全部可选。object/array 仍只读；嵌套 schema 不支持（v1 扁平）。
 */
export interface PluginSettingSpec {
  type?: string;
  title?: string;
  titleKey?: string;
  description?: string;
  descriptionKey?: string;
  default?: unknown;
  enum?: string[];
  keywords?: string[];
  order?: number;
  minimum?: number;
  maximum?: number;
}

/** `plugins.reload` 的单项失败（只影响该 plugin）。 */
export interface PluginReloadError {
  id: string;
  code: PluginErrorCode;
  message: string;
}

/** `plugins.reload` 结果（CONTRACT-0.43 §2.8）。 */
export interface PluginReloadResult {
  added: string[];
  removed: string[];
  changed: string[];
  /** reload 结束后处于 active 的 plugin id。 */
  active: string[];
  errors: PluginReloadError[];
  /** 同时发现 in-process 能力插件时由 assembly 置位；不谎报已重载。 */
  restart_required?: boolean;
}

/** `plugin.changed` 的 payload：`plugins.list` 形状的贡献快照。 */
export interface PluginContributionsSnapshot {
  plugins: Array<{
    name: string;
    enabled: boolean;
    contributions?: PluginRenderContributions;
  }>;
}

/** 插件运行模式（E10 元数据）。 */
export type PluginMode = 'in-process' | 'child';

/**
 * per-capability 生命周期（q-plugin-lifecycle §6.1）的结构镜像。
 * 真源由装配层推导（宿主 install 期注册面审计 + manifest 保守声明）注入；
 * serve 只消费结构字段，不 import `src/`。每个能力：hot = 热应用即生效；restart = 需重启。
 */
export interface PluginLifecycleProfile {
  toggle: 'hot' | 'restart';
  settings: 'hot' | 'restart';
  code: 'hot' | 'restart';
}

/** `plugins.list[].status` 允许的对外值（不含瞬态 starting/stopped）。 */
export type PluginListStatus = 'inactive' | 'active' | 'unhealthy' | 'disabled' | 'invalid';

/** plugin-embed 契约 §1：UI 信任档（服务端计算，前端只消费）。 */
export type PluginUiTrust = 'embedded' | 'isolated';

/** `plugins.list` 每项的运行时元数据（additive）。 */
export interface PluginListMetadata {
  version?: string;
  mode?: PluginMode;
  status?: PluginListStatus;
  /**
   * TI5-6 additive：插件持久化 config 快照（config `plugins[].config` 原值，
   * 不含 manifest default）。web 设置弹窗回显 + 写确认消费（PluginListItem.config）。
   * 无持久化值时整字段缺省（旧客户端忽略）。
   */
  config?: Record<string, unknown>;
  /** plugin-embed 契约 §3：没有 ui.embed 的插件三字段缺省。 */
  ui_trust?: PluginUiTrust;
  ui_bundle_hash?: string;
  ui_embed?: PluginUiEmbed;
}

/** 单个 plugin 的可观测状态 */
export interface PluginStatusEntry {
  id: string;
  status: PluginRuntimeStatus;
  enabled: boolean;
  /** manifest version（E10）。 */
  version?: string;
  /** 运行模式（E10）：体验型 child 条目 = 'child'；in-process 能力插件 = 'in-process'。 */
  mode?: PluginMode;
  /** 最近一次失败码；成功启动 / 停止后清理。 */
  error?: PluginErrorCode;
  /** 最近一次失败的说明（不含密钥 / 事件正文）。 */
  message?: string;
  /** 限流丢弃的事件总数（CONTRACT-0.43 §2.5）。 */
  events_dropped: number;
  /** 当前 restart 窗口内已重启次数。 */
  restarts: number;
  /**
   * TI5-6 additive：持久化 config 快照（内部字段；pluginListMetadata 映射到
   * wire `config`）。优先 settingsFor 活配置读端口（写后新鲜），无端口回退
   * descriptor.settings（启动快照）。无持久化值时缺省。
   */
  config?: Record<string, unknown>;
  /**
   * plugin-embed 契约 §3：descriptor 加载 / reload 时计算的 embed 信任态
   * （内部字段；pluginListMetadata 映射到 wire）。无 ui.embed / embedRoot
   * 不可读时缺省（fail-closed）。
   */
  ui_trust?: PluginUiTrust;
  ui_bundle_hash?: string;
  ui_embed?: PluginUiEmbed;
}

/** 已脱敏、已 DTO 化的事件（`plugin.event` 的 params） */
export interface PluginEventDto {
  type: string;
  ts: number;
  data: Record<string, unknown>;
}

/** 可注入的单流事件源（gateway hub / 测试 fake） */
export interface PluginEventSource {
  subscribe(handler: (event: PluginEventDto) => void): () => void;
}

/**
 * gateway 只依赖这个窄接口；实现见 `PluginHostManager`。
 * `rpc` 接入 canonical dispatcher 的动态解析面。
 */
export interface PluginHostManagerLike {
  readonly rpc: RpcDynamicMethodSource;
  /**
   * 运行时状态；gateway 用 version/mode/status 填充 plugins.list 元数据。
   * 双轨：child entries + 已登记的 in-process 能力插件。
   */
  statuses(): PluginStatusEntry[];
  /**
   * 懒激活：首次页面 / RPC 访问时调用；active 时 no-op，
   * disabled / invalid 抛契约错误。v1 不做预激活。
   * in-process 插件登记即激活：enabled no-op，disabled 抛契约错误。
   */
  ensureActive(id: string): Promise<void>;
  /** plugin id → 渲染字段；只含 enabled 的体验型 plugin。 */
  contributionsFor(): Record<string, PluginRenderContributions>;
  /**
   * S4（vscode-settings-design §4.4）：写路径用的 settings spec + 运行模式。
   * q-plugin-lifecycle §6.5 P2 后 child settings 也热应用：settings 值进 reload 指纹，
   * 改 settings → 子进程重激活（spawn 期 env 注入新值），无需重启 gateway。
   * 未登记的插件返回 undefined（方法层报 not_found）。
   */
  settingSpecFor?(
    id: string,
  ): { settings: Record<string, unknown>; mode: 'in-process' | 'child' } | undefined;
  /** 当前 enabled、且声明了 ui.dir 的静态挂载。 */
  staticMounts(): PluginStaticMount[];
  /** 由 gateway 用 hub 构造的事件源注入；替换旧源并重订阅 active plugin。 */
  attachEventSource(source: PluginEventSource): void;
}
