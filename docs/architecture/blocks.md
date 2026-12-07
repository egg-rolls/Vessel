---
title: 消息块协议（信封规范 / type 注册表 / vessel-block fence）
kind: current
triggers: [block, envelope, quote, session-ref, vessel-block, fence, lift, registry, 块, 信封, 引用, 会话引用, 提升, 注册表, 固定标记, legacy]
paths: [apps/web/src/domains/chat/block-registry.ts, apps/web/src/domains/chat/lift-blocks.ts, apps/web/src/domains/chat/block-views.tsx, apps/web/src/domains/chat/quote-ref.ts, apps/web/src/domains/chat/session-ref.ts, apps/web/src/domains/chat/reference-cards.tsx, apps/web/src/domains/chat/vessel-block.ts, apps/web/src/domains/chat/file-token.ts, apps/web/src/domains/chat/RefCard.tsx, apps/web/src/domains/chat/InlineText.tsx, apps/web/src/domains/chat/InlineRefChip.tsx, apps/web/src/domains/chat/use-ref-preview.ts, apps/web/src/domains/chat/use-in-view.ts, apps/web/src/domains/chat/attachment-preview-cache.ts, apps/web/src/domains/chat/ToolResultCard.tsx, apps/web/src/domains/chat/ToolImageCard.tsx, apps/web/src/domains/chat/MessageContentSurface.tsx, packages/core/src/runtime/tool-attachment.ts, packages/core/src/runtime/tool-calling-loop.ts]
---

# 消息块协议

> 块 P0（渲染统一）+ P1（信封规范收敛）+ q-block-cardshell-unify（用户正文
> token lift + CardShell 统一视觉，§3.2）+ P2（AI 泛化发送 attachToolBlocks，
> §4）的现态契约。设计依据：外层仓
> `docs/dev/reports/architecture-block-bootstrap-design.md` §2（main 裁示见其 §9）与
> `probe-block-protocol-report.md`。两条产品核心不变量（[message-invariants](message-invariants.md)）
> 是本协议的硬约束：**可见性对等**（块必须有确定性的模型侧文本投影）与
> **请求 append-only**（新格式只对新消息生效，历史逐字节不变，legacy 解析器永久保留）。

## 1. 三层架构：数据层不动，wire 层收敛规范，渲染层统一

```
数据层（保持）   refs[] + blob 池 + attachments RPC + 边界闸 + 投递对账 + notice 总线
wire 层（收敛）  Message.content 内统一信封规范（文本） + Message.refs（文件数据） + name（runtime 上下文）
渲染层（统一）   liftBlocks(message, ctx) → LiftedBlock[] → block-registry[type].component → CardShell/StreamCard/轻量表面
```

- **主 wire = content 内文本信封**：零服务端改动；活过排队/重启/重放/编辑；模型读的
  就是信封 ⇒ 可见性对等天然满足。
- **refs 不扩展**：`Message.refs` 语义是文件附件（绝对路径 + `file|image|document`
  闭集 + 边界闸 + ingest），quote/session-ref 无路径，塞进去污染闭集。
- **结构化 `Message.blocks` 字段 = 远期按需（P3 不承诺）**：仅当非文本 payload /
  交互状态立项时引入，完全照 refs 的 additive 模式（provider 忽略 / 投影保留 /
  读侧 normalize / 旧数据降级），请求侧投影必须与 UI 同构。

## 2. type 注册表（block-registry.ts）

形态照抄 `components/link-enhancers.ts`（外部 Map + version + useSyncExternalStore），
不另造第二套注册机制。一个 type 一条 `BlockTypeSpec`：

| 槽 | 语义 |
|---|---|
| `type` | 宿主原生名（稳定闭集）或插件命名空间 `x:<pluginId>:<scheme>` |
| `surface` | `card`（CardShell 静态卡）/ `inline`（正文内）/ `light`（气泡附属轻量块） |
| `lift` | 识别 + 提升；认不出返回 `[]`（正文原样留给后续/原文渲染） |
| `component` | 经 `block-views.tsx` 薄适配既有组件，不重写组件内部 |
| `compose` | 用户发送序列化（只有文本信封类有） |
| `order` | lift/渲染顺序：quote(10) → session-ref(20) → image(30) → notice(40) → file(50) → vessel-block(60) → body |
| `owner` | `'host'` 或 pluginId；插件禁用/热更新按 owner 整组注销 |

