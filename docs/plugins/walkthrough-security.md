---
title: 示例插件 walkthrough：security 三件（治理卖点即示例）
kind: current
triggers: [walkthrough, 示例插件, guardrail-pii, redact-secrets, tool-policy, registerGuardrail, registerReadSideMasker, registerTool, pii_reveal, vault, 脱敏, 工具策略, config 透传, E1]
paths: [plugins/security/guardrail-pii/src/index.ts, plugins/security/redact-secrets/src/index.ts, plugins/security/tool-policy/src/index.ts, plugins/security/redact-secrets/src/config-write-guard.ts]
---

# 示例插件 walkthrough：security 三件

> 能力插件如何挂上 PluginHost：从 package.json → config 解析 → factory → install 注册 → 默认实例导出。
> 三件覆盖 registerGuardrail / registerReadSideMasker / registerTool 三类注册面 + 多阶段守卫 + vault 治理。
> 作者口径见 [authoring-guide](authoring-guide.md)；各件配置全表见 [plugins/security/README](../../plugins/security/README.md)。

## 0. 共同模式（三件一致）

1. **package.json**：`@vessel-agent/<name>`，`main: src/index.ts`，dep `@vessel-agent/core: workspace:*`；
   无 `vessel` 清单 ⇒ in-process 能力插件，按「默认集 + `plugins:` 覆盖层」装载。
2. **src/index.ts**：`import type { Plugin, PluginHost, Guardrail } from '@vessel-agent/core'`（只许
   import type 跨包值导入走 core 公开面）；`XxxConfig` interface + `parseXxxConfig(value)`（YAML →
   已知字段，非法值跳过）；`createXxxPlugin(config?): Plugin` 返回 `{ name, version, description,
   install(host, options?) { host.registerGuardrail(...) } }`；末尾 default export 默认实例。
3. **config 透传（E1）**：`install` 内 `merged = { ...factoryConfig, ...parseXxxConfig(options?.config) }`
   ——工厂参数与 `plugins: [{ name, config }]` 覆盖合并，后者胜。

## 1. guardrail-pii（PII 检测 + 读侧脱敏 + 句柄 vault + 审批解锁）

`plugins/security/guardrail-pii/src/index.ts`：`PIIGuardrailConfig`（:42）→ `parsePiiGuardrailConfig`（:93）
→ `createPiiGuardrailPlugin`（:248）。install 四步：

- `host.registerGuardrail(new PIIGuardrail(merged))`（:258）：Output 阶段、priority 100，**只检测只报告，
  永不返回 replacement**（:206-208 不变量；写侧零改写，append-only 不被污染）。`action: 'block'` 时拒绝。
- `host.registerReadSideMasker(createPiiMasker(merged))`（:260-262）：补充脱敏器，core 在 append 侧
  幂等调用；旧宿主无此方法退化成「只报告」，不炸。
- `getPiiVault().configure(...)`（:265-273）：句柄 vault 真值唯一内存副本、不落盘；与 masker 同一开关；
  TTL 可配（`handleTtlMinutes`，缺省 core 10 分钟）。
- `host.registerTool(createPiiRevealTool({ vault }))`（:275-277）：`pii_reveal` 审批解锁工具，
  `checkPermission: 'ask'` 复用现有权限链。

## 2. redact-secrets（多阶段密钥脱敏 + 配置写面自守）

`plugins/security/redact-secrets/src/index.ts`：`parseRedactSecretsConfig`（:37）→ `createRedactSecretsPlugin`（:112）。
install 三步（规则 = 内置 `BUILTIN_RULES`（`enableBuiltin` 缺省 true）+ `extraPatterns`，缺省替换串
`***REDACTED***` :130）：

- `registerGuardrail(createRedactGuardrail(rules, GuardrailStage.ToolResult))`（:136）：工具结果脱敏。
- `registerGuardrail(createRedactGuardrail(rules, GuardrailStage.Output))`（:139）：LLM 输出脱敏。
  两阶段 priority 10（先于其他 guardrail），命中返回 replacement（不可逆字面 mask）。
- `registerGuardrail(createConfigWriteGuard(rules))`（:144）：ToolCall 阶段（config-write-guard.ts:147）
  只判 write/edit，fail-closed 拒把不可逆 mask 写回 config 腐蚀凭据；不拒 `«pii:»` 有效句柄（管道还原真值）。

## 3. tool-policy（工具允许/禁止策略）

`plugins/security/tool-policy/src/index.ts`：`ToolPolicyConfig`（:25）→ `parseToolPolicyConfig`（:57，
camelCase/snake_case 双收）→ `createToolPolicyPlugin`（:164）。install 一步：
`host.registerGuardrail(createToolPolicyGuardrail(mergedConfig))`（:176）——ToolCall 阶段、priority 50；
`mode: 'denylist'`（缺省）拦列表内工具，`'allowlist'` 拦列表外工具；`enableWildcards`（缺省 true）支持
`mcp__*` 通配（:91）；阻断返回 `allowed: false` + `blockMessage`。

## 4. 叙事小结

三件都是「config 解析 → factory → install 注册守卫 → 默认实例导出」的最小闭环：guardrail-pii 展示
**检测与脱敏分离**（写侧只报告、读侧 masker + vault 句柄化 + 人工审批解锁）；redact-secrets 展示
**多阶段守卫 + 产出方自守写面**；tool-policy 展示**单 guardrail 策略拦截**。生命周期（install fail-fast /
init / dispose）与信任边界见 [authoring-guide §5/§6](authoring-guide.md)。