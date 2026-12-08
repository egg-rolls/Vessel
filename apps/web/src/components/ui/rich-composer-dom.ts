/**
 * rich-composer-dom：RichComposer 的 DOM ⇄ 序列化面 + **单一偏移换算 seam**。
 *
 * 硬约束（architect 闸1 ③）：对外字符串偏移 ↔ 内部 DOM 点**只经本模块这一对函数换算**——
 * - `externalOffsetFromDomPoint`（内部 DOM 点 → 对外字符串偏移）
 * - `domRangeFromExternalOffset`（对外字符串偏移 → 内部 DOM Range）
 * 其余导出皆为**非换算**工具（判定 / 序列化 / 命中测试 / 选区取文本 / 选区内 span 收集）。
 * 其它文件不得自建第二套换算（就绪包附 §11 grep 读数）。
 *
 * 口径与 `RichComposer` 既有实现逐字一致（原子 span = token 长、瞬态 span = 0 长、BR = 1），
 * 本模块只补三处缺陷：
 * 1. **root 元素锚点可见**（旧 walker 自 `root.childNodes` 起 ⇒ anchorNode===root 永不命中）；
 * 2. **锚点落在原子/瞬态卡内部 ⇒ 夹到 token 边界**（旧实现按卡内 portal 子节点长度累加）；
 * 3. **文本边界取后 + 瞬态占位卡落卡后**（偏移恰在「文本末尾 + 其后占位卡」时不再落到卡前）。
 *
 * @module @vessel-agent/web/components/ui
 */

/** DOM 点（Range 边界点的最小形状）。 */
export interface DomPoint {
  node: Node;
  offset: number;
}

export function isAtomicSpan(node: Node): node is HTMLSpanElement {
  return node instanceof HTMLSpanElement && node.dataset.token !== undefined;
}

export function isTransientSpan(node: Node): node is HTMLSpanElement {
  return node instanceof HTMLSpanElement && node.dataset.transient !== undefined;
}

/** 节点序列化长度（文本 = 字数；原子 = token 长；瞬态 = 0；BR = 1）。 */
export function nodeLength(node: Node): number {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent?.length ?? 0;
  if (isAtomicSpan(node)) return node.dataset.token?.length ?? 0;
  if (isTransientSpan(node)) return 0;
  if (node instanceof HTMLBRElement) return 1;
  let total = 0;
  node.childNodes.forEach((child) => {
    total += nodeLength(child);
  });
  return total;
}

/** DOM → 序列化文本（瞬态节点跳过；块级边界补换行）。 */
export function serializeRoot(root: HTMLElement): string {
  const parts: string[] = [];
  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      parts.push(node.textContent ?? '');
      return;
    }
    if (isAtomicSpan(node)) {
      parts.push(node.dataset.token ?? '');
      return;
    }
    if (isTransientSpan(node)) return;
    if (node instanceof HTMLBRElement) {
      parts.push('\n');
      return;
    }
    if (node instanceof HTMLDivElement || node instanceof HTMLParagraphElement) {
      const joined = parts.join('');
      if (joined.length > 0 && !joined.endsWith('\n')) parts.push('\n');
    }
    node.childNodes.forEach(walk);
  };
  root.childNodes.forEach(walk);
  return parts.join('');
}

/**
 * **唯一换算①**：内部 DOM 点 → 对外字符串偏移（点不在编辑面内 = fallback）。
 *
 * - anchorNode === root（元素锚点落在编辑面本身）⇒ 累加 `offset` 之前的子节点长度；
 * - 锚点落在原子卡内部（含卡内 portal 子节点）⇒ **夹到 token 边界**（卡自身 offset 0 = 卡前，否则卡后）；
 * - 锚点落在瞬态占位卡上 ⇒ 0 长度，取卡前（与卡后同偏移）。
 */
