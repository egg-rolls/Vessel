---
adr: 111
title: 代理面授权单元＝命名空间级：无方法级技术护栏，覆盖属治理面与 authority 同一性（authz 口径收口）
status: accepted
date: 2026-12-11
accepted_by: architect-steward（口径收口·判定件 c7a5d0e1 经 PM 判件 PASS）
related: [q-chat-body-toolbar-gluing, q-proxy-read-method-classification（归档）, q-bridge-write-tier-autoapprove-scope, q-proxy-principal-escalation, ADR-101, ADR-099]
tags: [authz, proxy, namespace, governance, security-posture]
---

# ADR-111 代理面授权单元与无技术护栏姿态

> 触发：`q-chat-body-toolbar-gluing`（白名单前缀 gluing 事实面判定）。判定件 `docs/dev/reports/q-chat-body-toolbar-gluing-verdict-backend-arch-lead.md`（backend-arch-lead·outer `c7a5d0e1`·三件齐：确定性复现／负例／三选一结论）。PM 判件 **PASS**。本 ADR＝architect 侧 authz 口径收口；零改码。

## 背景（判定件事实链·已核）

1. 代理闸**只判命名空间**：`platform/proxy-config.ts:316-334` `checkRpcMethod` 取 `method.slice(0, indexOf('.'))` 判是否 ∈ `ALLOWED_RPC_NAMESPACES`（`proxy-config.ts:82` = `NODE_RPC_NAMESPACES` 单源派生）；无方法级 permission 判定、无 read/write 区分。`plugin` 是唯一动态命名空间（`rpc-namespaces.ts:55`，`:86` 注入全集）⇒ **整个 `plugin` 命名空间是一个放行单元**——这就是「前缀 gluing」的实质。
2. 两个消费者同一判据：HTTP `POST /v1/rpc`（`proxy.ts:425-447`）与 WS 帧（`proxy.ts:716-723`）⇒ **不存在「换通道绕过」的第二条路**（此前「HTTP 绕闸」疑虑已实测排除）。
3. node 侧唯一读写闸＝dispatcher rank（`rpc.ts:613-614` `ROLE_RANK[principal.role] < ROLE_RANK[method.permission]` ⇒ forbidden）；而代理上游凭据是 **node token**（`proxy.ts:974-988`，`Authorization: Bearer <node token>`）⇒ node 侧解析 `{role:'admin'}`（`tenant.ts:104-127`）⇒ **该闸对代理流量形同无效**——不是「闸被绕过」，是 authority 同一性。
4. 插件方法面只由 `contributes.rpc[]` 声明决定（未声明 ⇒ `method_not_found`）；id/name 各有正则、宿主拼名禁点号（`plugin-host/registry.ts:22-24/36-43`）⇒ 前缀粘合不能粘出跨命名空间方法名。插件 handler **没有调用者身份入参**（model-registry `index.ts:606`）⇒ 插件层不构成防护。
5. 负例实测（判定件）：经代理以 admin principal 调 `plugin.model-registry.{credential_set,credential_remove,model_set}` ⇒ **ALLOW 且 handler 真被调用**；对照 `read` ⇒ `forbidden`、未声明方法 ⇒ `method_not_found`（判据有区分力，非全放行）。

## 决定（收口口径·五条）

1. **授权单元＝命名空间级**。代理面对 `plugin` 命名空间的放行是**整个命名空间**，方法级读写在代理面**不存在**。此为实现事实，不是缺陷判定。
2. **代码里没有方法级等价防护**。这句话必须随口径一起读：任何「风险已被覆盖」的表述都不许被读成「有技术护栏」。
3. **覆盖的确切含义＝治理面＋authority 同一性**：
   - 治理面（决定性）：用户 **2026-12-09 裁**——移除 `DENIED_RPC_METHODS` 灾害操作表／只保留对外来请求防护（OAuth 等外部边界）／不对内部机制与 AI 设严格限制；同裁把「方法级读写分类＋读白名单」判为被否的防御性设计，`q-proxy-read-method-classification` 因此归档、分支留档不合入。
   - authority 同一性：代理路径**不新增权限等级**，代理写＝既有 node admin 面的**子集**（同 token 直连亦 admin）。
4. **恢复方法级闸＝先推翻用户 12-09 裁**——只有用户能裁。这不是「实现缺失」，不得以工程理由自行补闸。
5. **条件附录已备好**（判定件 §7：修批范围＋五条不做清单）：治理面一旦变更，本项立即转「需立修批」，无需重新调查。

## 残留风险（明示·不并入本 ADR）

覆盖成立的前提＝**平台不对外多用户暴露**。若平台对外暴露且多用户登录 ⇒ **登录用户即 node admin**（登录态是「是否已认证」，不是「能调哪些方法」，`platform/server.ts:733-768`）。该前提不在本 ADR 保证范围，已另立卡 `q-proxy-principal-escalation`。

## 后果

- 零代码改动；本 ADR 是**姿态留痕**，不构成安全承诺，也不改变任何运行时行为。
- 任何人提议加方法级闸／改白名单语义 ⇒ 须先取得用户 12-09 裁的推翻或修订，再走 ADR 变更（supersede），不许在卡里静默改。
- 与 `q-bridge-write-tier-autoapprove-scope`（桥面 write-tier 免人批＝另一授权面）同属 authority 姿态族，各自留痕、互不替代。