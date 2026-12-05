---
title: 配置模型
kind: current
triggers: [config, yaml, vessel.yaml, precedence, env, data root, gateway token, node token, secrets, 配置, 配置项, 优先级, 数据目录, 密钥, 令牌, 环境变量, tools_engine, engine_pool, 双开关, hot-apply, config-watch, models, ModelRef, backup, config-backups, 快照, 备份, attribution, 写归属, 危险变更, publishSafety, 自静默, restore, 信封, 密文, git 历史, root 轮换, config-backup, migrate-secrets, 源头明文, 注册形迁移, rootLineage, 谱系, 脱钩, root-lineage]
paths: [packages/config/src/loader.ts, packages/config/src/defaults.ts, packages/config/src/model-registry.ts, packages/config/src/env-injection.ts, packages/config/src/secrets.ts, packages/config/src/validator.ts, packages/config/src/validator/shared.ts, packages/config/src/validator/models.ts, packages/config/src/validator/serve.ts, packages/config/src/validator/auth.ts, packages/config/src/validator/hub.ts, packages/config/src/validator/tenant-keys.ts, packages/config/src/validator/settings.ts, packages/config/src/validator/unknown-keys.ts, packages/config/src/config-backup.ts, packages/config/src/config-backup-envelope.ts, packages/config/src/config-backup-git.ts, packages/config/src/root-secret.ts, packages/config/src/config-write-context.ts, packages/config/src/user-config.ts, src/config/config-attribution.ts, src/config/config-danger.ts, src/runtime/runtime-notice.ts, src/config/cli-overrides.ts, src/gateway/serve-config.ts, src/config/config-watch.ts, src/config/hot-apply-assembly.ts, src/config/hot-apply-appliers.ts, src/gateway/gateway-reload-wiring.ts, src/data/permission-store.ts, plugins/security/redact-secrets/src/config-write-guard.ts, src/cli/commands/config-command.ts, src/cli/commands/config-migrate-secrets.ts, packages/config/src/secret-migration.ts, src/data/data-paths.ts]
---

# 配置模型

<a id="config-model"></a>

## 合并模型

配置层按优先级从高到低：

| 层 | 路径 | 用途 |
|---|---|---|
| CLI / env | 命令行 flag、`VESSEL_*` / `.env` | 操作者与部署覆盖；密钥首选 |
| 项目级 | `./vessel.yaml` | 项目行为：session、context、plugins、trace；**禁止密钥** |
| 用户级 | `~/.vessel/config.yaml`（Windows `%USERPROFILE%/.vessel/`） | provider、默认模型、`data_dir` |
| 默认 | 代码 `DEFAULT_CONFIG` | 所有缺省值 |

**CLI > env > project > user > default**。例外（仅 `data_dir`，用户裁定#3）：显式 `--user-config`
（`userConfigPath` / `VESSEL_USER_CONFIG`）且用户层写了 `data_dir` 时，该键责任链为
**CLI > 显式 user config.data_dir > env > project > default**；非显式保持旧链。
`VESSEL_DATA_DIR_CLI=1` 是内部 env 契约（`--data-dir` 镜像 / supervisor 注入伴生），带标记按 CLI 层应用。
没有 tenant overlay / `tenant` 块；旧 `tenant:` / `serve.tokens[*].tenantId` / `adminToken` fail-fast 给逐项 Fix。

**init 写侧默认随 data dir（q-config-isolation-chain ②；仅写命令，读链不动）**：`vessel config init`
无显式 `--user-config` / `VESSEL_USER_CONFIG` 时，经派生单源 `resolveIsolatedConfigRoot`（data-paths；
compose fleets.json 索引路同消费，见 [gateway-lifecycle](gateway-lifecycle.md)）：若 `VESSEL_DATA_DIR`
指向缺省用户配置目录树之外
（`isWithinDir(getUserConfigDir(), dataDir)=false`，判据与 tool-output-env 同源；树外即隔离，不要求
CLI 标记伴生），默认 target = `<dataDir>/config.yaml`（隔离 init 落隔离根，绝不触生产）；否则维持
`~/.vessel/config.yaml`（生产 dataDir 在 `~/.vessel` 树内，零回归）。**读链不把 `<dataDir>/config.yaml`
加进 `loadConfig` 缺省发现链**——消费它仍须显式 `--user-config`（防第二发现面语义分叉）。
fail-loud 写守卫：target 为生产缺省且进程带隔离标记（`VESSEL_DATA_DIR_CLI=1` 且 dataDir ≠ 缺省）时
拒写报错，要求显式 `--user-config`（与 cli.ts 显式守卫同风格，拒假绿）。

所有层只在 `loadConfig()` 合并一次；CLI 层由 `ConfigLoadOptions.cliOverrides` 传入（`Partial<VesselConfig>`，
`source=cli`），`cli-overrides.ts` 只把**显式** flag 组装成该层；`resolveServeOptions(config)` 不接收 argv。
loader 把 YAML snake_case 映射成 TS camelCase（ADR-019），map 键（`mcp_servers` / `models.credentials` /
`models.entries` / `param.extra` / info 未知键）原样保留。**未知键是 error**（带编辑距离建议）；已知未消费
字段给显式 warning。`node:` 是节点监听块唯一名字（`serve:` 读到即报错要求改名，错误路径一律 `node.*`；
类型 `NodeConfig`）。运维面（位置 / 合并规则 / 写锁 / 排查）见 [operations/config-files](../operations/config-files.md)。

