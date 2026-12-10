---
title: 第一次跑起来：起进程、建会话、看见回复
kind: guide
audience: [user]
summary: 从零到「屏幕上出现一句回复」的四步，含没有 API Key 时的 mock 路径与每步的只读自检命令。
since: 2026-12-10
triggers: [第一次, first session, 起进程, 建会话, 看见回复, VESSEL_MOCK, demo, --run, TUI, web 控制台, hub join, 无 key]
---

# 第一次跑起来

> **这页解决什么问题**：装完之后，用最短路径看到**一条回复**，并且知道每一步「怎么算成功」。

## 第 0 步：先决定试哪条形态

| | 单进程（最快） | 分离（更像生产） |
|---|---|---|
| 起法 | `vessel gateway start --daemon`（平台 8642 ＋ 同进程 node 8644） | 平台 `vessel gateway start --daemon` ＋ 独立 `vessel node start` |
| 有 Web 控制台 | 有（`http://127.0.0.1:8642`，需先 `bun run build:web`） | 有（走平台代理 `/nodes/:nodeId/**`） |
| 何时选 | 只想看到回复 | 想验证多 node / hub 目录 |

自检：`vessel status` 有输出、`vessel ps` 见 `running`，即为起成功。

## 第 1 步：看见回复（三种观察面，任选）

### A. Web 控制台（有 `apps/web/dist` 时）

```
http://127.0.0.1:8642
```

**回环 + 无 token ＝ admin（anonymous）**，所以本机打开即可用，不需要先配 token——这是缺省设计，也意味着**别把这个端口转发出去**。

### B. 终端 REPL（交互）

```bash
vessel              # 裸跑进 Ink REPL，直进对话
```

### C. headless 单轮（脚本／CI／无 TTY）

```bash
vessel --run "hello"                  # 一轮，打印结果即退出
echo "hello" | vessel --run           # 无参＝读 stdin
vessel --session <id> --run "继续"    # 续接已有会话
```

`--run` 是**唯一** headless 入口；`--pipe` 只是它的隐藏别名。非 TTY 环境下**不会**进交互界面与首启向导。

## 第 2 步：没有 API Key 怎么办

真实模型调用需要 API Key + Base URL。**没有 Key 也能把链路走完**：

```bash
VESSEL_MOCK=1 vessel --run "hello"                    # 默认 echo：回复 Echo: hello
VESSEL_MOCK=1 VESSEL_MOCK_SCENARIO=tools vessel --run "跑个命令"
VESSEL_MOCK_SCENARIO=permissions vessel --run "…"     # 会真的弹权限确认（交互态）
VESSEL_MOCK_SCENARIO=error vessel --run "…"           # 错误路径
```

- 场景名是**冻结契约**：`echo`／`tools`／`permissions`／`error`／`multi-turn`；未知值回退 `echo` 并在 stderr 打一行警告。
- `tools` / `permissions` **只跑无害命令**（`bash echo vessel-demo-ok`），不写文件、不联网。
- `vessel demo` = 固定 mock + `tools` 的演示入口，**需要 TTY**（非 TTY 直接失败），数据目录隔离到 `<dataDir>/demo`，不读你已有的会话。

## 第 3 步（可选）：连 hub，让节点互相看得见

```bash
vessel hub join-code                 # 在 hub 侧出配对码（--ttl 60-3600 秒）
vessel hub join --code <CODE> <hub-url>   # 在 node 侧加入
vessel hub node list                 # 看目录里现在有谁
```

`join-code` 与 `join` 的校验口径：`--code` 与 `--code-env` **只能二选一**；`hub start` 的 `--tls-cert` 与 `--tls-key` 必须成对。跨节点能否被看到、peers 怎么写，见 [`04-configuration/federation-peers.md`](../04-configuration/federation-peers.md)。

## 每步的只读自检

| 你想确认 | 命令 |
|---|---|
| 装没装上 | `vessel --version` |
| 环境/凭据/端口是否就绪 | `vessel doctor` |
| 进程在不在、绑哪个端口 | `vessel status`、`vessel ps` |
| 我现在是什么状态、还剩多少上下文 | `vessel session status` |
| 这套配置到底生效了什么 | `vessel config explain <key>` |

## 不要误判

- **`vessel status` 里出现 `no-token`**：这通常**不是故障**（`gateway.pid` 写的是 node 身份）；见 [`05-troubleshooting/status-no-token.md`](../05-troubleshooting/status-no-token.md)。
- **回复只有 `Echo: …`**：说明 mock 没关或 Key 没读到，链路本身是通的。
- **`vessel demo` 报非 TTY**：它要求交互终端；CI 里改用 `VESSEL_MOCK=1 --run`。
- **换了数据目录后「会话不见了」**：`--data-dir`／`VESSEL_DATA_DIR` 换了就是另一套数据；`vessel demo` 另有自己的 `<dataDir>/demo`。

## 出处

- 入口与 REPL/headless 语义：`src/cli.ts:6-12`（`--run` 四种形态、`--pipe` 隐藏别名）、`:509,791`（demo/TTY 判定）
- mock 场景冻结契约：`src/mock/scenarios.ts`、`adr/ADR-063-mock-scenarios-and-demo.md`（默认 `MemoryLLMProvider`、场景名与 `tools` 只跑无害命令）
- 回环匿名 admin：`src/gateway/serve-auth.ts:1-17`
- hub 命令与互斥：`src/cli/command-spec/hub.ts:30-50`（`hub start` TLS 成对）、`:166-200`（`join-code --ttl`、`join --code/--code-env` 互斥）
- 端口缺省：`packages/config/src/defaults.ts:129`、`src/hub/server.ts:54`、`packages/config/src/gateway.ts:88-105`
