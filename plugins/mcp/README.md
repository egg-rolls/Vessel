# plugins/mcp — MCP 桥插件族

> 单包：**client**（`@vessel-agent/mcp-client`）——MCP client 插件，把外部 MCP server 的工具
> 接进 PluginHost。作者口径见 [插件作者指南](../../docs/plugins/authoring-guide.md)。

## 用途

MCP 桥：按 `mcp_servers` 配置连接外部 server（stdio / http），把对方工具注册进宿主
（`registerMcpTools` / `registerMcpResourceTools`）。工厂式插件：由装配层（asm）按配置构造，
默认导出是工厂函数，列入 `FACTORY_PLUGINS`。tools-engine P2：host/worker 共享模块单实现
（连接/命名/预检/日志清洗/注册语义）。

## 安装

- 工厂式插件由装配层显式构造与关闭（ADR-065 决策 5）；不进默认工具面，按 `mcp_servers` 配置启用。
- stdio transport 要求 `command`（存在性预检 + Windows .cmd/.bat shim 识别，config-validate.ts）；
  http transport 要求 `url`（必须 http/https）。
- 外部工具注册走 `RegisterToolOptions.external: true` 通道（core types/plugin.ts:93）：
  名字由对方决定原样透传，不合规只 warning 不阻断装配。

## 配置

`mcp_servers`（逐 server）：stdio `{ command, args?, env?, cwd? }` / http `{ url }`；
校验 fail-closed（非法配置不连接）。工具放行：默认 deny / 放行规则按**原始工具名精确匹配**
（ADR-039）；暴露名经 `exposedToolName` 命名（`mcp__` 前缀，供 tool-policy 通配治理）。

## 权限

- MCP server 是外部代码：默认 deny，放行须显式规则；日志经 `sanitizeLogText` 清洗。
- 子进程/外部进程是隔离与生命周期边界，**不是安全沙箱**（ADR-099 决策 4）。
- 不改写权限判定/路径边界/协议语义（ADR-099 决策 5）；工具出口闸在核心（插件工具返回值同样受限）。

## 示例

```yaml
mcp_servers:
  - name: fs
    command: npx
    args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp/work"]
```

装配层构造 → 连接预检 → 注册 `mcp__fs__*` 工具；治理配合 tool-policy
（`tools: ["mcp__*"]` denylist 可整族拦截）。

## 生命周期

- 工厂插件由装配层显式关闭（幂等 dispose：断连接、清子进程，ADR-065 决策 5）；
  shutdown 链必须 await 释放。
- install fail-fast（连接预检失败不半注册）；安装 ≠ 激活；禁用/卸载对称清理（ADR-099 决策 7）。