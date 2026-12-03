---
title: 消息不变量（可见性对等 / 请求 append-only）
kind: current
triggers: [message, append-only, prefix, cache, pii, mask, redact, handle, visibility, symmetry, session, transcript, request, prompt, 消息不变量, 可见性对等, 可见性, 前缀缓存, 提示词缓存, 压缩, 追加写, 脱敏, 系统提示词, inbox, notice, 通道单源, 遮蔽, vault]
paths: [docs/architecture/message-invariants.md, packages/core/src/runtime/execution-unit.ts, packages/core/src/runtime/tool-pipeline.ts, packages/core/src/runtime/tool-result-gate.ts, packages/core/src/runtime/permission-policy.ts, packages/core/src/session/message-identity.ts, packages/agent/src/inbox.ts, packages/core/src/pii/rules.ts, packages/core/src/pii/vault.ts, packages/core/src/pii/notice.ts, packages/core/src/observability/trace-redactor.ts, plugins/tools/basic-tools/src/tools/bash-exec.ts, plugins/tools/basic-tools/src/tools/bash-async.ts, plugins/tools/basic-tools/src/background-jobs.ts, packages/serve/src/interactions-registry.ts]
---

# 消息不变量

> 两条**产品核心不变量**（2026-11-14 用户裁定）。违反任一条，宁可功能不做，也不要绕过。

## 1. 可见性对等

**UI 里用户看到的消息，必须包含会话中 agent 看到的全部消息。** 不允许「agent 知道、用户看不见」的信息不对称。

- 任何对模型侧内容的变形（脱敏、占位符、补充说明）都必须在用户侧**同样可见**；
- 「用户看到更多」只能来自**显式动作**（例如对真值做审批解锁），不能来自默认不对称；
- 推论：**存档 = 请求投影 = UI 列表**，三者逐字一致。任何"读侧滤镜"都违反本条。

## 2. 请求 messages append-only

**发给大模型的 messages 列表只能追加，不许修改中间任何一条。** 一旦改写中间内容，从改动点往后的整段 prefix 失效，**提示词缓存命中率被打掉**（长会话里代价极高）。

- 「引用已失效」这类状态变化 ⇒ **追加一条新消息**（环境信息卡，用户与模型同见），不许回改旧消息；
- 追加按 session 去重、只讲状态、**不含任何真值或片段**；
- 越界示例（**禁止**）：请求构造时把历史里的 `«pii:x»` 改写成 `«pii-expired:x»`；把历史中的原文替换成掩码；给旧消息补字段。
- **身份盖章澄清（q-frontend-message-dedup 批 1）**：`run_segment` / `message_id` 是 **additive 身份事实**，只在落盘漏斗（`RunJournal.saveSessionState`）与事件投影（`projectMessages`）两个出口由 `assignMessageIdentities` 统一盖（只补缺、已有值永不重写；assistant 确定性 id = `assistantMessageIdOf(runId, segment)`，与 `userMessageIdOf` 同族）。这不是「请求构造时给旧消息补字段」：正文逐字节不动，旧数据（已有段序、无 id）一个字节不迁移（ADR-105 D4/R5），无 id 旧数据走前端显式 legacy 退路。

## 3. 系统提示词 / 环境块 / 工具集不可变，分段只有 new / pop

**会话存续期间，系统提示词、环境块（含 selfCard / 系统上下文快照）、工具集一律「就地不可改」。**

**默认且唯一的常规路径：所有变化都用「追加一条环境信息消息」表达。**

- 工具集增删、模型切换、环境块更新、系统提示补充 —— **都不开新会话**，只追加一条环境信息卡
  （用户与模型同见）；**实际生效点由产品决定**（例如「下个会话才加载」也要在卡里说清）。
- 只有三种情况允许开新段（`new`）：① **换会话**（rotate / 换 body）；② **压缩**；③ **超出硬性上限**（如上下文长度）。
  除此之外，请求头部（system / tools）在会话存续期间是**不变量**。

**因此「请求序列分段」只有两个操作：**

