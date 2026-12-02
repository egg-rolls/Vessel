---
title: 消息与运行时 API
kind: current
triggers: [RunOptions, messages, injection, agent runtime, context, at-path, skills, 运行时接口, 消息组装, 注入, 运行选项, 技能, 附件路径, User-Agent, request-extras]
paths: [packages/core/src/runtime/runtime.ts, packages/core/src/runtime/index.ts, packages/core/src/runtime/tool-result-gate.ts, packages/core/src/types/run.ts, packages/core/src/types/context.ts, packages/core/src/types/plugin.ts, packages/core/src/types/provider.ts, packages/core/src/provider/request-extras.ts, packages/core/src/types/event.ts, packages/core/src/types/lease.ts, packages/core/src/types/limits.ts, packages/core/src/types/run-journal.ts, packages/core/src/types/run-record-store.ts, packages/core/src/types/session.ts, packages/core/src/types/vision.ts, packages/core/src/types/env-cadence.ts, src/runtime/model-registry-wiring.ts, src/runtime/reasoning.ts, src/config/vision-settings.ts]
---

# 消息与运行时 API
> Stage 4 已落地：`Runtime` 是 per-node 无状态工厂，`ExecutionUnit` 是 per-session，`WorkingContext` 归每次 Run。目标模型见 [0.34-target.md](0.34-target.md)，决策见 [ADR-098](../adr/ADR-098-terminology-and-layering-agent-session-runtime-loop-run.md)（accepted；tenant 部分已被 ADR-100/T0–T5 取代）。

<a id="messages"></a>

## 消息组装：`RunOptions.messages`

core 的通用注入位。调用方把**任何要进语言空间的文本**拼成消息传进来：

```ts
export interface RunOptions {
  signal?: AbortSignal;
  branch?: string;
  /**
   * 本轮请求前置注入的消息。core 不解释其来源与语义——
   * skill 内容、附件、引用文件、项目约定，任何要进语言空间的文本都走这里。
   * 写入顺序：注入消息在前，用户输入在后；两者都持久化进 WorkingContext。
   */
  messages?: Message[];
}

run(input: string | Message, sessionId?: string, opts?: RunOptions): Promise<string>;
```

语义边界：

- **顺序**：注入消息在前，用户输入在后。
- **持久化**：注入消息与用户输入一样进本 Run 的 `WorkingContext`（是本轮真实对话历史的一部分，不是一次性遮罩）。
- **Input guardrail 先于写用户消息**：注入消息写入后、用户消息写入前执行；被阻断的输入不进入上下文（已写入的注入消息保留）。`replacement` 是字符串时，改写后的内容才是持久化的用户消息（PII 脱敏语义）。
- **会话标题**：取首轮最后一条 `user` 消息；注入消息在前，不抢标题。
- **core 不解释语义**：core 不知道哪条是 skill、哪条是附件。它只按序 `addContext`。
- **谁负责组装**：前端。REPL 发送前扫描输入里的 `@<路径>`：
  1. `@` 必须位于**行首或空白之后**（`a@b.com` 不触发）；
  2. 取其后**连续非空白字符**作为 token；
  3. 在该段**第一个全角标点处截断**，再**剥掉尾部的半角/全角标点**，得到路径。

  每个命中文件读为一条 user 注入消息（`<file path="...">内容</file>`，>100KB 截断并在末尾标注），读取失败则跳过并给一条 warning，**用户原文一字不改**。经 `RunOptions.messages` 传给 `run()`。headless 侧的对应入口是 `--run @file`。

  > **为什么要有「全角标点截断」这一步**：中文里路径与标点之间没有空白——`@skills/x.md，请按这个来` 的 token 尾字符是汉字，只剥尾部标点剥不掉 `，` 及其后面的句子；而半角标点**不能**当截断符（会把 `@skills/code-writing.md` 在第一个 `.` 处打断）。所以规则是：**全角标点截断，半角标点只剥尾部**。
- **skills 不是一条加载通道**：harness 不扫描、不解析、不注入 skills 目录。技能就是 markdown 文件，放两个位置——仓库 `skills/`（项目级，随仓库提交、团队共享）与 `~/.vessel/skills/`（用户级，跨项目复用）。这是纯约定，代码里零硬编码。前端负责查找与引用，core 只收消息。**澄清（skills 插件）**：`plugins/context/skills` 扫描 / 索引这两个根与插件私有收集库，提供信任门控的显式 `skills load`——它不自动注入、不改 core 语义，前端 `@path` 通道原样保留；管理面与信任边界见 [skills 插件设计](../dev/plans/skills-plugin-design.md)。

