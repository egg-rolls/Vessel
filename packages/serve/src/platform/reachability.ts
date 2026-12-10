/**
 * R-26 / q-node-fault-domain — node 可达性迁移 **live 事件**（serve 半段，additive）。
 *
 * 本模块只做三件事，且都是纯逻辑（可单测）：事件形状、`fleet.state` 映射、
 * 边沿触发状态机。真正的发射点接线在 `proxy.ts`（平台代理探活径）。
 *
 * ## 事件形状（frontend-ux-lead 定稿，**勿自裁**）
 *
 * 类型名：`node.reachability_changed`。载荷：
 * ```
 * {
 *   node_id:   string                       // 必选
 *   node_name?: string
 *   reachable: boolean
 *   reason:    'unreachable' | 'timeout' | 'recovered'
 *   since:     number                       // 本次迁移时刻（= 当前可达态起点，ms epoch）
 *   last_error?: string                     // 失败迁移时的探活错误摘要
 * }
 * ```
 *
 * **live-only**：不进会话 timeline / 不持久化 / 重连不重放 / 不参与任何 seq 记账。
 * 前端 `NodeReachabilityStore`（V-18/F3 独立小仓范式）用 `types:['node.reachability_changed']`
 * 的 types-only 订阅（**不带** `after_timeline_seq`）单独吃本事件，绝不推进 chat timeline 的
 * EventStore（否则 I5 单游标判缺口 ⇒ 整条 transcript 变空，F3 已踩过）。
 *
 * ## reachable ⇔ fleet.state 映射（frontend ADR **D3** 定稿，钉死·单源在此）
 *
 * | fleet.state                     | reachable        | 故障提示     |
 * | ------------------------------- | ---------------- | ------------ |
 * | `down` / `stale`                | `false`          | 出           |
 * | `running` / `degraded`          | `true`           | 撤下         |
 * | `starting`/`absent`/`unknown`/`foreign-host` | —   | **不出**（node 区直接展示 state） |
 *
 * 8 值枚举口径必须与 `gateway/methods/fleet.ts` 的 `FLEET_STATE_ENUM` 逐字一致
 * （本模块不 import 它，避免 platform→gateway 反向依赖；见 {@link FLEET_STATES}）。
 * 唯一映射实现是 {@link fleetStateToReachability}——前端**不得**手写副本（单源）。
 *
 * ### 发射点（探测面）与映射（展示面）为什么分两层
 *
 * 发射点 = 平台代理 `/health*` 探活（{@link ./proxy.ts} 的 `isHealthProbePath` 分支）：
 * 它只观测「能不能连上 node」这一个**连通性事实**，发 `reachable:false/true`，**不知道**
 * `fleet.state`（fleet 派生在 node gateway 进程，与平台代理不同进程）。
 * `starting`（进程起了、端口还没 bind）会让探活连不上 ⇒ 若发射器不加区别就会冒一条
 * `reachable:false`。**因此「四个非故障态不出故障提示」的保证在消费侧**：前端拿
 * `platform.fleet.list` 快照的 state，用 {@link fleetStateToReachability} 过滤——只要 state
 * 是 starting/absent/unknown/foreign-host，即便收到 `reachable:false` 也不渲染故障提示
 * （node 区直接展示 state）。本模块把这条映射收敛成**单源**，serve 与前端共用同一口径。
 *
 * ## 对账权威 = `platform.fleet.list`（重连/刷新快照覆盖事件态）
 *
 * 事件只是**加速提示**；快照是**权威**。重连漏事件、或事件与快照短暂不一致时，前端以
 * `fleet.list` 读到的 state 收敛（D2 对账语义）。因此事件源失联不会让 UI 卡在错态。
 *
 * ## 分歧窗（两节奏实测；勿留无界分歧）
 *
 * - **事件源**（平台代理探活）：探活由客户端驱动——前端 `NodeProvider` 的
 *   `NODE_HEALTH_POLL_MS = 60_000`（兜底轮询）＋ event-driven 失效重拉（`run.*` ·
 *   `agent.queue.*` · `session.*` 命中即重拉，`createHealthReloadCoalescer` 合并，最小间隔 1s）。单次探活
 *   **快失败超时** `probeTimeoutMs = 1500ms`（不是探活间隔！`proxy-config.ts` 的
 *   `HEALTH_PROBE_TIMEOUT_MS`）。故一次「断/恢复」从物理发生到事件发出，最坏 =
 *   一次轮询等待 + 1.5s，**空闲态上界 ≈ 60s + 1.5s ≈ 61.5s**；活跃态因 event-driven 重拉远短于此。
 * - **快照源**（`platform.fleet.list`）：**读时派生**——`fleetInventory` 每次被调用时走
 *   `collectGatewayState`（pid 存活 + started_at + bootTime 状态机，只读本地文件 + 本机 pid
 *   探测），**没有周期滞后**；`last_heartbeat` 只是 watchdog 节流 ≥10s 触碰的**提示**，
 *   判活权威永远是 pid 探测（见 `cli/commands/fleet/fleet-inventory.ts` 头注）。
 *   ⇒ 任一次 `fleet.list` 读取都**立即**给出真实态。
 *
 * **有界结论**：event 落后 snapshot 的上界 = 探活节奏（空闲 ≈ 61.5s）；但 snapshot 读时派生、
 * 无周期性滞后，**任一刷新即收敛**，故分歧有界且由对账权威封顶，**不存在无界分歧**。
 * 前端以 snapshot 为权威 → 事件滞后只影响「提示撤下的快慢」，不会造成错误中间态或闪烁
 * （snapshot 先到就按 snapshot，event 后到只是确认同态）。
 *
 * @module @vessel-agent/serve/platform/reachability
 */

