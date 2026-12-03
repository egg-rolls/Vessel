---
title: 本地模型端点：兼容成本诚实指引（Ollama / LM Studio 等）
kind: current
triggers: [本地模型, local model, ollama, lm studio, openai-compatible, 本地端点, 不完全兼容, tool_calls, usage 缺失, 冷启动, 硬件门槛, 显存, 首聊, localhost:11434]
paths: [packages/config/src/defaults.ts, packages/core/src/provider/stream-accumulator.ts, packages/core/src/provider/providers.ts, packages/core/src/provider/usage.ts, plugins/provider/openai/src/index.ts]
---

# 本地模型端点：兼容成本诚实指引

**诚实前提：本地端点（Ollama / LM Studio 等 OpenAI-compatible 服务）＝不完全兼容，不是全兼容。**
Vessel 复用 model-registry 的 OpenAI-compatible 接缝接本地端点（零新实体），但兼容的真实成本
前置说清：**不承诺「一键本地」**。协议矩阵见 [model-compatibility](../architecture/model-compatibility.md)；
models 块 YAML 形状/校验见 [config-models](../operations/config-models.md)。

## 现态与接法

- ollama 品牌工厂名保留注册（legacy 兼容，默认端点 `http://localhost:11434/v1`，
  defaults.ts:53），已退出注册表 UI；**推荐表达 = 凭证 baseURL + `openai-compatible`**。
- model 必须显式配置（本地 provider 无 config 默认 model，validator fail-fast，validator.ts:458-464）。

```yaml
models:
  credentials:
    local: { base_url: "http://localhost:11434/v1" }   # 必填；本地无 key 可不设 api_key_env
  entries:
    my-local: { provider: openai-compatible, credential: local, name: qwen2.5:7b }
  default: my-local
```

接完先跑连通性测试（模型管理页 test：openai-compatible 协议列模型），再实测首聊。

## 六个坑（实测前置预期）

1. **兼容端点不完全兼容**：各家 OpenAI-compatible 实现存在字段/语义偏离，「兼容」是传输层
   等价承诺，不是行为全等价保证。
2. **流式字段各家拆法不同**：SSE chunk 结构有差异；core StreamAccumulator 按 OpenAI/Anthropic
   形状解析（stream-accumulator.ts），本地端点偏离形状需实测（文本增量/finish 语义）。
3. **tool_calls 增量拼装**：工具调用按 index 累积 arguments 片段再 finalize
   （stream-accumulator.ts）；本地模型 function calling 碎片化/格式偏离可能致**工具调用核心功能破**
   ——这是本地端点最大的功能风险，首聊务必带工具实测。
4. **usage 缺失**：端点不回 usage 时计量为 undefined（providers.ts:572），预算/用量面随之
   诚实降级，**不静默假计**；缓存字段不支持时缺省 undefined 不是 0（usage.ts 不变式）。
5. **冷启动**：本地模型加载有时延（首次请求尤甚），首聊体验预期要管理；超时配置
   （provider.timeout_ms）按需放宽。
6. **硬件门槛如实告知**：粗略口径——7B 量化模型一般需 8GB 级内存/显存，更大模型按规模上浮；
   纯 CPU 推理可行但时延显著更高。按自己的硬件选模型规模，不承诺「一键本地」。

## 边界与预期

- 本地首聊体验显著低于云模型、或 tool_calls/usage 缺陷致核心功能破且实测不可解时，本地面
  收缩为**文档指引**而非产品入口（诚实降级，不做假兼容）。
- 本文档不触 onboarding 代码；安装/首启流程见 [quickstart](quickstart.md)。
- 不宣称任何第三方兼容榜单实证（候证据侧）；UA `Vessel/<ver>` 是现态事实，与榜单「在列」两事。