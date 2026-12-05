/**
 * 航司 S2a：node 自治 hierarchical 监督的 node-local 装配径。
 *
 * 设计锚（backend-arch-airline-implementation-design §3/§8 S2 + refined
 * node-autonomy-feasibility §1/§2）：**飞机（node）起飞后自治**——node 本身运行
 * NodeSupervisor 实例管理子 node（自 spawn〔塔台分配 port 后〕/自 adopt
 * 〔isLiveOwnedRecord 单源〕/自 drain/自 respawn/自 settle/自 watchdog）。
 *
 * 复用第一（宪 10/15.5，零新编排）：
 * - 监督机制 = 既有 `NodeSupervisor`（begin/claim/settle/respawn/watchdog/stop
 *   全部原样复用，**入口签名冻结**——S3b respawn 调度 read-only 依赖现签名）；
 *   机制本身已通用（无塔台专属逻辑），本叶只做 node-local 装配，不改核心语义。
 * - adopt/活记录判据 = `preferLiveNodeListen`（内部 isLiveOwnedRecord 单源叶，
 *   勿手写裸 isProcessAlive）。
 * - 子 node 归属 = registry `supervisor_node_id` additive 标记（machine 级单源，
 *   读-only 消费；缺省 = 塔台集中监督，现态不变）。
 *
 * machine 级仲裁留塔台（不可下放，约束①）：
 * - **port 分配**：down 子 node 再起飞所需 port 经 `TowerPortArbitration` seam
 *   向塔台请求（冻结契约：node→塔台〔node_id/instance〕→仲裁→返 port；塔台死
 *   ⇒ RPC reject ⇒ **航司 S4 D1 degraded respawn**：复用该子 node 塔台既往已仲裁之
 *   disk port〔`readPriorArbitratedPort`→GatewayPidRecord.port〕再起飞，**复用≠重新
 *   仲裁/零本地新分配**；无 disk 既往值 ⇒ fail-loud 不 spawn 候塔台。bind fail-loud
 *   兜底冲突〔现 respawn 径 R-3 退避耗尽⇒abandonSpawned 死半态 loud〕）；活子 node
 *   的 adopt 径复用活记录既往仲裁 port（复用≠重新仲裁）。契约方法名已冻结
 *   （platform.nodes.allocatePort，S2b 定名）；传输绑定（RPC 客户端+平台 token
 *   持有）归组合根集成序，本叶只消费契约形状。
 * - **pid 身份仲裁/跨 node 协调/fleet 活态派生层**留塔台；本叶持 SpawnedChildRecord
 *   局部监督态（manifest 落父 node 自己 dataDir 的 node-local 实例命名空间）。
 *
 * K6（勿第二真相源）：子 node 起飞自注册 fleet 索引（写入层分布，fleet-index
 * registerFleetEntry 既有接缝）；塔台读时派生活态（fleet-inventory，pid 权威）。
 * 本叶 manifest 的 pid 与子 node gateway.pid / 索引条目 pid 同源一致——监督态
 * 是局部缓存不是权威，判活永远走 pid+started_at+bootTime（L-024）。
 *
 * @module vessel/gateway/node-local-supervisor
 */

import { createHash } from 'node:crypto';
import { DATA_DIR_CLI_MARKER_ENV, loadConfig, type VesselConfig } from '@vessel-agent/config';
import { NODE_ID_RE, sameDataDir } from '@vessel-agent/core';
import { effectiveNodeToken } from '../node/token-derive';
import { type NodeListenInfo, nodeListenFromConfig, preferLiveNodeListen } from './node-listen';
import { loadNodeRegistry, type NodeRegistryEntry } from './node-registry';
import { type LocalNodeSpec, NodeSupervisor, type NodeSupervisorOptions } from './node-supervisor';
import { DEFAULT_GATEWAY_INSTANCE, readGatewayPidRecord } from './pid';
import { gatewayBaseUrl } from './reload';

