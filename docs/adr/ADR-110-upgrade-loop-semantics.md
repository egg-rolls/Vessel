---
adr: 110
title: 升级闭环语义：双轴分离、单一读数源、boot 代码身份与 commit 级回滚
status: accepted
date: 2026-12-11
accepted_by: architect-steward（口径裁定 2026-12-11T08:40:00Z·落号 110·PM 判件权分离）
related: [q-upgrade-loop, R-19 q-deploy-state-visibility, ADR-109, ADR-086, q-build-provenance, q-tree-dev-drift]
tags: [upgrade, deploy-state, single-source, evidence-tier, rollback, observability]
---

# ADR-110 升级闭环语义

> 背景：升上去→确认生效→出事回滚全程靠人盯，当天两次把旧状态当现状态。用户批为下一优先主线。
> 口径由 architect-steward 裁定（PM 授权口径/ADR），判件权 PM；实施交 backend-steward。
> 对象基线：inner `3ec224c3`（本 ADR 引用的 file:line 均在此 tip 亲核）。
> 修订：2026-12-11 PM 判定通过＋补充——残留加 `build_content_mismatch`，需构建部署类 `proven` 须内容指纹（非 hash 变化/mtime）；引用 main 批 P1 卡 `q-build-provenance`／`q-tree-dev-drift`。

## 背景（为什么必须做决定）

「升级是否成功」今天没有可机读的正证：`health.get` node 面无 commit/build（`packages/serve/src/gateway/methods/config.ts:655-689`·诚实界③），`restart --preflight` 的 `deploy.running_commit` **恒 'unavailable'**（`src/gateway/restart-preflight.ts:27-30`），唯一效果读数是单侧否定证明 `predates_checkout`（`started_at < checkout_commit_at ⇒ 必未含该 commit`，`:294-295`）。verify 因此只能落 unknown，被行动轴 `partial` 吸收（`restart-criteria.ts:292-303`／`restart-command.ts:304-322`）——**「partial」被读成「没换成功」，而码其实已换**。效果事实没有自己的字段，是错分的结构根因。

## 决定 1（双轴分离）

- 行动轴：既有 lifecycle stages/outcome（`success|partial|failed`）语义原样保留，只描述执行与确认。
- 效果轴：独立机读字段，取值 `proven | inferred | unverified | disproven`（判定见决定 3）。
- **「升级成功」**：验收全 PASS ⇔ `effect=proven` ∧ `residue=[]` ∧ `rollback.performed=false`。`partial` 仅可出现在行动轴；效果轴独立汇报，二者不得互相吸收。
- 顶层 outcome 枚举不扩；回滚以结构化字段 `rollback{performed,target_commit,effect,reason}` 承载，不新增枚举值/错误码语义。

## 决定 2（单一读数源·前提）

四条读源，对象不同·合法异源，禁混用：

1. **进程身份**：`health.get` node `{pid, started_at}`（进程自钟，单时钟）。
2. **代码身份**：`boot_commit`（boot 冻结，见决定 3）。
3. **checkout 身份**：命令执行刻 `git rev-parse`（worktree 对象，非进程对象；`src/shared/version.ts` 的调用时读＝checkout 面，**不得**用来答「跑哪版」）。
4. **审计记录**：升级命令在最终状态判定点（出口分叉）落机读审计；「上次升级结果」只认审计记录，禁日志字符串匹配。

跨源时钟相减禁（pid 记录 ISO started_at ↔ health epoch 的 ±30s 属身份核对，非测量）。`predates_checkout` 保持单侧否定语义，不得当正证。

## 决定 3（boot_commit 契约·吸收 R-19 最小 commit 读面）

- `health.get` node 块 **additive optional** `boot_commit?: string`（可选 `boot_commit_at?: number`）。
- boot 时一次捕获冻结（gateway 装配 `startedAt` 同点），值＝启动 worktree 的 git short commit；**调用时重读禁**；无 git（tarball）⇒ `undefined` 不臆造。
- `deploy.running_commit` 改由 boot_commit 同源填充；缺失保持 'unavailable'（不是第二套读数，同一字段升级来源）。
- 证据分级：`proven`＝boot_commit==target（success 必要条件）；`inferred`＝pid 换∧时序∧checkout 钉住（并发移动假设显式，不作成功）；`unverified`＝无 git/探针不可达；`disproven`＝predates_checkout=true。
- **需构建部署类的 `proven` 判据＝内容指纹**（PM 追加·2026-12-11）：`dist_digest`/`inputs_digest` 须由**磁盘内容**算（禁从提交图推）；`hash 变化`/mtime/`build.json.commit`（ref 面）**不参与判定**。指纹相等只证「同一产物」，不证「含某改动」——后者须内容标识新旧对照（单一指标过＝未验）。见 `q-build-provenance` 卡。
- 脏工作区：boot_commit 不标识未提交改动，preflight 必须报告干净/脏；proven 档前提＝boot 时干净。
- 性质：additive 字段≠新 RPC 方法（先例 R-33/M3/node_name），域内定＋立卡＋落板＋知会（catalog 重生成＋backend 双签）。R-19 剩余（漂移位/错误可区分）留原卡。

## 决定 4（commit 级回滚）

- 粒度＝commit 级（process 级重启同码≠回滚；version 级过粗）。
- 回滚目标在命令开始时从**升级前进程 boot_commit** 钉住，不用回滚时 `HEAD~1`（高频前进会回掉他人合入）。
- 「已回滚」证明＝同一效果判据：pid 换 ∧ `boot_commit==钉住值` ∧ 残留空。
- git 机制非破坏：ff-only 前进；回滚遇未提交/未跟踪将被覆盖⇒拒并报 `dirty_worktree_blocked_rollback`；禁 `reset --hard`/`clean` 他人文件；git 对象保全。回滚不可行⇒`outcome=failed`＋显式残留，禁静默。
- **回滚点级别＝两级**（当前版＋上一版）并**明示风险：只保证回到上一版**；不为了凑三级造旧产物（造旧产物＝造假证据）。
- **树面 ff 唯一入口＝升级命令**（tree-guard＋备份＋after_head 回执，校验同源、回执同形）；**merge-runner 是 ref-only 面、不落树**；禁止在别处另开第二套树面 ff 入口（2026-12-11 PM 采纳）。

## 决定 5（残留分类·fail-closed）

typed 机读列表：`stale_pid_record`／`foreign_live_process`／`accepted_reservation_pending`／`mixed_boot_commits`／`dirty_worktree_blocked_rollback`／`build_content_mismatch`（产物内容与 checkout 不符——dist_digest/inputs_digest 任一不符，或构建输入树≠HEAD；实证：新 `2abeaceb…`/旧 `051608a2…` 同 59 文件内容可区分，`inputs_digest a3fa2ae5…` files=582 由磁盘内容算；见 `q-build-provenance`／`q-tree-dev-drift` 卡）。

- 空列表＝「未检出」非「不存在」断言，探针覆盖范围随输出声明；探针不可达⇒`residue=unknown`，禁空。
- 0 类读数语义写死（0≠未测；未测以 unknown 表达）。

## 后果

- `health.get` result_schema 与 rpc-catalog 需重生成；backend 双签；frontend/ops 知会（消费面新增可选字段，向后兼容）。
- 升级命令的验收断言 A1-A5 机检化（含负控/正控成对、结论只来自命令输出）；判件权 PM。
- 本 ADR 不引入：新 RPC 方法、新权限档、新 RPC 错误码语义、多节点滚动、窗口调度、drain 预算改动、UI。
- 后续偏离须新增 ADR supersede；本 ADR 口径解释权归 architect-steward。