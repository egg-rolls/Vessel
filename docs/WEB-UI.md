# Web UI 组件与样式约定

`apps/web` 的样式分为三层。新代码只写 L3；L1 / L2 不满足时先扩 L2，不要在各域
重复造 primitive。

跨外壳的设计系统规则（页面骨架、表格控件位置、DataTable 行距、时间戳、插件 i18n）
见 [DESIGN.md](DESIGN.md)；本文只写 Web 侧的 token、组件与写法。

| 层          | 位置                                                         | 职责                                      |
| ----------- | ------------------------------------------------------------ | ----------------------------------------- |
| L1 tokens   | `src/styles/tokens.css` + `src/index.css` 的 `@theme inline` | 唯一的颜色 / 圆角 / 字号 / 间距 / 阴影值  |
| L2 通用组件 | `src/components/ui/**`                                       | CVA variants + `cn()`；可访问性与交互行为 |
| L3 业务代码 | `src/domains/**`、`src/app/**`                               | 组合 L2 + 布局 utilities                  |

## 样式入口

`src/index.css` 只引入 Tailwind 的 theme 与 utilities，**不启用 preflight**：现有
中性色视觉的 body、标题、表单默认样式仍由 `src/styles/base.css` 负责。legacy CSS
统一放在 `@layer legacy`，Tailwind utilities 优先级更高，因此迁移中的组件可以逐步
去掉 legacy class，未迁移页面保持原样。

## 时间线渲染顺序（会话 / Team）

排序是**纯函数**，不要在各组件里各写一套：

1. **历史消息**按 `timestamp`；缺时间戳时沿用前一条（老数据降级，不甩到末尾）。
2. **live 节点**（一条 run 的正文 + 思考 + 工具卡，整块不可拆）用 `max(run 起始 ts,
   触发它的 user 消息 ts + 1)`——`run.started` 早于用户消息落盘，只按 run 起始时间排
   会把本轮输出顶到用户消息上方。
3. **伪 run 组**（`runtime.notice` 用常量 `runtime`、成员/插件事件用域 id）永不终态，
   必须**按 item 各自的事件时间**逐条落位，整组锚在首个事件上会让后续系统消息全部堆在
   最早那个时间点。
4. 尚未命中的兜底只有一条：**仍在 running** 的 run 允许回落到「最后一条用户消息 + 1」；
   已终态 run 不兜底（否则历史轮次的失败/取消卡会被拽到当前轮）。

**失败卡（`run-failure` item / `RunFailureCard`）**：一次失败的 run 在会话流里只出一张卡，
身份是 `run:<runId>:failure`（与工具卡同一张 `StreamCard`，`tone=danger`）：

- **位置**用它自己的终态时刻（`run.failed` 的事件 ts，兜底 `sessions.get` 的
  `completed_at`）：必然落在该 run 最后一个 item 之后，不会因为「缺 ts 排最后」沉到
  整个会话底部；
- **来源两条、事件流优先**：缓冲里还有这个 run 的**任何**分组就以 `run.failed` 的
  `error` / `errorMeta` 为准；没有时（刷新 / 切会话 / 环形缓冲淘汰）用 `sessions.get`
  投影的最近一次 run（`run_id` / `status` / `error` / `completed_at`，**不新增 RPC**）。
  两条共用同一个 item key，所以同 run 恰好一张卡；
- **只有 `failed` 出卡**：`interrupted`（挂起 / Host 中断，可恢复）的续跑入口在运行详情页
  （`runs.resume`），不在时间线上伪装成失败；`completed` / `cancelled` 同样不出卡。

**时间线只有一种卡（`StreamCard`）**：卡头是固定的四槽 —— `title`（发送方 / 作用域 /
状态）、`meta`（耗时 / 条数 / run id）、`summary`（单行 ellipsis 摘要）、chevron；
**有没有 `children` 决定能不能展开**（有 ⇒ `<details>` + chevron + 点击整行 + 原生可访问，
没有 ⇒ 纯行头、不渲染 chevron）。「来自 agent X」卡、环境信息卡（`EnvCard`）、失败卡、
工具卡、排队卡都走这一套，**不要自造第二个卡头，也不要给某张卡单独换肤**；需要单行折叠、
点击看全文的卡必须给 `children`，否则被 ellipsis 吃掉的那段正文永远读不到。环境信息卡的
scope 是卡头标题（与 `来自 agent X` 同级、同一组 class），不是色条或独立底色。
唯一的 scoped 间距例外（用户裁定，q-card-padding-relax）：工具卡 / 环境信息卡上下
padding 各 +6px 防拥挤 —— `chat.css` 里 `.tool-card` / `.env-notice-card` 的卡头
4→10px、展开体底 8→14px；通用 `.event-block` 规则不动，agent 条等它卡不受影响。

**动画基座（三族）+ 消息入场 + 长消息折叠（会话 / Team 共用一份实现）**：动画 class 与
keyframes 只有一份，在 `styles/motion.css`（文件头就是复用契约：出现 / 大小变化 / 流式三族
各用什么、哪一族禁用哪些写法），token 在 `styles/tokens.css` 的 `--motion-*`。新组件只挂
class，**不要自己写 keyframes，也不要写裸毫秒数**。折叠的 class 在 `styles/domains/chat.css`
（`.msg-enter` / `.msg-fold*`），折叠行为在 `components/ui/MessageFold.tsx`。两页共用同一套
class 与同一个阈值，不要给某一页复制第二份。

- **出现类只播给「新追加」的项**：整段出现用 `.msg-enter`（淡入 + 上移 4px，是
  `motion-appear-rise` 的别名），卡片 / 思考块用 `.motion-appear`（只动透明度）。判据不是
  「挂载」而是「追加」——会话页在 `domains/chat/TranscriptWindow.tsx` 的 `useEnteringItems`
  （首屏一次到货 ≥3 条视为回填 / 回放：F5、重连、切会话都不播；1–2 条视为真追加，之后的新
  key 一律播；历史消息 `msg:<absIndex>` 不播——历史加载是回填，且 live 落盘后由它接管同一段
  正文，两个 key 都播就是同一段话淡入两次）；Team 页仍由
  `components/ui/useEnteringItemKeys.ts` 记一次「首屏那一批」，只有之后追加的行播。类名挂上
  后不再摘（半路摘掉会把播到一半的动画掐断）；React 对稳定 key 复用 DOM 节点，所以重渲染
  不会重播。
- **大小变化类**：卡片 / 思考块的展开 / 收起是 `.motion-disclosure`（`<details>` 内容盒的
  `block-size` 过渡；原生 summary 的键盘与「收起后内容不可聚焦」全部保留，不要拆成
  div + aria-expanded；不支持 `::details-content` 的浏览器直接开合）。不要用 max-height
  猜高度。
- **流式类**：`.motion-stream` 挂在 `AssistantText` 的外层容器上（`div.msg-assistant`，
  选择器只认这一层），正文块首次挂载时淡入 + blur 收敛 =「先排版、后显示」。段级
  （`.msg-enter`）与块级（`.motion-stream`）互斥、按首帧定格，同一段不叠两种动画；流式增长
  只让**新块**播一次，追加文本不重播（Markdown 的块按下标 key 复用节点）。
