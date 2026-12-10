---
title: agents.update：改成员属性与上级
kind: api
audience: [integrator]
summary: agents.update 是批量方法，回执按条返回；改 parent_id 等于换归属，model 改动可能要到下一具身体才生效。
since: 2026-12-10
triggers: [agents.update, parent_id, owner, model, thinking_level, active_workspace, changes, applies_to, next_body, respawned, 部分成功]
---

# `agents.update`

> **这页解决什么问题**：批量改成员属性时，「成功」到底覆盖了什么、哪一项改动其实还没生效。

## 参数

```json
{
  "agents": [
    {
      "agent_id": "<必填>",
      "name": "可选",
      "model": "可选",
      "thinking_level": "可选（'auto' = 清除档位）",
      "system_prompt": "可选",
      "role": "member | temporary（可选）",
      "team_id": "可选",
      "parent_id": "可选：新上级成员 id",
      "active_workspace": "可选：非空＝绑定，空串＝清除"
    }
  ]
}
```

每一条**至少**要有 `agent_id` ＋ 上面至少一个可改字段，否则该条返 `invalid_params`（不是整个调用失败）。

权限：`write`。目标必须在 roster 里（**roster 读失败也算不在**，fail-closed），且必须是**你拥有的**（你本人或你的下级）——否则 `not_found` / `forbidden`。

## 返回

```json
{ "results": [ { "ok": true, "agent": {...}, "changed": ["model"], "applies_to": "respawned" } ] }
```

失败条目：`{ "ok": false, "code": "invalid_params|not_found|forbidden|conflict", "error": "...", "run_id": "冲突时的活体 run" }`。

## 回执语义

| 判定 | 看什么 | 含义 |
|---|---|---|
| **成功** | 该条 `ok: true` | `changed` 给出**实际改了哪些键**；没列出来的就是没改（传了但值相同也会不出现） |
| **部分成功** | `results[]` 逐条独立 | 一批里可以通过 A、拒绝 B——**没有「整批回滚」**，按条处理 |
| **未生效（最重要）** | 该条 `applies_to` | `"respawned"` = 已换新身体立刻生效；`"next_body"` = **这具身体不变，要等下次换体**（`respawn_error` 给出为什么没换）；`system_prompt` 改了必定是 `next_body` |
| **已受理但被占用** | `code: "conflict"` ＋ `run_id` | 目标正在跑，改动没落地 |

`parent_id` 专项：

- 改上级会**同步改 `owner`**（单一语义：parent 就是 owner）。
- 写时预防成环：不能是自己（`parent_id cannot be the agent itself`）、不能是不存在的 id（`parent_not_found`）、不能是自己的后代（`parent_id cannot be a descendant of the agent (cycle)`）。
- team 作用域令牌要求新上级**同 team**，跨 team 直接 `forbidden`。
- **它是归属变更，不是普通属性**。schema 层面没有「锁」，但既定治理口径是**一次性的、不自行回退**：跨部门/跨组织的迁移完成后，回退要走与迁移同样的授权，而不是随手改回去。

## Limitations

**① 表现**：`ok: true` 之后，被改的 `model` / `system_prompt` 在**当前会话里看不到变化**。

**② 触发条件**：该成员**没有活体**（没在跑）、或换体失败（`respawn_error` 非空）、或改的是 `system_prompt`（本就不重建身体）。此时 `applies_to` 为 `next_body`。

**③ 规避三步**：
1. 读回执的 `applies_to`，别只看 `ok`；
2. `next_body` 时，确认目标是「等下次换体」而不是漏改——`changed` 里有 `model` 就说明**配置已落**；
3. 需要立刻生效时显式换体（换体前把交接信息写进 `startup_prompt`，新身体不继承当前对话）。

## 相关

- `agents.list`（含 `depth`／`parent_id`／`blocked`／`thinking_level` 只读外露）与 `agents.tree` 用来看改动后的实际树形。
- 关闭/换体属不可逆或高风险动作：`agent.close` 恒走人工审批（见 [`03-guide/approvals.md`](../03-guide/approvals.md)）。

## 出处

- 方法与参数/返回 schema：`packages/serve/src/gateway/methods/agents.ts:1514-1545`（`params_schema`）、`:499-533`（`agentLifecycleItemSchema` / `result_schema`，含 `applies_to`／`respawn_error`）
- 逐条语义与归属闸：同文件 `:1546-1660`（roster fail-closed、`ownedByCaller`、至少一字段、team 作用域限制）
- `parent_id` 写时校验（自环/存在性/成环）与 owner 同步：`packages/agent/src/service.ts:8780-8805`（`assertParentAssignable`）、`:8455-8470`（显式 `parent_id` 优先于角色转换派生值）
