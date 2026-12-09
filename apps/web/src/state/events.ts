/**
 * 事件模型（纯函数）：按 run_id 分组，把 `llm.stream.chunk` 的 text_delta
 * 拼成文本块、reasoning_delta 拼成独立的思考块。去重判定不在这里：live 与 history
 * 的同一个逻辑对象由 domains/chat/transcript-items.ts 的**身份闸**（message_id 相等
 * 即让位）合并；本文件只把写者在 `llm.response` 盖的 message_id 按 seq 归属标到段上
 * （q-frontend-message-dedup 批 2），无 id 旧数据仍由认领 legacy 退路桥接。
 */
import type { MessageRef, RunEvent, StreamChunk } from '../gateway/types';
import { type ErrorMeta, type ErrorVisibility, errorMetaOf } from './error-visibility';
import { eventSpecOf, isVisibleInChat } from './event-visibility';

export interface StoredEvent {
  event: RunEvent;
  seq: number;
  jobId?: string;
  /**
   * 该事件所属 run 的会话归属（EventStore 按 run 记住）。
   *
   * 流式增量与工具事件本身不带 `session_id`；一旦 `run.started` 被按 run 裁剪掉，
   * 只看事件字段会让分组失去 sessionId，从而被会话窗口整段过滤。
   */
  sessionId?: string;
}

/** 一次工具卡在 fold 里的形态（与 `domains/chat/tool-cards.ts` 的 `ToolCardView` 同形）。 */
export type FoldToolStatus = 'running' | 'done' | 'error';

export type TimelineItem =
  | {
      kind: 'text';
      text: string;
      key: string;
      /** 首/末个 text_delta 的事件时间：这一段的真实发生时间（不是 run 起始）。 */
      startedAt?: number;
      endedAt?: number;
      /**
       * 该段**首个** `text_delta` 的 seq —— 段的身份与排序锚点。
       *
       * 段序（今天）是「第几个段」；锚定到 seq 之后，一个逻辑段的生命周期内身份恒定，
       * 回填把更早的段插进来也不会让后面的段换号（换号 = React 重挂 = 动画重播 +
       * 认领错位）。`buildLiveItems` 用它派生 `run:<runId>:text:<anchorSeq>`。
       */
      anchorSeq?: number;
      /**
       * 该段在**本 run 内**的正文段序（0 起，只数正文段）—— 与落盘消息的
       * `run_segment` 同一把尺子（0.51 消息身份）。
       *
       * 取自 fold 自己的计数器（只由流式事件推进），**不是**「items 里的下标」：
       * 交棒会把已让位的段删出 items、折叠会砍掉最旧的项，按下标数会整体前移，
       * 于是身份指到别的段上去（那是把内容藏起来的唯一危险方向）。
       */
      segmentIndex?: number;
      /**
       * 该段所属 assistant 消息的稳定 id（q-frontend-message-dedup 批 2，additive）。
       *
       * **写者给的，不是 fold 自造**（ADR-105 §8）：取自本段 delta seq 所归属的那条
       * `llm.response` 载荷的 `message_id`（服务端 loop 盖的确定性 id）。判据 = seq
       * 归属：上一条 llm.response 之后 flush 的正文段都属于下一条 llm.response ——
       * mid-stream 可见事件把一次 LLM 调用切成多段时，这些段拿到**同一个 id**，
       * 装配面身份闸让它们一起让位（段序错位从此与身份无关）。缺省 = 旧 gateway /
       * 尾部仍在流式（response 未到）⇒ 装配面走 legacy 认领退路。
       */
      messageId?: string;
    }
  | {
      kind: 'reasoning';
      text: string;
      key: string;
      /** 首/末个 reasoning_delta 的事件时间，用于「思考过程 · Ns」。 */
      startedAt?: number;
      endedAt?: number;
      /** 该段首个 `reasoning_delta` 的 seq（同正文段，见上）。 */
      anchorSeq?: number;
      /** 该段所属 assistant 消息的稳定 id（同正文段，见上；思考与正文同属一条消息）。 */
      messageId?: string;
    }
  /** 上下文生命周期事件：按语义 notice 渲染，不再落成原始事件卡。 */
  | { kind: 'notice'; event: RunEvent; key: string; anchorSeq?: number }
  | { kind: 'event'; event: RunEvent; key: string; anchorSeq?: number }
  /**
   * 一次工具调用（`tool.call.started` ↔ `completed` / `failed` 在 fold 里**就地配对**）。
   *
   * 形状与 `domains/chat/tool-cards.ts` 的 `ToolCardView` 逐字段一致：`foldToolItems`
   * 对 `kind !== 'event'` 本来就是 pass-through，所以配对下沉之后 `StreamItems` /
   * `SubagentTranscript` 一行都不用改。收益是「一次调用 = 1 个 item」：状态从
   * running → done/error 是**就地更新**（不是两行事件 + 事后配对），折叠时也不会把
   * started / completed 拆成两半。原始事件行归 Observe / 运行详情。
   */
  | {
      kind: 'tool';
      /** 卡片 key。有 callId 时身份是 `tool:<callId>`（由 `buildLiveItems` 派生）；
       * 没有 callId 的调用用 `ev-<seq>` 兜底（派生 `tool:run:<runId>:ev-<seq>`）。 */
      key: string;
      callId?: string;
      name: string;
      status: FoldToolStatus;
      args?: unknown;
      result?: unknown;
      error?: string;
      /** `tool.call.failed` 的结构化错误元数据。 */
      errorMeta?: ErrorMeta;
      durationMs?: number;
      truncated?: boolean;
      startedAt: number;
      /** `tool.call.started` 的 seq（工具卡的时间线位置）。 */
      anchorSeq?: number;
    };

