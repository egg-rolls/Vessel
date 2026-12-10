---
adr: 109
title: 常驻实例存活可见性：A 档复用 R-33 钩子、B 档不写盘
status: accepted
date: 2026-12-10
accepted_by: architect-steward（过闸 2026-12-10T03:46:55Z·落号 109）
related: [R-36 q-instance-liveness-visibility, R-33 q-engine-availability-invariant, R-26 q-node-fault-domain, ADR-106]
tags: [liveness, observability, event, constitution, read-only, fault-domain]
---

# ADR-109 常驻实例存活可见性（R-36）

> 由 ops-metrics-lead 起草（2026-12-10·R-36 换体复核后）·architect-steward 落号 109＋过闸。
> PM 2026-12-10 撤回原「免 ADR」裁定（「无选择题」不成立）；main 同日三裁（A 档归 backend-steward、
> R-33 先合、B 档降级不写事件）。本 ADR 只记这两个决定，不重开机制设计。
> **过闸核**（architect）：背景 1 平台前台进程无 EventStream 我实测（gateway-command.ts／pool-supervisor.ts
> `grep -c EventStream`＝0·node 进程消费点 bootstrap.ts:645 createLifecycleNotifier）⇒原位发事件必然新增 sink·
> 「零新增」不成立属实；决定 1 onStateChange 钩子在 R-33 在途分支（main 未合·前置 R-33 先合认）；
> 决定 2 B 档不写盘合宪法 03/04（fleet-inventory.ts:25／node-supervisor.ts:622 只读亲核）·负控 22 文件 mtime/size 逐一相同实测 PASS。

## 背景（为什么必须做决定）

drill 实例 `8664` 2026-12-10 无因死亡：health 000、无监听进程、config 完好、**没有任何事件**
——「常驻实例死了」这一类事故当时没有任何承接方。卡 R-36 初稿设想「在 `pool-supervisor`
的 `alive → dead` 转移处 publish 一条，零新增通道」，复核发现两处前提与代码实态不符：

1. **接入点所在进程没有事件流**：`pool-supervisor` 由 `src/cli/commands/gateway/gateway-command.ts:4243`
   创建于**平台前台进程**，该进程无 `EventStream`（`grep -c EventStream` 两个文件均 0 命中）；
   `createLifecycleNotifier` 的唯一 `EventStream` 消费点在 `src/runtime/bootstrap.ts:645`（node 进程）。
   ⇒ 原位发事件**必然新增 sink／通道**，「零新增」不成立。
2. **`EventStream` 与观察者不同进程**：真正能「代述」的位置必须同时满足「周期性观测该实例」＋
   「持有事件流」。当前只有 **node 进程内的 child supervisor** 满足；`pool-supervisor` 不满足。
3. **B 档与宪法面冲突**：查询径明文只读——`fleet-inventory.ts:25`「只读：不 bootstrap、不写锁、
   不 spawn/停止任何进程、不写索引」、`node-supervisor.ts:622`「只读探测（fleet inventory probe）
   传 false：查询不写盘（宪法 03/04 同口径）」。而初稿 B 档要求「首次查询发现 down ⇒ 补写一条事件」。

## 决定 1（A 档·有周期观察者）：复用 R-33 钩子，**不自建触发点**

- 触发点＝R-33 在途分支已提供的 `onStateChange?(event: EngineAvailabilityEvent)`
  （`pool-supervisor.ts:82`／`tools-engine/supervisor.ts:51`，注释原文「装配层接 noticeBus/事件流，
  fail-loud 非仅 logger」；失败种类 `timeout | exit | start_failed`，`availability.ts:21`）。
- R-36 只补 R-33 事件里缺的四个语义：`instance_id`、`observer`（`supervisor`/`watchdog`）、
  `observed_at` 与 `died_at` 分列、`died_at` 允许数值（探活节拍上界 5s）但**必须**与 `observed_at` 区分。
- 前置：**R-33 钩子先合入**；归属 **backend-steward**（装配层接线与其同批文件，避免两人改同一文件）。
- 明确不做：不在同一文件加第二条触发点（两个触发点将来必然在时序上打架：谁先发、发几次）。

## 决定 2（B 档·无周期观察者）：**不写盘**，只做显式输出

- 查询径发现 `down` 时**只输出**：`observed_at`（查询时刻，权威源＝查询返回的 `as_of`）＋
  `died_at: unknown`（**字段必须在，不得省略成空白**）＋`observer: query`。
- **不产生事件、不写索引、不改 fleet 状态**。负控：**查询后 fleet 状态与文件 mtime 不得变化**。
- 理由三条：(a)「查询不写盘」是花代价换来的宪法原则，为一个诊断事件破例，等于承认「理由好听就能破
  原则」；(b) B 档的本质是**承认不可知**——把 `died_at: unknown` 显示给查询者就已达成目的；
  (c) 落盘真正的代价不是一行 JSON，而是把**高频查询径**变成有副作用路径（并发、锁、写放大）。

## 决定 3（配套·非新裁决）：历史记录交运维工具