- **只有「有背景包裹的气泡」才折叠**：正文超过 `--msg-fold-max-h`（400px，阈值唯一来源）
  就裁到该高度 + 底部 mask 渐隐，气泡内中下侧给一个纯文字按钮（`展开全文 / 收起`，带
  `aria-expanded`）。折叠只改显示：DOM 里始终是全文，复制按钮走 `message.content` /
  `item.text` 原文，手工选中也是同一份文本。**流式中的消息不折**（正文还在长，折起来会
  反复折/展）。
  判定口径：**气泡显示是否用底色包裹 = 折；纯正文不折**。折的只有：会话页实时用户气泡
  `UserBubble` 与历史用户气泡（`Transcript.tsx`，都挂在 `.msg-bubble` 上）、团队页
  `.team-message-bubble`（人发与 agent 回复都有底色）。**不折**：助手正文
  （`AssistantText` 的 `msg-assistant > div.msg-text`，无底色）、`AgentMessageCard` 的
  展开体（卡片有底色，但它是「卡片」不是气泡，两级结构已由 `StreamCard` 的
  「单行摘要 + chevron」提供）、历史助手正文。无底正文没有底色锚点，裁一刀读者看不出那是
  被收起的一段话。
- **`prefers-reduced-motion` 下直接显示**：三族都在 `styles/base.css` 的全局压制下静止
  （`animation-duration` / `transition-duration` 压到 `.001ms`）；`::details-content` 那族
  `*` 匹配不到伪元素，已在 `styles/motion.css` 末尾显式关掉。
- **助手正文只有一个容器**：`AssistantText`（`msg-assistant > div.markdown.msg-text`，
  `domains/chat/StreamItems.tsx`）。主时间线的 `run-text`、子 agent 面板的正文与收字尾巴
  都走它，入场就收在它里面 —— 不要再手写第二份 `msg-assistant > div.msg-text`
  （流式与落盘各写一份就会在 run 结束那一刻换容器 / 重排）。**它不挂折叠**（无底色），
  见上一条口径。
- **发言人名只有一个实现**：`AssistantSpeaker`（`domains/chat/ReasoningBlock.tsx` 导出，
  live 与历史共用）。判据是「该 run 的第一个正文/思考项」，一个 run 只出现一次；
  成员投递的 `AgentMessageCard` **不叠**这个名字。
- **消息工具栏在正文下方一行、左对齐**（`MessageActions` + `mt-1`；它是 `w-fit`，
  不加 `ml-auto` 就是左对齐）：它是正文末尾的兄弟节点，显隐规则全部在
  `components/ui/MessageActions.tsx`（hover / `focus-within` / 触屏常显），**不要在业务侧
  另写 hover-only**。代价要认：那一行即使透明也占高度，hover 出现/消失会改变内容高度
  ——换来的是**永不遮字**。
  **右侧覆盖层方案已废弃**（`.msg-actions` / `.reasoning-actions` / `.reasoning-wrap`，
  2026-11 用户裁决：贴正文右侧、贴思考卡右侧都试过，都不要）：那套是 `position: absolute`，
  出现时不位移但会盖住第一行末尾，用户判定不如「多一行高度」。**不要照着旧记录改回去**。
- **思考卡头单复制按钮（+ 可选复制正文菜单）**：卡头 `<summary>` 里「复制思考」小按钮
  （复制该卡思考原文，`preventDefault` + `stopPropagation` 防误开合，常显 + 键盘可达，
  靠左紧跟标题）；有正文可复制时该按钮点开 `ActionMenu`「复制思考 / 复制正文」
  （q-chat-body-toolbar 用户裁示：思考 toolbar 管思考过程〔折叠 / 复制思考〕+ **可选复制正文**，
  非违例）。**消息工具栏组（引用 / 重试）归正文下方远端 `MessageActions`**，不上移卡头
  （复制正文两侧皆有：正文工具栏 copy + 思考菜单可选 copy-body）。时间归属：有思考卡时
  消息时间在卡头（`ReasoningBlock` time），正文工具栏 `meta` 不重复；无卡时时间在正文
  工具栏 `meta`。

```css
@layer theme, base, legacy, utilities;
@import "tailwindcss/theme.css" layer(theme);
@import "tailwindcss/utilities.css" layer(utilities);
@import "./styles/tokens.css" layer(legacy);
```

不要改成 `@import "tailwindcss"`——那会引入 preflight 并改变既有视觉。

## 待批（ask 汇集）

`ask` 的待答请求有三条展示面，数据同源（`useInteractionStore` 的 pending ask），
互不替代，不要在某一面里重复实现另一面的职责：

1. **会话**：Composer 槽位的 `AskCard`（原同步等待语义不变），会话栏头部「待批」按钮带当前会话计数；
2. **团队**：`TeamPendingBar`（成员会话的请求）；
3. **本页（`#/pending`，导航名「消息」）**：所有来源的总汇集，按 agent（无则会话、再退 run）聚簇，
   簇内**每题独立作答、独立勾选**：**已答（已落定）的题按请求收进一个默认折叠的「已答 (n)」
   分组，未答置顶** —— 分组判据就是载荷剔除用的同一个 `settled`（`askRowGroups`），
   分组只改变「一眼看到多少未答」，已答行的输入照旧锁住；团队面（`TeamPendingBar` 的
   `AskCard`）同一条分组规则。「回复」= 一次用户动作，只投**已勾选且已作答**的题
   （作答会自动勾上；勾了没答的题会被跳过并提示）。同一请求里的多题合成一次 `ask.respond`，
   跨请求各自一次但同批带同一个 `batch_id`，gateway 合并成**一条** user 消息 + **一次** run
   （见 `domains/pending/usePendingBatch.ts` 与 `docs/architecture/tools.md`）。
   ⚠️ 服务端语义：**一条 ask 一经应答即整体落定**，因此「只答其中几题」= 其余题随该请求一起收口、
   不能事后再单独回答（按钮旁的 `pending.submit.note` 已写明）。
   应答不新建 run：等待中的 `ask` 拿到结果后原 run 继续（见 `domains/pending/usePendingBatch.ts`）。
   挂起的 ask（headless / 超时挂起，记录带 `suspended`）没有原地等待者：那一轮 run 已以
   `interrupted` 收口，网关在应答落定后自己发起一次 resume（**同一 run id，不新建 run**）；
   续跑没成立时只记录答案，恢复走 `runs.resume` / `vessel --resume-run`（ADR-082 Errata）。

问题正文是文本：markdown 图片语法只有同源路径 / `data:image/*` 会渲染成图片
（CSP 是 `img-src 'self' data:`），其余与裸链接一样降级成链接。权限通道
（`tool.permission`）与 notify 通知**都汇入本页**（q-message-card-priority-sort P1
废「需确认/不需确认」硬分区）：permission/ask/notify 混入同 agent 簇，簇间序 =
单源优先级比较器（`domains/pending/priority.ts`，动作阻塞度 tier），簇内序与
Composer 槽位同源；类型徽标承接原分区语义（详见
[gateway-web.md](architecture/gateway-web.md)）。

