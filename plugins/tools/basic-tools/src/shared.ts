/**
 * basic-tools 跨域共享段（W1-3 纯移动自 index.ts，零行为变更）：
 * 输出预算常量、参数读取守卫、token 闸包装、输出缓冲泵、通用小工具。
 * 只 import core；域文件不从 index.ts import（防循环）。
 */

import type { ToolContext } from '@vessel-agent/core';
import { boundToolResult, markToolResultBounded, writeToolOutput } from '@vessel-agent/core';

/**
 * 单方向输出超过该行数即触发截断（**第二道闸**，token 闸之后的兜底）。
 * 语义自 0.4 起未变；它挡的是「行很多」这一种形状，挡不住「行少但每行超长」
 * ——那种形状由下面的 token 闸负责。
 */
export const MAX_OUTPUT_LINES = 2000;

/** 截断后保留的头行数 */
export const KEEP_HEAD_LINES = 1000;

/** 截断后保留的尾行数 */
export const KEEP_TAIL_LINES = 1000;

/** 返回给模型的单方向预览字节数（**第三道闸**，超出即标注） */
export const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

/** 落盘时单方向最多保留的字节数（超出仍丢弃，防止无界输出撑爆内存） */
export const MAX_PERSIST_BYTES = 16 * 1024 * 1024;

// ── 01. 预算口径：单条工具结果回给模型的 token 上限（第一道闸；2026-11 用户裁定 ≤ 16k/次）
//
// 0.56 闸上移后数值与实现都在 core（`runtime/tool-result-gate.ts` 的
// `MAX_TOOL_RESULT_TOKENS`）：头 30% / 尾 70%、标注预留 256 token、重切收敛参数
// 一并归那里，本模块**不存第二份数值**（口径漂移会让闸和上下文压缩打架）。
//
// 取值理由（留在原处，读代码的人不必跳文件）：16k token ≈ 64k ASCII 字符，是
// 「一轮完整问答」的量级；再高就会把对话历史、系统提示、self card 挤出去。事故校准：
// 一条 bash 输出 1,344 行 / 423,386 字符（平均每行 315 字符）≈ 106k token，
// **行数闸（2000 行）与字节闸（2 MiB）都没碰到**，于是原文整块进了上下文、
// 直接撑爆 1M 窗口。所以闸必须按 token 计，不能只按行 / 字节计。

/** 取消时返回的固定文本 */
export const CANCELLED_TEXT = '错误：操作已取消（cancelled）。';

/**
 * handler 侧 `deny` 的固定文本（纵深防御用；正常路径由 `checkPermission` 先拦）。
 *
 * 口径：说清是**路径策略**拒的、不是文件不存在 —— 否则模型会把「被策略拒」当成
 * 「路径写错了 / 环境坏了」反复重试；且不复述完整路径（调用方的入参里已经带着它，
 * 重复注入只是 token 税）。
 */
export const PATH_DENIED_TEXT =
  '错误：该路径被路径策略拒绝（deny 目录 / denylist），不是文件不存在。改用允许范围内的路径，或由用户调整 deny_paths。';

/** read 允许的最大文件字节数（超过直接拒绝，提示用 bash 分块） */
export const MAX_READ_BYTES = 8 * 1024 * 1024;

/**
 * write 单次内容上限（字节）：4 MiB。
 *
 * 取 4 MiB 而不是跟 read 的 8 MiB 对齐：写是有副作用的，超出「一个人能用工具手写的文本」
 * 一个数量级就该换别的路（分段写、或确实要用 bash / cp 搬大文件）。这条闸挡的是
 * 「把整个仓库 / 日志灌进一个 content 参数」——那种调用既撑上下文，又必然写错。
 */
export const MAX_WRITE_BYTES = 4 * 1024 * 1024;

/**
 * append 回执里「共 N 行」的最大扫描体积：64 MiB。
 *
 * 数总行数要流式读一遍文件。对普通文件无所谓，但「往日志文件追加」是合法用法，
 * 让一次 append 顺带读 2 GB 就成了新的隐性成本。超过这个体积就只报字节数、不报总行数
 * （回执里那一项省略），不阻塞、不猜。
 */
export const MAX_LINE_SCAN_BYTES = 64 * 1024 * 1024;

/**
 * 进程已退出后，最多再等管道排空多久（毫秒）。
 * 命令被 kill 时，它派生的孙进程（如 `bash -c 'sleep 10'` 里的 sleep）仍持有管道写端，
 * 管道不会关闭——硬等会永久挂住，超时兜底后带着已读到的输出返回。
 */
export const DRAIN_GRACE_MS = 300;

/**
 * 完成通知的消息名：与 `runtime-notice-hook` / `refs-notice-hook` / doc-subscription 同一个
 * 通道名（`vessel:notice`）。Web 按它认出「这是运行时上下文」，再按正文首行判 scope —
 * 这里刻意不带 `词:` 形式的 scope 前缀（首行是 `[runtime] bash job … finished`），
 * 于是落进兜底的「上下文」卡：不对词表撒谎，也不需要改动别人的 scope 词表。
 *
 * 已知的显示层取舍：头四行套了明细标记（Web 认得出），**输出预览的原文行不套** ——
 * 那些行是命令的逐字输出，套上 `  · ` 只会让 Web 把它们当明细并在第 11 行折叠掉，反而
 * 更不像原样。代价是卡片最多显示前 11 行（其余折成「还有 N 行」），而落盘路径就在卡头下面
 * 第三行，要看全量点那个文件。模型侧不受影响：它读到的是完整的预览。
 */