export interface RunGroup {
  runId: string;
  jobId?: string;
  sessionId?: string;
  /**
   * 该分组是否由真实 run 的事件构成。
   *
   * 成员级事件（`agent.spawned` / `agent.message.queued` …）的 `run_id` 是**成员 id**，
   * 不是 run id，也会按 run_id 聚成一组，但永远不会有终态事件。判据用事件载荷：
   * run 事件自报 `data.run_id === event.run_id`（core runtime / scheduler 都是这个形状），
   * 成员事件不带 `data.run_id`。Stop / 取消只认这里为 true 的分组，否则会把成员 id
   * （对新会话恰好等于 session id）当成 run id 发给 `runs.cancel`。
   */
  hasRunEvent: boolean;
  input?: string;
  /**
   * 输入的身份：`Message.name`（A2A 投递是 `agent:<alias>`）。
   *
   * 两个来源填同一个字段，**先到的非空值赢**：`run.started` 的 `input_name`
   * （首帧就能到，见 core `RunStartedPayload`）与 `user.message` 的 `message.name`
   * （要过完 Input guardrail）。name 不会被 guardrail 改写，所以先到先得是安全的；
   * 旧 gateway 两处都不带时保持 undefined —— 与今天的行为一致（首帧可能闪一下），
   * 不做回填、不按正文猜。
   */
  inputName?: string;
  /**
   * 这一轮的附件引用（0.52；来自 `user.message` 的 `message.refs`，只有路径与种类）。
   *
   * 只用于运行态气泡上方的 chip：`run.started` 不带 refs（首帧还只知道文本），
   * 等 `user.message`（过完 Input guardrail）到了再补。历史落盘后由
   * `sessions.get` 的 `messages[].refs` 接管，两条路径渲染同一行 chip。
   */
  inputRefs?: MessageRef[];
  /**
   * 输入消息的稳定身份（additive 0.56；来自 `user.message` 的 `message.message_id`）。
   *
   * 有它时「实时气泡」与「落盘历史里那条消息」共享同一个 id，渲染层按 id 归并成一条
   * （见 `transcript-items.ts` 的 `messageIdOf`）—— 不再靠「该 run 恰好一条输入」
   * 或「正文相等」来猜这两份是不是一回事。
   *
   * 缺省 = 旧数据 / 旧 gateway / 非 `user.message` 通道：退回 0.51 的判据，行为不变。
   */
  inputMessageId?: string;
  /**
   * R-02 F3（additive）：这一轮输入由哪条 inbox 消息直投而来。
   *
   * 来源＝`user.message` 事件 **`data.inbox_message_id` 兄弟字段**（backend 契约：
   * 落盘壳与模型上下文都被 context-truth 摘键，故 `session.messages` 历史侧恒无此键）。
   * 用途：时间线上同键的「待执行」行（`agent.inbox.pending`）在真输入到达时撤下。
   * 缺省＝旧数据／非直投通道 ⇒ 不撤、不猜，行为不变。
   */
  inputInboxMessageId?: string;
  output?: string;
  error?: string;
  /** 0.14 additive：run.failed 的结构化错误元数据（缺字段时 undefined）。 */
  errorMeta?: ErrorMeta;
  /**
   * `interrupted` 是 0.52/S1d 新增的终态：服务端投影说这一 run 被中断（挂起 / Host
   * 重启 / 断线后没落终态帧）。它**不是** `completed`，也**不是** `cancelled`（不是用户
   * 主动停的）—— 收口只为让「正在思考 / 停止按钮」退出，已产出的思考与正文全部保留，
   * 续跑入口仍在运行详情页（`runs.resume`）。
   */
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  /**
   * 这条终态是**对账**得来的，不是 run 自己的终态事件（`run.completed` /
   * `run.failed` / `run.cancelled`）折出来的 —— 即客户端没收到那一帧，改用外部
   * 真相收的口。`status` 只表达结论，`reconciled` 表达证据强度。
   *
   * 三个来源（`RunFold.close` 的 `via`）：
   * - `agent-closed`：该会话的 agent 已 `closed`（成员被关 / body 退役后再也不会有
   *   这一 run 的终态帧），run 的真实结局未知 ⇒ 一律 `cancelled`，绝不冒充「正常完成」；
   * - `session-snapshot`：`sessions.get` 的会话快照（`status` / `run_id` /
   *   `completed_at` / `error`）说这一 run 已是终态，按快照状态收口；
   * - `superseded`：**同一会话里另一个 run 在它最后一条事件之后才起来**（见
   *   `LiveItemStore#supersedeStaleRuns`）。会话里的 run 是串行的，所以这条只证明
   *   「它已经结束」，不证明它是怎么结束的 ⇒ 一律 `interrupted`，不冒充完成 / 取消。
   *   存在的理由：事件流是有界的（尾部窗口 / 选择性回填），一个旧 run 的终态帧可能
   *   永远进不了本地，而它的后继 run 的帧一定在 —— 那是唯一可核对的「它结束了」证据。
   */
  reconciled?: 'agent-closed' | 'session-snapshot' | 'superseded';
  /** 首个事件时间（没有 run.started 时用于排序） */
  firstTs?: number;
  /** 最后一个事件时间：尾部未闭合的正文/思考用它排序（落在自己真实发生的时刻）。 */
  lastTs?: number;
  /**
   * 首个进入分组的条目 seq（wire 序号）。
   *
   * 时间线合并时同 `ts` 用它做稳定回退：事件与 `sessions.get` 消息共用一条按时间
   * 排序的列表，毫秒级同刻只能靠 seq 决定先后，不能靠到达顺序。
   */
  firstSeq?: number;
  startedAt?: number;
  completedAt?: number;
  durationMs?: number;
  iterations?: number;
  /**
   * 0.17 additive：尚未 flush 的流式尾部缓冲。
   *
   * 流式期间不把每个 delta push 成 item（那会让运行段每 token 重建）；
   * 末尾未闭合的正文/思考通过 `liveText` / `liveReasoning` 直接渲染，
   * 下一个事件 `flush()` 后清空，避免与 item 重复。
   *
   * 物化之后尾部**仍**以这两个字段表达（`StreamItems` 的子 agent 面板读它们，本单不动
   * 那套渲染），但身份由 `liveTextAnchorSeq` / `liveReasoningAnchorSeq` 给出：
   * 尾部与 flush 后的同一段共用 `run:<runId>:text|reasoning:<anchorSeq>`（F2 守）。
   */
  liveText?: string;
  liveReasoning?: string;
  /** 尾部未闭合正文段的首个 text_delta seq（段身份见 `TimelineItem.anchorSeq`）。 */
  liveTextAnchorSeq?: number;
  /**
   * 尾部未闭合正文段 flush 后会得到的段序（= fold 的 `textIndex`）。
   *
   * 完整性需要它：`items` 里可能已经没有任何正文 item（交棒删光 / 折叠砍掉），
   * 从 items 反推「下一段是第几段」会算错；身份必须来自 fold 的计数器。
   */
  liveTextSegmentIndex?: number;
  /** 尾部未闭合思考段的首个 reasoning_delta seq。 */
  liveReasoningAnchorSeq?: number;
  items: TimelineItem[];
}

/*
 * 可见性分类**不在这里**：唯一分类表是 `./event-visibility.ts`（三档 + 家族前缀 +
 * `tierOf` / `isVisibleInChat`）。本文件只负责分组与渲染形态。
 */

/**
 * 单个 run 的 fold（纯状态机）：把一条条事件折成 `RunGroup` + 尾部流式缓冲。
 *
 * **同一段代码服务两条路径**（DESIGN.md §5.1）：
 * - 路径②（重建）：`buildGroup`（一次性喂完）/ 回填 `resume` / 冷启动重建；
 * - 路径①（实时）：`LiveItemStore.ingest` 在事件到达时喂一条。
 *
 * 因此「增量折叠 == 从全量事件重建」是**结构性**结论，不是巧合 —— 改这里就是同时改两条路。
 * `apply()` 的分支与 DESIGN.md §3.2 的「事件 → 动作」表逐行对应；`flush()` 的调用位置
 * 逐行照搬历史实现（原 `buildGroup` 的 47 处），动它会动 item 顺序。
 */
