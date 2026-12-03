---
title: PII 遮蔽与句柄 vault（单源规则 / 通道清单 / 保护优先级政策）
kind: current
triggers: [pii, redaction, 遮蔽, 脱敏, 句柄, handle, vault, guardrail-pii, secret, api key, 保护优先级, reveal, 误报]
paths: [packages/core/src/pii/rules.ts, packages/core/src/pii/vault.ts, packages/core/src/pii/types.ts, packages/core/src/pii/reveal.ts, packages/core/src/pii/notice.ts, packages/core/src/runtime/tool-pipeline.ts, packages/core/src/runtime/execution-unit.ts, packages/core/src/runtime/tool-result-gate.ts, packages/core/src/runtime/permission-policy.ts, packages/core/src/observability/trace-redactor.ts, plugins/security/guardrail-pii/src/rules.ts, plugins/security/guardrail-pii/src/index.ts, plugins/security/redact-secrets/src/rules.ts, plugins/security/redact-secrets/src/config-write-guard.ts, packages/config/src/secrets.ts, packages/agent/src/inbox.ts, plugins/tools/basic-tools/src/tools/bash.ts, plugins/tools/basic-tools/src/tools/bash-exec.ts, plugins/tools/basic-tools/src/tools/bash-async.ts, plugins/tools/basic-tools/src/background-jobs.ts, packages/serve/src/interactions-registry.ts]
---

# PII 遮蔽与句柄 vault

> 设计前提（用户已拍硬约束，0.52）：① 纯内存句柄，**真值绝不落盘**（agent 与进程
> 同用户又有 bash/文件工具，临时文件存原文等于没脱敏）；② **跨 session 不共享**
> 句柄（每 session 独立随机盐）；③ 真值只经**人工审批**解锁（pii_reveal，现有
> ask/permission 链）。

## 保护优先级政策（用户立 2026-12-01，main 转权威决策）

**风险导向，不是形状导向**：

| 类别 | 政策 | 落地 |
|---|---|---|
| API KEY / secret / credential / token | **高优先强保护**：上下文真风险，全通道遮蔽 + 禁落盘，绝不削弱只增不减 | sk-/ghp_/AKIA/JWT/PEM/连接串/auth 头值/行内 Bearer 全规则；secret 优先级恒高于 phone/email 形状（重叠消解 secret 整段先遮） |
| phone / email | **低风险放宽**（「天天被泄露」） | phone 低置信形状命中默认放行（关键字窗口无个人数据关键字）；高置信仍遮；email 默认放行。opt-in 回遮：`maskLowConfidencePhone` / `maskEmail`（插件 `detectEmail: true`） |
| ID card / bank card | 维持现态（校验位判据误报低；用户未明说，候核） | GB 11643 校验位 / Luhn 不动 |

phone 误报是**信息论限制**（中国手机号段无校验位，11 位 `1[3-9]` 纯形状不可判别
统计值）；置信度窗口复用熵启发样板（同行前 40 字符关键字），只分流 phone 自身
命中，绝不放宽 secret。

## 规则单源（宪法 15）

`packages/core/src/pii/rules.ts` 是检测规则**唯一真相源**（纯函数，零 IO）：
整串数字分类（校验位说了算）+ 形态规则（高置信前缀）+ 熵启发（默认关）。

- **guardrail-pii 插件**委托 core（`detectPiiHits` + `excludeCategories` 翻译配置
  开关）；保留 SSN（core 无此类别）/ customPatterns / 脱敏策略扩展点。Output
  guardrail 只检测只报告（永不 replacement）；read-side masker 是 core 句柄化之后
  的补充（幂等，正常 no-op）。
- **trace-redactor** 字符串过 core 全规则（兜底第二层）；SECRET_PATTERNS 保留为
  整串 `***` 升级触发器（短 sk- ≥4 字符 / 行内 Bearer 比 core 形状更宽，删即削弱）。
- 历史三副本（core / 插件 CN_MOBILE+CARD_SHAPES / trace 弱规则）已收敛
  （q-pii-redaction-unify）。

## 通道入口清单（单源堵漏）