## UI 选择状态持久化（刷新 / 切回来回到上次打开的那一个）

只记「上次打开的是哪一个」，只用 `sessionStorage`（UI 选择状态不进 `localStorage`、
不进 URL query、不写日志），失败一律不阻塞（隐私模式 / SSR / 配额满 → 退化为
「没有记录」）。key 与读写都收在纯模块里，不要在组件里直接摸 `sessionStorage`：

| 选择面 | 记录模块 | key | 值 | 写入 / 读取 / 清除 |
| --- | --- | --- | --- | --- |
| 会话（`#/chat/<sessionId>`） | `domains/chat/session-selection.ts` | `vessel.chat.lastSession.v1.default` | `session_id` | 选中即写（`useChatSessions`）；无路由 id 时恢复（`decideSessionRestore`；**移动壳 ≤680 bare `#/chat` 不自动恢复**，留 mobileRoot 卡片列、不清记录）；会话被删（`not_found`）/ 记录失效时清 |
| 团队（`#/teams/<nodeKey>/<teamId>`） | `domains/team/team-selection.ts` | `vessel.team.lastTeam.v1.<nodeKey>` | `team_id` | 路由进入详情即写（`useTeamsView`）；`#/teams` 列表页无 `teamId` 时恢复（`decideTeamRestore`）；归档 / `not_found` / 不在已加载列表时清 |

口径：

1. **URL 权威**：路由里已经有 id（会话 id / `teamId`）时一律不覆盖，恢复只补「没有 id」
   时的默认值；两者冲突时 URL 赢。**移动壳例外（F3-fix）**：≤680（`useViewportWidth`
   ≤ `DRAWER_MAX_WIDTH`，与 AppShell `isMobile` 同源）bare `#/chat` 不自动 restore/new，
   留在 mobileRoot 卡片列且不删记录；deep-link `#/chat/<id>` / `#/chat/new` 与桌面不受影响。
2. **记录身份是 id**：`session_id` / `team_id`，不是名字——改名、同名都不影响；团队记录
   带 `nodeKey` 槽位，多节点同一份 `sessionStorage` 不会串。
3. **列表未就绪不判失效**：列表请求失败 / 还没回来时保留记录（`wait`），别把「查不到」
   当成「被删了」。
4. **只记一个**：团队同一时刻只有一个被打开，写入时清掉别的 node 槽位；侧栏 / 抽屉 /
   成员栏展开态不落存储（刷新按默认关闭）。

## 设置（VSCode 式弹窗）

设置统一为一个路由驱动的弹窗（`domains/settings/dialog/SettingsDialog.tsx`）；
旧整页（Appearance / Display / Visual / Settings）已在 S6 删除。设计基线：
个人侧外层仓 `docs/dev/plans/vscode-settings-design.md`；默认视觉契约：
个人侧外层仓 `docs/dev/specs/default-visual-contract.md`。

### 单一事实源：注册表

- `state/settings-registry.ts`：核心服务端键表（`CORE_SETTING_SPECS` → `CORE_SETTINGS`）
  + 本地偏好（`LOCAL_SETTINGS`）+ view 项（`VIEW_SETTINGS`）+ 插件域
  （`pluginSettingsToDefs`，装上即出现）。纯数据 + 纯函数，不 import React。
- `state/display-settings.ts` 是**派生兼容层**：`DISPLAY_SETTINGS` 从 `CORE_SETTINGS`
  反向派生（保留导出）；值读取（`readDisplayValue` / `resolveDisplayValues`）与日志
  env 覆盖读取仍在这里。新增核心键 = 键表加一行 + i18n 加 `settings.item.<id>.*`，
  不另立第二份清单。
- 每项声明唯一归属 scope：`user`（`~/.vessel/config.yaml`）/ `project`
  （`<project>/vessel.yaml`，工作区覆盖）/ `local`（浏览器 localStorage）。生效优先级
  `project > user > 内置默认`（服务端解析）；local 不参与服务端解析，纯呈现层。
  不做同一键两层全量双写（避免 theme 式双真相）。

### 入口与路由

- 入口：AppBar 右上角齿轮（替换 gateway 状态按钮）、`Ctrl/Cmd+,`、AccountMenu、
  命令面板、移动端 MinePage 页底设置横条（设置整页）。gateway 在线状态只留左侧栏，顶栏不再重复。
- 打开态 = 路由 `{domain:'settings', focusKey?, query?, category?}`（ShellOverlays
  消费）；关闭 replace 回 chat，背景保留上页（AppShell backgroundRoute）。
- 旧路由 `#/visual` `#/designLab` `#/settings?tab=appearance|display` 全是进弹窗的
  深链别名（旧链接永不 404）；`?tab=connection|capabilities` 别名保留。
  `focusKey` = 设置项 id 定位 + 高亮衰减，并决定层级 tab。
- 顶部 tab 用户 | 工作区 | 浏览器 = 过滤注册表 + 换写路径；工作区 tab 渲染
  scope user/project 的服务端核心键（插件键与 view 项不进），写经 `config.set`
  additive `scope:'project'`（未注入项目写面 → not_found → 只读 + 原因）。
- 搜索（`state/settings-search.ts`）：`@modified` / `@plugin:<id>` / `@local` /
  `@user` / `@project` 筛选 token + 空格分词 AND；草堆 = 标题/描述/键路径/keywords/
  enum 选项；命中 `<mark>` 分段高亮。
- 命令面板设置键检索（S6）：注册表项以 `searchOnly` 入面板（空查询不刷屏），
  命中 → `navigate({domain:'settings', focusKey})`。插件设置键不在面板列
  （弹窗内 `@plugin:<id>` 检索）。

### 写路径（useSettingsWriter）

- 核心键 → `client.setConfigValue(key, value, scope?)` + 8×250ms 轮询确认
  （覆盖热应用 debounce）。乐观 overlay 在全局 `uiStore.settingsPending`：
  旧快照不覆盖用户刚选的值；清除按 key+value 匹配（快速 A→B 保留 B）；
  弹窗关闭不丢未确认写入。写 RPC 失败才算保存失败；确认超时 → 明确 toast
  「已写入但未确认」，不静默。
- local 键 → 转调既有唯一写者：theme 经 `uiStore.setTheme` → `storeTheme`
  （绝不直接写 DOM / localStorage），nav 经 `writeNavPreference`；同步写、无确认窗口。
- 插件键 → `plugins.config.set`（write 权限），确认源 = `plugins.list[].config`
  快照；child 模式 `restartRequired` → 提示 + [重载]（`plugins.reload`），不谎报热应用。
- 恢复默认 = 写契约 default（`config.set` 无 delete）；local 项 = 移除存储键回内置
  默认；无 default 的项不显示 ↺。`@modified` = 值 ≠ default（缺省回退 fallback）。
- `ui.language` 是服务端键（agent 侧也消费）：写入成功后同步 `setLocale`。
- 写面未注入（not_found）→ 只读 + 原因 + [刷新] 复位，不永久禁用。

### view 项与嵌套弹窗

