# plugins/security — 治理守卫插件族

> 三个 in-process 能力插件：**guardrail-pii**（PII 检测 + 读侧脱敏 + 句柄 vault + 审批解锁）、
> **redact-secrets**（多阶段密钥脱敏 + 配置写面自守）、**tool-policy**（工具允许/禁止策略）。
> 治理卖点即示例：逐步 walkthrough 见 [docs/plugins/walkthrough-security](../../docs/plugins/walkthrough-security.md)；
> 作者口径见 [插件作者指南](../../docs/plugins/authoring-guide.md)。

## 用途

| 插件 | 包名 | 解决什么 | 注册面 |
|---|---|---|---|
| guardrail-pii | `@vessel-agent/guardrail-pii` | PII（电话/身份证/SSN/信用卡/自定义）检测与报告；append 侧句柄化脱敏；真值只活内存、审批解锁 | registerGuardrail（Output，只报告）+ registerReadSideMasker + registerTool（`pii_reveal`）+ core vault configure |
| redact-secrets | `@vessel-agent/redact-secrets` | API Key/Token/密码等密钥自动脱敏（工具结果/LLM 输出）；拒把不可逆 mask 写回 config | registerGuardrail ×3（ToolResult / Output / ToolCall 写面自守） |
| tool-policy | `@vessel-agent/tool-policy` | 按 allowlist/denylist 拦截工具调用（支持通配） | registerGuardrail（ToolCall） |

三件均 capability backend（in-process），无 `vessel` 清单、无 UI 面。

## 安装

- **内置**（随 release，repo 源默认可信）：在默认集——装上即加载，无需写 `plugins:`。
- 配置/关停经 `plugins:` **覆盖层**条目（只覆盖本插件，不影响其它默认加载）：

```yaml
plugins:
  - name: guardrail-pii
    config: { detectEmail: true, action: report }
  - name: tool-policy
    config: { mode: denylist, tools: ["mcp__*"] }
  - name: redact-secrets
    enabled: false        # 显式关（不建议：密钥脱敏是治理底线）
```

- 外部安装（`~/.vessel/plugins/` / 项目 `.vessel/plugins/`）默认不可信，须信任确认（ADR-099 决策 5）。
- 无 activationEvents（in-process 能力插件随装配安装）；config 热应用会重新 install，代码改动需重启。

## 配置

config 经 `install(host, options?)` 的 `options.config` 透传（E1），`parseXxxConfig` 解析已知字段、
非法值跳过（fail-closed 不崩）；工厂参数与 YAML 覆盖合并，YAML 胜。

### guardrail-pii（PIIGuardrailConfig，src/index.ts:42；缺省 :148-169）

| 字段 | 类型 | 缺省 | 语义 |
|---|---|---|---|
| `enabled` | boolean | true | 总开关：关掉后检测与脱敏一起停 |
| `detectEmail` | boolean | false | 邮箱检测（用户安全政策 2026-12-01 起缺省放行；true = opt-in 回遮） |
| `detectPhone` | boolean | true | 电话（低置信形状按 core 政策放行，高置信仍遮） |
| `detectIdCard` | boolean | true | 大陆 18 位身份证（校验位判据） |
| `detectSSN` | boolean | true | 美国式 SSN（要求带分隔符） |
| `detectCreditCard` | boolean | true | 信用卡号（Luhn） |
| `customPatterns` | [{name, pattern, flags?}] | [] | 自定义正则（字符串自动补 `g`；非法正则跳过） |
| `maskingStrategy` | full/partial/hash | partial | 脱敏策略 |
| `maskOnRead` | boolean | true | append 侧脱敏开关（关掉真值原样落盘） |
| `action` | report/block | report | 命中后只报告或直接拒绝；**写侧永不返回 replacement** |
| `entropy` | boolean | false | 熵启发（句柄层专用；要求与密钥关键字同行共现，宁漏勿滥） |
| `handleTtlMinutes` | number | core 缺省 10 | 句柄 TTL（1..1440 钳制，滑动续期） |

判定规则单源在 core `pii/`（宪法 15）；本插件 `rules.ts` 只留配置开关/SSN/自定义扩展点。

### redact-secrets（RedactSecretsConfig，src/rules.ts:6）

| 字段 | 类型 | 缺省 | 语义 |
|---|---|---|---|
| `enableBuiltin` | boolean | true | 内置规则集 11 条（anthropic-api-key 先于 openai 通配；key/token/JWT/AWS/GitHub/密码/私钥/连接串） |
| `extraPatterns` | [{name, pattern, replacement?}] | [] | 额外规则；replacement 缺省 `***REDACTED***`；非法正则跳过 |

另导出 `createTraceRedactor`（trace 落盘脱敏，src/index.ts:23）。

### tool-policy（ToolPolicyConfig，src/index.ts:25；缺省 :73-78）

| 字段 | 类型 | 缺省 | 语义 |
|---|---|---|---|
| `mode` | allowlist/denylist | denylist | 白名单拦列表外 / 黑名单拦列表内 |
| `tools` | string[] | [] | 工具名列表（空黑名单 = 不拦；空白名单 = 全拦） |
| `enableWildcards` | boolean | true | `*` 通配（如 `mcp__*`）；false 按字面量 |
| `blockMessage` | string | 「此工具调用已被 tool-policy 策略拦截。」 | 阻断提示 |

camelCase / snake_case 双收（`enable_wildcards` / `block_message`）。

## 权限

- 三件不声明 fs/net/process/secrets 能力（无 manifest permissions 面）；贡献的是**治理机制本身**。
- `pii_reveal` 工具 `checkPermission: 'ask'`：解锁真值必须人工审批（复用现有 ask/permission 链）。
- 句柄 vault：真值唯一内存副本、不落盘、TTL 过期 fail-closed；`«pii:…»` 占位符经管道还原。
- 信任边界（ADR-099 决策 5）：插件不得改写权限判定/路径边界/密钥脱敏/协议事件语义/数据完整性；
  未声明能力默认拒绝。guardrail `check()` 抛错按 fail-closed（allowed:false + guardrail_error）。

## 示例

最小代码例（工厂 → install 注册）：

```ts
import { createToolPolicyPlugin } from '@vessel-agent/tool-policy';
const plugin = createToolPolicyPlugin({ mode: 'denylist', tools: ['mcp__*'] });
plugin.install(host);            // host.registerGuardrail(ToolCall 阶段, priority 50)
```

三件均 default export 默认实例（`createXxxPlugin()` 无参），现有调用方零改动。
典型用法见上方 YAML；治理演示：PII 命中 → 报告 + append 侧句柄化 → `pii_reveal` 审批解锁。

## 生命周期

- `install()` 注册守卫，fail-fast（失败由 beginPluginInstall 作用域 rollback 清半注册，ADR-065）。
- 三件均无 init/dispose（不自持长驻资源；vault 是 core 单例，configure 幂等）。
- 热应用经 unregisterGuardrail / unregisterReadSideMasker / unregisterTool 整体摘建
  （core types/plugin.ts:118-127：只摘工具面会留下「pii_reveal 进了但脱敏不生效」的危险半态）。
- 安装 ≠ 激活；禁用/卸载对称清理（ADR-099 决策 7）。