- 宿主原生 type 在 `lift-blocks.ts` 加载时注册（消费点 import liftBlocks 即完成）。
- 插件贡献 type 经 composer-extensions 既有桥映射进同一张表（inline 表面；正文内
  渲染仍走 link-enhancers 查表，注册表只登记治理身份）。manifest 校验 /
  contributionsFor 透传 / embed bridge 加载全复用既有链。
- **未知 type 一律原文渲染**（兜底不变）。
- 表面统一的是 **token 与槽位契约，不是强制一个组件**：静态卡一律 CardShell；
  可折叠时间线块走 StreamCard（EnvCard/AgentMessageCard）；轻量附属块（quote，
  用户裁定）保留自有 class 共享 design token。

## 3. 统一信封规范（收敛既有 5 套）

1. **标记固定、locale 无关**。范本：quote `[引用消息`（刻意固定中文，AI 侧口径
   稳定）。反例已修（P1，main 裁④）：session-ref 头部曾用 `t()` 随 UI locale 漂移。
2. **严格形状 + 失败兜底 null**：完整形状才提升（header 行 + payload 行 + 空行）；
   流式未收全返回 null 原文渲染，语义逐字保留（否则流式闪烁回归）。
3. **既有格式全部保留为 legacy 解析器**（历史消息逐字节不变，不回填不改写）：

   | 信封 | 标记 | 解析器 |
   |---|---|---|
   | quote | `[引用消息 <id>]` / `[引用消息]` + `> snippet` | quote-ref.ts#parseQuoteEnvelope |
   | session-ref | `[引用会话]` / `[Referenced sessions]` 双词 + `- 「title」 · k: v …` 行 | session-ref.ts#parseSessionRefEnvelope |
   | tool image（legacy） | `[tool image]` 注记 + 结构化 refs | transcript-items.ts#toolImageRefsOf（ToolImageCard 冻结 legacy 渲染器，零改动） |
   | tool file（legacy） | `[tool file]` 注记 + 结构化 refs | file lift 按 refs 出 chip，注记为正文 |
   | tool media（现态） | `[tool media] N … from tool X:` 锚 + 每 ref 一行 `[basename](<vessel-ref:path>)` token + refs | tool-media lift（order35）剥锚行伪消息过 liftBlocks → ToolResultCard（StreamCard 基座）内容插槽 |
   | refs 尾注 | `[refs] N attachments: …` | refs-notice-hook（服务端注入，Web 按 name 识别） |
   | runtime notice | `[runtime] <summary>` + `  · ` details 行 | env-notice.ts#runtimeEnvCard |
   | file token | `vessel-ref:` scheme markdown 链接 | 用户正文：InlineText/InlineRefChip 内联 chip（file lift 停剥正文，`liftBlocks().inline` 分流）；助手正文：宿主 vessel-ref enhancer / 插件 FileRefLinkCard |

4. **新 type 统一 fenced 格式**（见 §5 vessel-block fence spec）。
5. **块与 refs**：块**引用** refs（按 path/sha256），不复制字节、不替代 refs。
   image 块 = refs[kind=image] + 注记的渲染提升；file 块 = 正文 vessel-ref token
   内联 chip + 剩余 refs 尾部 chip（occurrence 去重，见 §3.2）。数据通道（ingest/边界/投递）
   一个字不动。
6. **块与 notice**：notice 保持独立 runtime 通道（hook 注入 / scope 词表 /
   cadence / 签名去重），**不并入块 wire**——它是 runtime 事实不是业务内容，
   生命周期不同。统一只发生在渲染层：notice 注册为 block type（lift=runtimeEnvCard）。

### 3.1 session-ref 固定标记（P1 决策记录）

- **canonical（新发送恒写）**：头部 `[引用会话]`；field 固定 key `agent` / `team` /
  `node` / `session_id`。compose 不再走 i18n（`chat.sessionRef.field.*` 三键已删；
  `chat.sessionRef.header` 保留给 SessionRefBlock **显示侧**卡标题——显示侧随
  locale 合规，wire 侧不许）。