「模型可见文本必过同一 `vault.protect`」的完整入口清单与豁免白名单见
[message-invariants](message-invariants.md)「PII 通道单源」节。要点：hook 注入路
经 `appendInjectedMessages → addContext → maskForAppend` 同一闸；`vessel:notice`
豁免按生产者白名单（`notice_producer: CORE_NOTICE_PRODUCER` 纯状态卡）；inbox
落盘同过闸（跨会话消费经 `rescopeInboxText` 翻译）；事件载荷用遮蔽后字节
（含 `tool.call.completed/failed` 与 tool-output spill / 权限 journal 副本，
见下「落盘派生副本遮蔽」节）。

## 执行边界透明替换（deref-at-execution 默认主路，0.52 起）

**AI 用句柄调工具，免 reveal、免见值**：统一工具管道 stage 3.5 在 handler 执行前
把工具入参里所有 `«pii:…»` 占位符替换为真值（`tool-pipeline.ts:335-348` →
`vault.substituteDeep`，对**所有工具**生效；唯一窄豁免 = `pii_reveal` 自身的
`handle` 字段，见下节）。解不开整调用失败（fail-closed：宁可失败，不把占位符
原样发给外部系统）。替换刻意在权限判定**之前**——人批的是真实参数（活权限卡
input = 真值，`permission-policy.ts` `input: args`）。tools-engine 转发路同样覆盖
（wireTool 就地换 handler，3.5 在 handler 调用前 ⇒ 转发信封 args 已是真值）。

两条路分工明确：**deref-at-execution = 默认主路**（真值只过执行边界，AI 全程
不见值，无 reveal 审批；工具自身的权限判定照旧）；**reveal-to-AI = 审批例外路**
（仅当 AI 自己必须看见真值，人批 + 一次性 + 审计）。工具结果写回上下文必经
append 闸复 redact（同值 ⇒ 同 handle，真值回 AI 上下文前重新句柄化）。

**bash 例外分层（G4）**：bash 的 `command` 不走文本级真值替换，走 env 引用
boundary（`vault.substituteEnv`，见下节）；其余工具（含 bash 的其它入参字段）
`substituteDeep` 逐字节不动。

## bash env 注入边界（q-pii-security-g4g6g7 G4，用户终裁修法 B）

**分层：全工具 deref 单源 + bash 专用 boundary**。3.5 的 `substituteDeep` 对所有
工具逐字节不动；唯 bash 的 `command` 走 `vault.substituteEnv`：句柄 →
`${VESSEL_PII_n}` env 引用，真值挂 args sidecar（`__vessel_pii_env`，管道注入，
调用方自带同名键先剥掉防伪造），handler 取出后经 spawn env 通道注入子进程。
bash 对参数展开的结果**不再重扫元字符** ⇒ 真值含 `$()` / 反引号 / 引号闭合破坏
样本不再构成命令注入（q-pii-g4-g5-live-probe §2 双形态注入定谳，由此消除）。

- **env 通道（零新实体，复用现机制）**：同步 / async POSIX 路 = `spawnBash`
  extraEnv（WSL 启动器自动 WSLENV 登记，`bash-exec.ts`）；async Windows WMI 路 =
  命令脚本头部 export 行（POSIX 单引号包裹逐字节安全；cmd.exe `set "K=V"` 传播
  会丢含双引号 / 换行的值、`%` 被展开，任意真值不可靠）。tools-engine 转发路：
  sidecar 随 args 原样过信封 ⇒ worker 同一份 handler 同覆盖（零协议改动）。
- **命名 / 编号（碰撞防护）**：`VESSEL_PII_<n>` 从原文已出现的最大编号 + 1 起
  顺序编号（模型手写 / 继承 env 的同名引用不别名），同值 ⇒ 同编号（本次调用内）；
  引用用 `${…}` 花括号形避免与后续字面字符粘连。handler 侧只认
  `VESSEL_PII_<digits>` 键形 + 字符串值（防借 sidecar 注入 PATH 等任意 env）。
- **单引号配套约定（用户已裁接受 fail-visible 回归）**：句柄应置**双引号或无引号
  上下文**。单引号内 env 引用不展开，字面引用原样传给外部系统（认证显式失败，
  不静默）；handler 检测单引号跨度内的 env 引用 ⇒ 结果末尾追加一行告警提示改
  双引号（同步结果 / async 起步文本同句）。无引号上下文存在 word-splitting /
  glob（无注入，但含空格值会被拆词）——约定推荐双引号。