`died_at: unknown` 只解决「此刻可见」，不解决「事后能查」。历史由**运维工具**（宪法 §4.7.1 运维
工具类）自行记录（`observed_at`／`instance_id`／`state`／`died_at: unknown`），**不入判据**、不写成
fleet 状态。实现：`docs/dev/ops/scripts/instance-liveness-probe.py --record`（默认关闭，只读机检；
实测 2026-12-10 生产查询前后 22 个文件 mtime/size 逐一相同 ⇒ 未写盘）。

## 被否决的备选（留档，防重复提案）

1. **在 `pool-supervisor` 加第二触发点** —— 与 R-33 同文件；且该进程无事件流（见背景 1）。
2. **用 R-26 `node.reachability_changed` 顶替** —— 该事件 live-only、不落盘、重连不重放
   （`packages/serve/src/platform/reachability.ts:21`），且观测对象是**连通性**而非 pid 级死亡
   ⇒ 不满足「死时必留事件（留证）」。
3. **查询径写审计事件** —— 破宪法 03/04（见背景 3）。若将来要做，须先过宪法层，另立卡。

## 后果

- 「死时可见性」分两档，且**档位由观察者模型决定**，不由实现心情决定：有观察者 ⇒ 数值
  `died_at`（事件内自洽滞后 ≤5s·非端到端·见下「A 档时延口径」）；无观察者 ⇒ 永远 `died_at: unknown`。
- UI 必须**显式渲染 unknown**：字段缺省渲染成空白会让读者以为「还没采到」，而事实是「永远采不到」。
- 验收机检：`liveness-event-check.py`（A 档六项：存在性/四字段/observer 自述不得冒充代述/died_at
  存在性与语义/时延）＋ `instance-liveness-probe.py`（B 档：显式 unknown＋mtime 不写盘负控）。
  两者均为只读运维工具，**不构成验收依据**（验收须人核）。
- **A 档时延与 died_at 语义澄清（architect-steward 裁 2026-12-10·R-36 判件·详见 reports §8–§11）**：
  - **5s 常量真身**：`src/gateway/lifecycle-notice.ts:297 INSTANCE_LIVENESS_MAX_LAG_MS=5_000`（探活节拍上界·
    `src/gateway/pool-supervisor.ts:108 DEFAULT_PROBE_INTERVAL_MS` 同口径）是 **died_at↔observed_at 事件内自洽
    滞后界**（`:309-311` >5s⇒unknown），**非端到端 kill→事件界**。事件驱动实现两值同源恒≈0⇒该自洽检恒真·
    **不构成端到端证据**（E6）；端到端由机检 `--t0-ms`（E6b）检。
  - **端到端靶 ≤5s＝已达标（单时钟实测 ~0.8s·§11 更正）**：事件码段（检测→持久化）3ms；端到端单一 Windows 时钟
    三轮 799/715/857ms＋70s 长驻 UTC 903ms ≪5s。**原「~7.2s 未达标」系 WSL↔Windows 跨时钟伪影**（kill 脚本 T0 取
    WSL `time.time()`·事件 ts 取 Windows `Date.now()`·偏移 2–9s 抖动＋验证开销·决定性反证同脚本 `gone_after_ms=−6265`），
    **非检测延迟**——Bun `proc.exited` 真死亡即 resolve（`Get-Process` 差 50–100ms·stdio EOF 假说经六装配＋孙进程继承对照否决）。
    **检测延迟缺陷不存在·延迟修复腿取消**；E6b 假红候 M1（ops 统一单时钟·禁 WSL T0·取不到就拒·机检印 `clock=`）重基转绿。
  - **died_at 目标语义＝真退出时刻 OR unknown**（裁§10/§11·别名缺陷独立于延迟）：当前 died_at＝检测时刻且
    **≡observed_at 恒等**（`src/runtime/bootstrap.ts:490 observedAt=event.at`／`:491 diedAt=last_failure.at`·
    独立字段源但值恒等）⇒**零独立信息＝observed_at 别名**⇒负控②「不得把 observed_at 冒充 died_at」语义面不满足
    （字面 no-copy 满足）。**不接受恒等当近似诚实**（即使差 ~0.1–0.2s 恒等仍是别名）。目标：**M3** 用 bun:ffi
    `OpenProcess`（spawn 时开持有）/`GetProcessTimes` 捕获**真退出时刻**写 died_at（≠observed_at·差 ~0.1–0.2s 物理正确·
    负控②真满足）；真值不可得/非 Windows/开句柄失败⇒字符串 **unknown**。检测卡 `q-child-exit-detection-latency`
    **rescope 为 M3 died_at 真退出捕获 only**（延迟腿取消·优先级不降·阻 R-36 全靶）。修复前 interim died_at=unknown。
  - **事件层 PASS（除 died_at 语义外）**·端到端 5s 达标（单时钟）·E7（同值）WARN／E8（died_at≠observed_at 否则 FAIL）候 M3·
    B 档靶仍红·生产面未验·未入 main；合入序 R-33→M3→R-36。