| 操作 | 触发 | 语义 |
|---|---|---|
| **`new`** | 换会话（rotate / 换 body / `session_switch`）、压缩（`compaction`，按产品裁定「压缩 = 开新会话」） | 新段从空前缀开始，旧段原样冻结 |
| **`pop`** | 回退（`rewind` / `branch`）、裁剪（`context_trim`，超限重试） | 段内丢弃尾部，必须**一次到位**且有可见记录 |

**其余一切都在同一段内，只能是追加：**
- **新 run** ⇒ **只追加**（seed 内容作为消息追加），**不许重新 seed 出不同前缀**；
- **环境卡** ⇒ 追加在消息后侧；
- **resume（重启恢复卡）** ⇒ 追加，算「续段」，**不是新段**。

## 实现推论

| 事项 | 允许的做法 | 禁止的做法 |
|---|---|---|
| PII / 密钥脱敏 | 在**消息 append 的那一刻**落成占位符；真值留内存句柄仓库；**inbox 落盘同过闸**（存储副本即占位符，见下节）；tool-output spill / 事件载荷 / 权限 journal 副本同单源遮蔽（见下节） | 请求构造时改历史；把真值写盘（含 inbox / 事件载荷 / trace / tool-output spill / 权限 journal 副本） |
| 真值获取 | 审批解锁（人批 + 一次性 + 审计） | 模型默认可见真值 |
| 引用失效 | 追加一条环境信息消息（去重、讲状态） | 回改旧消息 / 逐调用发卡片 |
| token 预算 / 上下文压缩 | **追加**摘要消息或新 run 的裁剪视图 | 改写既有消息内容 |
| prompt cache 断点 | provider adapter 在**每次请求新建的 wire 对象**上附加 `cache_control`（Anthropic 原生：tools / system / 末条消息；OpenAI 兼容：模型名含 `claude` 或 `provider.promptCache: true` 时同样三处）；缓存键不含 `cache_control`，断点随轮次后移不影响命中 | 为打断点改写文本、重排消息，或把 `cache_control` 写回会话里的 Message / 共享 ToolSchema |

## PII 通道单源（q-pii-redaction-unify，2026-12-02）

**模型可见文本必过同一 `vault.protect`，入口清单必须完整**（L-075 同族教训：
fail-closed 单源的缺口总在「哪些入口过闸」的清单不完整，不在单源本身）。现态入口清单：

