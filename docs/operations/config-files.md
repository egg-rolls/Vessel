---
title: 配置文件与优先级
kind: current
triggers: [配置文件, 配置优先级, vessel.yaml, 用户配置, 项目配置, --user-config, --data-dir, data_dir, 合并, 未知键, serve, node, 配置写锁, config_locked, DEFAULT_CONFIG, 多实例, restore, config restore, 备份恢复, 密文快照, .enc.json, rootLineage, 谱系, 脱钩]
paths: [packages/config/src/loader.ts, packages/config/src/defaults.ts, packages/config/src/sources.ts, packages/config/src/user-config.ts, packages/config/src/config-lock.ts, packages/config/src/config-backup.ts, packages/config/src/config-backup-envelope.ts, packages/config/src/config-backup-git.ts, packages/config/src/root-secret.ts, src/cli/commands/config-command.ts, src/config/cli-overrides.ts]
---

# 配置文件与优先级

> 配置文件 / 层序 / 合并 / 写锁的运维手册。合并模型与热应用机制见
> [architecture/config.md](../architecture/config.md#config-model)，决策见
> [ADR-050](../adr/ADR-050-yaml-first-config-and-secrets.md)；域导航见 [CONFIG](CONFIG.md)。

## 配置位置与优先级

| 层 | 路径 | 放什么 |
|---|---|---|
| CLI / env | 命令行 flag、`VESSEL_*`、`.env` | 操作者覆盖与部署密钥；不是主配置 |
| 项目级 | `./vessel.yaml` | 项目行为：session、context、plugins、trace；**禁止密钥** |
| 用户级 | `~/.vessel/config.yaml`（Windows `%USERPROFILE%\.vessel\config.yaml`） | provider、默认模型、`data_dir` |
| 默认值 | 代码 `DEFAULT_CONFIG`（`defaults.ts`） | 所有缺省值；`vessel config show` 可见 |

优先级（高到低）：**CLI > env > project > user > default**。所有层只在 `loadConfig()` 合并一次；
YAML snake_case 由 loader 映射成 TS camelCase（`mcp_servers` 等 map 键原样保留）。

**例外（仅 `data_dir`，用户裁定#3）**：显式 `--user-config`（或 `VESSEL_USER_CONFIG`）且该配置写了
`data_dir` 时：**CLI > 显式 user config.data_dir > env(VESSEL_DATA_DIR) > project > default**。
缺省加载（没给 `--user-config`）时 env 仍优先。`--data-dir` 与 supervisor/registry 注入的
`VESSEL_DATA_DIR` 带内部标记 `VESSEL_DATA_DIR_CLI=1`，按 CLI 级权威应用。其它键不受本例外影响。

## `--data-dir <path>`：一台机器多个实例

`gateway start|stop|restart|status|list`、`node start|status|stop|reload`、`doctor`、`token ...`
都接受 `--data-dir`。它**只覆盖数据目录**（CLI > `VESSEL_DATA_DIR` > 项目 config > 用户 config），
不改变其它配置语义。隔离保证：各自的 `platform-<port>.pid` / `.lock` / `logs/`、各自的
`nodes.json`、`sessions/` 与 `.locks/`、各自的 `root-secret`（派生 token 互不相同）。
默认实例的 `8642/8644` 与它的数据目录完全不受影响。

```bash
vessel gateway start --daemon --instance b --port 18920 --data-dir /var/tmp/vessel-b
vessel gateway list --data-dir /var/tmp/vessel-b     # 只看得到 b
```

## `--user-config <path>`：只换用户层

- **只替换用户层**（`~/.vessel/config.yaml`）：项目 `vessel.yaml`、`VESSEL_*`、CLI 的原有优先级
  不变（`VESSEL_USER_CONFIG` 等价，daemon/node/hub 子进程一致携带）。例外见上文 `data_dir` 责任链。
- 显式给出但**文件不存在 → 报错退出（exit 2）**，绝不静默回落成空配置。需要空用户层就写空文件（`{}`）。
- `vessel doctor` 的 `user_config` 行回显当前生效路径与来源（只显示路径，不显示内容）。

## 合并规则与关键块

对象深合并、数组整体替换、map（`mcp_servers`）按 key 合并、`null` 拒绝。`plugins` 是**数组**，
按整层替换，不按 `name` 合并；覆盖层语义（安装的插件默认开启）见 [agents/plugins.md](../agents/plugins.md)。

```yaml
data_dir: ~/.vessel/data
trace: { enabled: true, level: full, retention_days: 30, max_runs: 1000, max_bytes: 1073741824 }
session: { backend: file }        # 显式 sqlite 仍可用
durable: { enabled: true, backend: file, checkpoint_every: iteration }  # path 缺省 <data_dir>/runs
node: { token_env: VESSEL_NODE_TOKEN }
security: {}                      # root_secret_env 可选；不配就用 <data_dir>/root-secret
```

- **没有 `tenant` 配置块 / tenant overlay**。旧配置 fail-fast 并给逐项 Fix：删除 `tenant:` 块、
  删除 `serve.tokens[*].tenantId`（只保留 `role`）、删除 `serve.adminToken` / `serve.adminTokenEnv`
  （改用 `serve.tokens` 的 `{ role: admin }`）。
- **`serve:` 块已移除，唯一名字是 `node:`**：读到 `serve:` 就启动失败（exit 2），整块一个键都不生效，
  逐键给改名提示（`serve.token_env -> node.token_env` 等）；两段都有也报错。字段名一个都不变
  （`hostname` / `port` / `allow_remote` / `tls` / `token` / `token_env` / `tokens` / `allowed_origins` /
  `plugin_http` / `proxy_secret_env`），只是块标签改名。用户层与项目层各判各的；`vessel doctor`
  的 `config` 行显示同一条错误。验证错误提示里的路径一律写 `node.*`。
- **顶层未知键是 error**（带编辑距离拼写建议），启动即失败；legacy 白名单仅
  `default_provider` / `default_model` / `providers`。项目 YAML 出现密钥 → error（见
  [config-secrets](config-secrets.md)）。`config show` 校验失败 exit 1。

## `config.yaml` 写锁（`config-lock.ts`）

- 锁文件 `${configPath}.lock`（`{ token, pid, acquiredAt }`，`0600`，`open(..., 'wx')` 原子创建），
  只包裹「读 → 改 → 写」段：host 侧 `setPluginEnabled` / `setUserConfigValue`（`vessel config set` /
  `/settings` / gateway 配置写入都经后者），marketplace 侧插件配置写入口。下载 / 安装目录操作与只读加载不在锁内。
- stale：锁超过 15s 未更新可被接管；等待超过 5s 抛 `config_locked`，调用方必须看到该错误，不得静默丢写。
  接管先原子创建 `${configPath}.lock.reclaim` 守卫（超过 2s 视为崩溃可清理），只有守卫持有者能删 stale 锁。
- 同进程同路径写者串行；同一异步上下文嵌套进入同一路径直接抛 `config_locked: nested lock`。
  `isConfigLockHeld` 供迁移钩子在锁内免嵌套原地执行。
- **手动编辑不在锁内**：编辑器直接改 `config.yaml` 可能与进程内读改写竞争。锁仅依赖本地文件系统语义，不做跨主机锁。

## 写回原语（`user-config.ts`）

- `writeUserConfigRoot` 经 yaml Document API 对账写回：值未变的键节点原样保留（**既有 YAML 注释 /
  锚点 / 键序不丢**，含行尾注释），变化键就地替换值，删键 / 新键对账处理；无变化写回字节级不变。
- 文件不存在 / 不可解析 / 根非对象时回退全量 stringify（旧行为）；原子写（同目录临时文件 + rename，
  `0600`）与错误码 `ui_settings_*` 不变。调用方只改目标块，其它块深相等 ⇒ 整块不动。
- **写前快照**（q-config-backup-protection + 3f-hardening ③-f）：写盘前锁内读旧字节落
  `<configDir>/config-backups/` **密文信封快照** `config-<ISO时间戳>-<sha8>.enc.json`
  （`config-backup.ts` 单源；AES-256-GCM，每快照随机 data key + root 派生 key 包裹，
  meta 明文嵌入 pid/ts/来源/attribution；**明文 yaml 不再落盘**；同 sha8 去重；
  **N=20 修剪退役，全历史保留** + 目录内新建 git 仓逐快照 commit）。新建无旧可备；
  **密文落盘失败抛 `config_backup_failed` 拒写（fail-loud，保护核心）；git commit 失败
  E 形降级 + notice 广播不拒写（增强层，两层勿混）**。`config-backups/` 属基线保护件，
  卫生清理不得删（L-064①）；遗留明文 .yaml 快照原样保留（restore 仍消费，绝不进 git）。
  **meta.pid = 落备份的进程非直写者**；写归属见 meta.attribution 分级字段
  （③-e，authoritative/heuristic/unknown，RPC caller 补全 + watch 工具事件关联；
  ③-f 已原样收编进信封 meta，L-019 冻结兑现）。**包裹根谱系保护（root-lineage-protection
  批，D9 b 防复发）**：meta.rootLineage additive 记录 `{fp, rootFile, origin}`（包裹根
  指纹≡信封 rootFp/绝对路径/五分支来源枚举，零密钥值）；进程 `VESSEL_DATA_DIR` override
  与 config 谱系**互不包含**（脱钩）时写前 fail-loud 拒写
  `config_backup_root_lineage_mismatch`（指引：unset VESSEL_DATA_DIR 或用谱系一致进程
  备份）——宁缺毋滥不落不可解快照；同 sha8 dedup 先返不触校验（dedup 语义零触）；
  比较前 Windows/WSL 双表示 + junction/symlink realpath 规范化防同树异表示误拒。机制全量见
  [architecture/config.md](../architecture/config.md)「写前快照」节。

## 备份恢复（`vessel config restore`，③-f ①-h）

- `vessel config restore --list [--json]`：列出全部备份快照（全历史；密文信封只读明文
  meta 段，不解密内容；遗留明文快照标 `legacy-plaintext`；有谱系快照展
  `rootLineage: fp=<8位> origin=<分支>`，本批前旧快照无字段不展示）。
- `vessel config restore --at <时间戳前缀|sha8> [--json]`：选版恢复。sha8 精确或时间戳
  前缀（如 `2026-12-03T02-08`）**唯一匹配才写回**，多匹配响亮拒绝（exit 2 列候选）。
  解密选版（当前 root + 轮换历史归档 + **源谱系**〔7543d79d c1：备份时 meta.configPath
  的 configDir 布局 + 源 config 现 data_dir + 各自 .history〕，旧快照持续可解）→ 经 S1
  writer 锁内写回 ⇒ 写回本身又落一份写前快照（attribution kind:'cli' + note
  `restore <selector>`，恢复动作可追溯）。当前文件与选版字节逐字相同 ⇒ 诚实 no-op
  （`unchanged:true`）。
- 写回是 **YAML 对象级语义恢复**（writer 注释保留对账），非逐字节复刻：快照版本的
  注释/键序不保证原样（保留的是当前文件的注释）。
- 解密失败（root 轮换且旧根未归档 / 信封篡改损坏）fail-loud exit 1，不静默回落。
  **无匹配根附分类诊断告知**（7543d79d P2）：有 meta.rootLineage 时首行直指包裹根来源
  （origin/rootFile/fp；env-override 瞬态树丢失直告，零密钥值）；perms 宽于 0600 fail-closed → `chmod 600`
  引导／从未归档（pre-archive 或瞬态 dataDir 根丢失，根材料不可追）／env 根
  （`security.root_secret_env`）外部变更不可解／真无条目；**备份保留不删**（L-064①）+
  `--list` 另选快照引导。
- **data_dir 漂移态恢复路（时变诚实边界，registry L3-03 条件项；7543d79d c1 部分消解）**：
  源 config 仍在备份时路径且 `data_dir` 未变 ⇒ 源谱系自动入候选可解（c1）。剩余不可解面：
  源 config 已删/旧 dataDir 已清、快照后 `data_dir` 改过、备份进程 `VESSEL_DATA_DIR`
  override 的瞬态 dataDir 根事后消失（D9 b 实证形态；**root-lineage-protection 批起新快照
  脱钩写前拒写不再新落此形态**，本批前旧快照无谱系字段该面仍在）。**恢复**＝restore 前设
  `VESSEL_DATA_DIR`=快照时 data_dir，或临时回退 config `data_dir` 至旧值（解密候选已对称
  加密侧 env-first，q-config-backup-root-symmetry 0fe31ba7；meta additive dataDir 真修仍候
  信封演进批，architect 反过度设计裁条件项）。详见 [config 架构](../architecture/config.md) 备份根选取段。
- 目标随 `--user-config` / `VESSEL_USER_CONFIG`（隔离舰队随各自根，不触生产）。
- **密钥迁移回滚载体（①-f S-i）**：`vessel config migrate-secrets` 不另建 .bak——写前
  密文快照即回滚载体（`restore --at <迁移前快照>`；诚实注记：回滚 = 明文回来）；
  信封孤儿值 `vessel model credential-remove` 清理。见 [config-secrets](config-secrets.md)。

## 排查

| 现象 | 处理 |
|---|---|
| 启动报未知键 | 按错误路径修正拼写；legacy 仅允许 `default_provider` / `default_model` / `providers` |
| `config show` exit 1 | 看 stderr 的 `path: message`，逐项修正 |
| 项目 YAML 报密钥 | 移到用户配置的 `_env` 或 env（[config-secrets](config-secrets.md)） |
| 旧配置 fail-fast | 按错误里的逐项 Fix 删 `tenant:` / `tenantId` / `adminToken` |
| `serve:` 启动失败 | 整块改名 `node:`，字段不变 |
| `config_locked` | 另一进程正写同一配置；等 15s stale 接管或停掉占用进程，不要手删活跃锁 |