/**
 * node-local 监督实例命名空间前缀：manifest/watchdog 快照落父 node dataDir 的
 * `platform-children-nl-<parentNodeId>.json` / `platform-watchdog-nl-<parentNodeId>.json`，
 * 与塔台 manifest（平台 dataDir）及父 node 自身 gateway.pid 族（kind=node）隔离。
 */
export const NODE_LOCAL_INSTANCE_PREFIX = 'nl-';

/**
 * 父 node 的 node-local 监督实例名（确定性派生，形状过 isValidGatewayInstance）。
 * 实例名上限 64 字符：nodeId 过长时截断 + sha256 前 8 位防碰撞（不猜不重名）。
 */
export function nodeLocalSupervisorInstance(parentNodeId: string): string {
  if (!NODE_ID_RE.test(parentNodeId)) {
    throw new Error(`invalid_node_id: ${JSON.stringify(parentNodeId)}`);
  }
  const candidate = `${NODE_LOCAL_INSTANCE_PREFIX}${parentNodeId}`;
  if (candidate.length <= 64) return candidate;
  const digest = createHash('sha256').update(parentNodeId).digest('hex').slice(0, 8);
  return `${NODE_LOCAL_INSTANCE_PREFIX}${parentNodeId.slice(0, 52)}-${digest}`;
}

/**
 * 塔台 port 仲裁请求（S2a/S2b 冻结契约形状，方法名 **platform.nodes.allocatePort**
 * ——S2b 定名 8b544e49，platform RPC 表尾 additive，ADR-103 现契约不动）：
 * node→塔台〔node_id/instance〕。instance = 子 node 所属舰队的塔台 gateway
 * 实例名（缺省 default；S2b 侧校验 ≡ 塔台自身 instance，mismatch fail-closed）。
 * 鉴权 = Bearer 平台 token（恒要求，回环亦要求）——token 持有/注入归组合根
 * 集成接线（塔台 spawn 注入或机器配置根派生），本 seam 传输无关只定形状。
 */
export interface TowerPortRequest {
  node_id: string;
  instance: string;
}

/**
 * 塔台仲裁结果：返 port（machine 级单源仲裁，node 侧零新分配）。
 * S2b 响应超集 {node_id,name,port,host,url,source}——本叶只消费 .port
 * （勿自仲裁勿第二真相源）；source='record' 活记录优先与我侧 adopt 径
 * preferLiveNodeListen 同口径（复用≠重新仲裁）。
 */
export interface TowerPortGrant {
  port: number;
}

/**
 * 塔台 port 仲裁 seam（传输无关）：组合根注入具体 RPC 客户端调用
 * （platform.nodes.allocatePort，S2b 塔台面）。**塔台死 ⇒ reject**（RPC fail：
 * connection refused/timeout/not_found/port_conflict 等）⇒ 调用方 **航司 S4 D1
 * degraded respawn**：read 既往 disk port 复用再起飞（`readPriorArbitratedPort`，
 * 复用≠重新仲裁）；无 disk 既往值 ⇒ fail-loud 不 spawn 候塔台。本叶绝不本地仲裁/
 * 新分配 port（约束①；bind fail-loud 兜底冲突归现 respawn 径 R-3/abandonSpawned）。
 */
export type TowerPortArbitration = (request: TowerPortRequest) => Promise<TowerPortGrant>;

/** 单个子 node 解析失败（fail-honest 逐条可见；不静默丢、不阻断其它子 node）。 */
export interface NodeLocalChildResolveError {
  node_id: string;
  name: string;
  /** config_invalid / token_unavailable / tower_port_unavailable / tower_port_invalid。 */
  code: string;
  message: string;
}

