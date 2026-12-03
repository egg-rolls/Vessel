# plugins/provider — 模型协议插件族

> 三包：**openai**（`@vessel-agent/provider-openai`，OpenAI 兼容协议工厂）、
> **anthropic**（`@vessel-agent/provider-anthropic`，Anthropic Messages 薄工厂）、
> **model-registry**（`@vessel-agent/model-registry`，模型/凭证注册表管理）。
> 协议兼容矩阵与口径见 [model-compatibility](../../docs/architecture/model-compatibility.md)；
> 作者口径见 [插件作者指南](../../docs/plugins/authoring-guide.md)。

## 用途

| 插件 | 形态 | 解决什么 | 注册面 |
|---|---|---|---|
| openai | in-process 能力插件 | 注册全部 OpenAI 兼容 provider（规范协议 openai/openai-compatible/gemini + 品牌别名 google/mistral/ollama/cohere），仅 baseUrl/默认 model 不同 | registerProvider ×7 |
| anthropic | in-process 能力插件 | 薄工厂实例化核心 AnthropicProvider（/v1/messages） | registerProvider（anthropic） |
| model-registry | in-process capabilityManifest + embed UI | 模型面/凭证面注册表管理 + 加密凭证库 + 连通性测试 | RPC `plugin.model-registry.*`（8 方法）+ pages（credentials/models） |

wire 零 SDK：传输在 core `provider/providers.ts` 手写 fetch+SSE（StreamAccumulator），
插件只做工厂装配（retry/timeout 包装 + 实例能力挂载）。

## 安装

- openai / anthropic：专用装配（provider category 被默认装载集排除），随 bootstrap 按配置注册。
- model-registry：`vessel` 清单无 entry ⇒ in-process capabilityManifest，装配层经
  registerInProcessPlugin 登记 RPC（canonical `plugin.model-registry.<name>`，同一 DTO 校验）；
  `activationEvents: ["onPage:credentials", "onPage:models"]`；ui embed + iframe 回退。
- 外部安装默认不可信须信任确认（ADR-099 决策 5）。

## 配置

- **openai / anthropic**（ProviderPluginOptions.config 透传，E1）：`base_url` / `model` / `api_key` /
  `temperature` / `max_tokens` / `top_p` / `prompt_cache` / `timeout_ms` / 重试选项；
  snake_case/camelCase 双收。缺省兜底：openai 系按 PROVIDERS 表（src/index.ts:25-45），
  anthropic 按 DEFAULT_BASE_URL/DEFAULT_MODEL（:17/:20，仅配置未给时）。
  **注册模型端点恒来自凭证 baseUrl（必填）**；工厂默认端点仅供 legacy 合成/迁移物化/test 兜底。
- **model-registry**：管理 API 写 `config.yaml` models 块 + `credentials.json`（形状/校验见
  [operations/config-models](../../docs/operations/config-models.md)）；热应用由 config-watch +
  applier 完成（「已保存，下一具 body/run 生效」）。

## 权限

- 明文纪律：credential value 只在 credential_set 写入瞬间存在；RPC 结果永不回显；
  密钥经 env 间接来源（api_key_env）或加密库。
- 不改写权限判定/协议语义（ADR-099 决策 5）；provider ports 零 SDK 边界（历史内置合法）。

## 示例

```yaml
models:
  credentials:
    local-ollama: { base_url: "http://localhost:11434/v1", api_key_env: OLLAMA_KEY }
  entries:
    llama3-local: { provider: openai-compatible, credential: local-ollama, name: llama3 }
```

RPC：`plugin.model-registry.list` / `credential_set` / `test`（连通性测试：openai 兼容列模型，
anthropic 发 max_tokens=1 最小 chat）。本地端点兼容成本见 [user/local-models](../../docs/user/local-models.md)。

## 生命周期

- install 注册 provider/RPC fail-fast（ADR-065 作用域回滚）；工厂无自持长驻资源。
- model-registry 写路径只落盘，热应用经 config-watch；unregisterProvider 支持整体摘建。
- 安装 ≠ 激活；禁用/卸载对称清理（ADR-099 决策 7）。