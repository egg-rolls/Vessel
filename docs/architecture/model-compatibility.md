---
title: 模型兼容矩阵（协议/provider · 从代码实核生成）
kind: current
triggers: [兼容矩阵, model compatibility, provider, protocol, openai-compatible, gemini, anthropic, ollama, mistral, cohere, google, 默认端点, 默认 model, legacy 合成, 品牌别名, 规范协议, 零 SDK, wire]
paths: [packages/config/src/defaults.ts, packages/config/src/validator.ts, plugins/provider/openai/src/index.ts, plugins/provider/anthropic/src/index.ts, packages/core/src/provider/providers.ts, plugins/provider/model-registry/web-src/types.ts, plugins/provider/model-registry/src/index.ts]
---

# 模型兼容矩阵

> 从代码实核生成（基线 main `a7a926f7`），非手写宣称；锚点可抽查。权威源：端点表
> `PROTOCOL_DEFAULT_BASE_URLS`（packages/config/src/defaults.ts:47-57）、provider-aware 默认 model
> `PROVIDER_DEFAULT_MODELS`（defaults.ts:29-35）、openai 协议工厂 `PROVIDERS` 表
> （plugins/provider/openai/src/index.ts:25-45）、anthropic 工厂（plugins/provider/anthropic/src/index.ts:17/:20/:49-52）、
> wire（packages/core/src/provider/providers.ts）。models 块 YAML 形状见
> [operations/config-models](../operations/config-models.md)；本地端点兼容成本见 [user/local-models](../user/local-models.md)。

| 协议/provider | 协议工厂插件 | 默认端点（工厂兜底） | config 默认 model | 工厂兜底 model（legacy 合成/迁移/test） | 传输 | 注册表 UI |
|---|---|---|---|---|---|---|
| openai | openai | https://api.openai.com/v1 | gpt-4 | gpt-4 | OpenAI chat/completions | 规范协议 |
| openai-compatible | openai | https://api.openai.com/v1 | gpt-4 | gpt-4 | OpenAI 等价（第三方兼容端点） | 规范协议 |
| gemini | openai | https://generativelanguage.googleapis.com/v1beta/openai | gemini-pro | gemini-pro | OpenAI 兼容别名（原生 generateContent 另批） | 规范协议 |
| anthropic | anthropic | https://api.anthropic.com | —（须显式） | claude-3-opus-20240229（:20/:53） | Anthropic Messages（/v1/messages） | 规范协议 |
| google | openai（品牌别名） | https://generativelanguage.googleapis.com/v1beta/openai | —（须显式） | gemini-pro | OpenAI 兼容 | 退 UI（legacy 兼容） |
| mistral | openai（品牌别名） | https://api.mistral.ai/v1 | —（须显式） | mistral-large-latest | OpenAI 兼容 | 退 UI（legacy 兼容） |
| ollama | openai（品牌别名） | http://localhost:11434/v1 | —（须显式） | llama3 | OpenAI 兼容（本地） | 退 UI（legacy 兼容） |
| cohere | openai（品牌别名） | https://api.cohere.ai/compatibility/v1 | —（须显式） | command-r-plus | OpenAI 兼容（/compatibility/v1，非 /v1） | 退 UI（legacy 兼容） |

「工厂兜底 model」列 = 配置未给 model 时工厂取值（openai index.ts:79 `c.model || p.model`；
anthropic :53 同形）；live legacy 配置缺 model 会被 validator 拦（见口径 4），兜底主要作用于
legacy 合成/迁移物化/test 路径。

## 兼容口径（代码实核，诚实注记）

1. **注册模型端点恒来自凭证 baseUrl（必填）**（model-registry src/index.ts:257/:273；「端点恒取凭证
   baseUrl，defaultBaseUrlFor 仅 test 兜底」:354）；工厂默认端点**仅供 legacy 合成、迁移物化与 test 兜底**
   （defaults.ts:42-46、openai index.ts:27-28 注释明示）。自定义 provider 插件协议不在端点表（wire 未知，
   `defaultBaseUrlFor` 返回 undefined，defaults.ts:60-64；连通性测试报 `unsupported_protocol`，
   model-registry src/index.ts:397-402）。
2. **规范协议集** = openai / openai-compatible / gemini（+ anthropic 独立插件）；UI 下拉口径
   `CANONICAL_PROVIDERS`（model-registry web-src/types.ts:110）。openai-compatible 与 openai
   传输等价（区别在身份与缺省语义）；gemini = generativelanguage OpenAI 兼容端点传输别名
   （openai index.ts:6-8）。
3. **品牌工厂名** google / mistral / ollama / cohere 保留注册供 legacy provider.name 与存量 pin
   兼容，**退出注册表 UI**；品牌端点改由「凭证 baseURL + openai-compatible」表达（openai index.ts:9-10）。
4. **provider-aware 默认 model**：仅 openai / openai-compatible / gemini 有 config 默认
   （defaults.ts:29-35）；其余 provider 须显式配置 model，**validator fail-fast**
   （defaults.ts:25-28；validator.ts:458-464），**不再全局回退 gpt-4**。
5. **零 SDK 边界**：provider ports 零 SDK；wire 在 core provider/providers.ts 手写 fetch+SSE
   （StreamAccumulator，OpenAI :648 / Anthropic :975 chunk 形状），**无 openai/@anthropic SDK import**。
   加新视觉模型 = 加配置 0 行代码（视觉能力挂实例，openai index.ts:94-95）。

## 诚实边界（不预宣称）

- 本矩阵**不宣称 litellm「Top agents 在列」**——该实证候证据侧（用户线上验），不自证。
  UA `Vessel/<ver>` 已 merge 为现态事实（providers.ts:501/:614/:819/:952 `vesselUserAgent`），
  与「在列」实证是两事。
- 端点/默认 model 以代码表为准；注册模型实际端点以凭证 baseUrl 为准。本地 OpenAI-compatible
  端点＝不完全兼容（非全兼容），成本与坑见 [user/local-models](../user/local-models.md)。