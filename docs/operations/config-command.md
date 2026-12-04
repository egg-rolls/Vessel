---
title: CLI 配置命令与 config.set
kind: current
triggers: [config path, config init, config show, config set, config explain, config restore, config migrate-secrets, config.get, config.set, config.sources, 白名单, 溯源, sources, 写配置, settable, ui-settings, 备份恢复, 密钥迁移, 信封]
paths: [src/cli/commands/config-command.ts, src/cli/commands/config-migrate-secrets.ts, src/config/ui-settings.ts, src/gateway/gateway-config-control.ts, packages/config/src/explain.ts, packages/config/src/secret-migration.ts]
---

# CLI 配置命令与 config.set

> 配置读写命令面运维手册。键语义按域分叶（导航见 [CONFIG](CONFIG.md)）；
> 合并模型见 [architecture/config.md](../architecture/config.md#config-model)。

## 命令

```bash
vessel config path [--json]                 # 用户/项目配置与 data_dir 的实际路径和是否存在
vessel config init [--force] [--json]       # 内嵌模板写用户配置；默认不覆盖，--force 才覆盖
vessel config show [--sources] [--json]     # 合并后配置；--sources 标注每键来自 cli|env|project|user|default
vessel config set <key> <value> [--json]    # 只写白名单键（见下）
vessel config explain <key> [--json]        # 配置溯源：逐层值 + 谁赢（WINNER）+ effective
vessel config restore --list [--json]       # 列出全部备份快照（全历史；密文信封只读明文 meta）
vessel config restore --at <ts|sha8> [--json] # 选版恢复（唯一匹配才经 S1 writer 写回，又落快照可追溯）
vessel config migrate-secrets [--dry-run] [--yes] [--credential-id <id>] [--json]
                                            # 明文 api_key 链迁信封（注册形；用户显式触发，值零回显）
```

- `config init` 模板只写 `api_key_env`，不写真实密钥。
- `config init --force` 覆盖既有文件前自动落写前快照（`<configDir>/config-backups/`，S3 seam，
  q-config-backup-protection + ③-f 密文信封 .enc.json）；新建无旧可备。**密文落盘**失败
  **exit 1 拒写**（`config_backup_failed`，fail-loud 保护核心），不落新字节；git commit
  失败（增强层）降级广播不拒写。机制全量见 [architecture/config.md](../architecture/config.md)「写前快照」节。
- `config restore`（③-f ①-h）：`--list` 全历史 listing（遗留明文快照标 legacy-plaintext）；
  `--at` 时间戳前缀/sha8 选版，多匹配 exit 2 列候选、无匹配 exit 1；解密（当前 root +
  轮换历史归档 + 源谱系〔7543d79d c1：备份时 configDir 布局 + 源 config 现 data_dir〕）后
  经 S1 writer 锁内写回（attribution kind:'cli' + note `restore <selector>`，写回又落写前
  快照）；当前文件与选版字节相同 ⇒ 诚实 no-op（unchanged）。**解密无匹配根 fail-loud
  exit 1 不变 + 分类诊断告知**（perms→chmod 600 引导／从未归档〔pre-archive/瞬态 dataDir
  根丢失〕／env 根外部变更／真无条目；备份保留不删 + --list 另选引导）。用法与语义恢复
  注记见 [config-files.md](config-files.md)「备份恢复」节。
- `config migrate-secrets`（q-config-secret-source-envelope ①-f）：首批射程 api_key 链
  （`provider.api_key` / 顶层 `api_key`）明文迁 credentials.json 信封（复用 CredentialStore，
  不造第二套密码系）。**用户显式触发**（无首载自动/无 agent 代跑，D9）；`--dry-run` 只读
  盘点（键路径+动作+去重布尔，值零输出）；正式执行 TTY 逐键 y/N 或 `--yes`，非 TTY 无
  `--yes` 拒执行（fail-closed）。**去重快路径**：明文与既有信封解密值逐字节相等 ⇒ 直接
  引用该 id 零新录值；异值 ⇒ `CredentialStore.set`（id 缺省 `legacy-<provider>`，
  `--credential-id` 可指定）。**先落信封值后删 config 明文**（M1）；legacy provider 块整块
  注册形化（S-f=A：models.entries/credentials/default + agent pin 改写 rewriteAgentPins）；
  经 S1 writer（kind:'migration' + note `migrate-secrets`）；写前预校验 fail-fast；幂等
  （无明文键 no-op）。回滚复用 `config restore`（不另建 .bak；诚实注记：回滚=明文回来）；
  信封孤儿值 `vessel model credential-remove` 清理。报告 `<dataDir>/secret-migration.json`
  （绝不含值）。迁移后 legacy 解析链休眠（resolveEffectiveApiKey 兼容面零改动），
  doctor/web 存在性判定读注册凭证（`<registered>`）。
- `config show` **有校验错误时 exit 1**；密钥永不输出解析后的值，只输出 `"<set>"` / `"<unset>"`。
- `config explain`（`explain.ts:explainConfigKey`）：每层「该层实际贡献的键值」（`_env` 已解析），
  不是合并结果；未设置的键不出现。`env_file` 不是独立层（注入环境变量，体现在 env 层），溯源结合
  `envFiles` 标注。未知键给编辑距离候选（`Did you mean`）；配置有错误/警告时一并输出。
- `vessel doctor [--deep] [--json]`：本地检查 + `--deep` 只读查询本地 gateway 的 `health.get` /
  `mcp.list`；不启动 gateway、不改配置；没有本地 gateway 记 info 不算失败。

## 写入语义（`ui-settings.ts:setUserConfigValue`）

只改目标键、保留其它键与块内其它键；原子写、`0600`；值先按键校验（枚举 / 布尔 / 数值范围 /
非空路径），非法 exit 2。写入经 `config.yaml` 写锁（见 [config-files](config-files.md)）。
`VESSEL_LANG` 等 env 覆盖仍高于配置：写入成功但当前显示以 env 为准。

## `config.set` 白名单（RPC 与 CLI 同一张表）

`SettableConfigKey`（`ui-settings.ts`）是唯一白名单；serve `SETTABLE_KEYS` 与 Web settings-registry
派生同源。值非法返回 `invalid_params`。RPC `config.set` 支持 `scope: 'user' | 'project'`（缺省 user；
project 写工作区 `vessel.yaml` 覆盖层，未注入项目路径 → `not_found`）。

| 组 | 键 |
|---|---|
| ui | `ui.language` / `ui.showReasoning` / `ui.statusBars` / `ui.verbosity` / `ui.showInternalEvents` / `ui.showArchived` / `ui.showRetiredSessions` / `ui.errorLevel` / `ui.addressStyle`（`name\|compact\|full`；YAML `ui.address_style`） / `ui.askUser` / `ui.expandCards` |
| ui 消息显隐 | `ui.messageVisibility.{reasoning,tools,environment,source,system}`（YAML 子块 `message_visibility`）。**reasoning retired**（q-reasoning-truth-source-unify）：写入仍被白名单接受（存量兼容），但不再被消费——思考显隐单一真相源 `ui.showReasoning`（默认 false，热应用免 restart；见 [config-ui](config-ui.md)） |
| ui 深度配色 | `ui.depthColor.{enabled,rootHue,hueStep,lightnessLight,chromaLight,lightnessDark,chromaDark}`（YAML `ui.depth_color`） |
| observability | `observability.showProcessErrors` / `observability.log.{level,color,format,time}` |
| agent | `agent.cwd` / `agent.teamMemberLimit`（正整数 ≥1；YAML `agent.team_member_limit`） |
| vision | `vision.imageTokenBudgetRatio`（[0,1] 浮点；YAML `vision.image_token_budget_ratio`） |
| 空响应 | `emptyResponse.{enabled,seamless,maxRetries,nudge}`（见 [config-runtime](config-runtime.md)） |
| 看板 | `kanban.boardPath`（`scope: 'project'` 写工作区覆盖层；见 [config-runtime](config-runtime.md)） |
| 自动回收 | `autoPrune.{enabled,intervalHours,olderThanHours,dryRun}`（见 [config-data](config-data.md)） |
| 环境信息 | `envInjection.default` / `envInjection.scopes.<scope>` / `envInjection.channels.<scope>` |
| gateway | `gateway.supervise.enabled`（boolean；YAML `gateway.supervise.enabled`；父进程侧存活看门狗总开关，缺省 false，写后需重启生效；见 [config-gateway](config-gateway.md)） |
| hub | `hub.listen.port`（整数 [0, 65535]；YAML `hub.listen.port`；本地 Hub 监听端口，写后需重启生效；q-product-robustness-guardrails P5，见 [config-hub](config-hub.md)） |
| 移动底导 | `mobile.bottomNav`（string 携 JSON array；YAML `mobile.bottom_nav`；q-mobile-ui-restructure D-1，见 [config-ui](config-ui.md)） |

- `envInjection.scopes.*` 值 `request|run|off`；`trim` / `model` 钉死 run，拒 `request`（前缀不变量），
  `off` 允许。`envInjection.channels.*` 值 `model+ui|ui-only`。scope 词表派生自 config
  `DEFAULT_ENV_CADENCE`（22 词含 health / team-log 与 bus legacy 词）；框架语义见
  [env-info-append-only](../architecture/env-info-append-only.md#cadence)。
- `mobile.bottomNav` 值＝JSON array string（如 `["chat","teams","mine"]`）。值域单源
  `packages/config/src/mobile.ts#parseMobileBottomNav`（写回层 `setUserConfigValue` 与加载校验
  `validateMobileSettings` 共享）：每元素 ∈ 18 tab 词表（NAV_GROUPS 14 域 + 系统面
  `designLab/observe/settings` + `mine`）；长度 1..5（cap≤5 含 mine，`[mine]` 独存合法）；去重；
  `mine` 必须在列且为**末元素**（常驻右位硬约束，不可移除不可移动）。违例 fail-loud
  `invalid_mobile_bottom_nav`。词表 leaf 与 apps/web NAV_GROUPS 静态镜像同步（q-addr-display
  两 leaf 先例；插件动态 id v1 不含）。缺省（未配置）= 前端默认三页 `[chat,teams,mine]`。
- `gateway.supervise.enabled` / `mobile.bottomNav` 注册兑用户治理裁示「config 变更走 CLI 单源」
  （L-101）：白名单外键先注册五面（union/targets/validator/serve/config validator）勿直写覆盖。
  CLI 白名单经 `isSettableConfigKey` 自动消费（command-spec/config-command 零改）；boolean 键
  `gateway.supervise.enabled` 字符串 `'true'/'false'` 在写回层归一为 boolean（同 serve BOOLEAN_KEYS）。
- 键语义的家在各域叶子；本表只登记「可写面」。TUI `/settings` 与 WebUI Settings 写同一白名单。

## RPC 读面

`config.get` / `config.sources` 与 `config show` 同口径：永不输出解析后的密钥值，只输出
`"<set>"` / `"<unset>"`。`config.get` 附 `logEnvOverrides`（env 覆盖提示）。
视图读**活配置**：网络面读 cli `liveConfig`，本地面（vessel 元工具 `op=rpc` / TUI）读
bootstrap `liveConfigRef.current`（cli 热应用同步该引用）——yaml watch / `config.set`
写后热应用完成即反映新策略，视图=真相（q-config-get-fresh / O5）。纯本地 REPL 无热应用
⇒ 回退启动快照语义。sources/paths 仍取启动期加载结果（热应用不换文件来源）。
canonical 方法清单以 [gateway-rpc.md](../architecture/gateway-rpc.md) 方法表为准。

## 其它一次性命令（配置相关）

- `vessel logs tail [--json] [--lines N] [--instance <name>]`：只读 `<dataDir>/logs/gateway.log`
  （default）与 `gateway-<instance>.log`（命名实例），默认 50 行，`--lines` 上限 10,000；
  不跟随、不轮转，日志不存在 exit 1。日志口径见 [LOGS](LOGS.md)。
- `vessel errors`：错误清单；`ui.errorLevel: all` 与 `observability.showProcessErrors` 影响收录范围
  （见 [config-ui](config-ui.md)）。
- `vessel --data-dir <path> ...` 全局覆盖 `data_dir`，一次性命令同样按该根解析。
- agent / team / hub / prune 命令面分别见 [config-agent](config-agent.md)、[config-team](config-team.md)、
  [config-hub](config-hub.md)、[config-data](config-data.md)；gateway 生命周期见 [GATEWAY](GATEWAY.md)。