export interface RunFold {
  readonly runId: string;
  /** 已物化的 item 条数（上限策略据此决定折叠力度，见 `LiveItemStore`）。 */
  readonly itemCount: number;
  /** 应用一条事件（「同一条只生效一次」由调用侧的水位保证，见 `LiveItemStore.ingest`）。 */
  apply(entry: StoredEvent): void;
  /** 当前状态 → `RunGroup` 副本（快照对象不能被后续 apply 改到）。 */
  toGroup(): RunGroup;
  /**
   * 只读**标量**摘要（不含 `items`，因此不复制数组、不随 item 数变慢）。
   *
   * 用途：`LiveItemStore#supersedeStaleRuns` 每个 50ms 节拍都要看一遍「这个 run 还是
   * running 吗 / 它最后一条事件在什么时候」，而 `toGroup()` 每次都会 `[...items]`
   * 复制一遍 —— 长会话（几百轮 × 200 项）在本该是 O(run) 的判定上花 O(items) 的代价，
   * 违反第十一条的有界要求。两者字段同源（同一个 `group` 对象），不会漂。
   */
  summary(): RunFoldSummary;
  /**
   * 把最旧的 item 折掉，只留最近 `keep` 项（item 侧上限策略，见 DESIGN.md §8.2）。
   *
   * 返回被折掉的条数与 seq 范围；调用侧据此渲染一张**可见的**折叠卡（条数 +
   * 运行详情深链）。**不删除内容**：折掉的条数记在折叠卡上，原始事件仍可从运行详情看。
   */
  trim(keep: number): FoldTrim;
  /**
   * 交棒：把「已经有历史替身」的 item 移出本 fold（DESIGN.md §8.1）。
   *
   * 判据由装配面的认领账本给出（它证明历史那份**确实会渲染**），这里只按段锚点
   * （`anchorSeq`）精确删除正文段 / 思考段 —— 它们是唯一「历史那份正在渲染同一段正文」
   * 的 item；`notice:<key>` / `ev-<seq>` / `unknown-<seq>` 是「运行过程」，工具卡的执行态
   * 历史侧不复现（删了卡上的耗时 / 截断标记就变样），都不在这里。
   *
   * 返回真正删掉的条数（幂等：重复交棒同一批锚点返回 0）。
   */
  drop(anchors: ReadonlySet<number>): number;
  /**
   * 按**外部终态**收口（对账路径：agent 生命周期 / 会话快照，见 `RunGroup.reconciled`）。
   *
   * 与 `run.completed` / `run.failed` / `run.cancelled` 分支唯一的区别是**证据来源**：
   * 收口动作本身调同一个 `flush()`（尾部思考 / 正文落地成 item，`endedAt` 就是 `ts`），
   * 所以「正在思考」这类 live 尾巴不会留在屏幕上等一个永远不来的 delta。
   *
   * 硬约束：
   * - **只在 `running` 上生效**，已有真终态时返回 `false` 且**不动任何 item** ——
   *   重复收口 / 终态先到再对账都不会写出第二条记录（幂等由状态机自己保证）；
   * - 不设 `output`：对账拿不到产物，宁可显式留空，也不编一段正文出来。
   */
  close(
    status: 'completed' | 'failed' | 'cancelled' | 'interrupted',
    ts: number,
    opts?: FoldCloseOptions,
  ): boolean;
}

/** `close()` 的附带证据：来自快照的错误文本 + 收口来源。 */
export interface FoldCloseOptions {
  error?: string;
  via?: 'agent-closed' | 'session-snapshot' | 'superseded';
}

/**
 * fold 的**标量**摘要（`RunFold.summary` 的产物）。
 *
 * 只含「判断一条 run 还在不在跑」需要的五个字段：状态、是不是真 run 分组、会话归属、
 * 起始时刻、最后一条事件时刻。`items` 不在里面 —— 这是它存在的全部理由（见 `summary`）。
 */
export interface RunFoldSummary {
  status: RunGroup['status'];
  hasRunEvent: boolean;
  sessionId?: string;
  startedAt?: number;
  /** 组里第一条事件的 `ts`（没有 `run.started` 时它就是「起始」的唯一来源）。 */
  firstTs?: number;
  /** 组里最后一条事件的 `ts`。 */
  lastTs?: number;
}

/** `trim()` 的结果：折掉了几条、覆盖的 seq 区间（折叠卡的 anchor 用 `fromSeq`）。 */
export interface FoldTrim {
  removed: number;
  fromSeq?: number;
  toSeq?: number;
}

