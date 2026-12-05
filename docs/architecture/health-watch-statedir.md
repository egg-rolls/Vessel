---
title: 健康/活动订阅 watcher 与 stateDir fleet 隔离（doc-subscription 宿主侧）
kind: current
triggers: [health watch, node-health-watch, agent-activity-watch, stateDir, fleet 隔离, 双舰队碰撞, 快照契约, 订阅迁移, resolveDefaultStateDir, peer_not_found, last-writer-wins, health 订阅, 活动订阅, watcher 节拍, 多写者碰撞, doc-subscription-state-migration, probe retry, 二次确认, pending_down, probe_retry, down_confirmed, failureThreshold, body deadline, resolveIsolatedConfigRoot, skipped_isolated, 迁移隔离]
paths: [src/runtime/node-health-watch.ts, src/runtime/agent-activity-watch.ts, src/runtime/doc-subscription-state-migration.ts, plugins/context/doc-subscription/src/config.ts, src/plugin/plugin-config.ts, src/runtime/bootstrap.ts, src/data/data-paths.ts]
---

# 健康/活动订阅 watcher 与 stateDir fleet 隔离

> doc-subscription **宿主侧** watcher 架构叶（q-health-subscription / q-sub-unify-p1 /
> q-sub-statedir-fleet-collision）。插件侧订阅语义（subscribe 工具 / BeforeLlm hook /
> script 源 / 信任边界）见 [subscription-scripts.md](subscription-scripts.md)，本页不复制；
> 这里覆盖宿主知识（node 在哪里 / 联邦凭据 / 周期探测）与 **stateDir 单源解析 / fleet
> 隔离 / 存量迁移**。O3：watcher 另提供只读 `stats()`（up 率 + 探测延迟分位桶，
> **分布非 per-target**），经 metrics live 面导出，见
> [observability-metrics-export.md](observability-metrics-export.md)。

## 分工：插件拥有订阅语义，watcher 拥有宿主知识

- **插件**（doc-subscription）：subscribe add/remove/list/inspect、per-session 游标
  （notified_rev）、BeforeLlm 变化通知（`vessel:notice`，scope health/agent）。读快照、
  比签名、发通知——与文件订阅同一投递路径。
- **宿主 watcher**（`node-health-watch.ts` / `agent-activity-watch.ts`，装配
  `agent-assembly.ts` 建）：周期探测**被订阅的**目标，把快照原子写到 stateDir 下。
  health watcher 探 node 可达性 / version / started_at（重启检测）；agent watcher 双流
  事件驱动（agent.* 白名单 + run.* 终态）折叠活动事实。
- 为什么不是事件驱动（health）：gateway 代理转发失败才打日志事件，非周期探活；平台
  registry probeHealth 按需无节拍。故驱动 = **需求驱动的周期探测**：每 tick 先扫订阅
  状态文件，无 health 订阅 ⇒ 零探测开销；有订阅 ⇒ 只探被订阅目标。

## stateDir 单源解析（A1，宪法 15.5 一处解析两处消费）

缺省 stateDir = **`<dataDir>/subscriptions`**（fleet-aware），单源缺省解析函数
`resolveDefaultStateDir(dataDir)`（`plugins/context/doc-subscription/src/config.ts`）。
`parseDocSubscriptionConfig` 缺省派生自实际解析的 dataDir（显式 `state_dir`/`stateDir`
配置优先不变）。

**两处消费同一份解析**：插件 install 与宿主 watcher（node-health-watch /
agent-activity-watch）/ agent-assembly friendsOf 都经 `parseDocSubscriptionConfig` 取
stateDir。宿主侧走 **`buildPluginConfigMap` 生效视图**（pluginConfigs 唯一产地，与
install / liveConfig getter 同链，`resolveDataDir(config)` 同口径注入 data_dir）⇒
两侧 dataDir 输入逐字一致，缺省 stateDir 天然同值。**勿用 `pluginConfigFor` 原始视图**
（无 data_dir 注入，缺省改 dataDir 域后两侧会漂移：watcher 回落 env / install 用装配
解析值）。单源缺省解析函数 + 生效视图收敛 = 防修后两副本漂移（architect 会签关键裁）。

dataDir 权威 = 应用层 `resolveDataDir(config)`（config.dataDir > VESSEL_DATA_DIR >
`~/.vessel/data`）；bootstrap 把本 node 解析后的 dataDir 桥接进进程 env（issue-1 隔离）。
每舰队 dataDir 不同 ⇒ 缺省 stateDir 不同 ⇒ 目录归属天然 fleet 隔离。

## 双舰队碰撞（机制 A）与 fleet 隔离根因修