export function externalOffsetFromDomPoint(
  root: HTMLElement,
  point: DomPoint | null,
  fallback: number,
): number {
  if (point === null) return fallback;
  const { node: anchorNode, offset: anchorOffset } = point;
  if (anchorNode !== root && !root.contains(anchorNode)) return fallback;
  if (anchorNode === root) {
    const limit = Math.min(anchorOffset, root.childNodes.length);
    let offset = 0;
    for (let index = 0; index < limit; index += 1) {
      const child = root.childNodes[index];
      if (child !== undefined) offset += nodeLength(child);
    }
    return offset;
  }
  let offset = 0;
  let found = false;
  const walk = (node: Node): void => {
    if (found) return;
    if (isAtomicSpan(node)) {
      if (node === anchorNode || node.contains(anchorNode)) {
        // 锚在卡内：夹到 token 边界（卡自身 offset 0 = 卡前，其余一律卡后）。
        offset += node === anchorNode && anchorOffset === 0 ? 0 : (node.dataset.token?.length ?? 0);
        found = true;
        return;
      }
      offset += nodeLength(node);
      return;
    }
    if (isTransientSpan(node)) {
      if (node === anchorNode || node.contains(anchorNode)) {
        found = true;
        return;
      }
      return;
    }
    if (node === anchorNode) {
      if (node.nodeType === Node.TEXT_NODE) {
        offset += Math.min(anchorOffset, node.textContent?.length ?? 0);
      } else {
        const limit = Math.min(anchorOffset, node.childNodes.length);
        for (let index = 0; index < limit; index += 1) {
          const child = node.childNodes[index];
          if (child !== undefined) offset += nodeLength(child);
        }
      }
      found = true;
      return;
    }
    if (node.nodeType === Node.TEXT_NODE || node instanceof HTMLBRElement) {
      offset += nodeLength(node);
      return;
    }
    node.childNodes.forEach(walk);
  };
  root.childNodes.forEach(walk);
  return found ? offset : fallback;
}

/**
 * **唯一换算②**：对外字符串偏移 → 内部 DOM Range（已折叠；调用方负责写入 selection）。
 *
 * - 文本节点：仅当 `offset` 严格落在节点内才落点，否则**继续向后**（文本边界取后）；
 * - 原子 span：偏移 0 = 卡前，落在 token 内部 = 卡后（原子不可分割）；
 * - 瞬态占位卡（0 长）：偏移落在其上 ⇒ **落到卡后**（避免后续插入跑到占位卡之前）；
 * - 走完仍未落点 ⇒ 编辑面末尾。
 */
export function domRangeFromExternalOffset(root: HTMLElement, offset: number): Range {
  const range = document.createRange();
  let remaining = Math.max(0, offset);
  let placed = false;
  const place = (node: Node, nodeOffset: number): void => {
    range.setStart(node, nodeOffset);
    range.collapse(true);
    placed = true;
  };
  const placeBefore = (node: Node): void => {
    range.setStartBefore(node);
    range.collapse(true);
    placed = true;
  };
  const placeAfter = (node: Node): void => {
    range.setStartAfter(node);
    range.collapse(true);
    placed = true;
  };
  const walk = (node: Node): void => {
    if (placed) return;
    if (node.nodeType === Node.TEXT_NODE) {
      const length = node.textContent?.length ?? 0;
      if (remaining < length) {
        place(node, remaining);
        return;
      }
      remaining -= length;
      return;
    }
    if (isAtomicSpan(node)) {
      const length = node.dataset.token?.length ?? 0;
      if (remaining <= 0) {
        placeBefore(node);
        return;
      }
      if (remaining < length) {
        // 落在 token 内部：放到 span 之后（原子不可分割）。
        placeAfter(node);
        return;
      }
      remaining -= length;
      return;
    }
    if (isTransientSpan(node)) {
      // 0 长度占位卡：偏移落在其上 ⇒ 落到卡后（勿落到卡前）。
      if (remaining <= 0) {
        placeAfter(node);
        return;
      }
      return;
    }
    if (node instanceof HTMLBRElement) {
      if (remaining <= 0) {
        placeBefore(node);
        return;
      }
      remaining -= 1;
      return;
    }
    node.childNodes.forEach(walk);
  };
  root.childNodes.forEach(walk);
  if (!placed) {
    range.selectNodeContents(root);
    range.collapse(false);
  }
  return range;
}

/** 指针命中测试（**非换算**）：坐标 → 编辑面内 DOM 点；不在面内 = null。 */
export function hitTestPoint(root: HTMLElement, x: number, y: number): DomPoint | null {
  let node: Node | null = null;
  let nodeOffset = 0;
  const doc = document as Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };
  if (typeof doc.caretRangeFromPoint === 'function') {
    const range = doc.caretRangeFromPoint(x, y);
    if (range === null) return null;
    node = range.startContainer;
    nodeOffset = range.startOffset;
  } else if (typeof doc.caretPositionFromPoint === 'function') {
    const position = doc.caretPositionFromPoint(x, y);
    if (position === null) return null;
    node = position.offsetNode;
    nodeOffset = position.offset;
  }
  if (node === null) return null;
  if (node !== root && !root.contains(node)) return null;
  return { node, offset: nodeOffset };
}

/**
 * live 选区 → **夹到 token 边界**的规范化 Range ＋ 对外偏移区间（非换算；换算经 seam）。
 *
 * 选区边界若落在原子 / 瞬态卡内部，直接用原始 Range 删除会「连带删掉整张卡」⇒
 * 这里先经 seam 换算成对外偏移、再换算回 DOM 边界（夹到 token 边界）。不在编辑面内 = null。
 */