- 「设计实验室」不再是设置内 view 项（q-design-lab-nav-move：入口搬侧栏「能力」组，
  旧深链 `#/settings?focus=local.designLab` 由 parseRoute 别名重定向 `#/designLab` 整页）；
  连接摘要 / 高级配置（ConfigView）同为 view 项。
- 嵌套弹窗 Esc：内层挂 **capture 阶段**监听 + `stopImmediatePropagation`，一次 Esc
  只关一层（原 DesignLabSection 先例，组件已移除）；焦点圈由最上层 ModalShell 维护。

### i18n 与分类

- 项文案 `settings.item.<id>.title|desc`（desc 可缺失，渲染侧经 `hasMessage` 判定，
  缺失不渲染描述行）；分类 `settings.category.*`：视觉 / 显示与可见性 / 运行期 /
  日志 / 连接 / 高级 / 扩展。「常用」是 `common:true` 的 curated 过滤视图，不是独立分类。
- 插件项文案经 `pluginT` 解析，分类固定 extensions，不能注入核心分类
  （与 navGroups 核心 key 不可覆盖同一安全口径）。

## L1：token

值只写在 `styles/tokens.css`；`index.css` 的 `@theme inline` 只做别名
（`--color-*`、`--radius-*`、`--text-*` 等），utility 直接引用原 CSS 变量，因此暗色
主题的变量覆盖自动生效。

### 颜色

| Utility                                              | 用途                          |
| ---------------------------------------------------- | ----------------------------- |
| `bg-surface` / `bg-raised` / `bg-sunken` / `bg-deep` | 页面 / 卡片 / 凹陷 / 更深底色 |
| `text-ink` / `text-muted` / `text-faint`             | 正文 / 次要 / 弱化文本        |
| `border-line` / `border-line-strong`                 | 细线 / 强分隔线               |
| `bg-accent` / `text-accent-ink` / `bg-accent-soft`   | 强调色 / 强调文本 / 强调底    |
| `text-success` / `bg-success-soft`                   | 成功（token 原值 `--ok`）     |
| `text-warn` / `bg-warn-soft`                         | 警告（token 原值 `--warn`：**中性灰，不是黄**） |
| `text-amber` / `bg-amber`                            | 还没完成：排队中 / 正在连接（token 原值 `--amber`：真琥珀，三个主题块齐全） |
| `text-danger` / `bg-danger-soft`                     | 错误 / 破坏性动作             |
| `text-info` / `bg-info-soft`                         | 信息                          |
| `bg-hover` / `bg-press`                              | hover / press 的半透明叠色    |
| `bg-scrim`                                           | 弹窗遮罩                      |

### 尺度

| 类别        | Utilities                                                                                                                                                                       |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 间距        | `p-1` = 4px，`p-2` = 8，`p-3` = 12，`p-4` = 16，`p-5` = 20，`p-6` = 24，`p-8` = 32（同样适用于 `m-*` / `gap-*` / `space-*`）                                                    |
| 控件 / 触控 | `h-control`（32px）、`min-h-touch`（44px，配合 `pointer-coarse:`）                                                                                                              |
| 圆角        | `rounded-xs` 6 / `rounded-sm` 8 / `rounded-md` 12 / `rounded-lg` 16 / `rounded-xl` 20；胶囊用 `rounded-full`                                                                    |
| 字号        | `text-2xs` 10 / `text-xs` 10.5 / `text-sm` 11.5 / `text-md` 12.5 / `text-base` 14 / `text-lg` 16 / `text-xl` 19 / `text-2xl` 22；语义别名 `text-body`（14）/ `text-title`（22） |
| 字体        | `font-sans` / `font-serif` / `font-mono`                                                                                                                                        |
| 阴影        | `shadow-elev-1` … `shadow-elev-4`、`shadow-elev-inset`、`shadow-focus`                                                                                                          |
| 小屏 / 宽屏 | `max-compact:`（680px 以下）、`max-wide:`（1023px 以下）                                                                                                                        |
| 宽度        | `max-w-search`、`max-w-modal-sm/md/lg`、`max-w-palette`、`max-w-prose`                                                                                                          |

移动字体约定（q-mobile-ui-restructure M1）：`base.css` 的 `html,body,#root` 规则
单处挂 `text-size-adjust: 100%`（+`-webkit-` 前缀，全断点）抑制移动浏览器 text
autosizing 放大——禁各组件散加。≤680 移动 type scale 全取上表既有值（零新字号
token）：conversation-title 16（`--size-lg`，serif/semibold 守）、会话卡标题 14
medium、卡预览/副行 12.5 muted（`--size-md`）、底导 label 11.5（`text-sm`）；
桌面现态零改动，override 只落 `max-compact:`（680px）断点内。

状态用变体表达：`hover:`、`focus-visible:`、`disabled:`、`aria-expanded:`、
`aria-pressed:`、`aria-selected:`、`data-[...]:`、`pointer-coarse:`。

## L2：通用组件

