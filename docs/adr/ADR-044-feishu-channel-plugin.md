---
adr: 44
title: 飞书渠道（插件 + 官方 SDK 隔离）
status: accepted
date: null
related: [4, 30, 34, 37, 39]
---

## ADR-044：飞书渠道（插件 + 官方 SDK 隔离）

- **上下文**：0.4 需要第一个真实 IM 入口，验证“人 ↔ Vessel”；WebSocket 长连接无需公网 IP。飞书官方 Node SDK 是重依赖，只能进插件包；core 的 `dependencies` 必须保持为空。个人微信无官方 API；公众号需要认证账号与公网 HTTPS，0.4 不做。
- **决策**：
  1. **形态**：工厂式插件 `plugins/im/feishu/`，包名 `@vessel/feishu`；加入 `FACTORY_PLUGINS`（短名 `feishu`）。官方 SDK 依赖只出现在该插件包。
  2. **传输抽象**：所有网络交互藏在 `FeishuTransport` 后；测试与 CI 使用 mock transport，零网络。SDK 只负责长连接与事件接收，业务语义在插件内。
  3. **配置**：`feishu.enabled / app_id / app_secret / domain / allowed_chat_ids / session_prefix / reply_timeout_ms / max_reply_chars / max_members`；**`feishu.agent_id` / `agentId` 已删除**，严格校验按未知键拒绝。环境变量 `VESSEL_FEISHU_APP_ID` / `VESSEL_FEISHU_APP_SECRET` 优先于配置。`reply_timeout_ms` 1..86400000；`max_reply_chars` 1..100000；`session_prefix` 非空且不含 `:` / 路径分隔符；`max_members` 1..64，默认 8。
  4. **专用 Host**：飞书渠道**自建专用 `InProcessRuntimeHost`**（core 公开类），`maxMembers = feishu.max_members`；不占用主 Host 的成员名额，**不改 core**。per-chat 懒 spawn 一个成员：`sessionId = feishu:<chat_id>`；agent id = `feishu_<sanitized chat_id>`（只保留 `[A-Za-z0-9_-]`，超过 64 字符时取前 55 + `_` + 8 位 hash）。同一 chat 串行；不同 chat 并行，受专用 Host 的 Scheduler 上限约束。
  5. **注入面**：asm 注入 `provider` / `model` / `pluginHost` / `session` / `events` / 可选 `contextFactory` / 可选 `runStore`；渠道把专用 Host 的事件转发到注入的 `events`（供 metrics / TUI / gateway 观测），不注入主 Host。
  6. **行为**：只处理 `im.message.receive_v1` 的 **text**；忽略机器人自己、非文本、重复 `message_id`（LRU 1000）。去重先于业务过滤；非文本消息也登记 `message_id`。单 chat 队列上限 10（只计 pending，running 不占名额），超出立即回复 `busy`；达到 `max_members` 时新 chat 立即回复 `busy`，不逐出已有成员（LRU 留 0.5）。
  7. **回复**：`im.message.reply` 到原消息；最终回复长度 ≤ `max_reply_chars`（含 `…(truncated)` 后缀）；`reply_timeout_ms` 到期取消该 run 并回复超时提示；`busy` 与超时提示文案稳定。
  8. **凭据**：任何日志 / 事件 / 错误不得输出 `app_secret` 或完整 `app_id`；只允许前 4 位 + `***`。凭据、token 不得出现在代码、测试、日志、报告或提交中。
  9. **控制面**：`FeishuStatus` / `FeishuChannel` 按 DECISION-009 §5.3.4；稳定错误 `channel_disabled` / `channel_not_connected` / `channel_auth_failed`；事件 `channel.feishu.*` 为开放字符串。
  10. **CLI 语义与运行模式**：`--feishu` 是**附加开关**。运行模式：
      - TTY + 无 `--serve`：REPL + 渠道同时运行；
      - 非 TTY + 无 `--serve`：**仅渠道前台**，不启动 REPL，阻塞到 SIGINT/SIGTERM；
      - `--serve [port]`：gateway + 渠道（无论 TTY）。
      仍与 `--run` / `--pipe` / `--resume-run` / `--tools` / `--version` / `--help` 互斥（退出码 2）。只有显式 `--feishu` 才启动渠道；`feishu.enabled: true` 单独不会启动。`--session` 允许，但只影响 REPL / serve，不影响飞书 session（始终 `feishu:<chat_id>`）。
  11. **失败语义**：配置错误 → 退出码 2；运行期连接/SDK 失败 → 退出码 1；错误必须明确，不静默降级；`start()` 失败不得被吞掉。运行中断线由 SDK 重连，状态事件如实上报。前台收到 SIGINT → 130，SIGTERM → 143。
  12. **非目标**：富媒体、卡片、@ 解析、thread 区分、多机器人、OAuth、个人微信；微信公众号/企业微信 0.5 再评估。