export interface ResolveNodeLocalChildSpecsOptions {
  /** 父 node（自治监督者）身份与数据根。 */
  parentNodeId: string;
  parentDataDir: string;
  /** machine registry 所在数据根（平台 dataDir；nodes.json 单源读-only）。 */
  registryDataDir: string;
  env?: Record<string, string | undefined>;
  /** 塔台 port 仲裁 seam（down 子 node spawn 前必经；活子 node adopt 径不经）。 */
  towerPort: TowerPortArbitration;
}

/**
 * 解析本父 node 的子 node specs（registry `supervisor_node_id` 标记单源消费）。
 *
 * - registry 缺失 → 空（隐式单节点机器无显式子 node，诚实空集）；
 *   损坏/非法 → 抛（fail-closed 与塔台 resolveLocalNodes 同口径）；
 * - 逐子 node：config（CLI 标记 env 与塔台 spawn 同口径）→ 生效 token
 *   （effectiveNodeToken 单源，失败 fail-loud 不 spawn）→ 监听地址
 *   （preferLiveNodeListen：活记录优先 = adopt 径复用既往仲裁 port；
 *   down/缺席 → 塔台 port 仲裁 seam，塔台死 ⇒ 该子 node error 不 spawn）；
 * - 单 child 失败只记它自己（errors），不阻断其它 child（监督器逐节点隔离哲学）。
 */
export async function resolveNodeLocalChildSpecs(
  options: ResolveNodeLocalChildSpecsOptions,
): Promise<{ specs: LocalNodeSpec[]; errors: NodeLocalChildResolveError[] }> {
  const env = options.env ?? process.env;
  const load = await loadNodeRegistry(options.registryDataDir);
  if (load.kind === 'missing') return { specs: [], errors: [] };
  const children = load.registry.nodes.filter(
    (entry) =>
      entry.supervisor_node_id === options.parentNodeId &&
      entry.node_id !== options.parentNodeId &&
      !sameDataDir(entry.data_dir, options.parentDataDir),
  );
  const specs: LocalNodeSpec[] = [];
  const errors: NodeLocalChildResolveError[] = [];
  for (const entry of children) {
    const resolved = await resolveChildSpec(entry, env, options.towerPort);
    if ('error' in resolved) errors.push(resolved.error);
    else specs.push(resolved.spec);
  }
  return { specs, errors };
}