/** 迁移原因。`recovered` 只在 `reachable:true` 时出现。 */
export type NodeReachabilityReason = 'unreachable' | 'timeout' | 'recovered';

/** `node.reachability_changed` 的载荷（= 线上事件的 `data`）。 */
export interface NodeReachabilityEvent {
  node_id: string;
  node_name?: string;
  reachable: boolean;
  reason: NodeReachabilityReason;
  /** 本次迁移时刻（ms epoch）；= 当前可达态的起点。 */
  since: number;
  /** 失败迁移时的探活错误摘要（`unreachable` / `timeout` 时可带）。 */
  last_error?: string;
}

/** 一次探活观测结果（连通性事实，不含 fleet.state）。 */
export type ReachabilityProbe = 'ok' | 'unreachable' | 'timeout';

/**
 * `platform.fleet.list` 的 8 值 state 枚举（与 `gateway/methods/fleet.ts#FLEET_STATE_ENUM`
 * 逐字一致；此处独立声明，避免 platform→gateway 反向依赖）。
 */
export type FleetReachabilityState =
  | 'absent'
  | 'starting'
  | 'running'
  | 'degraded'
  | 'stale'
  | 'unknown'
  | 'foreign-host'
  | 'down';

/** 8 值枚举的运行时副本（穷举测试用；口径必须与 fleet.ts 同步）。 */
export const FLEET_STATES: readonly FleetReachabilityState[] = [
  'absent',
  'starting',
  'running',
  'degraded',
  'stale',
  'unknown',
  'foreign-host',
  'down',
];

/**
 * `fleet.state` → 可达性映射（**单源**·frontend ADR D3 定稿）。
 *
 * - `down`/`stale` → `false`（故障，出提示）
 * - `running`/`degraded` → `true`（健康，撤提示）
 * - `starting`/`absent`/`unknown`/`foreign-host` → `undefined`（**不发故障事件**，直接展示 state）
 *
 * 消费侧（前端）用它把「连通性事件」与「fleet 派生态」对齐；未命中返回 `undefined` 即
 * 「不据此态给故障提示」。
 */