**旧缺省 = homedir 域 `~/.vessel/subscriptions`（fleet-blind）**：同用户多舰队
（production dataDir `~/.vessel/data` + canary dataDir `fleets/canary-data`）缺省 stateDir
同为 homedir 目录 ⇒ 两舰队 watcher 共写同一快照文件。`scanHealthTargets` 读共享
`sessions/*.json` 全部 health 订阅，**无 node/session 归属过滤** ⇒ canary watcher 扫到
production 订阅；`snapshotPath` 逐字同口径 ⇒ 同文件 **last-writer-wins**。

碰撞表象（probe 92a5fee1 定谳）：production 解析成功写 `reachable:true`；canary
node_id = 目标自身、peers 仅含 production ⇒ `probeFederationTarget` peer.find 无匹配 ⇒
恒 `peer_not_found`（写 false）。20s 节拍链式 re-arm，canary 写恒落后 production ~3.1s
⇒ 每周期 ~17s false / ~3s true ⇒ **~85% 采样见 false**。「稳定 false + 瞬时 true」是
**双写采样错觉非状态翻转**（单进程单 watcher 不可能振荡，振荡本身即双写者证据）。

**根因修 = 缺省改 dataDir 域**（目录归属天然 fleet 隔离，每舰队独写己目录）。**否决 A2**
（快照加写者 node 命名空间 + 读侧择主 / 归属过滤 / 写者锁）：新机制扩面，宪法 10 勿增
实体——跨舰队订阅语义下「谁该探谁」本应由目录归属天然决定，快照不需写者字段。隔离后
`scanHealthTargets` 仍无归属过滤（隔离由目录归属保证，非过滤）。

**A0 即时缓解（运维零代码，已执）**：canary-config.yaml doc-subscription config 加
`state_dir: <canary-data>/subscriptions` 显式 override，热应用生效（watcher stateDir 每
tick live 解析）⇒ canary **watcher** 迁出共享目录（health/agents 快照停写共享面）。
**⚠️ watcher 与 store 热应用语义不同（legacy-write probe 6b72f557 定谳）**：watcher
stateDir 每 tick live 解析（热应用即拾 override），但 **store stateDir 是 install 快照**
（index.ts:226/228 构造期定值；热应用 cli.ts:1318-1349 重建 owner host，:1394-1397 成员
refreshTools **不重建 store**）⇒ pre-A0 启动的 canary node（install 无 override，homedir
缺省）store **续写 legacy homedir session/member** 直到 restart 重 install。故 A0 热应用
只缓解 watcher 快照碰撞，store session 写须 restart canary（换码 A1+install 读 override）
才迁出——**非 production A1 写路径 bug**（production 冷重启写 dataDir 正确）。A1 后缺省即
dataDir 域，override 与新缺省同值（保留作显式优先锚点）。**自指 fed 地址回落不补**（user 裁④）：A1 后 canary 自指场景
自然消失（各回各家目录），真自指罕见 edge，勿增实体。

## 节拍与快照契约

- **节拍**：`DEFAULT_HEALTH_WATCH_INTERVAL_MS = 20_000`（agent watcher 同节拍
  `DEFAULT_AGENT_WATCH_INTERVAL_MS`）。**链式 re-arm**：每 tick 完成后再排下一拍（探测
  耗时不叠 tick），stop 断链；start 即跑一轮（订阅者不必等首拍）。单 tick 目标上限
  `MAX_TARGETS_PER_TICK = 64`（防异常状态文件刷爆）。
- **快照路径**（写端 watcher 与读端插件逐字同口径）：
  `<stateDir>/health/<encodeURIComponent(target)>.json`（health.ts healthSnapshotPath）；
  `<stateDir>/agents/<encodeURIComponent(target)>.json`（agent.ts agentSnapshotPath）。
  原子写（`atomicWrite`，mode 0600，ensureDir）。
- **变化签名**（checked_at 每 tick 刷新但**不进签名**，免每 run 误报；suspect 态
  `pending_down` 诊断字段同样不进签名）：
  health = `reachable/version/started_at/node_id`；agent = `state/presence/last_run_ts/role`
  （'-' 占位）。插件比签名翻转才发通知。
- **探测阶梯**（health 本机 node）：GET /v1/health（匿名）→ 失败且有 token ⇒ Bearer 重试
  → 仍失败 ⇒ GET /health（始终开放，只判可达性）。分路契约 = 形状优先 + 本地 miss peer
  回落：含 '@' ⇒ 联邦地址；bare node_id 先本机阶梯，仅 `error=node_not_found` 且该 id 是
  已解析 federation peer 时回落联邦探测。联邦地址：peer 凭据可得 ⇒ health.get RPC（+
  capabilities.list 取 version）；否则匿名 /health 只判可达性。**body 读纳入同一超时
  预算（G2，q-fed-health-retry）**：fetchJson 的 fetch+json 整段在 withDeadline 内、
  http-client 的 readJson 在请求定时器存活段内（原两处响应头到达即清定时器 ⇒ body 无界，
  重负载下拖长 tick）；body 阶段 abort 同走 timeout 分类。
