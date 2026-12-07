/**
 * 会话卡预览的纯文本化（用户反馈：预览泄漏原始 markdown 与 federation 信封）。
 *
 * `SessionInfo.last_message.text` / `preview` 是**原始消息文本**：跨节点来的消息开头
 * 带 dispatch 信封（`[federation] from …` + `reply with: …`），agent 消息正文是
 * markdown。列表卡只有一行副行，直接原样显示会把 `**粗体**`、`[链接](url)`、` ``` `
 * 这些记号和信封抬头漏给用户。纯函数：输入原始文本，输出单行可读纯文本；不截断
 * （截断由 CSS 省略号承载），不做 HTML 转义（React 文本节点本来就不解析 HTML）。
 *
 * 顺序有讲究：先摘信封头（只在开头），再去围栏 / 图片 / 链接，最后才是行首记号与
 * 强调记号 —— 否则 `*` 既会被当列表符又会被当强调符互相吃掉。
 *
 * @module web/domains/chat/session-preview
 */

/** dispatch 信封头（agent-service-wiring `buildDispatchContent`）：抬头行 + 可选回信提示行 + 空行。 */
const FEDERATION_HEADER = /^\[federation\][^\n]*\n(?:reply with:[^\n]*\n)?\s*/;
/** 运行时来源行（`<from location="main@node:team" />` 形态）在历史里残留时的开头一行。 */
const SOURCE_LINE = /^<(?:from|location)\b[^>]*\/>\s*/;

/** 原始消息文本 → 单行纯文本预览。 */
export function sessionPreviewText(raw: string): string {
  let text = raw;
  text = text.replace(FEDERATION_HEADER, '').replace(SOURCE_LINE, '');
  // 围栏代码块：保留块内文字，去掉 ``` 与语言标注。
  text = text.replace(/```[\w-]*[ \t]*\n?([\s\S]*?)```/g, ' $1 ');
  // 图片 → alt（没有 alt 就留空）；链接 → 链接文字。
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  text = text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  // 行首记号：标题 / 引用 / 列表（要求记号后有空白，避免误伤 `*强调*`）。
  text = text.replace(/^[ \t]*#{1,6}[ \t]+/gm, '');
  text = text.replace(/^[ \t]*>[ \t]?/gm, '');
  text = text.replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/gm, '');
  // 强调 / 删除线 / 行内代码：只去记号，留文字。
  text = text.replace(/(\*\*|__)(.*?)\1/g, '$2');
  text = text.replace(/~~(.*?)~~/g, '$1');
  text = text.replace(/`([^`]*)`/g, '$1');
  // 单星 / 单下划线强调：内容首尾不能是空白（markdown 本身也不把 ` * 3 * ` 当强调，
  // 否则「2 * 3 * 4」这类算式会被吃掉）。
  text = text.replace(/(^|[\s(])\*(\S(?:[^*\n]*\S)?)\*(?=[\s).,!?:;]|$)/g, '$1$2');
  text = text.replace(/(^|[\s(])_(\S(?:[^_\n]*\S)?)_(?=[\s).,!?:;]|$)/g, '$1$2');
  // 残余 HTML 标签（消息正文里偶有 `<br>` / `<code>`）。
  text = text.replace(/<\/?[a-zA-Z][^>]*>/g, '');
  return text.replace(/\s+/g, ' ').trim();
}
