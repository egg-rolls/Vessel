/**
 * q-rotate-auto-follow：rotate 后会话自动跟随的**纯函数单源**（设计 D2/D3/D4）。
 *
 * 零 React / 零 store / 零 import（与 shellNoticeItems.ts / session-selection.ts 同族）：
 * 候选判据（新鲜度闸 + epoch 去重）、四守卫谓词、倒计时状态机全部在这里，React 壳
 * （AppShell 绑定）只喂事实、执行出口动作，不复制任何判据。
 *
 * 两个常量同址单源（宪法 15.5）：新鲜度窗与倒计时时长不得在别处另写一份。
 */

/** 新鲜度窗：`now - event.ts <= 30s` 才候选（用户裁 30s；挡陈旧 replay / 落盘回填）。 */
export const ROTATE_FOLLOW_FRESH_MS = 30_000;

/** 可见倒计时时长（用户提案 10s；到点经既有 navigate 路由切换）。 */
export const ROTATE_FOLLOW_COUNTDOWN_MS = 10_000;

/** 候选事实（从 `agent.retired` rotation 档提取；全部字段已在判据里核实非空）。 */
export interface RotateFollowCandidate {
  agentId: string;
  epoch: number;
  /** 退役的旧 body session（事件投递到的会话；守卫②用它对路由）。 */
  oldSessionId: string;
  /** 新 primary session（retired additive `new_session_id`）。 */
  newSessionId: string;
  /** 成员名（文案用；缺省不展示名字）。 */
  name?: string;
}

/**
 * 候选判据的事件输入（结构类型，不 import gateway 的 RunEvent —— 保持零 import；
 * RunEvent 结构上可赋值，编译期由调用处兜住）。
 */
