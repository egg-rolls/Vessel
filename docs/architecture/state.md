---
title: 状态与持久化接口
kind: current
triggers: [session, run store, checkpoint, durable, limits, corruption, prune, 状态, 存储, 检查点, 持久化, 损坏, 裁剪, 上界, 会话存储, message_id, 消息身份, 去重, loadForRead, exists, existsVerified, prune-metadata, delete-integrity, 完整性模型, 删除守卫]
paths: [packages/core/src/types/session.ts, packages/core/src/types/limits.ts, packages/core/src/types/run-record-store.ts, packages/core/src/session/message-identity.ts, packages/core/src/session/delete-session.ts, src/run/lease-service.ts, src/session/session-control.ts]
---

# 状态与持久化接口
> Stage 4 已落地：目标模型见 [0.34-target.md](0.34-target.md)，决策见 [ADR-098](../adr/ADR-098-terminology-and-layering-agent-session-runtime-loop-run.md)（accepted）；本文正文描述现态。**0.49 T5 现态**：单公司数据根为 `<dataDir>/{sessions,runs,events}`，没有 `tenants/<id>` 层；`tenant.json` 只保存内部持久单 id，legacy sqlite `sessions.tenant_id` 列按读写兼容保留（defer-3，待独立数据迁移）。`<dataDir>/tenants/**` 非空时启动 fail-fast `non_root_layout`，不移动、不删除数据。
<a id="session"></a>

### `SessionStore`（`types/session.ts`）

```ts
interface SessionStore {
  load(sessionId: string): Promise<SessionState | null>;
  save(state: SessionState): Promise<void>;
  delete(sessionId: string): Promise<void>;
  list(): Promise<string[]>;
  listRich(): Promise<SessionInfo[]>;
  /** 存在性校验（可选；文件后端 = 一次 stat，不 parse 会话壳） */
  exists?(sessionId: string): Promise<boolean>;
  /** 存在性 + 损坏校验元数据快路径（可选；stat + 壳头部标量，不足退回 load；损坏抛 SessionCorruptError） */
  existsVerified?(sessionId: string): Promise<boolean>;
  /** 读侧共享只读快照（可选；与 load 逐字段相同，写必须走 load） */
  loadForRead?(sessionId: string): Promise<SessionState | null>;
  close?(): void;
}
```

（ADR-056）：`FileSessionStore.load()` 只在主路径 `ENOENT` 时回退 legacy；文件存在但不可读或 JSON 损坏 → 抛 `SessionCorruptError`（`code: 'session_corrupt'`，含 `path`），不再静默当成“无会话”。`delete()` 先 `existsVerified()`（存在性 + 归属元数据快路径，头部不足退回 `load()`），损坏时抛错不删除；`listRich()` 对损坏文件降级跳过，单文件损坏不拖垮列表。

**`SessionInfo.last_message`（additive，q-session-last-message）**：listRich 摘要新增可选 `last_message: { role: 'user'|'assistant', text, truncated, at? }` = **全轮次最新**一条真实 user/assistant 文本消息（跳纯 tool_result / 空正文），空白折叠 + 码点截 200；整字段缺省 = 没有可用数据（非 null、不抛错）。派生单源叶 `deriveLastMessage`（`session-store.ts`，file/sqlite/memory 共用，`toSessionInfo` 接入）；**读时派生，不建 denormalize 列**。file 后端冷读 = 头部快路径 + **尾 64 KiB 结构提取**（`readFileSuffix` / `lastMessageFromSuffix`：pretty-printed 缩进结构无歧义，逐条懒 parse，不认退回整份 parse——与 `infoFromHeader` 同一 fail-safe 信任模型）；摘要侧车升 **v2**（v1 旧侧车无该字段 ⇒ 不认重算自愈，三档输出逐字节相同）。sqlite = `json_each` 最新 8 条非空对话消息窗（SQL 侧 `content <> ''` 预滤）+ 窗内派生不出时全量反扫兜底。与 `preview`（首轮末条 user）并存不改其语义。