export function createFold(runId: string): RunFold {
  const group: RunGroup = { runId, status: 'running', hasRunEvent: false, items: [] };
  let buf = '';
  let textIndex = 0;
  let textStartedAt: number | undefined;
  let textEndedAt: number | undefined;
  /** 当前未闭合正文段的首个 delta seq（段身份，见 `TimelineItem.anchorSeq`）。 */
  let textAnchor: number | undefined;
  let reasoningBuf = '';
  let reasoningIndex = 0;
  let reasoningStartedAt: number | undefined;
  let reasoningEndedAt: number | undefined;
  let reasoningAnchor: number | undefined;
  /**
   * 上一条 `llm.response` 以来 flush 的正文 / 思考段（q-frontend-message-dedup 批 2）。
   *
   * seq 归属判据的增量实现：事件按 seq 单游标有序到达（EventStore.push / I5 闸），
   * 所以「上一条 llm.response 之后 flush 的段」=「delta seq 落在下一条 llm.response
   * 区间（llm.request.seq < anchorSeq <= llm.response.seq）的段」。response 到达时
   * 把写者盖的 message_id 标给它们（消费者不自造，ADR-105 §8），然后清空。
   * 存对象引用而非下标：trim / drop 会移动下标，indexOf 找不到（已被折掉）就跳过。
   */
  const pendingIdentity: Extract<TimelineItem, { kind: 'text' } | { kind: 'reasoning' }>[] = [];
  const flushText = () => {
    if (buf) {
      const item: Extract<TimelineItem, { kind: 'text' }> = {
        kind: 'text',
        text: buf,
        key: `text-${runId}-${textIndex}`,
        // 段序用**赋值后**自增的号：它就是本段的身份（见 `TimelineItem.segmentIndex`）。
        segmentIndex: textIndex++,
        ...(textStartedAt !== undefined ? { startedAt: textStartedAt } : {}),
        ...(textEndedAt !== undefined ? { endedAt: textEndedAt } : {}),
        ...(textAnchor !== undefined ? { anchorSeq: textAnchor } : {}),
      };
      group.items.push(item);
      pendingIdentity.push(item);
      buf = '';
      textStartedAt = undefined;
      textEndedAt = undefined;
      textAnchor = undefined;
    }
  };
  const flushReasoning = () => {
    if (reasoningBuf) {
      const item: Extract<TimelineItem, { kind: 'reasoning' }> = {
        kind: 'reasoning',
        text: reasoningBuf,
        key: `reasoning-${runId}-${reasoningIndex++}`,
        ...(reasoningStartedAt !== undefined ? { startedAt: reasoningStartedAt } : {}),
        ...(reasoningEndedAt !== undefined ? { endedAt: reasoningEndedAt } : {}),
        ...(reasoningAnchor !== undefined ? { anchorSeq: reasoningAnchor } : {}),
      };
      group.items.push(item);
      pendingIdentity.push(item);
      reasoningBuf = '';
      reasoningStartedAt = undefined;
      reasoningEndedAt = undefined;
      reasoningAnchor = undefined;
    }
  };
  // `hook.started` / `hook.completed` 成对出现：只落一行 notice（completed 带 duration_ms），
  // 否则每轮 LLM 调用都会多出 2 行「hook · 名字」，把时间线冲成噪声。
  let pendingHook: { event: RunEvent; key: string; name: string; seq: number } | undefined;
  const flushPendingHook = () => {
    if (!pendingHook) return;
    group.items.push({
      kind: 'notice',
      event: pendingHook.event,
      key: pendingHook.key,
      anchorSeq: pendingHook.seq,
    });
    pendingHook = undefined;
  };
  const flush = () => {
    flushPendingHook();
    flushReasoning();
    flushText();
  };
  /**
   * 已 started、还没有 completed / failed 的工具卡（按下标配对，就地更新）。
   *
   * 与 `tool-cards.ts#foldToolItems` 的 `takePending` 同口径：先按 callId 精确配，
   * 再退到同名配对（只在 callId 缺失时）。两处解析同一份 wire 载荷，改口径要一起改。
   */
  const pendingTools: { index: number; callId?: string; name: string }[] = [];
  /**
   * callId → 卡片在 `items` 里的下标。**一次调用恒为一张卡**：即使 completed / failed
   * 迟到（pending 已经消费掉，例如 server 发了重复的终态），也**只更新**既有卡片，
   * 不再新开一张（否则时间线上同一调用出现两张卡，G-J 守）。
   */
  const toolCards = new Map<string, number>();

  const apply = (entry: StoredEvent): void => {
    const ev = entry.event;
    if (group.firstTs === undefined) group.firstTs = ev.ts;
    if (group.firstSeq === undefined) group.firstSeq = entry.seq;
    if (group.lastTs === undefined || ev.ts > group.lastTs) group.lastTs = ev.ts;
    if (entry.jobId) group.jobId = entry.jobId;
    // 载荷自报 run_id 的才是 run 事件；成员事件的 run_id 是成员 id（见 hasRunEvent）。
    const payloadRunId = (ev.data as { run_id?: unknown }).run_id;
    if (typeof payloadRunId === 'string' && payloadRunId === ev.run_id) {
      group.hasRunEvent = true;
    }
    // 中途连上 / run.started 已被环形缓冲裁剪时，仍按任一事件的 session_id 归属会话；
    // 否则成员 run 的实时卡片会因缺 sessionId 被会话窗口过滤掉。
    // `entry.sessionId` 是 EventStore 按 run 记住的归属：流式增量自身不带 session_id，
    // 只有它能兜住「run.started 被裁剪」的长 run。
    if (group.sessionId === undefined) {
      if (entry.sessionId !== undefined && entry.sessionId.length > 0) {
        group.sessionId = entry.sessionId;
      } else {
        const data = ev.data as { session_id?: unknown };
        if (typeof data.session_id === 'string' && data.session_id.length > 0) {
          group.sessionId = data.session_id;
        }
      }
    }
    switch (ev.type) {
      case 'run.started': {
        const d = ev.data as { input?: string; session_id?: string; input_name?: string };
        group.input = d.input;
        // 首帧身份：`input_name` 与 `input` 同一次发布，渲染不会先看到「没有身份的输入」。
        if (
          group.inputName === undefined &&
          typeof d.input_name === 'string' &&
          d.input_name.length > 0
        ) {
          group.inputName = d.input_name;
        }
        if (d.session_id !== undefined) group.sessionId = d.session_id;
        group.startedAt = ev.ts;
        return;
      }
      case 'run.completed': {
        flush();
        const d = ev.data as { output?: string; duration_ms?: number; iterations?: number };
        group.output = d.output;
        group.durationMs = d.duration_ms;
        group.iterations = d.iterations;
        group.status = 'completed';
        group.completedAt = ev.ts;
        // 同一 run 可能先收到一条 `run.failed`（典型：session-liveness 的误判
        // `run lost`，见 src/session-liveness.ts 的 lease 探针），随后又正常
        // `run.completed`。状态已由这里覆盖，但 error / errorMeta 不清就会永久残留
        // —— 今天没人渲染，可只要将来出现「有 error 就提示」的判定，它就会把一条
        // 成功的 run 报成失败。终态以最后一次为准：completed 显式清掉前面那份错误。
        group.error = undefined;
        group.errorMeta = undefined;
        // 同理（0.52 对账）：真终态一到，`reconciled` 那条**推断**的痕迹必须抹掉 ——
        // 否则事后排查会把一条确实收到过终态的 run 误判成「终态是外面猜的」。
        delete group.reconciled;
        return;
      }
      case 'run.failed': {
        flush();
        const d = ev.data as { error?: string; duration_ms?: number };
        group.error = d.error;
        group.errorMeta = errorMetaOf(ev.data);
        group.durationMs = d.duration_ms;
        group.status = 'failed';
        group.completedAt = ev.ts;
        delete group.reconciled;
        return;
      }
      case 'run.cancelled': {
        flush();
        const d = ev.data as { duration_ms?: number };
        group.durationMs = d.duration_ms;
        group.status = 'cancelled';
        group.completedAt = ev.ts;
        delete group.reconciled;
        return;
      }
      case 'user.message': {
        // 持久化后的用户输入（可能已被 guardrail 改写）；不回退成 raw JSON 卡。
        const d = ev.data as { message?: unknown; content?: unknown; session_id?: unknown };
        const message =
          typeof d.message === 'object' && d.message !== null && !Array.isArray(d.message)
            ? (d.message as Record<string, unknown>)
            : undefined;
        // 同一身份的第二个来源（晚于 run.started）：先到的非空值赢，不改写已填的值。
        if (group.inputName === undefined && message !== undefined) {
          const name = message.name;
          if (typeof name === 'string' && name.length > 0) group.inputName = name;
        }
        if (
          message?.role === 'user' &&
          typeof message.content === 'string' &&
          message.content.length > 0
        ) {
          group.input = message.content;
        } else if (typeof d.content === 'string' && d.content.length > 0) {
          group.input = d.content;
        }
        // 附件引用（0.52）：只有路径，宽松解析，坏条目逐条丢（与投影同一口径）。
        if (group.inputRefs === undefined && message !== undefined) {
          const refs = refsOf(message.refs);
          if (refs.length > 0) group.inputRefs = refs;
        }
        // R-02 F3 归并键：backend 把 `inbox_message_id` 放在**事件 data 的兄弟字段**上
        // （不在 `data.message` 本体里，落盘壳也被 context-truth 摘键）⇒ 只能从这里取。
        // 用途：时间线上同键的「待执行」行（agent.inbox.pending）在真输入到达时撤下。
        if (group.inputInboxMessageId === undefined) {
          const inboxId = (ev.data as { inbox_message_id?: unknown }).inbox_message_id;
          if (typeof inboxId === 'string' && inboxId.length > 0) {
            group.inputInboxMessageId = inboxId;
          }
        }
        // 消息身份（0.56）：实时流与落盘那份**同一个字符串**，渲染层按它归并。
        // 与 `group.input` 同一条「最后一份落盘文本为准」的口径（两者同一次发布）。
        if (group.inputMessageId === undefined && message !== undefined) {
          const messageId = message.message_id;
          if (typeof messageId === 'string' && messageId.length > 0) {
            group.inputMessageId = messageId;
          }
        }
        if (group.sessionId === undefined && typeof d.session_id === 'string') {
          group.sessionId = d.session_id;
        }
        return;
      }
      // 上下文生命周期：percent → pressure → compacted → restarting/restarted 的因果链，
      // 由 NoticeRow 按类型渲染，避免默认分支的原始 JSON 卡。
      case 'context.pressure':
      case 'context.compacted':
      case 'context.cleared_tool_result':
      case 'agent.limit.warning':
      case 'agent.restarting':
      case 'agent.restarted':
      case 'agent.compact_forked':
      case 'hook.system_prompt_ignored':
      case 'hook.additional_context_deprecated': {
        flush();
        group.items.push({
          kind: 'notice',
          event: ev,
          key: `notice-${entry.seq}`,
          anchorSeq: entry.seq,
        });
        return;
      }
      // 失败类：`run.finalize.failed`（终态持久化失败）与 `guardrail.error`
      // （guardrail `check()` 抛错，fail-closed）都是**真失败**，可见性在
      // `event-visibility.ts` 里是 `content`（`run.` / `guardrail.` 前缀）。这里只换
      // 表示层：原始 JSON 卡 → 折叠 notice（错误文本 + 来源阶段）。失败类永不降档
      // （塞进默认隐藏 / observe 等于静默真失败）。
      case 'run.finalize.failed':
      case 'guardrail.error': {
        flush();
        group.items.push({
          kind: 'notice',
          event: ev,
          key: `notice-${entry.seq}`,
          anchorSeq: entry.seq,
        });
        return;
      }
      // 退役 / 作废回复：**有承接才允许藏**。`agent.retired` 是 `internal` + typed
      // notice（默认档不出卡，`ui.showInternalEvents` / `debug` 时以 notice 出现 ——
      // 它的 `reason` 在服务端 DTO 里没有，藏成「什么都不显示」就丢了「为什么换身体」）；
      // `agent.reply.stale` 是 `content`（「那一轮回复为何作废 / 为何没有收尾」的
      // 唯一解释，0.52 起含交棒轮的 `handoff_no_reply`）。
      // 两者都必须走 notice，不得落成原始 JSON 卡。
      case 'agent.retired':
      case 'agent.reply.stale': {
        flush();
        group.items.push({
          kind: 'notice',
          event: ev,
          key: `notice-${entry.seq}`,
          anchorSeq: entry.seq,
        });
        return;
      }
      // hook 成对折叠：started 先暂存，同名 completed 到达就只落 completed 那一行；
      // 只有 started、没有 completed 时由 `flush()` 兜底落回，信息不丢。
      case 'hook.started': {
        flush();
        const name = (ev.data as { hook_name?: unknown }).hook_name;
        pendingHook = {
          event: ev,
          key: `notice-${entry.seq}`,
          name: typeof name === 'string' ? name : '',
          seq: entry.seq,
        };
        return;
      }
      case 'hook.completed': {
        const name = (ev.data as { hook_name?: unknown }).hook_name;
        const paired = typeof name === 'string' && pendingHook?.name === name;
        if (paired) pendingHook = undefined;
        flush();
        group.items.push({
          kind: 'notice',
          event: ev,
          key: `notice-${entry.seq}`,
          anchorSeq: entry.seq,
        });
        return;
      }
      case 'tool.call.started': {
        // 一次调用 = 1 个 item：started 建卡（status: running），completed / failed 就地改。
        // 不再落 `ev-<seq>` 原始事件行 —— 原始事件归 Observe / 运行详情（G-J 守）。
        flush();
        const callId = toolCallIdOf(ev.data);
        const callName = toolNameOf(ev.data) ?? TOOL_NAME_FALLBACK;
        group.items.push({
          kind: 'tool',
          key: `ev-${entry.seq}`,
          ...(callId !== undefined ? { callId } : {}),
          name: callName,
          status: 'running',
          ...(ev.data.arguments !== undefined ? { args: ev.data.arguments } : {}),
          ...(ev.data.truncated === true ? { truncated: true } : {}),
          startedAt: ev.ts,
          anchorSeq: entry.seq,
        });
        pendingTools.push({ index: group.items.length - 1, callId, name: callName });
        if (callId !== undefined) toolCards.set(callId, group.items.length - 1);
        return;
      }
      case 'tool.call.completed':
      case 'tool.call.failed': {
        flush();
        const completed = ev.type === 'tool.call.completed';
        const callId = toolCallIdOf(ev.data);
        const name = toolNameOf(ev.data);
        const durationMs = durationMsOf(ev.data);
        const truncated = ev.data.truncated === true;
        // 先按 pending 配对（正常时序），再按 callId 找**既有卡片**（终态迟到 / 重复）：
        // 「一次调用恒为一张卡」是硬不变量，绝不因为一条迟到的 completed 新开一张。
        const paired = takePendingTool(pendingTools, callId, name);
        const existing = callId !== undefined ? (toolCards.get(callId) ?? -1) : -1;
        const index = paired >= 0 ? paired : existing;
        const previous = index >= 0 ? group.items[index] : undefined;
        if (previous !== undefined && previous.kind === 'tool') {
          // 就地更新：状态 running → done / error，内容（args / startedAt）不动。
          group.items[index] = {
            ...previous,
            status: completed ? 'done' : 'error',
            ...(previous.callId === undefined && callId !== undefined ? { callId } : {}),
            ...(completed ? { result: ev.data.result } : {}),
            ...(completed ? {} : { error: errorOf(ev.data), errorMeta: errorMetaOf(ev.data) }),
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(truncated ? { truncated: true } : {}),
          };
          return;
        }
        // 没有 started（客户端漏了 / 中途连上）：仍出一张卡，不丢结果。
        group.items.push({
          kind: 'tool',
          key: `ev-${entry.seq}`,
          ...(callId !== undefined ? { callId } : {}),
          name: name ?? TOOL_NAME_FALLBACK,
          status: completed ? 'done' : 'error',
          ...(completed ? { result: ev.data.result } : {}),
          ...(completed ? {} : { error: errorOf(ev.data), errorMeta: errorMetaOf(ev.data) }),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(truncated ? { truncated: true } : {}),
          startedAt: ev.ts,
          anchorSeq: entry.seq,
        });
        if (callId !== undefined) toolCards.set(callId, group.items.length - 1);
        return;
      }
      case 'llm.stream.chunk': {
        // 已被**对账**收口的 run（`RunGroup.reconciled`）：不会再有真终态帧来给它配对，
        // 晚到的 delta（乱序回放 / 慢帧）唯一的作用就是把 live 尾巴拼回屏幕上 ——
        // 半句正文、「正在思考」。直接丢，时间线保持「到这里为止」。
        // 只挡对账收口的 run：真 `run.failed` 之后仍可能继续（session-liveness 误判
        // `run lost`），那条路径的 delta 不能丢。
        if (group.reconciled !== undefined) return;
        const chunk = (ev.data as { chunk?: StreamChunk }).chunk;
        if (chunk?.type === 'text_delta' && chunk.delta) {
          // 正文开始前先落盘已累积的思考段，保持时间顺序。
          flushReasoning();
          if (textStartedAt === undefined) textStartedAt = ev.ts;
          if (textAnchor === undefined) textAnchor = entry.seq;
          textEndedAt = ev.ts;
          buf += chunk.delta;
        } else if (chunk?.type === 'reasoning_delta' && chunk.delta) {
          // 思考流独立累积，绝不并入正文 Markdown。
          flushText();
          if (reasoningStartedAt === undefined) reasoningStartedAt = ev.ts;
          if (reasoningAnchor === undefined) reasoningAnchor = entry.seq;
          reasoningEndedAt = ev.ts;
          reasoningBuf += chunk.delta;
        } else if (chunk?.type === 'finish') {
          // `finish` 在今天的分组里是**死分支**：`push()` 用 `producesTimelineItem`
          // 把它挡在环外，fold 根本收不到它。保留这一行是为了「将来想用 LLM 轮次做段
          // 边界」时只改这里 + 加 fixture，而不是把它误当成 flush 语义的一部分。
          flush();
        }
        return;
      }
      case 'llm.response': {
        // q-frontend-message-dedup 批 2：seq 归属标身份 —— live 侧拿到稳定 id 的
        // 唯一接缝。先 flush（尾部 delta 的 seq 落在本 response 区间内，属于它），
        // 再把写者盖的 message_id 标给「上一条 llm.response 以来 flush 的正文 /
        // 思考段」：mid-stream 可见事件切出的多段拿同一个 id，装配面身份闸让它们
        // 一起让位（E1 段序错位从此与身份无关）。旧载荷无 message_id ⇒ 只清账，
        // 段保持无 id 走 legacy 认领退路；**绝不用 segmentIndex 自造 id**（ADR-105 §8）。
        const messageId = (ev.data as { message_id?: unknown }).message_id;
        flush();
        if (typeof messageId === 'string' && messageId.length > 0) {
          for (const item of pendingIdentity) {
            const index = group.items.indexOf(item);
            // 已被折叠 / 交棒移出（-1）：跳过。盖章**替换对象**不就地改 ——
            // 已发出的 toGroup 快照共享 item 引用，就地改会穿透快照不可变性。
            if (index >= 0) group.items[index] = { ...item, messageId };
          }
        }
        pendingIdentity.length = 0;
        // 保持原 default 分支对已登记类型的行为：一条原始事件行（internal 档，
        // 聊天时间线由外层可见性过滤；Observe / 运行详情仍读它）。
        group.items.push({
          kind: 'event',
          event: ev,
          key: `ev-${entry.seq}`,
          anchorSeq: entry.seq,
        });
        return;
      }
      default: {
        flush();
        // **未登记类型（第三方插件 / 上游事件 / 旧 trace）绝不落裸 JSON 卡**：
        // `tierOf` 返回 undefined 时按 `internal` 口径处理，并渲染成一条
        // 「未知事件类型 · 已折叠」notice（展开是原始载荷，见 EventRow.noticeView）。
        // 已登记但没有专用分支的类型（如 `guardrail.blocked`）仍走原始事件行 ——
        // 它们的摘要由 EventRow 逐类型给出，属于「明细只能看原始事件」的那一档。
        if (eventSpecOf(ev.type) === undefined) {
          group.items.push({
            kind: 'notice',
            event: ev,
            key: `unknown-${entry.seq}`,
            anchorSeq: entry.seq,
          });
        } else {
          group.items.push({
            kind: 'event',
            event: ev,
            key: `ev-${entry.seq}`,
            anchorSeq: entry.seq,
          });
        }
      }
    }
  };

  const toGroup = (): RunGroup => {
    // 副本：50ms 快照与后续 apply 之间不能共享可变数组 / 标量。
    const snapshot: RunGroup = { ...group, items: [...group.items] };
    // 未配对的 `hook.started` 在快照里落回，避免整行信息丢失；**不写回** fold 状态 ——
    // 紧接着到达的同名 `hook.completed` 仍要与它配成一行（配对见 apply 的 hook 分支）。
    if (pendingHook !== undefined) {
      snapshot.items.push({
        kind: 'notice',
        event: pendingHook.event,
        key: pendingHook.key,
        anchorSeq: pendingHook.seq,
      });
    }
    // 尾部仍在流式中的缓冲不 push 成 item：运行段直接渲染 liveText / liveReasoning。
    // flush() 已清空的部分不会出现在这里，因此不会与 items 重复。
    if (reasoningBuf) {
      snapshot.liveReasoning = reasoningBuf;
      if (reasoningAnchor !== undefined) snapshot.liveReasoningAnchorSeq = reasoningAnchor;
    }
    if (buf) {
      snapshot.liveText = buf;
      if (textAnchor !== undefined) snapshot.liveTextAnchorSeq = textAnchor;
      // 尾巴 flush 后会拿到 `textIndex` 这个号（`flushText` 用的是自增前的值），
      // 所以它的段序现在就确定，等 flush 不会换号。
      snapshot.liveTextSegmentIndex = textIndex;
    }
    return snapshot;
  };

  /** item 侧上限：折掉最旧的 item（只动本 fold，返回被折条数供调用侧做折叠卡）。 */
  const trim = (keep: number): FoldTrim => {
    // `keep === 0`：连「最近 N 项」都不留（已交棒 run 的残留折叠，见 `enforceBudget` 档 3）。
    const removed = group.items.splice(0, Math.max(0, group.items.length - Math.max(0, keep)));
    if (removed.length === 0) return { removed: 0 };
    // 工具卡下标整体前移；被折掉的那些丢弃 —— 它们的 completed / failed 后续会落成
    // 「孤儿卡」（仍是一张可见的卡，不静默消失），这是折叠与配对正交的代价，可接受。
    for (const pending of pendingTools) pending.index -= removed.length;
    for (let index = pendingTools.length - 1; index >= 0; index -= 1) {
      if ((pendingTools[index]?.index ?? -1) < 0) pendingTools.splice(index, 1);
    }
    for (const [callId, index] of [...toolCards]) {
      const next = index - removed.length;
      if (next < 0) toolCards.delete(callId);
      else toolCards.set(callId, next);
    }
    const first = removed[0]?.anchorSeq;
    const last = removed[removed.length - 1]?.anchorSeq;
    return {
      removed: removed.length,
      ...(first !== undefined ? { fromSeq: first } : {}),
      ...(last !== undefined ? { toSeq: last } : {}),
    };
  };

  /**
   * 交棒：按段锚点精确删正文段 / 思考段（见 `RunFold.drop`）。
   *
   * 为什么还要重映射 `toolCards` / `pendingTools` 的下标：`trim` 只动队首（下标整体平移），
   * 这里动的是**任意位置** —— 不重映射的话，删掉前面的段之后，迟到的一条
   * `tool.call.completed` 会更新到**别的卡片**上（比丢内容更糟的串卡）。
   */
  const drop = (anchors: ReadonlySet<number>): number => {
    if (anchors.size === 0) return 0;
    const kept: typeof group.items = [];
    /** 旧下标 → 新下标（只含留下来的）。 */
    const moved = new Map<number, number>();
    group.items.forEach((item, index) => {
      const hit =
        (item.kind === 'text' || item.kind === 'reasoning') &&
        item.anchorSeq !== undefined &&
        anchors.has(item.anchorSeq);
      if (hit) return;
      moved.set(index, kept.length);
      kept.push(item);
    });
    const removed = group.items.length - kept.length;
    if (removed === 0) return 0;
    group.items.splice(0, group.items.length, ...kept);
    for (const pending of pendingTools) pending.index = moved.get(pending.index) ?? -1;
    for (let index = pendingTools.length - 1; index >= 0; index -= 1) {
      if ((pendingTools[index]?.index ?? -1) < 0) pendingTools.splice(index, 1);
    }
    for (const [callId, index] of [...toolCards]) {
      const next = moved.get(index);
      if (next === undefined) toolCards.delete(callId);
      else toolCards.set(callId, next);
    }
    return removed;
  };

  /**
   * 按外部终态收口（对账路径）。**只在 `running` 上生效**：已有真终态时返回 false、
   * 一条 item 都不动 —— 终态先到再对账 / 重复对账都是同一个 no-op。
   */
  const close = (
    status: 'completed' | 'failed' | 'cancelled' | 'interrupted',
    ts: number,
    opts?: FoldCloseOptions,
  ): boolean => {
    if (group.status !== 'running') return false;
    // 与 run.completed / failed / cancelled 同一个 flush：尾部思考 / 正文落地成 item，
    // `endedAt` 由每段自己的 reasoningEndedAt / textEndedAt 给出，所以 live 尾巴消失
    // 与「这一段到此为止」同时发生 —— 不会剩下一条永远在「正在思考」的卡。
    // （`flush()` 里已经带 `flushPendingHook()`：未配对的 hook 也落成 notice，不会丢。）
    flush();
    group.status = status;
    group.completedAt = ts;
    if (group.startedAt !== undefined) group.durationMs = Math.max(0, ts - group.startedAt);
    if (opts?.error !== undefined) group.error = opts.error;
    if (opts?.via !== undefined) group.reconciled = opts.via;
    return true;
  };

  /** 标量摘要（不复制 `items`，见 `RunFold.summary` 的说明）。 */
  const summary = (): RunFoldSummary => ({
    status: group.status,
    hasRunEvent: group.hasRunEvent,
    ...(group.sessionId !== undefined ? { sessionId: group.sessionId } : {}),
    ...(group.startedAt !== undefined ? { startedAt: group.startedAt } : {}),
    ...(group.firstTs !== undefined ? { firstTs: group.firstTs } : {}),
    ...(group.lastTs !== undefined ? { lastTs: group.lastTs } : {}),
  });

  return {
    runId,
    get itemCount() {
      return group.items.length;
    },
    apply,
    toGroup,
    summary,
    trim,
    drop,
    close,
  };
}

