---
title: Gateway 单点启动与进程生命周期（职责与边界）
kind: current
triggers: [gateway, lifecycle, 生命周期, 单点启动, adopt, 接管, 分段启动, readiness, 错误域, 隔离, node, hub, 重启, 停机, stop, detached, 孤儿, engine 池, engine_pool, drain, quiesce, 排水, 优雅停止, force, 舰队, vessel stop, vessel restart, 自重启, 看门狗, supervise, supervisor, respawn, supervisor 常驻, fleets.json, 舰队索引, fleet index, 航司, airline, 塔台, 飞机, 再起飞, degraded, node-local 监督, K6 调和, RespawnScheduler, port 仲裁, keep-platform, hub restart, pid 判据, started_at, lifecycle.result, skipped, partial]
paths: [src/gateway/**, src/cli/commands/gateway/gateway-command.ts, src/cli/commands/fleet/stop-command.ts, src/cli/commands/fleet/restart-command.ts, src/cli/commands/fleet/restart-criteria.ts, src/cli/commands/node-command.ts, src/cli/commands/hub-command.ts, src/hub/runtime.ts, src/cli/command-spec.ts, src/node/node-drain.ts, src/data/data-paths.ts, packages/serve/src/platform/rpc.ts, packages/serve/src/platform/types.ts]
---

# Gateway 单点启动与进程生命周期

> 现态。本文只写**职责与边界**（谁拥有谁、动作语义、drain 与监督）；运维步骤、命令输出、
> 故障处置见 [operations/GATEWAY.md](../operations/GATEWAY.md)。

## 一段话

`vessel gateway start` 只启动**平台层**（静态宿主 + `/health` + `/platform/rpc`，缺省
`127.0.0.1:8642`），并按 registry（`<dataDir>/nodes.json`）把 `auto_start: true` 的本地
Node API 与本地 Hub **拉起来**；平台**不拥有**它们的生命周期——平台进程退出（`gateway stop`、
重启、崩溃）后 node/hub 继续跑，下一次 `gateway start` 按既有判据 **adopt** 回来。
启动与等待**分段**：平台先能接请求，节点就绪在后台逐个结算，单个节点失败只标它自己。

**P1 hub 碰撞 fail-loud 拒 spawn（q-product-robustness-guardrails，审计 H5）**：`hub.auto_start`
（缺省 true，`direction:node` 忽略）将 spawn 本地 hub 时（非 adopt 活 hub），node spawn **前**经
`shared/port-in-use.ts:isPortBound`（bind 探针，复用 `isAddressInUse` 同源识别，**不向占用方发起
连接**）核 `hub.listen.port`（缺省 8643）占用；占用（可能另一舰队 hub）⇒ `hub_port_in_use`
fail-loud 拒启（return 1，**零 node spawn、零平台 bind**），指路设隔离端口
（`vessel config set hub.listen.port <port>`，P5）或停占用方。防 node 缺省连接跨境注册占用方
hub（沙箱 hub EADDRINUSE 但 node 仍 spawn 连生产 hub 的 H5 辅链）。共享 hub 合法径＝`hub.url`
显式 + `direction:node`（`hubAutoStart` false 不经此闸）；adopt 活 hub（`hub.lock`
`isLiveOwnedRecord`）跳过探针。碰撞即误配，拒 spawn 正确（设计 P1 反证解）。

**P2 同名 node guard（q-product-robustness-guardrails，审计 H5）**：`resolveLocalNodes` 后、
node spawn 前，`assertNoLiveSameNameNode` 核候选 node 名对**本 spawn 目标 hub directory**
（`hubDataDir/registry.json`，`readHubRegistryRecords` 读面）既有**活** node 同名（异 `node_id`）
⇒ `node_name_conflict` fail-loud 拒 spawn，指路改名或停占用方。scope 限目标 hub directory
（非全局跨舰队扫描，防过度）；本机 registry（`nodes.json`）name 唯一既有 `assertUnique` 早校验。
**死同名不拒**（P4 联动）：碰撞 record liveness 核——`node_id` 命中本机 registry ⇒ 其 `data_dir`
`gateway.pid` `isLiveOwnedRecord`（判活单源，无网络）；foreign record ⇒ `url` `/health` 探针
（复用 `probeHttpHealth`）。活 ⇒ 拒，死 ⇒ 放行（stale 不拒）。directory 不可读（缺失/损坏/远端
hub）⇒ 无本地碰撞面放行（fail-soft 同 `readHubDerivedOrigins`）。远端共享 hub（`direction:node`）
目录非本地可读，同名处置归 hub 侧 join 策略（本 pre-spawn 闸不覆盖）。

## 生命周期表（职责边界，冻结语义）

| 动作 | gateway（平台层） | registry 里 `auto_start` 的 node | hub | 前端 |
|---|---|---|---|---|
| `vessel gateway start` | 起；**已活则不重起**（already_running 分支核 node：全 up 真早退；有 down 经 `gateway.nodes.respawn` 只重拉 down node，平台 pid 不变） | 未运行则拉起；已运行则 **adopt**（判据单源 `pid.ts:isLiveOwnedRecord`：pid 存活 + `started_at` 非本次 boot 前——断电 PID 复用的 stale record 判死走 spawn；`node_id` 不符不 adopt 不杀，标 failed） | 起 / adopt（hub lock 同判据） | 可访问 |
| `vessel gateway restart` | 重启（**恒平台-only**） | **不动**（adopt 回来，仍跑旧代码：adopted node 持原 spawn 时刻的 env 快照与代码，env 在 spawn 时注入，platform 重启换 env 不传导给已 adopt 的 node；拾新 env/新代码须 `vessel restart [node]`（drain-to-quiesce）） | 不动 | 短暂中断 |
| `vessel gateway stop` | 停 | **不动**（继续跑） | 不动 | 不可访问 |
| `vessel gateway stop --stop-nodes` | 停 | **停掉本机注册并属于本机的**（归属复核） | 停 | 停 |
| `vessel stop`（舰队级） | 停（**含常驻主，无豁免**；main 裁 G1=(a)） | **停掉归属可复核的**（manifest 三元复核） | 停（manifest 内） | 不可访问 |
| `vessel server stop`（平台族） | 停常驻主 server | 缺省不动 | 缺省不动 | 不可访问 |
| `vessel restart [name]`（舰队级） | stop → start（**含常驻主，无豁免**；q-lifecycle-restart） | stop → start（**stop 未全成 → 不 start**） | stop → start | 短暂中断 |
| gateway 被强杀 / 崩溃 | 死 | 存活 | 存活 | 不可访问 |

- `--no-keep-nodes` / `--keep-nodes` 是 stop 的兼容别名（前者 = `--stop-nodes`，后者 = 缺省）；`--all` 只表示**所有 gateway 实例**，不表示连 node 一起停。**`gateway restart` 的 `--stop-nodes` / `--no-keep-nodes` 已弃用**：只打 warning 指路 `vessel restart`，不再停 node（用户裁定 #6：gateway restart 恒平台-only）。
- `vessel restart [name]`：name 先按 gateway 实例名匹配（重启该实例舰队），未命中再按 registry node 名匹配（委托 `node restart` 只重启该 node）；缺省 = 本舰队全量。stop 段复用 `stopGateway` 共享接缝（缺省优雅不限时 + 进度，`--force` 传播），start 段复用既有 daemon start 接缝；确认一次覆盖 stop+start。**q-lifecycle-restart（闸2 裁点①②④）**：目标集＝platform（含常驻主，`stopResidentServer` 携 `server_stop:true` 过闸7）＋全部 node＋hub；停序 node（优雅 drain at=boundary）→hub→platform（`stopSpawnedChildren` 两遍排序），启序 platform→hub→node（形态A 平台管线承载）；完成判据＝**pid＋started_at 变更**（health 仅附加，禁 health-only），结果 additive 单行 JSON `lifecycle.result`（complete/partial/unknown/skipped）；反向开关 **`--keep-platform`**＝重启 node+hub 保留平台（停 children 接缝＋启 `startHubStep`＋`respawnFleetInstance`；platform 组件 skipped:keep-platform）。
- `vessel stop`：缺省停 resolved data root 内所有实例的舰队（**含常驻主，G1=(a)**），停前只读清点 + y/N 确认（`--yes` 跳过；非交互无 `--yes` 拒绝）；`--connect` 远程停需 opt-in（只认显式 flag，远程不强杀，见 [remote-shutdown.md](../operations/remote-shutdown.md)）。external node 只报告不动；无平台/manifest 时独立活 hub 经 stopHubStep 停（无 skipped 缺口）；停段复核＋additive JSON（skipped 显式）。
- 两种停止都要打印「谁还在跑 / 停了谁、哪个没停下来及原因」。

### server / gateway 命名分离与 stop 豁免（q-server-gateway-naming，scope A）

**server＝常驻主平台 server**（WebUI 宿主 + 平台 RPC + 舰队管理；数据根在机器配置根 `~/.vessel` 树内，生产 `~/.vessel/data`）；**gateway＝per-fleet 舰队网关**（数据根在机器根树外）。旧 `vessel gateway` 平台语义 rename 至 `vessel server`（不留别名，宪 10§8）；`install-service/uninstall-service` 归 server（裁批⑤）。CLI rename only：`gateway.shutdown`/`platform.*` RPC 契约不动（ADR-103 / L-075 零新增）。

**stop 豁免权（裁批③→q-lifecycle-restart main 裁 G1=(a) 更新）**：`vessel gateway stop/restart`（舰队族）**仍绝对豁免常驻主 server**——判据单源 `isResidentServerTarget`（`gateway-command.ts`）：目标数据根 ∈ `getUserConfigDir()`（`~/.vessel`）树内 ⇒ 平台族 stop/restart 不清点、不确认、不停任何进程，指路 `vessel server stop`。per-fleet 舰队网关（树外数据根）照常停（零回归）。前台 restart 舰队族命中常驻 server 早退豁免（不进停段，避免停豁免后误启新实例）。**顶层 `vessel restart`（含 --self 编排者）与 `vessel stop`（含 --connect 远程）不再豁免（G1=(a)，用户裁点①明文：stop/restart/start＝全部含常驻主，无 fleet 豁免、无 skipped 缺口）**——经 `stopGateway` additive `stopResidentServer:true`（跳 M1 早退＋携 `server_stop:true` 过闸7）真停常驻主；远程径直发 `server_stop:true`；lifecycle spec 声明 stop/restart exemptsResidentServer:false＋reportsSkipped:true。

> 边界：M1 只做 rename + 豁免目标区分；**锁持有 / 退出豁免 / 深径豁免已由 M2b 落地（见下节）**；**supervisor 常驻现态已由 M2c 实证（见下节，零代码变更）**；受理即返回（async accept）归 M3。同 cli.ts/stopFleetCommand 面后续微步序贯，防撞。

### M2b 深径豁免 + 锁持有 + 退出豁免（platform lifecycle A 径①②，lead 裁 D+A）

> **G1=(a) 更新（q-lifecycle-restart）**：CLI 早退豁免（本地 stopLocalFleet/stopGateway M1＋远程 stopRemoteFleet A 径）已对**顶层 vessel stop/restart** 删除——改携 `server_stop:true` 过闸7 真停常驻主；**D 服务端闸7 本体不变**（RPC 直调无旗标仍拒；packages/serve 零触）。下文为 M2b as-built 历史记录。

**深径豁免（M1 残余面补齐）**：M1 只挡 CLI 本地面（stopLocalFleet/stopGateway/restart 早退）；`vessel stop --connect` 远程分支与 RPC 直调 `gateway.shutdown` 两条深径 M2b 补齐，纵深防御两层：

- **D 服务端闸（安全边界）**：`gateway.shutdown` additive 可选 params 键 `server_stop: true`（仅 `vessel server stop/restart`，commandFamily='server' 经 `shutdownGateway` 发送；intent additive 先例同口径，allowlist 零扩面）。组合根经 `opts.shutdown.resident` 注入常驻位（`isResidentServerTarget(dataDir)` 单源；骑 shutdown 注入对象透传，assemblePlatformHttp 本体零触）；rpc.ts **闸 7**（六闸鉴权之后）：resident 且无旗标 ⇒ 拒 `resident_server_exempt`（additive 平台码，HTTP 409，指路 `vessel server stop`）。RPC 直调/远程 stop 统一豁免；per-fleet（resident=false/未注入）无本闸零回归；SIGTERM/OS 终止走进程内退出序列不经 RPC 不受闸 7 影响。
- **A 远程 UX（早退同本地语义）**：`platform.health.get` additive `resident` 字段（同源注入位）；`stopRemoteFleet` S7.3 清点后据此早退指路 exit 0（不清点渲染、不确认、不停任何进程，与本地 M1 绝对豁免同 UX）。老 build 无此键 ⇒ 旧行为零回归。

**锁持有 / 退出豁免（归属核正，lead errata 认）**：常驻主 server 的实例锁与退出序列承载在 **gateway-command.ts**（`platform-<instance>.lock` prepared；退出单实现 `performPlatformShutdown`，SIGTERM/SIGINT 与 `gateway.shutdown` handle 共用；锁释放在 shutdown.handle + SIGTERM finally）。**cli.ts finish()/:2477/:2388 的 foregroundGatewayLock 属 legacy serve fleet/node 面**（VESSEL_LEGACY_SERVE=1 / node start --foreground / --serve 别名），非 resident 主 server——舰队面退出照常，cli.ts 零触。本地面 vessel stop 经 M1 早退根本不达 server ⇒ 锁持有/退出豁免结构性成立；深径（远程/直调）经 D+A 豁免后同样不触主锁/退出。**锁独立性**：主 server 锁（树内 dataDir）与 per-fleet gateway 锁（树外 dataDir）是不同 dataDir 下的独立锁文件/独立进程——fleet stop 只释 fleet 锁，不触主锁（沙箱实证：fleet stop 前后主锁 sha256 全等 + 主 server health 活）。

**树内边界复核（六偏差⑵，判据改否归 lead M2/M6 裁）**：`isResidentServerTarget` = `isWithinDir(getUserConfigDir(), dataDir)`，**表示层**包含判定（resolve+relative 含相等；不解析 junction/symlink，Windows/WSL 双形规范化归消费方）。边界注记：未来舰队 dataDir 若落 `~/.vessel` 树内会被判为常驻而豁免舰队 stop（误豁免）；现网 per-fleet 数据根皆树外（canary/drill/隔离舰队），零误豁免。`getUserConfigDir()` 取 `os.homedir()/.vessel`，不受 VESSEL_USER_CONFIG override 影响（隔离沙箱须移 USERPROFILE/HOME 才能移动判据根）。判据本身本批不动。

### M2c supervisor 常驻（platform lifecycle A 径③，现态实证 + 文档，零代码变更）

> **G1=(a) 更新（q-lifecycle-restart）**：顶层 `vessel stop/restart`（含 --self）现经 server_stop 过闸7 **可达** performPlatformShutdown ⇒ supervisor 随主 server 停止而终止（这些命令的语义＝全停）；`vessel gateway stop/restart` 舰队族仍豁免 ⇒ 下文「supervisor 不随 fleet stop 终止」对该族仍成立。

**node-supervisor 生命周期随常驻主 server（现态已成立）**：`NodeSupervisor` 在常驻主 server 前台入口 `runPlatformGatewayForeground`（gateway-command.ts 组合根）内创建；其停止**唯一**经退出单实现 `performPlatformShutdown`（`supervisor.stop()` / `stop({keep:true})`），而 `performPlatformShutdown` 只由 SIGTERM/SIGINT 与 `gateway.shutdown` RPC handle 触发。舰队 stop（`vessel stop` / `vessel gateway stop`）对常驻目标经 M1 早退 + M2b 深径豁免（闸 7）**根本不达** `performPlatformShutdown` ⇒ supervisor 的 `stopping`/`noRestart` 旗标恒 false ⇒ **supervisor 不随 fleet stop 终止，随主 server 常驻**（非随 fleet stop 终止）。

**respawn 注入 seam 闭包捕获活 supervisor**：`opts.respawnNodes`（server.ts 注入缝 → rpc.ts `gateway.nodes.respawn`）的 handle 闭包捕获 supervisor + specs（与 performPlatformShutdown 捕获同理；**航司 S3b 起 handle 经塔台调度维护面 `RespawnScheduler` 仲裁后调现 respawn 签名，见下节**）；`NodeSupervisor.respawn(specs)` 薄包装 = marker 闸 + 重置 settle + `begin`+`settle`（claim 单源 `isLiveOwnedRecord`：活 adopt、down spawn）。**只 spawn down node，不触主 server 锁/pid**（rpc.ts 既有语义不动）。主 server 留 ⇒ 全停态（node down）`gateway.nodes.respawn` 仍可达，拉起 down node；鉴权六闸复用 `gateway.shutdown` 形状（token 恒要求，无 token 拒 `respawn_token_required`；非白名单 `not_found`）。

**Q1 反证（L-093）核毕**：「supervisor 已随主 server 常驻」现态**成立**——M1 豁免 + M2b 深径豁免 + 既有 respawn 注入三者已结构性满足 A 径③，M2c **零代码变更**，缩为实证 + 文档（报 backend-arch 裁，勿自缩）。隔离沙箱红绿实证（双 override + USERPROFILE/HOME 移判据根 + ENV-PROOF 自证 + 中性 cwd，零生产触）：`resident:true` 主 server，`vessel stop` 豁免 exit 0 后 health 活 + 主锁 sha256 全等 + pid 不变；down node 后 respawn（token）`spawned:1`→ready→`nodes.list` up；无 token respawn 401 拒 + 非白名单 `not_found`；respawn 后主锁 sha256/pid 全等（详见 M2c 就绪包）。

> 注：全停态监控数据源（索引保留 down a+b 裁④）归 M4/M6 后续批；M2c 不动 exit hook unregister 语义（正常 stop 后 fleets.json 现状诚实注记，监控面候 M4/M6）。allowlist 冻结零扩面（M2c 不增新方法，`nodes.respawn` 既有够 node 拉起；platform gateway 面拉起若需新方法走 ADR 闸归 M6；现态方法集 9 个见 [gateway-rpc](gateway-rpc.md) 平台 allowlist 条，S2b 起含 `platform.nodes.allocatePort`）。

### 航司 S3b 塔台 respawn 调度维护面（machine 级仲裁单源，调现 respawn 签名）

**调度层 `src/gateway/respawn-scheduler.ts`（`RespawnScheduler`）**：塔台「再起飞（down node respawn 调度）」的**调度/仲裁层**——决定「何时拉起」并做跨触发源协调，**消费现 `NodeSupervisor.respawn(specs)` 机制签名**（node-supervisor.ts:1511，read-only 依赖，**零入口核心语义改**；界面冻结：spawn/respawn 入口机制面归 S2a）。组合根 `respawnNodes.handle` 经 `respawnScheduler.request(specs, 'rpc')` 仲裁后调现 respawn 签名（投影契约逐字不变）；一个平台实例一个调度器 ⇒ **machine 级仲裁单源**。

**仲裁策略**：① 单 in-flight 合并（并发维护触发 await 同一次 respawn，与 respawn B1 同形 + 触发源记账）；② 关停窗闸**委托 respawn 本体** stopping/noRestart 抛错（不另立停止旗标，勿第二真相源），拒因 surfaced 成调度事件；③ 有界维护重试（一次 respawn 留有 failed node ⇒ 指数退避窗有界 + 每小时上限，窗内/上限再触发 fail-loud 拒候窗清/候人工，复用 watchdog backoff/maxPerHour 哲学；首次显式触发恒执行，happy path ≡ 现态）。仲裁事件 `respawn.schedule.{coalesced,executed,rejected,failed}` 经 `printRespawnScheduleEvent` 走 `formatEventLine` 同通道。

**边界（三冻结保）**：**G3 不自动补员**（restart-native-semantics.md:201 裁定）——调度层绝不因运行期崩溃自动触发，仅由**显式维护触发**（现 `gateway.nodes.respawn` RPC）驱动，与 restartStalledNode 族「显式触发不违背 G3」同口径；**allowlist 冻结零新 RPC**（S3b 不增新方法；现态方法集见 [gateway-rpc](gateway-rpc.md) 平台 allowlist 条）；**port/pid 冲突仲裁留塔台组合根 + claim `isLiveOwnedRecord` 单源**（调度层不重仲裁，「哪些 node 该 spawn」仍由 claim 判定，全停态/死 node 覆盖不变）。与 S2a hierarchical 改动的真进程全链集成测试候 S2a 毕闸链验。

**航司 S2a node-local 监督装配（additive，真 inert 候集成）**：`src/gateway/node-local-supervisor.ts` 新装配叶——node 本身运行 `NodeSupervisor` 实例监督子 node（自 spawn〔塔台分配 port 后〕/自 adopt/自 drain/自 respawn/自 settle/自 watchdog；机制全复用既有入口，**零核心语义改动**；界面冻结：spawn/respawn 入口机制面归 S2a，S3b `RespawnScheduler` read-only 依赖现 respawn:1511 签名）。实例命名空间 `nl-<parentNodeId>`（`nodeLocalSupervisorInstance`，超 64 截断+sha8 防碰撞）：manifest/watchdog 快照落**父 node 自己 dataDir**（`platform-children-nl-*.json`/`platform-watchdog-nl-*.json`），与塔台 manifest（平台 dataDir）及父自身 gateway.pid 族（kind=node）隔离；env 卫生摘父注入键（VESSEL_NODE_TOKEN/VESSEL_PLATFORM_ORIGINS/VESSEL_DATA_DIR/CLI 标记）防子进程继承父身份，隔离 seam（VESSEL_USER_CONFIG/VESSEL_FLEETS_INDEX）保留继承。子 node 归属 = registry `supervisor_node_id` additive 可选标记（`node-registry.ts`，machine 级单源不变；缺省 = 塔台集中监督现态不变，**塔台读径 resolveLocalNodes 零消费**；委托过滤 + node bootstrap 接线 = 集成候序，本切片真 inert：新叶零生产调用方）。port 仲裁留塔台（约束①）：down 子 node spawn 经 `TowerPortArbitration` seam 请求塔台（冻结契约 **platform.nodes.allocatePort**，S2b 定名：{node_id, instance}→{port,…}，instance=舰队塔台实例缺省 default，Bearer 平台 token 恒要求归集成接线）；塔台死⇒reject⇒**航司 S4 D1 degraded respawn**（复用既往 disk port，见下节；无 disk 既往值⇒fail-loud 不 spawn **零本地新分配**）；活子 node adopt 径复用活记录既往仲裁 port（`preferLiveNodeListen`→`isLiveOwnedRecord` 单源，复用≠重新仲裁，不经 RPC）。K6 调和（S3a 共享闸同绑）：manifest pid ≡ 子 gateway.pid ≡ 索引条目 pid ≡ fleetInventory 派生活态（读时派生 pid 记录权威，索引漂移不误导；跨进程注册竞态丢条/漂移 = 成文 fail-soft，下次启动补写收敛）。

**航司 S4 D1 塔台死窗 degraded respawn（复用既往 disk port，bind fail-loud 兜底）**：塔台死窗内 down 子 node 再起飞需 port 仲裁（塔台职能）不可得——`TowerPortArbitration` seam reject（RPC fail：connection refused/timeout/not_found 等）。**D1（用户裁✓，设计§4）＝复用该子 node 塔台既往已仲裁之 port**，非新分配/非 re-arbitrate（保 machine 级 port 仲裁单源，约束⑧）。**载体＝`GatewayPidRecord.port` disk 持久**（`pid.ts:13`，子 `dataDir/gateway.pid`；进程退出后记录仍在盘＝既往仲裁值持久载体）；`node-local-supervisor.ts:readPriorArbitratedPort` 经 `readGatewayPidRecord`（`pid.ts:221`，复用 `recordOwnsPid:464` read path 先例同函数单源）读既往值——**与 `preferLiveNodeListen`（活记录优先 adopt 径）区别：本叶读可能已死记录之 port，不判活**（判活归 claim/`isLiveOwnedRecord` 单源）。`resolveChildSpec` 塔台死 catch 内：read disk port→构造 degraded spec→消费现 `respawn:1511` 签名（read-only **入口零改**，界面冻结）。**身份核**（`record.node_id` 存在且≠本 node⇒不采用，防复用他 node 既往 port）+**port 校验**（正整数≤65535）；无记录/身份不符/非法⇒`readPriorArbitratedPort` 返 null⇒fail-loud `tower_port_unavailable` 候塔台（**零本地新分配**，安全方向）。**bind fail-loud 兜底冲突**（硬前置构造证 PASS，探针 04e8515f）：复用 port 若被外部进程占⇒子 node `Bun.serve` bind EADDRINUSE⇒现 respawn 径 R-3 有界退避（`NODE_BIND_RETRIES=3`/`NODE_BIND_RETRY_DELAY_MS=1500`）耗尽⇒`abandonSpawned` 死半态 **loud** 候塔台复（`isAddressInUse` cause 链单源识别，`nodeExitedOnPortInUse` segment-scan-from-offset 证据判据；**勿静默兜底/勿 node 自治 re-arbitrate**）。**★禁 reusePort:true**（探针 T2f：Windows Bun 1.3.9 该选项移除 EADDRINUSE 守卫致静默双占）——degraded 径不触 `serveOptions`（`packages/serve/src/gateway.ts:4239` 默认无 reusePort），子 node 走现 bind 径结构保。**transient 端口释放竞态 carried**（探针 T4 scratch 未复现，时序/负载依赖；安全方向不消解⇒耗尽 loud failed；canary 真实负载补证）。**真 inert 候集成**：D1 径在 node-local 自治装配叶（塔台组合根 `gateway-command.ts` 塔台死时不运行⇒零触）；委托过滤+node bootstrap 接线归后续片（新叶零生产调用方）。

## 航司 framing 术语对照（airline S5，设计稿 §1/§8 S5）

> 权威源＝外层仓 `docs/dev/design/backend-arch-airline-implementation-design.md`（lead=backend-arch-lead，用户裁纳入）。
> 航司 framing 是**职责隐喻层，非新机制**：代码与 RPC 契约仍用字面术语（platform/gateway/node/spawn/respawn/manifest/watchdog）；
> 各叶机制描述以字面术语为准，隐喻词只用于职责 framing 与对照，不替换既有机制用词。

| 隐喻词 | 字面术语 / 职责 | 权威叶 |
|---|---|---|
| 航司 | 管理层融合实体＝platform+gateway 管理面（已同进程零迁移；常驻主 server，A 径 live default） | 本叶「server / gateway 命名分离」节 |
| 塔台 | 航司的行政仲裁职能：machine 级 port 分配 / pid 身份仲裁 / 跨 node 协调 / fleet 活态派生单源 / 维护更新 / 再起飞调度（不可下放 node） | 本叶 S3b 节 + [gateway-capabilities](gateway-capabilities.md) A 组 port 仲裁行 |
| 装配职能 | 航司的另一职能：node bootstrap + gateway 装配运行 node + 插件组装传递 descriptors 给 node（装进飞机） | [plugins](plugins.md) 航司装配边界节 |
| 飞机 | node（执行实体；detached 起飞后自治，执行活态 node-local 单源不上移） | 本叶 S2a 节 |
| 起飞 / 再起飞 | spawn / respawn（down node 再起飞经塔台仲裁；显式触发，G3 不自动补员） | 本叶生命周期表 + S3b 节 |
| 机队（舰队） | fleet（per-fleet 舰队网关树 + 机器根舰队索引 `fleets.json`；各叶统一用「舰队」） | 本叶机器根舰队索引节 |
| 舱单（manifest） | spawn 监督记录（`platform-children*.json` / `SpawnedChildRecord`；局部监督态，**不是** fleet 活态派生层输入） | 本叶 S2a 节 + [gateway-rpc](gateway-rpc.md) K6 调和不变量条 |
| 监护（看门狗） | 父进程侧存活看门狗（`gateway.supervise`；塔台 oversight 仲裁拉起，非集中执行） | 本叶外部存活看门狗节 + [config-gateway](../operations/config-gateway.md) |
| port 仲裁 | machine 级 port 分配单源（`arbitrateNodePort`；塔台活＝RPC `platform.nodes.allocatePort`；塔台死＝D1 degraded 复用既往 disk 仲裁值，复用≠重新仲裁〔S4 候 merge，见下切片索引〕） | [gateway-rpc](gateway-rpc.md) 平台 allowlist 条 |

**切片落地索引（S1-S4 code settled）**：S1 managementOnly 装配边界→[plugins](plugins.md)；S2a node-local 监督装配→本叶 S2a 节；S2b port 仲裁 RPC 塔台面→[gateway-rpc](gateway-rpc.md) / [gateway-capabilities](gateway-capabilities.md)；S3a K6 读时派生→本叶机器根舰队索引节 + [gateway-rpc](gateway-rpc.md) K6 条；S3b respawn 调度维护面→本叶 S3b 节；S4 D1 degraded respawn→**已实施、闸链 PASS、候 merge**（`fix/airline-s4-degraded-respawn`；merge 前各叶「S4 候序」子句为基线现态，merge 吸收后由 S4 同切片 docs commit 更新为 D1 专节）。

**诚实边界（设计稿 §7/§9）**：进程数≈现态（1 航司 + 1 hub〔不合保独立，ADR-093 单 owner〕+ N node），无数量级进程收敛；收益重心＝职责清晰 + 装配显式 + 塔台轻量 oversight + node 自治 hierarchical。S2a/S4 node-local 监督装配现态**真 inert 候集成**（零生产调用方；委托过滤 + node bootstrap 接线归集成候序）；塔台 live RPC 全链与真进程集成验归集成/canary 闸。

## Node 停止 / restart 与 drain-to-quiesce

- **缺省完全优雅**（用户裁定 #5）：`node stop` / `node restart` / `stopSpawnedChildren` 的 node 子进程先经 `gateway.shutdown` 请进程内跑退出序列（`node-drain.ts:createNodeDrainer`）：① fence 准入——新投递只落 durable inbox 并返 `deferred(draining)`（人类输入同样排队，不再拒绝；无 inbox 的极简入口才 `gateway_restarting`；前端对 draining 静默——无重启提示，消息按普通 inbox 条目留在条带上，q-restart-silent 用户裁定）；② **不限时**等全部活跃 run（执行面快照 ∪ scheduler queued+running，按 run_id 去重）自然终态，每 5s 进度日志；③ flush 会话状态。**不 interrupt、不写 resume 标记**——run 自然完成就没有欠账；幂等（SIGTERM 连发 / 多路径并发只跑一次）。
- **停止方等待**（`stop-drain.ts:waitForProcessExit`）：缺省不限时等进程自死，每 5s 采样 live run 渲染进度；显式 `--timeout` 只是可选上限，到点**不自动强杀**（如实报告阻塞者，提示升级阶梯）。
- **`--force` = 唯一非正常退出路径**：终止前快照在跑 run → 强杀（POSIX SIGKILL；Windows 无条件 `taskkill /T /F` 整棵子树）→ 停止方代打 `stop.forced` 审计（abnormal_exit / runs_cut）并持久化进目标实例日志（O7）。force 仍做归属复核——升级的是等待策略，不是归属判据。
- **quiesce 后有界兜底（DR15-1）**：quiesce 后 30s 进程未自死 → force + `stop.forced` 审计（`reason=quiesce_exit_timeout`，此时已无 live run，runs_cut 恒 0）。quiesce 推断要求**阳性证据**：采样成功 0 live run，或专属连接拒绝（监听已闭 ⟹ drain 毕）；401 / 超时 / 其它失败不计入强杀时钟。**候 run 段不限时是红线**：采样到 live run > 0 即重置时钟。
- 优雅受理失败（老版本无 `gateway.shutdown` / 网络）→ 回退强杀 + `node.drain.skipped` 审计持久化。停止凭据以目标 node 自身 config/dataDir 为权威（进程内 spec token 优先）。
- **stop-nodes 意图 marker（q-handoff-stop-nodes-race）**：真停（`--stop-nodes` / 舰队级 stop/restart）的 drain 窗口内 node/hub 仍活、判活/身份判定单源 `isLiveOwnedRecord`（pid 存活 + started_at 非本次 boot 前）/ hub lock 的 adopt 判据全绿，但它们已被判死——并发 `gateway start` / `gateway restart`（平台-only handoff）此刻 adopt 会接管即将被杀的 node/hub（adopted node 的看门狗还会违背停意重 spawn）。停止方在 drain **前**写 `<dataDir>/platform-stop-nodes[-<instance>].json`（记停止方 pid），drain 毕（无论成败）清除；启动方（daemon 父进程 spawn 前 / 前台 adopt/spawn 判定前）见有效 marker 就**候 drain 毕再 adopt/spawn**（等待必须在 daemon spawn 之前：父进程 waitMs 预算会杀还没写 PID 的子进程）。有效性 = 停止方进程仍活着（drain 候 run 段不限时，故不设固定 TTL）；停止方已死 = 残留，启动方顺手清掉继续。与 handoff marker 互为反向意图，同样不进契约、不改 adopt 判据本身（`src/gateway/stop-nodes-marker.ts`）。
- **respawn 唯 explicit start（q-start-semantics）**：平台活但 node down 时，`gateway start` 的 already_running 分支经 `/platform/rpc gateway.nodes.respawn`（六闸复用 `gateway.shutdown` 形状：未注入 not_found 零表面 / params 空对象 / 非回环须 `gateway.remote_respawn` opt-in + 已配置密钥反代 / token 恒要求；**同步等 report**，非 defer）触活 daemon 跑 `NodeSupervisor.respawn(specs)` 薄包装 = marker 闸（守卫①，双闸同族）+ 重置 settlePromise + `begin`+`settle`（claim 单源判据 `isLiveOwnedRecord`：活 adopt、down spawn；spawn 分支停摘旧看门狗按新 pid 重臂）。**并发重入合并**（B1：单 in-flight promise，防两 CLI start 交错双 spawn）；本进程已在停止（stopping/noRestart）⇒ 拒绝。只 spawn down node：不触 platform 锁/pid、不杀平台；restart 平台-only 路径不经 respawn（两路径不相交）；watchdog 不自动 respawn 干净停止（守卫③）。活 node 重跑 begin 的 ready→adopted 重分类 benign（皆 up、manifest/stop 所有权不变）。
- **托管 node restart 经平台 supervisor**（q-lifecycle-restart 闸2 裁点②）：停复用 `nodeStopCommand` additive `allowManaged` 接缝（归属复核/审计保留；intent=restart ⇒ node 受理点发 gateway.restart），启经 `gateway.nodes.respawn`（claim 单源 spawn down node，防与 respawn 打架）；判据 pid/started_at＋additive JSON。孤儿态直启不变；记录指向 platform 自身（legacy G1）非托管 node ⇒ 指路顶层。显式 registry node（dataDir 异于舰队根）的托管判定沿用 node stop 既有局限（manifest 在舰队根，node 自身 dataDir 看不到）＝诚实界。
- **自重启 = 预约受理 + detached 编排者**（`vessel restart --self` / `gateway.restart` RPC）：写 continuation 标记 + handoff 文件（TTL 10min）→ spawn 编排者 → 立即返回「正在重启」；编排者等触发者 run 终态（有界，缺省 120s，超时撤销不重启）后 stop/start。**q-lifecycle-restart**：stop 段目标集全覆盖（platform＋node＋hub 基线观测；`stopResidentServer:true` 真停常驻主——修 ops guide §7 实证的恒 NO-OP 假阳性）；完成判据＝pid＋started_at（`restart-criteria.ts` 单源：capture/judge/verify/buildResult；health 仅附加；health 绿 pid 未变 ⇒ unknown 不得 complete）；结果 additive JSON。RPC 契约、Windows WMI 干净父系 spawn 见 [gateway-rpc](gateway-rpc.md) 的 `gateway.restart` 条。
- **`vessel hub restart`（q-lifecycle-restart 闸2 裁点④）**：独立重启本 hub（platform/node 不碰）。hub 步骤函数单源 `hub-command.ts:stopHubStep/startHubStep`（顶层 --keep-platform 同消费）：stop 读 hub.lock → `terminateChild`（POSIX SIGTERM 经 runtime.stop 释放 8643 bind＋hub.lock；Windows 无条件终止后 `reclaimStaleHubLock` 条件回收，hub/runtime.ts 单源；stopSpawnedChildren hub 径同回收）；start 复用 `startHubDaemonCommand` **spawn 非 adopt**（旧 hub 已停 ⇒ beginHub adopt dedup 不命中）；判据 pid/started_at；未运行 ⇒ skipped:not-running（additive exit 0）。

## 职责边界

- **Gateway 拥有**：`platform.pid` / `platform-<instance>.lock`、平台监听、平台 RPC、spawn 记录（`platform-children.json`，只记**本平台 spawn** 的子进程；adopt 来的上一代活条目合并保留、死条目丢弃，供按归属复核后停止）。
- **Node 拥有**：自己的 `gateway.pid` / `gateway-default.lock`、`nodes.json` 里声明的 `data_dir`、自己的 API 监听。Node 可以完全独立于 Gateway 运行（`vessel node start --daemon`）。
- **Hub 拥有**：`<hubDataDir>/hub.lock`。手工/外部启动的 Hub 永远只 adopt，不被杀。
- **不越界**：Gateway 只终止「拿得出归属证据」的子进程（pid + started_at + node_id / hub lock 三元复核）；adopt / external 一律不动，判据**只收紧不放松**。adopt 方向判活/身份判定单源 `pid.ts:isLiveOwnedRecord`（pid 存活 + started_at 非本次 boot 前；claim / external / carried / beginHub / respawnDownNodes / nodes remove 全派生，防断电 PID 复用 stale record 击穿），杀方向三元复核是另一套更严判据。**P4 spawn 守卫/锁 pid 复用身份核（q-product-robustness-guardrails）**：`isLiveOwnedRecord` 的 pre-boot 闸只覆盖断电/重启**跨 boot** 的 PID 复用；**同 boot 内** OS 回收 pid 给无关进程时 `isProcessAlive` 假阳活 → 读侧 `classifyGatewayRecord` 判 degraded（健康探针不可达）→ `entryOccupied` 假阳拒启。`prepareForegroundGatewayStart` / `preparePlatformStart` 占用分支与 `instance-lock.ts:lockIsStale` 对 degraded 消费 `pid.ts:isReusedPidForeign`（复用 `inspectProcess` + `isGatewayCommandLine`，stopGateway R3 同款身份核单源，勿造第二套 liveness；命令行探针 8s 上界，非热路径——Win32 Get-CimInstance 冷启可达数秒，2s 缺省探针超时回落 undefined 会保守漏判）：进程活但命令行**可证非** gateway ⇒ 判 stale，条件清理（`cleanupGatewayStateEntry`）后放行 spawn / 取锁；不可读 / 超时 / 真 gateway 命令行 ⇒ 保守仍占用（判据只收紧不放松，活 pid 不误删）。死 pid（SIGKILL 残留）径既有读侧 stale 分类 + 条件清理已覆盖，P4 零回归。**残留收敛（q-pid-residual-converge）**：读/报告/CLI 闸族同事实副本亦全派生——liveNodeSurvivors（handoff 幸存报告）、gateway stop 的 node/hub「still running」报告、node status/stop/restart 判活闸、hub start --daemon already-running 闸、fleet ps node 行、fleet restart --self 触发者闸与 R-3 健康确认预计闸、federation peer reload 前判活、doctor-fleet node 健康、preferLiveNodeListen 地址采用、daemon 就绪确认/超时对账的 record 接受（pid 等值锁保留）。**不收敛边界（③异 concern）**：对已知 pid 的纯存在探测不经本叶——杀后等死环（confirmNodeStopped / gateway stop kill 确认）、self-restart 编排者候触发者死（handoff.node.pid）、spawn 就绪环的子进程死探测（waitForHubReady / hub daemon 等待）：它们探测的是「这个 pid 还在不在」，不是「这份 record 是不是我们的活进程」，无 record 接受语义。handoff（keep）路径下**已就绪**子进程一个不终止；**未就绪**（started_at 空）的例外终止——没有归属证据、留着只会变孤儿撞端口。
- **机器根舰队索引（q-fleet-registry P1）**：`~/.vessel/fleets.json`（0600，机器根=config 根，非 production dataDir）是**可丢弃的定位索引**，不是第三真相源。索引路随隔离派生单源 `resolveIsolatedConfigRoot`（data-paths，config init 写侧同消费；q-config-isolation-chain compose index 微步）：`VESSEL_FLEETS_INDEX` 显式覆盖优先，否则 `VESSEL_USER_CONFIG` 显式 → 其 dirname，否则 `VESSEL_DATA_DIR` 树外（isWithinDir 判据）→ dataDir，否则机器根——隔离态 compose ps 不再读生产索引（呈生产舰队列表），读写同路（注册/心跳/注销同走 `fleetIndexPath`）。各 gateway 在 `writeForegroundGatewayPid` 写完自己的 pid 后加法注册一条自己的条目（字段全来自 `GatewayPidRecord`，零新事实；platform/node 族各写各的，主键 data_dir+kind+instance），**M4a（裁④a）：正常退出不注销**——exit 钩子只删自己的 pid 记录（`deleteRecordIfOwnedSync`，pid=活态权威），索引条目保留为 down 残留（索引=舰队定位目录/历史，pid/lock 全缺 ⇒ 读侧派生 down）；`unregisterFleetEntrySync`（pid+started_at 条件匹配防误删他人）本体保留供显式清理（M4c prune 扩面）复用。**M4b 读侧过滤（additive③层1）**：down 残留条目读侧附 `down_class` 分类投影——配置面 registry 有对应 data_dir ⇒ `launchable`（近期停止可拉起，保留显示 + 拉起可达）；无对应 ⇒ `abandoned`（历史废弃，可清理标记，**索引条目不删**，默认折叠渲染归 M7）；分类单源 `src/gateway/fleet-down-class.ts`（M4c prune 复用），data_dir 等价判定 = realpath 规范化层（`comparableDataDir`，局部复用防复发 lineageComparablePath 先例模式：双表示归一 + realpathSync.native best-effort 解析 junction/symlink 物理等价，不存在路径上溯最近存在祖先）后 delegate `sameDataDir`（L3-04 单源）词法比较（组合非副本，零依赖叶契约零触）；配置面不可读 ⇒ 不打标记（fail-honest）；契约见 [gateway-rpc](gateway-rpc.md) 舰队聚合读面节。**M4c prune 扩面（additive③层2，已落地）**：历史废弃条目显式清理 = `vessel prune` additive 类别 `fleet-index-down`（`src/cli/commands/prune-fleet-index.ts`，仅显式 CLI 路径合并进 PruneReport；`pruneTenantData`/auto-prune 永不触碰舰队索引，no background auto-prune）——判据双条件消费单源：`fleetInventory` 状态机 down 投影（pid/lock 全缺）∧ M4b 分类单源 `down_class === 'abandoned'`（launchable 可拉起/分类未知 fail-closed 不删）；缺省 dry-run 报告条数，`--yes` 真删同持 data-lock exclusive（拿不到锁拒绝不降级不 partial），删除走 `unregisterFleetEntrySync` 同款防误删（主键+pid+started_at 匹配残留自己；扫描后被新注册覆盖 ⇒ 拒删）；`--older-than` 可选叠加（条目无停止时刻事实〔K6 零新事实〕，判老锚点 = max(started_at, last_heartbeat)，closed_at 取 last_seen 先例同型代理）；既有 DATA 五类语义零改（PruneReport 新键皆可选，auto-prune 报告无 fleet 键）。**status 不落盘**：读侧（`fleetInventory` / `compose ps`）走既有 `collectGatewayState` 派生；缺失/损坏 fail-soft 不阻断任何启动/停止路径；残留不清理（正常退出 down 残留／崩溃残留读侧判 stale/down，下次启动 upsert 主键覆盖不膨胀）。编排边界不变：只读盘点 + 显式自注册 ≠ 隐式编排发现（topology 规则 3，K4 用户已确认）。**P2 加法**：node canonical `platform.fleet.list|status`（read，vessel op=rpc 热读面，注入 P1 fleetInventory，契约见 [gateway-rpc](gateway-rpc.md)）；`last_heartbeat` 由既有 watchdog 2s tick 探活成功后顺带 touch（`node-supervisor.ts:touchNodeHeartbeat` → `fleet-index.ts:touchFleetHeartbeat`，节流 ≥10s，零新 timer；只更新既有自己条目、绝不创建；提示非权威，watchdog 关闭时读侧回退 pid 探测）。**族边界**：心跳仅覆盖被监督 node 族条目；platform 族无 in-process watchdog，恒无 last_heartbeat，读侧恒 pid 探测（不造新 timer）。**K6 调和不变量（航司 S3a 共享闸，S2a 同绑）**：写入层分布（各 node 自注册索引条目）vs 派生层塔台单源（`fleetInventory` K6 读时派生，全停可读）——「舰队活态单源塔台」指判定/聚合层，非索引写入独占；`SpawnedChildRecord.pid`（node-local 监督态）↔ 索引条目 pid ↔ 派生活态 pid 三方一致，pid 记录唯一活态权威，spawn manifest 不是派生层输入（执行活态 node-local 不上移，防第二真相源）；契约详见 [gateway-rpc](gateway-rpc.md) 舰队聚合读面节 K6 调和不变量条。
- **spawn 卫生**：node/hub 子进程 detached + `windowsHide`；env 按自身 dataDir 重写继承异根（`VESSEL_DATA_DIR` + CLI 标记、`VESSEL_TOOL_OUTPUT_DIR` / `VESSEL_PLUGIN_CONFIG` 派生值），生产根不击穿 gateway → node。node bind 撞 `port_in_use` → 有界退避重 spawn（3 次 × 1.5s；证据 = 子进程已死 + **本次启动日志段**含 port_in_use，段扫描非尾 N 行）。**微批 2b（additive）**：supervisor spawn 另注入**来源标记** `VESSEL_SUPERVISOR_SPAWN=1`（子进程写 pid 时据此把重启审计 `writer_role` 记 `system`；人工独立启动无此标记，不猜身份）；重启审计（`pid old→new`＋原因码）落**同一** capability-audit sink（`<dataDir>/audit/capability-approval.jsonl`），不新开 sink。
- **孤儿 atomic-write tmp 启动清扫（q-orphan-tmp-sweep，宪法 15 防复发）**：平台前台启动（`runPlatformGatewayForeground`，dataDir 解析后）清扫 data 根内 atomicWrite 在 tmp+rename 间被强杀留下的孤儿 tmp（`.platform-watchdog.json.<uuid>.tmp` 等命名族）。机制单源 `core/session/atomic-write.ts:sweepOrphanAtomicWriteTmps`（命名模式与 tmpPath 构造单源）：**只删可证孤儿**（精确命名 + mtime >1h 防竞态活写者），数量（200）/时间（2s）双上限，逐条删除日志（`createStderrLogger` → gateway log）；绝不触活文件 / `.reclaim-*`（7 天 retention 由 `pid.ts:collectGatewayState` 另行自清）/ 其它 artifacts / 目录；失败不阻断启动（benign，残留下次启动再收）。
- **Engine 池（`gateway.engine_pool.size>0` 时）**：gateway 监督的 detached engine 进程（不是 node/hub）；routing.json 由 gateway 唯一写者，缺省 stop/restart（handoff）保池待新平台 adopt，`--stop-nodes` 才 terminate owned（adopt/external 永不杀）。平台层 graceful-first：停止方先经 `/platform/rpc gateway.shutdown` 让平台进程内跑到 `poolSupervisor.stop()`（owned-only）再退；强杀回退仍在（`platform.drain.skipped`）。**池禁用清扫**（`pool-supervisor.ts:sweepDisabledPool`）：size=0 / 移除后按上一纪元 routing.json manifest 清扫遗留 detached engine——owned → deactivate → 宽限 → 强杀兜底；external 永不杀；pid 复用只清状态文件。见 [ADR-106](../adr/ADR-106-engine-pool.md) 与 [tools.md](tools.md#engine-exec)。

## 外部存活看门狗（可选监督）

- `gateway.supervise.enabled` 缺省**关**：探活分不清「僵死」与「过载」，宁可让过载自己缓过来；外部 systemd / k8s 已做同一件事时也不必开。
- 显式开启后由**父进程**探活 node 子进程 `/health`（子进程主线程停摆时进程内定时器全停，只有父进程能推进）：2s 周期 / 2s 超时 / 连续 3 次失败判僵死 → SIGKILL → 重新 spawn；退避 1s→60s，连续 5 次探活成功退出退避；每小时重启上限 5，超限停手报错。stop/restart 期间、未就绪节点不探活（看门狗在 stop 时**先停**，不论 keep）。
- watchdog 只覆盖被监督 node 族；本地 hub 崩溃不自动 respawn（node 出站退避重连兜底，hub 须手工 hub start 或 gateway restart 拉起）。
- 状态落盘 `<dataDir>/platform-watchdog[-<instance>].json`；`gateway status` 显示最近探活与重启计数。

## 分段启动与错误域隔离

- 平台「能接请求」不等任何节点：spawn 判定（phase A）做完就监听、写 `platform.pid`，就绪等待（phase B）在后台并发结算。
- 每个节点一台独立状态机：`starting` / `ready` / `failed` / `adopted` / `external`；`failed` 必须带原因与时刻。「节点没起来」是**可见状态**，不是被跳过的日志。
- 一个节点慢、起不来、启动中退出、身份不符、运行期崩溃，**只影响它自己**：平台继续服务，其它节点照常就绪。就绪上界是常量（180s），超时只标该节点。
- node 监听地址解析 / 探活共用叶模块 `node-listen.ts`：「活进程自己写的地址」优先于配置推导（仅记录活着且 node_id 不冲突时采用），runtime 侧健康订阅与 CLI 共用同一份实现。

实现细节：日志行格式、`nodes.json`、端口占用与句柄继承的坑、Windows 计划任务 / systemd
跑法，见 [operations/GATEWAY.md](../operations/GATEWAY.md)。