- **备选**：(a) 进 core——重 SDK 与渠道语义污染 core；(b) Webhook / 轮询——需要公网 HTTPS 或额外基础设施；(c) 个人微信——无官方 API；(d) 多渠道抽象层——0.4 只有一个真实渠道，抽象会变成 speculative generality。均不取。
- **后果**：core 零改动；飞书默认关闭；离线测试可用。只支持文本与单 chat 单 session；富媒体与 thread 留待后续。凭据处理成为硬门禁；`--feishu` 必须显式开启。
- **关联**：ADR-004、ADR-030、ADR-034、ADR-037、ADR-039；DECISION-009 §5.3 / §5.5 / §5.6 / §5.7 / §5.10 / §9 / §10.1 / §11.3 / §11.4 / §12.1 / §13.3 / §13.5。

## Errata（0.27 统一 agent/body）

> 2026-10-26，只追加。上文正文保留当时结论；与 0.27 实现不一致处以本条为准，
> 当前模型见 [ADR-097](ADR-097-unified-agent-body-model.md)。

- `RuntimeHost` / `InProcessRuntimeHost` / `AgentHandle` 不在执行路径上：每个 tenant 一个
  `InProcessScheduler`，`AgentService` 注入它；run 只经 `scheduler.submit` 的 executor 调每 body
  的 `AgentRuntime.run`。
- 串行键是 `serialKey = body/session`（`perBodySerial`，默认 true）：同一 body 同时一个 running，
  不同 body 并发；`maxConcurrency` 默认无上限，只有显式正整数才限制。
- per-run session 由 body 决定（`session_id ≡ body_id`）；`ScheduledTask.sessionId` 仍是该 body，
  没有 Host 级成员注册表 / spawn / `AgentHandle` 这一层。
- 以 Host 为执行面的子系统（渠道 runner、workflow、resume 路由）经 `AgentService.admit` 或直接
  `scheduler.submit`；没有第二套 host 生命周期，也没有 Host 合成的 `agent.run.*` /
  `mirror_of_run_id`。

## Errata（2026-12-11 飞书 chat→既有 agent 显式绑定·q-feishu-agent-binding）

> 只追加，不改正文。用户裁 2026-12-11（「绑定既有 agent」）；main 批（配置键 additive·错误复用 exit 2·查询面不做）；卡 `q-feishu-agent-binding`（c91fcb57）。实现归 steward，判件 PM；本 errata 为实现硬前置（sha 挂卡）。

### 1. 当初为什么删 `feishu.agent_id`（按对象原文）

- 0.4 该键语义＝**host 模式成员 id**（单值，如 `agent_id: owner`·DECISION-009 §5.5 示例/§13.5 重申）——**一个固定 agent 标识服务所有 chat**。
- 删除的直接理由（对象原文）：0.4 渠道模型改为 **per-chat 派生成员 id**（`feishu_<sanitized chat_id>`、`sessionId=feishu:<chat_id>`；ADR-044 决策 4、`PLAN-0.4.0-ext` §5.3.2「`agent_id` 在 0.4 移除（per-chat 成员 id 由 chat_id 派生）」、DECISION-009 §13.4「不再使用单一 agent 标识」）。单一身份与 per-chat 隔离冲突：所有 chat 共用一个成员身份⇒成员归属/上下文混淆；且当时**无 chat→agent 显式绑定、无用户白名单**（配置只含 app 凭据、allowed_chat_ids、session_prefix 等）。
- **诚实边界**：ADR 原文**未**把删除写成 AuthZ 或多租户裁决。多租户关联仅见 ADR-049 §10（「一个飞书 app_id 只绑定一个 tenant」），而 ADR-049 已被 **ADR-100 superseded**（单公司/node、运行时 tenant 已移除）⇒ 不以「AuthZ/多租户理由」引用本条删除，避免凭印象扩写。