/** 单个 run 的事件序列 → 可渲染分组（路径②：一次性重建）。 */
export function buildGroup(runId: string, entries: readonly StoredEvent[]): RunGroup {
  const fold = createFold(runId);
  for (const entry of entries) fold.apply(entry);
  return fold.toGroup();
}

/*
 * ── 「这条事件在时间线上有没有产物」的唯一判据 ──────────────────────────────
 *
 * `EventStore` 用它做一件事：**不产产物的流式增量不进环**（`tool_call_delta` /
 * `finish` / 未识别的 chunk 子类型）。所以它必须与上面 `createFold` 的分支表**同源**：
 * 这里不维护任何独立的事件名名单，只把那个 switch 的分支归属表达出来；改 fold 的分支
 * 就要改这里（相距不到 40 行，语义由 `check-transcript-items` / `check-live-items` 守）。
 *
 * 注意：它**不再**参与「裁剪时先丢谁」的排序（旧 `oldestEvictableIndex` 的两档已删）：
 * 裁剪口径统一成「该 run 最旧的非锚点条目」，而且裁剪已经不影响渲染（I4）。
 */

/**
 * 事件在时间线分组里有没有产物。
 *
 * - `true`：`buildGroup` 会为它 push 一条 item（text / reasoning / notice / event），
 *   或写一个**被渲染**的分组态字段 —— `run.started` / `user.message` 的 `input`
 *   （`run-input` 气泡）、终态事件的 `status` / `output` / `error`（终态与失败卡）。
 * - `false`：什么都不留。`buildGroup` 的 `case 'llm.stream.chunk'` 只认
 *   `text_delta` / `reasoning_delta`（累积成正文/思考段）；`tool_call_delta` 落进
 *   该分支的兜底什么都不做，`finish` 只 `flush()` 收口边界、自己不产 item，
 *   载荷缺失 / 未识别的 chunk 子类型同样什么都不做。
 *
 * **不看可见性档位**：`internal` / `observe` 档在 `buildGroup` 里照样产 item
 * （原始事件行 / typed notice），档位过滤发生在更外层的 `isVisibleForGrouping`。
 * **也不判「别的视图读不读它」**：`agent.*` / `subagent.*` 是成员树与子 agent 面板的
 * 输入（`state/agents.ts#reduceAgents`），所以它们在这里恒为 true —— 这个函数只回答
 * 「时间线上有没有东西」，不能据此认为一条事件可以丢。
 */
