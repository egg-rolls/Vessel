/**
 * node 健康订阅 watcher（q-health-subscription：doc-subscription 订阅源泛化的宿主侧）。
 *
 * 分工（与插件侧 health.ts 读端配对）：
 * - **插件**（doc-subscription）拥有订阅语义：subscribe 工具 add/remove/list/inspect、
 *   per-session 游标（notified_rev）、BeforeLlm 变化通知（vessel:notice，scope health）。
 * - **本 watcher** 拥有宿主知识：node 在哪里（nodes.json 注册表 / node 配置端口 /
 *   活进程 gateway.pid 记录）、远程联邦凭据（federation.peers 的 token_env / token_secret）。
 *   周期探测**被订阅的** node，把快照原子写到 `<stateDir>/health/<target>.json`；
 *   插件在 run 边界读快照、比签名、发通知（与文件订阅同一投递路径）。
 *
 * 为什么不是事件驱动：gateway.proxy.node_unreachable 是**日志事件**（代理转发失败时
 * 才打，不是周期探活），不进 agent 事件流；平台 registry 的 probeHealth 是按需探测
 * （list/get 调用时），没有周期节拍可订阅。联邦侧同理没有现成 health 事件面。
 * 因此驱动 = **需求驱动的周期探测**：每 tick 先扫订阅状态文件，没有 health 订阅 ⇒
 * 零探测开销（unused 时不产生任何网络请求）；有订阅 ⇒ 只探被订阅的目标。
 *
 * 探测阶梯（本机 node）：
 * 1. GET /v1/health（匿名，短超时）→ node_id / name / pid / started_at（重启检测主键）；
 * 2. 失败且目标 node 配置有 token ⇒ Bearer 重试 /v1/health；
 * 3. 仍失败 ⇒ GET /health（始终开放）→ 只判可达性（role=platform 不算 node）。
 * 分路契约 = **形状优先 + 本地 miss peer 回落**：含 '@' ⇒ 联邦地址；bare node_id 先走
 * 本机阶梯，仅当本地知识域 miss（error=node_not_found）且该 id 是已解析 federation peer
 * 时回落联邦探测（bare id 可产 via:'federation'，仅诊断不进签名）——cross-fleet node 的
 * bare 订阅不再被误判 down；真死 local node（无码 false）与未知 id 不触发回落。
 * 联邦地址（<principal>@<node_id>:<team_id>）：peer 凭据可得 ⇒ 尝试 health.get RPC（+
 * capabilities.list 取 version）；否则匿名 /health 只判可达性。网络失败 ⇒ reachable=false。
 * 诚实声明：配对共享 secret 只在 federation 入站路径有效（独立 peer bearer），不是
 * node RPC token —— 此时 RPC 401 落回匿名可达性探测，远程订阅只有 reachable 翻转信号；
 * version / started_at（重启）需要 peer 凭据本身是 node 级 token（token_env 配 node token）。
 *
 * retry + 二次确认契约（D1/D2，q-fed-health-retry）：瞬态失败（网络/超时类，非
 * peer_not_found/node_not_found/peer_url_missing 知识域 miss）不立即 declare down——
 * tick 内等 2s 原路 retry 一次（成功即消解零通知）；retry 仍失败进 suspect（快照保持
 * 上次成功事实 + pending_down 诊断标记，签名不翻零通知）；下一既有 tick（20s 节拍，
 * 零新定时器）二次确认仍失败才写 reachable:false（down 通知语义不变，确认后仍报）。
 * 知识域 miss 保持立即 down；恢复仍是单次成功即 up。G1 仪表：probe_retry /
 * down_confirmed 结构化 log（target/dur_ms/error），误报窗可回溯。
 *
 * secrets live 契约（B1，q-fed-watch-secrets-live）：options.secrets 是装配层持有的
 * 单一可变容器（{current} ref），不是装配期值快照——cli 热应用 fresh
 * loadFederationPeerSecrets 后**原子替换** ref.current（勿清空重填，中间态空 map
 * 会被探测读到）；本 watcher 两条探测路径每 tick re-resolve 读同一 ref ⇒ 热应用
 * 新增/轮换的 tokenSecret peer 下一拍即拾新，免冷重启（getConfig 与 secrets 两输入
 * 全 live；15.5：inbound/send port/watcher 三面同一份 secrets 真相单源）。
 *
 * stateDir fleet 隔离契约（A1，q-sub-statedir-fleet-collision）：快照落 `<stateDir>/health/`，
 * stateDir 缺省 = `<dataDir>/subscriptions`（fleet-aware，单源 resolveDefaultStateDir）。
 * **多写者碰撞警示**：旧缺省 homedir 域（~/.vessel/subscriptions）fleet-blind——同用户
 * production + canary 双 watcher 共写同一快照文件，last-writer-wins；canary 视目标为自身
 * node 恒 peer_not_found + 相位落后 ⇒ ~85% 采样见 false（「稳定 false + 瞬时 true」是双写
 * 采样错觉非状态翻转）。dataDir 域缺省使目录归属天然 fleet 隔离，每舰队独写己目录，碰撞
 * 根因消除（不需写者命名空间 / 归属过滤 / 写者锁，宪法 10；A2 否决）。scanHealthTargets
 * 仍无 node/session 归属过滤——隔离由目录归属保证，非过滤（勿增实体）。显式 state_dir
 * 配置优先（A0 canary override 保留）；存量订阅一次性迁移见 migrateDocSubscriptionStateDir。
 *
 * 快照 checked_at 每 tick 刷新，但**不进插件的变化签名**（签名 = reachable/version/
 * started_at/node_id），不会造成每 run 误报。
 *
 * @module vessel/node-health-watch
 */

