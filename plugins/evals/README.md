# plugins/evals — 离线评测插件族

> 单包：**harness**（`@vessel-agent/evals`）——默认离线的 eval harness（库 + 运行器）。
> 作者口径见 [插件作者指南](../../docs/plugins/authoring-guide.md)。

## 用途

评测套件运行与断言：suite schema / assertions / reports。**不向 PluginHost 注册工具**——
默认导出是工厂函数（`createEvalsPlugin`），列入 `FACTORY_PLUGINS`（短名 `evals`），
由装配层（asm CLI）直接调用 `runSuite` / `getLatest`。contributed 面：无 tool/provider/guardrail/hook。

## 安装

- 工厂式插件：装配层按配置显式构造与关闭（ADR-065 决策 5），不走体验插件子进程协议。
- 离线双门控（ADR-043）：默认离线；启用须显式配置，不进默认工具面。
- 外部安装默认不可信须信任确认（ADR-099 决策 5）。

## 配置

`EvalPluginOptions`（src/types.ts）：`outDir`（报告输出目录；未配置时 runSuite 抛
`eval_invalid: evals outDir is not configured`，src/plugin.ts:43）/ `enabled`。
运行期 `EvalRunOptions` 可逐次覆盖（suitePath / outDir / enabled）。

## 权限

- 不声明 fs/net/process/secrets 能力面；报告落盘限于配置的 outDir。
- 离线纪律：评测不触生产端点（ScriptedProvider / SwitchableProvider mock，src/mock-provider.ts）。
- 不改写权限判定/协议语义（ADR-099 决策 5）。

## 示例

```ts
import { createEvalsPlugin } from '@vessel-agent/evals';
const evals = createEvalsPlugin({ outDir: '.vessel/evals' });
evals.install(host);                    // no-op：不注册工具
const report = await evals.runSuite('suites/smoke.yaml');
```

导出面：`evaluateAssertions` / `EvalsError` / `ScriptedProvider` / `SwitchableProvider` /
`findLatestReport` / `reportExitCode`（src/index.ts）。

## 生命周期

- `install()` no-op（fail-fast 语义保留）；无 init/dispose 自持资源——工厂插件由装配层
  显式关闭并实现幂等 dispose（ADR-065 决策 5）。
- 安装 ≠ 激活；禁用/卸载对称清理（ADR-099 决策 7）。