| 组件                                                                             | 位置                                 | 约定                                                                                                                                      |
| -------------------------------------------------------------------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `Button`                                                                         | `components/ui/Button.tsx`           | `variant`: `plain` / `primary` / `danger` / `dangerGhost` / `link` / `chip`；`size`: `normal` / `small`；`type` 固定 `button`，forwardRef |
| `Badge`                                                                          | `components/ui/Badge.tsx`            | 行内短标签；`tone`: `neutral` / `accent` / `info` / `warn` / `danger` / `success`                                                         |
| `CountBadge`                                                                     | `packages/plugin-ui/src/CountBadge.tsx` | 纯数字徽标（`count` / `max` 默认 99 / `label` / `tone`: `muted` / `accent`）；`count <= 0` 渲染 `null`；默认 muted —— 计数是元信息，不抢主题色 |
| `SearchInput`                                                                    | `components/ui/SearchInput.tsx`      | `value` + `onChange(value)` + `placeholder` + `ariaLabel`；容器可用 `className` 追加布局                                                  |
| `cn`                                                                             | `components/ui/cn.ts`                | `clsx` + `tailwind-merge`；从 `components/ui` 导出                                                                                        |
| `ModalShell` / `useModalA11y`                                                    | `components/Modal.tsx`               | 初始焦点、Tab 圈、Esc、关闭后归还焦点、body 滚动锁引用计数；`size`: `sm` / `md` / `lg`；additive：`align`（`center` / `end` 底置）/ `overlayClassName`（backdrop 追加类，如键盘 inset）/ `closeDisabled`（× 可见禁用态） |
| `ConfirmDialog`                                                                  | `components/ConfirmDialog.tsx`       | 破坏性动作确认；初始焦点在取消；`danger` / `busy` / `confirmDisabled`                                                                     |
| `PageHeader`                                                                     | `components/PageHeader.tsx`          | 仅实体详情页（`EntityHeader` 场景）的 `h1` + tenant；列表页改用 `PageScaffold`；动作位置见 [DESIGN.md](DESIGN.md)                                                                              |
| `StatusChip` / `StatusGlyph` / `statusMeta`                                      | `components/StatusChip.tsx`          | 字形 + 文本 + 语义色；颜色只是增强                                                                                                        |
| `MessageBar`                                                                     | `components/MessageBar.tsx`          | AppBar 中心唯一提示轨；`items: { id, tone, text, actions?, onDismiss? }[]`；容器 `role=status` + `aria-live=polite`，错误 chip `role=alert`；actions 常显、可 Tab |
| `EmptyState` / `LoadingState` / `ErrorState` / `NotEnabledState` / `StaleNotice` | `components/States.tsx`              | 空 / 加载 / 错误（含 Retry）/ 未启用（不提供重试）/ 陈旧数据                                                                              |
| `ActionMenu`                                                                     | `components/ActionMenu.tsx`          | 行级 `⋯`；`aria-haspopup`、方向键 / Esc / 点外关闭                                                                                        |
| `CopyButton`                                                                     | `components/CopyButton.tsx`          | 复制文本，经 Toast 反馈                                                                                                                   |
| `SegmentedTabs`                                                                  | `components/Tabs.tsx`                | `role=tablist`；左右方向键切换                                                                                                            |
| `Tooltip` / `IconButton`                                                         | `components/Tooltip.tsx`             | 300ms 延迟、portal 定位、Esc 关闭；`IconButton` 必须带 `aria-label`                                                                       |
| `ComposerAttachments`                                                            | `packages/plugin-ui/src/ComposerAttachments.tsx` | 输入框顶部引用区：受控 `items` + `onRemove`；空数组不渲染（不占高）；文件 / 文档 / `@提及` 共用同一套 chip；`kind` 是装饰短标记、`note` 进 sr-only |
| `ComposerToolbar`                                                                | `packages/plugin-ui/src/ComposerToolbar.tsx` | 输入框底部工具栏：`role="toolbar"`；左侧扩展槽（`actions` + `children`），右侧 `meta`（上下文用量）+ `primary`（发送）；additive `wrapAction` 让宿主包装每个动作节点（web 侧注入共享 `Tooltip`），注入时内置 `title` 不再渲染（缺省保留 `title` 兜底） |
| `ComposerContextMeter`                                                           | `packages/plugin-ui/src/ComposerContextMeter.tsx` | 上下文用量指示：默认是比例圆环（`used` / `max`，18px，≥70% 变警告色、≥90% 变危险色并加粗描边）；比例与数字只进 `aria-label`（如「59.0% / 590K」，一位小数百分比 + 紧凑 token 数）；**不写原生 `title`**，悬浮提示由宿主用同一条文案包应用内 `Tooltip`；`max` 未知不画圆环、只显示紧凑已用值（`592K`）；用量未知由宿主不渲染；纯展示、不可点击、无动画 |
| `RichComposer`                                                                   | `components/ui/RichComposer.tsx`     | contenteditable 富编辑输入框（file-ref-ux A8，宿主通用基建；取代已退役的 `AutoGrowTextarea`，会话 Composer / TeamComposer 两处使用面）：文本流内嵌**原子卡片节点**（`contenteditable=false` span，portal 渲染），卡片渲染器由贡献插件经 `atomicSchemes` 注册、宿主不认识内容；序列化 = 文本原样 + 卡片 → `[name](<scheme:target>)` token（`segmentByKnownSchemes` 与气泡 `InlineText` 共用，零第二解析器；未注册 scheme 的 token 原样留文本）；IME composition 守卫、粘贴纯文本化（文件交 `onPasteFiles`、token 解析还原卡片）、自管 undo（800ms 合并 / 200 条）、选区保持、自动增高（`maxHeightVar` 缺省 `--composer-input-max-h`，回退 200px）、placeholder / disabled；`RichComposerHandle`：focus / `getCaretOffset` / `caretOffsetFromPoint` / `insertText` / `insertAtomic` / `insertTransient`（上传占位瞬态节点不参与序列化，`settle` / `update` / `remove`）；宿主编辑端口（`ComposerEditorPort`）经此接口交插件，插件拿不到宿主 DOM；从 `components/ui` barrel 导出 |
| `Section`                                                                        | `components/ui/Section.tsx`          | 结构面板（等价旧 `.panel`）；`title` / `description` / `actions`；`titleAs`: `h2` / `h3`；forwardRef 到 `section`                          |
| `Field`                                                                          | `components/ui/Field.tsx`            | 表单字段容器；`label` / `htmlFor` / `hint` / `error` / `required`；error 带 `role=alert`                                                  |
| `Input` / `Textarea`                                                             | `components/ui/Field.tsx`            | 原生控件 + `invalid`；sunken + inset + focus ring；forwardRef                                                                                                                                              |
| `Select`                                                                         | `components/ui/Field.tsx`            | 自定义 listbox（`role=combobox` 触发器 + portal 弹层）；`value` / `onChange(event.target.value)` / `<option>` children 写法不变；方向键 / Home / End / Enter / Space / Esc / Tab / 点外关闭，焦点留在触发器 |
| `KeyValueList`                                                                   | `components/ui/KeyValueList.tsx`     | 两列 `dl` 网格（等价旧 `.diag-list`）；`items: { label, value }[]`，value 自动断行                                                      |
| `Stat`                                                                           | `components/ui/Stat.tsx`             | 指标块；`label` / `value` / `hint`                                                                                                                                                                        |
| `DataTable`                                                                      | `components/ui/DataTable.tsx`        | 语义化表格；`columns`（`hide: 'wide' \| 'compact'`）/ `rows` / `rowKey` / `activeKey` / `stickyHeader`（默认 false，仅限自身有滚动容器的表格）；不做排序、分页、虚拟化                         |
| `PageScaffold`                                                                   | `packages/plugin-ui/src/Page.tsx`    | 宿主与插件页的唯一标准骨架（title + subtitle + content）；Web `PageFrame` 是其路由级滚动容器包装；头部约束见 [DESIGN.md](DESIGN.md)                                                   |
| `TableToolbar`                                                                   | `packages/plugin-ui/src/TableToolbar.tsx` | 表格控件容器：`role="toolbar"`；位置与收纳内容见 [DESIGN.md](DESIGN.md)                                                          |

`StatusChip` 的 tone 只取 `muted` / `info` / `warn` / `ok` / `danger`；新增状态先加
`STATUS_META` 与 i18n key，不要在业务页手写颜色。

## 写法

### 变体：CVA + cn

```tsx
const card = cva('rounded-md bg-raised p-4 shadow-elev-1', {
  variants: {
    tone: {
      plain: 'text-ink',
      danger: 'bg-danger-soft text-danger',
    },
  },
  defaultVariants: { tone: 'plain' },
});

export function ToolCard({ tone, className, ...props }: ToolCardProps) {
  return <article className={cn(card({ tone }), className)} {...props} />;
}
```

自定义变体放在 L2 组件的 CVA 里；L3 只传 `variant` / `size` 和布局 class。
`className` 必须经 `cn()` 合并，保证调用方可以覆盖布局而不破坏语义色。

### 按钮

```tsx
<Button variant="primary" size="small" onClick={save}>保存</Button>
<Button variant="danger" onClick={remove}>删除</Button>
<Button variant="chip" size="small" aria-pressed={onlyConfirm} onClick={toggle}>
  只看需确认
</Button>
```

### 卡片（L3）

