---
title: Tool-Calling Loop
kind: current
triggers: [loop, tool call, iteration, guardrail, hook, tool_calls, reasoning, 运行时循环, 主循环, 循环, 工具调用, 步进, 迭代, 推理]
paths: [packages/core/src/runtime/tool-calling-loop.ts, packages/core/src/runtime/provider-retry.ts, packages/core/src/runtime/error-envelope.ts, packages/core/src/types/tool.ts, packages/permission/src/index.ts]
---

# Tool-Calling Loop
> Stage 4 已落地：`LoopContext` 只绑定已物化的 provider / 窗口 / 工具端口，不持 lease、RunRecordStore 或 EventLog 写端口。目标模型见 [0.34-target.md](0.34-target.md)，决策见 [ADR-098](../adr/ADR-098-terminology-and-layering-agent-session-runtime-loop-run.md)（accepted；tenant 部分已被 ADR-100/T0–T5 取代）。

<a id="loop"></a>

### `runToolCallingLoop()`：循环骨架

签名 `runToolCallingLoop(ctx: LoopContext)`；run id / session / usage 取自 `ctx.execution`（Run），controls / window / events 全是注入端口，不读实例字段。

```
loop:
    signal.aborted?                     → 抛错（Esc 中断）
    用量 / 终止 90% 预警（每 key 每 run 一次） → 事件 + `vessel:limit` 尾部消息
    终止 / 硬上限检查（maxIterations / maxRuntimeSeconds / request / token / cost，仅显式配置时检查）→ 抛错
    # run 内不压缩：段起点压缩由 EU 在本 run 第一条请求前调 autoCompactAsync；成功设 PrefixGuard reason=compaction
    # system 冻结：hook 只读 hookCtx.systemPrompt；动态注入只走 hookCtx.messages（旧 additionalContext 自动转 vessel:hook）
    hookCtx = { run_id, session_id, request_index, model, providerName?, refs?, emitFact, systemPrompt: <会话基底，只读> }
    await hooks.run(BeforeLlm, hookCtx)
    appendInjectedMessages(hookCtx.messages)   # 每 run 去重
    appendPiiDeadNotice()                      # 句柄失效 env 卡（进本次请求）
    appendToolSurfaceNotice()                  # diff live 工具面 vs 已报面，非空 ⇒ 追加 tools env 卡；首请求完成懒 pin
    messages = buildRequestMessages(<会话基底>)  # 归一化：丢弃孤儿 role:tool；残缺 tool_calls 降级；缺 system 补回基底（ADR-035）
    tools = ensureToolPin(sessionId).schemas   # 会话起点快照（首请求懒捕获；session_switch / 压缩成功重 pin）；执行侧仍 live getTool
    PrefixGuard.check({ system, tools, messages, reason? })  # 非纯追加且无 reason → prompt.prefix_changed；STRICT 抛错
    发 llm.request（messages 在发布前剥离 reasoning_content，ADR-038）
    response = provider.chat({ messages, tools, stream: true, on_chunk → 发 llm.stream.chunk })
    # 传输层断开 / 过载且本次请求零增量 → 退避重试（见下方「Provider 重试」）；reasoning_content 由 Provider 累积，不进 on_chunk / 事件流
    累计 token 用量；context.updateRealTokens(本次 prompt_tokens + completion_tokens)
    # 输出预算截断（q-output-truncation）：finish_reason == 'length' 且本轮不可用 —— 内容空白
    #   （思考吃满共用预算）或工具调用参数 JSON 被截断 ⇒ 发 llm.output_truncated(action=fail_fast)，
    #   跑 AfterLlm（与 BeforeLlm 配对），不重试、不发 llm.response、不写窗口（半截 arguments
    #   绝不回放给 provider），抛 OutputTruncatedError（run failed{output_truncated}，peer 链路
    #   通知 parent）。其余 length（正文非空 / 工具参数完整）只发 action=continued 留痕，行为不变。
    发 llm.response（正文非空的轮次 additive 带 message_id = assistantMessageIdOf(runId, 段序)；段序 loop 内计数，首次从请求视图续编水位起算 ⇒ resume 不撞号；空轮不占号无 id）
    await hooks.run(AfterLlm, hookCtx)
    # 空响应兜底：无 content 且无 tool_calls ⇒ seamless 重调（缺省 2 次，丢弃空轮，llm.empty_response action=seamless）
    #   → 耗尽升级一次 nudge（注入 vessel:notice 继续消息）→ 仍空 ⇒ 空轮原样写回 + 抛 EmptyResponseExhaustedError
    #   （run failed，peer 链路通知 parent）；enabled=false 回落原始终止路径
    if finish_reason == 'stop':
        应用 Output guardrail，被阻止 → 抛错
        finalContent = replacement 是字符串 ? replacement : response.content
        addContext(assistant 消息，内容为 finalContent，带上 response.reasoning_content)
        return finalContent

    if finish_reason == 'tool_calls':
        # 先对全部调用过 ToolCall guardrail（replacement 可改写），再写 assistant 消息，保证 tool_calls 与 role:tool 结果严格配对
        effectiveCalls = []
        for toolCall of response.tool_calls:
            incrementToolCall()
            应用 ToolCall guardrail，被阻止 → 抛错
            effectiveCalls.push(replacement 是合法 ToolCall ? replacement : toolCall)
        addContext(assistant 消息，含 effectiveCalls 与 response.reasoning_content)

        for toolCall of effectiveCalls:
            发 tool.call.started
            try: args = JSON.parse(toolCall.function.arguments)   # 只解析一次；失败按工具失败折回，不终止 run（ADR-035）
            catch: 发 tool.call.failed; addContext(role:tool, `Error: Invalid JSON...`); continue
            await hooks.run(BeforeTool, hookCtx)
            try:
                # 统一工具执行管道（ADR-058）：getTool → permission → handler → ToolResult guardrail；外层已处理 ToolCall guardrail / BeforeTool / AfterTool，管道里关闭这三阶段
                outcome = toolPipeline.execute({
                    runId, sessionId, toolCall, args, messages: context.messages, signal,
                    stages: { toolCallGuardrail: false, beforeToolHook: false, afterToolHook: false },
                })
                outcome.ok == false → 抛错（工具不存在 / 权限拒绝 / handler 超时 / 结果被阻断）
                finalResult = gateToolResult(outcome)   # 出口闸 ≤16k token：头 30% / 尾 70% + 落盘路径省略标注；bounded 回执幂等不重裁
                发 tool.call.completed
                await hooks.run(AfterTool, hookCtx)
                addContext({ role: 'tool', tool_call_id, content: finalResult })
            catch error:
                OnError hooks（best-effort；HookRunner 已隔离，抛错只发 hook.error）
                发 tool.call.failed
                addContext({ role: 'tool', tool_call_id, content: `Error: ${msg}` })
                # 工具失败不中断循环——错误文本折回语言空间，模型自行决定下一步

        # 整批写回后：附图（只已入池 sha256）追加一条带 refs 的 user 消息；typed blocks 按 type 分条 toolBlockMessages
        #   （信封 / fence 见 blocks.md）；均经 appendInjectedMessages（身份盖章 / message.injected / 落盘复用；末尾追加 ⇒ 前缀守卫满足）
        writeCheckpoint(execution, 'running')    # 一轮 tool-call 全部处理完写 checkpoint（durable 开启时；发 run.checkpoint）

    else:  # 例如 finish_reason == 'length'
        addContext(assistant 消息，带上 response.reasoning_content)
        return response.content
```
<a id="provider-retry"></a>
### Provider 重试（传输层 / 过载）