export interface RotateFollowEventInput {
  type: string;
  ts?: number;
  data: Record<string, unknown>;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * D2 候选判据（全部 AND）+ epoch 去重记账：
 *
 * 1. `agent.retired` 且 `reason === 'rotation'` 且 `new_session_id` 非空；
 * 2. ts 新鲜：`now - ts <= ROTATE_FOLLOW_FRESH_MS`（ts 优先取顶层，回落 data.ts；
 *    两处都没有有限值 ⇒ 不候选，fail-closed）。重连回放的陈旧 rotate / 落盘回填天然不满足；
 * 3. epoch 去重：`data.epoch > lastFollowedEpoch[agent_id]`。**命中即记账**（同一
 *    (agent, epoch) 只候选一次）：重连重放不重复弹条；取消后同 epoch 不再弹；
 *    候选时刻不在看旧会话（守卫②在 React 壳核）也不补弹 —— 事件已过候选时刻。
 *
 * Map 由调用方持有（连接生命周期：与 eventStore.clear 同节奏重建）；本函数只读写它，
 * 不持有任何模块级状态。
 */
export function rotateFollowCandidate(
  event: RotateFollowEventInput,
  now: number,
  lastFollowedEpoch: Map<string, number>,
): RotateFollowCandidate | null {
  if (event.type !== 'agent.retired') return null;
  const data = event.data;
  if (data.reason !== 'rotation') return null;
  if (!nonEmptyString(data.new_session_id)) return null;
  if (!nonEmptyString(data.agent_id)) return null;
  if (!nonEmptyString(data.session_id)) return null;
  if (!finiteNumber(data.epoch)) return null;
  const ts = finiteNumber(event.ts) ? event.ts : finiteNumber(data.ts) ? data.ts : undefined;
  if (ts === undefined) return null;
  if (now - ts > ROTATE_FOLLOW_FRESH_MS) return null;
  const previous = lastFollowedEpoch.get(data.agent_id);
  if (previous !== undefined && data.epoch <= previous) return null;
  lastFollowedEpoch.set(data.agent_id, data.epoch);
  return {
    agentId: data.agent_id,
    epoch: data.epoch,
    oldSessionId: data.session_id,
    newSessionId: data.new_session_id,
    ...(nonEmptyString(data.name) ? { name: data.name } : {}),
  };
}

/**
 * 守卫②：用户正在看旧会话（路由是选中唯一来源）。结构类型不 import router；
 * Route 结构上可赋值。别页（Teams/Runs/Settings…）一律 false —— 不拽人。
 */
export function viewingRetiredSession(
  route: { domain: string; sessionId?: string },
  oldSessionId: string,
): boolean {
  return route.domain === 'chat' && route.sessionId === oldSessionId;
}

/**
 * 守卫③的草稿输入（结构类型，不 import composerDraftStore；ComposerDraft 结构上可赋值）。
 * 数据单源读：React 壳在判定时直接读 store 的 drafts[chatDraftKey(旧session)]，不镜像。
 */
export interface RotateFollowDraftInput {
  text: string;
  chips: readonly unknown[];
  refs: readonly unknown[];
  sessionRefs: readonly unknown[];
  quote?: unknown;
  model?: string;
}

/**
 * 守卫③：composer 草稿非空 ⇒ 不自动切换（仅手动形态）。
 *
 * 判据取 composerDraftStore `isEmpty` 的同一口径（text/chips/refs/sessionRefs/quote/model
 * 任一非空）—— 比设计枚举的 text/refs/quote 更宽，方向是 fail-safe（更多情形落手动，
 * 绝不把正在输入的人拽走）。空槽（store 里无条目）= 空草稿。
 */
export function composerDraftNonEmpty(draft: RotateFollowDraftInput | undefined): boolean {
  if (draft === undefined) return false;
  return (
    draft.text.length > 0 ||
    draft.chips.length > 0 ||
    draft.refs.length > 0 ||
    draft.sessionRefs.length > 0 ||
    draft.quote !== undefined ||
    draft.model !== undefined
  );
}

/**
 * D4 状态机：`idle → countdown{candidate, deadline, manual} →（switch/dismiss 回 idle）`。
 *
 * 按 (agent_id, epoch) 的 pending overlay，**不是会话状态第二副本**：路由/store/草稿
 * 各归其主。manual = 候选时刻 composer 非空（守卫③）：无倒计时自动动作，条常驻直到
 * 用户显式 [切换]/[取消]；非 manual 到点重核守卫②③，不满足静默收条不拽人。
 */
export type RotateFollowState =
  | { phase: 'idle' }
  | {
      phase: 'countdown';
      candidate: RotateFollowCandidate;
      deadline: number;
      manual: boolean;
      secondsLeft: number;
    };

export const ROTATE_FOLLOW_IDLE: RotateFollowState = { phase: 'idle' };

/** 到点/收条出口动作（React 壳执行；纯函数只声明）。 */
export type RotateFollowEffect = 'none' | 'switch' | 'dismiss';

export interface RotateFollowTickInput {
  now: number;
  /** 守卫②重核：此刻仍在 chat 且正在看旧会话。 */
  viewingOldSession: boolean;
  /** 守卫③重核：此刻旧会话 composer 草稿非空。 */
  composerNonEmpty: boolean;
}

/** 候选到达：起倒计时（manual 由候选时刻的守卫③定形）。新候选替换旧 overlay（单条单定时器）。 */
export function rotateFollowStart(
  candidate: RotateFollowCandidate,
  now: number,
  composerNonEmpty: boolean,
): RotateFollowState {
  return {
    phase: 'countdown',
    candidate,
    deadline: now + ROTATE_FOLLOW_COUNTDOWN_MS,
    manual: composerNonEmpty,
    secondsLeft: Math.ceil(ROTATE_FOLLOW_COUNTDOWN_MS / 1000),
  };
}

/**
 * 1s tick（仅非 manual countdown 存活）：更新秒数；到点重核守卫②③ ——
 * 任一不满足 ⇒ 静默收条（dismiss，不切换）；都满足 ⇒ switch（React 壳 navigate）。
 * manual 形态没有到点动作（调用方不起定时器）。
 */
export function rotateFollowTick(
  state: RotateFollowState,
  input: RotateFollowTickInput,
): { state: RotateFollowState; effect: RotateFollowEffect } {
  if (state.phase !== 'countdown' || state.manual) return { state, effect: 'none' };
  if (input.now < state.deadline) {
    const secondsLeft = Math.max(1, Math.ceil((state.deadline - input.now) / 1000));
    if (secondsLeft === state.secondsLeft) return { state, effect: 'none' };
    return { state: { ...state, secondsLeft }, effect: 'none' };
  }
  if (!input.viewingOldSession || input.composerNonEmpty) {
    return { state: ROTATE_FOLLOW_IDLE, effect: 'dismiss' };
  }
  return { state: ROTATE_FOLLOW_IDLE, effect: 'switch' };
}

/** [立即切换] / [切换]：用户显式动作，即刻收条并声明 switch（不再核守卫 —— 显式点击即意图）。 */
export function rotateFollowSwitch(state: RotateFollowState): {
  state: RotateFollowState;
  effect: RotateFollowEffect;
} {
  if (state.phase !== 'countdown') return { state, effect: 'none' };
  return { state: ROTATE_FOLLOW_IDLE, effect: 'switch' };
}

/** [取消] / 关闭条：收条回 idle。epoch 已在候选时刻记账 ⇒ 同 epoch 不再弹（含重连回放）。 */
export function rotateFollowCancel(state: RotateFollowState): RotateFollowState {
  return state.phase === 'countdown' ? ROTATE_FOLLOW_IDLE : state;
}