```tsx
<section className="flex flex-col gap-3 rounded-md bg-raised p-4 shadow-elev-1">
  <h2 className="text-sm font-medium text-ink">{title}</h2>
  <p className="text-sm text-muted">{description}</p>
  <div className="flex flex-wrap gap-2">
    <Button>查看</Button>
  </div>
</section>;
```

不要在 L3 复制 `rounded-md bg-raised shadow-elev-1` 后再加一套自己的 hover / focus；
这是 L2 的职责。

### 弹窗

```tsx
<ModalShell label={title} onClose={onClose} size="sm">
  <h2 className="font-serif text-xl font-semibold text-ink">{title}</h2>
  <p className="text-md text-muted">{body}</p>
</ModalShell>;
```

破坏性动作一律 `ConfirmDialog`（`danger`）；新增用弹窗，修改进页面。

### 搜索 / 过滤

```tsx
<div className="flex flex-wrap items-center gap-2">
  <SearchInput
    value={query}
    onChange={setQuery}
    placeholder={t('tools.searchPlaceholder')}
    ariaLabel={t('tools.searchLabel')}
    className="grow basis-60 max-w-search"
  />
  <Badge>
    {filtered.length}/{total}
  </Badge>
</div>;
```

### 状态

错误给 Retry；未启用不提供 Retry；陈旧数据用 `StaleNotice` 且不阻塞内容。
状态必须同时有字形或文本，不能只靠颜色。

导航状态点（`app/NavItem.tsx` 的小圆点，`app/nav-status.ts` 推导色档 `tone`）的语义色：

| `tone`   | 颜色                            | 用于                                    |
| -------- | ------------------------------- | --------------------------------------- |
| `accent` | 主题色 `bg-accent`              | Hub 已连上（`connected` / `empty`）     |
| `amber`  | 琥珀 `bg-amber`（脉冲）         | Hub 正在连接 / 正在探测（`loading`）    |
| `danger` | 错误色 `bg-danger`              | Hub 出错（token / 协议 / 不可达）       |
| `muted`  | 灰 `bg-faint`                   | 没配置 / 未知                           |
| `ok`     | 成功色 `bg-success`             | 网关 WebSocket 在线（既有，语义不变）   |
| `warn`   | 中性灰 `bg-warn`（脉冲）        | 网关连接中（既有，语义不变）            |

Hub 这四档与网关连接点分开：新增的 `accent` / `amber` 只给 Hub 用，
`gatewayNavStatus()` 仍只吐 `ok` / `warn` / `danger` / `muted`。

### MessageBar / Toast API

- 唯一位置：AppBar 中心 `MessageBar`（`components/MessageBar.tsx`）。toast、构建过期、
  连接 / 鉴权 / 断线、其他会话的 pending 摘要都进这一条横向可滚动的轨道；不新增全局
  遮罩、固定 toast、顶部 / 底部 banner，也不为失效交互恢复独立占位。
- `ToastProvider` 只提供 API 与状态，不渲染：`useToast` 负责推送，`useToastFeed`
  暴露 `{ items, dismiss }`，由 `AppShell` 组合进 `MessageBar`。
- 只在用户主动操作的成功 / 失败、连接失败、交互失效时使用；后台轮询与静默刷新不 toast。
- `ToastProvider` 对相同 `kind + message` 去重；最多同时 3 条；`success` / `info` 4s、`error` 5s
  自动消失，每条也可手动关闭。
- `MessageBar` 容器 `role="status"` + `aria-live="polite"`；错误 chip `role="alert"`；
  actions 常显且可 Tab，文本截断时用 `title` 保留全文。
- 失效交互在 hydration 后按 tenant + request id 集合只提示一次，重连不重复弹；
  详情只在 Observe → Attention 查看，Chat 内不再有失效卡片或本地忽略入口。

### notify / inbox

- `agent.message.queued` 是唯一的收件箱投递事件（`delivery: input | wake | quiet`）：
  列在 `state/events.ts` 的 `CHAT_HIDDEN_EVENT_TYPES`，聊天时间线不渲染原始 JSON 卡；
  唤醒 / 只落 inbox 都不产生 run，也不改变对话内容。旧名 `agent.message.notified`
  仍留在该集合里，只为历史行不落成原始 JSON 卡。
- 收件箱计数口径：`unread` = 可读（unread 且非 held）；`pending` = held ∩ unread；
  `messages[]` 同时含可读与 held，`held` 为布尔。`read` 只看 / 消费 non-held，
  `delete` 只删 non-held。
- 正文只经模型侧 `inbox` 工具读取（`list` / `read` / `delete` / `insert`）；Web 当前
  不为收件箱另建面板。若将来展示摘要，held 必须走 `pending`，不能用 `unread` 代替；
  通知事件只带 `delivery` / `message_id` / `from` / `to` / `conversation_id` / `wake`，
  不带正文。
- **解除 hold（0.53）**：聊天条带上的 agent 源（非 human 源）held 条目有一颗「取消 hold /
  留档」（图形是归档盒）。它调**既有** `agents.recall` —— 对非 human 源 recall 不是删除而是
  `unhold`：消息退回可读 `unread`（模型仍能 read），只是不再 hold 住；因此成功后那条
  **留在条带上**，前端只就地翻状态（失败按 id 翻回 `held` + toast + 重读对齐），不把卡抹掉。

## 移动与 PWA（q-mobile-ux-p1）

移动骨架 = 同一套 apps/web UI 的窄屏投影（方案 A：responsive web + PWA 增强），
无移动专用组件树。设计稿 = 外层仓 `docs/dev/design/q-mobile-ux-p1-design.md`。

### 导航 IA 单源

- BottomNav（`max-compact:` 常驻）**配置化**（q-mobile-ui-restructure F2，用户裁 2026-12-04）：
  默认 = chat / teams / mine；**mine 常驻末位硬约束**（不可移除亦不可移动）；cap≤5 含 mine；
  配置 = `config.set mobile.bottomNav`（JSON string，CORE_SETTINGS type:'string' +
  uiStore overlay 读零写）；词表 18 冻结（NAV_GROUPS 14 + designLab/observe/settings + mine）
  客户端镜像 validator fail-loud（`app/mobile-nav.ts` ≡ packages/config/mobile.ts）。
  定制 UI = 设置→底部菜单栏节 picker（已选拖序/移除 mine 除外 + 可添加 17 方形块）。
  pending 由会话页 pending bar 承接，不进**默认**底导（sidebar-restructure 契约守）；
  MinePage items 分区可达 + 可添加集含 pending。
- **More sheet 移动退役**（F2）：⋯ 钮 + ModalShell ≤680 移除；非底导域由 **MinePage**
  承接 = **buildNavModel 单源投射**（≡DomainNav，六分区 + 系统分区 designLab/observe
  方形 grid **恒 2 列** + 页底设置横条→设置整页）；**底导已有的 tab 块不在 grid 重复渲染**
  （判据同 pin：`blockTabId` ∈ 当前底导 tabs ⇒ 滤掉，整组滤空则不渲染，webui-polish-bc
  2026-12-07，用户反馈「tab 与页面内卡片导航重复 / 栅格列数不一致」）；
  NAV_GROUPS 单源派生 MinePage + 桌面侧栏
  两形态勿双份维护；mine 路由 = Domain 联合 additive + Route 深链（桌面零渲染）。
  域增长时桌面侧栏与 MinePage 同步演进（同源）。设计稿 = 外层仓
  `docs/dev/design/q-mobile-ui-restructure-design.md`（nav IA  supersede q-mobile-ux-p1）。

