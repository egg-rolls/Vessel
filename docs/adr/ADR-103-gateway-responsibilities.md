---
adr: 103
title: Gateway 的职责边界（四组能力 / 明确不做 / 单点预算）
status: accepted
date: 2026-11-14
related: [100, 101, 102]
tags: [gateway, platform, node, hub, auth, ticket, tls, operations, single-point]
---

## ADR-103：Gateway 的职责边界

- **状态**：accepted（2026-12-03 main 裁转正，Reconcile R1/R2 据实修订评审毕 98392a5f；原 proposed）。§上下文 的前五条是 owner 已拍的既定前提，本 ADR 的任务只是把它们
  写成**可引用的边界**（避免每个版本重新讨论一次）。§决策 2 的「不做」清单、§决策 3 的
  「单点预算」、§决策 5 的「重评估触发条件」是本次新增，owner/main 确认转 accepted（2026-12-03 main 裁；§3 D1 不反代前提 + §4 票据机制两处现态偏离经 Reconcile 据实修订/明确边界，以 Reconcile 为准，原 proposed 文本不删宪法 10.5）。
  本 ADR 不推翻 ADR-100 / ADR-101，只补上它们没写的**能力归属**。

- **上下文**：
  - 四层拓扑见 [topology.md](../architecture/topology.md)：Platform Gateway 8642（UI 宿主 +
    `platform.*` 只读 RPC）、Node 8644（公司 runtime 与数据）、Hub 8643（仅 node→hub 出站）、
    Supervisor（平台进程 spawn node/hub 子进程）。**Gateway 不反代 Node**——UI 直连 8644。
  - 8642 今天的全部职责只有三件事：静态资源、`GET /health`、`POST /platform/rpc`
    （`packages/serve/src/platform/server.ts:4`、`:25`、`:113`、`:148`）；对外只读方法只有 5 个，
    契约已冻结（`packages/serve/src/platform/rpc.ts:15-28`）。
  - 8642 的平台层**内存态只有 `registry.lastSeen`** 一个 Map
    （`packages/serve/src/platform/registry.ts:80`、`:84`）；健康探测是按需的，单次上限
    1000ms（`registry.ts:13`），没有后台巡询、没有缓存、没有熔断。
  - handoff 已落地：`gateway restart` 保留 node/hub 交由新进程 adopt
    （`src/gateway/handoff.ts:1-18`、`src/gateway-command.ts:2323-2348`）；**监听必须晚于
    spawn 子进程**，否则 socket 被子进程继承（`src/gateway-command.ts:2181-2186`，
    真实事故，`f539f7a6`）。
  - 8642 的可抛弃性是**量过**的：结构性不可达窗口 0.2–0.6s，目标预算 ≤2.5s
    （`docs/dev/research/zero-downtime-c-and-worker-split.md:31`、`:159`）。
  - per-node token 等于「公司钥匙」，撤销只能换 token；但**今天浏览器拿到的是 token 原文**：
    `platform.nodes.credentials` 对回环浏览器直接返回明文（客户端取用见
    `apps/web/src/gateway/bootstrap.ts:106-112`），平台侧鉴权在未配置 token 时「仅回环放行」
    （`packages/serve/src/platform/auth.ts:53-62`）。这条路径与既定原则直接冲突——原则要求
    钥匙不出服务端，现状是钥匙交给浏览器进程。

