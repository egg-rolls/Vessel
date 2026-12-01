---
title: PII 遮蔽与句柄 vault（单源规则 / 通道清单 / 保护优先级政策）
kind: current
triggers: [pii, redaction, 遮蔽, 脱敏, 句柄, handle, vault, guardrail-pii, secret, api key, 保护优先级, reveal, 误报]
paths: [packages/core/src/pii/rules.ts, packages/core/src/pii/vault.ts, packages/core/src/pii/types.ts, packages/core/src/pii/reveal.ts, packages/core/src/pii/notice.ts, packages/core/src/runtime/tool-pipeline.ts, packages/core/src/observability/trace-redactor.ts, plugins/security/guardrail-pii/src/rules.ts, plugins/security/guardrail-pii/src/index.ts, packages/agent/src/inbox.ts]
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
落盘同过闸（跨会话消费经 `rescopeInboxText` 翻译）；事件载荷用遮蔽后字节。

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

## 误报核对工作流（P2 文档化，零代码）

1. **session 内 handle 稳定**：一次 `pii_reveal` 人工审批即可取回同值（现有 ask
   链）；「每次 handle 不同无法取回」在单 session 工作流内不成立。
2. **统计值误报已按政策放行**（低置信 phone / email）；残留高置信误报走 reveal
   审批，或交付物引用**文件路径 + md5** 而非裸值（源文件自证，真值不进报告/日志）。
3. TTL 过期 / 重启后句柄不可恢复：重新取数据（既有 pii-dead 环境卡工作流）。