### 触摸可达性（设备判据）

- **hover-reveal 三件套**：一切 hover 显现的操作必须
  `group-hover:opacity-100` + `focus-within:opacity-100`（键盘）+
  `pointer-coarse:opacity-100`（触摸常显）。判据 = **设备（pointer）非宽度**：
  `max-compact:` 只管布局不管可达性（coarse 平板 681–1023 仍触摸）。
  常显不等于放大：视觉尺寸可紧凑，热区由 coarse min-44 保障。
- **coarse ≥44px 可点目标**：抽屉 / More / 弹层内可点元素一律 IconButton
  （自带 `pointer-coarse:min-h/min-w-touch`）或显式 `pointer-coarse:min-h-touch`；
  禁裸小按钮。导航组头 / NavItem / palette-option / 底导 picker 方形块已照此补偿。
- safe-area：BottomNav 底衬、composer 底衬走
  `--dock-safe-bottom`；MobileAppBar 顶衬 `env(safe-area-inset-top)`；抽屉横屏左衬 `[padding-left:env(safe-area-inset-left)]`；
  `modal-pad` 小屏分支保留左右 env inset（横屏刘海机）。
  移动档（≤680）底导**在流内**（flex 兄弟，非 fixed）⇒ `--dock-safe-bottom: 0px`、安全区
  由底导自己承担，composer 与底导的缝由 `--dock-gap`（12px）给；底导顶缘另有
  `border-t border-line` —— 暗色档 elev-1 是空阴影、底导与页面同底色，没有这条线时
  折线处滚动的行像被盖住（webui-polish-bc 2026-12-07，复现：390×844 + 安全区 47/34）。
- composer 键盘：`visualViewport → --vvh → --dock-max-h` 公式链（tokens.css）+
  `interactive-widget=resizes-content`；transcript 贴底跟随由既有
  `useStickyBottom` ResizeObserver 承担（pinned 贴底保持、非 pinned 不强制滚底）。
  **零新增断点**：新样式一律 `max-compact:` / `pointer-coarse:` variant（R5 见下）。

### 连接唤醒（D5）

`gateway/use-wake-reconnect.ts`：`online` / `visibilitychange→visible` / `pageshow`
触发器 ⇒ 复用既有 `retry()`（probeThenConnect 即时探测，**不新写重连函数**）。
grace 2s / 退避 / attempt 归零全走现链（link-status / connection-handlers）；
终态（鉴权 / Origin / 协议关码）不自动重试；同窗 2s 防抖至多一次。
可见状态零新增：仍是 shell-stale chip + MessageBar ambient（more-meta 连接行已随 More 退役删除）；
移动未连/失连 = ConnectPrompt 中央提示（点击跳 GatewayView 引导态唯一入口，connecting 宽限不提示）。

### PWA 层（R1：SW = 派生缓存，非第二权威壳源）

- `assets/manifest.webmanifest`（publicDir = 仓库根 assets/）：name Vessel、
  display standalone、start_url /、icons SVG(any)+192/512 PNG；index.html 挂
  manifest + 亮暗 theme-color（值 = tokens.css `--surface`）。
