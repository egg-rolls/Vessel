# `rag` 插件 · 检索与评分（L4）

> **验证状态**（2026-12-12 更新，取代旧的「stub embedder 未验」声明）：embedding 已收敛为**单一
> OpenAI 兼容协议**（`POST {base_url}/embeddings`，`4db63314`），并已在本机 **ollama v0.24.0 + `bge-m3`
> （1024 维）真端点**实测：40 篇中文 / 1.1MB ⇒ **39 ok ＋ 1 skipped**（`INDEX.md` 超 400 chunks）、
> **490 chunks / 490 vectors**、摄取 **52.7s**、5 问 **top3 5/5**、相关分 **0.77–0.88**、查询 **0.43–0.53s**
> （证据 `TEMP/evidence/20261212T1900Z-rag-e2e/`；本文「阈值标定」段同一批读数）。
> **仍未验两项**（不是「全绿」）：① **512MiB 真实规模**——现测语料仅 1.1MB，规模下的内存/耗时/分卷行为未压；
> ② **真进程 kill 崩断**——K6 只做「rename 前抛错」注入，未在摄取中途真 kill 进程验证恢复。

规格：`docs/dev/plans/rag-plugin.spec.md` §8。卡：`docs/dev/plans/rag-retrieve-score.card.md`。

## 阈值 `min_score` 的凡例（卡 M2，`grep` 可检）

`P=0.70` 等价于 `cos≥0.40`（因 `cos_norm=(cos+1)/2`），而经验上「无关带」多在 `0.50–0.60`（即 `cos 0–0.20`）。别把 0.70 当成余弦相似度。

- `final` 是**绝对分**：`(cos+1)/2` 与 `rerank` 的仿射归一化都只依赖该条自身；
  **禁止** min-max/softmax/z-score/RRF/`max×α` 这类集合相对归一化（会让 P 永久失效）。
- `final >= P` 才命中（含等号）。`P < min_score_floor`（缺省 0.55）⇒ 夹到 floor 并回 `threshold_clamped:true`。
- 没有条目过阈 ⇒ `status='no_relevant'`（带 `threshold` 与 `max_score`），**不凑数**。
- 返回只给 `path + start_line/end_line + 截断正文`（`hit_text_chars` 按 **Unicode 码点**计），全文用既有 `read` 工具。

> **阈值标定**：`min_score` 默认 0.70（不为任何模型特调）。
> 参考值：`bge-m3` 实测建议 0.75——依据 40 篇中文语料/490 chunks、5 问题×top3 共 15 个相关分落在 0.77–0.88（p50 0.819），
> 跨主题句 (cos+1)/2 ≈ 0.713；**样本量小，属初值**。生产请按 `rag_admin status` 的 `score_histogram` 每模型/每语料各自标定。

> **大文档**：单文件 chunk 数超过 `limits.max_chunks_per_file`（缺省 400，例如超大 `INDEX.md`）时，该文件会被记 `too_many_chunks` 并**整文件跳过**（`rag_admin status` 的 `errors` 可见；向量数不增、不截断索引）。需要索引这类文件请调高该上限或先拆分。

## 结构

- `src/retrieve.ts`：R1–R11 管线（scope → 关键词硬过滤 → 候选 → rerank → 绝对归一化 → 阈值 → 排序截断 → 契约）。
- `src/rerank.ts`：`RerankPort` 与两种实现（`lexical` 本地确定性 / `http` 可注入 fetch，`shape: scores_in_order | results_index_score`）。
- `src/port.ts` / `src/store-file.ts`：存储端口与文件实现（L3，卡片 `rag-store-file`）。
- `src/chunker.ts` / `src/ingest.ts`：摄取侧（L2，卡片 `rag-ingest-incremental`）。

## 配置面（L6，可复制片段 · 不含任何真实密钥）