- **会重试**：`provider.chat` 抛错、且**本次请求一个增量都没流出**时的传输层断开（`socket connection was closed unexpectedly` / `other side closed` / `socket hang up` / `ECONNRESET` / `ETIMEDOUT` / `fetch failed` / undici `headers|body timeout`）与过载（HTTP 429 / 502 / 503 / 504）。重发同一请求，`llm.request.attempt` 递增，请求计数照常累加。
- **不重试**：鉴权 / 参数 / 404 / 408 / 500 / 501 / 内容审查；context-overflow（400，走下面那段压缩重试）；任何已流出 `text_delta` / `reasoning_delta` / `tool_call_delta` 的请求（重发会让父级看到两段重复文本）；`AbortSignal` 已中断（Esc / rotate / shutdown 立即抛，不等退避）。
- **退避**：`base 500ms × 2^(n-1)` 叠 ±50% 抖动、单次封顶 8s、最多 4 次（≈0.5 / 1 / 2 / 4s）；provider 给 `Retry-After` 时优先用它且同样封顶。退避期间不释放租约、不改 run 状态，终态仍只由 `finalizeRun` 写。
- **可观测**：每次重试发一条 `llm.retry`（`attempt` / `backoff_ms` / `error_code` / `scope`），归内部事件层默认隐藏；它不是失败信号，重试用尽才由 `run.failed` 收口。
- **配置**：策略常量在 `runtime/provider-retry.ts`（`DEFAULT_PROVIDER_RETRY_POLICY`）；装配层可经 `TenantRuntimeProfile.retry` / `ExecutionUnitOptions.retry` 覆写，`maxRetries: 0` 关闭。**没有 YAML 配置键**（新增键要连带 config schema / validator / 装配接线）。