`exists?` / `existsVerified?` / `loadForRead?` 是可选的读侧优化：`exists` 只答「在 / 不在」，口径与 `load` 的 null 分支一致（主路径与 legacy 都不在 ⇒ false）；**壳存在但内容损坏仍算「在」**，需要壳的路径必须继续走 `load()`。`existsVerified`（q-prune-metadata-path）在 `exists` 的 stat 之上加**壳头部标量校验**（复用 c+P2 `readFilePrefix` / `parseHeaderScalars`，前 64 KiB 解析出 `session_id` 与本 id 一致即认存在，免读 ~94% 字节的 messages）：头部不足 / 归属不明 / stat unknown ⇒ 退回 `load()` 全量校验（fail-safe，宁慢勿误删），头部损坏 / 读错误抛 `SessionCorruptError`（与 load 同口径）。**需要「损坏不删」守卫的删除 / prune 枚举路径用它**（而非 `exists`）；prune 判据的 closed 状态与会话归属来自 agent 快照（`facts.state` / `facts.sessions`）+ 目录隔离，壳 / 侧车 / 头部均无 tenant/agent 键，故无需写侧 additive 归属键。`loadForRead` 返回**共享只读快照**——与 `load` 逐字段相同（同一个 `toSessionState`、同样的 `SessionCorruptError`），实现方可按 (路径, size, mtime) 短路复用上一次 parse，无 TTL、无手工失效；调用方不许改字段、不许 push/splice `messages`、不许给 message 挂属性，要写（rename / compact / fork 后 save）必须走 `load()` 拿独占对象。未实现的后端由调用方退回 `load()`。

**删除编排 L2 单趟守卫**（q-delete-integrity，ADR-056 决策 3 机制精化 errata，结论不变）：`deleteSessionData`（`delete-session.ts`，prune/autoPrune/RPC/CLI/TUI/agent 级联全部删除路径的单源）统一守卫 = **L1 `existsVerified` 前置**（缺失/头部损坏早拒，先于冲突检查与级联）+ **L2 `loadForRead` 单趟整份结构校验**（缓存共享：温态 `sessions.get` 已 parse ⇒ 零额外，冷态整份 parse ≤1 次/会话/戳；正文区损坏 C4——messages 占 ~94% 字节、L1 盲区——抛 `SessionCorruptError` 零删除）。**编排层持 L2、存储层 `delete` 持 L1**，职责单源；旧后端（无 `existsVerified`/`loadForRead`）双回退 `load` 零回归。显式完整性模型 L0 存在 / L1 头部结构 / L2 整份结构 / L3 内容语义，守卫口径按 stakes 分配（枚举/存在性 L1、销毁 L2、恢复预览 L2+内容），见设计稿 §2（外层仓 `docs/dev/design/q-delete-integrity-model-design.md`）。