async function resolveChildSpec(
  entry: NodeRegistryEntry,
  env: Record<string, string | undefined>,
  towerPort: TowerPortArbitration,
): Promise<{ spec: LocalNodeSpec } | { error: NodeLocalChildResolveError }> {
  const fail = (code: string, message: string) => ({
    error: { node_id: entry.node_id, name: entry.name, code, message },
  });
  // registry 条目必有 config_path（parseEntry 校验）；与塔台同口径 CLI 标记 env。
  const configPath = entry.config_path as string;
  const loaded = await loadConfig({
    configPath,
    env: { ...env, VESSEL_DATA_DIR: entry.data_dir, [DATA_DIR_CLI_MARKER_ENV]: '1' },
  }).catch(() => undefined); // benign: 配置探针——读不出按解析失败逐条 fail-honest（下方 errors）。
  if (loaded === undefined) {
    return fail('config_invalid', `node "${entry.name}": cannot load config ${configPath}`);
  }
  if (loaded.validation.errors.length > 0) {
    const first = loaded.validation.errors[0];
    const detail = first !== undefined ? `${first.path}: ${first.message}` : 'invalid config';
    return fail('config_invalid', `node "${entry.name}": config validation failed: ${detail}`);
  }
  const nodeConfig: VesselConfig = loaded.config;
  const tokenResolution = effectiveNodeToken({
    config: nodeConfig,
    dataDir: entry.data_dir,
    nodeId: entry.node_id,
    env,
  });
  if (!tokenResolution.ok) {
    return fail(tokenResolution.code, `node "${entry.name}": ${tokenResolution.message}`);
  }
  const token = tokenResolution.value.token;
  const configured = nodeListenFromConfig(nodeConfig);
  // 活记录优先（isLiveOwnedRecord 单源）：adopt 径复用既往仲裁 port，零塔台往返。
  const live = await preferLiveNodeListen(entry.data_dir, configured, {
    nodeId: entry.node_id,
    tls: nodeConfig.node?.tls !== undefined,
  });
  let listen: NodeListenInfo = live.listen;
  if (live.source !== 'record') {
    // down/缺席 → spawn 径：port 必须塔台仲裁（machine 级单源，零本地新分配）。
    let port: number;
    try {
      const grant = await towerPort({ node_id: entry.node_id, instance: DEFAULT_GATEWAY_INSTANCE });
      if (!Number.isInteger(grant.port) || grant.port <= 0 || grant.port > 65535) {
        return fail(
          'tower_port_invalid',
          `node "${entry.name}": tower granted invalid port ${String(grant.port)}`,
        );
      }
      port = grant.port;
    } catch (error) {
      // 航司 S4 D1：塔台死窗 degraded respawn —— 塔台仲裁不可达（RPC reject）时复用该
      // 子 node 塔台**既往已仲裁**之 port（disk 持久载体 GatewayPidRecord.port，pid.ts:13；
      // read path 复用 recordOwnsPid:464 readGatewayPidRecord 先例，复用≠重新仲裁/非新分配，
      // 设计§4 D1/约束⑧）。无 disk 记录/身份不符/port 非法 ⇒ 无既往仲裁可复用 ⇒ fail-loud
      // 候塔台（零本地新分配）。复用 port 若被占 ⇒ 子 node bind EADDRINUSE ⇒ 现 respawn 径
      // R-3 有界退避耗尽 ⇒ abandonSpawned 死半态 loud 候塔台复（isAddressInUse 单源，勿静默/
      // 勿 node re-arbitrate；degraded 径不触 Bun.serve serveOptions，禁 reusePort:true 结构保）。
      const prior = await readPriorArbitratedPort(entry.data_dir, entry.node_id);
      if (prior === null) {
        return fail(
          'tower_port_unavailable',
          `node "${entry.name}": tower port arbitration failed (${
            error instanceof Error ? error.message : String(error)
          }) and no prior arbitrated port on disk to reuse; not spawning — machine-level port arbitration stays with the tower`,
        );
      }
      port = prior;
    }
    const host = configured.host;
    listen = {
      host,
      port,
      url: gatewayBaseUrl(
        { pid: 0, started_at: new Date(0).toISOString(), host, port, version: '0' },
        nodeConfig.node?.tls !== undefined,
      ),
    };
  }
  return {
    spec: {
      nodeId: entry.node_id,
      name: entry.name,
      dataDir: entry.data_dir,
      apiUrl: listen.url,
      host: listen.host,
      port: listen.port,
      configPath,
      ...(token !== undefined && token !== '' ? { token } : {}),
      autoStart: entry.auto_start,
    },
  };
}

/**
 * 航司 S4 D1：读子 node **塔台既往已仲裁**之 port（disk 持久载体 GatewayPidRecord.port，
 * pid.ts:13，子 dataDir/gateway.pid）。塔台死窗 degraded respawn 复用此值——**复用≠重新
 * 仲裁**（read 既往 disk 值，非 re-run 组合根仲裁/非新分配，设计§4 D1/约束⑧）。
 *
 * 与 preferLiveNodeListen（活记录优先 adopt 径）区别：本叶读**可能已死**的记录之 port
 * （down 子 node 进程已退出，gateway.pid 仍在盘＝既往仲裁值持久载体）；不判活（判活归
 * claim/isLiveOwnedRecord 单源），只取既往 port。read path 复用 recordOwnsPid:464
 * readGatewayPidRecord 先例（同函数单源，勿造第二套 disk 读）。
 *
 * 身份核（防复用他 node 既往 port）：record.node_id 存在且 ≠ 本 node ⇒ null（不采用，
 * 与 preferLiveNodeListen 身份冲突回落同口径）。port 非法（非正整数/越界）⇒ null。
 * 无记录/身份不符/非法 ⇒ null ⇒ 调用方 fail-loud 候塔台（零本地新分配，安全方向）。
 */
