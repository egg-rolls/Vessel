/**
 * 成员间消息契约（来源 / 通道 / AgentMessage）。
 * W1-4 纯移动自 types.ts（L233-338），零行为变更。
 */

import type { MessageRef, RunTrigger } from '@vessel-agent/core';

/**
 * 消息来源类别（仅用于本轮模型上下文的来源标注）。
 *
 * `human` 是外部 principal（root owner / 未登记调用者），`agent` 是已登记的成员，
 * `system` 是 rotate 嘱托 / limit warning 这类系统提示。它**不参与权限判定**：
 * 权限仍由权限 bridge 的 human / policy 主体决定，注入文本不可作为授权依据。
 */
export type AgentMessageSource = 'human' | 'agent' | 'system';

/** 消息渠道（仅用于来源标注）：Team 提及 vs 点对点投递 */
export type AgentMessageChannel = 'team' | 'direct';

/** 成员间消息；队列只在内存，不落 snapshot */
export interface AgentMessage {
  id: string;
  from: string;
  to: string;
  content: string;
  ts: number;
  /** 会话分组（0.19 S4）；系统提示也继承当前会话 */
  conversation_id?: string;
  /** 系统提示类别；rotate 成功时移除 limit_warning，避免旧 ExecutionUnit 的预警发给新 ExecutionUnit */
  kind?: 'limit_warning';
  /**
   * 发送者类别（内存内元数据，不落 snapshot）。由 AgentService 入队时按 registry
   * 判定；缺省时执行内核按 `from` 退化推断。只用于告知模型消息从哪来。
   */
  source?: AgentMessageSource;
  /**
   * 投递渠道（内存内元数据，不落 snapshot）。Team `@` 提及为 `team`，owner /
   * 成员点对点投递为 `direct`。缺省 `direct`。
   */
  channel?: AgentMessageChannel;
  /**
   * 来源 Team 日志条目的 message_id（内存内元数据，随 inbox 条目落盘）。
   *
   * 只有 `TeamService.post` 的 @ 投递会填：team 日志与 inbox 副本是两个 id
   * （日志先写、dispatch 再生成 inbox id），没有这份关联，「编辑 / 删除一条 team
   * 消息」就定位不到成员收件箱里的那一份。缺省 = 非 team 投递（直发 / ask / bash）。
   */
  team_message_id?: string;
  /**
   * R-02① 后端前提（additive，内存内元数据，不落 snapshot）：这条投递对应收件箱的
   * 哪一条（= inbox 条目 id）。
   *
   * 只在「inbox 条目队头直投 / 启动恢复重投」时由 `admitInternal` 写入（与
   * `reuse_message_id` 同值，但用途不同：那个管「不新增一条」，这个管「前端拿什么把
   * 待执行事实与真 run 归并成一条」）。随消息进 core `Message.inbox_message_id`，最终
   * 只出现在 `user.message` 事件载荷里 —— 纯展示键，不进模型上下文。
   */
  inbox_message_id?: string;
  /**
   * 发送者的显示名（内存内元数据，不落 snapshot）。由 AgentService 入队时按
   * registry 填；人类 / 系统 / 联邦地址没有本机成员名，缺省。
   *
   * 只用于来源标注的可读性：`from` 仍是 uuid，是唯一身份。执行内核不持有 registry，
   * 所以名字必须随消息带过来，不能到渲染时再查。
   */
  from_name?: string;
  /**
   * 0.55：这条投递的来路（内存内元数据，不落 snapshot、不进 wire）。
   *
   * - `ask_answer` = 人类在待批页回答了本成员发的 async `ask`；执行内核据此把
   *   core `Message.name` 写成 `ask:answer`，Web 渲染成「待批答复」卡而不是用户气泡。
   * - `bash_job` = 该成员自己起的后台 bash 作业跑完了，运行时把结果投回同一个成员
   *   （见 `src/bash-job-delivery.ts`）。它不是「谁说的话」：执行内核据此把
   *   core `Message.name` 写成 `tool:bash`（`runtime.ts` 的 `BASH_JOB_INPUT_NAME`），
   *   Web 渲染成「来自 bash」卡而不是「来自 agent <成员自己>」。
   */
  origin?: 'ask_answer' | 'bash_job';
  /**
   * q-distress-message：这条投递是 node 以遇难 agent 身份代发的**求救消息**。
   *
   * 内存元数据 + 随 inbox 条目落盘（`StoredInboxMessage.distress`）：防循环判定
   * 必须在重投 / 重启恢复之后仍然认得它 —— 输入是求救消息的 run 若再失败，
   * 不再触发新的求救（防级联风暴）。缺省 = 普通消息。
   */
  distress?: true;
  /**
   * RPC 触发的 run correlation（q-error-e2 §3.7，裁定④）。由 admit 从
   * AdmitInput.triggered_by 拷贝；执行内核透传进 RunOptions → run.started.triggered_by。
   * 内部触发（team @ / distress / bash）缺省。**随 inbox 条目落盘**
   * （`StoredInboxMessage.triggered_by`）：重启恢复 / 队头直投重投时原样带回，
   * correlation 跨重启不丢；不上 wire（inbox 快照不投影该字段）。
   */
  triggered_by?: RunTrigger;
  /**
   * 这条投递在会话里应写成的 `Message.name`（内存内元数据，不落 snapshot）。
   *
   * 只给**运行时合成输入**与**交接嘱托**用，两者都不是「谁说的话」而是同一件事的
   * 两个面：`vessel:notice`（idle 唤醒）是运行时上下文，Web 时间线按环境信息卡渲染、
   * TUI 的人类可读投影跳过它；`rotate:handoff:<epoch>`（rotate 交接）是**发起 rotate
   * 的 agent 写的交接书**（通常是上一具身体；`service.ts` 的
   * `ROTATE_HANDOFF_INPUT_NAME`），Web 渲成交接卡、TUI 渲成可读标题，两边都不再把它
   * 画成「坐在键盘前的人打的字」。
   * A2A 投递不走这里（`agent:<alias>` 由 `source` + `from_name` 推导，见
   * `runtime.ts` 的 `agentInputName`）。
   *
   * **不能用 `source: 'system'` 统一推导**：`startup_prompt` 曾一律来自 system
   * principal，但只有 rotate 路径那一条是 agent 写的；create / restart / activate 的
   * `startup_prompt` 是调用方（人）写的开场白，必须继续按正文渲染。谁写的这句话
   * 只能由生产者声明，不能从来源推断。q-startup-source-fix：agent 经内置工具
   * create / hire 写的 startup_prompt，生产者是创建者 —— 投递侧直接 from=创建者
   * （source='agent'，`agent:<alias>` 由 `agentInputName` 推导），无需标
   * input_name；人 / RPC 写的开场白仍 from=system、按正文渲染。
   */
  input_name?: string;
  /**
   * 附件引用（0.52；内存内元数据，不落 snapshot）。
   *
   * 只有路径与种类，正文永不随消息走。执行内核把它写成 core `Message.refs`，
   * 从而落进 `user.message` 事件与 SessionState；**inbox 副本同样带它**
   * （trackInbox / rotate quiet 落盘路都存 refs，restore / urgent 重投 /
   * interrupt 重建各拷贝路原样带回，附件跨重投不丢）。
   */
  refs?: MessageRef[];
}
