---
adr: 112
title: 订阅唤醒（delivery: wake）：显式 opt-in、闸门顺序、inbox 复用与可撤销性
status: accepted
date: 2026-12-12
accepted_by: architect-steward（口径/ADR 固化·PM 判件）
related: [q-subscription-wake, q-dispatch-wake.spec, ADR-097, ADR-101]
tags: [subscription, wake, inbox, dispatch, budget, kanban]
---

# ADR-112 订阅唤醒（`delivery: 'wake'`）

> 输入：规格草案 `docs/dev/plans/q-dispatch-wake.spec.md` §2（14 条边界表）、卡 `q-subscription-wake.card.md`（A1–A10）。用户已授权 A＋B 一起来。本 ADR 只定语义与边界，不写实现；实现归 backend-steward，判件权 PM。

## 背景

doc-subscription 插件的五个源当前全部声明 `delivery: 'ambient'`（`plugins/context/doc-subscription/src/sources.ts:103/123/152/175/209`），并在装配期断言「必须 ambient」（`:217`；同型断言另见 `src/agent/peer-source.ts:57`、`src/runtime/bus-source.ts:56`、`src/runtime/agent-assembly.ts:81`）。`ambient` 的消费面是 before-LLM 注入（NoticePayload 随下一次请求入上下文），**零 run**。看板派单需要「有事发生 ⇒ 目标自动起一轮」，但它会消耗 model turn；把 `ambient` 语义改成唤醒会**污染所有既有订阅**——每个订阅突然都变成 turn 消耗。⇒ 必须新增显式语义。

## 决定 1（为什么不改 `ambient`）

- `SourceModule.delivery` 扩为 `'ambient' | 'wake'`；**未声明 = ambient 逐字不变**（既有订阅、既有源行为零变化）。
- `wake` 是**订阅条目级显式 opt-in**：只有显式声明 `wake` 的条目才可能唤醒；卡用 front-matter `wake: notify|wake|none` 表达「该卡命中是否可唤醒」。
- 装配期断言：**只放宽 `sources.ts:217`** 为接受 `'ambient' | 'wake'`，并加注释「仅 doc-subscription 源允许 wake」；`peer-source.ts:57`／`bus-source.ts:56`／`agent-assembly.ts:81` **保持 ambient-only、不放宽**——它们是 **notice 注入族**（总线/对等通知），不是订阅源；放宽等于让「总线/对等」也走 wake，会把「一次唤醒＝一次 turn」的预算面扩大到不可控。（PM 判件前置·2026-12-12）
- 不污染论证：ambient 入口＝上下文注入（零 run），wake 入口＝inbox 投递（起 run）。**入口不同，不得混用一个 delivery**。

## 决定 2（唤醒的权威闸门·顺序短路）

缺一不唤醒，按以下顺序短路（cheap→expensive；状态类先于事件类；复核最后）：

1. **目标态**：`idle` 可唤醒；`running`／`waiting_permission` 存**一条** pending（同 `(key,target)` 合并）；`completed`／`stale` 按 idle；`closed`／`gone` ⇒ `dropped_state` 不重试。
2. **run 结束才触发**：pending 只在「本次 run 结束且无排队的下一 run」时发一次（对齐 `wakeDelivery` 的 `model_turn: started|queued|none` 口径）。
3. **未停机**：`stop/shutdown` 期间一律不唤醒、不排队。
4. **冷却**：按 `(订阅名, 目标)` 计，默认 5 min；冷却内同键不重复唤醒，事件只更新「待发摘要」。
5. **指纹幂等**：`fingerprint = sha256(sorted(path:size:mtime))`（存在性模式＝命中路径集合）；指纹不变且冷却已过 ⇒ 允许**一次**「仍在进行」提醒；指纹变化 ⇒ 立即（仍受冷却约束）。
6. **预算**：每 agent `wake_max_per_hour`（默认 6）；超限合并为**一条 digest**（每 30 min 至多一条），记 `throttled_digest`；**多条订阅共用预算**。
7. **自唤醒抑制**：默认 `exclude_agent = 创建者`（卡 `owner` 例外）；`allow_self_wake: true` 可开。
8. **发送前复检**：真正入 inbox 前再核文件仍存在且仍命中；失配 ⇒ `dropped_gone`（防「匹配后 5 min 内被移走」的幽灵唤醒）。

顺序短路理由：状态门最便宜且最能拦住无意义 run；冷却与指纹是"同一件事不重复叫"；预算是最后上限；复检是真相校验。

## 决定 3（为什么走 inbox，不造新 UI/新 RPC）