export function fleetStateToReachability(state: FleetReachabilityState): boolean | undefined {
  switch (state) {
    case 'down':
    case 'stale':
      return false;
    case 'running':
    case 'degraded':
      return true;
    case 'starting':
    case 'absent':
    case 'unknown':
    case 'foreign-host':
      return undefined;
  }
}

/** 前一次已观测到的可达态（无 = 尚未建立基线）。 */
interface ReachabilityRecord {
  reachable: boolean;
  since: number;
}

/**
 * 边沿触发可达性状态机（每 node 一份内部状态）。
 *
 * 语义（**edge-triggered·非每请求**）：
 * - **首次观测建立基线，静默**——避免「节点一上来还没 bind 端口」被当成故障冒一条
 *   `reachable:false`（`starting` 噪声）；也让「从未被代理观测过的 absent 节点」零事件。
 * - **之后只在可达态翻转时**产生一条事件：同态重复探活**不重发**（负控④）。
 * - 恢复（false→true）**必发** `reachable:true` `reason:'recovered'`（前端 layer3 提示靠它自动撤下）。
 * - 时钟注入（`now`）便于测试与与代理共用同一时钟。
 */
export class NodeReachabilityTracker {
  private readonly states = new Map<string, ReachabilityRecord>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /**
   * 记录一次探活观测，返回本次迁移应发的事件（无迁移 = `undefined`）。
   *
   * @param input.node_id  node id（键控）
   * @param input.node_name 显示名（可选，随事件带出）
   * @param input.probe 探活结果
   * @param input.last_error 失败时的错误摘要（可选）
   */
  observe(input: {
    node_id: string;
    node_name?: string;
    probe: ReachabilityProbe;
    last_error?: string;
  }): NodeReachabilityEvent | undefined {
    const reachable = input.probe === 'ok';
    const now = this.now();
    const prev = this.states.get(input.node_id);

    if (prev === undefined) {
      // 首次观测 = 建立基线，不发事件（见类注释：避 starting 首探误报 / absent 零事件）。
      this.states.set(input.node_id, { reachable, since: now });
      return undefined;
    }

    if (prev.reachable === reachable) {
      // 同态不重发（edge-triggered 负控④）。
      return undefined;
    }

    // 态翻转：刷新起点，产生一条迁移事件。
    this.states.set(input.node_id, { reachable, since: now });
    return reachable
      ? {
          node_id: input.node_id,
          ...(input.node_name !== undefined ? { node_name: input.node_name } : {}),
          reachable: true,
          reason: 'recovered',
          since: now,
        }
      : {
          node_id: input.node_id,
          ...(input.node_name !== undefined ? { node_name: input.node_name } : {}),
          reachable: false,
          reason: input.probe === 'timeout' ? 'timeout' : 'unreachable',
          since: now,
          ...(input.last_error !== undefined ? { last_error: input.last_error } : {}),
        };
  }

  /**
   * 对账钩子（**预留**，D2 对账语义的 serve 侧出口）：用快照派生态重置某 node 的内部态。
   *
   * 快照（`fleet.list`）是权威——若它已判定该 node 的可达态，使内部态与之一致，
   * 可避免「上一轮 event 假态」在下一轮探活里被误判成迁移。当前发射器不调用它
   * （代理不持有 fleet 派生）；接口先钉，供后续把 fleet 读时派生接进同一状态机时复用。
   *
   * @returns `true` = 态被封为权威基线（**不发**事件，快照本身已是 UI 真相源）。
   */
  reconcile(node_id: string, reachable: boolean, at: number = this.now()): boolean {
    const prev = this.states.get(node_id);
    if (prev !== undefined && prev.reachable === reachable) return false;
    this.states.set(node_id, { reachable, since: at });
    return true;
  }

  /** 当前内部态（测试/诊断用；不暴露到线上）。 */
  snapshot(node_id: string): { reachable: boolean; since: number } | undefined {
    const rec = this.states.get(node_id);
    return rec === undefined ? undefined : { reachable: rec.reachable, since: rec.since };
  }
}
