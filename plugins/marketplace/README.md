# plugins/marketplace — 插件市场插件族

> 单包：**marketplace**（`@vessel-agent/plugin-marketplace`）——从静态 GitHub registry
> 浏览、安装、更新 Vessel 插件。作者口径见 [插件作者指南](../../docs/plugins/authoring-guide.md)；
> registry 格式与发布流程见 [plugin-registry](../../docs/architecture/plugin-registry.md)。

## 用途

插件生态入口：search / detail / install / remove / update / updates / job / jobs / set-enabled /
configure（RPC 裸名，宿主补 `plugin.marketplace.` 前缀）。**体验插件（child）**：独立子进程，
换行分隔 JSON-RPC 2.0 on stdout（CONTRACT-0.43 §3；stderr 仅诊断）；UI 面 pages（nav: integrations）。

## 安装

- package.json `vessel` 清单：id marketplace，side both，entry src/index.ts，ui.dir web，
  `activationEvents: ["onPage:marketplace"]`（命中才启动子进程）。
- 子进程协议：`plugin.hello` → `{protocol: 1, ok: true}`；`plugin.activate`（settings 解析）；
  `plugin.event`（缓存按时间，无逐事件工作）；`plugin.rpc`；`plugin.deactivate` 后退出；`ping` → `pong`。
- 装来的外部插件落 `~/.vessel/plugins/`，**默认不可信**：安装时展示声明 permissions，
  未声明能力默认拒绝；显式 `plugins:` 条目 = 信任确认（ADR-099 决策 5）。

## 配置

contributes.settings：`registry_url`（必填，静态 registry index.json 的 HTTPS URL）/
`proxy`（可选 HTTP(S) 代理）。安装校验：checksum 核对（registry 发布流程见 plugin-registry 文档）。

## 权限

- 子进程是隔离与生命周期边界，**不是安全沙箱**（ADR-099 决策 4）：能力边界由宿主 API 与
  安装期授权保证。
- 外部插件 HTTP path 必须是 `/plugins/<own-id>/<段>`；route/CLI 需 `plugins[].expose` 显式授权。
- 不改写权限判定/路径边界/密钥脱敏/协议语义（ADR-099 决策 5）。

## 示例

```yaml
plugins:
  - name: marketplace
    config:
      registry_url: https://raw.githubusercontent.com/<org>/<registry>/main/index.json
```

UI：Plugins 页浏览/安装/更新；RPC 面 `plugin.marketplace.search` 等（结果直接 DTO，
不包 `{result: ...}`，CONTRACT-0.43 §3.2.1）。

## 生命周期

- 体验插件可热重载（目录/config watcher + `plugins.reload`）；activationEvents 命中才启动。
- 安装 ≠ 激活；禁用/卸载与激活对称：清路由/订阅/子进程/定时器（ADR-099 决策 7）。
- 子进程回收/重启由宿主负责；崩溃隔离不拖垮宿主。