- **决策**：

  **1. 四组能力，逐条归属（其余一切不属于 gateway）**

  | 组 | 能力 | 归属说明 |
  | --- | --- | --- |
  | A 生命周期 | 枚举/启停/重启 node·hub·平台自身、健康探测、熔断、孤儿收养、版本闸门、单写者 | 已在 `src/gateway-command.ts`、`src/gateway/node-supervisor.ts`：adopt 三判据（`gateway.pid` 三元组）、readiness 20s、node stop 5s（`node-supervisor.ts:34-35`）、平台 stop 上限 10s（`gateway-command.ts:2038`）、实例锁（`gateway-command.ts:519-605`）。**熔断与版本闸门尚无** |
  | B 对外暴露 | TLS 终止、鉴权、**给浏览器签短时节点票据**、Origin 白名单、限流、审计 | 今天只有 Origin 白名单与两种鉴权模式（`platform/auth.ts:53-62`、`platform/server.ts:101-107`）；TLS/限流/审计/票据**全缺**（`PlatformGatewayOptions` 无 tls 字段，`platform/types.ts:41-66`） |
  | C 连接与发现 | 节点注册表权威源、多节点路由查询、hub 配对、重连契约归客户端 | 权威源是 `<dataDir>/nodes.json`（原子写、0600，`src/gateway/node-registry.ts:4`）；8642 只是只读视图，且 **`gateway reload` 不重载 registry**（`docs/versions/CURRENT.md:172`）；重连/退避**由客户端库负责**，不进 gateway |
  | D 运维 | 日志聚合、指标、升级编排、备份巡检 | 节点日志已按 `<dataDir>/gateway/node-<name>.log` 落盘（`node-supervisor.ts:128`）；聚合、指标、编排、巡检**全缺**，8642 连 `/platform/metrics` 都没有（`server.ts` 只有 `/health` 与 `/platform/rpc`） |

  **2. 明确不做（写死，不再逐版讨论）**
  - **不持有 agent 运行态**：run/session/turn 的状态只在 node 进程里。gateway 重启不得影响
    任何正在跑的 run——这正是 handoff 存在的原因。
  - **不拥有会话数据**：8642 不落会话、不落消息、不做数据迁移与校验和。
  - **不做调度**：不做节点选择、负载均衡、亲和性、失败重试路由等「选谁跑」的算法；C 组只提供
    **查询**（谁 up、版本多少、`last_seen` 何时），选择留给调用方。
  - **不反代会话数据**。若将来必须反代（P3 之后才谈），必须**流式透明**：SSE 原样透传，
    禁止把事件流降级成轮询、禁止在 gateway 落缓冲区。任何「先收全再转发」的实现一律否决。

  **3. 边界原则：可以抛弃、可以做单点，但单点必须可重启且预算 ≤2.5s**
  - 「可抛弃」= 任意时刻 SIGKILL 8642，恢复后不得丢数据、不得让 UI 进入不可恢复状态。
    当前成立，因为平台层内存态只有 `registry.lastSeen`（`registry.ts:80`），丢了只让
    `last_seen` 从 null 重新长回来。
  - 「可以做单点」= 允许 8642 成为 UI 唯一入口，**前提**是重启停机窗口 ≤2.5s，且能被
    `gateway restart` 一条命令完成。这条预算是**门限**不是愿望：超过 2.5s 就必须先补
    drain/预热，再谈把更多职责压上去。
  - 推论：**任何把「不可重建状态」写进 8642 的改动都自动违反本 ADR**，review 时明确否决，
    或新开 ADR 重定预算。

  **4. 浏览器拿到的必须是票据，不是 token**
  - 新能力项：8642 签发**短时节点票据**（TTL 60s、`aud=node_id`、单次使用、绑定 Origin），
    浏览器凭票据访问 8644，由 node 校验票据而不是 per-node token。
  - 签发点必须在 gateway（唯一知道「谁登录、能看哪些 node」的地方），校验点必须在 node
    （不要绕成 gateway 代校验再透传，那会变成数据面依赖）。
  - 撤销模型不变：票据天然短命，token 泄漏仍只有换 token 一条路——与 topology.md 一致。
  - 迁移约束：票据上线后 `platform.nodes.credentials` 必须**停止返回 token 原文**（改返回
    票据，或在不支持时返回 `ticket_not_supported`）；新旧两条路并存等于没修。

  **5. C 档（gateway standby 轮换）的重评估触发条件**
  - 现状：C 档 no-go（`docs/dev/research/zero-downtime-c-and-worker-split.md:19`），收益只是
    8642 的 0.2–0.6s 不可达，成本 3–4 人日 + 两实例写者仲裁（同级文档 `:169`）。
  - **触发条件（全部可判定，满足任一即重开）**：
    - (a) B 组落地后 8642 成为**唯一**对外入口（UI/TUI/API 都不再直连 8644），即「8642 挂了
      = 产品不可用」；
    - (b) 单次 `gateway restart` 实测 p95 停机 >2.5s（重启前后各 100 次 `GET /health` 采样）；
    - (c) 8642 上出现**不可重建状态**（违背决策 3 推论：会话缓存、票据私钥热态、长连接注册表等）；
    - (d) 对外承诺 SLA ≥99.9%（每月 ≤43min，部署频次 × 0.6s 已不可忽略）。
  - 未满足以上任一条件时，**禁止**把 standby/Hot 交接当「架构升级」推进——那是净亏。

