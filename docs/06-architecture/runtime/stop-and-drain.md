---
title: stop / restart 与 drain 语义
kind: architecture
audience: [developer, operator]
summary: 停止走 drain（safepoint 或等 run 结束），到点只回结构化卡点、绝不强杀；但「不杀」必须伴随「喊」。
since: 2026-12-10
triggers: [stop, restart, drain, drain.skipped, safepoint, 硬预算 120s, terminateChild, 绝不强杀, port_in_use]
---

# stop / restart 与 drain 语义

> **这页解决什么问题**：解释停止为什么「不一定停得掉」，以及怎样判断是「慢」还是「卡」。

## 语义

- `stop` / `restart` **＝优雅 drain**：fence → **safepoint**（缺省）或 `--wait-runs`（不限时等 run 自然结束）。
- **硬预算 120s 到点只返回结构化卡点**（`settle=blocked`）：**进程不退出、fence 保持、后台续收口**。
- **模块内不做任何强杀、到点不自动强杀**（红线）。

## 失败链（当前缺陷）

```
node.drain.skipped reason=blocked
  → terminateChild force=false
  → 旧进程可能不死
  → 新进程 bind 失败 port_in_use → retry 3/3
  → 既不强杀、也不上报，静默继续        ← R-33／T-stop 在修
```

## 判据

- 「慢」：日志持续有收口进展（run 结束、fence 内计数下降）。
- 「卡」：`settle=blocked` 后**无新事件**，且旧 pid 仍在服务 ⇒ 见排障页 [stop-restart-port-in-use](../../05-troubleshooting/stop-restart-port-in-use.md)。

## 设计原则（争议点）

**「绝不自动强杀」是对的，但「不杀」必须伴随「喊」**：否则运维只看到「命令成功」，实际旧进程仍在服务。R-33 要补的正是这条「喊」。

## 出处

`src/node/node-drain.ts`（fence／safepoint／硬预算 120s／`settle=blocked`）、`fleet/stop-command.ts`（`gateway.shutdown` 经 `/platform/rpc` 异步受理＋轮询 health）。