import { readdir, readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { parseDocSubscriptionConfig } from '@vessel-agent/doc-subscription';
import {
  DATA_DIR_CLI_MARKER_ENV,
  loadConfig,
  type VesselConfig,
} from '../../packages/config/src/index';
import {
  atomicWrite,
  type Logger,
  QuantileBuckets,
  type QuantileSummary,
  withDeadline,
} from '../../packages/core/src/index';
import { resolveDataDir } from '../data/data-paths';
import { resolveAgentCwd } from '../data/path-resolution';
import { resolveFederationOptions } from '../federation/federation-config';
import { nodeListenFromConfig, preferLiveNodeListen } from '../gateway/node-listen';
import {
  loadNodeRegistry,
  type NodeRegistryEntry,
  synthesizeImplicitNode,
} from '../gateway/node-registry';
import { buildPluginConfigMap, declarativePluginEntries } from '../plugin/plugin-config';
import { createHttpRpcClient } from '../rpc/http-client';

/** 缺省探测节拍：只在有 health 订阅时才产生探测（需求驱动）。 */
export const DEFAULT_HEALTH_WATCH_INTERVAL_MS = 20_000;
/** 单次探测上限（与平台 registry 的 ≤1s 探活同族；略宽给 RPC 两跳）。 */
export const DEFAULT_HEALTH_PROBE_TIMEOUT_MS = 1_500;
/** 单 tick 最多探测的目标数（防异常状态文件刷爆探测）。 */
const MAX_TARGETS_PER_TICK = 64;
/**
 * D1（q-fed-health-retry）：首失败 → 短间隔 retry 一次的等待。2s 覆盖实测典型瞬态
 * 调度抖动（tick 耗时 p-max 2.46s @3 run 负载）；远端健康态 /health sub-ms ⇒ retry
 * 成功几乎零成本；watchdog probeIntervalMs=2s 同族先例（风险面不同：通知-only 无杀）。
 */
const HEALTH_PROBE_RETRY_DELAY_MS = 2_000;
/**
 * D2：连续失败 tick 阈值——首失败 tick retry 仍失败只进 suspect（签名不翻零通知），
 * 下一既有 tick（20s 节拍，零新定时器）二次确认仍失败才 declare down。三起实证误报
 * 均单 tick 级瞬态，2 tick 闸全过滤；真死 declare 延迟增量 ≈ +20-25s（通知面可接受）。
 */
const HEALTH_FAILURE_THRESHOLD = 2;
/**
 * 知识域 miss（确定性事实，非瞬态）：peer/node 不在配置/注册表 ⇒ 保持立即 down 的
 * 既有语义，不走 retry/确认闸（retry 不会改变知识域事实，白等 2s+探测链）。
 */
const KNOWLEDGE_DOMAIN_ERRORS = new Set(['peer_not_found', 'node_not_found', 'peer_url_missing']);

function isKnowledgeDomainMiss(facts: HealthProbeFacts): boolean {
  return facts.error !== undefined && KNOWLEDGE_DOMAIN_ERRORS.has(facts.error);
}

/** 一次探测的事实（快照去掉 v/target/checked_at 的部分） */
export interface HealthProbeFacts {
  reachable: boolean;
  node_id?: string;
  name?: string;
  version?: string;
  started_at?: number;
  pid?: number;
  via?: 'local' | 'federation';
  error?: string;
  /**
   * D2 suspect 态诊断标记（watcher 确认闸写入，非 probe 产出）：连续失败未达阈值，
   * reachable 保持上次成功值 ⇒ 插件签名（reachable/version/started_at/node_id）不翻、
   * 零通知；读端忽略未知字段，仅供快照 inspect / 误报窗回溯。
   */
  pending_down?: boolean;
}

export interface NodeHealthWatchOptions {
  /** live 配置（热应用后 federation.peers / plugins 配置变化下一 tick 生效）。 */
  getConfig: () => VesselConfig;
  /** 应用数据目录（nodes.json 注册表所在；与 gateway 命令同口径）。 */
  dataDir: string;
  /** 本机 node_id（federation 归一化用）。 */
  nodeId: string;
  /** 环境变量（token_env 解析）；缺省 process.env。 */
  env?: Record<string, string | undefined>;
  /**
   * 联邦 peer SecretStore token 活容器（key `<nodeId>:<teamId>`）。B1：装配层持
   * 单一 {current} ref，热应用原子替换 `.current`；探测每 tick 读当前值（非快照）。
   */
  secrets?: { current: Record<string, string | undefined> };
  logger?: Logger;
  intervalMs?: number;
  probeTimeoutMs?: number;
  /** 验证注入：节拍器。 */
  timers?: {
    set: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
    clear: (handle: ReturnType<typeof setTimeout>) => void;
  };
  /** 验证注入：替代真实探测（返回事实）。 */
  probeTarget?: (target: string) => Promise<HealthProbeFacts>;
}

/**
 * O3：探测聚合（up 率 + 延迟分布）。
 *
 * **分布非 per-target**：只导聚合计数与分位桶，不导 target 维度（target 是高基数键）。
 * 采集点 = 每 target 每 tick 的**最终一次探测尝试**（与 G1 `dur_ms` 同一时点族，
 * 但不含 D1 retry 的 2s 人为等待——那不是探测延迟）。
 */
export interface NodeHealthWatchStats {
  probes_total: number;
  probes_up: number;
  /** `probes_up / probes_total`；`probes_total === 0` 时为 0（消费方按无数据省略）。 */
  up_rate: number;
  latency_ms: QuantileSummary;
}

export interface NodeHealthWatch {
  start(): void;
  stop(): void;
  /** 立即跑一轮（验证 / 诊断用；与节拍 tick 共用防重入闸）。 */
  tick(): Promise<void>;
  /** O3：探测聚合快照（每次返回新对象；零探测 ⇒ `probes_total: 0`）。 */
  stats(): NodeHealthWatchStats;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function optionalNumber(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * doc-subscription 的 stateDir（A1 单源口径契约，q-sub-statedir-fleet-collision）：
 * 走 buildPluginConfigMap——pluginConfigs 的唯一产地（与插件 install / liveConfig getter
 * 同链），data_dir 注入与插件 install **逐字同口径** ⇒ parseDocSubscriptionConfig 的
 * fleet-aware 缺省（<dataDir>/subscriptions）两侧一致。旧原始视图 pluginConfigFor 无
 * data_dir 注入，缺省改 dataDir 域后两侧 dataDir 输入会漂移（watcher 回落 env / install
 * 用装配解析值）；收敛到生效视图消漂移（宪法 15.5：一处解析两处消费，单源缺省解析函数
 * resolveDefaultStateDir）。显式 state_dir 优先不变（A0 canary override 保留）。
 */
function resolveStateDir(config: VesselConfig): string {
  const pluginConfig = buildPluginConfigMap(
    config.plugins,
    declarativePluginEntries(config),
    resolveAgentCwd(config),
    resolveDataDir(config),
    config.envInjection,
  )['doc-subscription'];
  return parseDocSubscriptionConfig(pluginConfig).stateDir;
}

/**
 * 扫订阅状态文件，收集 health 目标（只读；损坏文件跳过）。
 * 状态形状契约 = doc-subscription store.ts（subscriptions.*.source/path）。
 */
async function scanHealthTargets(stateDir: string): Promise<string[]> {
  const sessionsDir = path.join(stateDir, 'sessions');
  let names: string[];
  try {
    names = await readdir(sessionsDir);
  } catch {
    return [];
  }
  const targets = new Set<string>();
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(path.join(sessionsDir, name), 'utf-8'));
    } catch {
      continue;
    }
    if (!isRecord(parsed) || !isRecord(parsed.subscriptions)) continue;
    for (const value of Object.values(parsed.subscriptions)) {
      if (!isRecord(value) || value.source !== 'health') continue;
      const target = optionalString(value, 'path');
      if (target !== undefined) targets.add(target);
      if (targets.size >= MAX_TARGETS_PER_TICK) return [...targets];
    }
  }
  return [...targets];
}