- **legacy（永久双认）**：头部 `[引用会话]` / `[Referenced sessions]`；field zh 标签
  `团队` / `节点`（canonical 优先：`team ?? 团队`、`node ?? 节点`；`agent` 双语同形）。
- **只对新发送生效**：照 refs-notice-hook 前缀不变三机制（永远末尾追加 / 历史
  notice 不重新渲染 / 进程内签名去重）的兼容口径——历史消息里 zh/en 两种拼法
  逐字节保留，解析侧双认，零回填。

### 3.2 用户正文 vessel-ref token 内联 chip（图片内嵌气泡精炼改判）

> 改判（2026-02，设计稿评审 PASS + 三裁示）：用户气泡 = **纯文本 + 内联 chip
> 轻量混排，不经 Markdown 解释**（ADR-061 纯文本精神不变：人手星号 / 井号
> 逐字保留）。q-block-cardshell-unify 的「token 剥出正文成块区卡」退役。

- **canonical 形状唯一**：`[name](<vessel-ref:path>)`（尖括号目标形，与
  RichComposer `buildAtomicToken` / 插件 drop-handler 同形）。只认完整形状：
  半截 token 正则不命中 ⇒ 原文保留（流式逐字不闪，与信封 null 语义同构）。
- **token 留 body 原位**：`scanFileTokens` 只扫不剥；file lift（order 50）仍做
  occurrence 匹配，但结果经 `liftBlocks().inline` 分流，消费点喂 `InlineText`
  在**气泡内**渲染（token 原位 chip + 剩余 refs 尾部 chip 行，裁示①）。
  file 块不进块区（FileBlockView = null 视）。`role:user` only。
- **InlineText 零第二解析器**：分段 = RichComposer `segmentByKnownSchemes`
  （composer 同一核心）；scheme 集 = 宿主 vessel-ref ∪ 已注册 atomicSchemes ∪
  link-enhancers。文本段 pre-wrap 原样；vessel-ref → 宿主原生 `InlineRefChip`；
  其他 scheme → 插件 link 卡，未命中 → 原文。
- **去重镜像 composer**（`refsToAttachmentsFiltered` 同一口径）：token
  occurrence 按 path 计数消费结构化 ref（先到先配）——被消费的 ref 不再出
  chip（chip 即其视图，继承 sha256 / 权威 kind / 投递状态），剩余 refs 进气泡
  尾部 chip 行。每个 ref occurrence 恰好渲染一次。投递状态按**完整 refs** 的
  image 同序消费后分流。空气泡判据 = body 非空 ∨ 有剩余 refs。
- **助手 vessel-ref = 宿主原生接管**（裁示③）：Markdown `LinkInline` 先查宿主
  原生渲染器（`registerHostLinkEnhancer`）再查插件 ⇒ 插件禁用不露原文，
  插件 bundle 零改动。形态与用户侧 chip 同形；点击有字节 → 同形大图
  （ImageLightbox 带路径行 + 复制），无字节 → 复制路径（FileRefLinkCard
  点击复制升级为可见性对等）。
- **取值两路不合并**（§2.6 设计稿裁定）：匹配 ref → `useImageBlob`（sha256 +
  会话闸，LRU 缓存）；无 ref → `useAttachmentPreview`（`attachments.preview`，
  path 寻址 + 过期探针，经 attachment-preview-cache 去重）。**承重验收点**：
  chip 视口懒加载（IntersectionObserver，入视口才探预览）+ 同 path 缓存 /
  inflight 去重，防长历史多图翻页 RPC 风暴。非图一律图标 chip；**PDF 点击预览
  （2.2.4 宿主 PDF 字节预览通道，`use-ref-preview.ts` isPdf，RefCard/InlineRefChip
  两侧同形）**。历史只读：只解析投影，不回填不改写 `Message.content`
  （复制 / 编辑 / quote 仍拿原文逐字节）。