- **权限卡展示面**：command 为 env 引用形，真值在 sidecar（人可见，与旧 deref
  展示同级）；落盘副本经 G1/G2/G3 同一单源遮蔽。
- **同型面界定（现工具面读码结论）**：shell 解析器仅 bash（同步 / async / WMI /
  转发四路全覆盖）；grep 走 rg argv 不经 shell；read/edit/write 逐字节文件操作
  无 shell 解析；web-tools URL / 请求体为文本替换无 shell 解析器；仓内无 SQL 类
  解析器工具。未来新增「字符串入参被当代码 / 结构化语言二次解析」的工具须按
  本节同型面评估。

## 落盘派生副本遮蔽（q-pii-plug-g1g2g3 堵漏批）

「真值绝不落盘」延伸到落盘派生面（vault 本体纯内存零落盘；以下是发射点/写盘点的
派生副本，全部复用同一 `getPiiVault()` 单例 `vault.protect`，零新实体）：

| 通道 | 遮蔽点 | 口径 |
|---|---|---|
| `tool.call.completed/failed` 事件载荷 | 发射点 `vault.protect` / `protectDeep`（`execution-unit.ts` completed publish + `recordToolFailure`） | 与 store/请求/UI 同字节（可见性对等，`context.changed` 同模式先例）；failed 路遮 error/arguments/envelope 三处（arguments 是 3.5 替换后的真实参数）；recall/compaction 读遮蔽后字节 = 与 store 一致；历史 WAL append-only 不追溯清理（另批） |
| tool-output spill（超预算全文落盘） | `writeToolOutput` 写盘前 `protectDeep`（`tool-result-gate.ts`，loop 与 basic-tools 共用） | 真值全文 → **句柄全文**（用户已裁批准的 spill 语义变更，与 inbox 落盘同口径）；无 sessionId 调用点降级直掩码（fail-closed）；截断副本/回读行为不变（仍过 append 闸） |
| bash-async 全文输出（q-g8-bash-async-raw-log-pii G8） | model-facing 边界 read 全文 → `protectDeep` → `writeToolOutput` 遮蔽投影（`bash-async.ts` finalize/detach/adopted 两路统一）；preview 全文 protectDeep 后截断；persist 回调指投影件 | **落盘后遮蔽**（非泵式/非管道化：fileBased WMI `>>` 直 fd 无泵可 interpose，per-chunk 有跨边界密钥泄漏）；raw stdio log 降**内部 operator 诊断件**（0600 不广告模型，真值保留 = 遮蔽只增不减）；detach = 遮蔽快照（后续 live 入 raw，再读需刷新投影）；诱导文全站点撤 raw 广告（起步文本/占位卡链/finalize/detach/timeout 兜底）；残余 edge：模型自发 read raw → read 回读闸不遮（`execution-unit.ts` content 原值），靠不广告 + 0600 mitigate 非结构性阻断（canary 负例口径） |
| `tool.permission.request` journal 副本 | 发射点 `persistData` 分离（`permission-policy.ts` → `run-journal.ts` `dispatchToTimeline`，`llm.request` 先例） | **活卡保留真值**（人批真实参数，刻意设计不动）；仅落盘副本 `input` 遮蔽，requestId/tool_call_id 等配对字段原样；审计回放看不到真值参数（用户已裁接受的语义） |
| `background-jobs.json` 异步作业清单（q-pii-security G6） | `saveBackgroundJobs(Sync)` 写盘前 `command` 过 `protectDeep`（`background-jobs.ts` 单点，upsert/markKilled/remove 全写路收口） | pid / procStartTime 指纹杀作业判据不动，command 仅展示 / 诊断；句柄跨重启 dead handle（展示面，用户已裁接受）；无 sessionId 降级直掩码（fail-closed） |
| interactions store 落盘副本（q-pii-security G7） | `persistNow` 写盘前 permission 记录 `input` 过 `protectDeep`（`interactions-registry.ts`）；**活内存（interactionRecords / pendingPermissions）真值不动** | ask input = questions（planAskAnswers 功能消费）、notify input = 人读正文，均不遮；恢复路不重建活卡审批流（run_ended / orphaned 仅展示，architect 定谳）⇒ 遮蔽安全；无 sessionId 降级直掩码 |

