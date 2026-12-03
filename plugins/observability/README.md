# plugins/observability — 观测插件族

> 两包：**hook-logging**（`@vessel-agent/hook-logging`，运行日志 hook）与
> **usage**（`@vessel-agent/plugin-usage`，用量/日志/模型排行榜）。
> 作者口径见 [插件作者指南](../../docs/plugins/authoring-guide.md)。

## 用途

| 插件 | 形态 | 解决什么 | 注册面 |
|---|---|---|---|
| hook-logging | in-process 能力插件 | 记录 Agent 运行操作日志（缺省 stderr，stdout 留给命令结果）；不记录 payload/完整 ctx | registerHook（全阶段日志） |
| usage | 体验插件（child）+ embed UI | 用量汇总 / 请求日志 / 模型排行榜（历史从落盘日志读） | 子进程 RPC `plugin.usage.*`（summary/logs/leaderboard）+ pages（usage/logs） |

## 安装

- hook-logging：默认集装上即加载；`plugins:` 覆盖层配置/关停。
- usage：`vessel` 清单 side both，entry src/index.ts，ui embed（web/embed）+ iframe 回退；
  `activationEvents: ["onPage:usage", "onPage:logs", "onCommand:summary"]`（命中才启动子进程）。
- 子进程协议（CONTRACT-0.43 §3）：plugin.hello / activate / event / rpc / deactivate / ping；
  stderr 仅诊断不解析。外部安装默认不可信须信任确认（ADR-099 决策 5）。

## 配置

- **hook-logging**（LoggingHookConfig，src/index.ts:16）：`level`（debug/info/warn/error 最小级别）/
  `timestamp` / `includeRunId` / `maxEntries`（内存保留缺省 1000，超出丢最旧）/ `formatter`（自定义格式）/
  `sink`（注入后不再写 stderr）。
- **usage**：无插件级 config 面（历史读落盘日志）；UI 经 pages 贡献。

## 权限

- hook-logging 写日志前自带密钥脱敏（LOG_REDACTION_RULES：sk-ant-/sk- 等高置信模式；
  hook 不经过 guardrail，必须自守）；不记录 payload。
- usage 子进程是隔离与生命周期边界，**不是安全沙箱**（ADR-099 决策 4）。
- 不改写权限判定/协议语义（ADR-099 决策 5）。

## 示例

```ts
import { loggingHookPlugin, createLoggingHooks } from '@vessel-agent/hook-logging';
loggingHookPlugin.install(host);            // 默认实例（缺省 stderr）
// 或自定义：createLoggingHooks({ level: 'info', sink }) 逐个 host.registerHook
```

usage：打开 Usage/Logs 页（embed 档）或 RPC `plugin.usage.summary` 取用量 DTO。

## 生命周期

- hook-logging：install 注册 hook fail-fast；hook 抛错发 hook.failed 后继续（异常隔离，不终止 run）；
  热应用经 unregisterHook 整体摘建。
- usage：体验插件可热重载；activationEvents 命中才启动；禁用/卸载对称清理
  （清路由/订阅/子进程/定时器，ADR-099 决策 7）。