- **工具附件 token 化**（q-tool-card-slot，取代内嵌批裁示②「注记保留折叠」）：
  工具返回改 `[tool media] N … from tool X:` 锚 + 每 ref 一行 vessel-ref token，
  经 tool-media lift 剥锚行伪消息过 liftBlocks → `ToolResultCard`（StreamCard 基座）
  内容插槽（token 原位 chip + delivery 三态 chip 经 matchFileTokens 继承）。
  refs 通道原样 ⇒ vision/plan 只读 refs，传输/内联零变化（与 composer 用户附图同形）。
  `ToolImageCard` **冻结为 legacy 渲染器**（只认旧 `[tool image]` 前缀，历史双认永久，
  零改动；PDF 点击预览经 use-ref-preview isPdf 共享路径不回归）。`toolImageRefsOf`
  判定函数扩「旧前缀 ∨ 新锚」，3 非渲染消费点（isCardInputMessage/inputsByRun/lastUserTs）
  自动双认。ToolCard 自身输出分区纯 pre 不动（任意工具输出不得默认 markdown）。

## 4. 双向发送路径

**AI→用户**（泛化唯一既有结构化注入通道，不新造工具）：

| type | 路径 | 状态 |
|---|---|---|
| quote | 模仿信封（双向同形已通）；工具经 `attachToolBlocks` surface 时 loop 注入信封原文 | 现态（P2 泛化） |
| image | media view → attachToolImages WeakMap 回执 → loop 追加带 refs 的 user 消息；content 改 `[tool media]` 锚 + vessel-ref token（q-tool-card-slot），refs 原样 ⇒ 传输零变化 | 现态；P2 泛化为 `attachToolBlocks` 特例 |
| file | `[name](<vessel-ref:path>)` markdown 链接；工具经 `attachToolBlocks` surface 时 loop 注入 `[tool media]` 锚 + token + refs（q-tool-card-slot 取代 `[tool file]` 注记） | 现态 |
| table/code | markdown 原生；结构化场景 AI 产出 vessel-block fence；工具经 `attachToolBlocks` surface 时 loop 每块注入单闭合 fence | 现态（P2 泛化；fence spec 见 §5） |
| notice | 宿主 hook 注入，**不开放给业务块** | 现态 |

P2 注入形状（`tool-calling-loop.ts#toolBlockMessages`）：本批工具结果全部写回后
**按 type 分条**经既有 `appendInjectedMessages` 追加 user 消息（身份盖章 / 事件 /
落盘全复用；末尾追加 ⇒ 前缀守卫天然满足）。分条是硬要求：legacy image lift 按
「`[tool image] ` 前缀 + image refs」整条成卡（吞正文），新 `[tool media]` 锚经
tool-media lift 剥锚行成 ToolResultCard 插槽，fence 试点要求整条正文恰为
单闭合 fence —— 混合内容塞一条会被卡吞掉。回执入口严格形状校验
（`tool-attachment.ts`，table/quote/code schema 与前端 vessel-block.ts 同口径），
坏条目静默丢；handler 签名不变（工具零感知）。

不做 `send_block` 专用工具：media 回执模式已证明「工具结果附带结构化内容 → loop
追加注入消息」是最小侵入路径；新造工具会多出第二套注入语义，且与「owner 回复
文本人类直接可见」既有裁定冲突。

**用户→AI**（composer）：草稿态 composerDraftStore quote/sessionRefs/refs 槽；
发送序列化固定顺序 quote 信封最外 → session-ref 块 → 正文（useChatSubmit）；
refs 走结构化参数不进正文。插入 UX 走 RichComposer 原子 scheme（新 type = 新
scheme 贡献或宿主原生动作），不需要第二套富编辑器。发送闸门（refs 形状校验 /
路径边界 / 条数上限 32）全不动。ComposerBlockBar 泛化本批不做。

