---
adr: 56
title: 持久化耐久性与损坏检测
status: accepted
date: 2026-10-19
related: [40, 46, 49]
tags: [storage, durability, corruption, files]
---

## ADR-056：持久化耐久性与损坏检测

- **上下文**：0.5 起 session 快照与 run checkpoint 采用“同目录 temp + rename”原子写，但 temp 文件在 rename 前从未 fsync；机器掉电时可能留下“目标文件存在但内容未落盘”的状态。另一方面，读取路径把“文件存在但不可读 / JSON 损坏”与“文件不存在”混为一谈：`FileSessionBackend.load()` 静默返回 `null`，下一次 save 会覆盖原文件；tenant 模式下的 `FileRunStore.delete()` 也可能把损坏文件当成可删除。`deleteSessionData` 的冲突检查只取第一页（200 条），超过一页的 `running` / `interrupted` run 可能被漏判，随后被删除。

- **决策**：
  1. **`atomicWrite` 默认 durable**。新增 `AtomicWriteOptions.durable`（缺省 `true`）：temp 文件以 `open` + `writeFile` + `fsync` 写入，关闭后再 `rename`，最后尽力 `fsync` 父目录。文件 fsync 或关闭失败 → 清理 temp 并抛 `AtomicWriteError`，**绝不 rename**；目录 fsync 在 Windows 等平台常不可用（`EPERM` / `EISDIR` / `EBADF`），失败一律忽略。`durable: false` 保留 0.5 的旧行为，供临时文件与测试使用。
  2. **Session 损坏检测**。`FileSessionBackend.load()` 只在主路径 `ENOENT` 时才尝试 legacy 路径；文件存在但读取失败（非 ENOENT）或 JSON 解析失败 → 抛 `SessionCorruptError`（`code: 'session_corrupt'`，带 `path` 与 `cause`）。主路径存在（包括属于其它 tenant）即不再回退 legacy。
  3. **损坏文件不可被静默删除**。`FileSessionBackend.delete()` 一律先 `load()`：文件不存在或属于其它 tenant → no-op；损坏 → `SessionCorruptError` 向上传播，**不 unlink**。tenant 模式的 `FileRunStore.load()` 同样把非 ENOENT 读取错误、JSON 解析失败与非法 checkpoint 形状视为损坏并抛错；`delete()` 不再吞掉该错误。非 tenant 的 `FileRunStore` 保持 0.3 的宽松语义（损坏 → `null`）。
  4. **列表降级**。`FileSessionBackend.listRich()` 逐个加载，单个文件抛 `SessionCorruptError` 时只跳过该项并继续，不让整张列表失败；直接 `load()` 仍然抛错，保证损坏文件不会被后续 save 覆盖。
  5. **删除冲突检查全量分页**。`deleteSessionData` 以 `limit: 200`、`offset` 递增遍历该 session 的全部 run（页数上限 10,000），收集所有 `running` / `interrupted` 后才决定是否抛 `SessionDeleteConflictError`。为此 `RunStore.list` 增加可选 `offset`（缺省 0，作用于排序、过滤之后的切片）；`limit` 语义不变。
  6. **兼容性**：`RunStore` 接口只增加可选参数；`MemoryRunStore` / `FileRunStore` / SQLite 实现保持签名兼容。新增的 `SessionCorruptError` 从根入口与 `@vessel/core/session` 导出。默认 durable 改变的是持久性而非可观察内容；`durable: false` 可精确恢复旧行为。非 tenant 的 run 读取语义不变。

- **备选**：(a) 只在调用方显式要求时 fsync——默认路径仍会在掉电时丢数据，且调用方很难判断哪些写需要耐久性；不取。(b) 损坏时返回 `null` 并依赖备份——下一次 save 会覆盖唯一副本，数据恢复窗口被关闭；不取。(c) 删除时先尝试解析，失败则按“不存在”处理——会把归属未知的文件删掉；不取。(d) 冲突检查只查 `running` 状态——`interrupted` 同样可 resume，仍会被删除；不取。

