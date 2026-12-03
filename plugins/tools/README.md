# plugins/tools — 工具插件族

> 五包：**basic-tools**（基础五工具）、**engine-client**（tools-engine 接入层）、
> **file-refs**（文件引用 UX）、**recall**（压缩历史读回）、**web-tools**（web_search/web_fetch）。
> 作者口径见 [插件作者指南](../../docs/plugins/authoring-guide.md)；工具契约见
> [architecture/tools](../../docs/architecture/tools.md)。

## 用途

| 插件 | 包名 | 解决什么 | 注册面 |
|---|---|---|---|
| basic-tools | `@vessel-agent/basic-tools` | 唯一基础工具包：bash / read / edit / write / grep（五个互不可替代） | registerTool ×5 |
| engine-client | `@vessel-agent/engine-client` | PluginHost 接入层「协议转译/同步上报」（P2 契约 §0.3）：转发 handler 工厂 + 信封协议 + 注册表同步 + pending 关联表；池 PoolTransport（TCP loopback） | 工具转发注册（与 mcp-client 同形，ADR-039；core 零改动） |
| file-refs | `@vessel-agent/file-refs` | 文件引用 UX：拖拽/截图粘贴自动暂存插卡、vessel-ref 链接卡片（可开关/可删除剥离 A7/A9） | side ui：web embed composer 接缝（refs/drop/link 槽）；node 侧空安装面（供发现/开关/删除） |
| recall | `@vessel-agent/recall` | 把被压缩掉的历史按索引读回来（seq 区间 + 摘要指纹；压缩不再不可逆丢信息） | registerTool（`recall`） |
| web-tools | `@vessel-agent/web-tools` | web_search（DeepSeek tools API）+ web_fetch（缺省 local SSRF 守卫；deepseek 显式后端） | registerTool ×2 |

## 安装

- basic-tools / recall / web-tools：默认集装上即加载；`plugins:` 覆盖层配置/关停。
- engine-client：tools-engine 装配专用（host/worker 共享模块单实现）。
- file-refs：`vessel` 清单 side ui，ui embed；暂存上传/预览是宿主 attachments 域通用能力
  （attachments.stage/preview），不在本插件注册 RPC；`[refs]` 尾注 hook 留在宿主（数据链路红线）。
- 外部安装默认不可信须信任确认（ADR-099 决策 5）。

## 配置

- **basic-tools**：`allowed_roots`（越界降级 ask）/ `deny_paths`（bash 命令文本匹配内置 denylist +
  配置，命中即拒）；read/edit/write 共用同一 boundary（`..`/符号链接按真实路径判定）。
  工具权限：bash/edit/write = ask，read/grep = allow。
- **recall**（RecallConfig，src/config.ts）：`enabled` / `sessionsDir`。
- **web-tools**（contributes.settings + WebFetchConfig）：`backend`（local 缺省免费可离线 /
  deepseek 服务端抓取花钱+内容出网）/ `base_url`（缺省 https://api.deepseek.com）/ `key_env`
  （缺省 DEEPSEEK_API_KEY，只写变量名绝不写 key）/ `search_key_env`；fetch 侧 `max_chars` /
  `timeout_ms` / `respect_robots` / `domain_allowlist` / `domain_denylist` / `allow_private_networks` 等
  （SSRF/robots/抽取原样，缺省行为一个字不改）。
- **file-refs / engine-client**：无插件级 config 面（宿主域能力/装配注入）。

## 权限

- 路径边界单源（basic-tools boundary，media 等复用）；工具出口闸在核心（插件工具返回值同样受限）。
- web_fetch local 后端 SSRF 守卫（私网/loopback/云元数据拒，逐跳转重核）+ robots 尊重。
- 不改写权限判定/协议语义（ADR-099 决策 5）。

## 示例

```yaml
plugins:
  - name: basic-tools
    config: { allowed_roots: ["~/work"], deny_paths: ["~/.ssh"] }
  - name: web-tools
    config: { backend: local }
```

工具调用：`recall { compaction_id: 1, query: "..." }`；`web_fetch { url: "https://..." }`；
file-refs：拖文件进输入框 → 自动暂存 + 引用卡片（宿主 attachments.stage）。

## 生命周期

- install 注册工具 fail-fast（ADR-065 作用域回滚）；热应用经 unregisterTool 整体摘建；
  config 热应用重新 install，代码改动需重启。
- file-refs node 侧空安装面零副作用；embed 模块 dispose 在热更新切换前调用。
- 安装 ≠ 激活；禁用/卸载对称清理（ADR-099 决策 7）。