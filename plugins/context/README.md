# plugins/context — 上下文增强插件族

> 三个 in-process 能力插件：**doc-subscription**（显式文档/健康订阅 + 变化通知）、
> **plugin-skills**（收集技能库管理）、**thinking-intensity**（模型思考强度热配置）。
> 作者口径见 [插件作者指南](../../docs/plugins/authoring-guide.md)。

## 用途

| 插件 | 包名 | 解决什么 | 注册面 |
|---|---|---|---|
| doc-subscription | `@vessel-agent/doc-subscription` | 显式订阅文件/节点健康，变化时向会话追加通知消息（不改写 system） | registerTool（`subscribe`）+ registerHook（AfterTool 自动订阅 / BeforeLlm 通知消费） |
| plugin-skills | `@vessel-agent/plugin-skills` | 三来源技能库（project skills/ / user ~/.vessel/skills/ / library）扫描索引 + 信任门控加载 | in-process capabilityManifest（无 entry）：`skills` 工具 + RPC `plugin.skills.*` + embed UI + settings |
| thinking-intensity | `@vessel-agent/thinking-intensity` | 思考强度（effort/budget/toggle 按 provider 映射）作为热配置，改设置即生效不重启 | in-process capabilityManifest：BeforeLlm hook（requestExtras 注入）+ RPC `plugin.thinking-intensity.*` + settings |

## 安装

- 内置默认集：装上即加载；`plugins:` 覆盖层条目只覆盖自身（`enabled: false` 显式关）。
- skills / thinking-intensity 的 package.json 声明 `vessel` 清单但**无 entry** ⇒ in-process
  capabilityManifest，装配层经 registerInProcessPlugin 登记贡献面与 RPC（照 model-registry 先例）。
- skills UI 激活：`activationEvents: ["onPage:skills"]`；embed 档（web/embed）+ iframe 回退。
- 外部安装默认不可信须信任确认（ADR-099 决策 5）；config 热应用重新 install，代码改动需重启。

## 配置

- **doc-subscription**（src/config.ts）：`enabled` / `allowedRoots` / `denyPaths` / `cwd` / `stateDir`；
  检测脚本声明 `scripts[]`：`name` / `command[]` / `cwd?` / `schedule` / `output: diff|full` /
  `timeoutMs`（缺省 30000）/ `maxOutputBytes`（缺省 65536）/ `scope`（专词注册制，allowlist fail-closed）。
- **plugin-skills**：技能是数据（markdown），插件永不执行技能内容；文件是真相源，索引只是派生缓存。
  信任门控：untrusted / changed 内容加载前须用户确认。**独立包安装/版本/更新实施未预建**（候用户终裁 + 证据门）。
- **thinking-intensity**（contributes.settings）：`enabled`（缺省 true）/ `default_level`
  （auto/off/low/medium/high，缺省 auto = 不注入零回归）；settings 存模块级 live holder，
  BeforeLlm 每轮读 holder ⇒ 热生效；install 无副作用（不建 watcher / 不发 I/O）。

## 权限

- doc-subscription 路径边界复用 basic-tools 语义（allowedRoots/denyPaths）；订阅状态按 session 存 stateDir。
- skills 信任门控是产品面：未信任/已变更技能加载须确认；不写 harness 层扫描/解析/注入通道。
- 三件均不改写权限判定/协议语义（ADR-099 决策 5）；core 只 import type，不新增 core 接口/事件/第二注册表。

## 示例

```yaml
plugins:
  - name: doc-subscription
    config:
      scripts:
        - name: git-head
          command: ["git", "rev-parse", "HEAD"]
          schedule: { interval_ms: 60000 }
          output: diff
          scope: git
```

工具面：`subscribe`（add/remove/list/inspect，source: file/health/script/agent/directory）；
`skills`（list/search/load）；思考强度经设置页或 RPC 热调。

## 生命周期

- install 注册工具/hook/RPC，fail-fast（ADR-065 作用域回滚）；BeforeLlm/AfterTool hook 异常隔离
  （hook.failed 后继续，不终止 run）。
- thinking-intensity 的 live holder 跨 PluginLoader 实例共享（ESM 按 URL 缓存），热应用旁路
  re-install 只刷新 holder，无泄漏。
- 安装 ≠ 激活；禁用/卸载对称清理（ADR-099 决策 7）。