/** 快照文件路径（与插件 health.ts healthSnapshotPath 逐字同口径）。 */
function snapshotPath(stateDir: string, target: string): string {
  return path.join(stateDir, 'health', `${encodeURIComponent(target)}.json`);
}

/** GET JSON（短超时；非 2xx / 非 JSON / 网络失败 ⇒ undefined）。 */
async function fetchJson(
  url: string,
  token: string | undefined,
  timeoutMs: number,
): Promise<Record<string, unknown> | undefined> {
  try {
    // G2（q-fed-health-retry）：body 读纳入同一 deadline——原 response.json() 在
    // withDeadline 之外，响应头到达即清定时器 ⇒ body 读取无界（重负载下拖长 tick）。
    const body: unknown = await withDeadline(timeoutMs, async (signal) => {
      const response = await fetch(url, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
        },
        signal,
      });
      if (!response.ok) return undefined;
      return await response.json();
    });
    return isRecord(body) ? body : undefined;
  } catch {
    return undefined;
  }
}

/** /v1/health 回包 → 事实（node 段自报身份；role=platform 不算 node）。 */
function factsFromV1Health(body: Record<string, unknown>): HealthProbeFacts | undefined {
  if (body.role === 'platform') return undefined;
  const facts: HealthProbeFacts = { reachable: true, via: 'local' };
  const node = isRecord(body.node) ? body.node : undefined;
  if (node !== undefined) {
    const nodeId = optionalString(node, 'node_id');
    if (nodeId !== undefined) facts.node_id = nodeId;
    const name = optionalString(node, 'name');
    if (name !== undefined) facts.name = name;
    const pid = optionalNumber(node, 'pid');
    if (pid !== undefined) facts.pid = pid;
    const startedAt = optionalNumber(node, 'started_at');
    if (startedAt !== undefined) facts.started_at = startedAt;
  }
  if (facts.started_at === undefined) {
    const startedAt = optionalNumber(body, 'started_at');
    if (startedAt !== undefined) facts.started_at = startedAt;
  }
  const version = optionalString(body, 'version');
  if (version !== undefined) facts.version = version;
  return facts;
}

