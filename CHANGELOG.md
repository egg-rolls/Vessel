# Changelog

> 本文件保留全历史节；当前版本态以 [`docs/versions/CURRENT.md`](docs/versions/CURRENT.md) 为 O(1) 入口。
> 所有历史版本在 [`docs/versions/`](docs/versions/INDEX.md) 中按版本一文件保存，
> 索引见 [`docs/versions/INDEX.md`](docs/versions/INDEX.md)，当前版本见
> [`docs/versions/CURRENT.md`](docs/versions/CURRENT.md)。
>
> 变更记录遵循 [Keep a Changelog](https://keepachangelog.com/)。
> 标准 SemVer（用户裁决 2026-11-25 终版）：breaking→major / feature→minor / fix→patch。
> 版本 = 代码契约身份，不绑发版节奏。major=2（单一真相源架构 breaking）。
> 管理规则见 [`docs/DOC-MANAGEMENT.md`](docs/DOC-MANAGEMENT.md)。

## [3.1.0] - 2026-12-07

> 会话信息五组只读增强＋设置内「身份与登录」只读面板＋webui 移动端修整三批＋usage 价格源桥接＋config 写者归属审计（P0 微批 2a）＋archive_notice 占位锁定＋模型注册表只读 RPC `models_list`＋basic-tools 路径方言 fail-loud＋send 裸名仅本队＋llm 输出预算截断分类。
> 自 v3.0.0 以来 39 提交（fix 16 / feat 10 / docs 5 / style 1 / 非 conventional 前缀「q-send-bare-name-own-team:」4＋「q-model-registry-models-list:」3；冻结点 `9bac4f9f`＝`git ls-remote origin refs/heads/main` 实测；线性 ff-only、零 merge；128 文件 +8811 / −2054）。
> **minor 收口（feat 10 条，零 breaking）**：新增面全部 additive（只读面板与字段、审计字段、锁定码、事件接线、只读 RPC、配置块缺省关），无配置键删除或改名、无命令／CLI 变更、无 RPC 方法删除。**三处行为收紧且无兼容开关**（main 裁：bump＝minor——三条均属**错误路径收紧**（静默错投／静默错位／无谓重试 → 显式失败），非契约删除或数据不兼容；逐条行为变化与影响面见 `docs/versions/3.1.0.md`「迁移 / 兼容说明」）：①成员工具面 `send`／`read` 裸名·裸 id 跨队由「静默 queued 到 main」改 `unknown_member`（main 裁示采纳）②win32 宿主 basic-tools `read`／`edit`／`write`／`grep` 收到不可解析的 POSIX 绝对路径由「静默落到当前盘根」改 fail-loud 报错（曾致整份文件丢失）③`finish_reason=length` 且本轮不可用时不再盲目重试、不再回放半截工具参数。
> 主线：会话信息与 auth 只读面板（q-session-info-enhancement M1a／q-unified-auth-panel M1）、模型注册表 onboarding（B2 引导态＋B3b presets 消费）＋只读 RPC `models_list`（q-model-registry-models-list M1）、capability-approval M5（agent 应答 ask）、config 写者归属（微批 1＋2a）、会话占位锁定（archive_notice）、webui 移动端修整与 masterkey 登录面、usage 价格源桥接、mcp.list 事件接线、basic-tools 路径方言 fail-loud、send 地址解析收紧、llm 输出预算截断分类、gateway 重启审计落同一 sink（微批 2b）。

### Added
- **会话信息五组只读增强（q-session-info-enhancement M1a；`e5a27fb7`）**：`SessionInfoPage` 重组为五组 IA（身份／时间与规模／上下文压缩／用量／运行），桌面与移动同组件；纯前端只读（`config.get context.*`＋`sessions.get` detail），零新增写 RPC、零前端推导、缺字段不画行不写死默认；类型 additive（`SessionViewExtra`／`SessionEventCursor` 独立导出，既有 `SessionDetail`／`SessionInfo` 字段集未动）；i18n zh/en 键集全等（126）。
- **设置内「身份与登录」只读面板（q-unified-auth-panel M1；`1834c8b4`）**：设置新增一级分类，桌面 dialog 与移动 page 同一 IA，六分区只读概览（登录总开关／会话持久／登录方式／用户白名单／两步验证／安全提示）；复用既有 `config.get` 快照，零新增读 RPC、零写 RPC、零 config 写；secret 绝不回显值或掩码占位符、绝不写回（规避 `q-config-secret-mask-roundtrip`）；i18n 43 键 zh/en。
- **模型注册表 onboarding B2（`314f3204`）**：`ModelsView` 未配置态升级三入口面板（我有 key／帮我申请／用本地模型，复用 `CARD_SURFACE_CLASS` 零新组件）＋`ModelForm` 引导模式 C1 五步（选 provider→申请页外链＋1-2-3→粘贴 key＋baseUrl→单步 test 验证→`model_set`＋`default_set` 完成态）／C2 本地三步，高级模式全字段保留可切换；失败就近三段式＋GUI 动作、raw code 归诊断折叠、不静默重试不冻结 UI；i18n `guide.*` 120 键 zh/en；安全基线——key 提交即清不回显、来源仅 `hasValue`／`apiKeyEnv` 元数据、test 入参无明文、零日志。
- **模型注册表 onboarding B3b（`234806d7`）**：引导流消费 B3a presets——`list` 响应 additive `presets?`（`VendorPresetsDto`，旧服务端缺省容忍）、选 provider 按协议键匹配自动填 baseUrl（可改，缺失留空＋必填不变）、默认模型存在则预填（anthropic 无默认 ⇒ 留空＋必填）、步 2 取 key 前缀提示（`sk-`／`sk-ant-`／`AIza`，未知省略）、预填态 hint 明示「预填可改」；`SecretInput` password↔text 本地态＋`aria-pressed`＋`aria-label`、保存成功回 password、去 `autoComplete=off` 放开密码管理器；`CredentialsView` key 字段同构接入；零新增 RPC。
- **capability-approval M5-1（ask agent 应答开关与归属；`6d8d53ab`）**：新增配置块 `ask.agent_answer.enabled`（缺省 false＝M4 现态；validator 值域＋`KNOWN_BLOCK_KEYS`／`KNOWN_CONFIG_KEYS` 收口；`classifyConfigKey` A 档精确键——agent 写路径硬拒，开启只能人类编辑配置；`DEFAULT_NEVER_AUTO_APPROVE` 安全地板）；serve 归属 additive——`answered_by` 增 `agent`＋`responder_agent_id`（服务端权威解析，非入参自报）、`question_actors` 逐题归属、人类答案优先（人类批可替换 agent 已答案，agent 批永不覆盖）；engine-audit 同一 JSONL sink additive ask 明细（`question_hash`＋脱敏摘要／答案摘要＋哈希）＋`recordAwait` 可等待写；`interactions.list` answer 与 `ask.respond` result enum additive。
- **capability-approval M5-2（`ask.respond` agent 应答资格闸；`6a6ed490`）**：`responder_session_id` 存在（仅 vessel 桥无条件注入，模型不可自报）即走 agent 应答资格闸，缺省则人类路径逐字不变；`resolveAgentAnswerActor` 全路径 fail-closed（开关关／非 ask／human 档／提问者 service record 解析失败／`role!=='member'`／`parent_id` 缺省／应答者解析失败／自答／非直接上级／审计写失败 ⇒ 一律拒）；权威源＝agent service record `parentId`（不读 serve agents-registry 视图、不信交互记录 `parent_agent_id` 事件值、`parent_session_id` 禁用）；accepted 必须 `recordAwait` 审计落盘成功才应答、denied 必记；`GatewayOptions.askAgentAnswer{enabled 实时读,auditFile}` 经 local-rpc-surface 与 cli 网络面双缝注入（liveConfig 热应用即生效）。
- **capability-approval M5-3（桥条件放行；`41c0e7b8`）**：vessel-meta `ask.respond` 从无条件 `RPC_SELF_SERVICE_DENYLIST` 移出改开关条件判定（缺省关＝deny＝M4 现态；`permission.respond`／`permissions.setToolPolicy` 仍无条件拒；桥放行不是授权，serve 权威资格闸恒在）；handler 无条件覆盖 `responder_session_id = ctx.session_id`（执行上下文派生，模型不可自报／冒用）；成员桥 `attachBridge` only-human 过滤 additive——ask 的 agent 答案仅当 `responder_agent_id === member.parent_id` 才转发；工具层 `promptFromEvents` non_authority 档只认 `undefined`／`human`／`agent`（agent 须携带 `responder_agent_id`），human 档 M4 闸逐字不变。
- **mcp.list 事件接线（升级清单 P0；`b258f55d`）**：新增共享判据 `isMcpInvalidationEvent`（`mcp.` 前缀，与既有 `isRosterInvalidationEvent` 同风格）与共享基线常量 `MCP_STATUS_POLL_MS=30_000`，`McpPanel`／`DiagnosticsView` 两消费点共用、由 10s 纯轮询改「事件触发＋30s 兜底」；数据口径不变——`mcpTick` 只当触发器，服务器状态永远来自 `client.listMcpServers()` 那次 RPC 读，不用事件载荷推导任何状态；附 `docs/architecture/rpc-ws-upgrade-review.md`（全量 96 个 RPC 方法三类升级清单，新增「事件可达性」判据列：路由级单作用域＋`allow_global` 需 admin）。
- **config 写 RPC caller 归属落审计（P0 微批 2a；`a9ce2fec`＋`8aeb46cb`＋`ed846740`）**：`CapabilityAuditRecord`／`CapabilityAuditEntry` 增可选字段 `connection`（`http|ws|local`）／`writer_role`（`human|human-anonymous|agent|system|unknown`）／`tier`（`A|B|C|unknown`）／`server_env`（仅 `key`＋`value_hash`，三键白名单，**禁用于归属**）／`request_id`（dispatcher 逐次注入＝correlation 根；信封 id 只作关联线索、不作身份判据）；`config.set` A 档硬拒记录带归属、unknown 键新增 `deny` 记录、C 档白名单写入新增 `write`／`write_failed` 记录（`control.set` 调用与返回值逐字节不变）；`mcp.set-server`／`permissions.setToolPolicy` 归属只信 `ctx.principal.agent_id`；`plugins.config.set` 三条 deny 改用 `classification.tier`（去硬编码 `unknown`）；鉴权层 anonymous 打标 additive（`writer_role` 增 `human-anonymous`）。注：2a 修订曾砍 `request_id` 字段与 `callerAttribution` env 注入缝，`ed846740` 按 main 改裁恢复 `request_id`（卡 `q-rpc-request-id-correlation-audit` 已撤回）。
- **archive_notice 会话占位开关锁定（`403d9ed4`）**：`placeholderLockOf` 新增 `archive_notice` 分支，锁定码 `projection_mode_archive_notice`（写拒＋读锁同源、无第二判据；`passthrough` 行为逐字不变，无声明会话不被误锁）；零 schema 变更（`sessions.get` result_schema `reason` 仍 `type:'string'`）；`session_closed`／`parent_constraint` 仍为预留码不发射；前端按 main 裁走既有 `projLockedGeneric` 兜底（未加 i18n 键）；error-registry `placeholder_locked` 码注释 reason 词表同步。
- **模型注册表只读 RPC `plugin.model-registry.models_list`（q-model-registry-models-list M1；`5080276a`＋`e7a499b0`）**：`connectivity.ts` 新增 `listProviderModels`（只做 `GET {baseUrl}/models`，不改 `testConnectivity`、test 语义零变更）；`index.ts` 显式协议白名单（openai／openai-compatible／mistral／ollama）＋60s 内存 TTL 缓存（键 credentialId+baseUrl；`credential_set`／`model_set`／`credential_remove` 写后整表失效；`empty_models` 与错误不入缓存）＋`handleModelsList`（双入参 `{entry}`／`{credential,provider?}`，缺省 provider＝openai 与 test 同源；DTO `{ok,latencyMs,models,cached,error?}`）；白名单外发请求前返回 `unsupported_for_protocol`（anthropic／cohere／本轮移出的 gemini／google——canary 无真 key 实测，按「不允许支持但空」处理，重新纳入前置＝真 key 实测）、custom ⇒ `unsupported_protocol`、200 但 data 缺失／空 ⇒ `ok:true`＋`models:[]`＋`error.code=empty_models`；**id 原样透传**已在 DTO 注释／manifest 描述／文档叶三处标注（ollama 依赖 baseUrl 含 `/v1`，与 test 同源继承）；`package.json` manifest `contributes.rpc` 新增 `models_list`（`permission: read`）；零新增 serve RPC、零 web 改动（build:web 豁免，插件级 `build:ui` 复跑 committed 产物零 diff）。canary 闸3 六条全 PASS（无 gemini／google 真 key ⇒ 回环 stub 验端到端接线）。
- **gateway 重启审计落同一 capability-audit sink（微批 2b；`22837eb9`＋`9bac4f9f`）**：重启审计写入与 config 写审计**同一 sink**（`capability-audit.ts` 零改动、无第三 sink、不新增存储）；记录 `pid` old→new、`phase`（`requested`／`started`）、`writer_role`（`system`／`human`／`unknown`）与审计 actor；`diff.intent: restart|stop` **仅 `requested` 带**（main 裁；audit-only 入参 `restartAuditIntent`，不借道既有 `intent` 语义、不改运行时语义与通知语义）；归属单源——RPC 面只信 `ctx.principal.agent_id`，CLI 面标记＋TTY 提示级（`isHumanTerminal()`），supervisor ⇒ `system`；既有 token 语义逐字不变；不劫持主流程（审计失败不阻断重启）；文档叶 `docs/architecture/gateway-lifecycle.md` 同步。

### Changed
- **成员工具面 `send`／`read` 裸名·裸 id 仅本队解析（q-send-bare-name-own-team；`021c99e1`；裁示＝看板 `q-epoch37-coordination-ledger` 156(3)）**：`resolveSendTarget` 有 team 时 id／session 精确匹配限定 `caller.team_id`（只按 team_id 过滤、不加 membership 过滤，保持既有 `agent_left` 语义）；`send()` 删裸名升级块 `resolveBareAgent` 与随之失效的 `unsupported_delivery`／`refs` 守卫，未命中直接 `unknown_member`；跨队 bare id／session 由「queued 到 main（`logged=false`、零队日志）」改 `unknown_member`，**无兼容开关**（main 裁示采纳）；`ambiguous_member`／`lookup_timeout` 不再产生；无 team／owner 调用者仍按可见范围全局解析，RPC／CLI／owner 人类面保持可见性全局（RPC 面收口另卡，须区分 actor 类型）；`federation.lookup` 端口现无调用方（端口与实现未动，清理另卡）。
- **模型表单默认值归零／不限制（`21591d24`）**：新增模式不再展示任何具体模型占位数值（清掉 `qwen4-max`），价格四项默认 `0`（0＝不计费），其余可选数值项留空＝不限制；编辑模式逐字回填现值，条目未配置价格时保持留空（不擅自补 0）；价格字段旁补语义提示（0＝不计费／留空＝不配置价格、缓存两项留空＝沿用输入价／输入输出价格需成对填写或成对留空）；重建 web/assets 与 web/embed 产物。
- **style（零行为）**：`ff96b55e` `MinePage`／`SessionList` 的 biome 格式化与 import 排序（lint 门禁）。

### Fixed
- **basic-tools 路径方言 fail-loud（批①；`fd4de46d`＋`1c0060a4`）**：win32 宿主上 `read`／`edit`／`write`／`grep` 收到不可解析的 POSIX 绝对路径必须报错，不再静默落到当前盘根（曾致整份文件丢失）；判据＝win32＋POSIX 绝对＋解析后不存在（确定性判据，不看 `existsSync`；`D:/…` 绝对、相对、`~` 前缀不拦）；`bash` 工具不受影响；`//` 开头的合法 UNC 路径跳过方言检查（1 行，main 裁示）；只在 handler 侧拦截、`checkPermission` 未改；R1 残口（WSL-only 根前缀、`existsSync` 判据、权限卡顺序、其它 UNC 变体）归新卡 `q-basic-tools-path-dialect-r1-residual`。**合入≠生效**：插件代码，生产需重载 basic-tools 插件或重启。
- **llm 输出预算截断单独成类（`1adba282`）**：`finish_reason=length` 且本轮不可用（内容空白／工具参数 JSON 截断）⇒ `llm.output_truncated(action=fail_fast)` 后抛 `OutputTruncatedError`（`output_truncated`，`category=internal` 不触发 0.55 硬错误闸，`retryable=false`），不重试、不发 `llm.response`、不写窗口（零疤痕）；其余 length 只发 `action=continued` 留痕、行为不变（修「空白内容进空响应兜底盲目重试 3 次、同预算重发必然再截断」与「半截 arguments 折回 `role:tool` 写进窗口、下一请求回放被 provider 拒（JSON Parse error: Unterminated string）」）；error-registry／distress／i18n 四段指引／web 可见性表／事件与 loop 文档同步登记；thinking-intensity 补 MiniMax-M4 映射行（off 不可用——官方文档 disabled/none 返 400；wire 形状已对官方文档核实，arco-lite 透传待 canary 实测）。
- **config 写归属只信 `ctx.principal.agent_id`（P0；`5f9763e2`；q-config-write-caller-identity-audit C2 必修）**：`config.set`（`:269`）与 `plugins.config.set`（`:746`）两处 agentId 取值改为只信 `ctx.principal.agent_id`，`params.agent_id` 一律不得作为归属来源（保留入参仅兼容旧调用方，schema 已注明不参与归属）；注入链已存在故原子闭合（令牌签发强制绑定 agent_id、token 派生自 agent secret、`authenticate` 返回登记面 principal → `resolvePrincipal` 展开）；回归保护——agentId 缺省（静态 gateway token）仍按无 agent_id ⇒ B 档 forbidden（与 M2 ⑨ 一致）。
- **usage 价格源桥接（`265022a0`）**：usage 页金额改由 registry `models.entries.<key>.pricing`（＋legacy `pricing.models`）派生——`usage-pricing.ts` 抽出合并视图 `resolveModelPrices`（`createUsagePricing` 与新 `usagePluginPrices` 同源），派生 usage 插件 snake_case 四项价格表（缓存单价缺省回落 input 单价，与 `costOf` 同语义，四项齐全满足插件 `parsePrice` 的 fail-closed 校验）；`plugin-host-assembly` 新增 `effectivePluginSettings`＝持久化 `plugins[].config`＋派生值（显式 prices 逐模型优先；显式形状非法则原样透传给插件自己拒）用于子进程激活参数与 reload 指纹，`plugins.list[].config` 仍只回显持久化值（serve 侧新增可选 `persistedConfigFor` 读端口）；`cli.ts` config-watch 在派生价格变化时也触发插件重载。修「两套价格源不通 ⇒ 用户设了价格、usage 页仍显示未配置价格」。
- **会话卡「在飞」改事件触发＋60s 轮询兜底（`2cb84c43`）**：新增 `health-invalidation.ts`（失效判据 run 起止／`agent.queue.*`／`session.*`＋`createHealthReloadCoalescer`：前沿立即拉、最小间隔 1s 合并、窗口末尾确认拉，终态事件早于 scheduler `settle()` 发布）与 `use-health-signal-stream.ts`（专用第二条 WS 的 types-only 订阅，覆盖列表里任一会话；`auth.enabled` 下非 admin 被服务端拒即降级回路由作用域事件＋轮询）；`NodeProvider` 轮询 15s→60s 兜底、事件经 coalescer 重拉 `loadHealth`（自带请求代际 guard）、WS 由 open 变非 open 强制重拉一次；**在飞状态仍只取 `health.get` 调度器账本**（`runtime.scheduler.running`／`.queued`），WS 事件只当失效触发；`data-refresh-swr.md` 同步 health 基线与事件接线事实。
- **masterkey 登录面清理（`43373040`）**：删 Hint 解释段（`auth.masterKey.hint`／`cmdSet`／`cmdReset`）、文字「显示/隐藏」钮换眼睛图标钮（`Icon eye`／`eyeOff`，沿用 `toggleShown` 与 `showAria`／`hideAria`，输入框右内衬 60→48px 对齐 44px 图标键）、压掉浏览器原生 password reveal（`::-ms-reveal`，三处载体任何浏览器都恰好一颗眼睛）、`LoginPage` 展开区删与入口钮重复的 h2 与「返回口令登录」（入口钮自身即开合钮，`aria-expanded`，收起时 `mk.reset()`）；i18n 双 catalog 删已无引用的 5 键。
- **webui 移动端修整一——我的页／团队页／底导（`89afe013`；用户已认可清单 1-7）**：`BottomNav` 顶缘加 `border-t`（暗色档 elev-1 是空阴影、底导与页面同底色）；`MinePage` 底导已有的 tab 块不再进 grid（整组滤空则不渲染，判据与 pin 同源）＋栅格恒 2 列＋页首补 h1「我的」；`MobileAppBar` 会话／团队根页左上补 h1 页名；`MobileAccountCard` 登出改两步确认（首点只上膛 4s，danger 实底＋「再点一次确认登出」，再点才登出），节点状态文案 muted→ink（`AccountPanel` 同款同步）；`TeamsListColumn` 刷新在移动端降为图标钮（新增 `Icon refresh`）＋组头前加「节点」标签；i18n 双 catalog 加 `auth.logoutConfirm`／`teams.nodeTag`。
- **webui 移动端修整二——会话列表（`9024a1e6`）**：卡片右上角补最后一条消息相对时间（`last_message.at`，缺省退 `updated_at`，`--muted`＋`tabular-nums`＋`margin-left:auto` 贴右缘，移动档 11.5px）；新增 `session-unread.ts` 本浏览器已读基线（上次读到的 `message_count`，localStorage 持久化、失败静默退化、首次见到的会话把当前条数记为基线、active 行恒 0；**gateway 无 unread 字段 ⇒ 只对本浏览器成立**，语义边界写在模块头）；新增 `session-preview.ts` 纯函数清洗预览（摘 federation dispatch 信封头 `[federation] from …`／`reply with: …` 与 `<from location>` 来源行，markdown 记号纯文本化，卡片副行与标题 tooltip 都走它）；`avatarMonogram` 单词英文名由单字母改取前两个字母；i18n 加 `chat.session.unread`，`chat.css` 加 `.session-time`／`.session-unread-badge`。
- **webui 移动端修整三——会话详情输入区 7 条（`f624fa0e`）**：移动档工具栏左组（选择器）独占一行、元信息＋主按钮另起一行靠右（仅左组 ≥2 控件时生效），模型 pill 触屏补 44px 与思考 pill 同高；停止键从卡头右上角红色文字链接挪到发送键左侧动作簇（danger 描边胶囊＋实心方块图标＋「停止生成」，新增 `Icon stop`／`chat.composer.stop`）；移动档在上下文用量环旁补可见百分比（触屏无 hover）；输入框与 tab bar 贴死——移动档 `--dock-gap` 8→12px；工具行／思考行字号 11.5→14px（思考 summary 同时 faint→muted）、工具卡展开体 11.5→12.5px；思考行复制键补可见文案（「复制思考」／有正文时「复制」）；placeholder「输入 prompt」→「输入消息」（与输入框可及名同步）。
- **会话信息零行分组不渲染（`f926b0b4`）**：用量组无投影汇总时不再出空卡片（`SessionInfoPage`）。

### Docs
- **ADR-104 §7.1 补 root-only 节点默认（`7df44eb3`；main 裁示）**：`config.context.projectionDefaultMode` 的节点级默认只作用于 owner 根会话（root-0）创建，其余新会话仍取 core 内建默认 `placeholder`（「默认 placeholder、passthrough 手动 opt-in」不变，root-only 不构成全节点默认翻转）；既有会话不受影响（`assertProjectionImmutable`）；legacy 仍走 `placeholder`＋`source:'legacy'` 且不得声明 passthrough；该默认由装配层／CLI 构造期注入，变更需重启。
- **rpc-catalog 接口表重生成（`70a02f16`）**：按 main=`234806d7` 重跑 `scripts/gen-rpc-catalog.ts`（盘上产物此前 `--check` 报 STALE），本提交只落重生成结果、不改生成器与 RPC 代码——implemented 95→96（新增 `sessions.update`，write，params 含 `placeholder`）、unregistered 16→17（`sessions.update` 未进 `gateway-rpc.md` 声明表）、5 个既有方法 schema 漂移（`config.set`／`plugins.config.set` 新增 `justification`；`ask.respond` 新增 `responder_session_id`；`sessions.get`／`interactions.list` 字段变更）、declared／denied／ghosts 数量不变（79／11／4）、schema_hash `sha256:b46c761d…`→`sha256:eb0fe88c…`。
- **rpc-ws-upgrade-review §2 验收读数更正（`2f4abc01`；doc-only）**：撤回「tsc 基线均 18 条…仓库既有」的错误说法（那 18 条是用 Windows 路径从仓库根调 `tsc -p apps/web/tsconfig.json` 造出的假错，worktree 与 main 两棵树同报，当时的差分结论仍有效）；改记真实门禁读数——`bun run --cwd apps/web typecheck` exit 0 零错误、`biome ci`（本改动 3 文件）`Checked 3 files. No fixes applied.`、`bun run build:web` exit 0；保留撤回说明避免后续读者从旧结论反推。
- **WEB-UI.md 同步（`bc84e753`）**：`MinePage` 栅格恒 2 列＋底导 tab 块不重复；底导顶缘线与移动档 dock 令牌口径。
- **agents/web.md 同步（`f1ec9819`）**：移动档环旁整数百分比标签、运行中停止键胶囊、移动档工具栏两行。
- **send 地址解析文档叶与措辞（`e895d8d8`＋`9f6d3ab7`＋`10ca3b95`；注释／文档级，零行为）**：`docs/architecture/blocks.md` 与 `member-team.md` 的裸名升级路口径、`packages/agent/src/types/team.ts` refs 边界注释、`src/federation/federation-send-port.ts` `lookupTimeoutMs` 现无调用方注记；`team-address.ts`「1 段不越界」段与 `tool.ts` 共享 `to` 描述句限定为**成员调用者的 send/read**，并补「owner／无 team 的调用者即全局解析」与诚实界（`update`／`close` 成员分支复用同一句，本批仅核 send/read）。
- **config-models.md RPC 方法数同步（`8b812517`）**：模型注册表插件 RPC 由 8→9（新增 `models_list`）。

## [3.0.0] - 2026-12-06

> 自 v2.3.0-beta.5 以来 637 提交（feat 302 / fix 127 / docs 108 / style 34 / refactor 17 / motion 13 / 非 conventional「P…」13 / chore 7 / ci 3 / perf 2 / test 1 / revert 1 / merge 9；冻结点 6f0acb13；任务书口径 feat 287 / fix 114 与实测 302 / 127 不一致，以实测为准；13 条 motion(batch1): 非 conventional 前缀在 release.ts advisory 计入 other）。
> **major 收口（用户终裁：bump＝major）**：相对 tag v2.3.0-beta.5 的**净变更 breaking 共 5 项**——①timeline E-N2 统一＋`timeline.dual_write` 键删除（validator fail-loud）②`vessel gateway install-service`／`uninstall-service` 迁 `vessel server` 无别名 ③`vessel gateway stop`／`restart` 命中常驻主改豁免＋指路 `vessel server` ④顶层 `vessel stop`／`vessel restart` 目标集新增 hub（停止面扩大）⑤restart 系完成判据升级致 `partial`／`unknown` 退出码 0→1（`vessel stop` 退出码仍由停段编排返回码决定）。另有 1 条注记：capability-approval M2 使**树外／第三方插件**的敏感键段与边界键设置由可写改为硬拒（in-tree 零回归）。标 `!` 但相对 beta.5 无净变更者不单列 breaking（见背景注记）。
> 主线：lifecycle 收口（q-lifecycle-restart 批A+B＋判据升级＋`vessel hub restart`＋server/gateway 命名 M1）、timeline 正确性（E-N1/E-N2）、config 密文信封与写归属、认证/安全批（master-key、scoped credentials、ask authority、avatar SSRF）、usage progressive loading＋图表 M1、subscription directory 源、desktop NSIS＋auto-update、capability-approval M2。

### Changed
- **breaking（裁②按事实入账；q-server-gateway-naming M1）**：`vessel gateway stop` / `vessel gateway restart` 命中**常驻主平台 server** 时，由 beta.5 的「直停/直重启平台网关」改为**豁免并指路 `vessel server stop` / `vessel server restart`**（舰队族绝不终止常驻主；仅 `vessel server …` / SIGTERM / OS 守护可停）。`vessel gateway` 族语义收窄为**舰队网关**（`commandFamily='gateway'`），平台网关控制迁至 **`vessel server`** 族（start/stop/status/restart/reload/list/ps/install-service/uninstall-service，命令 hidden；RPC 契约不动，ADR-103 / L-075）。**迁移**：平台停启改用 `vessel server stop`／`restart`／`start`。
- **breaking（裁①；q-server-gateway-naming M1 P1；`66b540da`）**：`vessel gateway install-service` / `uninstall-service` **迁至 `vessel server install-service` / `uninstall-service`**（OS 守护系归 server 族，用户裁批⑤）；旧路径 fail-closed 指路，**不留旧别名**（宪 10 §8）。**迁移**：改用 `vessel server …`。
- **breaking（裁⑦；timeline E-N2 gate 统一，R1；`b3760d14`）**：timeline 读写闸统一到 `writesEventLog` 单源；**配置键 `timeline.dual_write`（camel `dualWrite`）删除**——旧配置**启动即 fail-loud 拒载**（`timeline.dual_write was removed (R1): the timeline is the only durable event sink …`），无兼容层（pre-1.0 口径）。**迁移**：删除配置中的 `timeline.dual_write` / `dualWrite` 键（timeline 已是唯一 durable 事件汇）。
- **breaking（裁⑧；停止面扩大）**：顶层 `vessel stop` / `vessel restart` 目标集**新增 hub**——beta.5 顶层 stop 把 standalone hub 列入「不动名单」（`stop-command.ts` L228-230）、restart 完全不碰 hub（零 hub 命中），3.0.0 起目标集＝platform gateway（含常驻主）＋全部 node＋**hub**；停序 node（优雅 drain at=boundary）→hub→platform，启序 platform→hub→node（形态A：平台管线承载 hub/node auto_start）；`vessel stop` 远程 `--connect` 常驻主经 `server_stop:true` additive 旗标过 gateway.shutdown 闸7（permission/params/result 零漂移）；无平台/manifest 时独立活 hub 经 `stopHubStep` 停（无 skipped 缺口）。**迁移**：需保留 standalone hub 的部署，改用反向开关 **`--keep-platform`**（＝重启 node+hub 保留平台，旧行为保留径；回滚＝`--keep-platform` 或 revert）或单独管理 hub。**运维须知（AB-4）**：常驻主若由 OS 守护（schtasks/systemd）托管，**停常驻主前先停或禁用守护**——否则守护自动重拉可能与后续 start 竞态（canary 闸3 须覆盖「常驻主由 OS 守护托管」场景）。
- **背景注记（非 breaking；相对 beta.5 无净变更）**：12-04 M1 曾为顶层 stop/restart 引入「常驻主豁免」（未发布中间态），12-05 批A+B（`aabdbeb2` 删顶层 restart 常驻主豁免、`99a919e0` vessel stop 扩面删 M1 豁免，commit 标 `!`）已删除。beta.5 顶层 stop/restart 本就停平台＋node（`stopGateway({ keepNodes: false })`）且 `src/cli` 零「常驻」命中，故相对 beta.5 **无豁免净变更**，不单列 breaking；旧 Unreleased 措辞「由豁免常驻主平台改为全停」的对比基准是该中间态。
- **breaking（裁⑩；restart 系退出码契约变更）**：restart 系——`vessel restart`（顶层）、`vessel restart --self`（自重启编排者）、`vessel hub restart`、`vessel node restart`（托管径）——完成判据＝**pid＋started_at 变更**（health 仅附加；**禁 health-only**——health 绿但 pid 未变 ⇒ unknown，不得 complete），结果以 additive 单行 JSON 回报（`lifecycle.result`：complete/partial/unknown/skipped）。**退出码**：`partial`／`unknown`（或 verdict≠verified）**由 beta.5 的成功退出改为 exit 1**，`complete`／`skipped` 仍 exit 0（脚本可判，但依赖旧退出码的自动化会开始报错）。修复生产常驻主 `restart --self` 恒 NO-OP 却报 complete 的假阳性（main-operations-guide §7 实证）。
- **`vessel stop` 退出码（单列说明；不在上述 exit 1 口径内）**：`vessel stop` 退出码仍由**停段编排（`stopGateway`）返回码**决定（`stop-command.ts` L318／L375），不由 lifecycle status 派生；停段复核的 `unknown`（如 stop 后组件仍存活）只在 **additive JSON** 显式回报，**可能仍 exit 0**——脚本化用户须读 `lifecycle.result` JSON，而非仅看退出码。
- **breaking 注记（裁②；capability-approval M2；树外插件写面收窄，in-tree 零回归）**：A 档分类**只作用于越键表 B 档路径（`config.set` 越键表写）与 `plugins.config.set`**，命中即硬拒（admin 亦拒）。受影响面＝**树外／第三方插件**：声明敏感键段（`token`／`apiKey`／`secret`／`password`／`authorization`／`appSecret`／`clientSecret`／`accessToken`／`refreshToken`）或边界键（`denyPaths`／`deny_paths`／`allowedRoots`／`allowed_roots`）的**标量**设置，或以安全插件名（`redact-secrets`／`guardrail-pii`／`tool-policy`）声明设置——beta.5 经 `plugins.config.set` 可写，3.0.0 起硬拒。**in-tree 零回归**：in-tree 命中 A 档的仅 `context/skills` 的 `allowed_roots`／`deny_paths`（beta.5 因 array/object「只读不接受写」本就不可写），三个安全插件未声明任何 settings；**已审白名单路径（`hub.listen.port`／`gateway.supervise.enabled` 走正常 `config.set`）不做分类、仍可写**。
- **`vessel node restart` 托管态经平台 supervisor 重启**（停复用 nodeStopCommand allowManaged 接缝＋intent=restart，启经 `gateway.nodes.respawn`；拒绝语义去除、归属复核/审计安全机制保留）；孤儿态直启不变；记录指向 platform 自身（legacy）仍指路顶层。
- **配置写面归属与危险变更分类（3f-batch1）**：`config.set` / `mcp.set-server` / `permissions.setToolPolicy` RPC caller 归属链；`classifyDangerousChanges`（R1-R8 内置单源）；watch attribution 与 `correlateConfigWrite`（分级 authoritative/heuristic/unknown，多候选全列，heuristic 永不冒充确证）。
- **配置密钥信封化（③-f）**：密文信封 `.enc.json` 单文件＋git 串行提交队列＋N=20 修剪退役；root-secret 扩员 config-backup purpose＋轮换旧 root 归档（`.history` JSONL 0600，fail-loud）。
- **usage 读侧收紧**：读预算恢复 512/64MiB＋墙钟 30s＋截断扫禁空覆盖既有索引；冷启动 newest 最小读取保证（K>=1）＋零读取禁写索引。
- **web 设置内嵌设计实验室移除（q-design-lab-nav-move C2）**：registry 项 / view 联合 / DesignLabSection / 3 i18n 键移除（入口迁独立导航）。
- **mobile 底导配置化（q-mobile-ui-restructure M3）**：底导由配置驱动＋picker；More 入口退役。
- 版本线 2.3.0-beta.5 → **3.0.0**（31 manifest 统一 + 8 插件 `vessel.version` 同步：skills／thinking-intensity／compose／marketplace／usage／model-registry／file-refs／web-tools；plugin-sdk 独立线 1.0.0 不动）。

### Added
- **`vessel hub restart`**（独立重启 hub；stop 释放 8643 bind＋条件回收 hub.lock，start spawn 非 adopt；判据 pid/started_at；未运行 ⇒ skipped:not-running additive exit 0）。
- **CommandSpec `lifecycle` additive 声明**（catalog C-b：targetScope/keepNodesDefault/completionCriteria/reportsSkipped/targetRpc/exemptsResidentServer/deprecatedFlags；CLI 表生成器只读 spec；fleet restart keepNodes 硬编迁 spec 行为等价）。
- **认证/安全**：master-key credential 模块（scrypt，零新依赖）＋ master-key login endpoint＋`/auth/status` additive `masterKey`＋whoami additive 字段＋stale-session 撤销＋`masterKeyFile` 全链接线（config → composition root → AuthSettings）＋IP-only limiter；agent/team-scoped credentials batch1（derivation＋principal＋deny-list）；`auth.admin_private_visibility` 服务端配置键（human-full 缺省 / hide-private）＋未知键收口；capability-approval M4 ask authority 分类器（入口 fail-closed＋非授权白名单枚举＋A 档同源 refs）。
- **可观测**：O3 池健康入平台 `/metrics`＋导出预算 warn 不阻断＋core 延迟分位桶/错误循环率＋live 维度组合；`llm.stream.summary` 增 `ttfb_ms` / `request_body_bytes`（measure-first additive）；timeline `lastDurableSeq` durable-head primitive 导出。
- **核心/会话**：`SessionInfo.last_message` 读时派生单源（`deriveLastMessage`）＋侧车 v2（v1 旧侧车不认重算自愈）；file-backend `readFileSuffix` / `lastMessageFromSuffix`（64KiB 尾窗免整份 parse）；sqlite `listRich` parity（`json_each` 最新 8 条窗＋SQL 侧空正文预滤）；composition additive 拆三键 `assistant_thinking` / `assistant_body` / `from_other_agents`；context-slim 候选 A（run 内滞回重冻结 tool-result 投射）。
- **usage**：progressive loading（7d-first 双钩 SWR＋skeleton＋slow timer＋30s deadline＋stable error states）；`SummaryResult.by_day_model`（day×model 明细，纯 additive）；**usage 图表 M1**（`47c82786`）：C1 比率细条 RatioMeter（Stat hint 槽·span 族·aria-hidden）＋i18n 11 键＋ChartFrame/图例/徽标静态骨架＋build:ui 产物（图头 text-muted 对比度 ≥4.5:1）——additive，无既有导出/i18n 键删除。
- **订阅**：F3 D1 directory 源全链（词表/存储 additive → hook directory → 工具面 add/remove/inspect/list/schema → RPC 面 → 装配三件：plugin-config directory 端口注入 / agent-assembly bind / shutdown unbind）。
- **desktop**：Win NSIS installer＋electron-updater GitHub auto-update 配对（release 硬门）；auto-onboarding（EngineSupervisor＋IPC 控制面＋sidecar S1＋引擎状态页）；D-E tokens 构建期 generation 真单源；splash/frameless 窗口与引擎管理高级页。
- **配置**：`engine_web_control` 配置域（默认 false；`statusRatePerMinute` 1..600；未知键收口）；`gateway.supervise.enabled` 白名单；`hub.listen.port` 入 `config.set` 白名单；`gateway.remote_port_allocation` opt-in 旗标；`mobile.bottomNav` 白名单＋词表冻结 18（mine 常驻右）；config 备份解密候选含 `VESSEL_DATA_DIR` env root；CLI 退出前 drain git 提交队列。
- **fleet**：`down_class` 读侧投影（down 残留区分可拉起/历史废弃，索引条目不删）；fleet registry / index / inventory 配套。
- **agent**：self-close defer（持久层＋结果契约 additive＋RPC 派生＋启动对账）；q-model-live-switch（model 即时 respawn＋routing 形状对账＋权限地板）。
- **web/UI**：session-card-title 状态环、composer inline card、model picker alias 合并、chat body toolbar、design-lab 图鉴 16 态总表等（web 90 feat）。
- **capability-approval M2**（`49f45954`）：B 档写路径（越键表 `config.set`／`plugins.config.set` 值域越界）＋A 档服务端二次校验硬拒＋备份与审计；发起者 gate 要求 main/lead＋`agent_id`＋justification（`ff33905b` 补 role 过滤＋token gate）；未注入端口 ⇒ 越键表写 `not_supported`（fail-closed）。B 档为**新增**写路径，in-tree 既有可写面零收窄（树外插件写面收窄见 `### Changed` breaking 注记）。
- **会话基础信息批 1**（ADR-108；后端前置 `f9aa06c6`＋UI `6c147edb`）：新增 `sessions.update`（`placeholder.toolResults`／`thinking`＋`placeholder_locked`）与 `sessions.get` 三 additive 字段＋`placeholder_supported` 能力位（`SESSIONS_UPDATE_REGISTERED` 单源不变量）；批 1 仅实现 `passthrough` 锁定（写侧拒绝、读侧显式锁定），`session_closed`／`parent_constraint` 为预留码不发射。additive。
- **onboarding B3a**（`88800415`）：`model-registry` 的 `list` 响应 additive 附带 `presets`（协议默认 baseUrl＋provider 默认 model，单源 `packages/config` defaults）；既有字段形状语义零改动，无新 RPC、不触凭证。
- **motion 批1／批2**（13 条 `motion(batch1):`＋`4006878a`／`b45dceb7`）：`.motion-appear`／`motion-appear-rise` 关键帧体系（`styles/motion.css`）＋keyed 入场门＋缩略图 onLoad 淡入（按 src 复位＋onError fail-safe）；`prefers-reduced-motion` 已有兼容。UI 动效 additive，不触契约。

### Fixed
- **timeline 正确性（backend-arch-r1 E-N1/E-N2）**：`loadIndexSnapshot` / `loadTypeIndexSnapshot` cross-file consistency guard；`readRunEvents` lastSeq freshness gate；run_id strict guard（mismatch counter＋full-read fallback）。
- **认证/安全**：avatar 代取 DNS-rebinding SSRF 闸＋IPv6 括号化 pin（裸 v6 静默 no-op 致 pin 失效）；`readAskAuthority` 收紧（non_authority 必带白名单类别，否则读侧回落 human）；master key 传 `masterKeyFile` 进 settings＋IP-only limiter。
- **usage**：不完整扫零 runs 禁种空索引（`previousRuns=0` 冷启动亦保护）；worker query 主动超时＋分队列解堵＋读预算收紧＋索引解析缓存（生产 usage 页重启循环止血）。
- **配置**：包裹根谱系保护（meta.rootLineage additive＋env-override 脱钩写前 fail-loud 拒写）；谱系规范化吃原始表示（win32 resolve 先行丢 WSL `/mnt/d` 形致同树误拒）；`lineageComparablePath` 正则组 `noUncheckedIndexedAccess` 兜底；`normalizePath` 捕获组兜底；M1 `alias=` 条目键合并 backend（migration 新触发 `entries[].alias`）；archive coverage gap restore 合并源谱系 `.history`；`readConfigBackupBytes` 文件名按备份目录解析（越界误拒修）；data_dir best-effort 补源。
- **核心**：sqlite 窗 SQL 侧预滤空正文＋全量反扫兜底（修 17/485 真机 parity 缺口）；clean-spawn CRT 尾反斜杠 doubling（cmd.exe /s wrapper）；Memory backend normalization＋deep-snapshot parity；V8 roster snapshot throttle 接线。
- **agent**：hire 缺省 visibility private→team；rotation retirement 副作用延后至旧 run handoff settle；q-model-live-switch live 红绿四根因修。
- **lifecycle/serve/gateway/fleet**：restart-verify 逐组件 AND 缺口；fleet `down_class` 分类单源；sessions 可见性加固等（serve 5 fix / gateway 5 fix / lifecycle 2 fix / cli 2 fix）。
- **desktop**：sidecar 嵌套 engine/ 布局＋打包产物完整性闸；renderer classic-script 加载＋退出确定性＋实例隔离钩子；sidecar 安装形态 overrides 强制本地 tarball 解析；G1 codegen `var()` 传递闭包解析；probeEngine bootTime 防线派生判活单源。
- **web**（37 fix）：session-card-title ring classes 命名冲突（Tailwind utilities-layer）、composition section class 冲突、ModelPicker alias 死分支移除、roster 占位行文案中性化等。
- **capability-approval M2 修**（`297a5a29`／`ff33905b`）：⑨ 收紧——无 `agent_id` 的 principal 一律 forbidden（含 admin／缺省 scope token）；B 档发起者 gate 补 role 过滤＋token gate。
- **mobile-2**（6 条 fix）：移动端字号 16px／最小命中宽 44px 等 CSS class 追加，非破坏。

## [2.3.0-beta.5] - 2026-12-03

> 自 beta.4 以来 179 提交（feat 51 / fix 63〔含 5 条 fix(web)! 内部 breaking〕/ docs 45 / style 14 / refactor 2 / build 2 / ci 1 / assets 1），冻结点 81923518（main 终裁显式定死=2fc6b56a 已验面+用户 png 资产批）：双安全 fix（obs2 never 安全地板 + FAIL-2 mcp-write-ask 绕过）+ 安全批 G4/G6/G7 + fed-health-retry + config 备份保护 + lifecycle 通知面 + desktop Electron 壳 P1 + Vela 五态 + SWR 批 3 + manifest-first 收口 + inbox-flat + **用户亲改 vela mascot 资产×8（裁 B b49202ec）**。canary 窗 #3 双安全 fix 增量验闭环 PASS（FAIL-2 五面红绿 cards=0→1 asked 铁证 + obs2 七面 union 活体 + fed-health-retry 误报复现验）。

> **desktop-v2.3.0-beta.5 产物 scope 注记**：desktop tag 重指 46a93c81（=npm beta.5 freeze a7734e5b 面 + migration/avatar 双批 + ci 修 a5615ded〔desktop.yml on-main 闸全量 fetch 根治〕+ wave2② 6b4a08a8 + avatar IPv6 pin 修复 46a93c81〔canary 复验 CONNECT 目标反转铁证 PASS〕）；**npm tag 面 a7734e5b 不变**（registry 31/31 published 面=freeze scope，desktop 产物含上述后 merge 批，诚实枚举）。

### Fixed
- **obs2 never 安全地板（q-never-auto-approve-safety-floor，高 severity）**：mergeNeverAutoApprove union 纯函数 + 三消费点接入（resolveRuntimePermission / 成员 wiring / raw-effective 分离 guard）+ neverScopedHit 派生单源 + restrictPermissions scoped-aware——显式 never_auto_approve 替换 DEFAULT 不再静默丢安全键（pii_reveal 人批绕过堵死）。
- **FAIL-2 mcp-write-ask runtime 绕过（q-mcp-write-ask-runtime-bypass，高 severity）**：mcp.set-server write→ask 方法级权限 + hitsNeverScoped vessel-meta 增补 + caller 归属注入（provenance）+ 注入两表面（local-rpc-surface + cli 网络面）+ gateway 写逻辑单源（validateMcpServer 形状闸）——never 键在位不再直执零卡。
- **安全批 G4/G6/G7**：G4 bash 专用 env boundary（vault.substituteEnv deref + sidecar 读取 + command 句柄换 ${VESSEL_PI…} + POSIX spawnBash extraEnv + sync spawn env 接线 + sidecar 落盘副本句柄化 protectByValue 三档）；G6 background-jobs.json 写前 command protectDeep 遮蔽；G7 interactions 落盘副本 permission input protectDeep 遮蔽。
- **config 写面 fail-closed ToolCall guardrail**（redact-secrets 拒真值写 config）+ isSensitiveKey 单源导出。
- **health-watch federation probe**：retry + 二次确认（D1 2s retry / D2 误报复现验）+ 已 declare down 目标跳过 tick 内 retry + G2b http-client body 读纳入超时预算。
- **mcp 热应用**：configure 全量对账（command/args/url/env 变更）+ createMcpControl byName live 查 + stdio command 存在性预检 + Windows shim 识别 + log-format error 路径类 200 上限。
- **perm-F2/F3**：scoped auto_approve 对称读路径（hitsAutoScoped）+ ask/notify never 自锁解除（NON_BLOCKING_TOOLS）+ bootstrap 成员 wiring 归并。
- **agent 消息链完整性**：interrupt new-content 携 refs + message_id rebuild 携 refs + restore/urgent-reinject 保 distress+refs + wake delivery 携 triggered_by + preempted-active-urgent 保 from_name/team_message_ + drain-window strict gone fence 投递 + sendOne deferred honest。
- **隔离 seam**：compose index 路随隔离派生单源 + config init 写侧默认随 data dir + fail-loud 生产写守卫 + env 隔离透传集双边界同修 + WSLENV 扩面。
- **OAuth**：refresh 腿 + avatar 代取接 config 共享 seam fetchWithProxy + 出站代理 env HTTPS_PROXY/HTTP_PROXY。
- **desktop**：Linux executableName 显式 vessel-desktop（AppImage 白名单拒 @ 修）+ Win 资产名 -win32 平台标识 + RELEASES_API per_page=100 + Win 更新降级三平台统一「检查通知+手动下载」（update.electronjs.org prerelease/裸 semver 双杀官方源实证）+ 导航守卫只闸主框架 + electron-builder 26 打包链路修正。
- **web SWR 批 3**：G5 hub 手动 retry 保留旧目录 + G6 F5 stale hydration + G9c BodyTranscript 最小修；runs 取消/恢复乐观在途态 + reconcileTransitions interrupted 不误判终态 + groupSessionsByDay 全局按日桶 + Logs 深层页刷新保留 Pager + InlineRefChip PDF aria-label + hydrateSwrCache 类型收窄 + VelaArt a11y + LoadingState 居中对齐。
- **inbox-flat（q-inbox-flat-hierarchy）**：PendingStrip 渲染层全平铺单层级 + chronological 纯函数层 + 死键拆除（sameSource/expandAll/collapseList）。
- **manifest-first 信号收窄**：isTraceUnavailable/isMissingSummaryError/useSettingsWriter/searchSessions/DiagnosticsView 五面方法级信号 + catch-all 收窄 fail-loud + reloadCapabilities force epoch 同键 + tui 冻结码表 core 单源派生 + transport.token 客户端末位兜底删。
- sessions G2 归属反查透传 viewer（sessions.list/get agent 绑定）。

### Added
- **gateway lifecycle 通知面（q-restart-notice-design P1/P2/P3）**：后端发射面（受理即发 gateway.stop/restart/error）+ error 面 + self-restart 协同 + 平台 4001 关码 intent 透传；web lifecycle overlay（纯模块 + React 绑定 Provider + shellNoticeItems 压制规则 + event-visibility 登记 + i18n zh-CN/en 六键 + classifyCloseCode 4001→stopping）。
- **desktop Electron 壳 P1（Track 2，架构 A）**：顶层窗口 loadURL gateway webui（apps/web+serve 零改动）+ apps/desktop 独立包 + desktop.yml 独立三平台 matrix 管线（desktop-v* tag/dispatch 独立 trigger 失败域隔离 + desktop-* 资产命名空间 + 版本单源闸 + 零签名 secrets；未签名分发诚实口径：mac Gatekeeper/Win SmartScreen UX 文档化，三平台更新检查通知+手动下载）。
- **Vela mascot 五态插图槽**：像素资产五件程序化派生（锚点同源）+ motion/主题档/reduced-motion + 五态槽接线。
- **UA 单源 vesselUserAgent()**（Vessel/<ver> 镜像版本）：4 LLM 主路 fetch base 头 + 3 辅助点同身份。
- **config 备份保护（q-config-backup-protection S1/S2/S3）**：writer 主层写前快照 + watch 兜底层基线前版快照 + init --force 覆盖前快照 + 共享 backup helper 单源。
- **mcp.set-server RPC 面**（permission write→ask 方法级）+ validateMcpServer/MCP_SERVER_NAME_RE/isSensitiveKey 导出。
- **manifest-first P2**：平台 capabilities.list additive + web 连接建立拉 manifest 入 configStore 单缓存 + 审批卡 mcp.set-server env secret 值遮蔽显示。
- **分页重 work（q-pagination-rework）**：usage by_day 前端分片（30/页共享 Pager）+ Logs cursor 离散页导航 + skills 连续卡片流滚动分页（sentinel）。
- workspace 目录选择面板（picker B1）+ 创建表单默认值单源 placeholder（create-form B2）+ teams.create params_schema default 注解单源派生。
- SSE 共享基线调整（q-sse-shared-pa）：roster 20s→60s + 活动 run 详情 2s→10s + nodes 组本机可达性 WS 推导。
- invariants 横切债产品码断言（fallbacks fail-loud + live 面）。
- asm dep reconnect 注入两表面。

### Changed
- **用户亲改 vela mascot 资产批×8**（裁 B b49202ec 现在提交；纯二进制零代码，webAutoBuild rebuild 生效 web 面=用户意图）。
- **内部 web legacy 回退删除（q-manifest-first，5 条 fix(web)! 内部 breaking；公开 npm 包 API 无 breaking）**：runs 域 WS legacy/durable REST 回退 + integrations 域 WS legacy/REST 回退 + listSessions WS legacy 回退 + canFallbackToLegacyRuns/canFallbackToRest helper + auth-summary unsupported_method 旧码。
- 版本线 2.3.0-beta.4 → 2.3.0-beta.5（31 manifest 统一 + 4 插件 vessel.version 同步；plugin-sdk 独立线 1.0.0 不动）。
- 搭车明注：inbox-flat 纯前端 additive（Track 2 功能面，core/安全面≡b0a9cbb8 canary 已验面）；fed-health-retry ride tag（生产生效候 restart 窗 #3）。

## [2.3.0-beta.4] - 2026-12-02

> 自 beta.3 以来 25 提交，冻结点 a8cab137（main endorse 显式定死）：watcher gap 治本批（B1/A1）+ PII 堵漏批（G1/G2/G3=b）+ 存量订阅迁移 routine。**含 Track 2 mobile P1 前端 additive（功能归属 2.4.x，版本线不 bump）**——serve/core 零 diff，成熟度验证面≡canary 已验面（868x@377d7bcb 全 PASS+PII 专项全 PASS）。

### Fixed
- **watcher gap 治本（B1/A1）**：doc-subscription stateDir 缺省改 dataDir 域 fleet-aware 单源解析（A1 机制 A 根因）+ stateDir 三处宿主消费点收敛 buildPluginConfigMap 生效视图（单源契约）+ federation pairing/secrets 热应用对 watcher 全真（B1）+ bare-id 回落 secrets 活引用。canary 实证：bounded 5 点采样全 reachable:true 稳定单写者。
- **PII 堵漏（G1/G2/G3=b）**：vault.protectDeep 深遮蔽单源（无作用域 fail-closed 直掩码同 inbox 口径）；G1 tool.call.completed/failed 事件载荷发射点遮蔽（堵时间线 WAL 真值落盘）；G2 tool-output spill 写盘前遮蔽（句柄全文语义，无 sessionId fail-closed）；G3=b 权限请求 journal 落盘副本遮蔽（persistData 分离，活卡真值/审批配对链零削弱）。canary PII 专项全 PASS。
- **web/pwa SW 接管面 fail-closed 白名单**（代理数据面 /nodes/ 可配 base_path 不入缓存）+ 离线收养既有指纹桶 + install prompt 竞态 catch。
- **mobile D6 hover-reveal 两缺口**（SessionList pointer-coarse 设备判据 + SettingRow reset 触摸常显）。

### Added
- **存量订阅一次性迁移 routine + bootstrap 接线**（A1 user 裁②③；restart 载入实证订阅保不丢 sessions227/members56）。
- **Track 2 mobile P1（功能归属 2.4.x）**：PWA manifest + build-stamp aware SW（network-first 壳，派生缓存守过期单源）+ 生产注册；D2 More sheet NAV_GROUPS 单源分组；D3+D4 安装双落点（MessageBar 一次性 chip+ConnectionSection 常驻小节，Android 一键/iOS 诚实 3 步）；D5 唤醒重连（online/visibility/pageshow 复用 retry 单源，grace 逐字保留）；小屏 polish（coarse≥44px/safe-area/modal-pad）。
- federation C debug 级缺 key 可观测性微补。

### Changed
- 架构文档：health watcher 共享侧叶 + message-invariants 通道表（tool.call.completed/failed+spill+G3 journal）+ pii-redaction 执行边界透明替换正面成文 + legacy-write 根因口径（watcher stateDir live 热应用 vs store install 快照须 restart）。
- 版本线 2.3.0-beta.3 → 2.3.0-beta.4（31 manifest 统一 + 4 插件 vessel.version 同步；plugin-sdk 独立线 1.0.0 不动）。

## [2.3.0-beta.3] - 2026-12-02

> 自 beta.2 以来 12 提交，冻结点 c89ca21b：beta.2 发布产物启动崩修复（越界 import 消除）+ CI 安装解析闸 A1 防复发 + G9b 数据层收敛。beta.2 已全量 deprecate，beta.3 为首个可用 beta 里程碑。

### Fixed
- **beta.2 启动崩根因消除**：spawnDetachedClean 下沉 @vessel-agent/core/clean-spawn 单源（包名 import），消除 basic-tools bash-async.ts 越界相对 import 指向 monorepo 根 src/gateway/（发布 tarball 不含该路径⇒装后 `vessel --version` 即崩；缺陷 b558a453 引入、beta.1 已含，beta.2 首发暴露）。
- **health dispatch bare node_id local-miss peer 回落**（cross-fleet 误判 node_not_found 修，方案 A）。
- **ui.language 注册表补 fallback zh-CN**（启动 locale 默认中文，消显示/hydrate 双回落副本）。

### Added
- **CI 安装解析闸 A1**（release verify 尾步 inline）：31 包 tarball 全量 npm install 临时工程 + `vessel --version` + `VESSEL_MOCK=1 vessel --tools` 断言——发布态安装解析面 CI 可见，防越界 import 类缺陷复发（q-release-install-gate-a1，用户裁合宪）。
- **G9b SubscriptionPanel 数据层收敛 teamStore**（SWR §7，mirror details 形状族，消本地副本）。

### Changed
- ADR-071/073 修订（死引用清理+安装解析闸脚本→inline CI 形态）；RELEASE.md §2.2 人工清单改 CI 闸自动+pack 口径 bun pm pack 单源；gateway.restart R-5 节补 spawn 簇本体归属。
- 版本线 2.3.0-beta.2 → 2.3.0-beta.3（31 manifest 统一 + 4 插件 vessel.version 同步；plugin-sdk 独立线 1.0.0 不动）。

## [2.3.0-beta.2] - 2026-12-01

> 自 beta.1 以来 141 提交（feat 51 / fix 39 / other 51，breaking 0），冻结点 298dab1f：九批治本（连接宽限 / rotate-follow / 消息 dedup / select 复用 / lifecycle B1-B3 / SWR 批 1-2）+ P0 PII 保护修复全入。

### Added
- **订阅控制面**：subscription.* RPC（add/remove/catalog/prune/bulk）+ MemberDetail 两标签订阅面板 + tier 徽章（auto/persistent）+ autoSubscribe config enum（off/write-only/read+write）。
- **thinking_level 参数面**：agent create/hire/update thinking_level 参数（agent-level 单源，sessionLevels volatile map 退役）+ wire/DTO 只读暴露。
- **composer draft model**：MemberModelSwitch draft mode + startInNewAgent model passthrough + ChatView draft model pill。
- **宿主原生引用原子卡**：quote/session 接入原子卡管线（发送内联对等）+ QuoteSummary 视觉单源。
- **inbox 元数据缝**：侧车投影 / 三档水位（none/meta/full）/ 写侧单源维护——list/warm/reconcile 走 meta 视图（list-metadata-only 不变量回归正路）。
- **gateway.nodes.respawn 平台 RPC**：supervisor.respawn 薄包装 + gateway.remoteRespawn 独立 opt-in 旗标（缺省 false）+ CLI already_running 分支区分 node up/down。
- **rotate-follow 机件**：agent.retired rotation 档 new_session_id + web 候选馈送链 / 纯叶状态机 + AppShell 绑定 + MessageBar 倒计时条。
- **启动宽限机件**：STARTUP_GRACE_MS 30s + useLinkStatus options + 冷启动首连静默退避重试（宽限闸门延迟报错）。
- **orphan tmp sweep**：core 原子写 tmp 有界启动清扫机制 + platform 前台启动接线。
- **battery-check 电量订阅检测脚本**（scripts/）。

### Fixed
- **P0 PII 保护**：inbox 落盘遮蔽（真值禁写盘）+ 通道统一单源（notice 豁免收窄生产者白名单）+ reveal handle 豁免工具参数边界 + 错误文本零真值；用户安全政策校准（secret 强保护只增不减，2026-12-01）。
- **basic-tools async 终态单源**（F1/F3/F4）+ startup exit-code fallback（快命令终态化）+ probe-loop .exit 短路。
- **消息 dedup 治本**：core assistant 确定性 message_id + web live 段 seq 归属身份 + 装配单 dedup gate + 认领收窄 legacy。
- **SWR 批 1/2**：G9a 报障根因（roster team 级部分失败保留上轮 entry+stale）+ G1 AgentsView 面板刷新订阅 + G2 diagnostics queue 段判据归一 + 六视图（marketplace/model-registry/skills 等）迁共享 useStaleWhileRevalidate。
- **lifecycle B1-B3**：死目标 prune（S3 remove 真删 + 层①观察 prune）+ auto-sub read config mode 闸 + rotate 退场 + 死主退场 close listener（指针 O(1)）+ registry-missing 判据（fail-closed）+ N2 注册态读端口。
- **N1 残留收敛**：isLiveOwnedRecord 判活身份核纯叶单源——CLI/gateway/core 判活点全派生（doctor-fleet/fleet ps/node status/adopt/hub 闸等）。
- **select 复用**：subscription add-source 消费共享 styled Select + label htmlFor a11y（noLabelWithoutControl）。
- **proxy 白名单单源派生**替手动 Set + subscription 命名空间补（L-075 同型缺口）+ DENIED 补 node.restore。
- **角色转换保留 parentId 创建链**（D-5 语义统一）+ peer 创建链持久化（memberDepths 单源）。
- **deleteSessionData 统一完整性守卫**（L1 existsVerified 前置）+ FileRunRecordStore.list / reconcileAsyncJobs 有界并发（V4/V5）。
- **quote 顶替插锚 effect 竞态守卫** + mcp engine 初始 configure 后台化（建连回包再注册）+ parseHeaderScalars null 标量放行 + fleet inventory probe 派生 token + agent 幂等拒绝与缺占位区分（F2）。

### Changed
- 版本线 2.3.0-beta.1 → 2.3.0-beta.2（31 manifest 统一 + 4 插件 vessel.version 同步；plugin-sdk 独立线 1.0.0 不动）。

## [2.3.0-beta.1] - 2026-11-30

> 首个公开 beta：对外发布路径全闭（npm 31 包发布管线 + 插件市场上线 + 双语用户文档）+ 五域 UX 修复（canary 20/20 PASS）+ 蜂群 10 域单源治理（19/19 PASS）。自 2.2.10 以来 315 提交 / 50 merge。

### Added
- **插件市场上线**：默认 registry（egg-rolls.github.io/vessel-plugins）发布 8 插件，Plugins 页开箱可浏览；安装走 GitHub Release 资产 + sha256 校验。
- **双语用户文档**：英文 README（中文移存 README.zh-CN.md 互链）；docs/user/quickstart 双语（源码/Docker/全局安装三路径 + 安全警示）；docs/user/smoke 冒烟文档（装完怎么确认活着）。
- **全局安装路径**：`bun install -g vessel-agent`（推荐）或 `npm i -g vessel-agent`；**Bun ≥1.3 硬前置**（运行时依赖，node-only 环境不可跑）。
- **npm 发布管线硬化**：发布集动态枚举非 private workspace（31 包，单一真相源）+ 依赖闭包校验 + 逐包 bun pm pack + node_modules 过滤三闸安全网 + npm publish tarball --provenance。
- **品牌新 ICON**：薄荷底白环 V 标（Vessel.svg/apple-touch-icon/favicon），README hero + AppBar + favicon 生效。

### Fixed
- **思考流 live 显示**：reasoning 真相源统一 ui.showReasoning 单源 + 热应用（开关切换免 restart 即生效）；修复 config 键丢失后 live 思考流静默关闭的事故面。
- **成员停下通知双卡并存**：peer 通知统一 agent 词成员活动卡（D5）；历史 peer 消息渲染不受影响。
- **消息页分区冗余**：废「需确认/不需确认」硬分区，统一优先级排序（动作阻塞度）。
- **环境信息卡重复**：tools/context 双报消重（触发键 hash-only）+ 热应用摘要冠 config: 保审计 + restart tools_delta fail-honest。
- **notify.ack proxy 路径**：allowlist 加 notify 命名空间，幂等已读不回流模型。
- **biome 2.6 基线误报**：noComponentHookFactories 对 DI 工厂误报修（模块级提升，双版本兼容）；8 YAML 语义等价核。
- **插件装载 prerelease 版本闸**：plugin-sdk semver 严格 x.y.z 闸放宽为 semver.org 规范形（接受 -prerelease/+build metadata），修复 beta 版本 bump 后 8 插件不装载回归（引用/思考强度按钮消失）（c81b1e71）。
- 蜂群治理批：docs-find 断链修 / hot-apply 活端口（kanban boardPath + legacy 凭证热生效）/ job inflight 拒投卡回写 / inbox triggered_by 跨重启落盘 + 死代码清理 / 单源派生消副本（NOTICE_SCOPE_PRIORITY/SELF_CARD_SCOPES/bus 组表/ENV_SCOPES/ui-settings 文案）。

### Changed
- **peer 订阅/cadence 旋钮废除（行为变化）**：peer 通知统一 agent 词，静音改 `agent:off`；停下通知默认随父 run 收口一轮一条；需 mid-run 即见子成员停下可配 `agent:request` 恢复。历史 peer 消息 legacy 解析保留。
- **「思考过程」开关迁移（行为变化）**：原 `ui.messageVisibility.reasoning` 旋钮废除，统一 `ui.showReasoning` 单源（默认关，opt-in）；**存量显式设置不迁移、无回退读**——升级后欲看 live 思考流请重切「思考过程」开关（热生效免 restart）。
- CHANGELOG 保留全历史节（当前版本态以 docs/versions/CURRENT.md 为 O(1) 入口）。

### Known issues（beta 期诚实声明）
- **Windows WSL bash 弹窗**：WSL 启动器部分形态弹控制台窗（windowsHide 不完全生效）；**不影响执行结果（cosmetic）**，无可靠规避配置，候专批。POSIX 原生 bash 不弹。
- **bash 任务 env 隔离失效**：spawn 链用 node scope 覆盖 VESSEL_DATA_DIR/VESSEL_TOOL_OUTPUT_DIR + 剥离用户设 VESSEL_*。**受影响**：依赖宿主 env 做舰队/配置隔离的用户（多舰队尤甚）。**规避**：隔离用显式 CLI flag `vessel --data-dir <dir> --user-config <file> <命令>`（最可靠）或命令内联 env `VESSEL_DATA_DIR=<dir> vessel ...`（仅对该命令生效）；勿依赖宿主持久 env。
- **biome 版本漂移**：升级可能再现基线误报（本批已修 2.6 漂移），治理候专批。
- **config 手改无备份**：变更前自动备份 + 写保护候专批（本批键丢失事故暴露）。
- **安全边界**：非沙箱（路径边界/命令检查是提示注入缓解，隔离用容器/受限用户）；回环信任边界=本机任意进程（多用户主机建议显式 token/proxy_secret）；外部插件默认加载 MITIGATED=仅启动告警+opt-out，无沙箱无运行期权限裁剪（工具调用仍走统一权限闸；未审计仓库设 VESSEL_NO_EXTERNAL_PLUGINS=1）；联邦单公司/静态 peer/principal 发送方自证（只与你控制的节点结盟）；显式派发非自治规划器。

## [2.2.10] - 2026-11-28

> 修复批 + 错误系统 E3 用户面/订阅统一 P1/file-ref P2-P3（q-error-e3/q-sub-unify-p1/q-file-ref-p2/p3/q-config-edit-bypass）。

### Added

- 错误系统 E3 用户面：web 87 码四段指引码表 + i18n，errorMeta errorId+candidates、RunFailureCard candidates 位；CLI `errors --id/--run` 四段下钻 + `doctor --errors` + 99 码 zh/en 四段指引；triggered_by 穿链（dispatch/mention/hire startup/session create/activate 五链 additive）。
- 订阅统一 P1（q-sub-unify-p1）：agent 源订阅 detect/format/inspect 全链 + agent-activity-watch 双流事件驱动 watcher（状态/presence 翻转、角色变更、run 完成出通知）；好友边自动互记 + agent list 好友区；scope agent 词表五处登记。
- file-ref P2/P3：图片卡片逐卡 inline 开关（默认关/能力探测/i18n）；暂存图片 ref 不带 sha256，inline=true 经发送时 ingest 入池；plugin-sdk ComposerRef.inline? + ComposerEditorPort.updateRef（additive）；attach UI 迁插件自有 sheet（paste/browse/drop 共享暂存链），宿主 attach UI 原子退役（无入口空窗）。

### Fixed

- 空差异热应用如实报 hot-applied + 变化键（q-config-edit-bypass，修 cosmetic notice 面误报）。
- ui-settings addressStyle 重复登记清理（config-gaps/whitelist merge 残留，union+targets 去重）。
- composer bridge 注入 plugin embed CSS（修 P2 开关塌缩）。
- errors CLI 接线补 --connect/--connect-token/--ca（置全局 args，registry 既有消费面零改动）+ help/usage 同步。

### Changed

- 内部治理（q-error-e3 批 3-15）：全仓空 catch 归桶治理（A fail-loud / B degradation.used 有界+论证 / C benign 注释），覆盖 core/agent/config/serve/gateway/cli/tui/plugins/web；startup_failed warn-only 三处转 A 类 fail-loud；capabilities 读失败 B 桶 + nodeInfo source:'stale' 标注；reload additive field_report 三域+reason。

## [2.2.9] - 2026-11-28

> 修复批 + 错误系统 E1/E2（registry 凭证链硬化/Windows 整树停止/config.set 白名单一致/异步作业对账等，18 个合并切片 + 多个独立微修）。

### Fixed

- Windows 进程停止统一整树杀（TP-1 同族）：gateway stop terminateProcess、pool killPid、CLI node stop 强杀均改 taskkill /PID /T /F 整棵子树，修停止后子进程残留。
- registry 凭证链硬化（CHAIN-03/04/05/08）：env-only 凭证在 boot gate 与请求侧可用；VESSEL_MODEL 按运行时 env 优先解析；boot gate 用精确 legacyPresent；损坏凭证信封 fail-loud 而非静默缺失；envelope 读取防非对象 JSON 载荷。
- config.set 白名单口径一致：ui.addressStyle 写路径补登记 + 枚举分支；本地 RPC config.get 视图读活配置引用（O5，修读旧值）。
- agent 工具 members/messages schema 补 items（修 agent close 工具参数校验 bug，q-agent-close-tool-bug）。
- 异步作业对账（q-async-job-reconcile）：启动对账孤儿 running 异步作业占位卡；异步 bash 收口兜底路径补唤醒投递与时间线事实。
- stop-nodes drain 期间 start/restart 候 drain 毕再 adopt（意图 marker，修竞态）。
- sqlite prune dry-run 用只读连接枚举会话，消除 blocked 盲区。
- 静态资产缓存：无内容哈希静态资产降档 no-cache，修 icon immutable 1y 升级不刷新；哈希判定字符类排除连字符（apple-touch-icon 多段名不误判 immutable）。
- Web 微修：补 nav.settings locale 键（设置按钮不再显示原始键名）；pinned scope radio 缺省选中态（model 行默认显示取钉死值 run）；Markdown 表格分隔行放宽单列；历史条目时间列 ≤680 折行后真正左对齐。

### Added

- 错误系统 E1/E2（q-error-e1/e2）：契约地基 + 定位元数据/spawn 契约/correlation/drain 证据；newErrorId RFC4648 位打包 8 字符 40bit。
- `vessel help --search` 命令面搜索（CLI 静态表 + live capabilities.list，ranking + did-you-mean，不可达降级）。
- release `--suggest-bump`：conventional commits → bump 类型推导辅助（只建议不强制）。
- file-ref P1a：MessageRef.inline? additive（缺省不内联）；入池闸仅 inline===true 读图落 blob，历史 sha256 幂等透传；readRefsParam 一致性闸（token 路径集 ⊆ refs[]，越界以 refs[] 为准仅 warn）。
- doc-subscription hot-gate 残留收口：interval 周期 idle 热改自 re-arm + 工具 add 与自动订阅入口 live 读。
- 共享 Tooltip 复用：发送键/工具栏动作（含思考强度 pill）/引用文件 ICON 按钮撤浏览器默认 title；composer 菜单 hint 经 pluginT 通用解析（i18n key→插件 catalog，未命中回落原文）。

## [2.2.8] - 2026-11-28

> 修复批 + 订阅脚本 P1（q-subscription-script-p1/q-bootstrap-followup/q-autogrowtextarea-retire/q-card-padding-relax）。

### Fixed

- 设置保存保留既有 YAML 注释：writeUserConfigRoot 经 yaml Document 对账（此前保存会丢用户注释）。
- 空文档 contents 断言 Parsed 型（typecheck/lint 门禁修正）。

### Added

- 订阅脚本 P1：interval 真 timer + per-scope 分组出卡；内置专词 doc-lag/code-heaviness 登记（案B注册制）；doc-sync「确认无需改」标记机制（doc-refresh 建议⑤）。
- bootstrap 顺手项：local manager 补 getConfig + 本地面读写联动（additive）。

### Changed

- 工具卡/环境卡上下 padding 各 +6px 防拥挤（用户裁定，scoped override 不动通用 event-block）。
- 内部：syncInProcessRegistrationState 抽共享单实现（cli 纯移动+参数化）。

### Removed

- 删除 AutoGrowTextarea（0 应用消费方，RichComposer 已取代）并清理 barrel 出口与文档残留引用。

## [2.2.7] - 2026-11-28

> 修复批（R-5 Windows 监听句柄继承根治，socket-inherit-guard 族）。

### Fixed

- Windows 监听句柄继承根治（R-5）：新增 socket-inherit-guard，监听建立后清 HANDLE_FLAG_INHERIT（win32 ffi 双路：fd 直清/Ex 枚举按端口匹配；POSIX no-op），覆盖 gateway 主监听（Bun.serve 8642/WS/TLS）、node owner 监听（8644 生产僵尸端口）、tools-engine 控制监听——修子进程继承句柄致父进程退出后端口仍被占用的僵尸端口问题。
- doctor/gateway-nodes 端口探针绑定窗口同防继承（全覆盖）。
- ffi ptr 按运行时实证口径传 number（bun 1.3.9 传 bigint 反抛错）；模块双路僵尸对照通过。

## [2.2.6] - 2026-11-28

> 修复批 + 订阅脚本/设计实验室（q-model-context-index/q-subscription-script/q-bash-card-blocks/q-design-lab-restore）。

### Fixed

- timeline system_context 读侧索引 O(1) 定位，修长会话模型栏显示「未知」（q-model-context-index）。

### Added

- 通用检测脚本订阅（doc-subscription script kind，q-subscription-script P0）：config allowlist fail-closed 声明脚本 + 按名订阅，输出变化出 vessel:notice 环境卡（空抑制 + diff 去重 + 首次全量）。
- bash 异步卡展开体输入/输出分块，移除重复 JobHeader 与 log tail（q-bash-card-blocks）。
- 设计实验室恢复整页路由 #/designLab（懒加载页面壳，命令面板/移动端 More 入口）；新增组件清单区——components/ui 复用度审计（消费方计数+预览覆盖+一次性/退役标记，构建期快照）；补 CardShell/MessageFold/SidebarShell/FilterPopover 4 个共享组件预览样例（glob 自动发现零注册）。

## [2.2.5] - 2026-11-28

> 修复批 + 内嵌气泡/退休会话设置（q-inbox-admit-restore/q-settings-save-path-fix/q-retired-session-toggle/q-block-inline-bubble/q-tool-card-slot 等）。

### Added

- 退休会话默认隐藏：新增 `ui.showRetiredSessions` 设置（默认 false，config.set 白名单收录，zh/en 文案；搜索态绕过过滤）。
- 内嵌气泡（q-block-inline-bubble）：InlineText 轻量内联渲染 + InlineRefChip 引用 chip（preview RPC 缓存/去重 + 视口懒加载），文件 lift 不再剥离正文；assistant vessel-ref 宿主原生接管，工具图片条目同形 chip。
- 工具卡 markdown 内容插槽 + 工具附件 vessel-ref token 化（legacy 双认）；思考工具栏去重——历史侧近端 MessageActions+单复制菜单（撤远端整组），live 侧 run 级汇总+quote/retry 注入近端。

### Fixed

- UI 设置保存 EEXIST（D-3）：writeUserConfigRoot 目标路径绝对化（q-settings-save-path-fix）。
- inbox 正文 admit 恢复（q-inbox-admit-restore）：completeAsyncJob 恢复正文投递——占位卡只管视觉，结果独立 wake 条目走 dispatchInbox；废 synthetic wake 全链；inbox 条目 additive origin 字段还原投递来源语义；预算拒绝留队列不点火。

### Changed

- 设置移除「常用」聚合分区——设置只在原分类显示一次（q-settings-remove-common，common 标志退役）。
- 内部：MessageContentSurface 抽象——块区+正文统一渲染半，五消费点同形。

## [2.2.4] - 2026-11-28

> 修复批 + PDF 预览通道（q-pdf-preview-channel/q-pdf-csp-fix/q-bash-inbox-integrate 等；含 Wave2/Wave3 块 P2 与 bootstrap P2 内部架构）。

### Added

- PDF 附件站内预览：RefCard/composer chip 点击 PDF 打开 PdfLightbox 预览弹窗（复用 ModalShell/LightboxMeta）；预览 mime 白名单扩 application/pdf（image/*+pdf，同路 fail-closed）。
- 异步 bash 作业收件箱整合：条带「收件箱 · N」计入 bash 作业行；done/failed 作业卡接 agents.claim 收口；完成态异步卡回归通用同步卡路径（用户裁定：功能=同步卡，不另造）。
- agent send 工具面暴露 refs（A2A 结构化附件）；attachToolImages 泛化为 attachToolBlocks（typed blocks 注入通道）；vessel-block fence 扩 code type。

### Fixed

- CSP frame-src 放行 blob:，修 PdfLightbox PDF 预览被 CSP 拦截（D-2，q-pdf-csp-fix）。
- RichComposer placeholder 改绝对定位不再占行内布局（修英文首字符反置其后）；beforeinput 同步清 placeholder（字符渲染前清 data-empty）。
- 转录垂直节奏统一 8px（思考/正文/卡片等距）+ 角色切换行级邻接修复 + 历史思考防塌缩（q-chat-spacing）。

### Changed

- 内部架构（ADR-107 bootstrap P2）：AssemblyFeature 声明式收集器 + 第一批 attachments/jobs/kanban/restart 四 feature 迁移 + reloadAppliers 收编接缝（同名 fail-closed）。

## [2.2.3] - 2026-11-28

> 内部架构 Wave2（CardShell 统一视觉 + bootstrap P1 机械拆分，q-block-cardshell-unify/q-bootstrap-p1-split）。

### Changed

- CardShell 统一视觉（Wave2，q-block-cardshell-unify）：用户正文 vessel-ref token lift + 统一 RefCard；ToolImageCard 图条目收敛 RefCardRow 统一行形；blocks.md §3.2 现态契约同步。
- 内部架构（ADR-107 Wave2，q-bootstrap-p1-split）：bootstrap 3110→1117 行纯机械拆分（strangler）——bootstrap-types/bootstrap-connect/agent-assembly（LateRef 接线）/node-restart/shutdown-sequence/gc-assembly/repl-context（权限面/TUI 适配器/ReplContext）多批纯移动。

## [2.2.2] - 2026-11-28

> 修复批 + 块 P1 信封收敛 + 面包屑/图片 chip/bash 卡 UI 修复（q-block-p1-envelope/q-breadcrumb-clickable/q-image-chip-inline/q-bash-card-collapse/q-enter-guard-fix）。

### Added

- 面包屑全路由全段可点击：统一 Breadcrumb 组件 + routeBreadcrumbSegments 结构化分段（agentTargetHash）；i18n 键拆分为父级+子段（q-breadcrumb-clickable）。
- composer 图片 chip 行高融合 + 点击开宿主预览弹窗（ImageLightbox path/copy/staging；宿主 attachments.openPreview 接缝，q-image-chip-inline）。
- 块 P1 信封收敛（q-block-p1-envelope）：blocks.md 块协议现态契约；vessel-block fence lift 最小试点（table type）。

### Fixed

- composer Enter 守卫放行 chip button 原生激活（D-1，q-enter-guard-fix）。
- session-ref 信封 locale 固定标记（块 P1，main 裁④）。

### Changed

- bash 作业卡收缩为 StreamCard 单行条（与 agent 黄条同形同高，默认收缩展开看全文，q-bash-card-collapse）。

## [2.2.1] - 2026-11-28

> 块渲染管线 Wave1 + bootstrap 插件面共享工厂 + ICON v2 资产（q-block-p0-render/q-bootstrap-p0-surface/q-icon-v2-assets）。

### Added

- 块渲染管线（Wave1-B，q-block-p0-render）：block registry + liftBlocks 统一 lift 管线，session-ref display lift；Transcript/StreamItems（AssistantText/UserBubble）/PendingBubble 三消费点同管线（streaming null 语义不变）。
- 插件 link 贡献映射入 block registry（x:<pluginId>:<scheme> 命名，同一 bridge，统一注销）。

### Changed

- 内部架构（ADR-107 Wave1-A，q-bootstrap-p0-surface）：抽取 createPluginSurface 共享工厂（cli 插件读面三闭包纯移动）；本地插件读面换源——补 child 行 + plugins.catalog。
- 共享 host 纯 helper 去重（truncateSnippet/occurrenceKeys/RefIcon）。
- ICON v2 G5/G13 双资产替换（q-icon-v2-assets）。

## [2.2.0] - 2026-11-28

> 功能批（batch8：七 feature + 两接缝修复，canary 全验 PASS，autogc3/webui4 分组验 + R-10/R-11 合轮复验闭合）。

### Added

- 上下文组合内省（q-context-composition）：runtime context composition source + RPC 内省面。
- 配置 set 白名单 + CLI set（q-env-config-set）：SETTABLE_KEYS 派生 + config-command set 三发回读热加载。
- 节点健康订阅（q-health-subscription）：node-health-watch 周期探测 + 订阅快照原子写 + 联邦降级 + node-listen 叶模块。
- Distress 人工兜底（q-distress-message）：parentless distress 路由人类收件箱。
- Peer notice cadence（q-peer-notice-cadence）：envGranularity live resolver 热改（mid-run 生效 pid 不变）。
- 消息工具栏（q-message-toolbar）：hover 工具栏 + 代码块/表格复制（IconButton 共享组件）。
- 消息引用（q-message-quote）：双向确定性文本信封（session-ref 同族）+ 草稿 quote 槽 + 历史/live/pending 三处同形引用块 + 锚点跳转。

### Fixed

- R-10：envInjection scope 词表单源化——三处消费点 Object.keys(DEFAULT_ENV_CADENCE) 派生 + EnvScopeWord 类型层单源（SettableConfigKey 模板字面量），除四份「人工对拍」副本（health 写路径放行）。
- R-11：node-health-watch 链式 re-arm——修单发定时器致启动 20s 后周期探测永停（订阅翻转通知空窗阻断）。

## [2.1.26] - 2026-11-27

> 修复批（轻收口自动立节；变更明细候补，见 git log 与 docs/versions/CURRENT.md）。

## [2.1.25] - 2026-11-27

> 修复批（轻收口自动立节；变更明细候补，见 git log 与 docs/versions/CURRENT.md）。

## [2.1.24] - 2026-11-27

> 修复批（轻收口自动立节；变更明细候补，见 git log 与 docs/versions/CURRENT.md）。

## [2.1.23] - 2026-11-27

> 修复批（轻收口自动立节；变更明细候补，见 git log 与 docs/versions/CURRENT.md）。

## [2.1.22] - 2026-11-27

> 修复批（轻收口自动立节；变更明细候补，见 git log 与 docs/versions/CURRENT.md）。

## [2.1.21] - 2026-11-27

> 修复批（轻收口自动立节；变更明细候补，见 git log 与 docs/versions/CURRENT.md）。

## [2.1.20] - 2026-11-27

> 修复批（轻收口自动立节；变更明细候补，见 git log 与 docs/versions/CURRENT.md）。

## [2.1.19] - 2026-11-27

> 修复批（轻收口自动立节；变更明细候补，见 git log 与 docs/versions/CURRENT.md）。

## [2.1.18] - 2026-11-27

> 修复批（轻收口自动立节；变更明细候补，见 git log 与 docs/versions/CURRENT.md）。

## [2.1.17] - 2026-11-27

> 修复批（轻收口自动立节；变更明细候补，见 git log 与 docs/versions/CURRENT.md）。

## [2.1.16] - 2026-11-27

> 修复批（轻收口自动立节；变更明细候补，见 git log 与 docs/versions/CURRENT.md）。

## [2.1.15] - 2026-11-27

> 修复批（轻收口自动立节；变更明细候补，见 git log 与 docs/versions/CURRENT.md）。

## [2.1.14] - 2026-11-27

> 修复批（轻收口自动立节；变更明细候补，见 git log 与 docs/versions/CURRENT.md）。

## [2.1.13] - 2026-11-27

> 修复批（轻收口自动立节；变更明细候补，见 git log 与 docs/versions/CURRENT.md）。

## [2.1.12] - 2026-11-27

> 修复批（轻收口自动立节；变更明细候补，见 git log 与 docs/versions/CURRENT.md）。

## [2.1.11] - 2026-11-27

> 修复批（轻收口自动立节；变更明细候补，见 git log 与 docs/versions/CURRENT.md）。

## [2.1.10] - 2026-11-27

> 修复批（轻收口自动立节；变更明细候补，见 git log 与 docs/versions/CURRENT.md）。

## [2.1.9] - 2026-11-27

> 修复批（轻收口自动立节；变更明细候补，见 git log 与 docs/versions/CURRENT.md）。

## [2.1.8] - 2026-11-27

> 修复批（轻收口自动立节；变更明细候补，见 git log 与 docs/versions/CURRENT.md）。

## [2.1.7] - 2026-11-27

> 修复批（轻收口自动立节；变更明细候补，见 git log 与 docs/versions/CURRENT.md）。

## [2.1.6] - 2026-11-27

> 修复批（轻收口自动立节；变更明细候补，见 git log 与 docs/versions/CURRENT.md）。

## [2.1.5] - 2026-11-27

> 修复批（轻收口自动立节；变更明细候补，见 git log 与 docs/versions/CURRENT.md）。

## [2.1.4] - 2026-11-27

> 修复批（轻收口自动立节；变更明细候补，见 git log 与 docs/versions/CURRENT.md）。

## [2.1.3] - 2026-11-26

> 修复批（轻收口自动立节；变更明细候补，见 git log 与 docs/versions/CURRENT.md）。

## [2.1.2] - 2026-11-26

> 修复批（轻收口自动立节；变更明细候补，见 git log 与 docs/versions/CURRENT.md）。

## [2.1.1] - 2026-11-26

> 修复批（轻收口自动立节；变更明细候补，见 git log 与 docs/versions/CURRENT.md）。

## [Unreleased]

> 飞书完善 P1（fix/q-feishu-p1）。含 D6 breaking：按 SemVer「breaking→major」，发版时主版本号递增。

### 变更（breaking）

- **飞书群聊默认 mention-only（D6）**：旧版本开通「全量群消息」权限（`im:message.group_msg`）后，机器人会响应群内任意消息；P1 起默认**只响应 @ 机器人的消息**（依据事件 `mentions[].mentioned_type === 'bot'` 判定）。
  - **兜底配置**：`feishu.mention_policy: all` 恢复旧行为（仍需 `im:message.group_msg` 权限）。
  - **升级提示**：升级后「群里 bot 不说话」先确认是否 @ 了机器人；确需旧行为再设 `mention_policy: all`。详见 [FEISHU.md §8](plugins/im/feishu/FEISHU.md)。

### 新增

- 飞书群聊可用性（A3）：`mapSdkMessage` 增映射 `mentions` / `senderId`（additive）；`@_user_N` 占位符按 mentions 清洗（bot 自身 @ 移除、他人 @ 还原为 `@名字`）；群聊消息喂 agent 前加发言人前缀 `[<open_id>]`（事件无姓名，离线不引通讯录 API）；`message.received` 事件 additive `sender_id`。新配置键 `feishu.mention_policy`（`mention-only` | `all`，默认 `mention-only`）。
- 飞书即时反馈与文案语言（A4，D4）：收到消息即点 👀 reaction 回执（`im.messageReaction.create`，emoji_type `EYES`），无权限/失败**静默降级**不影响回复；新配置键 `feishu.ack_reaction`（布尔，默认 `true`）。busy/超时/错误三态文案双语化（zh-CN/en），语言随节点 i18n（`VESSEL_LANG > ui.language > LANG > LC_ALL > zh-CN`）由装配注入插件，不新增用户语言配置；busy 文案说明排队上限（10）。
- 飞书发言人白名单（A5，D3=a）：新配置键 `feishu.allowed_user_ids`（open_id 数组，默认 `[]` = 不限，向后兼容）；非空时仅列表内 open_id 可驱动 agent，列表外/缺 `sender_id` **静默拒绝**。过滤链：chat 白名单 → 群聊 @ 策略 → 发言人白名单。FEISHU.md §7 安全警告强调「IM 驱动带工具 agent」真实暴露面，建议生产配白名单。
- 飞书同 app 唯一性守卫接线（A7）：`assertUniqueFeishuAppIds` 由「导出零调用」接入装配——gateway `resolveLocalNodes` 解析多节点后校验各节点 feishu `app_id`，重复即 `feishu_duplicate_app_id` **fail loud**（而非带病启动后被平台随机分消息「时灵时不灵」）；`vessel doctor` 增 `feishu_unique_app_id` 检查项，离线扫描本舰队 registry 各节点 config 发现重复（掩码报错）。

### 弃用

- 飞书 `feishu.session_prefix`（A6，D2=b）：标 **deprecated**——无运行时消费（成员寻址由 id `feishu_<chat_id>` 承担），保留校验以兼容旧 yaml（不即删、不炸旧配置）；配置仍写它时加载/doctor 给出警告。**下个大版本删除**，建议尽早移除。

## [2.1.0] - 2026-11-25

> 第四轮批次晋升（红蓝金丝雀验收 14–22 全闭环，ISSUE-CR22-1 / ISSUE-SS2-1 CLOSED）。
> feature→minor（RELEASE §1）；含第五轮四面（thinking-plugin / swr-refresh / context-fix / plugin-lifecycle-impl）搭晋升，金丝雀批次 B 验收候启动。
> 完整明细（合并链 / 验收 / 逐条变更与已知问题）见 [docs/versions/2.1.0.md](docs/versions/2.1.0.md)。

### 新增

- 任务看板（`kanban.get` / `kanban.archive` + 三列视图 + 勾选验收归档）/ 优雅停止·自重启（缺省 drain-to-quiesce + `restart --self` + `vessel ps`）/ 插件生命周期（per-capability + O5 badge + 注销 API）/ 思考强度插件 / SWR 刷新 / 拖拽引用 / inbox 编辑级联消费与撤回真删 / bash async 缺省不限时 / 配置责任链（显式 config > env）。

### 修复

- 卡片健壮性（permission 同构 P-A + PII 按需载体）/ hydration-anon（ISSUE-CR22-1）/ 上下文口径通知虚高 170K / plugin-ui-layer（ISSUE-SS2-1）/ 内置插件恒兼容去版本门禁 / skills-style / empty-state / DR15-1 优雅退出挂起（node 侧 CLOSED✅）/ DR15-2 platform 停 30s 看门狗污染（迭代 2 修复已合并 1aba69c0）。

### 变更

- 内置插件不再受 `engines.vessel` 版本门禁（第三方保护不变）；stop / restart 缺省不限时优雅 drain（用户裁定 #5），`--force` 唯一非优雅退出 + 审计。

### 已知问题（第五轮处置）

- ISSUE-DR15-1 node 侧 CLOSED✅（金丝雀 7 判据全 PASS）；ISSUE-DR15-2 迭代 2 已合并，候金丝雀 cli 修正判据复验闭环；plugin_manifest_invalid thinking-intensity（批次 B 登记）。