`SessionState.messages` 的消息带 additive 身份字段，分两层（字段形状见 [interfaces](interfaces.md#provider)）。**归属层（0.51）**：`run_id`（这条消息属于哪个 run；用户消息归属它开启的那次 run）在 `ExecutionUnit.addContext`（唯一同时看见消息与 runId 的写入点）盖章；`run_segment`（同一次 run 内第几段正文，0 起，只数非空 assistant 正文）由 `assignMessageIdentities`（`session/message-identity.ts`）在 `RunJournal.saveSessionState` —— SessionState 的唯一写口 —— 统一补：幂等、压缩删段后不重编号、resume 由事件投影（`projectMessages`）同一函数补齐。**身份层（0.56，主判据）**：`message_id` 是这条消息唯一的稳定 id，只在消息**进入会话**的那一处生成（`userMessageIdOf` / `injectedMessageIdOf` 等，确定式可复算：`${runId}:user` / `${runId}:inject:<下标>`，同一条输入执行两遍得同一个 id）；`withMessageId` 只补缺、绝不覆盖已有值（resume / 重放 / 续跑保留原 id）。写上下文与写事件流带同一个字符串，前端按它归并（Web `transcript-items.ts` 给历史与 live 同一个 key 前缀）。落盘时 `dropDuplicateMessageIds` 做幂等守卫：同 id 且 role / name / content / tool_calls / refs 全同 ⇒ 丢后者；同 id 不同正文 ⇒ 两条都留并 warn（id 生成有 bug，不许静默吞真实内容）；无 id 消息一条不动；返回新数组、不改入参。缺 id = 旧数据 / 旧 gateway，`sessions.get` 原样透出、**不回填**（回填会让同一条消息在两个出口拿到两个 id）；读侧先退回归属层，**内容比对只是最后手段**（Web 时间线据此把「实时流那段正文」与「落盘那条消息」认成同一个对象，正文被 Output guardrail 改写过也认得出）。

<a id="limits"></a>

### `LimitChecker`（`types/limits.ts`）

```ts
interface LimitChecker {
  checkLimits(stats: UsageStats, limits: UsageLimits): boolean;
  checkTermination(stats: UsageStats, policy: TerminationPolicy): boolean;
  incrementRequest(stats: UsageStats): void;
  incrementToolCall(stats: UsageStats): void;
  addTokens(stats: UsageStats, input: number, output: number): void;
  addCost(stats: UsageStats, cost: number): void;
}

interface UsageLimits {
  requestLimit?: number;
  toolCallsLimit?: number;
  inputTokensLimit?: number;
  outputTokensLimit?: number;
  totalCostLimit?: number;
}

interface TerminationPolicy {
  maxIterations?: number;
  maxRuntimeSeconds?: number;
}
```

（ADR-084）：限额判定拆成两个纯函数——`evaluateUsageLimits(stats, limits)` 与 `evaluateTermination(stats, policy)`，都返回 `LimitBlock | null`（`scope` / `key` / `current` / `max` / `source` / `hint` / `retryable: false`）；`MemoryLimitChecker.checkLimits` / `checkTermination` 分别复用它们。终止策略命中同样产生 `LimitBlock`（key `max_iterations` / `max_runtime`）。事件与 envelope 契约见 `docs/versions/0.14.3.md` 与 [ADR-084](../adr/ADR-084-limit-visibility-and-provider-errors.md)。

<a id="run-store"></a>

### `RunRecordStore`（`types/run-record-store.ts`，module port）

```ts
interface RunRecord {
  run_id: string;
  session_id: string;
  agent_id?: string;
  status: 'running' | 'interrupted' | 'completed' | 'failed' | 'cancelled';
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number; total_cost?: number };
  iteration?: number;
  error?: string;
  error_envelope?: ErrorEnvelope;
  event_cursor?: number;
  created_at: number;
  updated_at: number;
  branch?: string;
  metadata?: Record<string, unknown>;
  /** @internal 只读兼容旧 checkpoint 的 messages */
  legacy_messages?: Message[];
}

interface RunRecordStore {
  save(record: RunRecord): Promise<void>;
  load(runId: string): Promise<RunRecord | null>;
  list(opts?: {
    status?: RunRecord['status'];
    session_id?: string;
    limit?: number;
    /** 跳过排序后的前 N 条（缺省 0）；全量分页 */
    offset?: number;
  }): Promise<RunRecord[]>;
  delete(runId: string): Promise<void>;
  close?(): Promise<void>;
}
```
实现：`MemoryRunRecordStore`（进程内）与 `FileRunRecordStore({ dir })`（每 run 一个 JSON 文件，temp + rename，Windows best-effort）。从 `@vessel-agent/core/session` 与根入口导出。**`RunRecordStore` 是 module port，不是第 10 个扩展接口**；`SessionStore`（会话壳：元数据 + messages 投影）与它正交（ADR-040）。
（ADR-056）：`RunRecord` 不再有 `tenant_id`；`FileRunRecordStore` 不传 tenant，也不做 foreign tenant 归属判定。`delete(runId)` 先 `load()`；缺失直接 no-op，损坏时抛错、不 unlink。
（ADR-056）：`list` 增加可选 `offset`（过滤、排序后切片，用于 `deleteSessionData` 的全量分页冲突检查）。`FileRunRecordStore.load()` 把非 ENOENT 读取错误、JSON 解析失败与非法记录形状视为损坏并抛 `SessionCorruptError`（`code: 'session_corrupt'`）；`delete()` 让该错误向上传播，绝不删除归属未知的文件。
`pruneRuns(store, opts?)` helper（`PruneRunsOptions` / `PruneRunsResult`，从根入口与 `@vessel-agent/core/session` 导出），按 `status` / `older_than_ms` / `keep_latest` 清理 run；**不修改 `RunRecordStore` 接口**，也不自动调度（ADR-045）。（0.34）`FileLeaseService`（`src/run/lease-service.ts`）实现 `LeaseServicePort`（`binding` / `session` 两级租约，TTL + 续租 + 单调 `fencingToken`）：**仅单节点本地** `.locks/leases/**`，不做多节点 / 集群共识、**不可当分布式锁用**；跨节点迁移/接管靠 TTL 过期 + fencing，同一 `dataDir` 多进程依赖本地文件系统语义（原子 `wx` / rename）；写 `SessionEventLog` / `RunRecord` 按 `token >= currentFence` 拒绝旧 token，释放/过期使 fence 递增。