**引用卡片 placement 统一单源**（q-reference-card-unify，宪法 15）：quote /
sessionRefs 与图片/资源（vessel-ref）**同一套原子卡 placement 机制**，消灭「输入框
上方 chrome 行」这第二套路径。两条**宿主原生** AtomicScheme `vessel-quote` /
`vessel-session`（`reference-cards.tsx`，vessel- 保留前缀同族）直接 concat 进
Composer 喂 RichComposer 的 atomicSchemes——**不经插件 manifest/贡献桥**（宿主功能
走「宿主原生动作」档）。状态仍单源权威在 composerDraftStore（quote/sessionRefs 槽
不动）；token 只是正文锚，卡片数据按 target 经 React context（portal 保留树上下文）
从权威字段解析；卡片视觉复用既有件（quote 卡 = `QuoteSummary` 与回落预览条共用条身，
session 卡 = `sessionRefBadges`/`sessionRefDescription` 与回落 chip 同一套数据规则）。
**双视图同源**（与 file-ref 完全同构）：正文有锚 token ⇒ 输入框内行内卡；无 token
（旧草稿/编辑回填/quote 无 messageId）⇒ **回落上方行**（ComposerQuoteBar /
ComposerRefsArea 渲染点保留作回落视图，非第二套机制，永久兼容旧草稿）。入口插锚：
quote 经 `quoteSignal` nonce（ChatView→ComposerSlot→Composer）`replaceQuoteToken`
单槽顶替（先剥旧 vessel-quote 锚再插新，一次 onChange 避免删/插两步竞态）；session
drop 指针位置 `insertAtomic`（store 去重/上限后才插）。**发送剥 token 走既有信封**：
submitText 先 `stripReferenceTokens`（分段核心 segmentByKnownSchemes，零第二解析器；
只剥 vessel-quote/vessel-session，vessel-ref token 留 body 裁定不动）再 composeQuoteText
∘composeSessionRefText ⇒ **wire 逐字节不变零服务端改动**（草稿锚不随消息发送，区别于
vessel-ref §3.2）；草稿清空守卫比较含锚原文 rawTrimmed，sameQuote/sameSessionRefs
守卫不动，重试不叠信封。**canSend 按剥 token 后正文判**（quote-only/session-only 不因
token 文本变可发送，保住「必须有正文」现语义）。孤儿锚守卫：token 在而权威字段缺/
不匹配 ⇒ 剥 token 不画死卡（fail-safe）。消息侧 InlineText scheme 集不含这两条宿主
scheme（草稿 token 不发送，天然不见）。

**A2A（agent send，P2 additive）**：工具面暴露 `refs` 参数（与用户 send 同一
`normalizeRefs` 形状归一），owner 路经 `service.dispatch`、成员路经
`TeamService.send` 主 dispatch + Team 日志 mention 条目携带引用。边界：refs 是
node-local 路径，地址（2/3 段）/ human 显式拒绝（federation wire 无 refs 字段，
不扩 wire）；裸名只在本队解析、不再升级到本机其它 Team / 可访问节点
（q-send-bare-name-own-team），本队无该成员即 unknown_member；`message_id` 重投与
refs 互斥（既有消息自带 refs）。
`inline?` 同形透传（file-ref-ux A1：`normalizeRefs` 只写 `true` 键，缺省 = 不内联；
入池闸在装配层按它判定，与用户 send 同一口径）。

## 5. vessel-block fence spec（新 type 统一格式，文档先行）

````
```vessel-block
{"type":"table","caption":"…","columns":[…],"rows":[…]}
```
````