export function normalizedSelection(
  root: HTMLElement,
): { range: Range; from: number; to: number } | null {
  const selection = window.getSelection();
  if (selection === null || selection.rangeCount === 0) return null;
  const live = selection.getRangeAt(0);
  if (!root.contains(live.startContainer) || !root.contains(live.endContainer)) return null;
  const start = externalOffsetFromDomPoint(
    root,
    { node: live.startContainer, offset: live.startOffset },
    -1,
  );
  const end = externalOffsetFromDomPoint(
    root,
    { node: live.endContainer, offset: live.endOffset },
    -1,
  );
  if (start < 0 || end < 0) return null;
  const from = Math.min(start, end);
  const to = Math.max(start, end);
  const startRange = domRangeFromExternalOffset(root, from);
  const endRange = domRangeFromExternalOffset(root, to);
  const range = document.createRange();
  range.setStart(startRange.startContainer, startRange.startOffset);
  range.setEnd(endRange.startContainer, endRange.startOffset);
  return { range, from, to };
}

/**
 * 选区 → 序列化文本（copy / cut 用；**非换算**）。
 *
 * 原子卡按 token 整块进出（与选区相交即整体复制），瞬态占位卡不进剪贴板；
 * 无选区 / 选区不在编辑面内 = null（调用方回落浏览器默认行为）。
 * 返回的 `range` 为**夹到 token 边界**的规范化 Range（cut / 粘贴替换选区删内容用）。
 */
export function serializeSelectionText(root: HTMLElement): { text: string; range: Range } | null {
  const normalized = normalizedSelection(root);
  if (normalized === null || normalized.from === normalized.to) return null;
  const { range, from, to } = normalized;
  const parts: string[] = [];
  let cursor = 0;
  const walk = (node: Node): void => {
    if (cursor >= to) return;
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? '';
      const nodeStart = cursor;
      const nodeEnd = cursor + text.length;
      if (nodeEnd > from && nodeStart < to) {
        parts.push(
          text.slice(Math.max(0, from - nodeStart), Math.min(text.length, to - nodeStart)),
        );
      }
      cursor = nodeEnd;
      return;
    }
    if (isAtomicSpan(node)) {
      const token = node.dataset.token ?? '';
      const nodeStart = cursor;
      const nodeEnd = cursor + token.length;
      if (nodeEnd > from && nodeStart < to) parts.push(token);
      cursor = nodeEnd;
      return;
    }
    if (isTransientSpan(node)) return;
    if (node instanceof HTMLBRElement) {
      if (cursor >= from && cursor < to) parts.push('\n');
      cursor += 1;
      return;
    }
    node.childNodes.forEach(walk);
  };
  root.childNodes.forEach(walk);
  return { text: parts.join(''), range };
}

/** 选区**严格相交**的原子 / 瞬态 span（删除选区内容前先清理 portal 用；非换算）。 */
export function spansInRange(root: HTMLElement, range: Range): HTMLSpanElement[] {
  const spans: HTMLSpanElement[] = [];
  root.childNodes.forEach((child) => {
    if (!isAtomicSpan(child) && !isTransientSpan(child)) return;
    const spanRange = document.createRange();
    spanRange.selectNode(child);
    // span 整体在 range 之前结束 / 之后开始 ⇒ 不相交（严格比较，避免「贴边」误删）。
    const endsBeforeStart = spanRange.compareBoundaryPoints(Range.START_TO_END, range) <= 0;
    const startsAfterEnd = spanRange.compareBoundaryPoints(Range.END_TO_START, range) >= 0;
    if (!endsBeforeStart && !startsAfterEnd) spans.push(child);
  });
  return spans;
}

/** 选区快照（settle / update 等 DOM 变更前后保选区用；非换算）。 */
export interface SelectionSnapshot {
  start: DomPoint;
  end: DomPoint;
}

/** 捕获当前选区（不在编辑面内 = null；非换算）。 */
export function captureSelection(root: HTMLElement): SelectionSnapshot | null {
  const selection = window.getSelection();
  if (selection === null || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
  return {
    start: { node: range.startContainer, offset: range.startOffset },
    end: { node: range.endContainer, offset: range.endOffset },
  };
}

/** 恢复选区快照（节点已脱离 ⇒ 放弃，由调用方回落 caretRef；非换算）。 */
export function restoreSelection(snapshot: SelectionSnapshot | null): void {
  if (snapshot === null) return;
  const selection = window.getSelection();
  if (selection === null) return;
  try {
    const range = document.createRange();
    range.setStart(snapshot.start.node, snapshot.start.offset);
    range.setEnd(snapshot.end.node, snapshot.end.offset);
    selection.removeAllRanges();
    selection.addRange(range);
  } catch {
    // 节点已脱离文档（如卡被移除）⇒ 放弃恢复。
  }
}
