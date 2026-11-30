---
title: Hub 控制面与跨节点 Federation
kind: current
triggers: [hub, federation, control plane, data plane, node, peer, pairing, join code, auto join, registration, derive origins, token, directory, attention, allowlist, hop, cross-node, 联邦, 中枢, 配对, 加入码, 自动加入, 注册表, 派生来源, 目录, 控制面, 数据面, 跨机, 节点互联]
paths: [src/hub/**, src/hub-*.ts, src/federation/**, src/federation-*.ts, packages/config/src/node-registration.ts, packages/serve/src/federation.ts, src/cli/commands/gateway/gateway-command.ts, src/cli.ts, src/node/node-identity.ts]
---

# Hub 控制面与跨节点 Federation
> Stage 4 已落地：目标模型见 [0.34-target.md](0.34-target.md)，决策见 [ADR-098](../adr/ADR-098-terminology-and-layering-agent-session-runtime-loop-run.md)（accepted）；本文正文描述现态。

> 两个独立平面：**hub 控制面**只传目录与指针元数据；**federation 数据面**只做节点到节点的 team 投递。hub 不代理正文、不替节点授权（ADR-093 / ADR-094）。
<a id="planes"></a>

## 两个平面

| 平面 | 方向 | 传什么 | 不传什么 |
|---|---|---|---|
| hub 控制面 | node → hub 常驻 WSS（节点出站） | 节点 / team / 成员目录、在线状态、指针 | 消息正文、事件、工具结果 |
| federation 数据面 | node → node | 按 team / principal 寻址的一条消息 | agent id 列表、权限、transcript |

节点仍是唯一执行与授权权威；hub 不判断 team 成员资格、不批准权限、不代表用户身份。浏览器渲染所需数据由客户端直连节点拉取。

<a id="hub"></a>

## Hub 进程与连接方向

- hub 是 **app 层独立前台进程**（`vessel hub start`），实现在 `src/hub/`，不新增可发布 package，也不进 `packages/core` / `packages/agent` / `packages/serve`。0.50 起 `gateway start` 在 `hub.autoStart`（默认 true）时自动 spawn 本地 hub 子进程；已有活实例 adopt、不重复起；`gateway stop` / `restart` 缺省**只停平台层**，node/hub 保留交给下一次 `gateway start` adopt（`--stop-nodes` 才是真停的显式开关；语义见 [gateway-lifecycle](gateway-lifecycle.md) / [GATEWAY](../operations/GATEWAY.md)）；`direction: node` 不启动。节点侧不提供 `/v1/hub/control` 与 `POST /v1/hub/pair`。
- 只有 **node → hub** 一个方向：节点作为 WSS 客户端主动拨号 `${hub.url}/v1/hub/node-control`，hub 是 acceptor；协议 `vessel.hub/1` 帧内 `dialer: 'node'` 标明发起方。节点只需监听回环，不必开放入站端口。
- 同一 pairing 只保留一条活动连接，新连接接管；hub 重启时等待节点重连，不反向拨号节点。
- 默认 data dir 仍是 `<dataDir>/hub`；独立部署 / 多公司必须显式设 `hub.dataDir`，且必须与 gateway 的 `dataDir` 不同。只有 Hub 进程读写 `<hubDataDir>/**`。

<a id="pairing"></a>

## 配对、join code 与 token

- `vessel hub join-code`：hub 生成一次性 join code（默认 300 秒、只存 hash），节点用 `vessel hub join <hub-url> --code` 经 `POST /v1/hub/join` 换 hub 签发的 token。token 有效期 `hub.tokenTtlDays`（1–365，缺省 30 天）只影响新签发，已有记录不改写。
- token 只有 `scope: node`，绑定 `hub_id` / `node_id`；首帧身份或绑定不一致一律 4401 关闭，防止 A hub 的 token 被 B hub 复用。
- 明文只在签发响应出现一次；hub 只持久化 `sha256(token)` 到 `<hubDataDir>/node-tokens.json`，节点把明文 token 存入 SecretStore；任何文件 / 日志 / 事件不出现 token。
- 节点侧 SecretStore 的文件回退适配器只有 `hub.allowFileSecrets: true` 才启用，否则 fail-closed；Hub 自身的读 token 由 `hub.tokenEnv` 提供，不回显。
- 旧 hub → node 拨号、节点侧 hub 入站路由与 scoped `view` / `exchange` token 已移除；调用 `hub pair` / `hub node add` / `hub token *` / `hub data-token` 会失败并提示改用 `vessel hub join-code` / `vessel hub join`。

<a id="auto-join"></a>

## 自动加入与注册表派生来源（事实家）

- **join 判定**（`src/hub/join-policy.ts:decideJoinRegistration`，在 `consume()` 之前调用，400 不烧码）：带 code → 签发（已有有效 token 则轮转并吊销旧 token）；无 code + 无有效 token → 400 `code_required`；无 code + 有效 token + **回环 peer** → 同机自助重 join 并轮转；无 code + 有效 token + 非回环 → 409 `node_exists`。「有效」= 未吊销且未过期（`hasLiveNodeToken`）；token 本身不进 join 请求体，续期一律靠邀请码或同机回环。
- **注册校验**（`packages/config/src/node-registration.ts:validateNodeRegistration`，纯函数）：`entries` ≤ 3；`kind` 只是声明，hub 用 `classifyOrigin` 重分类，声明与事实不符 → 400 `entry_kind_mismatch`；未知键丢弃。
- **派生来源集 D**（`deriveTrustedOrigins`）：loopback 无条件进；private 仅经本机网卡验证（`readLocalAddresses`，`os.networkInterfaces()`）才进；public **永不**自动进（只认显式配置）；异常 fail-closed 返回空集。
- **node 侧消费**：join 响应带 `trusted_origins` → 写 `<dataDir>/hub-node.json`（`node-state.ts:readHubNodeTrustedOrigins` 永不抛）→ gateway 启动时 `src/cli.ts:resolveGatewayAllowedOrigins` 并入 node allowlist；未 join / 损坏 ⇒ 只有配置 ∪ 平台注入，不降级放行。
- **平台侧消费**：组合根（`gateway-command.ts`）启动时经 `readHubDerivedOrigins` 读 `<hubDataDir>/registry.json`（不打 HTTP、不要求 hub 在线）；CSP 取全量 D，CORS 只取回环子集（`resolveHttpAllowedOrigins` 单一收窄点，只加不减）。
- **未做**：运行期刷新（D 在 join / 平台启动那一刻定格，新 node 要重启才被认识）等剩余项仍是 target，见 [node-auto-join](node-auto-join.md) §10.3。

<a id="directory"></a>

## 目录、指针与快照

- 目录主键 `pairing_id = node_id`；`<hubDataDir>/registry.json` 以 `0600` 原子写（250ms debounce）。写入前限制 `teams ≤ 500`、`agents ≤ 2000`，超限截断并置 `truncated: true`。
- 快照新旧按 `(incarnation, revision)`：`incarnation` 变化无条件接受并重置 revision；同一代际下 `revision <= lastRevision` 丢弃。`incarnation` 只用于比较与事件去重，不与 `node_id` 混用。
- 节点离线时保留最后一次目录快照，只读展示；hub 不伪造在线状态。
- 指针 payload 固定 `{node_id, team_id, request_id?, reason, ts}`，只在线推送、不持久化、不排队；消费方按 `ts` 超过 60 秒丢弃。`data_plane: 'direct' | 'unreachable'` 由 `public_url ?? url` 派生。
- 响应形状（0.50 起 additive）：`GET /health` → `{ok, hub_id, nodes, now, version}`；`GET /v1/hub/directory` → registry 快照 `{v, hub_id, updated_at, nodes}` 加 `version`，WS `directory` 帧同样带 `version`。`version` 只出现在 HTTP / WS 响应里，不写入 `<hubDataDir>/registry.json`；旧客户端忽略该字段。

<a id="federation"></a>

## Federation：team ↔ team

- 入站 `POST /v1/federation/messages` 注册在 gateway `principalForRequest` 之前；出站由 `vessel federation post|peers` 一次性进程发起。不复用 legacy `/v1/team/*`、`RemoteTransport` 或 hub 控制面。
- envelope 为 `vessel.federation/1`，字段固定 `protocol / message_id / conversation_id / from / to / content / ts / hop / request_id?`；`from` / `to` 为 `{node_id, team_id, principal}`，严格解析，缺字段即 `federation_invalid`。
- 地址 `<principal>@<node_id>:<team_id>`：`principal` 是目标 Team 的 present 成员名或保留字 `human`；它是名字，不是 agent id。
- `federation.peers[]` 显式声明 `(nodeId, teamId)` / `url` / `tokenEnv` **或 `tokenSecret: true`** / `direction` / `caFile?` / `localTeamId?`；无通配，明文 `token` 被 validator 拒绝。每个 peer 一份 bearer token，内存定长比较；三套 token 命名空间（gateway 用户 / hub node / peer）不交叉；非回环 `url` 必须 https。
- **自动配对（q-fed-simple）**：入站 `POST /v1/federation/pair`（与 messages 同路由，独立全局限流 12/min）。带一次性码（`vessel federation pair-code`，hash-only / TTL / 单次消费，语义同 hub join-code）或**回环 socket 免码**（信任边界 = 本机任意进程，实现只判 loopback、不判用户；同 `/v1/local/token` 拍板）→ target 生成共享 token 存 node SecretStore（`vessel-federation` 命名空间，`<dataDir>/federation/`，`federation.allowFileSecrets` 缺省 true）→ 自动写 `token_secret: true` peer 条目 → 进程内热应用 → 响应携带 token 明文一次；initiator（`vessel federation join <url|node-id>`）对称写自己一侧。重复配对 = 轮转 token。`vessel federation discover` 离线读 `<hubDataDir>/registry.json` 列回环节点（hub 仍不做运行时自动发现 / 不代理正文）。用法与失败分流见 [federation-pairing](../operations/federation-pairing.md)。

<a id="federation-guards"></a>

## Federation 的失败顺序与边界

- 入站顺序 fail closed：enabled → peer bearer → direction → `from` 等于 peer → 严格解析 → `to.team_id` 等于本机映射 → `hop <= maxHops` → 自指环 → 本机 Team 存在 → 去重 → 写日志。拒绝无副作用，只发一次不带正文 / token 的 `federation.rejected`。
- 落点是 Team 日志：`from` 为 `federation:<node>:<team>`，`to / mentions = []`。最多 1 个 run：`human` 只写日志；其他名字必须命中唯一 present 非 private 成员，否则 404 且零写入。入站条目在日志上带 `federation: { from_addr, to_addr, conversation_id, hop }`（回信地址，供「按地址回复」用）；`teams.get` 原样透出，团队时间线显示 `federation from <addr>` 与「按地址回复」动作。
- `hop` 是节点间跨越次数，首次为 1；`maxHops` 1..16 缺省 4。v1 没有自动中继，hop 恒为 1，只作防御上界。
- 去重键 `(from.node_id, from.team_id, message_id)`，进程内 LRU 1024；不声称跨重启 exactly-once。入站限流 `federation.rateLimitPerMinute` 1..600（缺省 60），超限 429、零写入。
- 事件：`federation.received` / `federation.rejected`，payload 不带正文；CLI 一次性进程（`vessel federation post`）不发事件，结果走 JSON / exit code。**运行时 send 端口**（agent send 跨节点）装配 `outboxDir` 时有 durable outbox（`src/federation/federation-outbox.ts`）：peer down 不再即丢——`<dataDir>/federation-outbox.json`（0600、原子写、不含 token）持久化待投递，bounded retry（缺省 8 次、1s→60s 退避，耗尽标 `exhausted` 保留审计）+ 重连补投 + 重启续投；enqueue 按 `message_id` 去重、补投恒用同一 wire 消息（对端幂等，at-least-once 非 exactly-once）；积压上限 500（满 → `federation_outbox_full` rejected），策略类拒绝（disabled / unknown_node / not_allowed）不入队；outbox 事件只给稳定码 / 地址 / 计数。一次性 CLI 无续投宿主，不提供 outbox（单次投递不可达即 rejected）。

## Federation 安全边界（信任模型）

- **peer token 是 team 级共享秘密，不是成员级身份**：入站认证只校验 peer bearer 与 `from.node_id / from.team_id` 等于该 peer；`from.principal` 是**发送方自证字段**，接收侧只做形状校验，无法验证真实发送者。持有效 peer token 者可把 `from.principal` 写成发送侧任意成员名（含 `human`）。
- peer token 无 TTL，轮转靠重复配对；泄露即持续有效直至手工重配对。
- 回环免码配对的信任边界 = **本机任意进程**（实现只判 loopback socket，不判用户）；多用户主机上任何本机用户 / 进程都可免码配对拿到 peer token，建议显式带码配对并收紧本机访问。

## 命名体系：Petname System

**协议只认不可变 ID；名字是「本地叫法」，不参与寻址**（Syncthing / ZeroTier / IPFS 同款）。

| 字段 | 来源 | 全局唯一 | 用途 |
|---|---|---|---|
| `node_id` | 本机 UUID（`~/.vessel/data/node.json`） | 是 | **唯一寻址键** |
| `name` | 配置 > 文件 > hostname | 否，可重名 | 只给人看；**只作本机别名** |

1. **`name` 指不到别人**：匹配不上本机就当远端，远端必须 `node_id`；多台机器同名在协议层无害。
2. **同名不同层，不许为「看起来一致」而统一**：`resolveAddress()`（agent 输入侧）宽松，认 `human` / `human@<team>`；`parseFederationAddress()`（报文侧）严格，必须三段（`L-011`）。
3. **跨节点地址里只允许 `node_id`**；`name` 出现即视为本机引用。

**不做全局 DNS**：需协调机构的命名与「无中心、可嵌入」冲突。Petname 让每个节点
自己给对端起名，目录小到不需要治理。`federation.peers[]` 目前无 `name` 字段，
所以名字只能指自己；将来有人配 peer 时可加可选 `name`（纯本地、不进报文），
唯一用途是启动时比对撞名并 warning——**本地防困惑，不是寻址机制**。

## 不做什么

- hub 不做消息正文 / 事件 / 工具结果代理，不存 transcript，不做 mTLS、多 hub 联邦或节点自动发现。
- federation 不做 worker / agent 跨节点寻址、远程 spawn / close / rotate / resume / create、自动中继 / mesh、跨重启 exactly-once（运行时 outbox 是 at-least-once + 对端幂等）、多公司、权限审批人。
- federation 是传输面，不新增 canonical RPC 方法；**不做全局名字解析**（DNS / 注册表 / 名字即身份）——名字只在本地有意义。

## 指针

- [gateway.md](gateway.md#remote) · [gateway-rpc.md](gateway-rpc.md) · [assembly.md](assembly.md#assembly) · [REMOTE.md](../operations/REMOTE.md) · [CONFIG.md](../operations/CONFIG.md)
- 决策：[ADR-093](../adr/ADR-093-hub-control-plane.md) · [ADR-094](../adr/ADR-094-federation-team-to-team.md) · [ADR-052](../adr/ADR-052-cross-node-transport.md) · [ADR-067](../adr/ADR-067-cross-node-dedup-keys.md) · [ADR-053](../adr/ADR-053-remote-security-baseline.md)
- ADR-093 的 hub → node 拨号方向已由当前实现移除；0.49 Errata 已写入 [ADR-093](../adr/ADR-093-hub-control-plane.md)（见该文 0.49 Errata 节）。
