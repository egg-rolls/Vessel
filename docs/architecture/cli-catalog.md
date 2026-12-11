---
title: CLI 命令目录（自动生成）
kind: current
triggers: [cli, catalog, 命令表, command-spec, 自动生成, cli-catalog, flags, positionals, schema_hash]
keywords: [cli-catalog, command-spec, K1c, C-a, schema_hash, 自动生成, 2026-12-11]
date: 2026-12-11
paths: [src/cli/command-spec.ts, src/cli/command-spec/**, scripts/gen-cli-table.ts]
---

<!-- AUTO-GENERATED: cli-catalog（scripts/gen-cli-table.ts）；勿手改；重生成：bun run scripts/gen-cli-table.ts -->

# CLI 命令目录（command-spec 单源自动生成）

> source_head: `e7d184bdb8c6fd05485dc61c83b4a19b1174fb7b` ｜ schema_hash: `e60dba76d0ed264295dcd61d218293b9d83fc9a52c66ac1c0f8939d784953972` ｜ 命令数: 162
> 单源＝`src/cli/command-spec/` 各域 `*_SCHEMA`（runtime import，零 codegen 依赖）；flag 语义复用 `src/cli/project.ts` 投射。
> 本批＝C-a（纯读命令面）；lifecycle 标注（C-b）与幽灵检测（C-c）未含。陈旧检测：`bun run scripts/gen-cli-table.ts --check`。

## 命令树

- `demo`〔entry〕 — 无 Key 演示（真实工具调用与权限确认）
- `completion` — 打印 shell 补全脚本（bash / zsh / fish / powershell）
- `update` — 自更新（npm/bun 全局安装；--yes 跳过确认）
- `doctor` — 本机配置/环境+舰队自检（env 卫生/锁/端口/peer token/node 健康；--deep 查询 gateway；--errors 错误巡检）
- `status` — 一屏查看本地运行态 / attach / gateway 实例
- `agents` — 经 agents.list 列出 agent（本地 gateway 或 --connect）
- `errors` — 最近 run/tool 错误（errorLevel: all 时含诊断；--id 下钻 / --run 按 seq）
- `session`（分组） — 会话维护（旧格式迁移）
  - `session status` — 会话实时态（state/run/用量/上下文/队列/最后活动；缺省=VESSEL_SESSION_ID 或调用者自身）
  - `session composition` — 请求组成快照（token 按成分分解；缺省=VESSEL_SESSION_ID 或调用者自身最近 1 次）
- `permission`（分组） — 权限自观（有效矩阵只读）
  - `permission show` — 有效权限矩阵（工具×auto/ask/never + scoped 键 + 规则来源；缺省=调用者自身）
- `prune` — 数据清理：已归档 team / 已停用 agent 及其会话与记录（缺省 dry-run，需 --yes 才删）
- `trace`〔hidden〕 — trace 维护
  - `trace prune` — 清理 trace（默认 dry-run）
- `dev`〔hidden〕 — 开发期维护命令（dev-only）
  - `dev reset` — 开发期重置：清空数据目录内容（dev-only；需 --yes）
- `fleet`（分组） — 舰队总览（身份 / peers / nodes / gateway）
  - `fleet status` — 一屏显示本舰队身份 / peers / nodes / gateway（只读）
  - `fleet facts` — 只读升级事实：运行代码身份 / 待生效改动 / 上次升级 / 半生效残留（单行 JSON）
  - `fleet upgrade` — 升级闭环：重启预检 → 非破坏 ff 前进到 target → 用 facts（同一实现）验收 → 失败自动回滚；exit 0 ⇔ status=success；审计落 <dataDir>/upgrade/last-upgrade.json
- `ps` — 列出本舰队进程（gateway/node/hub），docker ps 式
- `auth`〔hidden〕 — 部署者紧急登录凭据（master key）
  - `auth master-key`〔hidden〕 — 设定 / 轮换 / 撤销 / 恢复 master key
    - `auth master-key set` — 设定 master key（明文只回显一次，只落 scrypt 密文）
    - `auth master-key rotate` — 轮换 master key：旧 key 与它签发的 session 全部失效
    - `auth master-key revoke` — 撤销 master key：密文删除，旧 session 全部失效
    - `auth master-key reset` — 丢失恢复：清掉 master key，随后可重新 set
- `credential`〔hidden〕 — 管理 agent/team-scoped 凭据（独立 secret；issue\|show\|rotate\|revoke\|list）
  - `credential issue` — 签发 agent/team 凭据（明文只回显一次；由独立 agent root secret 派生）
  - `credential revoke` — 吊销 agent/team 凭据：立即失效、无需重启（deny-list）
  - `credential rotate` — 轮换独立 agent root secret：所有 agent/team 凭据一起换（舰队 token 不受影响）
  - `credential list` — 列出 agent/team 凭据（只给指纹，永不打印值）
  - `credential show` — 打印某个凭据的值（只交互式终端；轮换后取回新值供分发）
- `config`〔hidden〕 — 查看 / 写入用户配置
  - `config path` — 打印用户/项目配置路径
  - `config init` — 生成用户配置模板
  - `config show` — 查看脱敏配置与来源
  - `config set` — 写入用户配置（ui.language / ui.showReasoning / ui.statusBars / ui.verbosity / ui.showInternalEvents / ui.errorLevel / ui.askUser / observability.showProcessErrors / agent.cwd）
  - `config explain` — 解释单个配置键：逐层值与谁赢（配置溯源）
  - `config approval` — 审阅/批准暂存的安全键变更（permission/auth/plugins.config）：未批准前不热应用
  - `config audit` — 查看配置变更审计（谁/何时/哪些键/是否生效）——不记录配置值
  - `config restore` — 列出/恢复配置备份快照（密文信封 + git 全历史；--list 查看，--at 选版写回）
  - `config migrate-secrets` — 明文 api_key 链迁信封（注册形；--dry-run 只读盘点，TTY 确认或 --yes，值零回显）
- `bind` — 把本 operator 成员的 active_workspace 绑定到某目录（人类专用；v1 仅支持自绑定；--dry-run 预览）
- `unbind` — 清除本 operator 成员的 active_workspace（人类专用；v1 仅支持自绑定；--dry-run 预览）
- `migrate` — 迁移（默认 dry-run）
- `eval` — 离线评测
- `token`〔hidden〕 — 列出 token 用途与指纹（永不打印值）
  - `token list` — 列出 token 用途与指纹（永不打印值）
  - `token rotate` — 轮换根密钥：所有派生 token 一起换
  - `token show` — 打印某个 token 的值（只回环 + 交互式终端）
- `plugin`〔hidden〕 — 插件安装 / 启停
  - `plugin list` — 列出仓库/用户/项目/node_modules 插件
  - `plugin install` — 安装本地插件目录到 ~/.vessel/plugins
  - `plugin enable` — 在 ~/.vessel/config.yaml 启用插件
  - `plugin disable` — 在 ~/.vessel/config.yaml 停用插件
  - `plugin remove` — 从 ~/.vessel/plugins 移除插件
- `logs`〔hidden〕 — 日志读取
  - `logs tail` — 查看 gateway 日志尾部
- `rpc`〔hidden〕 — RPC 能力发现（capabilities.list 包装）
  - `rpc list` — 列出 RPC 方法 + 参数/返回 schema 摘要（--node 经平台代理定向）
- `perf`〔hidden〕 — 性能测量（warm client 三面计时·只出读数不比阈值）
  - `perf rpc` — R-02/R-03 判件测量：warm in-process client 采样 sessions.list / 会话首屏 / inbox 投递→可见（p95/min/中位/max＋数据规模；写路径探针仅 --scratch 隔离实例）
- `kanban`〔hidden〕 — 任务看板轻量读面（kanban.list/view 包装）
  - `kanban list` — 任务看板每卡一行摘要（kanban.list；--column/--owner/--status 过滤）
  - `kanban view` — 单卡全字段详情（含全量 progress；kanban.view）
- `model`〔hidden〕 — 模型注册表：凭证 / 模型条目 / 默认 / 连通性测试
  - `model list` — 列出模型注册表（凭证 / 模型条目 / 默认 / 生效模型）
  - `model set` — 创建或整体替换模型条目（--entry 为模型 JSON）
  - `model remove` — 移除模型条目（models.default 仍引用时拒绝）
  - `model set-default` — 设置默认模型引用（别称或条目键）
  - `model credential-set` — 写凭证元数据（baseUrl 必填）并可选写加密值（经 env / stdin / 隐藏输入，绝不回显）
  - `model credential-remove` — 移除凭证（模型条目仍引用时拒绝）
  - `model credentials-list` — 列出凭证元数据（baseUrl / hasValue / usedBy；不含值）
  - `model test` — 对已保存模型条目或凭证做连通性测试（发真实请求，可能产生费用）
- `server`〔hidden〕 — 常驻主平台 server（WebUI 宿主 + 平台 RPC + 舰队管理）
  - `server start` — 启动常驻主平台 server（缺省后台分离、就绪即退）；--foreground 保留前台；--instance 命名实例。舰队网关（per-fleet）用 vessel gateway start；舰队级编排用 vessel start
  - `server stop` — 优雅停止常驻主平台 server（等活跃 run 自然跑完，不限时 + 进度；--force 强杀并审计）。仅 vessel server stop 才停常驻 server——vessel stop / vessel gateway stop 豁免它
  - `server status` — 常驻主平台 server 的 PID/端口/运行时长/版本/服务状态
  - `server list` — 列出常驻主平台 server 实例与 PID 文件
  - `server ps` — 列出常驻主平台 server 进程，docker ps 式
  - `server restart` — 重启常驻主平台 server（handoff：node/hub 保活并被 adopt，run 不断）；沿用 --daemon。舰队级冷重启用 vessel restart（豁免常驻 server）
  - `server reload` — 热重载常驻主平台 server 的 config / plugins，不重启进程
  - `server install-service` — 注册常驻主平台 server 登录自启（systemd / launchd / schtasks）
  - `server uninstall-service` — 移除常驻主平台 server 的系统服务注册
- `gateway`〔hidden〕 — 舰队网关（per-fleet gateway）生命周期与实例管理
  - `gateway start` — 启动 gateway 平台（缺省后台分离、就绪即退）；--foreground 保留前台；--instance 命名实例。舰队级（平台 + auto_start 节点/hub）用 vessel start
  - `gateway stop` — 优雅停止平台进程（等活跃 run 自然跑完，不限时 + 进度；--force 强杀并审计）；缺省只停平台层，--stop-nodes 连 node/hub 一起停
  - `gateway status` — PID/端口/运行时长/版本/服务状态（--rpc 已弃用，改用 node status --rpc）
  - `gateway list` — 列出 gateway 实例与 PID 文件
  - `gateway ps` — 列出 gateway（平台）进程，docker ps 式
  - `gateway restart` — 重启平台进程（handoff：node/hub 保活并被 adopt，run 不断）——平台代码更新优先用它；沿用 --daemon；整舰队冷重启用 vessel restart；--stop-nodes 已弃用
  - `gateway reload` — 热重载 config / plugins，不重启进程
  - `gateway install-service`〔hidden/removed〕 — 注册常驻主平台 server 登录自启（systemd / launchd / schtasks）
  - `gateway uninstall-service`〔hidden/removed〕 — 移除常驻主平台 server 的系统服务注册
  - `gateway nodes`〔hidden〕 — nodes.json 里的本地节点
    - `gateway nodes list` — 列出 nodes.json 中的本地节点与健康状态（不含 token）
    - `gateway nodes add` — 注册本地节点（只登记，不启动）；启动用 vessel start，或下次 gateway start 生效
    - `gateway nodes remove` — 从 nodes.json 移除节点；下次 gateway start 生效
- `node`〔hidden〕 — Node API 生命周期
  - `node start` — 只启动 Node API（缺省 8644；与 gateway 共用实例锁）
  - `node status` — 查看 Node API 监听与 health（--rpc 查看 health/queue）
  - `node ps` — 列出 node 进程，docker ps 式
  - `node stop` — 优雅停止 Node API（等活跃 run 自然跑完，不限时 + 进度；--force 强杀并审计）；gateway 托管时提示用 gateway stop
  - `node restart` — docker 式先停后启只重启本 node（[name] 选登记 node）；托管节点提示用 vessel restart
  - `node reload` — 热重载 Node API 配置（等同 gateway reload）
  - `node token` — 查看本机 node token 的来源；--print 才打印值
- `hub`〔hidden〕 — Hub 服务与节点加入
  - `hub start` — 前台启动 hub；--allow-remote 需要 TLS 与 tokenEnv
  - `hub restart` — 只重启本 hub（停＋spawn；platform 与 node 不碰）
  - `hub ps` — 列出 hub 进程，docker ps 式
  - `hub directory` — 读取 hub 目录（配对节点与状态）
  - `hub watch` — 订阅 hub 目录与指针事件（Ctrl+C 退出）
  - `hub join-code` — 生成一次性加入码，供节点主动拨号本 hub
  - `hub join` — 用一次性加入码从本节点加入 hub
  - `hub node`〔hidden〕 — hub 侧节点配对
    - `hub node list` — 列出 hub 已配对节点
    - `hub node remove` — 从 hub 移除配对
    - `hub node add`〔hidden/removed〕 — 用一次性加入码从本节点加入 hub
  - `hub pair`〔hidden/removed〕 — 用一次性加入码从本节点加入 hub
  - `hub token`〔hidden/removed〕 — 用一次性加入码从本节点加入 hub
  - `hub data-token`〔hidden/removed〕 — 用一次性加入码从本节点加入 hub
- `start` — 启动本舰队（平台 + auto_start 节点/hub）；已运行跳过，失败如实报告不回滚。三层区分：舰队 vessel start / 组件 vessel gateway\|node\|hub start / 登记 vessel gateway nodes add（不启动）
- `stop` — 优雅停止舰队（等活跃 run 自然跑完，不限时 + 进度；--force 切断 run 并审计）；--connect 远程停
- `restart` — 舰队冷重启（停 node，缺省等 run 跑完再停）；平台代码更新优先 vessel gateway restart（保 node、run 不断）；[name] 定向实例或登记 node（缺省整舰队）；--force 传播到 stop 段；--self 预约自重启（立即返回，编排者等触发 run 完成后重启，重启后自动续段 + inbox 重投，--prompt 可选留话）
- `agent`〔hidden〕 — 成员生命周期与消息投递
  - `agent create` — 创建成员（名字/模型/可见性/系统提示词/工作目录）
  - `agent hire` — 雇佣一名 contractor（idle·不起 run）
  - `agent send` — 给成员投递一条消息；--interrupt 打断当前 run 并优先处理
  - `agent inbox` — 查看成员 inbox（未读/待处理计数与消息）
  - `agent close` — 关闭成员（释放会话与运行态）
  - `agent rotate` — 轮换成员（须精确 member id）
  - `agent list` — 列出成员（可按可见性 / 状态过滤）
  - `agent dispatch` — 把消息派给目标成员；--allow-auto-create 允许按需新建
- `team`〔hidden〕 — Team 消息、成员与预算
  - `team list` — 列出 Team
  - `team create` — 在工作目录创建 Team（可带名字/描述/策略）
  - `team update` — 改 Team 名字/描述/策略
  - `team archive` — 归档 Team（不再接受新消息）
  - `team freeze` — 冻结 Team 的 spawn（不再派生新成员）
  - `team unfreeze` — 解冻 Team 的 spawn
  - `team get` — 查看 Team 成员与最近消息
  - `team show` — 查看 Team 基础信息（workspace 绝对路径 / policy / 冻结 / 成员数）
  - `team mine` — 按当前目录反查所属 Team（判定依据一并输出）
  - `team post` — 发一条团队消息（无 @ 时只记日志，不唤醒 Agent）
  - `team members` — 添加 / 移除 Team 成员
  - `team budget` — 查看 conversation 预算与阻塞状态
    - `team budget override` — 人工抬高 / 清除某条 conversation 的预算上限
- `federation`〔hidden〕 — 跨节点 Team 投递与目录查询
  - `federation post` — 向已 allowlist 的对端成员地址投递一条消息（principal@node:team）
  - `federation team-info` — 查询已 allowlist 的对端 Team 目录（需对端开启 allowDirectory）
  - `federation peers` — 列出 federation peer 与 token 是否已设置
  - `federation pair-code` — 在本节点出一次性 federation 配对码（跨机 join 用；同机回环可免码）
  - `federation join` — 与目标节点配对：握手验证身份、自动交换共享 token、两侧自动写 peer 配置并热应用（不重启）
  - `federation discover` — 从本地 hub 注册表列同机节点（回环入口），附一条命令配对提示
  - `federation peer`〔hidden〕 — 管理用户配置中的 federation peer（add / list / remove，热重载）
    - `federation peer add` — 向用户配置添加 federation peer 并热重载运行中的 gateway（不重启）
    - `federation peer list` — 列出已配置的 federation peer（绝不打印 token）
    - `federation peer remove` — 按 label（<nodeId>:<teamId>）或 node id 删除 peer 并热重载
- `attention` — 列出 pending/orphaned 交互（--to 的 principal 不参与过滤；用 --team/--agent）
  - `attention respond` — 应答：单条 / --select（当前页）/ --all（需 --yes）；--answers 只配 request_id
- `help`〔hidden/entry〕 — 按位置查看某个命令的用法（等价 `vessel <command> -h`）
- `tools`〔hidden/entry〕 — 列出已注册工具（不需要 API Key）
- `resume-run-list`〔hidden/entry〕 — 列出可恢复的 interrupted run

## 命令明细（按 schema 声明序；*＝必填 flag）

| 路径 | 摘要（zh-CN） | positionals | flags | validate |
|---|---|---|---|---|
| `demo` | 无 Key 演示（真实工具调用与权限确认） | — | — | — |
| `completion` | 打印 shell 补全脚本（bash / zsh / fish / powershell） | <bash\|zsh\|fish\|powershell> | — | — |
| `update` | 自更新（npm/bun 全局安装；--yes 跳过确认） | — | --check, --channel, --json, --force, --yes | — |
| `doctor` | 本机配置/环境+舰队自检（env 卫生/锁/端口/peer token/node 健康；--deep 查询 gateway；--errors 错误巡检） | — | --json, --deep, --errors, --data-dir | — |
| `status` | 一屏查看本地运行态 / attach / gateway 实例 | — | --json | — |
| `agents` | 经 agents.list 列出 agent（本地 gateway 或 --connect） | — | --json | — |
| `errors` | 最近 run/tool 错误（errorLevel: all 时含诊断；--id 下钻 / --run 按 seq） | — | --json, --limit, --id, --run, --connect, --connect-token, --ca | — |
| `session status` | 会话实时态（state/run/用量/上下文/队列/最后活动；缺省=VESSEL_SESSION_ID 或调用者自身） | — | --id, --json, --data-dir, --connect, --connect-token, --ca, --node | ✓ |
| `session composition` | 请求组成快照（token 按成分分解；缺省=VESSEL_SESSION_ID 或调用者自身最近 1 次） | — | --id, --limit, --json, --data-dir, --connect, --connect-token, --ca, --node | ✓ |
| `permission show` | 有效权限矩阵（工具×auto/ask/never + scoped 键 + 规则来源；缺省=调用者自身） | — | --member, --json, --data-dir, --connect, --connect-token, --ca, --node | ✓ |
| `prune` | 数据清理：已归档 team / 已停用 agent 及其会话与记录（缺省 dry-run，需 --yes 才删） | — | --older-than, --dry-run, --json, --yes, --data-dir | — |
| `trace` | trace 维护 | <sub> | — | ✓ |
| `trace prune` | 清理 trace（默认 dry-run） | — | --dry-run, --json | — |
| `dev` | 开发期维护命令（dev-only） | — | — | — |
| `dev reset` | 开发期重置：清空数据目录内容（dev-only；需 --yes） | — | --yes, --dry-run, --json, --data-dir | — |
| `fleet status` | 一屏显示本舰队身份 / peers / nodes / gateway（只读） | — | --json, --data-dir | — |
| `fleet facts` | 只读升级事实：运行代码身份 / 待生效改动 / 上次升级 / 半生效残留（单行 JSON） | — | --json, --data-dir, --production-data-dir | — |
| `fleet upgrade` | 升级闭环：重启预检 → 非破坏 ff 前进到 target → 用 facts（同一实现）验收 → 失败自动回滚；exit 0 ⇔ status=success；审计落 <dataDir>/upgrade/last-upgrade.json | — | --target, --json, --data-dir | — |
| `ps` | 列出本舰队进程（gateway/node/hub），docker ps 式 | — | --json, --all, --data-dir | — |
| `auth` | 部署者紧急登录凭据（master key） | <sub> | — | ✓ |
| `auth master-key` | 设定 / 轮换 / 撤销 / 恢复 master key | <sub> | — | ✓ |
| `auth master-key set` | 设定 master key（明文只回显一次，只落 scrypt 密文） | — | --json, --data-dir | — |
| `auth master-key rotate` | 轮换 master key：旧 key 与它签发的 session 全部失效 | — | --yes, --json, --data-dir | — |
| `auth master-key revoke` | 撤销 master key：密文删除，旧 session 全部失效 | — | --yes, --json, --data-dir | — |
| `auth master-key reset` | 丢失恢复：清掉 master key，随后可重新 set | — | --yes, --json, --data-dir | — |
| `credential` | 管理 agent/team-scoped 凭据（独立 secret；issue\|show\|rotate\|revoke\|list） | <sub> | — | ✓ |
| `credential issue` | 签发 agent/team 凭据（明文只回显一次；由独立 agent root secret 派生） | — | --purpose*, --team, --json, --data-dir | — |
| `credential revoke` | 吊销 agent/team 凭据：立即失效、无需重启（deny-list） | — | --purpose*, --yes, --json, --data-dir | — |
| `credential rotate` | 轮换独立 agent root secret：所有 agent/team 凭据一起换（舰队 token 不受影响） | — | --yes, --json, --data-dir | — |
| `credential list` | 列出 agent/team 凭据（只给指纹，永不打印值） | — | --json, --data-dir | — |
| `credential show` | 打印某个凭据的值（只交互式终端；轮换后取回新值供分发） | — | --purpose*, --allow-non-interactive, --json, --data-dir | — |
| `config` | 查看 / 写入用户配置 | <sub> | — | ✓ |
| `config path` | 打印用户/项目配置路径 | — | --json, --force(hidden), --sources(hidden) | ✓ |
| `config init` | 生成用户配置模板 | — | --json, --force, --sources(hidden) | ✓ |
| `config show` | 查看脱敏配置与来源 | — | --json, --sources, --force(hidden) | ✓ |
| `config set` | 写入用户配置（ui.language / ui.showReasoning / ui.statusBars / ui.verbosity / ui.showInternalEvents / ui.errorLevel / ui.askUser / observability.showProcessErrors / agent.cwd） | <key> <value> | --json | ✓ |
| `config explain` | 解释单个配置键：逐层值与谁赢（配置溯源） | <key> | --json | — |
| `config approval` | 审阅/批准暂存的安全键变更（permission/auth/plugins.config）：未批准前不热应用 | <list\|show\|approve\|reject> [id] | --json, --all | ✓ |
| `config audit` | 查看配置变更审计（谁/何时/哪些键/是否生效）——不记录配置值 | — | --json, --limit | — |
| `config restore` | 列出/恢复配置备份快照（密文信封 + git 全历史；--list 查看，--at 选版写回） | — | --list, --at, --json | ✓ |
| `config migrate-secrets` | 明文 api_key 链迁信封（注册形；--dry-run 只读盘点，TTY 确认或 --yes，值零回显） | — | --dry-run, --yes, --credential-id, --json | — |
| `bind` | 把本 operator 成员的 active_workspace 绑定到某目录（人类专用；v1 仅支持自绑定；--dry-run 预览） | <dir> | --agent, --dry-run, --json | ✓ |
| `unbind` | 清除本 operator 成员的 active_workspace（人类专用；v1 仅支持自绑定；--dry-run 预览） | — | --agent, --dry-run, --json | — |
| `migrate` | 迁移（默认 dry-run） | — | --from*, --to*, --apply, --json, --source | — |
| `eval` | 离线评测 | <suite> | --json, --out, --filter, --allow-network | — |
| `token` | 列出 token 用途与指纹（永不打印值） | <sub> | — | ✓ |
| `token list` | 列出 token 用途与指纹（永不打印值） | — | --json, --data-dir | — |
| `token rotate` | 轮换根密钥：所有派生 token 一起换 | — | --yes, --json, --data-dir | — |
| `token show` | 打印某个 token 的值（只回环 + 交互式终端） | — | --purpose*, --node, --instance, --json, --allow-non-interactive, --data-dir | — |
| `plugin` | 插件安装 / 启停 | <sub> | — | ✓ |
| `plugin list` | 列出仓库/用户/项目/node_modules 插件 | — | --json | — |
| `plugin install` | 安装本地插件目录到 ~/.vessel/plugins | <path> | --force | — |
| `plugin enable` | 在 ~/.vessel/config.yaml 启用插件 | <name> | — | ✓ |
| `plugin disable` | 在 ~/.vessel/config.yaml 停用插件 | <name> | — | ✓ |
| `plugin remove` | 从 ~/.vessel/plugins 移除插件 | <name> | --yes | ✓ |
| `logs` | 日志读取 | <sub> | — | ✓ |
| `logs tail` | 查看 gateway 日志尾部 | — | --json, --lines, --instance | — |
| `rpc` | RPC 能力发现（capabilities.list 包装） | — | — | — |
| `rpc list` | 列出 RPC 方法 + 参数/返回 schema 摘要（--node 经平台代理定向） | — | --json, --connect, --connect-token, --ca, --node | ✓ |
| `perf` | 性能测量（warm client 三面计时·只出读数不比阈值） | <sub> | — | ✓ |
| `perf rpc` | R-02/R-03 判件测量：warm in-process client 采样 sessions.list / 会话首屏 / inbox 投递→可见（p95/min/中位/max＋数据规模；写路径探针仅 --scratch 隔离实例） | — | --face, --samples, --warmup, --json, --freshness, --scratch, --allow-busy, --agent, --instance, --data-dir, --timeout, --connect, --connect-token, --ca, --node | — |
| `kanban` | 任务看板轻量读面（kanban.list/view 包装） | — | — | — |
| `kanban list` | 任务看板每卡一行摘要（kanban.list；--column/--owner/--status 过滤） | — | --json, --column, --owner, --status, --data-dir, --node, --connect, --connect-token, --ca | ✓ |
| `kanban view` | 单卡全字段详情（含全量 progress；kanban.view） | <id> | --json, --data-dir, --node, --connect, --connect-token, --ca | ✓ |
| `model` | 模型注册表：凭证 / 模型条目 / 默认 / 连通性测试 | — | — | — |
| `model list` | 列出模型注册表（凭证 / 模型条目 / 默认 / 生效模型） | — | --json, --connect, --connect-token, --ca | ✓ |
| `model set` | 创建或整体替换模型条目（--entry 为模型 JSON） | <id> | --json, --connect, --connect-token, --ca, --entry* | ✓ |
| `model remove` | 移除模型条目（models.default 仍引用时拒绝） | <id> | --json, --connect, --connect-token, --ca | ✓ |
| `model set-default` | 设置默认模型引用（别称或条目键） | <ref> | --json, --connect, --connect-token, --ca | ✓ |
| `model credential-set` | 写凭证元数据（baseUrl 必填）并可选写加密值（经 env / stdin / 隐藏输入，绝不回显） | <id> | --json, --connect, --connect-token, --ca, --base-url*, --api-key-env, --value-env, --value-stdin | ✓ |
| `model credential-remove` | 移除凭证（模型条目仍引用时拒绝） | <id> | --json, --connect, --connect-token, --ca | ✓ |
| `model credentials-list` | 列出凭证元数据（baseUrl / hasValue / usedBy；不含值） | — | --json, --connect, --connect-token, --ca | ✓ |
| `model test` | 对已保存模型条目或凭证做连通性测试（发真实请求，可能产生费用） | [<entry>] | --json, --connect, --connect-token, --ca, --credential, --provider, --model | ✓ |
| `server` | 常驻主平台 server（WebUI 宿主 + 平台 RPC + 舰队管理） | <sub> | — | ✓ |
| `server start` | 启动常驻主平台 server（缺省后台分离、就绪即退）；--foreground 保留前台；--instance 命名实例。舰队网关（per-fleet）用 vessel gateway start；舰队级编排用 vessel start | — | --daemon, --foreground, --instance, --port, --host, --log, --data-dir | ✓ |
| `server stop` | 优雅停止常驻主平台 server（等活跃 run 自然跑完，不限时 + 进度；--force 强杀并审计）。仅 vessel server stop 才停常驻 server——vessel stop / vessel gateway stop 豁免它 | — | --timeout, --force, --stop-nodes(hidden), --no-keep-nodes(hidden), --keep-nodes, --instance, --port, --all, --data-dir, --wait-runs | — |
| `server status` | 常驻主平台 server 的 PID/端口/运行时长/版本/服务状态 | — | --json, --rpc, --instance, --port, --all, --data-dir | — |
| `server list` | 列出常驻主平台 server 实例与 PID 文件 | — | --json, --data-dir | — |
| `server ps` | 列出常驻主平台 server 进程，docker ps 式 | — | --json, --all, --data-dir | — |
| `server restart` | 重启常驻主平台 server（handoff：node/hub 保活并被 adopt，run 不断）；沿用 --daemon。舰队级冷重启用 vessel restart（豁免常驻 server） | — | --daemon, --force, --stop-nodes(hidden), --keep-nodes(hidden), --no-keep-nodes(hidden), --instance, --port, --all, --data-dir | ✓ |
| `server reload` | 热重载常驻主平台 server 的 config / plugins，不重启进程 | — | --scope, --instance, --port, --all, --data-dir | — |
| `server install-service` | 注册常驻主平台 server 登录自启（systemd / launchd / schtasks） | — | --systemd, --launchd, --schtasks | — |
| `server uninstall-service` | 移除常驻主平台 server 的系统服务注册 | — | — | — |
| `gateway` | 舰队网关（per-fleet gateway）生命周期与实例管理 | <sub> | — | ✓ |
| `gateway start` | 启动 gateway 平台（缺省后台分离、就绪即退）；--foreground 保留前台；--instance 命名实例。舰队级（平台 + auto_start 节点/hub）用 vessel start | — | --daemon, --foreground, --instance, --port, --host, --log, --data-dir | ✓ |
| `gateway stop` | 优雅停止平台进程（等活跃 run 自然跑完，不限时 + 进度；--force 强杀并审计）；缺省只停平台层，--stop-nodes 连 node/hub 一起停 | — | --timeout, --force, --stop-nodes(hidden), --no-keep-nodes(hidden), --keep-nodes, --instance, --port, --all, --data-dir, --wait-runs | — |
| `gateway status` | PID/端口/运行时长/版本/服务状态（--rpc 已弃用，改用 node status --rpc） | — | --json, --rpc, --instance, --port, --all, --data-dir | — |
| `gateway list` | 列出 gateway 实例与 PID 文件 | — | --json, --data-dir | — |
| `gateway ps` | 列出 gateway（平台）进程，docker ps 式 | — | --json, --all, --data-dir | — |
| `gateway restart` | 重启平台进程（handoff：node/hub 保活并被 adopt，run 不断）——平台代码更新优先用它；沿用 --daemon；整舰队冷重启用 vessel restart；--stop-nodes 已弃用 | — | --daemon, --force, --stop-nodes(hidden), --keep-nodes(hidden), --no-keep-nodes(hidden), --instance, --port, --all, --data-dir | ✓ |
| `gateway reload` | 热重载 config / plugins，不重启进程 | — | --scope, --instance, --port, --all, --data-dir | — |
| `gateway install-service` | 注册常驻主平台 server 登录自启（systemd / launchd / schtasks） | — | — | — |
| `gateway uninstall-service` | 移除常驻主平台 server 的系统服务注册 | — | — | — |
| `gateway nodes` | nodes.json 里的本地节点 | <sub> | — | ✓ |
| `gateway nodes list` | 列出 nodes.json 中的本地节点与健康状态（不含 token） | — | --json, --data-dir | — |
| `gateway nodes add` | 注册本地节点（只登记，不启动）；启动用 vessel start，或下次 gateway start 生效 | <name> | --data-dir*, --config*, --no-auto-start | — |
| `gateway nodes remove` | 从 nodes.json 移除节点；下次 gateway start 生效 | <name> | --data-dir | — |
| `node` | Node API 生命周期 | <sub> | — | ✓ |
| `node start` | 只启动 Node API（缺省 8644；与 gateway 共用实例锁） | — | --daemon, --config, --data-dir | — |
| `node status` | 查看 Node API 监听与 health（--rpc 查看 health/queue） | — | --json, --rpc, --data-dir | — |
| `node ps` | 列出 node 进程，docker ps 式 | — | --json, --all, --data-dir | — |
| `node stop` | 优雅停止 Node API（等活跃 run 自然跑完，不限时 + 进度；--force 强杀并审计）；gateway 托管时提示用 gateway stop | — | --force, --data-dir | — |
| `node restart` | docker 式先停后启只重启本 node（[name] 选登记 node）；托管节点提示用 vessel restart | [<name>] | --force, --data-dir | — |
| `node reload` | 热重载 Node API 配置（等同 gateway reload） | — | --scope, --data-dir | — |
| `node token` | 查看本机 node token 的来源；--print 才打印值 | — | --print, --json, --node | — |
| `hub` | Hub 服务与节点加入 | <sub> | — | ✓ |
| `hub start` | 前台启动 hub；--allow-remote 需要 TLS 与 tokenEnv | — | --host, --port, --data-dir, --allow-remote, --tls-cert, --tls-key, --daemon | ✓ |
| `hub restart` | 只重启本 hub（停＋spawn；platform 与 node 不碰） | — | --force, --data-dir, --timeout | — |
| `hub ps` | 列出 hub 进程，docker ps 式 | — | --json, --all, --data-dir | — |
| `hub directory` | 读取 hub 目录（配对节点与状态） | — | --hub-url, --token-env, --json | — |
| `hub watch` | 订阅 hub 目录与指针事件（Ctrl+C 退出） | — | --hub-url, --token-env | — |
| `hub join-code` | 生成一次性加入码，供节点主动拨号本 hub | — | --data-dir, --ttl, --json | — |
| `hub join` | 用一次性加入码从本节点加入 hub | [<hub-url>] | --code, --code-env, --public-url, --ca, --data-dir, --json | — |
| `hub node` | hub 侧节点配对 | <sub> | — | ✓ |
| `hub node list` | 列出 hub 已配对节点 | — | --hub-url, --json | — |
| `hub node remove` | 从 hub 移除配对 | <pairing_id> | --hub-url | — |
| `hub pair` | 用一次性加入码从本节点加入 hub | — | — | — |
| `hub token` | 用一次性加入码从本节点加入 hub | — | — | — |
| `hub data-token` | 用一次性加入码从本节点加入 hub | — | — | — |
| `hub node add` | 用一次性加入码从本节点加入 hub | — | — | — |
| `start` | 启动本舰队（平台 + auto_start 节点/hub）；已运行跳过，失败如实报告不回滚。三层区分：舰队 vessel start / 组件 vessel gateway\|node\|hub start / 登记 vessel gateway nodes add（不启动） | [<name>] | --yes, --instance, --port, --all, --timeout, --data-dir | ✓ |
| `stop` | 优雅停止舰队（等活跃 run 自然跑完，不限时 + 进度；--force 切断 run 并审计）；--connect 远程停 | — | --yes, --force, --timeout, --instance, --port, --all, --connect, --connect-token, --ca, --data-dir, --wait-runs | ✓ |
| `restart` | 舰队冷重启（停 node，缺省等 run 跑完再停）；平台代码更新优先 vessel gateway restart（保 node、run 不断）；[name] 定向实例或登记 node（缺省整舰队）；--force 传播到 stop 段；--self 预约自重启（立即返回，编排者等触发 run 完成后重启，重启后自动续段 + inbox 重投，--prompt 可选留话） | [<name>] | --yes, --force, --timeout, --instance, --port, --all, --data-dir, --self, --prompt, --session, --run, --wait-timeout, --wait-runs, --orchestrate(hidden), --handoff(hidden), --keep-platform, --preflight, --json | ✓ |
| `agent` | 成员生命周期与消息投递 | — | — | — |
| `agent create` | 创建成员（名字/模型/可见性/系统提示词/工作目录） | — | --json, --name, --model, --visibility, --system-prompt, --startup-prompt, --startup-prompt-file, --workspace, --connect, --connect-token, --ca, --node | ✓ |
| `agent hire` | 雇佣一名 contractor（idle·不起 run） | — | --json, --name, --model, --visibility, --workspace, --connect, --connect-token, --ca, --node | ✓ |
| `agent send` | 给成员投递一条消息；--interrupt 打断当前 run 并优先处理 | <member> <content...> | --json, --interrupt, --message-id, --connect, --connect-token, --ca, --node | ✓ |
| `agent inbox` | 查看成员 inbox（未读/待处理计数与消息） | <member> | --json, --connect, --connect-token, --ca, --node | ✓ |
| `agent close` | 关闭成员（释放会话与运行态） | <member...> | --json, --connect, --connect-token, --ca, --node | ✓ |
| `agent rotate` | 轮换成员（须精确 member id） | <member> | --json, --startup-prompt, --connect, --connect-token, --ca, --node | ✓ |
| `agent list` | 列出成员（可按可见性 / 状态过滤） | — | --json, --visibility, --state, --connect, --connect-token, --ca, --node | ✓ |
| `agent dispatch` | 把消息派给目标成员；--allow-auto-create 允许按需新建 | <to> <content...> | --json, --allow-auto-create, --connect, --connect-token, --ca, --node | ✓ |
| `team` | Team 消息、成员与预算 | — | — | — |
| `team list` | 列出 Team | — | --json, --connect, --connect-token, --ca, --node | ✓ |
| `team create` | 在工作目录创建 Team（可带名字/描述/策略） | <workspace> | --json, --name, --description, --policy, --policy-file, --connect, --connect-token, --ca, --node | ✓ |
| `team update` | 改 Team 名字/描述/策略 | <team_id> | --json, --name, --description, --clear-description, --policy, --policy-file, --connect, --connect-token, --ca, --node | ✓ |
| `team archive` | 归档 Team（不再接受新消息） | <team_id> | --json, --connect, --connect-token, --ca, --node | ✓ |
| `team freeze` | 冻结 Team 的 spawn（不再派生新成员） | <team_id> | --json, --connect, --connect-token, --ca, --node | ✓ |
| `team unfreeze` | 解冻 Team 的 spawn | <team_id> | --json, --connect, --connect-token, --ca, --node | ✓ |
| `team get` | 查看 Team 成员与最近消息 | <team_id> | --json, --limit, --members, --connect, --connect-token, --ca, --node | ✓ |
| `team show` | 查看 Team 基础信息（workspace 绝对路径 / policy / 冻结 / 成员数） | <team_id\|slug> | --json, --connect, --connect-token, --ca, --node | ✓ |
| `team mine` | 按当前目录反查所属 Team（判定依据一并输出） | — | --json, --connect, --connect-token, --ca, --node | ✓ |
| `team post` | 发一条团队消息（无 @ 时只记日志，不唤醒 Agent） | <team_id> <content...> | --json, --mention, --connect, --connect-token, --ca, --node | ✓ |
| `team members` | 添加 / 移除 Team 成员 | <team_id> <action> <member> | --json, --connect, --connect-token, --ca, --node | ✓ |
| `team budget` | 查看 conversation 预算与阻塞状态 | <team_id> | --json, --conversation, --connect, --connect-token, --ca, --node | ✓ |
| `team budget override` | 人工抬高 / 清除某条 conversation 的预算上限 | <team_id> | --json, --conversation*, --dimension*, --max*, --connect, --connect-token, --ca, --node | ✓ |
| `federation` | 跨节点 Team 投递与目录查询 | — | — | — |
| `federation post` | 向已 allowlist 的对端成员地址投递一条消息（principal@node:team） | <content...> | --json, --to*, --from*, --conversation-id | — |
| `federation team-info` | 查询已 allowlist 的对端 Team 目录（需对端开启 allowDirectory） | — | --json, --to*, --members | — |
| `federation peers` | 列出 federation peer 与 token 是否已设置 | — | --json | — |
| `federation pair-code` | 在本节点出一次性 federation 配对码（跨机 join 用；同机回环可免码） | — | --json, --ttl | — |
| `federation join` | 与目标节点配对：握手验证身份、自动交换共享 token、两侧自动写 peer 配置并热应用（不重启） | <url\|node-id> | --json, --allow-directory, --code, --team-id, --peer-team-id, --url | — |
| `federation discover` | 从本地 hub 注册表列同机节点（回环入口），附一条命令配对提示 | — | --json | — |
| `federation peer` | 管理用户配置中的 federation peer（add / list / remove，热重载） | — | — | — |
| `federation peer add` | 向用户配置添加 federation peer 并热重载运行中的 gateway（不重启） | — | --json, --allow-directory, --node-id*, --team-id*, --token-env*, --url, --direction, --local-team-id, --ca-file | ✓ |
| `federation peer list` | 列出已配置的 federation peer（绝不打印 token） | — | --json | — |
| `federation peer remove` | 按 label（<nodeId>:<teamId>）或 node id 删除 peer 并热重载 | <label\|node-id> | --json | — |
| `attention` | 列出 pending/orphaned 交互（--to 的 principal 不参与过滤；用 --team/--agent） | — | --json, --interactive, --all-nodes, --node, --to, --team, --agent, --status, --order, --limit, --cursor, --connect, --connect-token, --ca | ✓ |
| `attention respond` | 应答：单条 / --select（当前页）/ --all（需 --yes）；--answers 只配 request_id | [<request_id>] | --all, --select, --allow, --deny, --remember, --yes, --answers, --node, --to, --team, --agent, --status, --order, --limit, --cursor, --connect, --connect-token, --ca | ✓ |
| `help` | 按位置查看某个命令的用法（等价 `vessel <command> -h`） | — | --search, --json | — |
| `tools` | 列出已注册工具（不需要 API Key） | — | — | — |
| `resume-run-list` | 列出可恢复的 interrupted run | — | — | — |

## flag 规范表（FLAG_DEFS 单源；占位/说明复用 project.ts 投射）

| flag | 别名 | 类型 | 占位 | 说明（zh-CN） | 全局 | hidden | 弃用键 |
|---|---|---|---|---|---|---|---|
| --help | -h | boolean | — | 显示该命令的用法 | ✓ | — | — |
| --version | -v | boolean | — | — | ✓ | — | — |
| --tools | — | boolean | — | — | ✓ | — | — |
| --feishu | — | boolean | — | — | ✓ | — | — |
| --run | -p, --print | optional-string | <prompt> | 触发者 run id（缺省读 VESSEL_RUN_ID） | ✓ | — | — |
| --continue | -c | boolean | — | — | ✓ | — | — |
| --resume | -r | optional-string | <id> | — | ✓ | — | — |
| --session | -s | dynamic | <id> | 触发者会话 id（缺省读 VESSEL_SESSION_ID） | ✓ | — | — |
| --resume-run | — | optional-string | <runId> | — | ✓ | — | — |
| --serve | — | optional-string | [N] | — | ✓ | — | — |
| --serve-host | — | dynamic | <host> | — | ✓ | — | — |
| --allow-remote | — | boolean | — | 允许非回环监听（必须同时配置 TLS） | ✓ | — | — |
| --tls-cert | — | dynamic | <path> | TLS 证书 PEM | ✓ | — | — |
| --tls-key | — | dynamic | <path> | TLS 私钥 PEM | ✓ | — | — |
| --data-dir | — | dynamic | <path> | 覆盖数据目录 | ✓ | — | — |
| --production-data-dir | — | dynamic | <path> | env_hygiene 比对用的生产数据根锚（不从进程猜） | — | — | — |
| --connect | — | dynamic | <url> | 连接远端 gateway | ✓ | — | — |
| --connect-token | — | dynamic | <token> | 控制面 token（不回显；也可用 VESSEL_CONNECT_TOKEN） | ✓ | — | — |
| --ca | --connect-ca | dynamic | <path> | CA PEM 路径（--connect-ca 同义） | ✓ | — | — |
| --allowed-origin | — | dynamic | <origin> | — | ✓ | — | — |
| --json | — | boolean | — | 输出 JSON（数据行保持纯文本） | — | — | — |
| --daemon | — | boolean | — | 分离到后台运行（日志见 --log） | — | — | — |
| --foreground | — | boolean | — | 保留前台运行（调试用；缺省后台分离即退） | — | — | — |
| --keep-nodes | — | boolean | — | handoff：只停平台层，node/hub 保活（由下一次启动 adopt 接管） | — | — | — |
| --keep-platform | — | boolean | — | 重启 node+hub 但保留平台运行（全舰队缺省行为的反向开关） | — | — | — |
| --no-keep-nodes | — | boolean | — | 冷重启：连 node/hub 一起停 | — | — | — |
| --stop-nodes | — | boolean | — | — | — | — | — |
| --print | — | boolean | — | 打印节点 token 值（node token） | — | — | — |
| --orchestrate | — | boolean | — | — | — | — | — |
| --handoff | — | string | <path> | — | — | — | — |
| --search | — | string | <query> | — | — | — | — |
| --force | — | boolean | — | 覆盖已有文件 / 强制安装 | — | — | — |
| --yes | -y | boolean | — | 跳过确认（-y 同义） | — | — | — |
| --target | — | dynamic | <sha\|ref> | 升级目标：commit sha 或 ref（缺省 refs/heads/main） | — | — | — |
| --check | — | boolean | — | 只检查是否有新版本，不自替换 | — | — | — |
| --deep | — | boolean | — | 深度自检（会查询 gateway） | — | — | — |
| --errors | — | boolean | — | 近期错误清单 + 注册表漂移巡检（q-error-e3） | — | — | — |
| --rpc | — | boolean | — | 额外查询 RPC health / queue | — | — | — |
| --sources | — | boolean | — | 显示每个配置项的来源 | — | — | — |
| --list | — | boolean | — | 列出全部备份快照（config restore） | — | — | — |
| --at | — | string | <timestamp-prefix\|sha8> | 按时间戳前缀或 sha8 选版恢复（config restore） | — | — | — |
| --dry-run | — | boolean | — | 只列出将做的改动，不写入 | — | — | — |
| --credential-id | — | string | <id> | 新录凭证 id（config migrate-secrets；缺省 legacy-<provider>，去重命中用既有 id） | — | — | — |
| --apply | — | boolean | — | 真正执行（缺省 dry-run） | — | — | — |
| --interactive | — | boolean | — | 进入交互选择（需要 TTY） | — | — | — |
| --all-nodes | — | boolean | — | 聚合所有配置节点 | — | — | — |
| --all | — | boolean | — | 对所有目标生效 | — | — | — |
| --allow | — | boolean | — | 允许（permission 交互） | — | — | — |
| --deny | — | boolean | — | 拒绝（permission 交互） | — | — | — |
| --remember | — | boolean | — | 本次会话记住该决定 | — | — | — |
| --interrupt | — | boolean | — | 打断当前 run 并优先处理 | — | — | — |
| --allow-auto-create | — | boolean | — | 目标不存在时按需创建成员 | — | — | — |
| --allow-network | — | boolean | — | 允许真实 provider 网络调用（还需 config.evals.allowNetwork） | — | — | — |
| --no-auto-start | — | boolean | — | 不随 gateway start 自动拉起 | — | — | — |
| --systemd | — | boolean | — | 注册 systemd 用户服务 | — | — | — |
| --launchd | — | boolean | — | 注册 launchd 服务 | — | — | — |
| --schtasks | — | boolean | — | 注册 Windows 计划任务 | — | — | — |
| --clear-description | — | boolean | — | 清空描述 | — | — | — |
| --self | — | boolean | — | 预约自重启：立即返回，编排者等触发 run 到达断点后优雅重启，重启后自动续接 | — | — | — |
| --value-stdin | — | boolean | — | 从 stdin 读凭证值（不进 argv 明文） | — | — | — |
| --allow-directory | — | boolean | — | 允许该 peer 入站查询本机 Team 目录（team-info） | — | — | — |
| --channel | — | enum | <latest\|beta> | 发布通道 | — | — | — |
| --visibility | — | enum | <private\|team\|tenant> | 可见性 | — | — | — |
| --state | — | enum | <state> | 按状态过滤 | — | — | — |
| --status | — | enum | <pending\|orphaned> | 筛选状态 | — | — | — |
| --order | — | enum | <oldest\|newest> | 排序 | — | — | — |
| --direction | — | enum | <in\|out\|both> | 允许的投递方向：in \| out \| both（缺省 both） | — | — | — |
| --port | — | number | <N> | 端口 | — | — | — |
| --limit | — | number | <n> | 条数上限 | — | — | — |
| --members | — | number | <n> | 成员条数上限（1-100） | — | — | — |
| --lines | -n | number | <n> | 行数（1-10000；-n 同义） | — | — | — |
| --ttl | — | number | <seconds> | 有效期（60-3600 秒） | — | — | — |
| --timeout | — | number | <dur> | 等待上限（如 10s / 500ms） | — | — | — |
| --wait-timeout | — | number | <dur> | 自重启编排者等触发 run 完成的预算（如 120s；超时不重启） | — | — | — |
| --wait-runs | — | boolean | — | 等整 run 自然完成（at=run-end）；缺省在下一安全边界暂停，重启后自动续跑 | — | — | — |
| --preflight | — | boolean | — | 只读重启预检：回答能不能重启、为什么不能（含 pid 与进程不一致）、该用哪条命令——不写盘不重启 | — | — | — |
| --older-than | — | number | <dur> | 可选叠加：只清归档 / 停用时刻早于该值的对象（如 30d / 12h；裸数字按天；不传就不看时间） | — | — | — |
| --out | — | dynamic | <path> | 结果写入该路径 | — | — | — |
| --filter | — | dynamic | <tag> | 只跑匹配 tag 的用例（可重复） | — | — | — |
| --source | — | dynamic | <path> | 迁移源路径（缺省用配置的数据目录） | — | — | — |
| --from | — | dynamic | <value> | 来源 | — | — | — |
| --to | — | dynamic | <value> | 目标 | — | — | — |
| --name | — | dynamic | <name> | 名称 | — | — | — |
| --model | — | dynamic | <model> | 模型（provider/model） | — | — | — |
| --system-prompt | — | dynamic | <text> | 系统提示词 | — | — | — |
| --startup-prompt | — | dynamic | <text> | 首条任务消息，创建即投递（触发首轮 run） | — | — | — |
| --startup-prompt-file | — | dynamic | <path> | 从文件读取首条任务消息 | — | — | — |
| --workspace | — | dynamic | <path> | 成员工作目录 | — | — | — |
| --mention | — | dynamic | <name\|id> | 投递后点名唤醒（可重复） | — | — | — |
| --hub-url | — | dynamic | <URL> | hub URL（缺省取配置 hub.url） | — | — | — |
| --token-env | — | dynamic | <ENV> | 读取 token 的环境变量名 | — | — | — |
| --code | — | dynamic | <CODE> | 一次性加入码 | — | — | — |
| --code-env | — | dynamic | <ENV> | 读取加入码的环境变量名 | — | — | — |
| --public-url | — | dynamic | <url> | 本节点对外可达 URL | — | — | — |
| --conversation | — | dynamic | <id> | conversation id | — | — | — |
| --dimension | — | dynamic | <hops\|turns\|tokens\|wall_clock\|cycle> | 预算维度 | — | — | — |
| --max | — | dynamic | <n\|unlimited> | 上限值（unlimited = 清除上限） | — | — | — |
| --agent | — | dynamic | <name> | agent 名（缺省由 --to 推导） | — | — | — |
| --cursor | — | dynamic | <cursor> | 分页游标 | — | — | — |
| --select | — | dynamic | <ids> | 按当前页序号选择（1,3,...） | — | — | — |
| --answers | — | dynamic | <json> | ask 的答案数组（JSON） | — | — | — |
| --entry | — | dynamic | <json> | 模型条目（JSON 对象：name / alias / provider / mode / credential / pricing / param / info） | — | — | — |
| --value-env | — | dynamic | <ENV> | 从该环境变量读凭证值（不进 argv 明文） | — | — | — |
| --instance | — | dynamic | <name> | gateway 实例名 | — | — | — |
| --host | — | dynamic | <H> | 监听地址 | — | — | — |
| --log | — | dynamic | <path> | 后台日志路径 | — | — | — |
| --config | — | dynamic | <path> | 配置文件路径 | — | — | — |
| --scope | — | dynamic | <config,plugins> | 重载范围（逗号分隔：config,plugins） | — | — | — |
| --team | — | dynamic | <team_id> | team id（缺省由 --to 推导） | — | — | — |
| --message-id | — | string | <id> | 投递给已有 inbox 消息（需配合 --interrupt） | — | — | — |
| --id | — | string | <id> | 对象 id（如会话 id；缺省由命令解析调用者自身） | — | — | — |
| --member | — | string | <id> | 本舰队成员 id（缺省=调用者自身） | — | — | — |
| --description | — | string | <text> | 描述 | — | — | — |
| --policy | — | string | <json> | 策略 JSON 对象 | — | — | — |
| --policy-file | — | string | <path> | 从文件读取策略 JSON | — | — | — |
| --conversation-id | — | string | <id> | 对端 conversation id（缺省由 --to 推导） | — | — | — |
| --prompt | — | string | <text> | 自重启可选留话（受理时投进 inbox，重启后 unread 重投） | — | — | — |
| --node | — | string | <name> | 配置中的节点名（与 --connect 互斥） | — | — | — |
| --column | — | string | <column> | 按列过滤（精确匹配） | — | — | — |
| --owner | — | string | <owner> | 按 owner 过滤（精确匹配） | — | — | — |
| --base-url | — | string | <url> | 凭证端点 URL（必填；http(s)） | — | — | — |
| --api-key-env | — | string | <ENV> | 存放 API key 的环境变量名（可选替代来源） | — | — | — |
| --credential | — | string | <id> | 测试凭证而非模型条目（凭证级 ping） | — | — | — |
| --provider | — | string | <name> | 凭证级测试的协议（缺省 openai） | — | — | — |
| --node-id | — | string | <node_id> | 对端节点 id（另一个节点，不能是本机） | — | — | — |
| --team-id | — | string | <team_id> | 对端 Team id（对端节点上的 slug） | — | — | — |
| --peer-team-id | — | string | <team_id> | 要配对的目标节点 Team（缺省 = --team-id） | — | — | — |
| --url | — | string | <base-url> | 对端 node 基址（node 端口；loopback 可用 http） | — | — | — |
| --local-team-id | — | string | <team_id> | 把对端 Team 映射到不同的本机 Team id | — | — | — |
| --ca-file | — | string | <path> | 对端 TLS 连接的 CA 证书路径 | — | — | — |
| --purpose | — | string | <platform\|hub\|node\|proxy> | 令牌用途（platform\|hub\|node\|proxy） | — | — | — |
| --allow-non-interactive | — | boolean | — | 允许非交互模式（缺省拒绝提示交互） | — | — | — |
| --face | — | string | <list,detail,inbox> | 采样面（逗号列表：list=sessions.list／detail=会话首屏／inbox=投递→可见） | — | — | — |
| --samples | — | number | <n> | 每面采样次数（1-1000；p95 至少 20 个样本才有意义） | — | — | — |
| --warmup | — | number | <n> | 暖机次数（0-100；不计入分位，只摘掉冷启成本） | — | — | — |
| --freshness | — | boolean | — | 新鲜度断言：写一笔可识别标记→秒级采样三面可见时间（仅 --scratch 隔离实例） | — | — | — |
| --scratch | — | boolean | — | 声明隔离实例（写路径探针必需；生产负控 REFUSE） | — | — | — |
| --allow-busy | — | boolean | — | 允许 running>0 时采样（测的是队列争用，不是接口性能） | — | — | — |

## i18n 解析失败清单（标原文 key，不静默丢）

（无：全部命令 summary 在 zh-CN/en 双 catalog 解析成功。）