- 复用 agent 层既有 wake 投递内核 `wakeDelivery`（`packages/agent/src/service.ts:6546-6629`）：先追加 inbox（`delivery:'wake'`，不 hold/submit/consume），`dispatchInbox` 决定能否把队头正文直投；返回 `model_turn`。消息走现有 agent/bash 消息卡片，**用户可见面零新增**。
- 消息体形状固定：`[订阅:<name>] <n> 张卡等你：<id1>, <id2>, …（最早 <age>）`。
- **一次唤醒＝一次 model turn** ⇒ 冷却与预算是把「唤醒」与「刷屏」分开的唯一手段：无冷却则目录高频变化连续起 run；无预算则单目录抖动可烧光 agent 额度。
- 不新增 RPC 方法/权限档/错误码语义；不做查询面（卡的不做清单）。

## 决定 4（停机/重启语义）

- 停机期间：不唤醒、不排队（事件丢弃；至多留 `dropped_restart` 记录）。
- 重启：清空 pending；丢弃 `wake_max_age_ms`（默认 10 min）之外的旧事件；记 `dropped_restart`；**禁止补发风暴**——重启不是补课时间。

## 决定 5（可撤销性）

- **退订即静音**：`subscribe remove`／订阅删除后不再产生任何事件。
- **条目级降级**：卡 front-matter `wake: notify|wake|none`——`wake` 允许唤醒；`notify` 只投消息不唤醒；`none` 什么也不做。按卡降级不改变其它条目。
- 任一闸门新增/收紧必须 additive：既有条目的语义不随新闸门改写。

## 与看板（A）的关系

- **事件源＝`docs/dev/kanban/tasks/*.md`（一任务一文件）**；front-matter `wake` 字段决定该卡命中是否允许唤醒；`notify` 只投消息。
- **总览面与派单面分离**：`tasks/*.md` 是派单/事件面；`board.json` 是总览面（唯一写者 ops）——**不把 `board.json` 塞进订阅系统**。
- 认领原子性（`mv` rename）与 `log.jsonl` 审计属 A 的语义（规格 §1），本 ADR 只引用不重复。

## 后果

- 新增配置面：条目级 wake 声明＋三个数值（冷却 5 min／预算 6／旧事件 10 min），全部 additive、缺省零变化。
- 测试面：规格 §2 的 14 条边界逐条可测（A10）；冷却/预算用假时钟注入（禁 sleep 实测）；证据落 `TEMP/evidence/<ts>-sub-wake/`。
- 风险：wake 起 run 消耗 turn；闸门缺一即可能刷屏——**闸门顺序与 `(订阅名,目标)` 独热键是硬约束**，实现不得跳步。

## 边界（不做）

不改 `ambient` 默认行为；不新增 RPC/UI；不改既有消息卡片；不做跨节点唤醒（v1 只本节点）；不写实现（本 ADR 仅语义）。

## 增补（2026-12-12）：装配面接线与状态探针

> 触发：B 实现代码面 PASS（`5dcb5b34`），但装配面未接线（`new WakeGate` 仅在测试、`onRunEnded` 无生产调用方、`index.ts:328` 未注入）⇒ 生产零唤醒；已开卡 `q-subscription-wake-wiring`。PM 裁 **A**（注入 `agentInbox` 端口）＋**P1**（状态探针缓存）。本节只记录协议面口径，不改 B 的语义、不改码。

1. **`agentInbox` 端口＝装配面 additive**：在 `src/plugin/plugin-config.ts` 注入，实现体**直接复用既有 `agents.send`**；只增一个内部依赖端口，**不新增 RPC 方法／权限档／错误码语义**；缺省不注入 ⇒ 既有装配**零回归**（未用 wake 的插件不认识该端口，行为逐字不变）。
2. **run 结束检测＝周期探针，不是新 HookType**：缺省 15 s、`unref`（不阻止进程退出）、只探「有 pending 的 target」。**未采纳「扩 `HookType`」的理由**：`HookType` 现有五相位（`before_llm`／`after_llm`／`before_tool`／`after_tool`／`on_error`）属**协议面契约**，新增相位＝协议面变更（需 ADR＋main），且会把 run 生命周期暴露成插件可见钩子面，超出唤醒所需；周期探针是内部实现细节，可随时收敛、可测试。
3. **状态探针＝异步源缓存快照**：`WakeProbe.stateOf` 保持**同步签名**（调用方不变），状态读走异步源的缓存快照；**退化口径：未知 ⇒ 按 busy fail-closed**（存 pending 不投递）；滞后上界＝最多一次 hook 调用／一个 tick。宁可晚一拍，不把「未知」当 idle 去唤醒。
4. **对 B 判过文件的改动面＝只读新增**：`wake.ts` 只允许新增 `pendingTargets()` 与缓存接缝（只读查询）；**闸门 1–8 的判定分支与默认值不变**（冷却 5 min／预算 6／旧事件 10 min／`(订阅名,目标)` 独热键）。对判定分支的任何修改＝新变更，需重新判件。

边界：本节不改码；A/P1 的实现归 backend-steward；协议面（HookType／RPC／权限档／错误码语义）**零变更**。