/**
 * UI 域配置：状态栏 / 详略 / 地址样式 / 消息可见性 / 深度配色。
 * W1-4 纯移动自 types.ts（L1199-1352），零行为变更。
 */

/** 状态栏位置（0.13）：top / bottom / both / none */
export type UiStatusBars = 'top' | 'bottom' | 'both' | 'none';

/** UI 输出详略（0.14；默认 normal） */
export type UiVerbosity = 'minimal' | 'normal' | 'debug';

/** 错误展示层级（0.14；默认 user） */
export type UiErrorLevel = 'user' | 'all';

/**
 * 地址显示风格（q-addr-display；默认 name）。
 * name = 各段能用名就用名；compact = principal 名 + node 短 id + team 名；
 * full = 各段原样（full uuid）。只影响显示层，路由地址恒 canonical full-id。
 * 值与 `packages/agent/src/address-display.ts` 的 ADDRESS_STYLES 同步
 * （config 包不依赖 agent 包，方向是 core ← packages ← src，两处都是 leaf 定义）。
 */
export type UiAddressStyle = 'name' | 'compact' | 'full';

/**
 * 消息显示（q-msg-visibility）：时间线七类消息里可配置的五类，每类独立 toggle。
 * 用户消息 / AI 正文恒显，不在此列。缺省值 = 现行默认行为（未配置不改变观感）。
 *
 * 兼容映射：`system` 未配置时回退旧键 `ui.showInternalEvents`（存量配置无损）；
 * 解析口在 Web `state/message-visibility.ts`。**消费方并非都走该解析口**（如实注记，
 * q-single-source-derive ①F4）：TUI `errors-command.ts` resolveErrorLevel 持同一兼容
 * 映射的独立副本（现态一致，漂移风险；共享纯叶收敛另批），Web `display-settings.ts`
 * 特键回显亦自读旧键（③F9 另批）。
 */
export interface MessageVisibilityConfig {
  /**
   * 思考过程 —— **retired**（q-reasoning-truth-source-unify，用户裁定单一真相源）。
   * 思考显隐的唯一真相源是 `ui.showReasoning`（默认 false，ADR-077 opt-in；
   * backend includeReasoning 与 Web 渲染同读它，热应用免 restart）。
   * 本键不再被任何消费方读取；仅保留 schema 兼容存量配置（未知键是校验 error，
   * 删键会破坏存量；showInternalEvents 先例同口径）。
   */
  reasoning?: boolean;
  /** 工具卡片（默认 true）。关闭 ≡ minimal 对工具的处理：失败卡仍显（失败永不静默）。 */
  tools?: boolean;
  /** 环境信息卡（`vessel:notice`；默认 true）。 */
  environment?: boolean;
  /** 来源卡（`vessel:source`；默认 true）。被 agent 卡吸收的折叠路径不受影响。 */
  source?: boolean;
  /** 系统信息（默认 false）。未配置时回退 `ui.showInternalEvents`；verbosity debug 仍一并放开。 */
  system?: boolean;
}

/**
 * 会话卡地址子标题的树深度配色（depth-color；YAML 键 `depth_color`）。
 *
 * 算法：`hue(depth) = (rootHue + depth × hueStep) mod 360`（黄金角轮转，无限不饱和），
 * 颜色 = OKLCH(L_theme, C_theme, hue)，浏览器原生 `oklch()` 自带 gamut 映射（保 L/H 降 C）。
 * 全部可选、缺省即现状锚点：light depth0 逐字节 = 现 accent-ink #086b56（零回归）。
 *
 * L 值域是**对比度护栏**（WCAG AA ≥4.5:1，全 360 色相 × 全 C 值域实证）：light ≤0.51、dark ≥0.73；
 * 非法值由 validator / config.set 拒绝（invalid_params），不依赖 UI 提示。
 * C 值域 [0, 0.37]：gamut 映射只降 C 不动 L，对比度包络不变。
 */
export interface UiDepthColorConfig {
  /** 总开关（默认 true）；false = 全部地址档回 accent-ink（现状）。 */
  enabled?: boolean;
  /** 根色相（度，[0, 360)；默认 172.6 = 现 accent-ink 两档实测色相）。 */
  rootHue?: number;
  /** 每层色相步进（度，[0, 360]；默认 137.508 ≈ 黄金角 360/φ²；0/360 = 不轮转）。 */
  hueStep?: number;
  /** light 档 OKLCH L（[0.30, 0.51]；默认 0.4714 = 现 accent-ink 精确 L）。 */
  lightnessLight?: number;
  /** light 档 OKLCH C（[0, 0.37]；默认 0.0887 = 现 accent-ink 精确 C）。 */
  chromaLight?: number;
  /** dark 档 OKLCH L（[0.73, 0.95]；默认 0.85，区分度优先 D2；下界 0.73 由全 C 值域压力实证锁定）。 */
  lightnessDark?: number;
  /** dark 档 OKLCH C（[0, 0.37]；默认 0.13）。 */
  chromaDark?: number;
}

