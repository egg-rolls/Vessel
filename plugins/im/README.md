# plugins/im — 即时通讯渠道插件族

> 单包：**feishu**（`@vessel-agent/feishu`）——飞书 WebSocket 长连接文本 bot。
> 作者口径见 [插件作者指南](../../docs/plugins/authoring-guide.md)。

## 用途

把飞书群/单聊消息接进 Vessel：渠道自管 per-chat 成员生命周期与串行队列，成员 run 经装配层
注入的 `AgentService` 执行（执行面 admit）。工厂式插件：asm 注入 events / AgentService /
可选 cancelRun；默认导出是工厂函数，列入 `FACTORY_PLUGINS`（短名 `feishu`）。
contributed 面：无 tool/provider/guardrail/hook 注册（渠道适配，不是工具包）。

## 安装

- 工厂式插件由装配层按配置显式构造与关闭（ADR-065 决策 5）；不进默认工具面。
- 凭据经环境变量优先（src/config.ts：严格校验、app_id 掩码、agent id 净化）。
- 外部安装默认不可信须信任确认（ADR-099 决策 5）。

## 配置

`FeishuConfig`（src/config.ts）：`appId` / `appSecret`（必填，空值渠道不启动，channel.ts:101）；
环境变量优先解析。运行参数：per-chat 成员上限（`FEISHU_DEFAULT_MAX_MEMBERS`）/ 队列上限
（`FEISHU_QUEUE_LIMIT`）/ 去重窗口（`FEISHU_DEDUPE_SIZE`）——常量导出见 src/index.ts。

## 权限

- 凭据只经 env 间接来源；日志/回复文本经 `maskSecrets` 脱敏（appId/appSecret 不外泄，channel.ts:348）。
- 成员 run 经注入的 AgentService admit（渠道不自造执行面）；不改写权限判定/协议语义（ADR-099 决策 5）。

## 示例

```ts
import { createFeishuPlugin } from '@vessel-agent/feishu';
const plugin = createFeishuPlugin({ events, agentService, cancelRun });
plugin.install(host);   // 装配层注入执行面；渠道自管连接与队列
```

典型用法：配置 appId/appSecret 环境变量 → 装配层构造 → 飞书消息触发 per-chat 成员 run；
忙/超时/错误回复文案常量导出（BUSY_REPLY_TEXT / TIMEOUT_REPLY_TEXT / ERROR_REPLY_TEXT）。

## 生命周期

- 工厂插件由装配层显式关闭（幂等 dispose：断 WebSocket、清队列/定时器，ADR-065 决策 5）。
- install fail-fast；shutdown 链必须 await 释放，不得提前退出。
- 安装 ≠ 激活；禁用/卸载对称清理（ADR-099 决策 7）。