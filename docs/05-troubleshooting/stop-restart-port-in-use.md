---
title: 重启后新进程 port_in_use、旧进程不死
kind: troubleshooting
audience: [operator]
summary: drain 守「绝不自动强杀」导致旧进程可能不死，新进程 bind 重试 3/3 后当前会静默继续——必须人工核两个 pid。
since: 2026-12-10
triggers: [port_in_use, 重启失败, drain.skipped, terminateChild, force=false, 旧进程不死, bind retry]
---

# 重启后 `port_in_use`、旧进程不死

> **这页解决什么问题**：解释「命令说重启了、实际旧进程还在服务」的链路，并给出**必查两项**。

## 症状

- 重启命令返回后，`netstat` 显示端口仍被**旧 pid** 占用；
- 新进程日志出现 `port_in_use` 并重试（3/3 后仍失败）；
- 但命令**没有报错**。

## 判据（链路）

```
node.drain.skipped reason=blocked
   → terminateChild force=false          ← 守「绝不自动强杀」红线
   → 旧进程可能不死
   → 新进程 bind 失败 port_in_use
   → retry 3/3
   → 既不强杀、也不上报，静默继续        ← 当前缺陷（R-33／T-stop 在修）
```

## 处置

1. **必查两项**：旧 pid 是否还活着 + 端口属主是谁（不要只看命令退出码）：
   ```bash
   cmd.exe /c netstat -ano | tr -d '\r' | grep LISTENING | grep :8644
   cmd.exe /c tasklist | tr -d '\r' | grep -E '<旧pid>|<新pid>'
   ```
2. 确认「旧进程仍在服务」后，按**生产可用性**升级处理（不要自行 `kill -9`；强杀属红线）。
3. 记录进故障单：旧 pid、新 pid、端口属主、`drain.skipped` 原文。

## 不要误判

- 别把「命令成功」当「重启成功」——本条正是**命令成功但没生效**的典型。
- 别反复重启掩盖：每轮都会留下更旧的进程。

## 出处

`src/node/node-drain.ts`（drain 与 safepoint／硬预算 120s 卡点语义）＋ `terminateChild force=false` 调用点；对应缺陷 R-33／T-stop。