async function readPriorArbitratedPort(dataDir: string, nodeId: string): Promise<number | null> {
  // benign: pid record 探针——读不出按无既往仲裁（null ⇒ 调用方 fail-loud 候塔台）。
  const record = await readGatewayPidRecord(dataDir).catch(() => null);
  if (record === null) return null;
  if (record.node_id !== undefined && record.node_id !== nodeId) return null;
  if (!Number.isInteger(record.port) || record.port <= 0 || record.port > 65535) return null;
  return record.port;
}

/**
 * 父 node 进程 env 里「塔台注入给本 node」的键：node-local 监督器 spawn 子 node
 * 时不得把父 node 自己的注入值漏给子进程（spawnOnly 会按子 node 重写
 * VESSEL_DATA_DIR/标记/token/origins；这里先把父值摘掉，防 spec.token 缺省时
 * 子进程继承父 token 的身份污染）。隔离 seam（VESSEL_USER_CONFIG/
 * VESSEL_FLEETS_INDEX 等）**保留继承**——scratch 隔离语义逐进程传递。
 */
const PARENT_INJECTED_ENV_KEYS = [
  'VESSEL_NODE_TOKEN',
  'VESSEL_PLATFORM_ORIGINS',
  'VESSEL_DATA_DIR',
  DATA_DIR_CLI_MARKER_ENV,
] as const;

export interface CreateNodeLocalSupervisorOptions {
  /** 父 node（自治监督者）身份；决定 node-local 实例命名空间。 */
  parentNodeId: string;
  /** 父 node 自己的 dataDir：manifest/watchdog/子 node 日志落这里（局部监督态）。 */
  parentDataDir: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  /** 透传既有 NodeSupervisorOptions  seams（测试注入/观测通道；机制零改）。 */
  supervisor?: Pick<
    NodeSupervisorOptions,
    | 'spawn'
    | 'sleep'
    | 'runCommand'
    | 'execPath'
    | 'entryPath'
    | 'readinessTimeoutMs'
    | 'stopTimeoutMs'
    | 'terminate'
    | 'supervise'
    | 'platformOrigins'
    | 'onNodeState'
    | 'onWatchdogEvent'
    | 'onDrainSkipped'
    | 'onForced'
  >;
}

/**
 * 装配一个 node-local NodeSupervisor 实例（飞机自治监督子 node）。
 *
 * 返回的就是既有 NodeSupervisor——begin(specs)/settle()/respawn(specs)/stop()
 * 签名与语义原样（界面冻结：S3b 调现签名 read-only；**航司 S4 D1 degraded branch
 * 在 resolveChildSpec 塔台死 catch 实施**〔read 既往 disk port 构造 degraded spec〕，
 * 消费现 respawn 签名零入口改）。调用方组合：
 * `resolveNodeLocalChildSpecs(...)` → `supervisor.begin(specs)` → `settle()`；
 * down 子 node 重拉 = `respawn(specs)`（单飞+drain 候等既有机制）。
 *
 * 不 beginHub：hub 是 machine 级塔台职能（一机一 hub，ADR-093 单 owner），
 * node 自治不拉起 hub（约束⑥）。
 */
export function createNodeLocalSupervisor(
  options: CreateNodeLocalSupervisorOptions,
): NodeSupervisor {
  const instance = nodeLocalSupervisorInstance(options.parentNodeId);
  const baseEnv = { ...(options.env ?? process.env) };
  for (const key of PARENT_INJECTED_ENV_KEYS) delete baseEnv[key];
  return new NodeSupervisor({
    gatewayDataDir: options.parentDataDir,
    instance,
    env: baseEnv,
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.supervisor ?? {}),
  });
}
