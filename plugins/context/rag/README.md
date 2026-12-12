# `rag` 插件 · 检索与评分（L4）

规格：`docs/dev/plans/rag-plugin.spec.md` §8。卡：`docs/dev/plans/rag-retrieve-score.card.md`。

## 阈值 `min_score` 的凡例（卡 M2，`grep` 可检）

`P=0.70` 等价于 `cos≥0.40`（因 `cos_norm=(cos+1)/2`），而经验上「无关带」多在 `0.50–0.60`（即 `cos 0–0.20`）。别把 0.70 当成余弦相似度。

- `final` 是**绝对分**：`(cos+1)/2` 与 `rerank` 的仿射归一化都只依赖该条自身；
  **禁止** min-max/softmax/z-score/RRF/`max×α` 这类集合相对归一化（会让 P 永久失效）。
- `final >= P` 才命中（含等号）。`P < min_score_floor`（缺省 0.55）⇒ 夹到 floor 并回 `threshold_clamped:true`。
- 没有条目过阈 ⇒ `status='no_relevant'`（带 `threshold` 与 `max_score`），**不凑数**。
- 返回只给 `path + start_line/end_line + 截断正文`（`hit_text_chars` 按 **Unicode 码点**计），全文用既有 `read` 工具。

## 结构

- `src/retrieve.ts`：R1–R11 管线（scope → 关键词硬过滤 → 候选 → rerank → 绝对归一化 → 阈值 → 排序截断 → 契约）。
- `src/rerank.ts`：`RerankPort` 与两种实现（`lexical` 本地确定性 / `http` 可注入 fetch，`shape: scores_in_order | results_index_score`）。
- `src/port.ts` / `src/store-file.ts`：存储端口与文件实现（L3，卡片 `rag-store-file`）。
- `src/chunker.ts` / `src/ingest.ts`：摄取侧（L2，卡片 `rag-ingest-incremental`）。
