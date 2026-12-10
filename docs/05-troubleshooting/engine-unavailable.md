---
title: engine_unavailable：tool engine is not running
kind: troubleshooting
audience: [operator, user]
summary: tools-engine child 不在，但 host 原生工具与 RPC 仍可用——先走降级通道定位，别急着重启。
since: 2026-12-10
triggers: [engine_unavailable, tool engine, tools-engine child, 降级通道, 单 child]
---

# `engine_unavailable: tool engine is not running`

> **这页解决什么问题**：告诉你「工具引擎没了」不等于「节点废了」——**还有降级通道**，先把问题定位清楚。

## 症状（原文）

```
engine_unavailable: tool engine is not running
```

## 判据

`node` 的 **tools-engine child** 不在（默认单 child 模式）。查：

```bash
cmd.exe /c tasklist | tr -d '\r' | grep -iE 'bun|node'
cmd.exe /c powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { \$_.ParentProcessId -eq <node_pid> } | Select-Object ProcessId,Name"
```

## 降级通道（关键）

即便引擎不在：
- **host 原生工具**（`grep`／`read`／`bash` 等）**仍可用**；
- **RPC 面仍可用**（`capabilities.list` 等可返回）。

⇒ 排障不必等引擎恢复。

## 处置

1. 先用降级通道取证（这把「引擎不在」与「节点挂」区分开）。
2. 若为**单 child 静默死亡**（无 respawn、无事件，可能十几分钟无人察觉），见 [02 概念／单 child vs pool](../02-concepts/node-engine-pool.md)。
3. 需要可观测性 ⇒ 与运维确认是否启用 pool（`toolsEngine.mode=pool` ＋ `gateway.engine_pool.size≥2`，双开关缺省关）。

## 不要误判

- 别把 `engine_unavailable` 当「整个节点不可用」。
- 别靠「多重启几次」掩盖——单 child 模式**死了不会自己回来**。