## 单公司数据根

`data_dir` 是全局唯一根；数据直接位于 `<dataDir>/{sessions,runs,events,inbox,agents,conversations,teams}/`、
`sessions.db`、`tenant.json`，没有 `tenants/<id>` 层。`tenant.json` 只保存内部持久单 id（缺省 `default`，
匹配 `^[a-z0-9][a-z0-9_-]{0,63}$`），不是 wire 字段；`tenants/**` 非空或残留 `.t2-migrating-*` →
fail-fast `non_root_layout`（不移动不删除）。`durable.path` 缺省 `<dataDir>/runs`。锁 / 租约 / prune 见 [operations/config-data](../operations/config-data.md)。

## 配置块总览（键语义深细节归 operations 叶子）

| 键 | 说明 |
|---|---|
| `provider.timeout_ms` | LLM 请求超时（毫秒）；`<=0` 关闭；仅插件式 provider 生效。新旧键规则见 [config-models](../operations/config-models.md) |
| `trace.*` | 缺省 true / `full` / 30 天 / 1000 runs / 1 GiB；`max_bytes: 0` = 不限；见 [TRACE](../operations/TRACE.md) |
| `session.backend` / `durable.*` / `update.*` | session `file`（默认）/ `sqlite` / `memory`；durable 默认 true，`checkpoint_every: iteration`；update 后台检查默认 true、latest/beta、自定义清单源 |
| `agent.*` | 成员配置键（含 `team_member_limit` 默认 100）见 [config-agent](../operations/config-agent.md)；`agent.cwd` 优先级：参数 > agent.cwd > 成员 cwd（Team 基础路径）> process.cwd() |
| `mcp_servers.<name>.*` | `transport`（stdio/http）、`command`/`args`/`env`、`url`/`headers`、`enabled`、`connect_timeout_ms`、`tool_timeout_ms`、`tool_prefix`、`auto_approve_tools`。**stdio 单 server 写面 = 专用 RPC `mcp.set-server`**（q-mcp-config-write-surface，write→ask 永远人批；command 解析绝对路径 + 存在性/shim 预检 + env 占位符 fail-closed 拒 + 写路承锁/S1 备份/provenance；不入通用 `config.set` 白名单） |
| `node.hostname` / `port` / `allow_remote` / `tls.*` / `allowed_origins` | Node API 监听；legacy 单监听默认 `127.0.0.1:8642`，拆分模式 Node API 用 `8644`；非回环必须 `allow_remote: true` + token 非空 + TLS cert/key 成对；allowed_origins 绝对 http(s)，禁 `*`/path/query，非回环必须 https，HTTP 与 WS 共用 |
| `node.token` / `token_env` / `tokens` | node token：`tokens` 为 token → `{ role }`；单 token 是 legacy 回退；admin 用 `{ role: admin }`。派生与解析见 [config-secrets](../operations/config-secrets.md) |
| `connect.*` / `transport.*` | `--connect` 客户端 token 优先级 CLI > env（`VESSEL_CONNECT_TOKEN`，缺失回退 `VESSEL_GATEWAY_TOKEN`）> config；transport 只剩 `in-process`，`transport.token` 已废弃（不再作 gateway token 回退，读到即警告；DECISION-020 §R1.9） |
| `gateway.*` | token / port（缺省 8642）/ supervise / proxy_nodes / remote_shutdown / web_dist / engine_pool 见 [config-gateway](../operations/config-gateway.md) 与 [config-runtime](../operations/config-runtime.md) |
| `engine_web_control.*` | M4 P1 引擎控制 web 面独立开关：`enabled` 缺省 **false**，装配缝绑 `auth.enabled`（auth 未启用 ⇒ `engine.status` 零暴露）；`status_rate_per_minute` 缺省 30（1..600，principal 哈希×method 限速）。启动期读取，翻转须重启；P1 只读 status，`engine.start\|stop\|restart` 未实现且已预登记平台 DENIED 表。见 [gateway-rpc](gateway-rpc.md) engine.status 条 |
| `evals.*` / `feishu.*` / `observability.event_history` / `metrics` | evals 默认 true / `./evals` / `~/.vessel/evals` / allow_network false；feishu 默认 false，secret 优先序 env > `app_secret_env` > `app_secret`，`agent_id` 已删（见 [FEISHU](../../plugins/im/feishu/FEISHU.md)）；event_history 缺省 1000（显式 0 = 不限）；observability 块缺省不注入 metrics，块存在时 metrics 默认 true |
| `observability.log.*` | level/modules/color/format/time；env 优先级 `VESSEL_DEBUG` > `VESSEL_LOG_LEVEL` > `VESSEL_RUN_TIMING=1`（仅 run.timing/run.llm.gap）> config；`VESSEL_LOG_JSON=1` ≡ json；见 [LOGS](../operations/LOGS.md) |
| `permission.*` / `plugins[]` | auto_approve / never_auto_approve（缺省 `['agent.close','pii_reveal','vessel.mcp.set-server']`，单源 `permission-defaults.ts`）见 [config-permission](../operations/config-permission.md)；覆盖层语义见 [agents/plugins](../agents/plugins.md) |
| `ui.*` / `mobile.*` / `env_injection` / `limits` / `termination` / `pricing` | 见 [config-ui](../operations/config-ui.md)（含 `mobile.bottom_nav` 底导 tab 列表，string 携 JSON array）/ [env-info-append-only](env-info-append-only.md#cadence) / [config-limits](../operations/config-limits.md) |
| `vision.*` / `empty_response` / `kanban` / `auto_prune` / `context.*` | 见 [config-runtime](../operations/config-runtime.md) / [config-data](../operations/config-data.md) / [config-limits](../operations/config-limits.md) |
| `models.*` | 凭证面 + 模型面（下节）；校验 / 磁盘 / CLI 见 [config-models](../operations/config-models.md) |

`VESSEL_PLUGINS` / `VESSEL_SESSION_BACKEND` / `VESSEL_MODEL` / `VESSEL_PROVIDER_API_KEY` 是 env 层覆盖。
evals / feishu / metrics / observability 全缺省时：CLI eval 不可用、不启动飞书、不注入 metrics。`vessel.yaml` 的 `tools:` 声明段已删除（连同 `ToolConfig`）。

<a id="models"></a>

## models 机制（凭证面 + 模型面）

磁盘只有两种实体（credentials 认证端点 + entries 扁平条目），**无密钥值**；YAML 形状 / 校验 /
迁移运维见 [config-models](../operations/config-models.md) / [config-model-migration](../operations/config-model-migration.md)。

- **ModelRef 解析**（`model-registry.ts:resolveModelRef`）：① 空 ref → 有效默认（`models.default` ??
  legacy 合成条目 ?? 协议默认；`VESSEL_MODEL` 赢 `models.default`）② 别称精确命中（已退役：
  alias=条目键合并后 aliases map 构造上恒空，径保留无害）③ 条目键精确命中
  ④ 显式 `legacy:<name>/<model>` ref → 严格面：按首个 `/` 切分，name 段必须命中合成凭证、model 段
  非空原样作 wire；裸 `legacy:<name>` / name 不匹配 → `ModelRefError`（不落透传）
  ⑤ 未命中且 legacyPresent → ref 原样作 wire 走 legacy 合成凭证 ⑥ 未命中且无 legacy → `ModelRefError` + 候选（无 vendor 兜底）。
- **无幻影条目**：合成凭证恒存在；合成条目只在 `legacyPresent=true` 时建——纯 default 层填充的
  `provider.model` 不是用户配置，不建条目（此时未命中 ref 走 ⑥）。
- **缺省身份 ref/wire 分离**（`DefaultModelIdentity`）：`ref` 是宿主缺省 / spawn 继承 / 热应用比较键
  （必须可重解析）；`wireModel` 只作请求体与展示。`defaultModelRefOf`：注册条目 → 条目键
  （= 唯一 vessel 侧名称，alias 已合并入条目键）；legacyPresent=true → wire 原值；false → 显式 `legacy:<name>/<wire>` 严格 ref。
- **端点定位** = `entry.provider`（协议适配器）+ `entry.credential → credentials.baseUrl`（必填，不回落协议默认）。
  规范协议集 openai / openai-compatible / anthropic / gemini；品牌工厂名保留注册供 legacy 兼容；凭证 id 大小写均可（`CREDENTIAL_ID_RE`）。
- **param 优先级链**：请求显式（EU/harness）> 会话级 thinking 注入（BeforeLlm requestExtras）>
  `entry.param` > 全局 `provider.*`；extra 经 `mergeExtraParams` 并入（RESERVED_BODY_KEYS 写前拒绝）；
  messages 零触碰（append-only）。
- **价格合并视图**（`usage-pricing.ts`）：`entry.pricing` 按 wire 名覆盖 `pricing.models` 同名键；
  同 wire 多 entry 价格不同 → 确定性取条目键序首个 + 写前 warning。
- **legacy provider.\* 兼容面**：读时折成合成凭证 `legacy:<provider.name>` + 合成条目；env 层 /
  model-follow 写入口不动。**一次性迁移**（loader 首载钩子，withConfigLock + 幂等 +
  fail-fast；触发面 = 旧 vendors/aliases 块 ∪ entries[].alias——alias=条目键合并
  q-model-alias-key-merge：alias 引用 pins/default 重写为条目键 + alias 字段删，
  迁移序在 validator 拒 alias 之前）细节见 [config-model-migration](../operations/config-model-migration.md)。
- **源头明文迁信封（①-f，q-config-secret-source-envelope）**：`vessel config migrate-secrets`
  显式 CLI（用户裁面，非首载自动）把 api_key 链明文迁 credentials.json 信封（复用
  CredentialStore 单存储 / root-secret 单信任根 / credentials 单 purpose，不造第二套密码系）；
  legacy provider 块**整块注册形化**（S-f=A：entries/credentials/default + pin 改写
  rewriteAgentPins 复用）+ 首启向导摄入同批堵（信封端口注入，注册形经 S1 writer）。
  迁移后 legacy 解析链休眠——`resolveEffectiveApiKey` 兼容面代码零改动（DECISION-020
  §R1.2 冻结面保留，errata 归 architect）；doctor / web 存在性判定读注册凭证
  （`<registered>`）。纯函数变换层 `secret-migration.ts`（值零输出）；运维细节见
  [config-secrets](../operations/config-secrets.md)「源头明文迁信封」节。

## hot-apply 机制

热应用面=node 进程限定：config-watch 只装配在 node/serve 进程；platform 进程的
gateway.* 变更须 restart/reload 生效，且 `gateway reload` 不重载 node registry
（nodes.json 变更须 gateway restart）。

- **config-watch**（`config-watch.ts`）：`fs.watch` 用户配置，写入抖动 debounce 合并；校验通过后应用，差异行按行首
  scope token 分组、每组独立一条 notice（无前缀行归 config 兜底组）。**注册面摘要行冠 `config:`**
  （`hot-apply-appliers.ts`，q-env-notice-dedup P3）：那是「配置已热应用」的审计事实，归 config
  语义；工具面变更本身（名字 + description）由 EU tools 卡专职，摘要不再冠 `tools:` 重复回答。O7 直写竞态加固：`config.set` 写盘同步 trigger 已应用一遍，同一次写入迟到的 fs.watch 事件去重，不双应用。
  **空差异如实通知**（q-config-edit-bypass）：所有 scope applier 都报空差异、但配置内容确实变了（`ui.*` / `envInjection` 非 cadence 字段等无专属差异行的键）时，装配层报 `config: hot-applied (changed: <顶层键>)`（`changedConfigKeys`，与 `diffRestartFields` 同 `stableValue` 口径），不发无内容的 `reloaded` 致「未生效 / 被旁路」误读；内容未变（回声）保留旧 `reloaded` 兜底。agent edit/write 直写 config 无独立预应用 hook——唯一热应用入口就是 config-watch，直写经正常 `fs.watch` 路径应用。
- **感知单源（L1-06）**：用户 `config.yaml` 变更感知单源 = config-watch（唯一热应用管线，O7 稳定闸 / O6 指纹去重 / S2 备份 / 危险分类 / notice）；插件发现根感知 = plugin-watch（`plugin-watch.ts` 只监听 project / user 插件根，**不再监听用户 config**，原 configPaths 选项已删）。`plugins.*` 变更由 apply 闭包在 `reloadWithSummaries`（permission/tools apply）**之后**按 `stableValue(before.plugins)` vs 活配置 diff 驱动共享 reloader（单飞合并 + trailing 保序：apply 路有效 reload 趟恒晚于 permission/tools apply，读 post-apply 活配置）；摘要行并入 notice，失败折摘要不阻断（同 scope 隔离语义）。显式 RPC（`config.set` / `plugins.reload` / `gateway.reload scope=plugins` 仍仅缓存失效）语义不变。
- **scope → applier 注入表**（`gateway-reload-wiring.ts`）：`config` / `plugins` 内建；
  `permission` / `tools` / `mcp` 由装配注入（只注册真实存在的 applier）。请求未注册 scope →
  `unknown reload scope`；单 scope 抛错不中断其余（失败写进该 scope 摘要）。applier 返回差异摘要行。
- **config scope 内的子应用器**：`applyProviderModel`（缺省身份比较 + `previewDefaultModel` 守门：解析不出 /
  ModelRefError ⇒ 变化域进 `requires_restart`，不把不可重解析的 wire 名热应用进宿主缺省）、`applyFederation` /
  `applyKanban` / `applyAutoPrune`（live resolver + reschedule）。未注入 ⇒ `requires_restart`，不假装生效。
  生效点 = 节点缺省模型：新 body / 新 EU 用新值，live 构造期只读快照（前缀不变量）。
- **live resolver**（`hot-apply-assembly.ts`）：runtime.notice hook 的 cadence / channel 每次发射
  实时求值（入参是 live 配置 getter，非注册时快照），热改 `env_injection` 即时生效。
- feature 收集器的 hotApply 双形态与 fail-closed 冲突闸见 [cli-wiring](cli-wiring.md)（ADR-107）。
  用户可见热生效面 / requires_restart 清单见 [operations/config-reload](../operations/config-reload.md)。
- **permission-store 写锁**：权限规则读写改用 config 包 `readUserConfigRoot` / `writeUserConfigRoot`，写统一包
  `withConfigLock`（与 `config.set` 同一把跨进程单写锁，读改写整体在锁内）；API async，读侧不加锁（原子 rename）。

## secret 遮蔽态写回风险与写面 fail-closed（q-config-mask-write-guard）

secret 字段读面有**两种不可逆遮蔽态**，写回时均不得落盘：

- `config.get`（本地+网络面）经 `redactConfig`（`secrets.ts`）返回 `<set>`/`<unset>` 标记；
- raw 文件读（read/bash）经 redact-secrets ToolResult guardrail 遮成字面 mask（`sk-***REDACTED***` 族）。

**写面缺口**（probe 定谳）：`provider.api_key` 不在 `SETTABLE_KEYS` 白名单，`config.set`
写不了它；仓内无 config.save 全量写 RPC。实际腐蚀写面 = **write/edit 工具直接文件写**
（L-064 同族：绕过 config.set RPC ⇒ 写归属不可追，须靠 WAL 追）。模型把读到的遮蔽态
原样写回 ⇒ 占位符落盘腐蚀 key ⇒ provider 401。

**写面 fail-closed**（修复 A）：redact-secrets additive ToolCall guardrail
（`config-write-guard.ts`）对「config 文件目标 + secret 字段（`isSensitiveKey` 单源）值命中
已知遮蔽占位符（rules.ts replacement 派生 mask 族 + `<set>`/`<unset>`）」的 write/edit
拒写；**`«pii:»` 句柄不拒**（stage 3.5 deref 还原真值属合法写）。config 文件判定复用
`getUserConfigPath()`（含 VESSEL_USER_CONFIG 覆盖）+ `.vessel/config.yaml` 形态 +
项目层 `vessel.yaml`。可逆性差异与通道细节见 [pii-redaction](pii-redaction.md)
「mask vs handle 可逆性差异」节；归因链见 docs/dev/reports/q-config-secret-mask-roundtrip-probe.md。

**RPC 结构化写面同检测单源**（q-mcp-config-write-surface）：`mcp.set-server` 收结构化
`env`（非文件文本），ToolCall guardrail 不直接适用 ⇒ RPC 写逻辑（`gateway-mcp-control.ts`）
内复用同一检测单源（`maskPlaceholders` 派生自 rules.ts replacement + `secretMarker`
`<set>`/`<unset>`）拒占位符入 env。`mcpServers.env` 全值视为 secret（`secrets.ts`
`isMcpSecretValue` 单源），故查全键（非仅 `isSensitiveKey` 名）——占位符落盘腐蚀凭据，
fail-closed 拒。审批卡显示层 env 值遮蔽（`<set>`），command/args/env key 全显供人批。

## 写前快照（config-backups，q-config-backup-protection + 3f-hardening ③-f）

通用 config 写前自动备份，单源 helper = `packages/config/src/config-backup.ts`（三 seam 共用）：

- **落点（③-f ①-b 密文信封单文件）**：`<configDir>/config-backups/config-<ISO时间戳>-<sha8>.enc.json`
  ——config 原始字节 AES-256-GCM 密文 + **meta 明文嵌入**（pid/ts/source/sha256/configPath/
  note/attribution/rootLineage，非机密 forensic 可读）。**明文 yaml 不再落盘**（T1 根治：备份目录读权
  ≠ config 明文等价面）。时间戳 `:`/`.` 换 `-`（Windows 文件名安全），字典序 = 时间序；
  sha8 = 原始字节 sha256 前 8 位。目录随 configDir 隔离（隔离舰队随各自根，不触生产）。
  原子写（tmp+rename）+ 0600。**遗留明文 .yaml 快照（③-f 前）原样保留**（L-064① 基线
  保护件），restore 仍消费、去重仍认，但绝不进 git（明文进历史 = T2 永久泄漏面）。
- **加密信封（③-f ①-a/①-c，config-backup-envelope.ts）**：node:crypto 内置 AES-256-GCM，
  零新密码依赖（age/libsodium 排除 reuse-first）；形状先例 = model-registry credentials.json
  （{iv,tag,data} base64）。**每快照随机 data key + root 派生 key 包裹**（wrappedKey）：
  key = HKDF(root, purpose `config-backup`)（TokenPurpose additive 扩员，冻结派生规则对
  既有 purpose 零影响；purpose 隔离，进程内内部用途不经 `vessel token` CLI 解析面）。
  `rootFp` = 包裹 root 单向指纹；**root 轮换旧根归档** `<dataDir>/root-secret.history`
  （JSONL 0600，rotateRootSecret 覆盖前追加，归档失败 fail-loud 不轮换）⇒ 旧快照按指纹
  选旧 root 持续可解（①-c 历史可回溯不自败）。归档只服务备份解密，**不参与 token 派生**
  （「全部一起换」语义不变）。root-secret 路径派生（helper 单源，三 seam 不传 dataDir；
  root-lineage-protection 批起单源扩展 `resolveBackupRootInfo` 返 {file,origin}，
  `resolveBackupRootFile` 兼容委托）：
  env VESSEL_DATA_DIR → 快照字节 data_dir（best-effort）→ `<configDir>/root-secret`（隔离
  布局）→ `<configDir>/data/root-secret`（生产布局）→ 生成位（ensureRootSecret 自愈）。
  GCM auth tag ⇒ 篡改/错 root 一律 fail-loud 拒解。
- **包裹根谱系保护（root-lineage-protection 批，D9 b P0 防复发；用户裁「meta 记录包裹根
  谱系+watch 校验」）**：
  - **修① meta.rootLineage additive 审计字段**（P1 裁三件最小集）：`{fp, rootFile, origin}`
    ——fp = `rootSecretFingerprint` 单源（≡信封 rootFp，零密钥值）；rootFile = 包裹根文件
    绝对路径（审计可追，meta.configPath 全路径先例同类）；origin = 五分支枚举
    `env-override|bytes-data-dir|isolated-layout|production-layout|config-dir-fallback`
    （与路径判定同一产出，宪 15.5 零第二套）。meta 明文段 JSON additive，**非信封演进**
    （GcmBox 加密格式零触，L3-03 边界不动）；旧快照无字段零回归。
  - **修② 写前单 choke point 脱钩校验**（P2/P3/P4 裁）：`resolveBackupRootInfo` env-override
    分支生效且 override dataDir 与 configDir **互不包含**（`isWithinDir` 双向，单源已提升
    `core/storage/within-dir`）⇒ 脱钩，**fail-loud 拒写**（throw
    `config_backup_root_lineage_mismatch` 携 configPath/override dataDir/「unset
    VESSEL_DATA_DIR 或用谱系一致进程备份」指引）——宁缺毋滥，不落不可解快照（假保护比
    无保护更坏）。校验在 dedup 之后（同 sha8 已有快照 dedup 先返，**dedup 语义零触**），
    覆盖全部写者（S1/S2 watch 基线+变更/S3/CLI restore 写前快照）；watch 模块纯 fs 零触
    （②-b 裁守），装配层既有 logger.error + 失败 notice 响亮传导。
  - **P3 路径规范化精化（比较前）**：Windows/WSL 双表示（`D:/` vs `/mnt/d` vs 反斜杠；
    规范化吃**原始表示**——win32 path.resolve 先行会丢 WSL 形）+ junction/symlink
    realpath 层（不存在路径上溯最近存在祖先），防同树异表示误拒；比较专用，不改选取
    返回的实际文件路径（/mnt/d 形 override 的落盘路径语义基线不变）。
  - **消费面**：restore --list 展谱系（fp/origin）+ `diagnoseBackupRootMiss` 有谱系记录时
    首行直指 origin/rootFile/fp（env-override 瞬态树丢失直告，零密钥值输出纪律）。
- **git 版本层（③-f ①-e/①-g，config-backup-git.ts，增强层）**：config-backups/ 内**新建**
  git 仓（非复用既有——外层 fleets gitignore 矛盾测量在案）；每份密文快照 `git add+commit`
  （message = source+sha8+ts+note，非机密；提交身份随命令 -c 注入不写持久 config）。
  **helper 内串行队列**（模块级 promise 链按目录串行，防并发 index.lock；S1 锁内只落密文，
  commit 入队异步不拉长锁持有）。**N=20 修剪退役，全历史保留**（密文 ≈9MB/年外推
  【待测：长期实跑回填】；git 历史不可变 vs 修剪张力消解）。跨进程 index.lock 竞争 ⇒
  降级不重试（下一份快照再试）。**降级快照历史有界缺口（OBS-2 by-design，architect 裁条件项成文）**：
  E 形降级落盘的密文快照永留 git 历史外（不重试设计，下一份再试只覆盖新份）；密文在盘
  restore 仍可消费，该份 git 历史缺口为有界诚实边界，非保护核心失效（密文落盘保护核心
  fail-loud 拒写另层，勿混）。
- **三 seam**：S1 writer 主层 = `writeUserConfigRoot` 锁内读旧字节→快照→写新（覆盖全部 RPC 写
  调用点）；S2 watch 兜底层 = `startConfigWatch` 启动基线快照 + 每趟 apply 成功/回声消费推进
  lastRaw 前落**内存前版**（watcher 读到已是写后字节，护外部直写）；S3 = `config init --force`
  覆盖既有文件前快照（新建无旧可备）。**③-f 三 seam 消费点零改动**（helper 单源红利）。
- **两层失败语义（③-f ①-d architect 裁，勿混）**：
  - **密文落盘 = 保护核心**：失败 **fail-loud 拒写**（抛 `config_backup_failed`，S1 拒写 /
    S3 exit 1；S2 侧外部写已发生无从拒写，等价口径 = logger.error + 失败 notice）。
  - **git commit = 增强层**：失败（git 缺席 ENOENT / 仓库损坏 / index.lock 竞争 / 超时）⇒
    **E 形降级**（密文快照已在盘，无 git 历史）+ 降级广播（装配层 sink → noticeBus.publish
    scope=config ok:false + logger.error，cli.ts 单点注册；一次性 CLI 进程缺省 stderr 响亮），
    **绝不拒写**（可用性不耦合外部工具，T6）。
  - 同 sha8 去重（目录内同字节不重复落盘，含遗留明文形状，O6 指纹同精神）。
- **restore 面（③-f ①-h，L-051 容器论证：config 子命令族同域）**：`vessel config restore
  --list | --at <时间戳前缀|sha8> [--json]`（config-command.ts 容器）。--list 全历史 listing
  （只读信封明文 meta 段，不解密内容；归属措辞复用 describeAttribution 单源；有谱系快照
  展 `rootLineage: fp=<8位> origin=<分支>`，旧快照无字段不展示）；--at 唯一
  匹配才写回（多匹配响亮拒绝），解密（当前 root + 历史归档 + **源谱系**，7543d79d c1）→
  **经 S1 writer 写回**（withConfigLock + writeUserConfigRoot，attribution kind:'cli'
  authoritative + note `restore <selector>`）⇒ 写回本身又落写前快照，恢复动作可追溯。
  当前文件与选版字节逐字相同 ⇒ 诚实 no-op（unchanged，dedup 不变量）。写回是 YAML 对象级
  语义恢复（writer 注释保留对账），非逐字节复刻。**解密无匹配根 ⇒ fail-loud 不变 +
  分类诊断告知**（diagnoseBackupRootMiss：有 meta.rootLineage 时首行直指包裹根来源
  origin/rootFile/fp〔env-override 瞬态树丢失直告，零密钥值〕；perms 宽于 0600 fail-closed→chmod 引导／从未
  归档（pre-archive 或瞬态 dataDir 根丢失）／env 根外部变更／真无条目；备份保留不删
  L-064① + --list 另选引导；CLI best-effort 注入 rootSecretEnv 供 env 分类）。
- **备份根选取对称 + 源谱系合并 + 时变漂移诚实边界（q-config-backup-root-symmetry 0fe31ba7 +
  7543d79d archive coverage gap c1 + architect 裁条件项）**：
  解密候选 `collectBackupRoots` 已加 env `VESSEL_DATA_DIR` root 候选，对称加密侧 env-first
  （N1 env 分歧稳态修毕，派生式逐字同形单源 15.5，隔离语义保；canary 分歧态 restore 解密≡原字节
  五案 PASS★）。**c1 源谱系合并（7543d79d，main 批准）**：候选文件集单源
  `backupRootCandidateFiles` 并入**源谱系**＝信封 meta.configPath（备份时 config 路径）的
  configDir 两布局候选 + 源 config **现 bytes** data_dir（best-effort）+ 各自当前 root/.history
  ——restore 目标 dataDir 不携带源 .history 的迁移面修复（复用 readRootSecretHistory，
  0600/T4/env 隔离不变；源 config 缺席 benign 仅布局候选，no-match 响亮 + 诊断）。
  **时变 data_dir 漂移态（registry L3-03 条件项）部分消解**：源 config 仍在 meta.configPath
  且 data_dir 未变 ⇒ 源 dataDir root/.history 入候选可解。**剩余诚实边界（真不可解面）**：
  ①源 config 已删/迁移且旧 dataDir 已清；②快照后 data_dir 改过（现值≠快照时值，快照字节
  密文解析不了——鸡生蛋）；③备份进程 VESSEL_DATA_DIR override 的瞬态 dataDir 根事后消失
  （**D9 b 34de08de.enc P0 实证即此形态**：fp 2a886f5a 不在任何盘上 root/.history，生产根
  从未轮换，非 pre-archive 轮换——根材料物理丢失，扩候选集救不回）。**root-lineage-protection
  批起新快照此面已堵**：脱钩写前拒写（③形态不再新落）+ meta.rootLineage 记录谱系（诊断
  直指 origin）；**本批前旧快照**无字段且不可解面仍在（dedup 对已有不可解快照仍跳过，
  候后续批诚实注记不扩面）。
  **恢复路**＝restore 前设 `VESSEL_DATA_DIR`=快照时 data_dir（env 候选覆盖）或临时回退
  config data_dir 至旧值。meta additive dataDir 真修仍候信封演进批（L-019 冻结形状演进
  评审，只助未来快照不追溯）随信封演进捆绑非独开（architect 反过度设计裁）。
- **数据根权威族级口径（L3-N4 我域裁：维持语义分工，不强统一单源）**：数据根选取族服务不同
  语义＝**有意分工非 dual-truth 缺陷**：`resolveBackupRootFile` **env-first**（加密侧隔离运行时
  权威，`VESSEL_DATA_DIR` 树外即隔离意图）／`collectBackupRoots` **解密候选对称覆盖**（env+config
  两布局，exact-rootFp 选根）／`migrationDataDir`+`resolveDataDir` **config-first**（用户配置持久
  权威，迁移/CLI 场景）。强统一单源须跨层重构（`packages/config`↔`src/data` 依赖方向障碍，
  architect 反过度设计裁不独开）；N4 注释勘误已落 `d638a051`（migrationDataDir config-first 与
  本函数 env-first 优先级反转，非「同口径」）。时变漂移缺口＝条件项 registry L3-03 pursued。
- **纪律（L-064①）**：`config-backups/` 属**基线保护件**，卫生清理不得删（与 reports/ 基线副本
  同纪律）。
- **写归属 attribution（q-config-backup-3f-hardening ③-e，L-064② 完整兑现）**：meta additive
  扩 `attribution` 字段（`ConfigBackupAttribution`，config-backup.ts 单源形状）：
  `{kind, confidence, agent?, session?, runId?, tool?, windowMs?, candidates?, windowDegraded?}`。
  - **meta.pid 语义注记**：pid 恒 = **落备份的进程**，非直写者（S2 watch 侧 pid = gateway
    进程，真实写者见 attribution；派生记录）。
  - **分级铁律**：`authoritative`（装配层已知事实：RPC caller / 本进程 cli/init/migration/plugin）
    / `heuristic`（舰队工具事件时间窗关联的**疑似**归属，多候选全列 candidates，永不冒充确证）
    / `unknown`（舰队外直写，无 OS 审计时物理不可追，诚实态绝不猜）。
  - **S1 RPC caller**：config.set / mcp.set-server / permissions.setToolPolicy 经 serve
    principal + vessel-meta session 补注（mcp 先例同口径）传 caller；其余 RPC 写面缺省 =
    writer 单源 kind 级确证 `{kind:'rpc', confidence:'authoritative'}`（caller 字段缺省 =
    身份未注入，人类 RPC 或未记录路径，诚实不猜）；CLI/init/migration/plugin 调用点 kind 另标。
  - **S2 watch 关联器**：装配层落点（`src/config/config-attribution.ts` 纯函数 + cli.ts 接线），
    watch 模块纯 fs 语义不动（attribution 注入口与 validate/apply/notify 同风格）。回看
    `tool.call.started` 事件窗 [mtime-δ, detectedAt]（δ 缺省 2s【待测：canary 实测回填】）；
    write/edit 精确路径匹配，bash 命令文本子串匹配（启发式，误报率【待测】）。RPC 自写回声
    由 writer 单缝自写标记环（`config-write-context.ts`）先行拦截（authoritative），免误标
    unknown。**L-041 诚实降级**：事件缓冲轮转覆盖不全 ⇒ windowDegraded=true（证据不全的未知）。
    隐私边界：只记身份 + 工具名，绝不记命令全文/参数值。
  - **失败语义分层（main 硬约束 b）**：meta 落盘属快照保护核心（写失败随 backupFailed
    fail-loud 拒写）；attribution **解析**失败是增强层缺口（warn + 无归属备份，绝不拒写）。
  - **③-f 收编兑现（L-019 互核）**：信封改造（.enc.json 单文件）已原样收编本
    attribution 形状进信封 meta——字段名/分级词冻结兑现，零第二套归属形状。
- **watch 危险变更分类（②-d，检测告警非拒阻）**：`src/config/config-danger.ts` 纯函数
  `classifyDangerousChanges(before, after)`（typed config，stableValue 口径同 changedConfigKeys
  先例），R1-R8 内置单源（引用 isSensitiveKey / DEFAULT_NEVER_AUTO_APPROVE，零规则副本）；
  危险变更**仍被应用**（热应用语义不变），告警经 `noticeBus.publishSafety` 不可静默旁路
  （见 operations/config-reload.md notice 契约节）。与 obs2 安全地板互补零重叠：地板 =
  enforcement（效果恒在），分类器 = detection（尝试面告警；地板键删除报「尝试已中和」
  不报「效果失守」）。R1 现态注记：permission.default 由 headless 派生、validator 拒该键，
  规则防御性读 typed 面（现态无 live 触发面，诚实不缺位）。
  **before 基线语义（q-3f-danger-snapshot 修）**：装配层 before = 本 watch 链**上次消费
  内容的深快照**（`lastConsumedConfig`，sanitizeConfigForSnapshot 单源，apply 趟成功后
  推进），**不是 apply 时的 liveConfig 引用**——RPC 写路径（config.set / setToolPolicy /
  plugins.reload）会在回声趟前同步重赋值 liveConfig，引用捕获会拿到已被推进的新内容
  ⇒ before≡after ⇒ dangers 恒空；深快照基线对任何先行推进 / 原地 mutate 免疫（合法
  结构件）。L1-06 B2：原 plugin-watch 同监听用户 config 的双 watcher 竞态根已结构消
  （configPaths 删，感知单源 = config-watch）。q-config-edit-bypass
  的 changedConfigKeys 同基线消费（空差异但内容真变了判定同受保护）。
- **诚实边界**：只护机制部署后的写；部署前已丢失的字节不可恢复。**加密不防同用户活体
  攻击者（T4）**：root-secret 与备份目录同用户 ACL——防的是副本/离线/异子树泄漏（T1/T2），
  同权活体 compromise 不改变（config 本体仍明文）。旧 root 归档（.history）与当前 root
  同 ACL 同树，安全面同此边界。legacy provider.api_key 源头迁信封已落（①-f
  `vessel config migrate-secrets`，用户显式触发；迁移后 config 本体 api_key 链无明文，
  机密面收缩至拓扑/偏好——env_file 内容明文仍不在保护域，S-j 注记）；舰队外直写归属
  物理不可追（无 OS 审计时）；启发式归属永不冒充确证。
- **与写面 guard 正交**：q-config-mask-write-guard = ToolCall 面拒写遮蔽态在前（上节）；
  本机制 = config 包写前快照在后，互不覆盖。