export function producesTimelineItem(event: { type: string; data?: unknown }): boolean {
  if (event.type !== 'llm.stream.chunk') return true;
  const chunk = (event.data as { chunk?: { type?: unknown; delta?: unknown } } | undefined)?.chunk;
  // 与 `buildGroup` 的两条累积分支逐字对应：必须同 kind 且有非空 delta。
  if (chunk?.type !== 'text_delta' && chunk?.type !== 'reasoning_delta') return false;
  return typeof chunk.delta === 'string' && chunk.delta.length > 0;
}

/*
 * ── `tool.call.*` 载荷解析（宽松，与 `domains/chat/tool-cards.ts` 同口径） ──────
 *
 * fold 下沉配对之后，`started` / `completed` / `failed` 的字段解析在两边各有一份
 * （`tool-cards.ts` 的 `foldToolItems` 仍服务子 agent 面板与旧 fixture）。两处读的是
 * 同一份 wire 载荷契约，改口径必须一起改。
 */

/** 不知道工具名时的兜底值（与 `tool-cards.ts` 的 `TOOL_NAME_FALLBACK` 一致）。 */
const TOOL_NAME_FALLBACK = 'tool';

function toolCallIdOf(data: Record<string, unknown>): string | undefined {
  const id = data.tool_call_id;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

function toolNameOf(data: Record<string, unknown>): string | undefined {
  const name = data.tool_name;
  return typeof name === 'string' && name.length > 0 ? name : undefined;
}

function durationMsOf(data: Record<string, unknown>): number | undefined {
  const value = data.duration_ms;
  return typeof value === 'number' ? value : undefined;
}

function errorOf(data: Record<string, unknown>): string {
  const value = data.error;
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  return String(value);
}

/**
 * 从「已 started、未结束」的卡片里取一张配对（先 callId 精确，再退到同名配对）。
 *
 * 与 `tool-cards.ts#takePending` 同口径：`started` 没带 callId 时只能靠名字配，
 * 但**同名不同 call 的两个调用绝不能互配**（那条判据在 name fallback 里排除）。
 */
function takePendingTool(
  pending: { index: number; callId?: string; name: string }[],
  callId: string | undefined,
  name: string | undefined,
): number {
  if (callId !== undefined) {
    const exact = pending.findIndex((entry) => entry.callId === callId);
    const hit = exact >= 0 ? pending.splice(exact, 1)[0] : undefined;
    if (hit !== undefined) return hit.index;
  }
  if (name === undefined) return -1;
  const fallback = pending.findIndex(
    (entry) => entry.name === name && (callId === undefined || entry.callId === undefined),
  );
  const hit = fallback >= 0 ? pending.splice(fallback, 1)[0] : undefined;
  return hit?.index ?? -1;
}

/**
 * 事件里的引用快照（宽松解析）：只认 `{kind, path}`，坏条目逐条丢。
 *
 * 与 core 投影同一口径，但 Web 不信任事件载荷（旧 gateway / 半成品数据都可能出现）；
 * 条数上限也照抄（32 条），避免一条被手改的事件把气泡上方撑成一面墙。
 */
function refsOf(value: unknown): MessageRef[] {
  if (!Array.isArray(value)) return [];
  const refs: MessageRef[] = [];
  for (const entry of value) {
    if (refs.length >= 32) break;
    if (typeof entry !== 'object' || entry === null) continue;
    const record = entry as Record<string, unknown>;
    const kind = record.kind;
    const path = record.path;
    if (kind !== 'file' && kind !== 'image' && kind !== 'document') continue;
    if (typeof path !== 'string' || path.length === 0) continue;
    const ref: MessageRef = { kind, path };
    if (typeof record.name === 'string') ref.name = record.name;
    if (typeof record.mime === 'string') ref.mime = record.mime;
    if (typeof record.bytes === 'number' && Number.isFinite(record.bytes) && record.bytes >= 0) {
      ref.bytes = Math.floor(record.bytes);
    }
    refs.push(ref);
  }
  return refs;
}

/**
 * 单条事件是否进入时间线分组。`groupEvents` 与增量缓存共用同一口径，
 * 避免两套过滤规则漂移。
 *
 * 判据只有 `event-visibility.ts` 的 `isVisibleInChat` 一处：`content` 恒可见、
 * `observe` 恒不可见、`internal`（含**未登记**）只随 `showInternal` / `errorLevel: all`
 * 放开。`showInternal` 由调用方传入 `showsInternalEvents()` 的结果
 * （`ui.showInternalEvents || verbosity === 'debug'`）。
 *
 * q-card-robust A-Web：载荷一并传入 —— vessel:* 环境信息注入（带稳定 message_id）
 * 经 entry 级判据恒可见（分级纠正，见 `isEnvInjectionVisible`）。ingest / refold /
 * groupEvents 三路共用本函数，live 与回放同一口径。
 */
export function isVisibleForGrouping(
  entry: StoredEvent,
  showInternal: boolean,
  errorLevel: ErrorVisibility = 'user',
): boolean {
  return isVisibleInChat(entry.event.type, { showInternal, errorLevel }, entry.event.data);
}

/**
 * 折 run 之前的顺序规整：**默认原样交回（到达序 = seq 序），只有前提破了才按 `ts` 重排**。
 *
 * ## 三频带已经不在了（0.55）
 *
 * 0.54 order-bug 当时的现象是「上方全是工具卡片，下方全是思考过程」，原因是事件来自
 * **三个 seq 频带**（会话日志 / run trace / hub 环，旧 `disk-replay.ts` 的带图）：同一条
 * run 的 `tool.call.*` 在前一带，它的 `llm.stream.chunk` 可能只在后一带，于是到达序 ≠
 * 时间序。那时只能按 `ts` 重排一次来救场。
 *
 * 0.55 起频带没了：单游标 + 单一 `timeline_seq` 空间（`event-store.ts` 头部），
 * 回填区间与实时环共用同一套 seq，`applyTimelineRange` 并入更早的段后还会按 seq 重排
 * 并保持「`entries` 按 seq 升序」（那是 `truncateAfter` 二分的前提）。所以**到达序就是
 * seq 序**，没有第二个带可以插进来。
 *
 * ## 实测：`ts` 与 `seq` 同序 ⇒ 重排是恒等变换
 *
 * 真机会话 `09f82ac6`（105,667 条记录，含 101,736 条 chunk，读法
 * `readTimelineEvents`）：按 seq 相邻逐对比较，`ts` **倒退 0 次**；`ts` 相等 71,280 次
 * （同一毫秒内的流式增量，占 67%）。也就是说今天的 `ts` 排序一条都不换位，而那一万多条
 * 相等对恰恰说明 **`ts` 不是全序**（68% 的相邻对靠稳定排序才分得开），`seq` 才是。
 *
 * ## 所以只剩一条退化路径（前提破了才走）
 *
 * `seq` 由 `TimelineWriter` 在写 WAL 那一刻分配，但派发链上有一次 `await`
 * （`src/timeline-dual-write.ts#record` 先 `await writerFor(sessionId)` 再 `append`）：
 * 取号顺序**理论上**可能被微任务顺序打乱，那时 `ts` 会先于 `seq` 倒退，折叠就会把
 * 「后到的正文」折进「先到的段」里。这条不靠注释保证，靠**一次 O(n) 扫描 + 喊话**：
 *
 * - 扫描发现 `ts` 单调不减 ⇒ 原样返回（不排序、不分配）；
 * - 发现倒退 ⇒ `console.warn` 报出倒退对数与首个样本，再退回按 `ts` 升序重排（旧行为）。
 *
 * 于是「频带」这件事从注释里的传说变成了一个**可观测的断言**：真机上它一次都没响过；
 * 哪天响了，就是派发链真的换了序，而不是去翻老图猜。
 *
 * 口径（退化路径）：按事件自身的 `ts` 升序；`ts` 相同或缺失时保持原插入序（稳定排序），
 * 缺 `ts`（≤0 / 非有限）的排在最后、不猜它的位置。跨 run 的相对顺序不改（分组只看
 * `run_id`，组间顺序由 `startedAt` 决定）。
 */
export function orderEntriesByEventTime(entries: readonly StoredEvent[]): StoredEvent[] {
  // 一次扫描同时给出「要不要重排」与「断言该不该响」：正常路径唯一的一次 O(n)。
  let previous = Number.NEGATIVE_INFINITY;
  let previousKnown = false;
  let inversions = 0;
  let firstInversion: string | undefined;
  for (const entry of entries) {
    const ts = entry.event.ts;
    const known = Number.isFinite(ts) && ts > 0;
    // 缺 ts 的事件不参与判断：退化路径会把它们排到最后，扫描阶段不猜它们的相对位置。
    if (!known) continue;
    if (previousKnown && ts < previous) {
      inversions += 1;
      if (firstInversion === undefined) {
        firstInversion = `seq ${String(entry.seq)} ts ${String(ts)} < ${String(previous)}`;
      }
    }
    previous = ts;
    previousKnown = true;
  }
  if (inversions === 0) return [...entries];
  // 前提破了：seq 与事件时间不再同序。这不是静默可容忍的形状（同一 run 的段会被折错），
  // 所以既要喊出来，也要退回旧行为（按 ts 重排一次）。
  console.warn('[timeline] seq order != event time order', {
    inversions,
    entries: entries.length,
    first: firstInversion,
  });
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((left, right) => {
      const a = left.entry.event.ts;
      const b = right.entry.event.ts;
      const aKnown = Number.isFinite(a) && a > 0;
      const bKnown = Number.isFinite(b) && b > 0;
      if (aKnown && bKnown && a !== b) return a - b;
      if (aKnown !== bKnown) return aKnown ? -1 : 1;
      return left.index - right.index;
    })
    .map((item) => item.entry);
}

/**
 * 按 run_id 分组并按开始时间正序排列。
 * `errorLevel` 默认 `user`：internal 级错误只在 `all` 或展开内部事件时进入时间线。
 */
export function groupEvents(
  entries: readonly StoredEvent[],
  showInternal: boolean,
  errorLevel: ErrorVisibility = 'user',
): RunGroup[] {
  const byRun = new Map<string, StoredEvent[]>();
  // 按 run 分组前先规整一次顺序（口径见 `orderEntriesByEventTime`：单 seq 空间下到达序
  // 就是时间序，这一步在真机上恒等；`seq` 与 `ts` 真的换序时才退回按 `ts` 重排并喊话）。
  for (const entry of orderEntriesByEventTime(entries)) {
    if (!isVisibleForGrouping(entry, showInternal, errorLevel)) continue;
    const runId = entry.event.run_id;
    const list = byRun.get(runId);
    if (list) list.push(entry);
    else byRun.set(runId, [entry]);
  }
  return [...byRun.entries()]
    .map(([runId, list]) => buildGroup(runId, list))
    .sort((a, b) => (a.startedAt ?? a.firstTs ?? 0) - (b.startedAt ?? b.firstTs ?? 0));
}

/**
 * 事件流里已经真正开始执行的 run id。
 *
 * 排队阶段先到的是 `agent.queue.entered`（`run_id` 是排队 run 的真实 id），
 * 它只说明 run 进了队列，**不代表事件流已接管**；排队占位卡片必须保留到
 * `run.started` 出现，否则用户既看不到排队位置也点不到取消。
 */
export function startedRunIds(entries: readonly StoredEvent[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const entry of entries) {
    if (entry.event.type === 'run.started') ids.add(entry.event.run_id);
  }
  return ids;
}

/** 事件类型 → 时间线标签与颜色类名。 */
export function eventTag(type: string): { label: string; cls: string } {
  if (type.startsWith('tool.call.')) {
    if (type.endsWith('.failed')) return { label: 'tool.fail', cls: 'tag-tool-fail' };
    if (type.endsWith('.completed')) return { label: 'tool.ok', cls: 'tag-tool-done' };
    return { label: 'tool', cls: 'tag-tool-start' };
  }
  if (type.startsWith('guardrail.')) return { label: type, cls: 'tag-guard' };
  if (type.startsWith('llm.')) return { label: type, cls: 'tag-llm' };
  if (type === 'error') return { label: 'error', cls: 'tag-error' };
  return { label: type, cls: 'tag-raw' };
}