- **后果**：每次 session / checkpoint 写入多一次文件 fsync（目录 fsync 在 Windows 上通常被跳过），写入延迟上升、掉电后的可见性更可控。损坏从“静默丢失”变为“显式错误”：`load` / `delete` 的调用方需要处理 `SessionCorruptError`，列表视图则降级跳过。全量分页让删除冲突检查的成本从固定 200 条变为 O(runs)，换掉“活动 run 被漏判后删除”的正确性风险。该加固不提供损坏自动修复、备份或 fsync 失败重试。

- **关联**：ADR-040（durable run / checkpoint）、ADR-046（文件优先存储）、ADR-049（多租户隔离）；`packages/core/src/session/atomic-write.ts`、`file-backend.ts`、`run-store.ts`、`delete-session.ts`、`types/run-store.ts`。

## Errata（0.49 T5，不改原结论）

- **tenant 维度移除**：原文的「tenant 模式 foreign 判定」与「非 tenant 宽松语义」分支不再适用；单公司根布局下统一为中性语义。损坏检测、`SessionCorruptError`、列表降级、删除冲突分页与 `atomicWrite` 的 durable 默认值均不变。
- **根布局**：数据直接位于 `<dataDir>/sessions` / `runs` / `events`；没有 `tenants/<tenant_id>` 层，也不再透传 `tenantId` 给 `FileRunRecordStore`。
- **写意图锁**：写前互斥统一为 data-dir 级写意图锁（`src/data-lock.ts`），错误码 `data_locked`；运行时不获取写者锁。session / run 锁不变。

## Errata（2.3 q-delete-integrity，决策 3 机制精化，不改原结论）

- **结论逐字保全**：决策 3「损坏文件不可被静默删除」不变——删除守卫覆盖 C1–C5 全部 ADR 损坏类（读错误 / 头部区截断 / 头部形状不认 / 正文区截断 / 归属不符），损坏抛 `SessionCorruptError` 零删除（壳与 runs/events 级联都不动），恢复窗口不关闭。决策 2 的损坏判定口径（非 ENOENT 读错误 / JSON parse 失败 = 整份结构级）不变。
- **机制精化（非结论修订）**：原文「`delete()` 一律先 `load()`」精化为分层单趟守卫——**删除编排层** `deleteSessionData`（`delete-session.ts`）先 **L1 元数据快判**（`existsVerified`：stat + 头部标量，缺失/头部损坏早拒，先于冲突检查与级联），壳存在时再 **L2 单趟整份结构校验**（`loadForRead`：(path,size,mtime) 快照缓存共享，温态零额外 parse、冷态整份 parse ≤1 次/会话/戳）；**存储层** `FileSessionStore.delete` 持 L1 存在性/归属守卫（unlink 前最后一道确认）。全部删除路径经 core 单源一处全覆盖（prune/autoPrune/RPC/CLI/TUI/agent 级联），无第二套判据。旧后端（无 `existsVerified`/`loadForRead`）双回退 `load`，行为逐字节不变。
- **C4 缺口不排除出守卫**：L1 头部快路径读到 `"messages"` 键即停，对正文区结构损坏（C4，messages 占壳 ~94% 字节，随机 bit-rot 约 94% 落 L1 盲区）漏检；故 L2 整份 parse 守卫保留以挡 C4。两条廉价 L2 替代（侧车 attestation / 纯读侧结构扫描）已证伪。若未来认定 C4 应排除出删除守卫（接受 L1-only），那是**决策 3 结论修订**，须用户裁定 + ADR 修订流程，本 errata 不擅自降守卫。
- **论证锚点**：q-delete-integrity-model 设计稿（外层仓 `docs/dev/design/q-delete-integrity-model-design.md`）§2.2 损坏类×检查器矩阵 / §2.3 廉价替代证伪 / §3 单趟守卫 / §4 交互面保全对照。交互面（`SessionCorruptError` 传播 / 损坏零删除 / 列表降级 / 删除冲突分页 / `sessions_deleted` 计数 / 缺失 no-op / 归属确认 / `session.deleted` 事件）全保全。
