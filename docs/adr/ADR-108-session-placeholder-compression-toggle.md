# ADR-108 会话级 placeholder 压缩开关

- 状态：accepted（main 裁两问＋backend-arch 会签有条件通过→修毕生效）
- 日期：2026-12-05
- 归属：`Vessel/docs/architecture/context.md`（tool-result-whitelist 契约所在）**只追加指针节指向本 ADR**（指针由 backend-steward 独立 docs-only 微批落）；契约本体以本 ADR 为准。
- 起草：architect-steward；会签：backend-arch-lead；裁：main。

## 背景
会话级开关控制「工具结果占位／思考块占位」。占位是**请求视图投影**（落盘 append-only 不变、recall 返原文），与压缩（compaction 真删窗口、损失）**不同机制**。思考块＝`Message.reasoning_content?`，provider 可能**要求回传/校验**（删除会 API 拒绝）。

## 决策（7 条款）

### ① SessionState additive 字段·键级独立回落（main 裁ⓐ定死）
`SessionState.placeholder?: { toolResults?: boolean; thinking?: boolean }`（additive）。`placeholder` 缺省／`{}`／**任意键缺省** ⇒ **该键回落现状默认**（工具结果开／思考块关）；**仅显式 `true`/`false` 改该键行为**（`{thinking:true}`＝工具结果仍默认开＋思考块开；`{toolResults:false}`＝工具结果关＋思考块默认关）；**全关须显式 `{ toolResults:false, thinking:false }`**。**不套用 `toolResultWhitelist` 的「显式 `[]`⇒关闭」**（列表语义，不适用布尔键）。不落 `config.context`（避免重启生产），会话级 run 启动读取＝即时生效。

### ② 思考块投影·一行确定性摘要替换（禁删除）＋空值两条并存
投影**仅允许一行确定性摘要替换**，**禁止删除**（provider `reasoning_content` 要求回传，删除会 API 拒绝）。
- 格式：`[thinking cleared: <首个非空行前 60 码点> -> <n> chars]`（`n`＝原 `reasoning_content` 码点长度；`String.length` UTF-16 码元口径与 `summary_chars` 一致；与工具占位 ≤60 码点对称；不含时间/随机数/其余正文）；幂等守卫 `isClearedThinking(content)`（同 `isClearedToolResult`）。
- **空值两条并存（不矛盾）**：**(a) 不投影条件**——原字段缺省（`undefined`）或空串 ⇒ **不投影**（无 token 节省、避免无谓膨胀；该情形无 provider required 风险）；**(b) 投影时非空保证**——原件非空时摘要**必须非空**，仅当「首个非空行」截断后为空（原文全为换行/空白）时用 `<empty>` 占位（如 `[thinking cleared: <empty> -> <n> chars]`），**不得产出空串**。

### ③ 本 run 内 assistant 思考块保留
本 run 内所有 assistant 思考块**保留**（不占位）；占位仅作用于跨 run／可复原的历史投影面。

### ④ 落盘 append-only 不变、recall 返原文
落盘 **append-only 不变**；`recall` 返原文（`applyClearedReplacements:false`）。占位只改请求视图，原文留事件日志可重读。

### ⑤ 占位后 token 估算须同步下降
占位后 `estimateRequestViewTokens`／`estimateMessageTokens`（已计入 `reasoning_content`）**须同步下降**；若占位后估算未降＝实现缺陷。

### ⑥ 保留窗口常量冻结、不新增配置键
保留窗口常量按原契约冻结（`KEEP_RECENT_MAX=10`／`KEEP_RECENT_TOKEN_RATIO=0.05`／`volumeRatio 0.2`）；**不新增配置键**——本开关只控「工具结果占位／思考块占位」二值，不动窗口阈值。

### ⑦ provider capability 排除闸（**优先于②**）
对「**要求回传／校验 `reasoning_content`**」的 provider（thinking required、**签名绑定** thinking block）——**本批整体排除思考块压缩**（**不做摘要替换尝试**，避免硬失败）。排除名单须**显式枚举＋判件**；canary 腿 1 验证「排除名单外 provider 零 API 拒绝」。**⑦与②互斥**（②摘要替换仅适用非排除 provider）。

## 后果
- 会话级即时生效、无需重启生产；缺省＝现状零回归。
- 展示面 `SessionInfo`／`sessions.get` result_schema additive＋前端 43 callers 类型同步（实施批内容）。
- 实施闸 1 checklist：①`{}`/键缺省回落已明定 ②摘要确定性与非空 ③provider 排除名单显式枚举＋判件 ④token 估算同步下降 ⑤本 run 保留边界 ⑥recall `applyClearedReplacements:false` ⑦落盘 append-only ⑧展示面 additive。

## 关联
- 契约条款起草稿：`docs/dev/design/q-session-placeholder-toggle-contract-clauses.md`（外层仓）。
- 归属契约指针：`Vessel/docs/architecture/context.md`（steward 独立 docs-only 微批追加）。
- 生命周期/接口 catalog：ADR-103（RPC 契约）、q-lifecycle-audit（重启语义）。