- **后果**：
  - 正面：能力归属一次写清，后续版本只在矩阵里挪状态，不再重开「gateway 要不要管运行态」；
    票据把「钥匙下发浏览器」这条真实冲突关掉；单点预算给出可验证门限（2.5s），让「继续加
    职责」变成有代价的决策。
  - 负面：票据需要 node 侧新增校验路径（跨仓库改动，协调成本高）；「不做调度/不反代」会
    明确拒绝若干便利需求（多节点自动选优、统一 SSE 入口）；2.5s 预算需要长期回归基线，
    目前**还没有这条 benchmark**。
  - 遗留：本 ADR 不改代码。能力矩阵与落地顺序见
    [gateway-capabilities.md](../architecture/gateway-capabilities.md) 与
    [gateway-plan.md](../dev/research/gateway-plan.md)。

- **替代方案**：
  - **A. 保持「gateway 什么都管」**（守护 + 反代 + 调度 + 数据代理）：把 run 状态与会话数据
    拉回 8642 会让它从「可抛弃」变成「不可重启」，handoff 立即失效，S1 那条 drain 路线也
    失去意义。否决。
  - **B. 干脆去掉 8642**（UI 直连 8644，浏览器存 token）：省一个进程，但 (1) 每家公司各一个
    token 进浏览器，撤销只能挨个换；(2) 跨公司视图没有落点；(3) 平台升级要逐节点升级。
    否决——但它说明 8642 的价值只在 B/C/D 三组，A 组是成本不是卖点。
  - **C. 现在就做 C 档 standby**：收益 0.6s，成本 3–4 人日 + 双写者仲裁风险，而 UI 侧真正的
    断点是 node 上的 run（那是 S1 的事）。否决，并给出触发条件（决策 5）以便将来翻案。
  - **D. 票据改成「gateway 代校验后透传」**：gateway 会变成数据面必经点，直接违反决策 2 的
    「不反代会话数据」，并把 8642 变成 run 的 KPI 依赖。否决。

---

## Addendum（2026-12-01，backend-steward 起草，main 评审落盘，owner 确认转 accepted 时 reconcile）

> 本 ADR 状态 proposed（非 frozen），按 architect 会签 nuance：proposed 稿 acceptance 前可正常修订/注记，
> 「errata」术语本为冻结稿；本 Addendum 是现态精化注记，非结论推翻。owner 转 accepted 时须 reconcile 下列现态。

**1. adopt 判据写实（C2，N1 判活身份单源，C1 批 main HEAD aab76d23）**

决策 1 A 组「adopt 三判据（`gateway.pid` 三元组）」措辞精化：
- **adopt/up 判活方向**现单源 `isLiveOwnedRecord(record, {bootTime?, toleranceMs?})`（`src/gateway/pid.ts`，
  = `isProcessAlive(pid) && !isBeforeBoot(started_at, opts)`，dead/pre-boot 两道闸，零网络探测，
  复用 `collectGatewayState`/`classifyGatewayRecord` 身份核精华）。**防断电/重启后 PID 被无关进程复用**
  （stale record started_at 早于 bootTime 不得判活；canary 实证 adopt 错进程→node_unreachable，C1 修后 spawn 非 adopt）。
- 六消费方全派生（一行级）：supervisor `claim`/`external`/`carried`/`beginHub` + CLI `respawnDownNodes`/`nodes remove`。
- **kill 方向 `recordOwnsPid` 三元归属复核（pid+started_at+node_id/hub.lock）不变**（更严，不同 concern，各自单源，不引叶）。
- 原「三元组」措辞指 kill 归属复核；adopt 方向非三元而是身份核单源。`gateway-lifecycle.md` :25/:46 已写实（C1 随批）。

**2. 残留裸 PID 副本收敛路线图（宪法第十五条 15.5 消副本类不永久化）**

C1 立核心 adopt 单源为第一步；N1 原清单外残留裸 PID 副本（`gateway-command.ts liveNodeSurvivors:712` handoff 幸存判定 +
stop 报告 :1656/:1686 + 广 CLI 族 node-command/hub-command/fleet ps/restart/federation-peer/doctor-fleet/node-listen/daemon）
**续卡批逐一定性收敛**（fix/q-pid-residual-converge）：adopt/up 方向→派生 `isLiveOwnedRecord`；kill 方向→`recordOwnsPid` 不动；
异 concern（纯进程存在探测非 ownership 判活）→文档化论证为何不收敛。残留不收敛即 band-aid 留债（用户最优原则），分期非 band-aid。

**3. D1 现态偏离注记（proposed 前提 vs 0.58 现态，owner reconcile）**

