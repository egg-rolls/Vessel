---
title: federation 与 peers：跨节点配置
kind: config
audience: [operator, developer]
summary: peers 每个字段的约束、四类被静默丢弃的留痕、别名唯一性 fail-loud，以及最大跳数与限速的取值区间。
since: 2026-12-10
triggers: [federation, peers, node_id, team_id, token_env, token_secret, direction, allow_directory, max_hops, rate_limit_per_minute, 别名, fail-closed]
---

# `federation:` 与 `peers[]`

> **这页解决什么问题**：要连另一个节点的 team 时，写哪几个字段、哪些值会被**直接丢弃**、别名为什么不唯一就报错。

## 顶层四要素

| 键（YAML） | 类型 | 缺省 | 约束 |
|---|---|---|---|
| `federation.enabled` | 布尔 | **true**（判定是 `!== false`，只有显式写 `false` 才关） | 只认布尔 |
| `federation.max_hops` | 整数 | **4** | `1`–`16`（跨节点跨越次数上界） |
| `federation.rate_limit_per_minute` | 整数 | **60** | `1`–`600`；**没有「不限制」值** |
| `federation.allow_file_secrets` | 布尔 | **true** | `false` ⇒ 平台密钥库不可用时**不**回退到 0600 文件（fail-closed） |
| `federation.peers[]` | 数组 | `[]` | 见下表 |

> ⚠ 事实标注：`packages/config/src/types/team.ts:58` 的注释曾写「缺省关闭」，但**运行时判定是 `enabled: federation?.enabled !== false`**（`src/federation/federation-config.ts:206`）——即**缺省开**。本页按运行时代码写。注释已由后端域裁定**改为匹配实现**（`b4016263`，分支 `feat/federation-default-comment`，待合入 main）；合入后本条注记即可删除。

## `peers[]` 每字段

YAML 写 snake_case（`node_id`／`team_id`／`token_env`／`token_secret`／`ca_file`／`local_team_id`／`allow_directory`），loader 递归转 camelCase。

| 字段 | 必填 | 约束 |
|---|---|---|
| `node_id` | ✅ | `^[A-Za-z0-9_-]{1,64}$`；**不得等于本机 node_id** |
| `team_id` | ✅ | `^[a-z0-9][a-z0-9-]{0,63}$`；同一 `node_id:team_id` 不得重复登记 |
| `name`（对端别名） | — | `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`；空串视同未登记；**大小写不敏感唯一**，重复即报错 |
| `url` | `direction` 含 `out` 时必填 | 绝对 http(s)；**不带 userinfo／路径／query／hash**；**非回环必须 https** |
| `token_env` | 二选一 | 环境变量名；与 `token_secret` **不能同时写** |
| `token_secret` | 二选一 | `true` ⇒ 从 node SecretStore 取（key `peer:<nodeId>:<teamId>`） |
| `direction` | — | `in`｜`out`｜`both`（运行时缺省 **both**） |
| `local_team_id` | — | 只用于**入站**映射（对端的 team 落到本机哪个 team） |
| `allow_directory` | — | 布尔；**缺省 false**（只有显式 `true` 才允许对端做 team-info 目录查询） |
| `token` | ❌ | **明文 token 是非法键**：`federation.peers[i].token is not allowed; use tokenEnv` |

别名是**纯本地短名**：解析时展开成全 `node_id` 上 wire，**别名本身永不出网**；未登记＝该 peer 只能按 `node_id` 寻址。两条硬底线：别名只在已登记 peers 内**唯一**匹配（**重复即 fail-loud，不按序取第一**）；2 段既命中本机 team 又命中 peers 别名时 `ambiguous_segment`。

## 四类「被丢弃」的留痕（fail-closed）

`resolveFederationOptions` 会把不合格的 peer **整条丢弃**并记一条 issue，不会带半成品凭据上线：

| issue | 含义 |
|---|---|
| `missing_token` | `token_env` 指向的变量为空／`token_secret` 在 SecretStore 里查不到 |
| `self_peer` | 登记的 `node_id` 就是本机 |
| `duplicate_token` | 同一个 token 命中多个 peer（入站匹配无法确定落点，不能静默择一） |
| `invalid_config` | 形状不合格（含**非法别名整条丢弃**） |

这一层在校验之后跑：validator 拦「能静态判定的」，这里拦「要读 env/SecretStore 才知道的」。

## 关键自查命令（只读）

```bash
vessel config explain federation            # max_hops / rate_limit / enabled 逐层值
vessel config explain federation.peers --json
```

查「到底生效了几个 peer」看启动日志里的 issue 计数（`missing_token` / `duplicate_token` 出现即说明有 peer 没上线）。

## 不要误判

- 「配了 peer 但流量不通」→ 先看有没有 `missing_token`：**token 缺失＝整条 peer 不上线**，不是网络问题。
- 「两个 peer 用同一个 token」→ 两条都被丢（`duplicate_token`），入站无法决定落点。
- 「非回环 peer 用 http 起不来」→ 非回环必须 https（校验期就报，不给你明文通道）。
- 「`federation` 整块没写，是不是关的」→ **是开的**（无 peer 时不产生流量）；要关就显式 `enabled: false`。

## 注释与实现的一致性（已处置·记录备查）

`packages/config/src/types/team.ts:58` 原注释「缺省关闭；不做自动发现」与 `src/federation/federation-config.ts:206` 实现 `enabled: federation?.enabled !== false`（缺省开）方向相反。

处置结果：**改注释匹配实现**（不缩小现有能力）——`b4016263`，分支 `feat/federation-default-comment`，**待合入 main**。本页按实现写，即终态口径。

## 出处

- 校验：`packages/config/src/validator/models.ts:516`（合法键集）、`:536`（别名形状）、`:543`（`validateFederation`）、`:625-643`（node_id / team_id）、`:686-700`（别名唯一）、`:704-716`（`direction` 与 `url` 必填）、`:725-748`（token 二选一）、`:762-771`（重复 peer）
- 形状常量：`packages/core/src/transport/wire-ids.ts:17,20`；`url`：`packages/config/src/validator/shared.ts:68-85`（非回环必须 https）
- 运行时归一化与丢弃：`src/federation/federation-config.ts:5`（归一化清单）、`:206`（`enabled` 缺省判定）；issue 类型 `:55-59`，丢弃点 `:112,122,130,136,144,151,200`
- 类型：`packages/config/src/types/team.ts:33-77`（`FederationPeerConfig` / `FederationConfig`）
