/**
 * R-29 渲染稳定契约 · 回归测试 harness（`q-render-stability-contract`）。
 *
 * 为什么在这里（apps/web/src）而不是 scripts/tests：
 * - 渲染真实组件必须与组件**同一份 React 实例**（apps/web/node_modules）；
 *   scripts/tests 从根 node_modules 解析 react，跨树双实例会裂 hooks dispatcher。
 * - 本文件被 apps/web typecheck（DOM lib）覆盖；scripts/tests 侧的驱动文件是 .tsx
 *   （根 tsc include 只收 scripts/**\/*.ts，不收 .tsx），由 `bun test scripts/tests`
 *   （门 6）真实运行判真。
 *
 * 本 harness 只做两件事：
 * 1. `renderCompositionSection`：把**真实的** SessionCompositionSection 挂进 happy-dom，
 *    rerender(snapshots) 模拟 SWR revalidate —— **整份重建列表对象、无结构共享**
 *    （store-resource.ts:66-70 口径），可附带新请求前置（数组头部增长）。
 * 2. `renderIndexKeyStrip`：**负控素材**——与生产历史条带同 DOM 结构
 *    （同 testid 方案 / aria-pressed / 可聚焦 button），唯一差别是 key=数组下标、
 *    选中态=下标（修复前的旧行为）。四硬门断言函数对两者同一套跑，证分辨力。
 *
 * 不进 app 构建图（无入口引用；与 *.preview.tsx 同范式）。
 */

import { act, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import {
  compositionSnapKey,
  SessionCompositionSection,
} from '../domains/chat/SessionCompositionSection';
import type { SessionInfoData } from '../domains/chat/useSessionInfo';
import type { SessionCompositionSnapshot } from '../gateway/types';

export interface StripHandle {
  container: HTMLElement;
  /** 模拟 revalidate：整份新对象重建（可前置新快照），同一 root 上 act 内同步提交。 */
  rerender: (snapshots: SessionCompositionSnapshot[]) => void;
  unmount: () => void;
}

/** act 内的点击/聚焦（React 19 离散事件同步提交；避免 act 外更新告警）。 */
export function actClick(el: Element): void {
  act(() => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

export function actFocus(el: HTMLElement): void {
  act(() => {
    el.focus();
  });
}

function makeData(snapshots: SessionCompositionSnapshot[]): SessionInfoData {
  return {
    detail: null,
    detailState: 'ready',
    detailError: null,
    projection: {},
    snapshots,
    compState: 'ready',
    compError: null,
    retryDetail: () => {},
    retryComposition: () => {},
  };
}

/** 挂载 + 同一 root 重渲（createRoot 只调一次；重复 createRoot 会裂树）。 */
function mountWith(render: (snapshots: SessionCompositionSnapshot[]) => ReactElement): StripHandle {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const handle: StripHandle = {
    container,
    rerender: (next) => {
      act(() => {
        root.render(render(next));
      });
    },
    unmount: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
  return handle;
}

/** 真实组件（修复后：身份 key + 选中态按身份外置）。 */
export function renderCompositionSection(
  snapshots: SessionCompositionSnapshot[],
  opts?: { mobile?: boolean },
): StripHandle {
  const mobile = opts?.mobile ?? false;
  const handle = mountWith((next) => (
    <SessionCompositionSection data={makeData(next)} mobile={mobile} />
  ));
  handle.rerender(snapshots);
  return handle;
}

/**
 * 负控：key=数组下标 + 选中=下标（修复前行为）的条带复制品。
 * DOM 结构 / testid 方案 / aria-pressed 与生产条带一致，仅 key 与选中归属不同。
 * 选中态用组件外闭包变量＋重渲模拟「下标选中」（与旧 useState(0) 行为等价：
 * 前置新快照后下标不动 ⇒ 选中漂到别的请求）。
 */
export function renderIndexKeyStrip(snapshots: SessionCompositionSnapshot[]): StripHandle {
  let sel = 0;
  const handle = mountWith((next) => (
    // biome-ignore lint/a11y/useSemanticElements: 负控复制品＝与生产条带同构（flex 容器 + button 格），fieldset 带表单语义
    <div className="si-hist" role="group" data-testid="si-hist">
      {next.map((item, index) => (
        <button
          // 负控本体：故意用数组下标作 key（ADR §3 负控素材）。
          // biome-ignore lint/suspicious/noArrayIndexKey: 负控素材——故意下标 key，证四硬门分辨力
          key={index}
          type="button"
          data-testid={`si-tick:${compositionSnapKey(item)}`}
          className={`si-tick${index === sel ? ' is-sel' : ''}`}
          aria-pressed={index === sel}
          onClick={() => {
            sel = index;
            handle.rerender(next);
          }}
        >
          <i />
        </button>
      ))}
    </div>
  ));
  handle.rerender(snapshots);
  return handle;
}
