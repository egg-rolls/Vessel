---
title: gateway 配置：engine pool 与静态托管
kind: config
audience: [operator, developer]
summary: gateway 段键的四要素，重点是 engine_pool.size=1 被拒、poolDir 不随 --data-dir 移动、web_dist 责任链。
since: 2026-12-10
triggers: [gateway, engine_pool.size, engine_pool_invalid_size, engine_pool.instance, poolDir, getUserConfigDir, web_dist, gateway.port, 缺省值, 生效时机]
---

# `gateway:` 段配置

> **这页解决什么问题**：想开 engine pool 或换静态产物目录时，直接查到「写什么、什么值会被拒、改完要不要重启」，不用猜。

## 每键四要素

YAML 写 **snake_case**（`engine_pool.size`）；报错文案里出现的是 **camelCase**（`gateway.enginePool.size`）——同键两名，见 `adr/ADR-019-naming-camel-case-yaml-snake-case.md`。

| 键（YAML） | 类型 | 缺省 | 约束 | 生效时机 |
|---|---|---|---|---|
| `gateway.port` | 整数 | **8642** | `0`–`65535`；`0` = 系统分配端口 | 重启（端口在启动时进监听器） |
| `gateway.engine_pool.size` | 整数 | **0**（不建池） | `≥0`；**`1` 直接报错** `engine_pool_invalid_size`；要开就 `≥2` | **重启**（启动期读；回退＝翻配置再重启） |
| `gateway.engine_pool.max_inflight` | 整数 | `os.cpus().length × 4` | 正整数 `≥1`（每 engine 进程在途上限，物理资源保护） | 重启 |
| `gateway.engine_pool.rss_soft_limit_mb` | 数（MB） | unset＝不启用 | `>0` | 重启 |
| `gateway.engine_pool.instance` | 字符串 | 不设 | 非空、**禁 `/` `\` NUL**（进目录名） | 重启 |
| `gateway.web_dist` | 字符串 | 不设 | 非空；`~` 展开、相对路径按 cwd；启动时 `index.html` 缺失 **fail-fast** | 重启（热应用**不**重接静态目录） |

未知键**不静默忽略**：拼错 `engine_pool` 里的键会直接报错并给 `Did you mean`。

## 三个最容易踩的点

### ① `size: 1` 不是「小池」，是非法值

`size=1` 在两处都会挡：

- **校验期**（启动即报，早于装配）：`engine_pool_invalid_size: gateway.enginePool.size must be >= 2 when enabled (size=1 is not a pool)`
- **装配期**（走到建池这一步再兜一次）：打印同一句话后 `exit 1`

所以要试池就写 `size: 2`；不想开池写 `0` 或整块不写（零回归）。

### ② poolDir 在**用户全局目录**，`--data-dir` 搬不动它

```
poolDir = path.join(getUserConfigDir(), instance ? `engine-pool-${instance}` : 'engine-pool')
getUserConfigDir() = os.homedir() + '/.vessel'      # Windows: %USERPROFILE%\.vessel
```

隔离告诫：**同一台机器上跑第二套环境时，必须显式设 `gateway.engine_pool.instance`**，否则两套实例共用同一个 `~/.vessel/engine-pool` 目录（`routing.json` 的写者会撞）。

### ③ `web_dist` 是责任链的头，不是唯一来源

`gateway.web_dist`（显式） **>** `VESSEL_STATIC_DIR`（env） **>** 仓库内 `apps/web/dist`。

配了它就「无论从哪个 cwd 启动都服务这份 dist」——这是把 canary 环境与生产 checkout 分开的手段：canary 用 `--user-config` 指向自己的配置，`web_dist` 指向自己的产物，就不会误宿生产构建。

## 关键自查命令（只读）

```bash
vessel config explain engine_pool            # 逐层值 + winner + 该块校验错误（⚠ 列出）
vessel config explain gateway.engine_pool.size --json
vessel config show                           # 生效配置全貌
```

`config explain` 接受 snake_case / camelCase / 前缀，配置有校验错误时**照常解释**（错误以 ⚠ 列出）；未知键 `exit 1` 并给 `Did you mean`。

## 不要误判

- 「改了 `web_dist` 却还是旧页面」——静态目录是**启动期**接上的，热应用不会重接；重启后再看。
- 「配了 `size: 0` 之后 `ps` 里还有 engine」——`size=0` 走的是 **pool→child 切换的孤儿清扫**（owned 终止、external 永不杀），清扫日志里 `terminated/cleared/external` 计数非零是预期行为。
- 「池 `start()` 失败但 gateway 起来了」——**这不是 bug**：池起不来只让池工具 fail-closed，平台与 node 照常服务。

## 生效时机统一口径

`gateway.reload` 只热重载**可验证**的范围：`plugins`（扫描缓存）与 `config` 里的 `serve.allowed_origins`。**其余配置域一律进 `requires_restart`**，只报字段名、不声称已生效（`adr/ADR-075-gateway-reload-scope.md`）。运维脚本应以 `requires_restart` 非空决定是否重启，**不要只看退出码**。

## 出处

- 缺省与校验：`packages/config/src/defaults.ts:129`（8642）、`packages/config/src/validator/serve.ts:401`（`validateEnginePoolSettings`）、`:665`（`validateGatewaySettings`）、`:751`（`webDist` 形状）
- `size=1` 双处：校验 `packages/config/src/validator/serve.ts:433`；装配 `src/cli/commands/gateway/gateway-command.ts:4220`
- poolDir：`src/cli/commands/gateway/gateway-command.ts:4227,4272`；`getUserConfigDir`：`packages/config/src/loader.ts:207`
- 类型注释：`packages/config/src/types/node.ts:147,155,163`（`webDist` 责任链、`webDist?: string`、`GatewayEnginePoolConfig`）
