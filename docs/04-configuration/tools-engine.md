---
title: tools_engine.mode：双开关怎么同时开
kind: config
audience: [operator, developer]
summary: tools_engine.mode 只有 child/pool 两值，缺省 child；与 engine_pool.size 是双开关，配错启动即报。
since: 2026-12-10
triggers: [tools_engine.mode, toolsEngine.mode, 双开关, pool, child, PoolTransport, poolDir, getUserConfigDir, engine_pool.size, M+1 双跑, 缺省关]
---

# `tools_engine.mode`

> **这页解决什么问题**：想把 node 的工具体从「每 host 一个 child」换成「直连共享池」，先搞清两个开关必须**一起**翻，以及四种组合里哪些会直接报错。

## 四要素

| 项 | 内容 |
|---|---|
| 键（YAML） | `tools_engine.mode`（报错文案写 `toolsEngine.mode`） |
| 类型 | 枚举字符串：`child` ｜ `pool` |
| 缺省 | **`child`**（现态「每 host 一个 engine child」，零回归） |
| 约束 | 非法值**启动即报错**，不静默回落 child；`tools_engine` 下**当前只接受 `mode` 一个键**，未知键报错 |
| 生效时机 | **启动期读取；翻转须重启**（回退＝翻配置 + 重启，同前） |

## 双开关：两个都得翻

- **开关 A**＝`gateway.engine_pool.size ≥ 2`：让 gateway 把池**建起来**（`0`/不写＝不建池）。
- **开关 B**＝`tools_engine.mode: pool`：让 node 的数据面**不看 child，直连池**（`PoolTransport` 取代 child supervisor）。

两者**缺省都是关**。只开一个会落进下面四种组合之一：

| 组合 | 结果 | 判定 |
|---|---|---|
| `size≥2` ＋ `mode: pool` | 池建好、node 直连 | ✅ 唯一正确形态 |
| `size≥2` ＋ 显式 `mode: child`（或写了 `tools_engine` 块但 mode 缺省） | **error**：`toolsEngine.mode must be "pool" when gateway.enginePool.size > 0 (child + pool runs M+1 engines…)` | 池 M 个 engine ＋ 每 node 一个 child＝**M+1 双跑空转** |
| `size≥2` ＋ **本份配置没有** `tools_engine` 块 | **warning**（不是 error） | 分离部署（gateway 配置与 node 配置两份文件）下合法；**单文件部署**下就是 M+1 双跑 |
| `mode: pool` ＋ `size` 为 `0`/缺省（`engine_pool` 块在） | **error**：`…size must be > 0 (>= 2) when toolsEngine.mode = "pool"` | node 无池可连 ⇒ **所有工具 fail-closed** |
| `mode: pool` ＋ 有 `gateway` 段但无 `engine_pool` | **warning** | 单文件部署漏配池；池该在平台侧开 |

作用域诚实边界：validator **一次只看同一份 config**，所以「另一侧的键不在这份文件里」只能给 warning 不能给 error。单文件部署（缺省 node／canary）双开关同份，交叉校验全覆盖。

## poolDir：mode 与 size 共用同一个目录

`pool` 分支的 `poolDir` 与 gateway 建池**同源**：

```
poolDir = getUserConfigDir()/engine-pool[-<instance>]     # ~/.vessel 下
```

- **`--data-dir`／`VESSEL_DATA_DIR` 不移动 poolDir**。
- 隔离实例**必须**设 `gateway.engine_pool.instance`，否则与主实例共用同一池目录。

## 装配差异（一句话版）

- `mode: child`（缺省）→ 每 host 一个 engine child，`dataDir = <dataDir>/tools-engine`。
- `mode: pool` → `PoolTransport` 直连 gateway 监督的池；**不再起 child**。

两种形态下 `EngineClient` 的 `getTransport` 都是**晚绑定**：supervisor 未 start / 被 disabled ⇒ 转发 **fail-closed，不静默回退**（这就是 `engine_unavailable` 有降级通道、但工具不会偷偷走老路径的原因）。

失败语义差异（哪种模式挂了更「哑」）**不在这里重复**，见 [`02-concepts/node-engine-pool.md`](../02-concepts/node-engine-pool.md)。

## 关键自查命令（只读）

```bash
vessel config explain tools_engine          # 含该块形状错误与交叉校验结果
vessel config explain toolsEngine.mode --json
vessel config explain gateway.engine_pool
```

## 不要误判

- 「写错 `mode: pol` 没报错、照样能跑」→ 现在会**启动报错**（P1 加固前才是静默走 child）；真看到静默走 child，说明跑的是旧版本。
- 「`mode: pool` 配好了但工具全 `engine_unavailable`」→ 先看**池在不在**：gateway 侧 `size` 是否 `≥2`、`instance` 是否与 node 侧一致。
- 「`size` 设了、`mode` 没设，只有一条 warning」→ 单文件部署时那是**真的会 M+1 双跑**，把 warning 当红处理。

## 出处

- 枚举与未知键：`packages/config/src/validator/serve.ts:485`（`validateToolsEngineSettings`）、`:389`（`KNOWN_TOOLS_ENGINE_KEYS`）、`:392`（`TOOLS_ENGINE_MODES`）
- 交叉校验：`packages/config/src/validator/serve.ts:599`（`validateToolsEnginePoolConsistency`），四种组合在 `:599-660`
- 装配分支：`src/runtime/bootstrap.ts:366`（`mode === 'pool'` → `createPoolTransport`，`poolDir` 见 `:370-376`）
- 类型与「双开关缺省关」：`packages/config/src/types/root.ts:149-153`