- `assets/sw.js`：**index.html 恒 network-first**；构建指纹（`/build.json` 的
  `builtAt`）变化 ⇒ 旧指纹资产桶与派生壳缓存整桶作废。内容哈希资产
  （/assets/*）在指纹命名空间内 cache-first。接管面 = fail-closed 白名单
  （导航 / /assets/* / 品牌静态文件）；其余路径（/build.json、/v1/、/platform/、
  /health、/web/ SSE、/nodes/<id>/ 代理数据面）一律不接管。
  **禁 cache-first 全壳**：产物过期单源 = 网关 build.json + `useOutdatedBuild`
  （15.5 / L-030），SW 缓存只是离线兜底派生副本。
- 注册：`app/service-worker.ts`，**仅生产构建**（dev 不干扰 Vite HMR）；
  回前台 `registration.update()`；新 SW skipWaiting+claim 但**不自动 reload**
  （刷新由用户点，与 useOutdatedBuild 同口径）。
- 安装引导双落点（事实单源 `src/pwa-install.ts`）：
  ① MessageBar 一次性 info chip——触摸设备 + 第 2 次访问 + 连接 open 才出，
  「不再提示」localStorage 永久记忆，× 只关本会话；
  ② ConnectionSection 常驻小节——Android beforeinstallprompt 一键 /
  iOS 诚实 3 步手动文案（无假按钮）/ standalone 检测（display-mode 单源 +
  navigator.standalone 兜底）。文案不承诺推送 / 离线（P2/P3 边界）。
- 凭据安全面 P1 不动：sessionStorage-only 保留；PWA 冷启动凭据丢失走既有
  SetupPage 引导流。

## 硬规则

1. **禁字面量 arbitrary value**：`p-[13px]`、`text-[12.5px]`、`bg-[#111]`、
   `w-[420px]` 一律不写。引用动态变量的值可以保留，例如
   `max-h-[min(86dvh,var(--modal-max-h))]`、`text-[var(--size-sm)]`。
2. **禁裸 hex / 内联颜色**：className 与 `style` 里都不写 `#rrggbb`；
   用 L1 颜色 utility。`style` 只用于位置 / 动态尺寸（`top`、`left`、`maxHeight`）。
3. **新 primitive 先进 L2**：跨域复用的按钮、标签、卡片、弹窗、搜索、状态先加到
   `components/ui/**` 并带 CVA variants；域专用组件留在 `domains/<domain>/`，
   但不得重写 L1 颜色与 L2 交互。
4. **L3 只组合**：布局用 utilities（`flex` / `grid` / `gap-*` / `p-*` /
   `max-compact:*`），语义色用 L1 token，交互用 L2 组件。
5. **文案走 i18n**：新增 key 同时加 `messages/zh-CN.ts` 与 `messages/en.ts`；
   技术词 / 命令 / 错误码保持原文。
6. **可访问性不回退**：`ModalShell` / `ActionMenu` / `SegmentedTabs` / `Tooltip`
   的焦点、键盘、Esc、portal 行为由 L2 保证，不要在业务页绕过。
7. **提示统一走 MessageBar**：所有 transient message / banner / interaction summary
   统一经 AppBar 中心 `MessageBar`；禁止新增 fixed toast / banner / 右下角浮层 /
   自建通知区域。`ToastProvider` 只提供 API，不渲染。

运行 `bun run check:web-styles`（CI Architecture job 也会跑）检查第 1、2 条。

## 桌面壳（Electron，apps/desktop）

桌面壳以**架构 A** 顶层窗口加载 gateway 托管的本 webui（`loadURL(gateway origin)`）：
hash 路由/响应式断点/0.58 代理同源整链/CSP/cookie/插件 iframe 全部原样，
**apps/web 零改动**（无桥时行为逐字不变；`window.vesselDesktop` preload 桥是
additive 面，P2 才消费）。事实家叶：[architecture/desktop-shell.md](architecture/desktop-shell.md)。

**壳与 webui 更新双轴解耦**：webui 随 gateway 部署即时更新（build stamp 机制原样，
`useOutdatedBuild` 过期提示刷新）；壳更新只更新原生面（窗口/菜单/tray/
通知/连接设置），三平台统一「更新检查通知 + 手动下载」（无自动更新，
见事实家叶）。两轴版本各自单源——壳版本 = 根 package.json 构建时注入，
webui 版本 = gateway served build。桌面相对浏览器的增量（tray pending 计数/
OS 通知/窗口记忆）全在壳主进程，经平台 token + 0.58 代理消费既有端点，
不新增服务端面。

## legacy CSS 状态（P2 + P3 收口后）

P2 已迁移 Settings / Integrations / Runs / Observe / Nodes / Agents / Teams / Team / Chat
与 Markdown 渲染器；P3 又迁移了 app shell、表格与命令面板滚动结构。
`src/styles/**` 现在只剩：

1. **chat 工作区与 P3 之后的范围**：`layout.css` 的 chat-workspace / conversation /
   composer-area / resize-handle / 1023 媒体段。
2. **未迁移域**：`hub.css`、Gateway 的 `.panel` / `.diag-list`、`team.css` 的响应式布局、
   `attention.css`、`tools.css`。
3. **基础层**：`tokens.css`（唯一值来源）、`base.css`（body / 控件 / `.mono` / `.dim` /
   forced-colors）、`components/responsive.css`（pointer-coarse）。
4. **仍需保留的 marker**：
   - `state-*`：States 组件、测试与 forced-colors；不计划移除。
   - `.link-btn`：仅作为链接按钮的 legacy 视觉保留（`CopyButton` / 底部提示等），
     新代码用 `Button variant="link"`。
   P2/P3 的 `btn` / `btn-primary` / `search-input` / `icon-btn` / `action-menu` /
   `modal-body-scroll` / `filter-bar` / `domain-view` / `domain-content` / `data-table` /
   `col-*` / `row-active` 已清零。
5. **断点**：新代码用 `max-compact:`（680）与 `max-wide:`（1023）。其余断点不能静默
   折进这两个 token，逐条保留如下：

   | 断点 | 使用位置 | 能否用 680 / 1023 替代 | 保留原因 |
   | --- | --- | --- | --- |
   | 720 | `domains/nodes.css:58`（`.net-select` 全宽、`.net-command` 两列改一列） | 否 | 681–719 是节点表单的窄桌面区间；折到 680 会让命令块在窄列里溢出，折到 1023 会过早单列。 |
   | 720 | `domains/teams.css:25`（`.teams-grid` 单列、detail head padding） | 否 | 240px 卡片网格在 681–719 仍可排两列；680 会提前变成移动布局，1023 会过早单列。 |
   | 900 | `domains/attention.css:72`（隐藏第 4 列起，改三列 grid） | 否 | 六列 attention 表格在 901–1022 仍能容纳；折到 1023 会过早隐藏 agent / team 列，折到 680 会保留溢出列。 |
   | 1199 | `team.css:218`（`.team-chat-body.has-members` 成员栏 272→240px） | 否 | 这是成员栏宽度降档，不是抽屉切换；1023 才切抽屉（`team.css:243`）。折到 1023 会让 1024–1199 提前失去常驻成员栏。 |
   | 1023 | `layout.css`、`team.css`、`DataTable` / 页面 utilities | 是 | 已统一为 `max-wide:`。 |
   | 680 | `layout.css`、`team.css`、`base.css` 等 | 是 | 已统一为 `max-compact:`。 |

   边界语义：Tailwind `max-compact:` / `max-wide:` 编译为 `<680` / `<1023`，legacy
   `@media (max-width: …)` 是 `<=`；恰好 680 / 1023 像素时行为差 1px，已在 P3 视觉差异中记录。
   新增断点必须先论证不能复用 680 / 1023，并同时更新本表。

迁移新组件时：
1. 组件改用 Tailwind + CVA，保持 public API 与行为。
2. 删除**仅被该组件使用**的 legacy 规则；删前 grep `src` 的 ts/tsx/css 与 `tests`。
3. 动态拼接类（`conn-*` / `nav-*` / `tone-*` / `toast-*` / `perm-*` / `active` / `open`）
   不得按字面量判死。
4. `styles/tokens.css` 始终是值来源；新增 token 用 `--shape-*` / `--size-*` 原值
   加别名，避免 `@theme inline` 自引用。

`Integrations → Tools`（`domains/integrations/IntegrationsView.tsx` 的 `ToolsPanel`）
是 L3 参考实现：搜索 + `Button variant="chip"` + `Badge` + Tailwind 卡片网格。

P2 接受的视觉差异（记录，不逐一回改）：Section 标题 13→12.5、Stat 18→19、
Button 默认 12→11.5、部分 tracking / 行高取最近 token、Markdown 标题段距
0.7em→0.55em、Tool 结果最大高 220→224px。

## Agent「正在跑」的显示语义（快照 vs 实时）

名册行里的状态胶囊（`domains/agents/AgentListRow.tsx` 的 `<StatusChip status={member.state} />`）读的是 **`teams.get` 的 roster 快照**（`member.state`），而卡片排序用的是 **scheduler 的实时集合**（`health.get.runtime.scheduler.runningAgents`，仅用于 `teamsWithRunningMember` 排序）。两者**节拍不同**：

| 数据 | 来源 | 刷新方式 |
|---|---|---|
| 胶囊状态 | `teams.get` → `member.state` | `ROSTER_POLL_MS = 60_000` 轮询 ＋ 事件触发（`REFRESH_DEBOUNCE_MS = 250`），**事件水位只认「挂载之后」到达的事件** |
| 排序用「有成员在跑」 | `health.get.runtime.scheduler` | `NODE_HEALTH_POLL_MS = 60_000` 轮询 ＋ 事件（`HEALTH_RELOAD_MIN_INTERVAL_MS = 1_000`） |

**结论（不影响正确性，属既定 SWR 权衡）**：
- **在同一页面内发起 run**（先在 `#/agents` 打开页面，再 `runs.start`）⇒ 名册在**约一个采样间隔（实测 ≈0.5 s）**内把该 agent 翻成 `running`。
- **在页面之外发起 run**（RPC / 另一端 / CLI）⇒ 页面挂载时 `run.started` 已经发完、事件水位不覆盖，只能等 **≤60 s 的轮询基线**，期间屏上仍是上一次成功拉取的快照。
- ⇒ **要在截图/演示里同屏看到 `running`，请在页内起 run**；跨端起 run 时「状态看起来没变」是预期行为，**不是缺陷**（`data-status` 还会经 `normalizeStatus()` 归一化：未知值 → `pending`（`StatusKind` 归一，胶囊文案仍显示原文）、`active` → `running`，因此**不能用 `data-status` 反推原始 `member.state`**）。