- **info string 精确匹配 `vessel-block`**（不带其他 info 词；与用户手打文本碰撞
  概率极低）。试点只认 ``` 围栏（`~~~vessel-block` 不提升，按原文渲染）。
  markdown 原生：解析器已认 code fence，AI 可直接产出（就是写一段 fenced
  code，无需新工具）。
- **闭合才认**：流式期未闭合围栏不提升——既有保守策略（markdown-parse 把未闭合
  fence 吃到 EOF）按原文降级为 code 块逐字渲染，正文一行不丢。
- **按 type schema 校验**：JSON 解析失败 / type 未注册 / payload 形状不对 ⇒
  不提升，fence 原文渲染（markdown code 块兜底，不猜、不吞字）。
- **模型侧投影 = fence 原文**（可读 JSON），可见性对等天然满足。
- **markdown 原生优先裁定**：Markdown.tsx 已原生渲染 table（横向滚动 + 复制按钮）
  与 code（lang 徽标）——简单场景**不需要** vessel-block，直接写 markdown。
  fence 只用于结构化 payload 场景；**不为 table/code 造独立卡**。

### 5.1 试点范围（P1，最小）

- **整条正文恰为一个闭合 vessel-block fence**（前序信封剥掉后，trim 比较）才
  lift；正文中段 fence 保持 markdown 原生 code 渲染（原生够用裁定的直接推论）。
  这与 lift 契约「一条消息每个宿主 type 至多提升一块」一致。
- **试点 type = `table`**（P2 扩 `code`，见下），schema（严格，坏 payload 原文兜底）：

  ```jsonc
  {
    "type": "table",            // 必填，精确匹配
    "caption": "…",             // 可选，非空字符串
    "columns": ["列1", "列2"],  // 必填，非空字符串数组，≥1 列
    "rows": [["a", "b"]]        // 必填，数组；每行是字符串数组且长度 == columns.length
  }
  ```

  单元格只收字符串（数字/嵌套/缺列一律拒收 → 原文渲染）；行可为空数组（空表合法）。
- **P2 扩 type = `code`**（AI 工具 attachToolBlocks surface 的代码块），schema：

  ```jsonc
  {
    "type": "code",      // 必填，精确匹配
    "language": "ts",    // 可选，非空字符串（投影为 fence info string）
    "code": "…"          // 必填，非空字符串（可含任意字符）
  }
  ```

  投影 = markdown 原生 fenced code（复用 Markdown 组件高亮/复制，不造独立卡）；
  围栏自适应加长（比正文内最长反引号串多 1，≥3）防内嵌 ``` 提前闭合。
  core 入口校验（tool-attachment.ts）与前端 schema 同口径（两份校验是 bundle
  隔离的刻意代价，改一处必须同步另一处）。
- **渲染复用 Markdown 原生 table**：payload → markdown 表格文本 → 既有 Markdown
  组件（组件复用第一原则，不造新卡）。caption 渲为表格前强调行。
- 注册进 block-registry（`type:'vessel-block'`，order 60，surface card 档但组件
  复用 Markdown），lift 管线见 lift-blocks.ts。

## 6. 兼容与迁移

| 既有资产 | 策略 |
|---|---|
| quote 信封 | 格式不变；lift 已收编注册表 |
| session-ref 信封 | 新消息固定标记（§3.1）；旧消息双词 + zh field legacy 永久 |
| [tool image] 注记 + refs（legacy） | 不动；ToolImageCard 冻结 legacy 渲染器（历史双认永久，PDF 不回归） |
| [tool media] 锚 + token + refs（现态） | tool-media lift → ToolResultCard 插槽（q-tool-card-slot）；旧 [tool image]/[tool file] 永久双认 |
| vessel-ref token + 插件卡 | 用户正文 token 内联 chip（InlineText/InlineRefChip，§3.2）；助手正文宿主 vessel-ref enhancer 优先（x:file-refs:vessel-ref 登记不变），插件 bundle 零改动 |
| vessel:notice / [refs] / [runtime] | wire 不动；notice lift 收编 |
| 历史消息（无 message_id / 旧 locale 头部） | 全走 legacy 解析器 + 既有降级；**不回填不改写** |
| 旧 gateway / 旧 node | images.blob not_found ⇒ 元数据 chip（既有）；无 composer 贡献 ⇒ 空注册（既有） |

流式硬约束逐字保留：**信封未收全返回 null / 不提升半截块**（quote / session-ref /
vessel-block fence 同语义）。

## 7. 边界与红线

- **[message-invariants](message-invariants.md)**：可见性对等（§1）与请求
  append-only（§2）是本协议全部决策的推导前提；任何「读侧滤镜」式重解析改写
  历史都违规。
- **[ADR-099](../adr/ADR-099-plugin-contribution-surfaces-and-trust.md)**：数据面
  归宿主（refs/blob/attachments/边界闸/投递对账），UX 面可插件（块的渲染组件与
  composer 插入经 contributes 贡献）；插件 type 带 `x:` 前缀防撞名，信任/加载/
  注销全走既有插件机制，不新造第二套。
- **红线（P1 立，P2 后仍有效）**：wire/服务端结构化字段（Message.blocks，P3）；refs
  扩展；notice 并入块 wire；ComposerBlockBar；历史回填改写；为 table/code 造独立卡；
  新造 send_block 工具（P2 裁定：泛化既有 attachToolImages 回执为 attachToolBlocks，
  不造第二套注入语义）。AI attachToolBlocks 已于 P2 落地（§4）。