- **retry + 二次确认（D1/D2，q-fed-health-retry）**：瞬态失败（网络/超时类）不立即
  declare down——tick 内等 `HEALTH_PROBE_RETRY_DELAY_MS = 2_000` 原路 retry 一次（成功即
  消解零通知）；retry 仍失败进 **suspect**：快照保持上次成功事实 + `pending_down:true`
  诊断字段（不进签名 ⇒ 零通知；读端忽略未知字段）；下一既有 tick 二次确认仍失败
  （`HEALTH_FAILURE_THRESHOLD = 2` 连续失败 tick）才写 `reachable:false`（down 通知语义
  不变，确认后仍报）。知识域 miss（peer_not_found / node_not_found / peer_url_missing）
  保持立即 down 不走确认闸；已 declare down 目标后续失败 tick 不 retry（恢复仍是单次
  成功即 up）。零新 config 键、零新周期定时器（retry 等待复用节拍 timers 注入缝）。
  **G1 仪表**：`node_health_watch.probe_retry`（target/delay_ms/recovered/dur_ms/error）
  与 `.down_confirmed`（target/consecutive_failures/dur_ms）结构化 log，误报窗可回溯。
  真死 declare 延迟增量 ≈ +20-25s（通知面非执行面，measure-first 权衡见
  docs/dev/reports/q-fed-health-retry-probe.md §4.3）。
- **secrets live 契约（B1，q-fed-watch-secrets-live）**：options.secrets 是装配层持有的
  单一可变 `{current}` 容器，cli 热应用 fresh 加载后**原子替换** ref.current（勿清空重填，
  中间态空 map 会被探测读到）；watcher 每 tick re-resolve 读同一 ref ⇒ 热应用新增/轮换
  tokenSecret peer 下一拍即拾新（与 getConfig 两输入全 live；15.5 三面单源）。详见
  node-health-watch.ts 头注。

## 存量订阅一次性迁移（A1，user 裁②③）

`migrateDocSubscriptionStateDir`（`src/runtime/doc-subscription-state-migration.ts`，
bootstrap localWrites 闸接线，早于插件 install 与 watcher 起步）：旧 homedir 缺省 stateDir
的存量迁往新 dataDir 域缺省。

- **订阅 = 用户意图保不丢**：`sessions/`（per-session 订阅态）+ `members/`（rotate 成员
  指针，订阅迁移元数据）迁往新目录。**快照 = 派生缓存不迁移**：`health/` `agents/` watcher
  重探重建（user 裁②）。
- **触发条件（fail-closed）**：仅缺省 stateDir（原始配置无显式 state_dir/stateDir）触发；
  显式 override 舰队当前配置非 homedir 缺省，不迁移（A0 canary override 保留）。**注意
  pre-A0 启动 node 的 store install 快照可能仍 homedir（热应用不重建 store，见上 A0 节），
  其 legacy orphan session 可能被本缺省舰队迁移 fleet-blind move（benign，落己目录无碰撞）；
  须 restart 重 install 才迁出（legacy-write probe 6b72f557）**。旧目录 != 新目录且旧目录存在。**幂等**：目的地已有同名文件跳过不覆盖，重复 restart 安全。跨卷
  EXDEV 回落 copy+unlink。
- **legacy 源路随隔离派生单源**（q-migration-legacy-isolation）：`legacy =
  path.join(resolveIsolatedConfigRoot(), 'subscriptions')`（data-paths.ts，与 config
  init / compose fleetIndexPath 同构，判据只此一份）。生产无隔离 env ⇒ 派生逐字 ≡ 旧常量
  `LEGACY_DEFAULT_STATE_DIR`（零回归；常量保留历史锚点 + re-export 零 breaking，不再被
  迁移消费）；隔离跑 legacy 落隔离根，**move + 快照清理同随隔离，零生产 home 触碰**
  （beta.4 smoke moved=8 事故面消除）。**树外即隔离 fail-closed**：树外自定义 dataDir 的
  生产用户不再自动迁 home legacy（文件保留 `~/.vessel/subscriptions` 不丢）；隔离判据
  命中且 home legacy 存在 ⇒ `skipped_isolated` 观测日志（只读存在性零写，留人工迁移线索）。
- **残留清理（user 裁③，谨慎判别不盲清）**：sessions/members **全部迁移成功后**
  （failed===0）才删旧目录 `health/` `agents/` 派生快照子目录（canary 旧写 + production
  旧写，归属无标记但皆派生可重建）；**绝不触 sessions/members**（迁移失败的文件保留旧
  目录，宁残留不丢）；任一失败 ⇒ 跳过清理留旧目录候人工核。manifest 见
  `doc_subscription.state_migration.*` 日志（moved/skipped/failed/cleaned +
  skipped_isolated 隔离观测）。
- **生产纪律**：node restart 自写 dataDir 的代码 routine（forge 勿手动写生产 data）；
  connect 只读模式不触发；best-effort 意外错误只记日志不阻断启动。
