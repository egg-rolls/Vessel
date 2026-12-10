---
title: gateway.restart 与 gateway.shutdown：受理不等于完成
kind: api
audience: [integrator]
summary: 两个方法的成功回执都只表示「已受理」——重启是预约式、停机要读 settle 与 blockers，别拿 ok 当已完成。
since: 2026-12-10
triggers: [gateway.restart, gateway.shutdown, session_id, accepted, wait_timeout_ms, at, boundary, run-end, drain_mode, settle, blockers, stopping, intent, 受理, 回执语义]
---

# `gateway.restart` ／ `gateway.shutdown`

> **这页解决什么问题**：这两个方法的回执**天生**是「已受理」——搞不清这点，就会把 `accepted: true` 当成「已经重启完了」。

## `gateway.restart`

### 参数

| 参数 | 必填 | 说明 |
|---|---|---|
| `session_id` | ✅ | 从哪个会话发起（受理方据此把 `startup_prompt` 投回该会话的下一具身体） |
| `run_id` | — | 指定某个 run（不给则按当前会话判定） |
| `prompt` | — | 交接提示词。**省略 = 纯自动续段**；给了就不能是空串（歧义拒绝） |
| `wait_timeout_ms` | — | 等待窗口（正整数毫秒） |
| `at` | — | 断点轴：`boundary`（缺省，当前工具批/LLM 请求结束后）｜`run-end`（等整 run 自然结束） |

权限：`write`。装配未注入重启能力时返回 `not_supported`。

### 返回

```json
{ "accepted": true, "session_id": "...", "run_id": "...", "orchestrator_pid": 12345,
  "wait_timeout_ms": 600000, "at": "boundary" }
```

### 回执语义

- **`accepted: true` 只表示预约已被受理**，进程还没动。方向是**重启等 run，不是 run 等重启**：发起方在自己的 run 里预约，然后正常收尾；run 自然结束后才由编排者停机→重启→把 `prompt` 作为新身体第一轮输入投递。
- `orchestrator_pid` 是**将执行停机/启动的那个进程**的 pid——用它做「谁在办这件事」的核对，而不是拿它当「重启已开始」的标志。
- 失败面是同步的：非法参数当场报错；能拿到 `accepted: true` 说明预约已落库（含重启审计记录）。
- 验收要靠**外部观测**：目标端口重新 LISTENING、`/health` 通过、`platform.pid` 的 `started_at` 变新。

## `gateway.shutdown`

### 参数

| 参数 | 必填 | 说明 |
|---|---|---|
| `drain_mode` | — | `safepoint`｜`run-end`；缺省用进程配置的 `node.drain.mode` |
| `intent` | — | `stop`（缺省）｜`restart`（受理点会发一条重启通知） |

权限：`admin`。

### 返回

```json
{ "stopping": true, "settle": "idle|settled|paused|blocked", "mode": "safepoint|run-end",
  "blockers": [ { "run_id": "...", "session_id": "...", "in_flight_tools": ["bash"],
                  "iteration": 7, "reason": "..." } ] }
```

### 回执语义

- **`stopping: true` 是「受理停机」，不是「已经停了」**。
- 真正的判据是 `settle`：
  | `settle` | 含义 | 你要做什么 |
  |---|---|---|
  | `idle` | 本来就没活 | 直接停 |
  | `settled` | 已等到静止 | 直接停 |
  | `paused` | 在安全点暂停（`safepoint` 模式，可自动续段） | 记录断点，后续续段 |
  | `blocked` | 有 run 卡住 | **读 `blockers[]`**：哪个 run、哪个会话、哪个工具在飞、第几轮、原因 |
- `blockers` 非空时**不要**假设「再等等就好了」——它给出的是**当前**卡点，需要人看（可能是等审批、可能是工具长跑）。

## Limitations

**① 表现**：两个方法都返回了成功形状，但服务仍在跑、或旧进程仍在服务端口。

**② 触发条件**：
- 重启侧：预约已受理但 run 迟迟不结束（`boundary`/`run-end` 都是等 run，`wait_timeout_ms` 只是等待窗口，不是强杀阈值）。
- 停机侧：`settle: blocked` 或 drain 期间旧子进程未退出（`terminateChild force=false` 的「绝不自动强杀」红线）→ 新进程可能 bind 失败并**静默继续**（见 [`05-troubleshooting/stop-restart-port-in-use.md`](../05-troubleshooting/stop-restart-port-in-use.md)）。

**③ 规避三步**：
1. **以外部观测验收**，不看回执：端口 LISTENING、`/health` 通过、`platform.pid` 的 `started_at` 变新、旧 pid 已消失；
2. 重启前给 `prompt`（交接信息），否则新身体只会拿到自动续段，缺上下文；
3. 停机遇到 `blocked` 就照 `blockers[]` 逐条处理；**不要用「再关一次」掩盖**——强杀属红线，需人工按可用性策略处理。

## 出处

- `gateway.restart`：`packages/serve/src/gateway/methods/admin.ts:483-560`（params/result schema、`accepted`／`orchestrator_pid`、`prompt` 空串拒绝、受理即落重启审计）
- `gateway.shutdown`：同文件 `:283-345`（`drain_mode`／`intent`、`stopping`／`settle`／`blockers[]`）
- 停机与 drain 语义：[`06-architecture/runtime/stop-and-drain.md`](../06-architecture/runtime/stop-and-drain.md)
- 重启后端口仍被占：[`05-troubleshooting/stop-restart-port-in-use.md`](../05-troubleshooting/stop-restart-port-in-use.md)
