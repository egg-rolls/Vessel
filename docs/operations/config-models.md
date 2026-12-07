---
title: models 块配置项与校验
kind: current
triggers: [models, 模型注册表, credentials, entries, 凭证, 别称, alias, wire, model list, model set, credential-set, models-validation, models-disk, provider 兼容, param, pricing, 模型价格]
paths: [packages/config/src/models-validation.ts, packages/config/src/models-disk.ts, packages/config/src/types.ts, packages/config/src/types/**, src/cli/commands/model.ts, src/runtime/model-registry-wiring.ts]
---

# models 块配置项与校验

> models 块的 YAML 形状 / 校验规则 / 磁盘与命令面运维手册。**机制家**（ModelRef 解析链 /
> param 优先级 / 价格合并视图 / legacy 兼容）在 [architecture/config.md](../architecture/config.md#models)；
> 一次性迁移见 [config-model-migration](config-model-migration.md)。

## YAML 形状（凭证面 + 模型面）

磁盘只有两种实体，**无密钥值**（user/project 层可叠、config-watch 热重载）：

```yaml
models:
  default: qwen4-max            # 有效默认 ref（条目键 = 唯一 vessel 侧名称），必须命中注册条目
  credentials:                  # 凭证面：认证端点（可被任意多个模型共享）
    soulkiller-gw:
      base_url: https://gw.example.com/v1   # 必填；http(s)
      api_key_env: DASHSCOPE_API_KEY        # 可选 env 间接来源；库值优先
  entries:                      # 模型面：扁平条目（键 = ref 主处理柄）
    qwen4-max:
      name: dashscope/qwen4-max # wire 名（缺省 = 条目键）
      provider: openai-compatible  # 协议适配（非品牌）；缺省 openai
      mode: chat                # wire 请求形状；缺省按 provider 推导
      credential: soulkiller-gw # 必填 ref → models.credentials
      pricing: { input_per_million: 2.0, output_per_million: 8.0 }
      param: { temperature: 0.7, max_tokens: 8192 }
      info: { display_name: Qwen4 Max, context_window: 262144 }
```

## 校验规则（`models-validation.ts`）

| 项 | 规则 |
|---|---|
| 凭证 id | `^[a-zA-Z0-9][a-zA-Z0-9-]{0,63}$`（字母/数字/连字符，大小写均可）；`legacy:` 前缀保留给合成凭证 |
| 凭证 baseUrl | 必填，http(s) URL；`api_key_env` 只写变量名 |
| 条目键 | `^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$`（wire 名可直接作键）；`legacy:` 前缀保留 |
| alias | **已退役（q-model-alias-key-merge：alias=条目键合并）**——出现即 fail-loud 拒；条目键（id）= 唯一 vessel 侧名称。用户层首载自动迁移（alias 引用 pins/default 重写为条目键 + 字段删），项目层须手动 |
| provider | 规范协议集 `openai` / `openai-compatible` / `anthropic` / `gemini`；品牌工厂名（google/mistral/ollama/cohere）保留注册供 legacy 兼容；未知 provider 解析期 fail-fast + 候选 |
| mode | 枚举 `chat \| responses \| messages`；`responses` 是保留枚举（适配器未实现，配置即拒）；anthropic 只认 `messages`，openai 家族只认 `chat`；未知 provider（自定义插件工厂）只认枚举 |
| credential | 必须命中 `models.credentials`（报错列已注册 id） |
| param | `temperature` [0,2]；`maxTokens` 正整数；`topP` (0,1]；`extra` 命中 provider 保留请求体键（`RESERVED_BODY_KEYS_*`）写前拒绝 |
| info | 只展示/规划，永不进 wire 请求体；已知键（display_name/context_window/max_output_tokens/capabilities）有类型校验，未知键读容忍 |
| pricing | 四项费率非负（per 1M tokens）；同 wire 多 entry 价格不同 → warning，计量确定性取条目键序首个 |

## 磁盘与凭证值

- **凭证值**只经 `plugin.model-registry.credential_set` 写入 `<dataDir>/credentials.json`
  （AES-256-GCM 信封 v1，root-secret 派生 key）；yaml 永不存值。`credential_set` 一次写两处
  （先库值后 yaml 元数据）；`credentials_list` 回 `hasValue` / `usedBy`，值永不回显。
- **热生效**（q-credential-hot-reload）：注册链凭证轮换经信封 `updatedAt` 进实例缓存键，
  delegating wrapper 下一请求即重建用新值；legacy 链（`provider.apiKey` / 顶层 `apiKey`）
  经 wiring `getLiveConfig` 活端口每请求求值（reasoning-unify 函数端口同族），生效 key
  SHA-256 单向指纹失配即重建 ⇒ 热改凭证下一请求生效，不依赖 config scope 差分触发。
  指纹仅作进程内缓存元数据（不进键串 / 日志 / RPC / 落盘，明文纪律不变）；无端口旧
  caller（eval 等）读装配快照零回归。env 间接凭证（`api_key_env`）值在进程 env，
  改 env 须 restart（进程 env 启动冻结，非本热应用面）。
- **序列化口径**（`models-disk.ts`）：camelCase DTO → snake_case 磁盘形状，registry-store 写事务
  与一次性迁移共用；map 键（凭证 id / 条目键 / `param.extra` / info 未知键）原样保留。
  loader 反向映射（`preserveConfigMapKeys`）：`entries.<id>.info` 已知键 snake→camel，未知键原样。

## 命令面

```bash
vessel model list [--json]                          # 注册条目 + 默认 + 迁移报告消费
vessel model set <id> --entry <json>                # 写条目（校验同上）
vessel model remove <id>
vessel model set-default <ref>
vessel model credential-set <id> --base-url <url> [--value-env <ENV>]
vessel model credential-remove <id>
vessel model credentials-list
vessel model test [<entry>] [--credential <id>]     # 连通性测试
```

管理面：插件两 tab（凭证 → 模型）+ 上述 CLI（RPC 9 方法；model_set 拒 alias 键；models_list 只读拉 provider 模型列表，白名单 openai/openai-compatible/mistral/ollama，id 原样透传）；
WebUI ModelPicker 选项 = 条目键 + 跟随默认（alias 已合并入条目键；无自由文本；
存量未注册 pin 原样显示 + 标记）。

## provider 新旧键（legacy 兼容面）

新版配置只写一个 `provider:` 块（`name` / `base_url` / `api_key_env` / `model`）；legacy 键
`default_provider` / `default_model` / `providers.<name>.{apiKey,baseUrl,model}` 仅兼容。
同层并存时新版生效；只有 legacy 键时映射为 `provider:` 形状继续生效。已注册 provider 缺
`model` → 启动失败（`provider_invalid`），不回退全局默认。密钥统一走 `api_key_env` / `apiKey`，
不写 `${VAR}` 插值。**①-f 源头根治方向**（q-config-secret-source-envelope）：首启向导
保存已改注册形 + 信封（不再写 `provider.api_key` 明文）；存量明文经
`vessel config migrate-secrets` 显式迁移（provider 块整块注册形化，见
[config-secrets](config-secrets.md)「源头明文迁信封」节）；`provider.api_key` 兼容面
代码保留（休眠），手工编辑仍合法（用户层语义不变）。provider 传输层重试**没有配置键**（core 常量 `DEFAULT_PROVIDER_RETRY_POLICY`，
嵌入方经 `ExecutionUnitOptions.retry` 覆写；见 [runtime-loop](../architecture/runtime-loop.md#loop)）。