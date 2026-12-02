/**
 * gateway 生命周期 overlay 状态机（q-restart-notice-design §3）—— 纯逻辑，零 DOM /
 * 零 React / 零依赖，bun -e inline 断言可直接 import 驱动生产代码（link-status 同款路径）。
 *
 * 定位：`ConnectionState` 是传输层事实（不动）；本模块是**意图层** overlay ——
 * gateway 受理 stop/restart 时经事件流广播 `gateway.stop` / `gateway.restart` /
 * `gateway.error`，这里消费它，喂 `shellNoticeItems` 在通知有效期内压掉
 * 「重连中 / 无法连接」两类网络提示。鉴权类结论永远优先（合成规则在 shellNoticeItems）。
 *
 * 状态机不排定时器（与 link-status.ts 同口径）：时间从 `now()` 注入，唤醒时刻由
 * 调用方按 `noticeAt()` 排（use-lifecycle-status 负责 React 定时器）。
 *
 * 诚实边界（D5）：error 只有两条来源 —— 服务端 `gateway.error`（存活进程发射，
 * detail = 服务端报错原文）与前端 watchdog（重启超预算仍无 hello ⇒ detail =
 * {@link LIFECYCLE_UNCONFIRMED}，文案「未收到恢复确认」，不伪造服务端报错）。
 * 正常停止不是错误：stopping 超确认预算转 `confirmedStopped`（「已停止」neutral），
 * 不转 error。
 */

/** overlay 相位（与传输层 ConnectionState 正交）。 */
export type LifecyclePhase = 'none' | 'restarting' | 'stopping' | 'error';

export interface LifecycleSnapshot {
  phase: LifecyclePhase;
  kind: 'stop' | 'restart' | null;
  /** 服务端原文（i18n 缺省时的兜底展示）。 */
  summary: string | null;
  /** error 详情 / details 首行；watchdog 降级时为 {@link LIFECYCLE_UNCONFIRMED}。 */
  detail: string | null;
  nodeId: string | null;
  startedAt: number | null;
  /** stopping 且确认对端已死（watchdog）⇒ 文案转「已停止」。 */
  confirmedStopped: boolean;
  /**
   * 服务端 notice 的 phase 原文（accepted/draining/blocked/exiting/scheduled/aborted；
   * error 档为失败步骤名）。additive 实现字段：§2.3 的 scheduled 文案（「已预约重启」）
   * 需要区分 restart 的预约相位，冻结六字段不承载它；缺省 null = 未知/legacy。
   */
  serverPhase?: string | null;
}

/** watchdog 降级标记（§3.2「error{detail: unconfirmed}」）：不是服务端报错，是「不知道」。 */
export const LIFECYCLE_UNCONFIRMED = 'unconfirmed';

/** 重启确认预算（用户裁④=5min：drain 120s + 编排等待 120s + 启动恢复裕量）。 */
export const LIFECYCLE_RESTART_BUDGET_MS = 300_000;
/** 停止确认预算（用户裁④=60s：正常退出链 <1-2s + 病态 ~20s 足够覆盖）。 */
export const LIFECYCLE_STOP_CONFIRM_MS = 60_000;
/** 刷新恢复 TTL（对齐 SELF_RESTART_HANDOFF_TTL_MS；「过期即陈旧，不永等」）。 */
export const LIFECYCLE_PERSIST_TTL_MS = 600_000;
/** sessionStorage 版本化键（ask-cursor-store 同口径）。 */
export const LIFECYCLE_STORAGE_KEY = 'vessel.gatewayLifecycle.v1';

export const LIFECYCLE_NONE: LifecycleSnapshot = {
  phase: 'none',
  kind: null,
  summary: null,
  detail: null,
  nodeId: null,
  startedAt: null,
  confirmedStopped: false,
  serverPhase: null,
};

/** 事件 data 的宽松解析结果（GatewayLifecycleNotice 的前端投影；半成品防御）。 */
export interface LifecycleNotice {
  kind: 'stop' | 'restart' | 'error';
  summary: string | null;
  detail: string | null;
  nodeId: string | null;
  startedAt: number | null;
  serverPhase: string | null;
}

function trimmedString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/** 事件名 → kind（三事件共用一份形状；kind 与事件名冗余，供存储/解析单形）。 */
const KIND_BY_EVENT_TYPE: Record<string, LifecycleNotice['kind']> = {
  'gateway.stop': 'stop',
  'gateway.restart': 'restart',
  'gateway.error': 'error',
};

/**
 * 宽松解析事件 data（§2.1 形状）：kind 缺省按事件名推导；summary/details 超限不拒收
 * （服务端 normalizeNotice 已裁剪，这里只防半成品）；error 详情取 `error` 字段，
 * 其余取 details 首行。非法输入返回 null（不激活 overlay —— 只由服务端事件激活，不推断）。
 */