```yaml
plugins:
  - name: rag
    config:
      enabled: true
      # main 裁 2026-12-12：**必须显式绝对路径**、无缺省根（缺省即拒），
      # 归一化（realpath 解 .. / symlink / junction）后必须落在 allowedRoots 内。
      stateDir: /abs/path/to/fleets/<fleet>/rag
      embedding:
        # embedding 只有 OpenAI 兼容一条路：POST {base_url}/embeddings
        base_url: http://127.0.0.1:11434/v1   # ollama 的 OpenAI 兼容端点；OpenAI 则为 https://api.openai.com/v1
        model: your-embedding-model
        dim: 1024                        # 数字或 'auto'（首次探针后 pin 到 <stateDir>/rag/embedding.json）
        api_key_env: YOUR_EMBED_API_KEY  # 只写变量名；写密钥字面量 ⇒ 装配期拒绝
        batch: 32
        timeout_ms: 20000
        retry: 2
      collections:
        - name: notes                    # ^[a-z0-9][a-z0-9_-]{1,31}$
          paths: ["/abs/corpus/notes", "/abs/corpus/journal"]   # 绝对路径；同闸 deny
          include: ["**/*.md", "**/*.txt"]
          exclude: [".git/**", "node_modules/**", "**/dist/**"]
          chunk: { chars: 800, overlap: 120, min_chars: 80 }
          # 保留窗（RAG 二期；缺省全关 ⇒ 不报数也不删）
          retention:
            max_age_days: 7          # 导出产物 mtime 超过 N 天 ⇒ 整文件过期；null=关
            max_chunks_total: 20000  # collection chunk 总数上限（超限按最旧产物整文件淘汰）；null=关
            auto_prune: false        # false=只报数（status.prune_preview）；true 才在 ingest 收尾真删
      retrieval:
        top_k: 40
        top_n: 8
        min_score: 0.70                  # 见下方凡例
        min_score_floor: 0.55
        rerank: { kind: none, weight: 0.5 }   # none | lexical | http（http 需 url+score_range）
        keyword_scan_max_chunks: 20000
        max_return_chars: 4000
        hit_text_chars: 800
      limits:
        max_files_per_run: 200
        max_file_bytes: 1048576
        max_chunks_per_file: 400
        run_budget_ms: 120000
        max_vectors_per_collection: 20000
```

> **embedding 只支持 OpenAI 兼容端点**（用户裁 `2026-12-12`）：`POST {base_url}/embeddings`，响应 `{data:[{embedding,index}]}`。本机 ollama 用
> ```yaml
> base_url: http://127.0.0.1:11434/v1   # ollama 的 OpenAI 兼容端点
> model: bge-m3
> dim: auto
> ```
> 原生 `/api/embed`（嵌套 `embeddings`）、旧 `/api/embeddings`（单条）与自定义字段映射**均不支持**；配置里出现 `shape`／`endpoint`／`field_map`／`headers` 会在装配期 fail-loud（`config_invalid`）。

### 保留窗（`retention`，RAG 二期 `rag-retention-window`）

`sessions` 这类会持续增长的语料要靠它收敛；**缺省全关**（`max_age_days: null`、
`max_chunks_total: null`、`auto_prune: false`），配了才起作用：

- **过期按导出产物的写入 mtime 算**（＝台账 `files[rel].mtime_ms`，即源文件 mtime），
  **绝不**按会话首帧/末帧（「7 天前开始、昨天结束」的长会话不许被误删）；
- `auto_prune: false`（缺省）⇒ `rag_admin ingest` 收尾**只报数**（`retention.prune_preview`
  与 `rag_admin status` 的 `prune_preview: {chunks, files, oldest}`），一个字节都不删；
  `true` ⇒ 收尾真删，且**索引前就跳过过期产物**（否则每轮先重嵌一遍再删）；
- 删除**只作用于本 collection 的 chunk id**（store 亦按 collection 物理隔离）；
- 结构非法（负数 / 非整数 / 非布尔）⇒ 该 collection 拒装（既有 `config_invalid`，不新造错误码）。

会话语料由 `scripts/export-sessions.ts` 生成（**只导正文、不导 thinking**）：

```bash
bun run scripts/export-sessions.ts --since-days 7 --out /abs/export/dir --dry-run   # 先看量
bun run scripts/export-sessions.ts --since-days 7 --out /abs/export/dir            # 真导
```

每会话一个 md（单文件 >1 MiB 或 chunks>400 自动分卷 `-p2.md`），每消息一段
`## [role] <ISO ts> · <session 前 8> · <message_id>`，末尾留 `<!-- session: <id> -->`。
`--since-days` 按**会话末帧 ts** 取；导出物的写入 mtime 就是保留窗的过期判据。

装配期两道闸（main 裁 `2026-12-12`，都要）：工具壳装配期复用 `buildPathBoundary` ⇒ 命中打
`collection_denied`、不装配；**插件层真闸**——`store-file.ts` 构造目录与 `ingest.ts` 写台账/扫描语料
**之前**调注入的 `PathGuard`，**生产模式未注入即拒**（fail-closed；`ask` 亦拒，后台写面无确认通道）。
本插件**不读取任何 `VESSEL_*` 环境变量**、无缺省数据根。
