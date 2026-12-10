---
title: endpoint 显示 http://127.0.0.1:0
kind: troubleshooting
audience: [operator, developer]
summary: 自报端口 0 意味着没拿到端口却照常输出——这是应当 fail-loud 的缺陷面，不是配置问题。
since: 2026-12-10
triggers: [endpoint, 端口 0, 127.0.0.1:0, fail-loud, bind, 端口未获取]
---

# endpoint 显示 `http://127.0.0.1:0`

> **这页解决什么问题**：识别「进程没拿到端口却说自己好了」这种**静默失败**，并知道怎么取证。

## 症状（原文）

```
endpoint: http://127.0.0.1:0
```

## 判据

端口 `0` ＝ 监听未成功/未确定，但进程仍把状态写成 running 并打印 endpoint。**正确行为是 fail-loud**（报错退出或明确降级），当前会静默。

只读核对：

```bash
cmd.exe /c netstat -ano | tr -d '\r' | grep LISTENING | grep -E ':8642|:8643|:8644'
```

- 端口**有** LISTENING 且 pid 对得上 ⇒ 显示值不可信（显示层问题）。
- 端口**无** LISTENING 而状态说 running ⇒ **缺陷面**（按 R-33 类报）。

## 处置

1. 记录：`netstat` 读数 + `platform.pid` 的 `pid/port/started_at`。
2. 报**缺陷**（不是重启了事）：症状、触发条件、是否伴随 `port_in_use`。
3. 临时恢复：按 [stop-restart-port-in-use](stop-restart-port-in-use.md) 的处置链处理。

## 不要误判

别用「重启一次就好了」结案——端口未获取的根因还在，下次仍会复现。