export const ASYNC_NOTICE_MESSAGE_NAME = 'vessel:notice';

// ── 参数与文本工具 ────────────────────────────────

/** 类型守卫：值是否为对象记录 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** 从记录安全读取字符串字段（非字符串返回空串） */
export function readString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === 'string' ? value : '';
}

/** 从记录安全读取数字字段（非有限数字返回 undefined） */
export function readNumber(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

// ── token 闸（单条工具结果预算；第一道，行 / 字节闸之前） ──────
//
// 0.56 **闸上移**：实现搬到了 core（`packages/core/src/runtime/tool-result-gate.ts`），
// 由 loop 一处收口，覆盖所有插件工具（web_fetch / MCP / 未来插件）。这里保留的是
// **第二道闸**（合法永久，非过渡期；q-second-gate-eval-probe Option A，main 裁 2026-12-01）：
// bash / read / edit 自己先裁一遍，使 `tool.call.completed` 事件的**真相源** bounded——
// 事件在 loop 闸之前发布（`execution-unit.ts:5523`，载 handler 的 result.content），
// 全量重建 / resume-from-events 直读 event.result（`project-messages.ts:544`）不再过闸；
// 退役第二道闸则事件带全文、重建膨胀。core loop 闸结构上吸收不了此收益。
// （旧注释「省掉 loop 那次额外的全文拷贝」失真：裁切拷贝只是 handler↔loop 搬家非节省；
// 「落盘文件名带工具名」收益已被 core writeToolOutput 单源吸收（tool-result-gate.ts:312-329），
// 非保留理由。）
//
// token 口径**只有一份**：core 的 `estimateTokens`（ASCII 0.25 / CJK 0.5 token 每字符）——
// 口径漂移会让「上下文压缩」和「工具结果截断」互相打架（一个说装得下、一个说装不下）。
//
// 幂等：裁完必须 `markToolResultBounded(ctx, ...)` 登记回执，否则 loop 会再裁一次，
// 第二轮会把「… 省略 N 行 / M 字符 · 完整输出：<path>」那一行自己裁掉。

/** 把「某个工具的一次结果」按 token 预算收口，并按需落盘全文（read / edit 用） */
export async function boundToolOutput(
  ctx: ToolContext,
  tool: string,
  text: string,
): Promise<string> {
  const gated = await boundToolResult(text, {
    persist: () =>
      writeToolOutput({
        tool,
        body: text,
        ...(ctx.session_id !== undefined ? { sessionId: ctx.session_id } : {}),
      }),
  });
  // 幂等回执：告诉 loop「这条已经裁过了」，别裁第二遍（见 core/tool-result-gate.ts）。
  if (gated.bounded) markToolResultBounded(ctx, gated.originalChars);
  return gated.content;
}

/** 管道泵：边读边存进 sink（可中途 cancel 取走已读内容） */
export interface Pump {
  /** 读到 EOF（或被取消）后 resolve */
  done: Promise<void>;
  /** 放弃剩余读取，解开挂在 read() 上的等待 */
  cancel: () => void;
}

/** 单方向输出缓冲：字节上限之外的 chunk 只读不存 */
export interface OutputSink {
  chunks: string[];
  bytes: number;
  truncated: boolean;
  /**
   * 文本入缓冲的唯一入口（泵只调它）。缺省 = 进 chunks；异步作业超时 detach 后
   * 被换成「追加进日志文件」—— 泵零改动继续排空管道，子进程不会因管道写满而阻塞。
   */
  push: (text: string) => void;
}

/** 新建输出缓冲 */
export function createSink(): OutputSink {
  const sink: OutputSink = {
    chunks: [],
    bytes: 0,
    truncated: false,
    push: (text: string) => {
      sink.chunks.push(text);
    },
  };
  return sink;
}

/** 把子进程管道泵成文本（超过 MAX_PERSIST_BYTES 的部分丢弃并标记截断） */
export function pumpStream(stream: ReadableStream<Uint8Array>, sink: OutputSink): Pump {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const done = (async () => {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (!chunk.value) continue;
        if (sink.bytes >= MAX_PERSIST_BYTES) {
          sink.truncated = true;
          continue;
        }
        sink.push(decoder.decode(chunk.value, { stream: true }));
        sink.bytes += chunk.value.byteLength;
        if (sink.bytes >= MAX_PERSIST_BYTES) sink.truncated = true;
      }
      const tail = decoder.decode();
      if (tail && sink.bytes < MAX_PERSIST_BYTES) sink.push(tail);
    } catch {
      // 管道被强制关闭——已读到的内容仍然可用
    }
  })();
  return {
    done,
    cancel: () => {
      reader.cancel().catch(() => {}); // benign: 管道强制关闭——已读内容仍可用（邻注）。
    },
  };
}

/** 折成一行并截断（命令 / cwd 这类字段进通知用；全文在日志里）。 */
export function oneLineText(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
