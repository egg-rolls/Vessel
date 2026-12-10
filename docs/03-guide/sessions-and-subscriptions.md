---
title: 会话与订阅：建会话、订来源、读通知
kind: guide
audience: [user, integrator]
summary: 怎么建/续接会话，六类显式订阅源与三类隐式源的区别，以及通知为什么是「短通知＋按需取正文」。
since: 2026-12-10
triggers: [会话, session, sessions.create, 订阅, subscribe, 通知, notice, inspect, file, health, script, agent, team-log, directory, inbox, bash-job, bus, muted, prune]
---

# 会话与订阅

> **这页解决什么问题**：会话怎么开、订阅到底订了什么、通知为什么只给你一行而正文要另取。

## 一、会话

### 建会话

三个入口，能力相同（Web 控制台、终端 REPL、RPC `sessions.create`）。RPC 面的可选参数值得知道：

| 参数 | 作用 | 约束 |
|---|---|---|
| `agent_id` | 给哪个 agent 开会话 | 非人类调用者**只能给自身**建；给别人建返回 `not_found`（不泄漏存在性） |
| `from_session_id` ＋ `seed` | 从旧会话派生 | `seed`: `copy`（原样）｜`compact`（压缩后带 `keep_messages` 条） |
| `title` | 人类可读标题 | ≤120 字符；**空串/超长直接拒绝，不静默截断** |
| `mode` | `conversation`｜`both` | — |
| `projection_mode` | 上下文投射模式 | 不传＝`placeholder`（缺省）；`passthrough` 是**手动 opt-in 的逃生门** |
| `startup_prompt` | 新会话首轮就带任务 | **仅人类/owner 传输可传**；其他调用者 `forbidden`（防跨会话注入触发 run） |

### 续接与会话状态

```bash
vessel session status                 # 状态/当前 run/上下文预算(used/max/percent)/队列深度
vessel --session <id> --run "继续"    # 在指定会话里跑一轮
```

## 二、订阅：你到底订了什么

**两个入口，同一份注册表**：
- **模型侧** `subscribe` 工具——单一心智（agent 自己订）。
- **控制面** `subscription.list / mute / unmute / add / remove / prune / catalog`——给 UI 与脚本代操作。

### 六类显式源（可按条 add / remove）

| 源 | 订什么 |
|---|---|
| `file` | **具体文件**（无 glob、无目录）；权限与路径边界与 `read` 同一判定 |
| `health` | 某个节点的健康状态（翻转、版本变化、重启） |
| `script` | 一个脚本的 stdout 变化（空输出＝不通知） |
| `agent` | 另一个成员的动静（状态/presence、角色变化、run 完成） |
| `team-log` | 团队日志追加 |
| `directory` | 成员/拓扑目录条目变化 |

### 三类隐式源（**只能静音，不能真删**）

`inbox`／`bash-job`／`bus` 是固定推送源：`remove` 在它们身上的语义＝**mute（静音）**，隐式账本条目**永不真删**；要彻底清掉死目标用 `prune`（dead-only 一键清）。

### 自动订阅（你可能没订，但它订了）

- **`edit` / `write` 之后**：自动订阅被改的文件（改完再被别人动，你会知道）。
- **`read` 行级引用之后**：对读过的行区间做行级订阅。
- 来源优先级：`manual` > `edit` > `read`——手动订的不会被自动的盖掉。

## 三、通知为什么只有一行

- 每轮 LLM 之前发的是**短通知**（"有变化"，不是全文）。
- 有 `read` 行区间引用的条目，通知可带**行级 diff 明细**；其余正文**只在显式 `inspect` 时**返回。
- `inspect` **成功才推进** `seen_rev`；失败/超限不推进——所以「没看到正文」不会让变更被吞掉。
- 工具不写日志、不把正文塞进 trace；正文随工具结果进上下文。

这样设计的目的很直接：**订阅不该悄悄把你的上下文预算吃掉**。

## 四、归属纪律（多人/多节点场景会踩）

- agent 面**只能操作自己的订阅**；人类/owner 传输可以代操作（含经平台代理的浏览器人类）。
- in-process 桥面、匿名、team/control 作用域一律**拒**——防止「替别人静音」这类隐蔽破坏。
- 单条 add/remove 只收**显式源**；隐式源的增删走 mute/unmute。

## 不要误判

- 「订阅了文件，通知里没有 diff」→ 只有**有 `read` 行区间引用**的条目才带行级明细；其余要 `inspect`。
- 「`remove` 了还在通知」→ 那是隐式源，`remove` 只等于静音；要看账本状态用 `subscription.list`。
- 「订阅太多，上下文被撑满」→ 先 `prune` 死目标，再 `mute` 隐式源。
- 「非人类调用建会话报 `forbidden`」→ `startup_prompt` 只给人类/owner 传输。

## 出处

- 订阅工具：`plugins/context/doc-subscription/src/tool.ts:1-14`（短通知、行级 diff、`inspect` 才取正文、`seen_rev` 只在成功推进、origin 梯 `manual > edit > read`）
- 控制面与源分类：`packages/serve/src/gateway/methods/subscription.ts:1-22`（显式源六类／隐式源三类、`remove`＝静音、`prune` dead-only、`add/remove` 只收显式源）
- 归属判定：同文件 `:24-60`（owner 传输／人类／agent 面／其余拒）
- 建会话：`packages/serve/src/gateway/methods/sessions.ts:2550-2600`（参数与约束）、`:2597-2620`（非人类调用者的 `startup_prompt` 禁令与归属）
- 会话只读面：`vessel session status`（见 `docs/architecture/cli-catalog.md`）
