---
title: 已知假成功：回执说成功但没生效
kind: api
audience: [integrator, operator]
summary: 汇总「回执形状成功、实际没生效」的五个已知面，每条给表现、触发条件与规避三步。
since: 2026-12-10
triggers: [假成功, false success, 回执语义, accepted, ok, stopping, applies_to, endpoint 0, port_in_use, 静默失败, Limitations]
---

# 已知假成功（回执成功 ≠ 已生效）

> **这页解决什么问题**：写集成/脚本时，别把「形状上的成功」当「事实上的完成」——这里列出**已知**的五处，每条都能现场核对。

## 判据：先分三种「成功」

| 回执 | 真正的意思 |
|---|---|
| `ok: true` / `accepted: true` / `stopping: true` | **已受理**（请求被接住、状态已落盘） |
| `settle: settled` / `applies_to: "respawned"` / 端口 LISTENING | **已生效** |
| 命令退出码 0 | 只说明**命令本身**没出错 |

集成方的正确姿势：**用外部可观测量验收**（端口、`/health`、`*_id`、`started_at`、`changes[]`），而不是读回执里的布尔。

## 五个已知面

### ① `gateway.restart` 的 `accepted: true`

- **表现**：返回成功，进程没动，端口还是旧 pid。
- **触发条件**：`at: boundary`／`run-end` 都是「等 run 结束」；run 不结束（长工具、等审批）→ 永不到达停机点。`wait_timeout_ms` 只是等待窗口，**不是强杀阈值**。
- **规避三步**：①读 `orchestrator_pid` 确认谁在办；②以端口 + `/health` + `platform.pid.started_at` 验收；③带 `prompt` 交接，避免新身体缺上下文。

### ② `gateway.shutdown` 的 `stopping: true`

- **表现**：受理了，但服务还在；或新进程 bind 失败后**静默继续**。
- **触发条件**：`settle: blocked`（有 run 卡住）／`paused`（安全点暂停，等续段）；或旧子进程未退出——drain 守「绝不自动强杀」，`terminateChild force=false`，于是旧进程可能不死。
- **规避三步**：①读 `settle` 与 `blockers[]` 逐条处理；②必查「旧 pid 是否还活着 + 端口属主」；③不要把「再关一次」当解法（每轮会留下更旧的进程）。

### ③ `agents.update` 的 `ok: true` 但不生效

- **表现**：`changed` 里有 `model`，当前会话行为没变。
- **触发条件**：`applies_to: "next_body"`（无活体／换体失败；`system_prompt` 必定如此）。
- **规避三步**：①只认 `applies_to`；②`respawn_error` 非空时按它排错；③要立刻生效须显式换体（交接写 `startup_prompt`）。

### ④ `plugin.marketplace.set-enabled` 的 `ok: true`

- **表现**：开关写了，插件没跑起来。
- **触发条件**：开关住在 `config.yaml`、靠宿主 watcher 重载；**没有运行时 toggle**。需要换形态的插件要重启。
- **规避三步**：①核对 `plugins.list`；②用 `plugins.reload` 看 `added/removed/changed/errors` 与 `restart_required`；③`restart_required` 走重启流程。

### ⑤ `endpoint: http://127.0.0.1:0`

- **表现**：状态显示 running，却打印端口 `0`。
- **触发条件**：监听未成功/未确定，但进程照常输出状态（**应当 fail-loud** 的缺陷面）。
- **规避三步**：①`netstat` 核 LISTENING 与端口属主；②端口有监听且 pid 对得上 ⇒ 是显示层问题；③端口没监听 ⇒ 当失败处理，不要重试掩盖。

## 为什么这些不「修掉」

它们的共同点是**异步/跨进程**：受理点与生效点不是同一个执行体（编排者、宿主 watcher、子进程）。把受理点做成同步等待会引入超时与强杀，反而更危险。所以产品选择是：**回执明确表达「受理」，文档明确写出验收面**——这就是本页存在的理由。

## 相关页

- 每方法各自的四段说明：[`07-api/agents.md`](agents.md)／[`07-api/gateway.md`](gateway.md)／[`07-api/plugins.md`](plugins.md)
- 排障视角（症状→判据→处置）：[`05-troubleshooting/INDEX.md`](../05-troubleshooting/INDEX.md)
- 停机与 drain 链路：[`06-architecture/runtime/stop-and-drain.md`](../06-architecture/runtime/stop-and-drain.md)

## 出处

- `gateway.restart` / `gateway.shutdown` 的 schema：`packages/serve/src/gateway/methods/admin.ts:283-345`、`:483-560`
- `agents.update` 的 `applies_to`／`respawn_error`：`packages/serve/src/gateway/methods/agents.ts:499-516`
- `set-enabled` 的 `DECISION-045`（开关住 config.yaml、靠宿主重载）：`plugins/marketplace/marketplace/src/index.ts:234-246`
- 端口 `0` 与 drain 不宜强杀：[`05-troubleshooting/endpoint-port-zero.md`](../05-troubleshooting/endpoint-port-zero.md)、[`05-troubleshooting/stop-restart-port-in-use.md`](../05-troubleshooting/stop-restart-port-in-use.md)
