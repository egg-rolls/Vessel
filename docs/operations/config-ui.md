---
title: UI 与可见性配置项
kind: current
triggers: [ui, 语言, VESSEL_LANG, language, showReasoning, status_bars, verbosity, showInternalEvents, showArchived, errorLevel, addressStyle, address_style, 地址显示, askUser, expandCards, messageVisibility, depthColor, 深度配色, indicator, clearOnStart, 状态栏, 可见性]
paths: [packages/config/src/types.ts, packages/config/src/types/**, packages/config/src/validator.ts, packages/config/src/validator/models.ts, src/config/ui-settings.ts]
---

# UI 与可见性配置项

> `ui.*` 与相关可见性键的运维手册。写入命令与白名单见 [config-command](config-command.md)；
> 环境信息卡的注入框架见 [env-info-append-only](../architecture/env-info-append-only.md)。

## 语言与启动（`ui.language` / `VESSEL_LANG`）

- 默认 **zh-CN**；`VESSEL_LANG=en` 或 `ui.language: en` 切英文。优先级
  `VESSEL_LANG > ui.language > LANG > LC_ALL > zh-CN`；每值独立归一化（`zh*` → zh-CN，`en*` → en），
  非法值跳过该层不报错。
- TUI `/settings language <zh-CN|en>` 写回用户配置（原子写、0600、保留其它键），成功即重渲染；
  `VESSEL_LANG` 显式设置时当前显示以 env 为准。CLI `--help` / 一次性命令错误 / 空状态 / demo banner
  跟随同一 locale；命令数据输出保持英文。
- Web 壳层 `apps/web/src/i18n/`：locale 取 `localStorage['vessel.ui.language']` > `navigator.language`，
  Settings → Appearance 切换立即生效；未收录页面回退中文（不是全量本地化）。
- `ui.clearOnStart`（默认 true）：TTY 进 REPL 前清可视区；非 TTY / headless 不清屏。

## 思考流与状态栏

- `ui.showReasoning`（默认 false，ADR-077 显式 opt-in）：思考显隐的**单一真相源**
  （q-reasoning-truth-source-unify）。两侧同读此键：backend `includeReasoning`
  （显式 true 才把 provider `reasoning_content` 转 `reasoning_delta` 发布）与 Web 渲染
  （设置「思考过程」toggle 写它读它，live/history 同判定）。**热应用免 restart**：
  EU 经 `resolveIncludeReasoning` 活端口每请求读 `getLiveConfig()`（envCadence/envChannel
  热加载同族），config.set 后下一请求即生效。`trace.includeStreamChunks` 仍默认 false
  （思考增量默认不落 trace）。
- `ui.status_bars`（TS `statusBars`）：`top | bottom | both | none`，缺省按终端高度自动。
  上栏：状态/模型/context 用量/时长/压缩次数/路径+branch；下栏：`perm ask · N auto` / `waiting`、
  `bash N`、`sub N`、`sess · Ctrl+R`、queue（<40 列不渲染、<18 行默认隐藏；超宽按
  queue→session→sub→auto 丢弃）。`Ctrl+T` / `Ctrl+G` 切换并写回用户配置；`Ctrl+R` 打开 /resume。
  优先级 `VESSEL_STATUS_BARS`（只作启动初值）> `ui.statusBars` > 自动规则。
- TUI 指示器 `VESSEL_INDICATOR`：`unicode | ascii | emoji | kaomoji`（缺省 unicode，非法回退）；
  只影响 thinking/tool 态前缀帧（帧间隔 80/100/600/2500ms）；挂载时读一次，改需重启 REPL。

## 可见性（Web / TUI /errors）

```yaml
ui:
  verbosity: normal            # minimal | normal | debug；缺失/非法回退 normal
  show_internal_events: false  # 存量键；未配 message_visibility.system 时继续生效
  error_level: user            # user | all；all 追加 internal/process 级错误
  address_style: name          # name | compact | full；地址显示三档（q-addr-display）
  ask_user: true               # 入口默认；显式 false 关闭 ask 工具
  notify: true                 # 缺省 allow；显式 false 关闭 notify 工具（q-human-notify P1）
  expand_cards: false          # Web 时间线卡片默认展开；可操作卡片始终展开
  show_archived: false         # 列表展示已归档 Team / 已停用 agent
  show_retired_sessions: false # 会话卡片列表展示退休会话（默认隐藏；搜索/直链仍可访问）
  show_reasoning: false        # 思考显隐单一真相源（ADR-077 opt-in；热应用免 restart）
  message_visibility:          # 消息独立 toggle（reasoning retired，见下）
    # reasoning: 已 retired——思考显隐唯一读 ui.show_reasoning（q-reasoning-truth-source-unify）；
    # 键仅保留 schema 兼容存量配置，不再被消费
    tools: true                # 工具卡；关闭后失败卡仍显（失败永不静默）
    environment: true          # 环境信息卡（vessel:notice）
    source: true               # 来源卡（vessel:source）
    system: false              # 系统信息；未配置回退 show_internal_events；debug 档一并放开
observability:
  show_process_errors: false   # process/shutdown 错误进入 vessel errors
```

- `verbosity: debug` 等同 `showInternalEvents: true` + `expandCards: true` 并显示 L3 原始事件。
- `messageVisibility.system` 接管 `showInternalEvents`（解析口在 Web `state/message-visibility.ts`；
  消费方并非都走该口：TUI `errors-command.ts` 持同一兼容映射独立副本、Web `display-settings.ts`
  特键回显自读旧键——现态一致，共享纯叶收敛另批）；旧键保留给存量配置与脚本写路径。
- `messageVisibility.reasoning` **retired**（q-reasoning-truth-source-unify，用户裁定）：
  思考显隐单一真相源 = `ui.showReasoning`（默认 false）；Web 解析口改读它（snake 回退），
  旧键不再消费、仅 schema/白名单保留兼容存量配置（showInternalEvents 先例同口径）。
  存量显式 `message_visibility.reasoning: true` 不迁移——需经统一 toggle 重新 opt-in。
- `show_archived`：**隐藏不是删除**——直接 URL 始终能打开归档对象（带待移除提示）；会话列表不受
  此键影响（用户历史永不隐藏），只给归属已停用 agent 的会话加标记。
- `show_retired_sessions`（默认 false）：会话卡片列表是否显示退休会话（子标题灰色）。默认隐藏；
  搜索态绕过此过滤（退休会话仍搜得到），直接 URL/命令面板照常。判据与灰色子标题同源
  （`session.agent.primary===false` + roster 回落，`primary===true` 现役护栏）。Web `state/retired-visibility.ts`。
- `ui.address_style`（TS `addressStyle`，默认 name）：地址显示三档 `name | compact | full`
  （q-addr-display）。只管「给人 / 模型看」的显示层；路由地址永远 canonical full-id 三段。
  实现单源 `packages/agent/src/address-display.ts`（web 经 alias 共用）；RPC 键
  `ui.addressStyle`，serve / asm / Web settings-registry 同一白名单。
- `ui.ask_user`（键名未随工具改名，工具现名 `ask`）：交互 REPL（TTY）或 gateway/serve 才注册；
  headless/管道不注册，显式 true 也不能让无客户端入口注册。提问卡默认无限等待（见
  [config-permission](config-permission.md)）。
- `ui.notify`（q-human-notify P1）：镜像 `ui.ask_user`，缺省 allow（注册），显式 false 整面关闭
  `notify` 工具（「通知」形，fire-and-forget，无需答）。复用同一客户端入口信号；权限缺省 allow。
- 枚举/布尔非法由 validator 拒绝，不静默回退；以上键都支持 `vessel config set`。

## 深度配色（`ui.depth_color`，Web 会话卡树）

七键：`enabled`（默认 true；false = 全部地址档回 accent-ink）、`rootHue`（[0,360)，默认 172.6）、
`hueStep`（[0,360]，默认 137.508 ≈ 黄金角；0/360 = 不轮转）、`lightnessLight`（[0.30,0.51]，默认
0.4714）、`chromaLight`（[0,0.37]，默认 0.0887）、`lightnessDark`（[0.73,0.95]，默认 0.85）、
`chromaDark`（[0,0.37]，默认 0.13）。值域 = 对比度护栏（gamut 映射只降 C 不动 L）；
越界由 validator 报带值域的错误。RPC 键 camelCase（`ui.depthColor.*`），落盘 YAML `ui.depth_color`。

## 地址显示格式（`ui.address_style`）

三档枚举 `name | compact | full`（缺省 **name**）：来源地址的显示风格——name 档优先展示名
（node 名 / agent 名）、compact 短 id、full 完整地址。只影响**显示层**，路由地址恒 canonical
full-id。RPC / CLI 键 `ui.addressStyle`，落盘 YAML `ui.address_style`；值域护栏在 validator
（`UI_ADDRESS_STYLES`），serve `config.set` ENUM_KEYS 与 CLI `setUserConfigValue` 同界。

- Web：Settings → Display 写 `config.set`；时间线来源卡 / 环境卡 / 工具卡经 `useAddressStyle`
  读 `config.get` 视图，热应用后即生效。
- agent 侧来源卡 node 段渲染风格是装配期只读快照（`runtime.addressStyle`），改档需重启生效。
- 登记史（q-addressstyle-config-gap）：q-addr-display 落了类型 / 值域 / serve 与 Web 登记，
  但 `KNOWN_BLOCK_KEYS.ui` 与 CLI `CONFIG_SET_TARGETS` 漏登记 ⇒ 写路径断；现已补齐。

## 移动底导（`mobile.bottom_nav`，q-mobile-ui-restructure D-1）

移动底部导航 tab 列表，**string 携 JSON array**（`config.set` value 型 string|boolean|number
无 object/array，故 JSON string 承载；CORE_SETTINGS `type:'string'`，array 型 v1 强制 readOnly 勿用）。
RPC / CLI 键 `mobile.bottomNav`，落盘 YAML `mobile.bottom_nav`。缺省（未配置）= 前端默认三页
`[chat, teams, mine]`（零回归）。

值域单源 `packages/config/src/mobile.ts#parseMobileBottomNav`（写回层 `setUserConfigValue`
与加载校验 `validateMobileSettings` 共享，宪15.5）：

- 每元素 ∈ **18 tab 词表**＝NAV_GROUPS 14 域（`chat/teams/pending/kanban/agents/nodes/runs/
  capabilities/tools/mcp/channels/hub/gateway/pluginHost`）+ 我的页系统面 `designLab/observe/settings`
  + `mine`（常驻伪域）。词表冻结裁 frontend-arch d03c3e09；插件贡献页动态 id v1 不含。
- 长度 **1..5**（cap≤5 含 mine，D-U2 用户裁示；`[mine]` 独存合法）。
- **去重**（重复 tab id 拒）。
- **`mine` 常驻右位**：必须在列且为**末元素**（rightmost 硬约束，不可移除不可移动，永久锚位；
  frontend-ux 确证 77b5083a）。拖序/移除仅适用非 mine tab（前端编辑面）。
- 违例 fail-loud `invalid_mobile_bottom_nav`（CLI exit 1 / RPC `internal` 携拒因）。

**两 leaf 同步纪律**（q-addr-display `UiAddressStyle`/`ADDRESS_STYLES` 先例：config 包不依赖
apps/web，方向 core ← packages ← src，两处都是 leaf 定义）：`MOBILE_BOTTOM_NAV_TABS` 是 apps/web
NAV_GROUPS + 系统分区 + mine 的静态镜像；未来 NAV_GROUPS / 系统分区 / mine 变更须同步本 leaf 与
apps/web 运行时单源（buildNavModel 派生）。observe tab 入口落点（diagnostics）/ mine 路由承载归
前端实施面（M2/M3），validator 只校 id ∈ 词表。

- 登记史（q-config-key-registration）：五面同步注册（`SettableConfigKey` union + `CONFIG_SET_TARGETS`
  + `setUserConfigValue` validator + serve `SETTABLE_KEYS` + packages/config mobile 块 known-keys/type/
  load validator），兑 L-101「config 变更走 CLI 单源」；CORE_SETTINGS entry + 底导编辑 UI 归
  frontend-arch D-1 实施批（apps/web 面）。