| 通道 | 过闸点 | 口径 |
|---|---|---|
| 同步工具结果 / 用户输入 / 历史重灌 | `ExecutionUnit.addContext → maskForAppend` | 落盘即占位符 |
| BeforeLlm hook 注入（bash-async 完成通知 / runtime-notice bus / doc-subscription / refs / inbox 计数） | 同一条 `appendInjectedMessages → addContext → maskForAppend` | **不另造通道**；hook 直推 `ctx.messages` 的消息由消费点统一过闸 |
| `vessel:notice` 豁免 | **生产者白名单**：只有构造处盖 `notice_producer: CORE_NOTICE_PRODUCER` 的 core/装配层纯状态卡（model / trim / pii-dead / 身份变更）豁免 | 豁免判定是落盘字节的纯函数（重灌/重建前缀不分叉）；外部内容承载卡一律过闸。豁免理由：纯状态卡要原样列出已解不开的占位符 id，过入站中和反而抹成 `«pii:neutralized»` |
| inbox 存储层 | `AgentInboxStore.append`（I1）与 `updateAsyncJob` 原位回写落盘前过同一进程级 vault；作用域 = 条目归属会话（`session_id` / `conversation_id` / `async_job.session_id`，调用方可显式 `piiScope`） | 真值禁写盘；无作用域降级直掩码（fail-closed）。跨会话消费（rotate 后直投 / 新 body read）经 `rescopeInboxText` 从存储作用域解出真值（仅内存）交消费会话 append 闸重新句柄化——跨 session 不共享句柄（硬约束 #2）保持 |
| `tool.call.completed/failed` 事件载荷（q-pii-plug G1） | 发射点 `vault.protect` / `protectDeep`（`execution-unit.ts` completed publish + `recordToolFailure`，`context.changed` 同模式） | 与 store/请求/UI 同字节；failed 路遮 error/arguments/envelope（arguments = 3.5 替换后真实参数）；recall/compaction 读遮蔽后字节 = 与 store 一致；历史 WAL append-only 不追溯清理（另批） |
| tool-output spill（超预算全文落盘，q-pii-plug G2） | `writeToolOutput` 写盘前 `protectDeep`（`tool-result-gate.ts`，loop 与 basic-tools 共用同一份） | 真值全文 → **句柄全文**（用户已裁批准的 spill 语义变更，与 inbox 同口径）；无 sessionId 降级直掩码（fail-closed）；截断副本/回读仍过 append 闸，行为不变 |
| bash-async 全文输出（q-g8-bash-async-raw-log-pii G8） | model-facing 边界 read 全文 → `protectDeep` → `writeToolOutput` 遮蔽投影（`bash-async.ts` finalize/detach/adopted 两路统一）；preview 全文 protectDeep 后截断 | 落盘后遮蔽（fileBased WMI 无泵，per-chunk 有跨边界泄漏）；raw stdio log 降内部 operator 诊断件（0600 不广告模型，真值保留）；detach = 遮蔽快照；诱导文全站点撤 raw 广告；残余 edge：模型自发 read raw 回读不遮（靠不广告 + 0600 mitigate，canary 负例口径） |
| 事件载荷 | `context.changed` / `message.injected` / `user.message` / `run.started.input` / 无 active run 快照路 / ui-only notice 事实 | 一律用**遮蔽后**字节（可见性对等：store = 请求 = UI = 事件）；trace redactor 是兜底第二层，不是手机/证件类的唯一防线 |
| `tool.permission.request` journal 副本（q-pii-plug G3=b） | 发射点 `persistData` 分离（`permission-policy.ts` → `run-journal.ts` `dispatchToTimeline`，`llm.request` 先例） | **活卡保留真值**（人批真实参数，3.5 替换刻意在权限判定前）；仅落盘副本 `input` 遮蔽，requestId/tool_call_id 配对字段原样（`findApprovalId` 读活事件，审批链零削弱）；审计回放看不到真值参数（用户已裁接受） |
| `background-jobs.json` 异步作业清单（q-pii-security G6） | `saveBackgroundJobs(Sync)` 写盘前 `command` 过 `protectDeep`（`background-jobs.ts` 单点收口全写路） | pid / 启动时间指纹杀作业判据不动，command 仅展示 / 诊断；句柄跨重启 dead handle 展示可接受；无 sessionId 降级直掩码（fail-closed） |
| interactions store 落盘副本（q-pii-security G7） | `persistNow` 写盘前 permission 记录 `input` 过 `protectDeep`（`interactions-registry.ts`）；**活内存真值不动**（interactionRecords / pendingPermissions） | ask input = questions（功能消费）、notify input = 人读正文不遮；恢复路不重建活卡审批流（run_ended / orphaned 仅展示）⇒ 遮蔽安全；无 sessionId 降级直掩码 |

**规则单源（宪法 15）**：检测规则唯一真相源 = `packages/core/src/pii/rules.ts`。
guardrail-pii 插件委托 core（保留配置开关 / SSN / customPatterns 扩展点）；
trace-redactor 字符串过 core 全规则，SECRET_PATTERNS 仅作整串升级触发器（短
sk- / 行内 Bearer 覆盖更宽，删即削弱；行内 Bearer 已收敛进 core auth_header）。

**保护优先级（用户安全政策 2026-12-01，main 转权威决策）**：
- **API KEY / secret / credential/token = 高优先强保护**：全通道遮蔽 + 禁落盘，
  绝不削弱只增不减；secret 优先级恒高于 phone/email 形状匹配（重叠消解 secret
  整段先遮，防 secret 中数字串被 phone 形状误判放行）。
- **phone / email = 低风险放宽**：phone 低置信形状命中（关键字窗口无个人数据
  关键字，复用熵启发样板）默认**放行**——统计值误报自然解；高置信（phone/手机/
  电话…窗口）仍遮。email 默认放行（规则保留，`maskEmail` / 插件 `detectEmail: true`
  opt-in 回遮）。`maskLowConfidencePhone: true` 可 opt-in 恢复 phone 全遮。