`vault.protectDeep` = `protect` 的深形式（与 `substituteDeep` 同构）：任意 JSON 值
逐字符串过 protect；作用域缺失降级 core 直掩码（fail-closed，与 inbox
`protectInboxText` 同口径）。审批证据配对（`reveal.ts` `findApprovalId`）读**活
事件**且只认 tool_call_id/requestId——persistData 分离不触活数据，配对零削弱。

**G4 sidecar 键感知（q-g4-sidecar-journal-mask-hole）**：sidecar（`__vessel_pii_env`）
里的值是剥掉检测锚点（行首头名 / Bearer 前缀 / 同行关键字）的裸值段，纯形状扫描
不命中（auth_header 族失锚留字面）。`protectDeep` 对象分支对键 === `BASH_PII_ENV_ARG`
的子树改走 `vault.protectByValue`（env map 字符串子值），其余键照旧递归——非
sidecar 路径零影响；一处单源覆盖 G3 journal persistData / G7 persistedCopy / G1
failed arguments 三通道。`protectByValue` 三档 fail-closed 递进：① 线性回查
`state.byValue`（≤256 条）命中未过期注册值 ⇒ 刷新 lastSeenAt/expiresAt（与
`handleFor` 复用路同语义）⇒ 返回**原句柄**（与活卡同 id，配对/可读性保留，只复用
不新建）；② miss ⇒ 形状兜底（protectDeep 字符串分支现行为，自形状值族照旧）；
③ 仍 miss / 无 sessionId / 台账不在 ⇒ **直掩码 `«pii:mask:secret»`**（通用 secret
不猜类别；TTL 过期后 G7 快照重写双 miss 场景必需，不可省）。`BASH_PII_ENV_ARG`
定义自 runtime/tool-pipeline.ts 迁 `core/pii/types.ts` 中性常量（vault 键感知消费，
避免 pii → runtime 反向依赖；tool-pipeline / runtime / core 根导出面原样 re-export，
消费方零改动）。活卡真值（G3=b 人批）/ 执行面 env 注入 / 审批配对零触碰。

## 句柄生命周期

- 同 session 同值 ⇒ **同 handle**（sha256(会话盐+类别+值) 决定性派生）；TTL 默认
  10 分钟滑动续期（插件 `handleTtlMinutes` 可配置，1..1440 钳制）；过期后重取
  同值仍同 id（reveal 报 expired 而非 unknown）。
- 失效只靠 TTL / 空闲清扫 / 容量驱逐 / 进程重启（`endSession` 死代码已清，全仓
  零调用）。**成因分文案**（q-pii-handle-reveal-fix）：sweep/evicted 不是 restart，
  环境卡按 `vault.invalidationCause` 区分（删除成因记录 FIFO 上限 1024，无真值）；
  三档失败原因与 fail-closed 不变。
- **活跃度协调**（q-pii-handle-reveal-fix）：任何句柄引用尝试（resolve 成功或
  失败）刷新 session 活跃时钟；容量驱逐（maxSessions 512 硬上限不动）优先无活
  句柄的最闲 session——活跃会话台账（含墓碑）不被空闲清扫/驱逐误删。
- 容量超限（每 session 256）降级直掩码 `«pii:mask:<category>»`，不抛错。
- 入站伪造同形 token 一律中和 `«pii:neutralized»`（防外部冒充句柄诱导替换）。
- 跨 session / 跨进程 handle 不同（硬约束 #2）；旧占位符回显被中和是设计行为。

## reveal 入参边界与错误白名单（q-pii-handle-reveal-fix）