/** health.get RPC 回包 → 事实（与 /v1/health 同形；via 由调用方覆写）。 */
function factsFromHealthGet(result: unknown): HealthProbeFacts | undefined {
  if (!isRecord(result)) return undefined;
  return factsFromV1Health(result);
}

/** 目标 node 配置里的 token（旧单 token > tokenEnv > tokens 表首键；永不打印）。 */
function resolveNodeToken(
  config: VesselConfig,
  env: Record<string, string | undefined>,
): string | undefined {
  const node = config.node;
  if (node === undefined) return undefined;
  if (typeof node.token === 'string' && node.token !== '') return node.token;
  if (typeof node.tokenEnv === 'string' && node.tokenEnv !== '') {
    const value = env[node.tokenEnv];
    if (typeof value === 'string' && value !== '') return value;
  }
  if (isRecord(node.tokens)) {
    for (const key of Object.keys(node.tokens)) {
      if (key !== '') return key;
    }
  }
  return undefined;
}

/** 本机 node 目标探测（注册表 → 监听解析 → /v1/health → /health 阶梯）。 */
async function probeLocalNode(
  target: string,
  options: NodeHealthWatchOptions,
  timeoutMs: number,
): Promise<HealthProbeFacts> {
  const config = options.getConfig();
  const env = options.env ?? process.env;
  let entry: NodeRegistryEntry | undefined;
  const load = await loadNodeRegistry(options.dataDir).catch(() => null); // benign: registry 探针——读不出按无注册。
  if (load !== null && load.kind === 'ready') {
    entry = load.registry.nodes.find((node) => node.node_id === target);
  }
  if (entry === undefined) {
    // 隐式单节点（无 nodes.json）：身份与 G1 同口径。
    const implicit = await synthesizeImplicitNode({ config, dataDir: options.dataDir }).catch(
      () => undefined,
    );
    if (implicit !== undefined && implicit.node_id === target) entry = implicit;
  }
  if (entry === undefined) {
    return { reachable: false, via: 'local', error: 'node_not_found' };
  }

  // 目标 node 的配置（注册表 config_path 优先；读失败回落本机配置，不猜）。
  let nodeConfig = config;
  if (entry.config_path !== undefined) {
    try {
      const loaded = await loadConfig({
        configPath: entry.config_path,
        env: { ...env, VESSEL_DATA_DIR: entry.data_dir, [DATA_DIR_CLI_MARKER_ENV]: '1' },
      });
      nodeConfig = loaded.config;
    } catch {
      // 配置读失败：用本机配置推监听（保守回落，与 localNodeStatusViews 同族）。
    }
  }
  const live = await preferLiveNodeListen(entry.data_dir, nodeListenFromConfig(nodeConfig), {
    nodeId: target,
    tls: nodeConfig.node?.tls !== undefined,
  });
  const baseUrl = live.listen.url;

  // 1. 匿名 /v1/health（回环默认开放）。
  let body = await fetchJson(`${baseUrl}/v1/health`, undefined, timeoutMs);
  // 2. 失败且目标配置有 token ⇒ Bearer 重试（远程监听 / 显式 token 的 node）。
  if (body === undefined) {
    const token = resolveNodeToken(nodeConfig, env);
    if (token !== undefined) {
      body = await fetchJson(`${baseUrl}/v1/health`, token, timeoutMs);
    }
  }
  if (body !== undefined) {
    const facts = factsFromV1Health(body);
    if (facts !== undefined) return facts;
  }
  // 3. /health 始终开放：只判可达性（version/started_at 不可得，签名以 '-' 占位）。
  const basic = await fetchJson(`${baseUrl}/health`, undefined, timeoutMs);
  if (basic !== undefined && basic.role !== 'platform') {
    return { reachable: true, via: 'local' };
  }
  return { reachable: false, via: 'local' };
}