export function parseLifecycleNotice(type: string, data: unknown): LifecycleNotice | null {
  const kind = KIND_BY_EVENT_TYPE[type] ?? null;
  if (kind === null || data === null || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;
  const details = Array.isArray(record.details)
    ? record.details.filter((line): line is string => typeof line === 'string')
    : [];
  const startedAt =
    typeof record.started_at === 'number' && Number.isFinite(record.started_at)
      ? record.started_at
      : null;
  return {
    kind,
    summary: trimmedString(record.summary),
    detail:
      kind === 'error'
        ? (trimmedString(record.error) ?? details[0] ?? null)
        : (details[0] ?? null),
    nodeId: trimmedString(record.node_id),
    startedAt,
    serverPhase: trimmedString(record.phase),
  };
}

/**
 * node 过滤（§3.2）：只认 `node_id === 当前连接 node` 的事件；legacy 发射不带
 * node_id ⇒ 按「当前唯一连接」宽松进。当前 node 未知（null）时同样宽松进
 * （一条 WS 只连一个 node，事件能到达即属本连接）。
 */
export function lifecycleNodeMatches(
  noticeNodeId: string | null,
  currentNodeId: string | null,
): boolean {
  if (noticeNodeId === null || currentNodeId === null) return true;
  return noticeNodeId === currentNodeId;
}

export interface LifecycleStatusMachine {
  snapshot(): LifecycleSnapshot;
  /**
   * 喂一帧生命周期事件（type = gateway.stop/restart/error）。node 不匹配 / 非法
   * 载荷 ⇒ 原样返回。进度帧（同 kind）刷新 summary/details，不重置 startedAt。
   */
  onNotice(type: string, data: unknown, currentNodeId: string | null): LifecycleSnapshot;
  /** 连接级 hello（真正连上/重连成功）⇒ none。 */
  onHello(): LifecycleSnapshot;
  /** 切换 node / 显式断开 ⇒ none。 */
  reset(): LifecycleSnapshot;
  /** error chip 用户 dismiss ⇒ none（关后网络类提示恢复既有口径）。 */
  dismiss(): LifecycleSnapshot;
  /** 在 `noticeAt()` 之后唤醒：watchdog 到点收口（§3.5）。 */
  onWake(): LifecycleSnapshot;
  /** 下一次需要唤醒的时刻（ms epoch）；不需要就 null。 */
  noticeAt(): number | null;
  /** 刷新恢复（§3.4）：只在 none 态接受；TTL / node origin 校验在 parse 层。 */
  restore(snapshot: LifecycleSnapshot): LifecycleSnapshot;
}

export interface LifecycleStatusOptions {
  now?: () => number;
  restartBudgetMs?: number;
  stopConfirmMs?: number;
}

export function createLifecycleStatusMachine(
  options: LifecycleStatusOptions = {},
): LifecycleStatusMachine {
  const now = options.now ?? (() => Date.now());
  const restartBudgetMs = options.restartBudgetMs ?? LIFECYCLE_RESTART_BUDGET_MS;
  const stopConfirmMs = options.stopConfirmMs ?? LIFECYCLE_STOP_CONFIRM_MS;

  let current: LifecycleSnapshot = LIFECYCLE_NONE;

  const commit = (next: LifecycleSnapshot): LifecycleSnapshot => {
    // 快照引用稳定（link-status 同口径）：内容没变返回同一对象，React 侧不白重渲染。
    if (
      next.phase === current.phase &&
      next.kind === current.kind &&
      next.summary === current.summary &&
      next.detail === current.detail &&
      next.nodeId === current.nodeId &&
      next.startedAt === current.startedAt &&
      next.confirmedStopped === current.confirmedStopped &&
      next.serverPhase === current.serverPhase
    ) {
      return current;
    }
    current = next;
    return current;
  };

  return {
    snapshot: () => current,

    onNotice(type, data, currentNodeId) {
      const notice = parseLifecycleNotice(type, data);
      if (notice === null) return current;
      if (!lifecycleNodeMatches(notice.nodeId, currentNodeId)) return current;

      if (notice.kind === 'error') {
        // 服务端 error（存活进程发射）：立即转 error，detail = 服务端原文（不翻译）。
        return commit({
          phase: 'error',
          kind: current.kind ?? 'stop',
          summary: notice.summary ?? current.summary,
          detail: notice.detail,
          nodeId: notice.nodeId ?? current.nodeId,
          startedAt: current.startedAt ?? notice.startedAt ?? now(),
          confirmedStopped: false,
          serverPhase: notice.serverPhase,
        });
      }

      const phase: LifecyclePhase = notice.kind === 'stop' ? 'stopping' : 'restarting';
      const sameKind =
        current.phase !== 'none' && current.phase !== 'error' && current.kind === notice.kind;
      if (sameKind) {
        // 同 kind 进度帧（phase 更新）：刷新 summary/details/serverPhase，不重置 startedAt。
        return commit({
          ...current,
          summary: notice.summary ?? current.summary,
          detail: notice.detail ?? current.detail,
          nodeId: notice.nodeId ?? current.nodeId,
          serverPhase: notice.serverPhase ?? current.serverPhase,
        });
      }
      // none / error / 异 kind ⇒ 新生命周期（startedAt 以服务端受理时刻为锚）。
      return commit({
        phase,
        kind: notice.kind,
        summary: notice.summary,
        detail: notice.detail,
        nodeId: notice.nodeId,
        startedAt: notice.startedAt ?? now(),
        confirmedStopped: false,
        serverPhase: notice.serverPhase,
      });
    },

    onHello() {
      return commit(LIFECYCLE_NONE);
    },

    reset() {
      return commit(LIFECYCLE_NONE);
    },

    dismiss() {
      // 只有 error 可 dismiss（用户裁⑥；「已停止」常驻带重试，直到 hello 或切 node）。
      if (current.phase !== 'error') return current;
      return commit(LIFECYCLE_NONE);
    },

    onWake() {
      if (current.startedAt === null) return current;
      const elapsed = now() - current.startedAt;
      if (current.phase === 'restarting' && elapsed >= restartBudgetMs) {
        // 重启超预算仍无 hello：新进程可能起不来 —— 没有发射主体，如实说「不知道」。
        return commit({
          ...current,
          phase: 'error',
          detail: LIFECYCLE_UNCONFIRMED,
          confirmedStopped: false,
        });
      }
      if (current.phase === 'stopping' && !current.confirmedStopped && elapsed >= stopConfirmMs) {
        // 正常停止后不会回来 ⇒ 无 hello 是预期；转「已停止」neutral，不转 error。
        return commit({ ...current, confirmedStopped: true });
      }
      return current;
    },

    noticeAt() {
      if (current.startedAt === null) return null;
      if (current.phase === 'restarting') return current.startedAt + restartBudgetMs;
      if (current.phase === 'stopping' && !current.confirmedStopped) {
        return current.startedAt + stopConfirmMs;
      }
      return null;
    },

    restore(snapshot) {
      if (current.phase !== 'none') return current;
      if (snapshot.phase === 'none') return current;
      return commit({ ...snapshot, confirmedStopped: false });
    },
  };
}

// ── 持久化 codec（§3.4；纯函数，storage I/O 在 use-lifecycle-status）─────────────

/** 落盘形状（冻结口径）：按 node origin 隔离 + savedAt TTL。 */
export interface PersistedLifecycle {
  nodeId: string | null;
  nodeUrl: string;
  kind: 'stop' | 'restart';
  phase: 'restarting' | 'stopping' | 'error';
  summary: string | null;
  detail: string | null;
  startedAt: number;
  savedAt: number;
}

/** 序列化（none 不落盘，调用方 removeItem）；error 的 kind 兜底 stop（单形存储）。 */
export function serializeLifecycle(
  snapshot: LifecycleSnapshot,
  nodeUrl: string,
  savedAt: number,
): string | null {
  if (snapshot.phase === 'none' || snapshot.startedAt === null) return null;
  const persisted: PersistedLifecycle = {
    nodeId: snapshot.nodeId,
    nodeUrl,
    kind: snapshot.kind ?? 'stop',
    phase: snapshot.phase,
    summary: snapshot.summary,
    detail: snapshot.detail,
    startedAt: snapshot.startedAt,
    savedAt,
  };
  return JSON.stringify(persisted);
}

/**
 * 宽松解析 + TTL + node origin 校验（ask-cursor-store / handoff 同口径）：
 * 坏值 / 过期（savedAt 起 10min）/ nodeUrl 或 nodeId 与当前连接目标不符 ⇒ null 丢弃。
 * TTL 只约束「刷新恢复」，不约束活着的页面（活页面里 watchdog 自己收口）。
 */
export function parsePersistedLifecycle(
  raw: string | null,
  current: { nodeUrl: string; nodeId: string | null },
  now: number,
): LifecycleSnapshot | null {
  if (raw === null || raw === '') return null;
  let record: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object') return null;
    record = parsed as Record<string, unknown>;
  } catch {
    // benign: 坏值当没有（隐私模式 / 半截写入），等价刷新前无生命周期。
    return null;
  }
  const { nodeUrl, nodeId, kind, phase, summary, detail, startedAt, savedAt } = record;
  if (typeof nodeUrl !== 'string' || nodeUrl !== current.nodeUrl) return null;
  if (typeof savedAt !== 'number' || !Number.isFinite(savedAt)) return null;
  if (now - savedAt > LIFECYCLE_PERSIST_TTL_MS || now < savedAt) return null;
  if (typeof startedAt !== 'number' || !Number.isFinite(startedAt)) return null;
  if (phase !== 'restarting' && phase !== 'stopping' && phase !== 'error') return null;
  if (kind !== 'stop' && kind !== 'restart') return null;
  const persistedNodeId = typeof nodeId === 'string' && nodeId !== '' ? nodeId : null;
  // node origin 隔离：双方都知道 nodeId 时必须一致；legacy（任一侧 null）宽松进。
  if (persistedNodeId !== null && current.nodeId !== null && persistedNodeId !== current.nodeId) {
    return null;
  }
  return {
    phase,
    kind,
    summary: trimmedString(summary),
    detail: trimmedString(detail),
    nodeId: persistedNodeId,
    startedAt,
    confirmedStopped: false,
    serverPhase: null,
  };
}