上下文「**Gateway 不反代 Node**——UI 直连 8644」与 0.58 代理默认 ON（`topology.md:26/56-58`）存在现态偏离。
注记防后续评审引用 proposed「不反代」前提误判现态合规。**owner 确认转 accepted 时须 reconcile**：
核 0.58 代理语义是否同「反代会话数据」concern（决策 2 禁的是会话数据反代/缓冲降级，代理若为出站/联邦控制面则不同 concern），
据实修订前提或明确边界。本 Addendum 不预设结论，仅诚实注记偏离候 owner 裁。

**4. 票据×credentials 降级关系注记（决策 4 票据机制现态偏离，L1-02a，重锚 `serve/platform/rpc.ts:205-227`，owner reconcile）**

决策 4「浏览器拿到的必须是票据，不是 token」（§决策 4：8642 签发短时节点票据 TTL 60s / `aud=node_id` / 单次使用 / 绑定 Origin，浏览器凭票据访问 8644；迁移约束「票据上线后 `platform.nodes.credentials` 必须停止返回 token 原文」）与 0.58 现态存在偏离——**票据机制被替代路径消解**：
- 0.58 代理接管 browser→node 数据面（`/nodes/<node_id>/` 前缀，代理默认 ON），浏览器不再直连 8644 拿 node 凭据。
- `platform.nodes.credentials`（`serve/platform/rpc.ts:205-227`）**代理开启时降级为 CLI / 本地自动化专用**：必须出示平台 token（`mode === 'token'`），回环 socket 不再构成理由（`proxyEnabled || !unconfiguredLoopback` ⇒ 非 token 客户端 401 `platform_token_required`）。注释明示「代理已开启，浏览器不需要也不应该拿 node token——数据面请走 `/nodes/<node_id>/` 前缀」。
- ⇒ 决策 4 迁移约束的**目标**（浏览器不拿长期 node 凭据，关掉「钥匙下发浏览器」冲突）已由**代理路径达成**（浏览器走代理数据面 + credentials 代理 ON 降级 CLI 专用），**票据机制本身（8642 签短时票据）未实施但目标被替代路径消解**。无代理部署（`gateway.proxy_nodes: false`）保持逐字旧行为（含 0.55.1「未配置 token ⇒ 回环放行」迁移安全）。
- **owner 确认转 accepted 时须 reconcile**：核决策 4 票据机制是否仍需要（代理路径已消解浏览器凭据冲突，票据或为冗余新增面），据实修订决策 4 或明确「代理 ON 降级 / 无代理旧形态」边界。本注记不预设结论，仅诚实注记现态偏离候 owner 裁（同 §3 D1 风格）。

**5. status 转正候 owner（L1-02b）**：本 ADR status=proposed，转 accepted 属 acceptance 批准（owner/main 裁，architect-steward 不自转正——角色③不批准）。现态精化注记（§1-4）已备 reconcile 材料；owner 确认转 accepted 时须 reconcile §3 D1 不反代前提 + §4 票据机制替代消解两处现态偏离，据实修订前提/决策或明确边界后转正。

## Reconcile（2026-12-03，architect-steward 据实修订，main 裁转正前置）

> main 裁（L1-02b 转正前置）：候 architect reconcile §3 D1 + §4 两处现态偏离据实修订毕→main 裁转正 accepted。本节据实修订前提/决策并明确边界（proposed 稿 acceptance 前修订，Addendum :116 nuance；非结论推翻，乃 proposed 前提随 0.58 现态演进之写实）。原前提/决策文本不删（宪法 10.5 历史追加），以本 Reconcile 为准。**转正批准仍归 main（角色③不批准）**。

**R1. 上下文前提「Gateway 不反代 Node——UI 直连 8644」据实修订（D1，0.58 代理默认 ON）**