/** 联邦地址目标探测（peer 凭据 → health.get RPC；无凭据 → 匿名 /health 可达性）。 */
async function probeFederationTarget(
  target: string,
  options: NodeHealthWatchOptions,
  timeoutMs: number,
): Promise<HealthProbeFacts> {
  const config = options.getConfig();
  const env = options.env ?? process.env;
  const { options: federation } = resolveFederationOptions({
    ...(config.federation !== undefined ? { federation: config.federation } : {}),
    nodeId: options.nodeId,
    env,
    // B1：读活容器当前值——热应用原子替换后下一 tick re-resolve 即拾新。
    ...(options.secrets !== undefined ? { secrets: options.secrets.current } : {}),
  });
  const at = target.lastIndexOf('@');
  const nodeAndTeam = target.slice(at + 1);
  const colon = nodeAndTeam.indexOf(':');
  const nodeId = colon >= 0 ? nodeAndTeam.slice(0, colon) : nodeAndTeam;
  const teamId = colon >= 0 ? nodeAndTeam.slice(colon + 1) : undefined;
  const peer = federation.peers.find(
    (candidate) =>
      candidate.nodeId === nodeId && (teamId === undefined || candidate.teamId === teamId),
  );
  if (peer === undefined) {
    return { reachable: false, via: 'federation', error: 'peer_not_found' };
  }
  if (peer.url === undefined) {
    return { reachable: false, via: 'federation', error: 'peer_url_missing' };
  }

  // 凭据可得 ⇒ authenticated health.get（+ capabilities.list 取 version）。
  if (peer.token !== '') {
    let ca: string | undefined;
    if (peer.caFile !== undefined) {
      ca = await readFile(peer.caFile, 'utf-8').catch(() => undefined); // benign: CA 读探针——读不出按无自定义 CA（TLS 失败下游可见）。
      if (ca !== undefined && ca.trim() === '') ca = undefined;
    }
    const client = createHttpRpcClient({
      baseUrl: peer.url,
      token: peer.token,
      subscribe: false,
      requestTimeoutMs: timeoutMs,
      ...(ca !== undefined ? { ca } : {}),
    });
    try {
      const health = await client.request<unknown>('health.get', {});
      const facts = factsFromHealthGet(health);
      if (facts !== undefined) {
        facts.via = 'federation';
        try {
          const caps = await client.request<unknown>('capabilities.list', {});
          if (isRecord(caps)) {
            const version = optionalString(caps, 'version');
            if (version !== undefined) facts.version = version;
          }
        } catch {
          // version 不可得不影响可达性 / 重启信号。
        }
        return facts;
      }
    } catch {
      // RPC 失败（含 401）：落到匿名可达性探测（node 可能活着但凭据不对）。
    } finally {
      await client.close().catch(() => undefined); // benign: 探针客户端关闭，失败不掩盖结果。
    }
  }

  // 匿名 /health（始终开放）：只判可达性。
  const basic = await fetchJson(`${peer.url}/health`, undefined, timeoutMs);
  if (basic !== undefined && basic.role !== 'platform') {
    return {
      reachable: true,
      via: 'federation',
      ...(peer.token === '' ? { error: 'peer_token_unavailable' } : {}),
    };
  }
  return { reachable: false, via: 'federation' };
}