当前内置使用者：`@path` 文件引用（TUI/headless）与成员来源标注 `vessel:source`
（`packages/agent`）。两者都持久化，且都在用户输入之前。

`BeforeLlm` 的注入是**另一件事**：system 冻结，hook 只能读 `ctx.systemPrompt`、
往 `ctx.messages` 追加尾部消息（持久化）；旧 `HookResult.additionalContext` 自动转成
`vessel:hook` 尾部消息。完整注入矩阵见 [context](context.md#injection)。

<a id="execution-unit"></a>

## `Runtime` 与 `ExecutionUnit` 公开面

`Runtime` 是 per-node 无状态工厂（只持单 node profile 与 `(内部单 id, sessionId)` EU 目录）；`ExecutionUnit` 是 per-session 长活对象。主执行面与成员都经 `getOrCreateExecutionUnit`；同 key 返回同一对象，`agentId` 不一致抛 `execution_unit_binding_conflict`。

| API | 语义 |
|---|---|
| `registerProfile(profile)` | 同内部单 id 幂等；冲突抛错。profile：`tenantId`（内部单 id）/ `providerFactory` / `model` / `resolveModel?`（ModelRef → provider + wire model，缺省走 legacy `providerFactory()` + `model`）/ `plugins` / `pluginHostFactory?` / `limits?` / `termination?` / `includeReasoning?`（静态兜底）/ `resolveIncludeReasoning?`（思考流活配置端口，q-reasoning-truth-source-unify：EU 每请求求值 ⇒ 热改 `ui.showReasoning` 下一请求生效免 restart；envCadence/envChannel 同族；materializeOptions 优先级 req 显式 override > 活端口 > 静态快照，override 时不透传端口）/ `retry?`（传输层重试策略，缺省 `DEFAULT_PROVIDER_RETRY_POLICY`）/ `vision?`（运行期设置：图片 token 预算比例缺省 0.05、张数上限由预算推导，`maxImagesPerRequest` 是显式硬上限；能力本身问 `provider.vision`）/ `envCadence?` / `envChannel?`（per-scope 节奏 `request`/`run`/`off` 与通道 `model+ui`/`ui-only` 端口；缺省恒按 request 观察 + model+ui）/ `context{maxTokens?,autoCompact?,summarizer?,toolResultWhitelist?,compositionRecord?}`（白名单缺省 inbox read / agent read、组成快照缺省开；构造期注入重启生效）/ `systemPrompt?` / `permission?` / `journalFactory` |
| `getOrCreateExecutionUnit(req)` | 请求：`tenantId`（内部单 id）/ `sessionId` / `agentId?` / `session?` / `events` / `eventLog?` / `compactionIndexDir?`（会话目录根 `<dataDir>/sessions`，压缩索引物化落点，供 recall 无参列表；缺省索引只留事件与内存，通过 `deriveCompactionIndex` 重建）/ `leaseService?` / `bindingLease?` / `pluginHost?` / `plugins?` / `contextFactory?` / `overrides?` |
| `getExecutionUnit` / `retireExecutionUnit` / `listExecutionUnits` / `profileCount` | 诊断与 ControlPlane 生命周期；retire 幂等 |

```ts
class ExecutionUnit {
  static create(opts: ExecutionUnitOptions): Promise<ExecutionUnit>;
  readonly events: EventStream;         // headless / 外部订阅者入口
  readonly pluginHost: PluginHost;      // 工具与插件的唯一来源
  run(input, sessionId?, opts?): Promise<string>;
  resumeRun(record: RunRecord, opts?): Promise<string>;  // 调用方负责 load / 路由
  resumeSession(sessionId, input, opts?): Promise<string>;
  interrupt(reason?): void;
  dispose(): Promise<void>;
}

interface ExecutionUnitOptions {
  provider: LLMProvider; model: string;
  contextFactory: (init: { sessionId: string }) => WorkingContext;  // 每次 Run 新建
  events: EventStream; limits: UsageLimits; termination: TerminationPolicy;
  plugins?: Plugin[]; pluginHost?: PluginHost; limitChecker?: LimitChecker;
  session?: SessionStore;
  journalFactory: RunJournalFactory;   // 事实事件 / RunRecord / SessionState 唯一写端口
  agentId?: string; systemPrompt?: string; permission?: RuntimePermissionConfig;
  eventLog?: SessionEventReadPort;     // 只读子集（0.54 stop-write，类型上没有 append）；写由 journal 承担
  leaseService?: LeaseServicePort;     // EU 持有/续租，Run 不持
  envCadence?: (scope: string) => EnvCadence;   // per-scope 节奏端口（request/run/off）
  envChannel?: (scope: string) => EnvChannel;   // per-scope 通道端口（model+ui/ui-only）
  toolResultWhitelist?: readonly ToolResultWhitelistRule[];  // 缺省走 core 内置默认
  compositionRecord?: boolean;         // 请求组成快照开关，缺省 true
}
```

`create()` 是异步静态工厂（插件安装 fail-fast，ADR-023）；装配层不再直接调用，单 bundle 与成员 host 都经 `Runtime`。

**工具输出调用级作用域（engine 池 Q9）**：core 公开导出 `runWithToolOutputScope(scope, fn)` / `toolOutputRoot()`（`runtime/tool-result-gate.ts`）——池化后同一 engine 进程服务多个 node，落盘根不能只靠进程级 env：派发方逐调用包裹，ALS 随异步上下文传播，`writeToolOutput` 经 `toolOutputRoot()` 自动作用域化（`scope.toolOutputDir` → `<scope.dataDir>/tool-output` → `VESSEL_TOOL_OUTPUT_DIR` → `VESSEL_DATA_DIR/tool-output` → 默认数据目录）；无 scope 的调用点走原 env 链，零回归。

**工具结果附件回执（块 P2）**：`runtime/tool-attachment.ts` 公开导出 `attachToolImages` / `attachToolBlocks`（handler 在 ctx 登记 image refs / typed blocks，严格形状校验、坏条目静默丢）→ 管道认领（`takeToolAttachments`）→ loop 在本批工具结果全部写回后按 type 分条 surfaced 为带 refs / 统一信封 / fence 的 user 消息（既有注入通道）；handler 签名不变，工具零感知。信封 / fence / type 注册表协议见 [blocks](blocks.md)。

**请求 extras（q-thinking-plugin）**：`ChatRequest.extra_headers` / `extra_params`（additive）由 BeforeLlm hook 的 `HookResult.requestExtras` 注入、EU 原样透传，**只有适配器读**；合并闸 `provider/request-extras.ts`：危险头（Authorization、user-agent 等）与 core 保留键（model/messages/tools/stream/…）丢弃 + 告警，值必须 JSON 可序列化；缺省 / 空 ⇒ 合并闸返回 base 原对象（请求体逐字节不变）。**传输身份 UA 归 core 单源（q-harness-user-agent）**：`vesselUserAgent()`（request-extras.ts）返回 `Vessel/<version>`（大小写定死；版本读 packages/core/package.json 同步镜像，scripts/version.ts --check 门禁锁与根一致，根仍是唯一版本源；读取失败回退 0.0.0，UA 恒有值），7 个 LLM 请求路径 base 头各注入一行（core providers.ts 4 fetch 点 + model-registry connectivity 2 点 + tui setup-wizard 1 点）——这是**有意的全局头变更（头集合 +1）**，「缺省逐字节不变」契约针对合并闸行为与请求体，不覆盖此 base 头新增；user-agent 入 RESERVED_HEADERS（同 anthropic-version 判据，防 hook 漂移）。`LLMProvider.providerName?`（可选身份，装配注册名 / registry protocol）由 EU 填进 `HookContext.providerName`，缺省消费方按 model 名启发式降级。

run 级状态收敛在 `Run`（`runId` / `sessionId` / `branch` / 计时 / `stats` / `workingContext`）。`run()` / `resumeRun()` 共用 `activeRun` 槽位并在首个 await 前同步占位；已有 active run 抛 `RunAlreadyRunningError`。公开 `RunnableAgent.resumeRun?(runId)` 仍是门面签名，per-session 门面负责 `runStore.load` 后调 `EU.resumeRun(record)`。

Kernel 侧：`AgentService.resume(runId)` 加载 checkpoint、解析 agent / body，再用 `ScheduledTask.runId` 经 Scheduler 排队；resume 只接受 `running` / `interrupted`，并发恢复首个成功、后续 `run_already_running`（ADR-040 / ADR-097）。