- **现态**（topology.md:26/56-58 亲核）：node 数据面**默认经平台代理** `/nodes/:nodeId/**`（HTTP+WS），平台把 Authorization 覆写为 node token，**node token 不出网关**；`gateway.proxyNodes: false` 显式回退直连（老路径，node token 交回浏览器）。默认 ON 证据 `gateway-command.ts`（`proxyNodes !== false`）。
- **前提修订**：原「Gateway 不反代 Node——UI 直连 8644」→「**Gateway 默认流式透明代理 node 数据面（node token 不出网关），proxyNodes:false 显式回退直连**」。
- **决策 2「不反代会话数据」精化（核心禁令仍守，非推翻）**：决策 2 原文预留「若将来必须反代（P3 之后才谈），必须**流式透明**：SSE 原样透传，禁事件流降级轮询、禁 gateway 落缓冲区，任何『先收全再转发』一律否决」。0.58 代理**满足此流式透明条件**：WS 代理（`proxy-ws.ts`）自打心跳 + 双端有界水位（backpressure flow control，**非「先收全再转发」缓冲区**），HTTP+WS 原样透传；代理策略唯一来源 `proxy-config.ts`（目标只来自注册表 / 路径·方法·RPC 白名单 fail-closed：`/v1/local/**`、`/v1/federation/**`、进程生死方法永远拒绝 / 每项上限 `DEFAULT_PLATFORM_PROXY_LIMITS` / 鉴权共用 `dataGate`）。⇒ **决策 2 核心禁令（禁缓冲降级 / 先收全再转发）仍守**；流式透明反代是决策 2 预留的解禁条件，0.58 已实施满足，非违背。决策 2 精化为：「**禁缓冲降级 / 先收全再转发；流式透明反代允许（0.58 代理默认 ON 满足条件）；不拥有会话数据（代理流式转发不落会话 / 消息 / 不做迁移校验和）仍守**」。
- **明确边界**：代理白名单 fail-closed（`/v1/local/**`、`/v1/federation/**`、`gateway.shutdown` 等进程生死方法拒绝）；目标地址只来自注册表（客户端只提供 node_id）；鉴权与 `/platform/rpc` 共用 dataGate；有界水位是瞬态 flow control 非持久缓冲；Gateway 不拥有公司 runtime 数据（决策 2「不拥有会话数据」不变）。proxyNodes:false 老路径逐字旧行为保留（含 0.55.1 未配置 token 回环放行迁移安全）。

**R2. 决策 4 票据机制据实修订（票据面默认路径退役，老路径保留条件成文）**

- **现态**：代理默认 ON 路径下浏览器走 `/nodes/:nodeId/**` 数据面，平台代注入 node token，**node token 不出网关**——浏览器只需平台 token，never sees node 凭据；credentials 代理 ON 降级 CLI 专用（`rpc.ts:205-227`）。
- **决策 4 目标已更彻底达成**：决策 4「浏览器拿票据不是 token」的目标（关「钥匙下发浏览器」冲突、钥匙不出服务端）由代理路径**更彻底达成**——node token 完全不出网关（比短时票据给浏览器更严：票据仍是 node 凭据交浏览器，代理是 node 凭据永不出网关）。
- **决策 4 修订（票据面退役 / 保留条件）**：
  - **默认代理路径（proxyNodes ON）：票据机制退役**——浏览器不需任何 node 凭据（票据或 token），8642 签短时票据成为**冗余新增面**（反过度 / 宪法 10 勿增实体），不实施。决策 4「浏览器拿票据」→「**浏览器走平台代理数据面，node token 不出网关，浏览器只持平台 token**」。
  - **proxyNodes:false 老路径（显式回退）：保留条件成文**——浏览器直连 node 需 node 凭据，credentials 返回 token 原文（已知冲突，老路径逐字旧行为保留）；票据面**若未来实施**可关老路径冲突（短时票据替代 token 原文），但老路径是显式回退非默认、票据未实施，**保留为老路径可选增强非默认必需**。迁移约束「票据上线后 credentials 停止返回 token 原文」→「**代理 ON credentials 降级 CLI 专用（已落）；老路径 credentials 返回 token 原文为保留回退已知冲突，票据若实施则老路径改返回票据**」。
- **明确边界**：票据面退役仅指默认代理路径；老路径票据保留条件成文（可选增强）；node token 不出网关是默认路径硬边界（代理覆写 Authorization）；credentials 降级 CLI 专用（代理 ON）已落 `rpc.ts:205-227`。

**R3. reconcile 毕报 main 裁转正**：本节据实修订前提（R1）/ 决策（R2）并明确边界毕，§3 D1 + §4 票据两处现态偏离 reconcile 完成。**报 main 裁转正 accepted**（角色③不批准，转正批准归 main）；main 裁毕 backend-arch 录 registry L1-02b 闭。

> **转正落（2026-12-03）**：main 评审 98392a5f Reconcile 毕**裁转正 accepted**（R1 前提据实修订认 + 决策 2 核心禁令仍守非推翻认 + 决策 2 精化认 + 边界认；R2 票据默认路径退役认 + 决策 4 修订认 + 老路径保留条件成文认 + 迁移约束认；R3 宪法 10.5 原文不删历史追加以 Reconcile 为准认）。status 字段 proposed→accepted 已落（architect-steward 执行 main 裁，非自批准——角色③转正批准归 main 兑）。backend-arch 录 registry L1-02b 闭（main 已转）。