/**
 * 创建 watcher。start 后按节拍 tick；stop 取消定时器（进程收口调用）。
 * 所有失败 best-effort：单目标探测失败落 reachable=false 快照（或 error 事实），
 * 不打断其它目标；tick 整体失败只记日志。
 */
export function createNodeHealthWatch(options: NodeHealthWatchOptions): NodeHealthWatch {
  const logger = options.logger;
  const intervalMs = options.intervalMs ?? DEFAULT_HEALTH_WATCH_INTERVAL_MS;
  const timeoutMs = options.probeTimeoutMs ?? DEFAULT_HEALTH_PROBE_TIMEOUT_MS;
  const setTimer =
    options.timers?.set ??
    ((fn: () => void, ms: number) => {
      const handle = setTimeout(fn, ms);
      (handle as { unref?: () => void }).unref?.();
      return handle;
    });
  const clearTimer =
    options.timers?.clear ?? ((handle: ReturnType<typeof setTimeout>) => clearTimeout(handle));

  let timer: ReturnType<typeof setTimeout> | undefined;
  let ticking = false;
  let stopped = false;

  // D2 per-target 确认闸状态：连续失败 tick 计数 + 上次成功事实。suspect 快照必须保留
  // 上次成功的身份字段（version/started_at/node_id），否则签名 up:<v>:<s>:<n> → up:-:-:-
  // 会产误报通知（「首失败 suspect 不翻签名」验收项）。成功即清计数；declare 后计数保持
  // ≥阈值 ⇒ 后续失败 tick 直写 false（已 down，不再 retry 白等）；内存态进程生命周期，
  // 重启后重新基线（与 watcher 无持久状态同口径）。
  const failureStreak = new Map<string, number>();
  const lastUpFacts = new Map<string, HealthProbeFacts>();
  // O3：探测聚合（up 率 + 延迟分位桶）。进程生命周期累计、O(1) 内存；不导 per-target。
  const probeLatency = new QuantileBuckets();
  let probesTotal = 0;
  let probesUp = 0;
  // D1 retry 等待：一次性 delay 复用节拍同一 timers 注入缝（非新周期定时器；缺省 unref
  // 不留进程；stop 后 tick 循环在 delay 后检查 stopped 断链）。
  const delay = (ms: number): Promise<void> => new Promise((resolve) => void setTimer(resolve, ms));

  const probe = async (target: string): Promise<HealthProbeFacts> => {
    if (options.probeTarget !== undefined) return options.probeTarget(target);
    // 形状优先：含 '@' ⇒ 联邦地址（三段语法在插件 add 时已校验）。
    if (target.includes('@')) return probeFederationTarget(target, options, timeoutMs);
    const local = await probeLocalNode(target, options, timeoutMs);
    // 本地 miss peer 回落：bare id 的合法语义域覆盖 cross-fleet node（local 知识域必 miss）。
    // 仅 error==='node_not_found' 触发——真死 local node（entry 在、无码 false）原样返回，
    // 不被误回落成联邦探测；未知 id（非 local 非 peer）保持 node_not_found 语义。
    if (local.error !== 'node_not_found') return local;
    const config = options.getConfig();
    const { options: federation } = resolveFederationOptions({
      ...(config.federation !== undefined ? { federation: config.federation } : {}),
      nodeId: options.nodeId,
      env: options.env ?? process.env,
      // B1：读活容器当前值——热应用原子替换后下一 tick re-resolve 即拾新。
      ...(options.secrets !== undefined ? { secrets: options.secrets.current } : {}),
    });
    if (!federation.peers.some((peer) => peer.nodeId === target)) return local;
    // probeFederationTarget 的地址解析对 bare id 天然容忍（at=-1 ⇒ nodeId=整串、
    // teamId=undefined ⇒ 任意 team 首匹配）；fail-closed：token 不可解析的 peer 已被
    // resolveFederationOptions 丢弃 ⇒ 回落不触发，仍 node_not_found（诚实的知识域 miss）。
    return probeFederationTarget(target, options, timeoutMs);
  };

  const tick = async (): Promise<void> => {
    if (ticking || stopped) return;
    ticking = true;
    try {
      const stateDir = resolveStateDir(options.getConfig());
      const targets = await scanHealthTargets(stateDir);
      if (targets.length === 0) return;
      for (const target of targets) {
        if (stopped) return;
        const probeStartedAt = Date.now();
        // O3：本次尝试的起点（retry 会重置，避免把 2s 人为等待算进探测延迟）。
        let attemptStartedAt = probeStartedAt;
        let facts: HealthProbeFacts;
        try {
          facts = await probe(target);
        } catch (error) {
          facts = {
            reachable: false,
            error: 'probe_failed',
          };
          logger?.warn('node_health_watch.probe_failed', {
            target,
            message: error instanceof Error ? error.message : String(error),
          });
        }
        // D1：瞬态失败（非知识域 miss）且未 declare down ⇒ 2s 后原路 retry 一次；
        // 成功即本 tick 内消解（零通知）。已 down（streak≥阈值）不 retry——恢复语义
        // 保持既有「单次成功即 up」，不为已确认的 down 每 tick 白等 2s+探测链。
        if (
          !facts.reachable &&
          !isKnowledgeDomainMiss(facts) &&
          (failureStreak.get(target) ?? 0) < HEALTH_FAILURE_THRESHOLD
        ) {
          const firstError = facts.error;
          await delay(HEALTH_PROBE_RETRY_DELAY_MS);
          if (stopped) return;
          attemptStartedAt = Date.now();
          let retry: HealthProbeFacts;
          let retryMessage: string | undefined;
          try {
            retry = await probe(target);
          } catch (error) {
            retry = { reachable: false, error: 'probe_failed' };
            retryMessage = error instanceof Error ? error.message : String(error);
          }
          // G1 结构化仪表：retry 事件（结果/耗时/错误码）——误报窗可回溯（probe 报告 §5 G1）。
          logger?.info('node_health_watch.probe_retry', {
            target,
            delay_ms: HEALTH_PROBE_RETRY_DELAY_MS,
            recovered: retry.reachable,
            dur_ms: Date.now() - probeStartedAt,
            ...(firstError !== undefined ? { error: firstError } : {}),
            ...(retry.error !== undefined ? { retry_error: retry.error } : {}),
            ...(retryMessage !== undefined ? { retry_message: retryMessage } : {}),
          });
          facts = retry;
        }
        // O3 采集点（与 G1 dur_ms 同一时点族）：记**原始**探测结果——D2 suspect 改写
        // 之前，否则「保留上次成功事实」会把失败探测洗成 up，up 率就失真了。
        probesTotal += 1;
        if (facts.reachable) probesUp += 1;
        probeLatency.observe(Date.now() - attemptStartedAt);
        if (facts.reachable) {
          failureStreak.delete(target);
          lastUpFacts.set(target, facts);
        } else if (isKnowledgeDomainMiss(facts)) {
          // 知识域 miss：立即 down（既有语义不变）；计数置阈值 ⇒ 后续瞬态失败也直写 false。
          failureStreak.set(target, HEALTH_FAILURE_THRESHOLD);
        } else {
          const streak = (failureStreak.get(target) ?? 0) + 1;
          failureStreak.set(target, streak);
          if (streak < HEALTH_FAILURE_THRESHOLD) {
            // D2 suspect：保留上次成功事实（身份字段不丢 ⇒ 签名不翻 ⇒ 零通知）；
            // 无基线（历史首 tick）写 reachable:true + pending_down（首观察基线语义）。
            const base = lastUpFacts.get(target);
            facts = {
              ...(base ?? {
                reachable: true,
                ...(facts.via !== undefined ? { via: facts.via } : {}),
              }),
              pending_down: true,
              ...(facts.error !== undefined ? { error: facts.error } : {}),
            };
          } else if (streak === HEALTH_FAILURE_THRESHOLD) {
            // G1：确认翻转 tick 打一次 down_confirmed（后续持续失败签名不翻不重复打）。
            logger?.info('node_health_watch.down_confirmed', {
              target,
              consecutive_failures: streak,
              dur_ms: Date.now() - probeStartedAt,
              ...(facts.error !== undefined ? { error: facts.error } : {}),
            });
          }
        }
        const snapshot = { v: 1, target, ...facts, checked_at: Date.now() };
        try {
          await atomicWrite(snapshotPath(stateDir, target), `${JSON.stringify(snapshot)}\n`, {
            mode: 0o600,
            ensureDir: true,
          });
        } catch (error) {
          logger?.warn('node_health_watch.snapshot_write_failed', {
            target,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } catch (error) {
      logger?.warn('node_health_watch.tick_failed', {
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      ticking = false;
    }
  };

  // 不变式：每 tick 完成后再排下一拍（链式 re-arm），探测耗时不叠 tick；stop 断链。
  // re-arm 所有权只在调度器回调链上——tick() 本身保持纯净（manual/诊断调用不 re-arm）。
  const schedule = (): void => {
    timer = setTimer(() => {
      void tick().finally(() => {
        if (!stopped) schedule();
      });
    }, intervalMs);
  };

  return {
    start() {
      if (timer !== undefined || stopped) return;
      schedule();
      // 启动即跑一轮：订阅者不必等第一个节拍才看到基线快照。
      void tick();
    },
    stop() {
      stopped = true;
      if (timer !== undefined) {
        clearTimer(timer);
        timer = undefined;
      }
    },
    tick,
    stats(): NodeHealthWatchStats {
      return {
        probes_total: probesTotal,
        probes_up: probesUp,
        up_rate: probesTotal > 0 ? probesUp / probesTotal : 0,
        latency_ms: probeLatency.summary(),
      };
    },
  };
}