### 2. 现在为什么可以加回（五条件同时成立）

用户裁（绑定既有 agent）＋main 批。仅当五条同时成立才允许：

1. **显式绑定**：`chat_id → agent_id`，只驱动配置点名的 chat/agent；不配置＝今天行为逐字不变（A2/A10 负控）。
2. **白名单 fail-closed**：启用绑定必须显式 `allowed_user_ids`（空⇒启动 exit 2）；非白名单用户⇒不产生 run、事件记拒绝、不回复内容（A3）。
3. **专用 session**：绑定 chat 保留 `feishu:<chat_id>`，**不写该 agent 主 session**（A5 前后计数对照）。
4. **不绕 tool-policy**：经飞书触发的 run 与直接 run 同一套 tool-policy/权限档（A4 两侧拒绝一致）。
5. **可追溯·不提权**：每次 run 可查 `(open_id, chat_id, agent_id, run_id)` 四元组；执行身份＝该 agent 本体，无临时提权/降权（A9）。

与 0.4 的差别：0.4＝**单一身份适用所有 chat＋无白名单**；现在＝**逐 chat 显式点名＋白名单＋专用 session**——原来的混淆/越权形状被逐条封死。

### 3. 权限模型（授权链）

- **谁能绑**：节点运维（配置文件/启动参数）。绑定是**部署级配置决策**，不在飞书内操作；不新增 RPC/查询面（main 批）。
- **谁能用**：`allowed_chat_ids`（chat 白名单，可空）∧ `allowed_user_ids`（启用绑定时必须非空）∧ 群聊 `mention-only`（既有，`mention_policy` 缺省）。
- **授权链**：飞书用户 open_id → 白名单 → chat_id → 绑定表 → agent 本体 → 该 agent 的 tool-policy。**无聚合/提升**：白名单只决定「该用户能否驱动该 chat 的绑定 agent」，不赋予额外工具权限；run 权限＝agent 自身权限。
- **越权语义**：配置期冲突⇒启动 exit 2＋码；运行期非白名单消息⇒拒绝事件、不产生 run、不回复内容（不是错误码）；运行期连接/SDK 失败仍 exit 1（`src/cli.ts:391` Addendum A §6 不变）。
- **与 ADR-049 关系**：ADR-049 已被 ADR-100 superseded（单公司/node）；「一个 app_id 绑一个 tenant」不再适用。现行边界＝单公司内 agent 身份与 session 隔离（ADR-097 统一 agent/body；绑定 chat 的 session ≠ agent 主 session）。

### 4. 配置键、冲突规则与错误码（协议面·main 批过）

- 键：`feishu.bindings`，**map** `{ "<chat_id>": "<agent_id>" }`；additive、**缺省空＝今天逐字不变**；严格校验（未知键照旧拒绝·ADR-044 严格性不松）；`agent_id` 必须解析到**本舰队既有 agent**——权威＝落盘 roster `agents/<tenant>.json`（`src/agent/agent-service-wiring.ts:89`）；roster 不可读⇒exit 2（fail-closed）；启动后新 hire 的 agent 需重启后方可绑。
- 冲突（三条，均 **exit 2·启动 fail-fast·文案点名冲突项**；不得静默取其一；运行期失败不得改成 2）：
  1. 同 chat 多条/重复键 ⇒ `feishu_binding_conflict`；
  2. `agent_id` 不存在 ⇒ `feishu_binding_agent_unknown`；
  3. 启用绑定且 `allowed_user_ids` 空 ⇒ `feishu_binding_whitelist_missing`。
- 同一 agent 绑多个 chat：**允许**（各 chat 独立 session、串行按 session）；同一 chat 只能一个 agent（map 键唯一）。
- `feishu.enabled` 独立性：绑定≠启用；只配绑定但 `enabled:false` ⇒ 不启动通道、无连接、无 run（A10）。
- 新稳定错误码字符串（CLI 输出、**非 RPC 码**；main 批）：`feishu_binding_conflict`／`feishu_binding_agent_unknown`／`feishu_binding_whitelist_missing`——已 grep 既有码清单无同名/同族冲突（既有 `binding_locked` 属另一族）。

### 5. 边界

不新增 RPC/查询面；不改 core `dependencies`；凭据零出现沿用决策 8；本 errata 只追加不改正文；errata sha 挂卡后方可写码。