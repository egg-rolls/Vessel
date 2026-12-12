# ADR-044 errata：飞书 chat→既有 agent 显式绑定（2026-12-11）

> 本文件为 ADR-044 的 errata（只追加，不改 ADR-044 正文；ADR-044 附录节留指针指向本文件）。
> 用户裁 2026-12-11（「绑定既有 agent」）；main 批（配置键 additive·错误复用 exit 2·查询面不做）；卡 `q-feishu-agent-binding`（c91fcb57）。实现归 steward，判件 PM；本 errata sha 为实现硬前置（挂卡）。

## 1. 当初为什么删 `feishu.agent_id`（按对象原文）

- 0.4 该键语义＝**host 模式成员 id**（单值，如 `agent_id: owner`·DECISION-009 §5.5 示例/§13.5 重申）——**一个固定 agent 标识服务所有 chat**。
- 删除的直接理由（对象原文）：0.4 渠道模型改为 **per-chat 派生成员 id**（`feishu_<sanitized chat_id>`、`sessionId=feishu:<chat_id>`；ADR-044 决策 4、`PLAN-0.4.0-ext` §5.3.2「`agent_id` 在 0.4 移除（per-chat 成员 id 由 chat_id 派生）」、DECISION-009 §13.4「不再使用单一 agent 标识」）。单一身份与 per-chat 隔离冲突：所有 chat 共用一个成员身份⇒成员归属/上下文混淆；且当时**无 chat→agent 显式绑定、无用户白名单**（配置只含 app 凭据、allowed_chat_ids、session_prefix 等）。
- **诚实边界**：ADR 原文**未**把删除写成 AuthZ 或多租户裁决。多租户关联仅见 ADR-049 §10（「一个飞书 app_id 只绑定一个 tenant」），而 ADR-049 已被 **ADR-100 superseded**（单公司/node、运行时 tenant 已移除）⇒ 不以「AuthZ/多租户理由」引用本条删除，避免凭印象扩写。

## 2. 现在为什么可以加回（五条件同时成立）

用户裁（绑定既有 agent）＋main 批。仅当五条同时成立才允许：

1. **显式绑定**：`chat_id → agent_id`，只驱动配置点名的 chat/agent；不配置＝今天行为逐字不变（A2/A10 负控）。
2. **白名单 fail-closed**：启用绑定必须显式 `allowed_user_ids`（空⇒启动 exit 2）；非白名单用户⇒不产生 run、事件记拒绝、不回复内容（A3）。
3. **专用 session**：绑定 chat 保留 `feishu:<chat_id>`，**不写该 agent 主 session**（A5 前后计数对照）。
4. **不绕 tool-policy**：经飞书触发的 run 与直接 run 同一套 tool-policy/权限档（A4 两侧拒绝一致）。
5. **可追溯·不提权**：每次 run 可查 `(open_id, chat_id, agent_id, run_id)` 四元组；执行身份＝该 agent 本体，无临时提权/降权（A9）。

与 0.4 的差别：0.4＝**单一身份适用所有 chat＋无白名单**；现在＝**逐 chat 显式点名＋白名单＋专用 session**——原来的混淆/越权形状被逐条封死。

## 3. 权限模型（授权链）

- **谁能绑**：节点运维（配置文件/启动参数）。绑定是**部署级配置决策**，不在飞书内操作；不新增 RPC/查询面（main 批）。
- **谁能用**：`allowed_chat_ids`（chat 白名单，可空）∧ `allowed_user_ids`（启用绑定时必须非空）∧ 群聊 `mention-only`（既有，`mention_policy` 缺省）。
- **授权链**：飞书用户 open_id → 白名单 → chat_id → 绑定表 → agent 本体 → 该 agent 的 tool-policy。**无聚合/提升**：白名单只决定「该用户能否驱动该 chat 的绑定 agent」，不赋予额外工具权限；run 权限＝agent 自身权限。
- **越权语义**：配置期冲突⇒启动 exit 2＋码；运行期非白名单消息⇒拒绝事件、不产生 run、不回复内容（不是错误码）；运行期连接/SDK 失败仍 exit 1（`src/cli.ts:391` Addendum A §6 不变）。
- **与 ADR-049 关系**：ADR-049 已被 ADR-100 superseded（单公司/node）；「一个 app_id 绑一个 tenant」不再适用。现行边界＝单公司内 agent 身份与 session 隔离（ADR-097 统一 agent/body；绑定 chat 的 session ≠ agent 主 session）。

## 4. 配置键、冲突规则与错误码（协议面·main 批过）

- 键：`feishu.bindings`，**map** `{ "<chat_id>": "<agent_id>" }`；additive、**缺省空＝今天逐字不变**；严格校验（未知键照旧拒绝·ADR-044 严格性不松）；`agent_id` 必须解析到**本舰队既有 agent**——权威＝落盘 roster `agents/<tenant>.json`（`src/agent/agent-service-wiring.ts:89`）；roster 不可读⇒exit 2（fail-closed）；启动后新 hire 的 agent 需重启后方可绑。
- 冲突（三条，均 **exit 2·启动 fail-fast·文案点名冲突项**；不得静默取其一；运行期失败不得改成 2）：
  1. 同 chat 多条/重复键 ⇒ `feishu_binding_conflict`；
  2. `agent_id` 不存在 ⇒ `feishu_binding_agent_unknown`；
  3. 启用绑定且 `allowed_user_ids` 空 ⇒ `feishu_binding_whitelist_missing`。
- 同一 agent 绑多个 chat：**允许**（各 chat 独立 session、串行按 session）；同一 chat 只能一个 agent（map 键唯一）。
- `feishu.enabled` 独立性：绑定≠启用；只配绑定但 `enabled:false` ⇒ 不启动通道、无连接、无 run（A10）。
- 新稳定错误码字符串（CLI 输出、**非 RPC 码**；main 批）：`feishu_binding_conflict`／`feishu_binding_agent_unknown`／`feishu_binding_whitelist_missing`——已 grep 既有码清单无同名/同族冲突（既有 `binding_locked` 属另一族）。

## 5. 边界

不新增 RPC/查询面；不改 core `dependencies`；凭据零出现沿用决策 8；本 errata 只追加不改正文；errata sha 挂卡后方可写码。