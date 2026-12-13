/**
 * 事件面最小取证开关（`q-frontend-realtime-roster` 的 A0/A1 辅助，**默认完全关闭**）。
 *
 * ## 为什么需要它
 * 「成员起来了、界面不动」这种问题，靠读代码只能列候选根因；要定性必须看运行期的三段
 * 时间线：**订阅结果 / 游标前进 / 失效信号到达 → refetch 发起 → 数据回来渲染**。
 * 但这个过程不该让用户开 devtools 逐条读 WS 帧，也不该为此改任何配置或起隔离实例。
 *
 * ## 用法（只影响这台浏览器，不需要任何服务端改动）
 * 1. 在 Web UI 的地址后加 `?eventDebug=1`（会写进 `localStorage['vessel:event-debug']='1'`），
 *    或已经在页面里就执行 `localStorage.setItem('vessel:event-debug','1')` 后刷新；
 * 2. 复现 1 分钟（例如让两个成员起来）；
 * 3. 控制台执行 `__vesselEventDebug.dump()` —— 返回可直接粘贴的纯文本；
 * 4. 关掉：`__vesselEventDebug.off()`（或 `localStorage.removeItem('vessel:event-debug')`）。
 *
 * ## 记什么（只有这四类，别无其他）
 * - `subscribe`：`events.subscribe` 的结果（ok / code / 起点游标）；
 * - `cursor`：事件游标（`client_timeline_seq`）前进；
 * - `invalidate`：`agent.*` / `run.*` 失效信号到达（**服务端 `event.ts` 与本地时刻各一列**，
 *   这就是 A1 要的「事件时间戳 vs 渲染时间戳」）；
 * - `refetch`：重取发起 / 返回（含耗时），用来分辨「事件没到」与「到了但被吞」。
 *
 * ## 边界（重要）
 * - **不采集任何业务内容**：不记消息正文、成员名、会话标题，只记类型 / seq / 时间 / 错误码；
 * - **不发网络请求**：纯本地环形缓冲 + `console.debug`；
 * - 关闭时所有函数一行就 return（`enabled` 是模块级布尔，读一次 localStorage）。
 *
 * @module state/event-debug
 */

const STORAGE_KEY = 'vessel:event-debug';
const MAX_LINES = 400;

export type EventDebugKind = 'subscribe' | 'cursor' | 'invalidate' | 'refetch';

export interface EventDebugLine {
  /** 本地时刻（ms，`Date.now()`）。 */
  at: number;
  kind: EventDebugKind;
  /** 结构化但无业务内容的字段：类型 / seq / 错误码 / 耗时。 */
  detail: Record<string, string | number | boolean | undefined>;
}

const lines: EventDebugLine[] = [];

function readFlag(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const url = new URL(window.location.href);
    if (url.searchParams.get('eventDebug') === '1') {
      window.localStorage.setItem(STORAGE_KEY, '1');
      return true;
    }
    return window.localStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

let enabled = readFlag();

/** 当前是否开启（UI 侧不用读它；给调试台用）。 */
export function isEventDebugEnabled(): boolean {
  return enabled;
}

/** 运行期开关（`__vesselEventDebug.on()/off()`）。 */
export function setEventDebugEnabled(next: boolean): void {
  enabled = next;
  if (typeof window === 'undefined') return;
  try {
    if (next) window.localStorage.setItem(STORAGE_KEY, '1');
    else window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // 隐私模式写不了 localStorage：本次会话内仍然生效，不抛。
  }
}

/** 记一行（关闭时零成本返回）。 */
export function eventDebug(
  kind: EventDebugKind,
  detail: Record<string, string | number | boolean | undefined>,
): void {
  if (!enabled) return;
  const line: EventDebugLine = { at: Date.now(), kind, detail };
  lines.push(line);
  if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
  // console.debug 而不是 log：devtools 默认不刷屏，展开时才看。
  console.debug('[vessel:event]', kind, detail);
}

/** 导出可粘贴的纯文本（一行一条，字段固定顺序）。 */
export function dumpEventDebug(): string {
  if (lines.length === 0) return '(no lines: 是否忘了 ?eventDebug=1 ？)';
  const base = lines[0]?.at ?? 0;
  return lines
    .map((line) => {
      const rel = line.at - base;
      const detail = Object.entries(line.detail)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${k}=${String(v)}`)
        .join(' ');
      return `+${String(rel).padStart(6)}ms ${line.kind.padEnd(10)} ${detail}`;
    })
    .join('\n');
}

/** 清空缓冲。 */
export function clearEventDebug(): void {
  lines.length = 0;
}

/** 挂到 window（幂等；只在浏览器里）。 */
export function installEventDebugConsole(): void {
  if (typeof window === 'undefined') return;
  const w = window as unknown as {
    __vesselEventDebug?: {
      dump: () => string;
      clear: () => void;
      on: () => void;
      off: () => void;
      enabled: () => boolean;
    };
  };
  if (w.__vesselEventDebug !== undefined) return;
  w.__vesselEventDebug = {
    dump: dumpEventDebug,
    clear: clearEventDebug,
    on: () => setEventDebugEnabled(true),
    off: () => setEventDebugEnabled(false),
    enabled: isEventDebugEnabled,
  };
}