- **ID / card 维持现态**（校验位判据误报低，用户未明说放宽，候核）。

**失效语义**：句柄失效只靠 TTL（默认 10 分钟滑动，插件 `handleTtlMinutes`
可配置）/ 空闲清扫 / 容量驱逐 / 进程重启；`vault.endSession` 死代码已清（全仓
从未有调用方）。**成因分文案**（q-pii-handle-reveal-fix）：空闲清扫（sweep）/
容量驱逐（evicted）不是进程重启，环境卡按 `vault.invalidationCause` 区分渲染，
不得误标「broker restarted」；三档失败原因（unknown/expired/invalidated）与
fail-closed 不变。活跃度协调：任何句柄引用尝试刷新 session 活跃时钟，容量驱逐
优先无活句柄的最闲 session——活跃会话台账不被误删（真值只活内存硬约束不动）。
inbox 磁盘副本的句柄在 TTL 过期 / 重启后不可恢复（reveal 报 expired /
invalidated）——真值只活在内存 vault 是用户已拍硬约束，重新取数据走既有
pii-dead 工作流。

**工具参数边界（3.5 替换）的唯一窄豁免**（q-pii-handle-reveal-fix）：
`pii_reveal` 的 `handle` 字段是工具**自身输入引用键**（非发往外部系统的载荷），
原样进 handler 由其审批后 fail-closed resolve；其余字段与所有其它工具照旧
全量替换（`tool-pipeline.ts` `substituteArgsForTool`）。reveal 错误文本白名单：
只许占位符形状，非占位符入参一律渲染 `<invalid-handle>`，绝不回显任意字符串
（堵真值泄漏进 tool error ⇒ 模型上下文）。

**bash 专用 env 边界（q-pii-security G4，分层不豁免）**：bash 的 `command` 走
`vault.substituteEnv`——句柄换 `${VESSEL_PII_n}` env 引用、真值经 args sidecar
（`__vessel_pii_env`）由 handler 注入 spawn env 通道（spawnBash extraEnv+WSLENV /
WMI 脚本 export 行），bash 参数展开不重扫元字符 ⇒ 注入消除；转发路随 args 同覆盖。
**单引号配套约定**：句柄置双引号 / 无引号上下文；单引号内引用不展开（fail-visible），
handler 检测告警。全工具 `substituteDeep` 不动。**sidecar 落盘派生副本**
（q-g4-sidecar-journal-mask-hole）：sidecar 值是失锚裸值段，`protectDeep` 键感知
（键 === `BASH_PII_ENV_ARG`）改走 `protectByValue` 按已注册值回查 ⇒ 原句柄 / 形状
兜底 / fail-closed 直掩码三档，G3/G7/G1 failed 三通道单源零字面；活卡真值与执行面
env 注入不动。详见
[pii-redaction](pii-redaction.md)「bash env 注入边界」节。

## 验证口径（用户行为验证，仓库无脚本）

原 `check:append-only-context` / `check:request-append-only` 已按宪法删除；本仓无 gate / test / probe，也不补等价物。上述不变量由**用户对真实会话断言**（对齐 [AGENTS.md](../../AGENTS.md)「验收形态」），判据：

- **前缀延伸**：本次请求的 messages 是上一版的前缀延伸（长度不减、逐字相同）；任何中间差异都算违反 §2。
- **分段白名单恰好两种**：`new`（换会话 / 压缩）与 `pop`（回退 / 裁剪）。现态词表 `PrefixChangeReason` 只有 `compaction` / `session_switch` / `branch` / `context_trim`（`packages/core/src/runtime/prompt-prefix-guard.ts`）；`system_revision` / `tools_changed` / `model_changed` / `resume` 不许出现（`packages/core/src/context/request-sequence.ts` 的 `BANNED_PREFIX_REASONS` 逐条写了理由），这些语义只能靠「追加环境卡」或「`new` 开新会话」实现。
- **系统提示词 / 环境块 / 工具集会话内不可变**；**resume 必须是续段**（追加），不是新段。

