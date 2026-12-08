/**
 * rich-atomic-card：输入框原子卡**共享行为基座**（S-5）。
 *
 * 三类卡（`vessel-quote` / `vessel-session` / `vessel-ref`）此前各写各的；本模块把**行为策略**收成单源：
 * - **容器契约**（{@link applyAtomicCardAttrs}）：宿主创建原子 / 瞬态 span 时统一打行为钩子
 *   （`data-atomic-card` / `data-atomic-scheme` / `data-atomic-target` / `data-atomic-transient`），
 *   与既有 `data-token` / `data-scheme` / `data-transient`（序列化判定用）**互不冲突**；
 * - **移除钮**（{@link AtomicCardRemoveButton}）：共享一颗；卡片自带移除钮时**宿主不注入**
 *   ⇒ **零双移除钮 by construction**（main 裁 A：不强制插件侧改造，`plugins/tools/file-refs` 零改）；
 * - **键盘 / 复制 / 光标策略**不在卡片内实现：整卡删除归 `RichComposer.handleKeyDown`、
 *   复制序列化归 `RichComposer` 的 `onCopy`（经偏移换算 seam）、光标边界归 seam。
 *   本模块只声明该分工，避免再次「各自修」。
 *
 * 视觉不新建第二套：移除钮沿用既有 `.reference-card-remove` 样式类（消息侧 `CardShell` token 亦不重定义）。
 *
 * @module @vessel-agent/web/components/ui
 */

/** 宿主原子 span 的行为钩子入参（scheme / target 仅用于调试与 CSS 钩子，不参与序列化）。 */
export interface AtomicCardAttrsInput {
  scheme: string;
  target: string;
  /** 上传中占位卡（瞬态）。 */
  transient: boolean;
}

/**
 * 给宿主创建的原子 / 瞬态 span 打上共享行为钩子（三类卡共用同一容器契约）。
 *
 * 不覆盖序列化判定所需的既有属性（`data-token` / `data-scheme` / `data-transient`）。
 */
export function applyAtomicCardAttrs(el: HTMLElement, input: AtomicCardAttrsInput): void {
  el.className = 'rich-atomic';
  el.dataset.atomicCard = '';
  el.dataset.atomicScheme = input.scheme;
  el.dataset.atomicTarget = input.target;
  if (input.transient) el.dataset.atomicTransient = 'true';
}

/**
 * 共享移除钮（宿主原生卡复用；插件卡自带移除钮 ⇒ 基座不注入）。
 *
 * 标记与样式类沿用既有 `.reference-card-remove`（零视觉回归、零 CSS 改动）。
 */
export function AtomicCardRemoveButton({
  label,
  onRemove,
}: {
  label: string;
  onRemove: () => void;
}) {
  return (
    <button
      type="button"
      className="reference-card-remove"
      onClick={onRemove}
      aria-label={label}
      title={label}
    >
      <svg
        width={11}
        height={11}
        viewBox="0 0 20 20"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.8}
        strokeLinecap="round"
        aria-hidden="true"
        focusable="false"
      >
        <path d="M5.5 5.5l9 9M14.5 5.5l-9 9" />
      </svg>
    </button>
  );
}