<a id="constraints"></a>
### 关键约束

- **工具只能从 `PluginHost` 拿。** 循环里没有第二张表。装配层要么在 `plugins` 里传 Plugin（插件 `install` 时 `registerTool`），要么直接注入 `pluginHost`。
- **工具调用统一走 `ToolPipeline`**（ADR-058）：`ExecutionUnit` 与 delegate 共用同一阶段顺序；handler 只由管道调用，由它套 `tool.timeout` 与 `ctx.signal`——handler 直调会让 `timeout` 与权限判定失效。权限判定发生在 ToolCall guardrail / BeforeTool 的改写之后，针对最终工具与参数。
- **工具失败不终止 run**。错误变成 `role: tool` 消息回到上下文，模型自己纠。非法 tool arguments JSON 也走这条路径（解析一次、发 `tool.call.failed`、折回错误文本）。
- **发给 Provider 的消息始终是合法序列**：`buildRequestMessages` 在输出前丢弃孤儿 `role: tool`、把不完整 `tool_calls` 轮次降级为普通 assistant 文本，并在上下文缺 system 时补回基底 `systemPrompt`。归一化只影响本次请求，不改本 Run 的 `WorkingContext` 窗口。
- **Guardrail `replacement` 四阶段生效**：Input（改写持久化的用户消息）、Output（改写返回值与持久化 assistant 消息）、ToolCall（改写实际执行的调用，先于 assistant 消息写入）、ToolResult（改写事件、上下文与返回值）；非法类型按未改写处理。
- **thinking 模型的 `reasoning_content`**：Provider 返回后保存在 assistant 消息并随下一轮请求回传（含 `tool_calls` 轮次）；`llm.request` / `context.changed` 事件在发布前剥离该字段，TUI / 观测 / 回放看不到思维链，会话持久化保留（ADR-038）。
- **权限是执行期判定，不是注册期过滤**：`checkPermission` 返回 `'allow' | 'deny' | 'ask'`；`'ask'` 走事件流等用户决定（`tool.permission.request` → `waitFor('tool.permission.response')`，默认不超时，只有显式正数 `timeoutMs` 才超时）。未声明 `checkPermission` 的工具走 `RuntimePermissionConfig` 默认策略（库默认 `'allow'`，交互模式由装配层传 `'ask'`）。工具手搓审批的事实事件走 `ctx.emitFact`（journal → 时间线双写，Web 才收得到卡），`waitFor` 仍用 `events`；缺省未注入退回 `events.publish`。
- **Hook 注入只允许追加**：`Hook.run` 可返回 `HookResult`（`block` / `updatedInput` / BeforeLlm `requestExtras`→`ChatRequest.extra_headers/extra_params`，合并闸见 [runtime-api](runtime-api.md)）；`additionalContext` 已弃用，动态上下文统一写 `HookContext.messages`。`systemPrompt` 只读，写入被忽略。
- **durable checkpoint 只由 Run 经 `RunJournal` 写**（唯一写者）。装配层按 node 用 `createRunJournalFactory({ eventLog, session, runStore, fenceOf })` 构造工厂；主执行面与成员 `ExecutionUnit` 共用同一 profile 的 journalFactory，禁止双写（ADR-040 / ADR-098 C1）。
- **单 run 守卫与唯一终态路径**见 [runtime-lifecycle.md](runtime-lifecycle.md#run) 与 [#finalize](runtime-lifecycle.md#finalize)：`activeRun` 在 await 前同步占位，第二个 run 抛 `run_already_running`；终态只经 `finalizeRun`。
- **插件故障隔离**（ADR-054）：单个 Hook 抛错发 `hook.failed` + `hook.error` 并继续后续 hook；`OnError` 始终 best-effort；Guardrail 的 `check()` 抛错按 fail-closed 处理（`allowed:false` + `reason: 'guardrail_error'`，发 `guardrail.error`），不把原始异常冒泡成 run 失败。