- **3.5 窄豁免**：`pii_reveal` 的 `handle` 字段是工具自身输入引用键（非外部
  载荷），工具参数边界原样放行（`tool-pipeline.ts` `substituteArgsForTool`）；
  其余字段与所有其它工具照旧全量替换。此前无差别替换把 handle 换成真值 ⇒
  handler `readHandleId(真值)`=undefined ⇒ unknown_handle（工具吃自己输入，
  全占位符主形必炸）。豁免后权限卡人批的是占位符（解锁动作），审批链
  （`checkPermission:'ask'` + `findApprovalId` 配对）与 fail-closed 三档零削弱。
- **错误文本零真值**：reveal 解不开时错误只许占位符形状（`«pii:<id>»`）；
  非占位符入参一律渲染 `<invalid-handle>`，绝不回显任意字符串（与
  `vault.substitute` 错误白名单同口径，堵真值泄漏进 tool error ⇒ 模型上下文）。

## mask vs handle 可逆性差异与 config 写面 fail-closed（q-config-mask-write-guard）

仓内并存**两套遮蔽系统**，可逆性不同，不得混同：

| 系统 | 形态 | 可逆性 | 产出点 |
|---|---|---|---|
| core vault 句柄 | `«pii:<id>»` | **可逆**：stage 3.5 deref-at-execution 还原真值（解不开整调用 fail-closed） | append 闸 / 落盘派生副本 `vault.protect` |
| redact-secrets 字面 mask | `sk-***REDACTED***` 等 `***…***` 族 | **不可逆**：真值已毁形，vault 无法接管（mask 不匹配 secret 形状），deref 只认句柄不还原 mask | ToolResult/Output guardrail（`plugins/security/redact-secrets/src/rules.ts` 单源） |
| redactConfig 标记 | `<set>` / `<unset>` | **不可逆**：只表示「已设置/未设置」，不含值 | config.get 读面（`packages/config/src/secrets.ts` `secretMarker`） |

**config round-trip 腐蚀风险**（probe 定谳，docs/dev/reports/q-config-secret-mask-roundtrip-probe.md）：
raw config 读（read/bash）的真 key 被 redact-secrets ToolResult 遮成字面 mask 进模型
上下文 → 模型经 **write/edit 工具直接文件写**回 config 时原样携带占位符 → 落盘腐蚀
`provider.api_key`（provider 以占位符为 key 发请求 ⇒ 401）。时序上 ToolResult mask
在 append 闸**之前**毁形，vault 接管不到；stage 3.5 只还原句柄，mask 直通落盘。

**写面 fail-closed 口径**（修复 A，`plugins/security/redact-secrets/src/config-write-guard.ts`，
redact-secrets additive ToolCall stage，产出方自守 round-trip）：

- **拒**：write/edit 目标为 config 文件（`getUserConfigPath()` 单源含 VESSEL_USER_CONFIG
  覆盖 + `.vessel/config.yaml` 形态 + 项目层 `vessel.yaml`）**且** secret 字段
  （`isSensitiveKey` 单源）值命中已知遮蔽占位符——rules.ts replacement 派生的
  `***REDACTED***` 族 + `secretMarker` 的 `<set>`/`<unset>`。宁可失败，不把占位符落盘毁 key。
- **不拒 `«pii:»` 句柄**：有效句柄 3.5 deref 还原真值属合法写；无效句柄 3.5 已
  fail-closed，写面不重复实体。真值写 / 非 secret 字段 / 非 config 路径同放行（双条件收窄防误拒）。
- 只堵写面；读面仍返回不可逆 mask（模型仍见占位符）。根治方向（读面可逆句柄化，
  redact-secrets ↔ vault.protect 顺序/单源收敛）候裁，见 probe 报告 §5 推荐 B。
- 关联教训 L-064：write/edit 直接文件写绕过 config.set RPC ⇒ 写归属须靠 WAL 追。

## 误报核对工作流（P2 文档化，零代码）

1. **session 内 handle 稳定**：一次 `pii_reveal` 人工审批即可取回同值（现有 ask
   链）；「每次 handle 不同无法取回」在单 session 工作流内不成立。
2. **统计值误报已按政策放行**（低置信 phone / email）；残留高置信误报走 reveal
   审批，或交付物引用**文件路径 + md5** 而非裸值（源文件自证，真值不进报告/日志）。
3. TTL 过期 / 重启后句柄不可恢复：重新取数据（既有 pii-dead 环境卡工作流）。