---
title: 任务看板：字段含义与归档
kind: guide
audience: [user]
summary: board.json 每一列/每个字段对使用者意味着什么，怎么按列和负责人扫板，以及归档为什么必须人确认。
since: 2026-12-10
triggers: [看板, kanban, board.json, column, status, owner, progress, archive, 归档, 任务, 优先级]
---

# 任务看板

> **这页解决什么问题**：看板上的每一格到底是什么意思、你勾掉一张卡会发生什么、为什么它不会自己消失。

## 一、板长什么样

看板就是一个 JSON 文件（缺省 `<cwd>/docs/dev/kanban/board.json`），结构极简：

```json
{
  "board": "看板名",
  "updated": "可选时间戳",
  "note": "可选说明",
  "columns": ["列1", "列2", "..."],
  "tasks": [
    { "id": "唯一 id", "title": "一句话", "column": "所属列",
      "owner": "谁在做（可选）", "branch": "关联分支（可选）",
      "progress": "自由文本进展（可选）" }
  ]
}
```

## 二、字段对你意味着什么

| 字段 | 含义 | 使用代价 |
|---|---|---|
| `id` | 卡的唯一标识 | 归档、查详情都用它；**不填就没法被引用** |
| `title` | 一句话说清做什么 | 列表里只看得到这一行 |
| `column` | **卡的状态就是它所在的列**（`status` 是 `column` 的别名，两者同义） | 列名不在 `columns` 里 ⇒ 归入**兜底列「未分类」**，不会让整板崩 |
| `owner` | 谁在做 | 决定**谁有权归档这张卡**（见第四节） |
| `branch` | 关联的代码分支 | 便于从卡跳回改动 |
| `progress` | 自由文本进展 | 列表只给**首句**（扫板不灌上下文）；详情页给全量 |

## 三、怎么扫板

```bash
vessel kanban list                              # 每卡一行摘要（progress 只取首句）
vessel kanban list --column 进行中               # 按列过滤
vessel kanban list --owner <谁>                  # 按负责人过滤
vessel kanban view <卡 id>                       # 单卡全字段（含全量 progress 与未知键）
```

三个过滤旗标都可用、都加 `--json` 拿纯数据。`column` 与 `status` 是同一件事——同传且值不同会被判为矛盾参数。

## 四、归档：只有你勾选才会发生

- **绝不自动归档**。只有人在 Web 控制台里勾选并确认，才会触发归档。
- 归档做两件事：把卡从 `tasks` 里移除、把**原始全字段 + 归档时间**追加进同目录 `archive.json`（append-only）。
- 写序是**先 archive 后 board**：中途失败最坏留下「两边都有」的重复（可恢复），**不丢任务**；重试会自动收敛。
- 权限：卡 `owner` 本人、人类、或 owner 传输可归档；agent 面**只能归档自己名下的卡**。

## 五、边界与容量

| 项 | 值 |
|---|---|
| 单板文件上限 | **2 MiB**（超出报 `quota_exceeded`，fail-closed 不写坏板） |
| 任务软上限 | **2000**（超出截断并给 warnings） |
| 坏数据 | 单卡字段不合法 ⇒ 该卡降级并记 warning，**不拖垮整板** |
| `archive.json` 损坏 | `conflict` 直接报错，**不覆盖** |
| 换板 | `kanban.board_path` 热应用：改完下一次请求即用新板 |

## 六、不要误判

- 「卡不在列表里」→ 先看它的 `column` 是不是写错进了「未分类」兜底列。
- 「归档后找不到卡」→ 它在同目录 `archive.json` 里，按 `id` 搜。
- 「两个地方都有这张卡」→ 归档中途失败的**已知可恢复中间态**，再归档一次会收敛。
- 「板显示不全」→ 超 2 MiB / 超 2000 张会截断并给 warning，不是丢数据。

## 出处

- 数据结构与归一化：`packages/serve/src/gateway/methods/kanban.ts:63-90`（`KanbanTask` / `KanbanBoard` 字段与 `warnings`）
- 读面与过滤：同文件 `:8-12`（`list` 摘要、`column`/`owner`/`status` 过滤、`status`＝`column` 别名）、`:291-306`（`progress` 首句截断）
- 写面与写序：同文件 `:12-22`（仅人确认触发、append-only、先 archive 后 board、重试自愈）、`:347-384`（归档权限判定）
- 容量与错误码：同文件 `:86-90`（2 MiB / 2000 上限）、`:22-28`（`not_found`/`invalid_params`/`quota_exceeded`/`conflict`/`internal`）
- 热应用：`packages/serve/src/gateway/methods/config.ts:157-160`（`kanban.boardPath` 热更新）
- CLI 包装：`src/cli/command-spec/kanban.ts:32-44`（`kanban list` 的 `--column/--owner/--status/--json`）、`:91-99`（`kanban view <id>`）
