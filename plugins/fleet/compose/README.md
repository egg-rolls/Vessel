# @vessel-agent/compose — 多舰队组合编排

`vessel compose` 四动词：声明式 `vessel-compose.yaml` + 舰队层同一接缝（`vessel start/stop/status`）的编排组合。**零新状态文件、零新 RPC、零 spawn**（生命周期权威留宿主）。

## 动词

| 动词 | 语义 | 确认 |
|---|---|---|
| `compose config [-f <path>]` | 解析+校验+规范化输出（干跑，零副作用） | 无 |
| `compose up [-f <path>] [fleet...] [--timeout <dur>]` | 声明顺序串行幂等启动；失败继续不回滚；聚合 exit 0/1/2 | 无（非破坏性） |
| `compose down [-f <path>] [fleet...] [--yes] [--force] [--timeout <dur>]` | 声明逆序串行优雅停止 | 起始一次 S3 确认（列全部目标舰队+dataDir）；`--yes` 跳过；非交互无 `--yes` 拒绝 |
| `compose ps [-f <path>] [fleet...] [--json]` | 逐舰队只读聚合盘点（头行 manifest 路径+dataDir）；先读机器根索引 `~/.vessel/fleets.json` 定位（q-fleet-registry P1），输出=声明舰队∧索引条目并集：声明舰队附索引定位+派生 state，注册未声明只读列出标 `unmanaged`（不碰）；与 up/down 同一舰队子集选择面，缺省全舰队 | 无 |

- 缺省 manifest：`./vessel-compose.yaml`（无隐式发现；`-f` 显式）。
- `--timeout`：duration 字符串（`10s`/`1m`/`500ms`/`1h`）；up 缺省沿用组件 daemon 预算，down 缺省不限时 drain。
- **幂等跳过 ≠ 代码生效**：换代码用 `down + up`（冷重启）。
- Ctrl-C：首次提示（当前舰队操作仍在进行，drain 服务端自主）；再次退出编排（exit 130），不杀组件。

## manifest 最小字段集

```yaml
name: my-fleets            # 可选显示名（非隔离键）
fleets:
  production:
    config: D:/path/to/config.yaml   # 必填；舰队权威 config（相对路径相对 manifest 目录）
    data_dir: D:/path/to/data        # 可选；声明则必须与 config.dataDir 一致（config 权威）
    code_dir: D:/path/to/checkout    # 可选；代码隔离（须含 src/cli.ts）
    env:                             # 可选；仅 VESSEL_* 辅助开关（secret 走 config/env_file/SecretStore）
      VESSEL_NO_EXTERNAL_PLUGINS: "1"
```

校验 fail-closed：config 存在可解析 / data_dir 一致性 / key 唯一 / code_dir 含入口 / env 仅辅助开关。不声明组件拓扑（舰队 config/registry 唯一真源）。

## 执行面

`contributes.cli` `execution:'local'`（builtin-only，K2 fail-closed）：CLI 进程内执行 `src/cli.ts` 导出函数，无需运行中 gateway（冷启动悖论解除）。`ctx.fleet`（宿主注入 FleetClient）逐舰队显式 config/dataDir/env 注入；边界变量不继承编排进程 env。

q-fleet-registry P1：`ctx.fleet.inventory()` 投影宿主 `fleetInventory` 聚合（机器根索引 `~/.vessel/fleets.json` 定位 + 逐舰队 `collectGatewayState` 权威核态，status 读时派生不落盘）。索引由**各 gateway 启动时自注册**（宿主写侧），compose 只读不写——「零新状态文件」对 compose 自身仍成立；索引是可丢弃定位缓存，不是编排权威（期望态权威仍是 manifest）。

i18n：en/zh-CN（VESSEL_LANG > LANG > LC_ALL > zh-CN 缺省，与宿主同链）。