/** UI 配置（0.8.5；0.11 clearOnStart；0.11.1 showReasoning；0.13 statusBars；0.14 可见性；0.15 askUser） */
export interface UiConfig {
  /** UI 语言；'zh-CN' | 'en'，非法值由消费方归一化回退 */
  language?: string;
  /**
   * 输出详略（0.14；默认 normal）。
   * minimal = 只保留结果，normal = 现有行为，debug = 额外诊断。
   */
  verbosity?: UiVerbosity;
  /**
   * 是否在事件流中展示 `llm.request` / `hook.*` / `agent.*` 等内部事件
   * （0.14；默认 false，保持 0.13 行为）。
   *
   * q-msg-visibility 起由 `messageVisibility.system` 接管（未配置新键时本键继续生效，
   * 兼容映射见 MessageVisibilityConfig）；本键保留给存量配置与脚本写路径。
   */
  showInternalEvents?: boolean;
  /**
   * 消息显示（q-msg-visibility；YAML 键 `message_visibility`）：消息独立 toggle。
   * `system` 未配置时回退 `showInternalEvents`；`reasoning` retired
   * （q-reasoning-truth-source-unify：单一真相源 ui.showReasoning，本块不再消费）。
   */
  messageVisibility?: MessageVisibilityConfig;
  /**
   * 列表里是否展示「已归档 Team / 已停用 agent」（0.51；默认 false = 隐藏）。
   *
   * 为什么默认隐藏：这两类对象都是「等待被 prune 移除」的残留物，默认视图里列出来
   * 只会拉长扫描路径。隐藏**不是**删除：直接 URL 仍可打开（打开时带待移除提示），
   * 打开这个开关后它们回到列表并带「已归档 · 待移除 / 已停用 · 待移除」标记。
   */
  showArchived?: boolean;
  /**
   * 会话卡片列表是否展示「已退休会话」（q-retired-session-toggle；默认 false = 隐藏）。
   *
   * 退休会话 = rotate 之前的旧身体会话（`session.agent.primary === false`，旧 gateway
   * 回落 roster `body_history` 反查）。默认隐藏因为它们不再代表能派活的对象，混在列表里
   * 只拉长扫描路径。隐藏**不是**删除：搜索与直接 URL 仍可打开；打开开关后回到列表，
   * 灰色子标题现状保留。与 showArchived 分工：那个管「已归档 Team / 已停用 agent」，
   * 这个管 retired body 的会话。
   */
  showRetiredSessions?: boolean;
  /**
   * 错误展示层级（0.14；默认 user：只展示 run/tool/permission 级错误）。
   * all = 同时展示 internal / process 级错误。
   */
  errorLevel?: UiErrorLevel;
  /**
   * 进入交互 REPL 时是否发送 ANSI 清屏（默认 true）。
   * 不写入默认配置；消费方按 `!== false` 处理。
   */
  clearOnStart?: boolean;
  /**
   * 思考显隐的**单一真相源**（q-reasoning-truth-source-unify，用户裁定；默认 false）。
   * 不写入默认配置；消费方按 `=== true` 处理，避免思维链默认外泄（ADR-077 opt-in）。
   * 两侧同读此键：backend includeReasoning（reasoning_delta 发射闸，活配置热应用
   * 免 restart）与 Web 渲染（live/history 同判定，设置「思考过程」toggle 写它读它）。
   * 旧 ui.messageVisibility.reasoning retired（仅 schema 兼容，不再消费）。
   */
  showReasoning?: boolean;
  /**
   * 状态栏位置（默认由消费方决定）。
   * YAML 键为 `status_bars`；非法值由 validator 拒绝，不做静默回退。
   */
  statusBars?: UiStatusBars;
  /**
   * 时间线卡片（工具 / 系统消息 / 排队）是否默认展开（YAML 键 expand_cards；默认 false）。
   *
   * 只有纯信息卡听这个开关；带可操作控件（权限 / ask / 确认）的卡片一律默认展开。
   * 用户在某张卡片上手动开合后，以手动状态为准。
   */
  expandCards?: boolean;
  /**
   * 地址显示风格（q-addr-display；YAML 键 `address_style`；默认 name）。
   * 影响面：runtime 来源行 / federation 抬头显示行 / web 路由副行与来源卡。
   * 非法值由 validator 拒绝；消费方缺省按 name（`normalizeAddressStyle`）。
   */
  addressStyle?: UiAddressStyle;
  /**
   * 会话卡地址子标题的树深度配色（depth-color；YAML 键 `depth_color`）。
   * 缺省 = 启用、黄金角轮转、light depth0 与现 accent-ink 逐字节一致（零回归）。
   * 值域护栏见 UiDepthColorConfig；非法值由 validator 拒绝。
   */
  depthColor?: UiDepthColorConfig;
  /**
   * 是否注册 `ask` 工具（0.15；YAML 键 `ui.ask_user`，键名未随工具改名而变）。
   *
   * 默认由入口决定：交互 REPL（TTY）与 `gateway start` / `--serve` 为 true，
   * `--run` / headless / 管道为 false。显式 `false` 关闭；显式 `true` 也不会在
   * 无客户端的 headless 入口注册（否则只能等 120s 超时）。
   */
  askUser?: boolean;
  /**
   * 是否注册 `notify` 工具（q-human-notify P1；YAML 键 `ui.notify`）。
   *
   * 镜像 `ui.askUser`：缺省 allow（注册），显式 `false` 整面关闭。notify 是「通知」形
   * （fire-and-forget，无需答），与 ask 互补；复用同一客户端入口信号。
   */
  notify?: boolean;
}
