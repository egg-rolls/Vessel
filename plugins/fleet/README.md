# plugins/fleet — 舰队编排插件族

> 单包：**compose**（`@vessel-agent/compose`）——多舰队组合编排：声明式 `vessel-compose.yaml`
> + `up` / `down` / `config` / `ps`，经舰队层同一接缝，零新状态文件。
> 作者口径见 [插件作者指南](../../docs/plugins/authoring-guide.md)。

## 用途

把多舰队启动/停止/盘点写成声明式清单（compose manifest），CLI 面贡献
`compose config`（解析+校验+归一，dry run 零副作用）/ `compose up` / `compose down` / `compose ps`。
**CLI-only 插件**：local 执行面在 `src/cli.ts`；`src/index.ts` 是 child entry 占位（零副作用，
无 activationEvents ⇒ 运行时不拉起）。contributed 面：`contributes.cli`（execution: local）。

## 安装

- package.json 声明 `vessel` 清单（id: compose，side: backend，entry: src/index.ts）。
- CLI 命令经宿主 local CLI 适配器执行（`src/cli/commands/plugin/plugin-cli-local.ts`）；
  插件只 import workspace 包（CONTRACT-plugin-local-cli），零 spawn / 零状态文件——
  舰队生命周期操作经宿主注入的 `FleetClient`（plugin-sdk 投影类型）。
- 外部安装 route/CLI 面需 `plugins[].expose` 显式授权（builtin 忽略）；默认不可信须信任确认。

## 配置

- 编排清单：`vessel-compose.yaml`（缺省路径 `./vessel-compose.yaml`，`-f` 显式指定）；
  `compose config` 先校验再执行（fail-closed）。
- 逐舰队选项经 `FleetStartOptions` / `FleetStopOptions` / `FleetStatusOptions`（plugin-sdk :374-405）：
  `userConfigPath`（显式注入，不继承编排进程 env）/ `dataDir` / `codeDir`（K7 代码隔离）/
  `env`（逐舰队显式）/ `timeoutMs`（stop 缺省不限时 drain）。

## 权限

- 不声明 fs/net/process/secrets 能力面；spawn 由宿主舰队层承担（插件零 spawn）。
- 边界变量以 fleet 注入为准（编排进程 env 只读快照）；不暴露远程面
  （stop 投影不含 connectUrl/connectToken/caFile，D-6）。
- 不改写权限判定/协议语义（ADR-099 决策 5）。

## 示例

```bash
vessel compose config -f vessel-compose.yaml   # dry run：解析+校验+归一
vessel compose up                              # 按清单逐舰队 start（健康确认）
vessel compose ps                              # 只读盘点（inventory 投影）
vessel compose down                            # 停止依赖序 + 幂等
```

local entry 形状：`LocalCliHandler`（args, ctx: LocalCliContext）→ 退出码 0/1/2（plugin-sdk :475）。

## 生命周期

- child entry 占位零副作用（R1 对策）；无 activationEvents，运行时不拉起子进程。
- CLI 执行经宿主适配器编译期互锁（权威签名冻结在 src/cli/commands/fleet/*，漂移 = 编译红）。
- 安装 ≠ 激活；禁用/卸载对称清理（ADR-099 决策 7）。