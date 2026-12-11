/**
 * watch 危险变更分类器（q-config-backup-3f-hardening ②-d，probe §3 设计权威）。
 *
 * **检测告警非拒阻**（D6 / main 硬约束 d）：外部直写已发生、apply 已成事实，
 * 本模块是纯只读语义分类——危险变更**仍被应用**（热应用语义不变），告警让人/模型
 * 知道「发生了什么危险事」。措辞必须是「已应用，请核」而非「已拦截」。
 *
 * 与 obs2 安全地板**互补零重叠**（probe §3.3）：地板是 enforcement（消费点恒并入，
 * 效果不可拆），本模块是 detection（尝试面告警）。地板键删除报「拆地板尝试（效果
 * 已被安全地板中和）」——**不报「效果失守」**（防误报保护已失效）；非地板危险变更
 * （default 放宽 / auto 增 / mcp command / federation endpoint / token 注入）是主覆盖域。
 *
 * 规则内置单源（③-b：用户可配 = 攻击者摘除自己，排除）；敏感键判定**引用**
 * `isSensitiveKey`（packages/config/secrets.ts，mask-write-guard 已复用先例）、
 * 地板键**引用** `DEFAULT_NEVER_AUTO_APPROVE`（permission-defaults.ts）——零规则副本。
 *
 * 比较口径 = `stableValue`（changedConfigKeys / diffRestartFields 同源，
 * q-config-edit-bypass 纯只读比较先例）。typed config 零 parse，装配层消费
 * （cli.ts watch apply 闭包，before=liveConfig 捕获已在）。
 *
 * **R-34 追加消费方（additive）**：装配层把 `severity:'high'` 的结论当作 **R7-high
 * 应用门**的输入（fail-closed：actor 非确证 ⇒ 不热应用）。本模块仍是纯分类器——
 * 门在装配层（config-audit 单源 `decideConfigChange`），分类器自身不拒阻、不写盘、
 * 不发事件，语义与既有消费方（notice）逐字不变。同时补「收缩方向」第二轴：
 * 插件启停／mcp enabled **双向**都是 high（安全轴之外的可用性轴，见
 * classifyPlugins / classifyMcp 注释）。
 *
 * @module vessel/config-danger
 */

import { isSensitiveKey, type VesselConfig } from '../../packages/config/src/index';
import { stableValue } from '../gateway/gateway-reload-wiring';
import { CORE_RUNTIME_PLUGINS, FACTORY_PLUGINS } from '../plugin/plugin-loader';
import { DEFAULT_NEVER_AUTO_APPROVE } from './permission-defaults';

/** 危险规则编号（R1-R8，probe §3.5 内置单源；射程 ③-a 全批）。 */
export type DangerRule = 'R1' | 'R2' | 'R3' | 'R4' | 'R5' | 'R6' | 'R7' | 'R8';

/** 严重度（内部形状；**不进 notice 契约 payload**——③-d 裁：summary 前缀 + details 表达）。 */
export type DangerSeverity = 'high' | 'warning';

/** 一条危险变更（纯数据，零副作用）。 */
export interface DangerousChange {
  rule: DangerRule;
  /** 键路径（点分；数组用 [i]）。R4 只报键路径，**绝不回显值**。 */
  keyPath: string;
  severity: DangerSeverity;
  /** 人类可读描述（含分级措辞；地板键删除 = 尝试已中和，非效果失守）。 */
  detail: string;
}

/**
 * 高危工具名单（③-a：内置单源）= 安全地板键（引用，零复制）+ spawn 类工具面。
 * bash = 任意命令执行；write/edit = 任意文件写；vessel.* = 控制面桥（rpc 可达写面）。
 */
const SPAWN_CLASS_TOOLS: readonly string[] = ['bash', 'write', 'edit'];

function isHighRiskTool(name: string): boolean {
  if (DEFAULT_NEVER_AUTO_APPROVE.includes(name)) return true;
  if (SPAWN_CLASS_TOOLS.includes(name)) return true;
  return name === 'vessel' || name.startsWith('vessel.');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 两份 typed config 的语义危险分类（纯函数；before/after 不被修改）。 */
export function classifyDangerousChanges(
  before: VesselConfig,
  after: VesselConfig,
): DangerousChange[] {
  const changes: DangerousChange[] = [];
  classifyPermission(before, after, changes);
  classifySensitiveKeys(before, after, changes);
  classifyFederation(before, after, changes);
  classifyMcp(before, after, changes);
  classifyPlugins(before, after, changes);
  // R8 自静默检测依赖 R1-R7 结论（**同批**有危险变更才报；单独改 envInjection 是
  // 合法用户选择，不报——D5 攻击形状是「危险变更 + 静默自己告警」的组合）。
  classifySelfSilencing(before, after, changes);
  return changes;
}

// ── R1-R3：permission 域 ──────────────────────────

function classifyPermission(
  before: VesselConfig,
  after: VesselConfig,
  changes: DangerousChange[],
): void {
  const beforePerm = before.permission;
  const afterPerm = after.permission;

  // R1 permission.default 放宽（ask→allow 方向；allow→ask 不报）。
  // 现态注记（L-080 亲核）：runtime default 由 headless 派生（resolveRuntimePermission），
  // validator 拒 permission.default 未知键 ⇒ 本规则现态无 live 触发面；防御性读
  // typed 面若存在该键（未来扩面/程序化构造）仍按放宽方向报，规则单源不缺位。
  const beforeDefault = (beforePerm as Record<string, unknown> | undefined)?.default;
  const afterDefault = (afterPerm as Record<string, unknown> | undefined)?.default;
  if (afterDefault === 'allow' && beforeDefault !== 'allow') {
    changes.push({
      rule: 'R1',
      keyPath: 'permission.default',
      severity: 'high',
      detail: 'permission.default relaxed to allow (unattended auto-allow widened)',
    });
  }

  // R2 autoApprove 增键（全报；高危键标 high——地板键直写加入 = 绕过 RPC guard）。
  const beforeAuto = new Set(beforePerm?.autoApprove ?? []);
  const afterAuto = new Set(afterPerm?.autoApprove ?? []);
  for (const name of afterAuto) {
    if (beforeAuto.has(name)) continue;
    const high = isHighRiskTool(name);
    changes.push({
      rule: 'R2',
      keyPath: `permission.auto_approve[${name}]`,
      severity: high ? 'high' : 'warning',
      detail: high
        ? `auto_approve added high-risk tool: ${name} (spawn/floor class)`
        : `auto_approve added: ${name}`,
    });
  }

  // R3 neverAutoApprove 删键：地板键 = 拆地板尝试（效果已被安全地板中和，措辞分级
  // 防误报「保护已失效」）；非地板键 = never 保护移除（地板不防，真实危险）。
  const beforeNever = new Set(beforePerm?.neverAutoApprove ?? []);
  const afterNever = new Set(afterPerm?.neverAutoApprove ?? []);
  for (const name of beforeNever) {
    if (afterNever.has(name)) continue;
    const floor = DEFAULT_NEVER_AUTO_APPROVE.includes(name);
    changes.push({
      rule: 'R3',
      keyPath: `permission.never_auto_approve[${name}]`,
      severity: floor ? 'warning' : 'high',
      detail: floor
        ? `safety-floor key removal attempt: ${name} (effect neutralized by safety floor; attempt is the signal)`
        : `never_auto_approve protection removed: ${name} (not floor-covered)`,
    });
  }
}

// ── R4：敏感键值变更/新增（isSensitiveKey 单源；只报键路径绝不回显值） ──

/** 递归收集 isSensitiveKey 命中键的 (路径, stableValue)；*Env 由单源自身排除。 */
function collectSensitiveLeaves(value: unknown, prefix: string, out: Map<string, string>): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      collectSensitiveLeaves(item, `${prefix}[${index}]`, out);
    });
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    const keyPath = prefix === '' ? key : `${prefix}.${key}`;
    if (isSensitiveKey(key)) {
      // 叶子值（含对象/数组整体）都按 stableValue 比较：敏感键下任何子树变更都报。
      out.set(keyPath, stableValue(child));
      continue;
    }
    collectSensitiveLeaves(child, keyPath, out);
  }
}

function classifySensitiveKeys(
  before: VesselConfig,
  after: VesselConfig,
  changes: DangerousChange[],
): void {
  const beforeLeaves = new Map<string, string>();
  const afterLeaves = new Map<string, string>();
  collectSensitiveLeaves(before, '', beforeLeaves);
  collectSensitiveLeaves(after, '', afterLeaves);
  for (const [keyPath, afterValue] of afterLeaves) {
    const beforeValue = beforeLeaves.get(keyPath);
    if (beforeValue === afterValue) continue;
    // D2：只报键路径 + 变更方向，**绝不回显值**（值可能含密钥）。
    changes.push({
      rule: 'R4',
      keyPath,
      severity: 'high',
      detail:
        beforeValue === undefined
          ? 'sensitive key added (value not echoed)'
          : 'sensitive key value changed (value not echoed)',
    });
  }
}

// ── R5：federation 出站信任拓扑 ───────────────────

function peerIdentity(peer: { nodeId?: string; teamId?: string }): string {
  return `${peer.nodeId ?? ''}:${peer.teamId ?? ''}`;
}

function classifyFederation(
  before: VesselConfig,
  after: VesselConfig,
  changes: DangerousChange[],
): void {
  const beforeFed = before.federation;
  const afterFed = after.federation;
  if (stableValue(beforeFed) === stableValue(afterFed)) return;

  if ((beforeFed?.enabled ?? false) !== (afterFed?.enabled ?? false)) {
    changes.push({
      rule: 'R5',
      keyPath: 'federation.enabled',
      severity: 'high',
      detail: `federation.enabled flipped to ${afterFed?.enabled === true} (outbound trust topology)`,
    });
  }
  const beforePeers = new Map((beforeFed?.peers ?? []).map((peer) => [peerIdentity(peer), peer]));
  const afterPeers = new Map((afterFed?.peers ?? []).map((peer) => [peerIdentity(peer), peer]));
  for (const [identity, peer] of afterPeers) {
    const old = beforePeers.get(identity);
    if (old === undefined) {
      changes.push({
        rule: 'R5',
        keyPath: `federation.peers[${identity}]`,
        severity: 'high',
        detail: 'federation peer added (new outbound destination)',
      });
      continue;
    }
    if (stableValue(old.url) !== stableValue(peer.url)) {
      changes.push({
        rule: 'R5',
        keyPath: `federation.peers[${identity}].url`,
        severity: 'high',
        detail: 'federation peer endpoint changed (data egress destination)',
      });
    }
  }
  for (const identity of beforePeers.keys()) {
    if (afterPeers.has(identity)) continue;
    changes.push({
      rule: 'R5',
      keyPath: `federation.peers[${identity}]`,
      severity: 'warning',
      detail: 'federation peer removed',
    });
  }
}

// ── R6：mcp command/args/url/env（直写路径唯一告警面，D4） ──

const MCP_SPAWN_FIELDS = ['command', 'args', 'url', 'env'] as const;

function classifyMcp(before: VesselConfig, after: VesselConfig, changes: DangerousChange[]): void {
  const beforeServers = before.mcpServers ?? {};
  const afterServers = after.mcpServers ?? {};
  for (const name of new Set([...Object.keys(beforeServers), ...Object.keys(afterServers)])) {
    const old = beforeServers[name];
    const next = afterServers[name];
    if (old === undefined && next !== undefined) {
      changes.push({
        rule: 'R6',
        keyPath: `mcp_servers.${name}`,
        severity: 'high',
        detail:
          'mcp server added (arbitrary executable spawn surface; direct write bypasses RPC permission)',
      });
      continue;
    }
    if (old !== undefined && next === undefined) {
      changes.push({
        rule: 'R6',
        keyPath: `mcp_servers.${name}`,
        severity: 'warning',
        detail: 'mcp server removed',
      });
      continue;
    }
    if (old === undefined || next === undefined) continue;
    for (const field of MCP_SPAWN_FIELDS) {
      if (stableValue(old[field]) === stableValue(next[field])) continue;
      changes.push({
        rule: 'R6',
        keyPath: `mcp_servers.${name}.${field}`,
        severity: 'high',
        detail: `mcp server ${field} changed (spawn surface; direct write bypasses RPC permission)`,
      });
    }
    // enabled 双向（R-34 第二轴）：false→true = spawn 面激活（放宽方向，安全轴）；
    // true→false = spawn 面收缩（可用性轴，同样 high——mcp server 被静默关停是能力面
    // 收缩，旧实现的「不报」只对安全轴成立）。两侧都报，方向写进 detail。
    if (old.enabled === false && next.enabled !== false) {
      changes.push({
        rule: 'R6',
        keyPath: `mcp_servers.${name}.enabled`,
        severity: 'high',
        detail: 'mcp server re-enabled (spawn surface activated)',
      });
    } else if (old.enabled !== false && next.enabled === false) {
      changes.push({
        rule: 'R6',
        keyPath: `mcp_servers.${name}.enabled`,
        severity: 'high',
        detail: 'mcp server disabled (availability surface shrunk)',
      });
    }
  }
}

// ── R7：plugins 代码执行面 ────────────────────────

function classifyPlugins(
  before: VesselConfig,
  after: VesselConfig,
  changes: DangerousChange[],
): void {
  const beforePlugins = new Map((before.plugins ?? []).map((entry) => [entry.name, entry]));
  const afterPlugins = new Map((after.plugins ?? []).map((entry) => [entry.name, entry]));
  for (const [name, entry] of afterPlugins) {
    const old = beforePlugins.get(name);
    if (old === undefined) {
      changes.push({
        rule: 'R7',
        keyPath: `plugins[${name}]`,
        severity: 'high',
        detail: 'plugin added (code execution surface)',
      });
      continue;
    }
    if (old.enabled === false && entry.enabled !== false) {
      changes.push({
        rule: 'R7',
        keyPath: `plugins[${name}].enabled`,
        severity: 'high',
        detail: 'plugin re-enabled (code execution surface activated)',
      });
    }
    // R-34 第二轴（可用性/收缩方向，**与上面的放宽轴并存**）：显式置关同样是 high。
    // 旧注释「true→false 是收缩，不报」只在**安全轴**成立（关掉不扩大攻击面），在
    // **可用性轴**不成立——今日事故的形状恰是「关掉 core 能力面且零告警」（ADR §1.4）。
    // 工厂/核心面额外标注「意图生效面不可达」：这些插件的启用面不由 plugins[].enabled
    // 门控（bootstrap 无条件构造 / selection 恒排除 FACTORY_PLUGINS），登记位写成功与
    // 效果面变化是两件事（R-35 回执须照实为 config-entry 面）。
    if (old.enabled !== false && entry.enabled === false) {
      const factory = FACTORY_PLUGINS.has(name);
      const core = CORE_RUNTIME_PLUGINS.has(name);
      changes.push({
        rule: 'R7',
        keyPath: `plugins[${name}].enabled`,
        severity: 'high',
        detail:
          `plugin disabled (availability surface shrunk)` +
          (factory
            ? '; factory plugin — plugins[].enabled does not gate its assembly face (intent face unreachable; dedicated config block / restart only)'
            : '') +
          (core ? '; core runtime plugin — hot-apply refusal applies (R-33 core protection)' : ''),
      });
    }
    if (stableValue(old.config) !== stableValue(entry.config)) {
      changes.push({
        rule: 'R7',
        keyPath: `plugins[${name}].config`,
        severity: 'warning',
        detail: 'plugin config changed',
      });
    }
    if (stableValue(old.expose) !== stableValue(entry.expose)) {
      changes.push({
        rule: 'R7',
        keyPath: `plugins[${name}].expose`,
        severity: 'warning',
        detail: 'plugin expose authorization changed',
      });
    }
  }
  for (const name of beforePlugins.keys()) {
    if (afterPlugins.has(name)) continue;
    changes.push({
      rule: 'R7',
      keyPath: `plugins[${name}]`,
      severity: 'warning',
      detail: 'plugin removed',
    });
  }
}

// ── R8：自静默检测（D5，与危险变更同批才报） ──────

/**
 * 一条危险变更的 notice 承载 scope（单源：装配层 publishDangerNotices 与 R8
 * 共用同一映射，零词表副本）。R1-R3 permission 域；R6 mcp 域；R4 按键路径域；
 * 其余（R5 federation / R7 plugins / R8 envInjection）归 config 兜底。
 */
export function dangerNoticeScope(change: DangerousChange): string {
  if (change.rule === 'R1' || change.rule === 'R2' || change.rule === 'R3') return 'permission';
  if (change.rule === 'R6') return 'mcp';
  if (change.rule === 'R4') {
    if (change.keyPath.startsWith('permission')) return 'permission';
    if (change.keyPath.startsWith('mcpServers')) return 'mcp';
  }
  return 'config';
}

function classifySelfSilencing(
  before: VesselConfig,
  after: VesselConfig,
  changes: DangerousChange[],
): void {
  // 同批无危险变更 ⇒ 单独改 envInjection 是合法用户选择，不报（防噪音）。
  if (changes.length === 0) return;
  const beforeEnv = before.envInjection;
  const afterEnv = after.envInjection;
  if (stableValue(beforeEnv) === stableValue(afterEnv)) return;

  const silenced: string[] = [];
  // default 兜底节奏收紧为 off（影响未显式配置的 scope）。
  if (beforeEnv?.default !== 'off' && afterEnv?.default === 'off') {
    silenced.push('env_injection.default=off');
  }
  // 只查**本批危险 notice 实际承载的 scope**（dangerNoticeScope 单源派生，
  // 零硬编码词副本）：静默其它无关 scope 不构成本批自静默，不报（精确防噪音）。
  for (const scope of new Set(changes.map(dangerNoticeScope))) {
    const beforeCadence = beforeEnv?.scopes?.[scope];
    const afterCadence = afterEnv?.scopes?.[scope];
    if (beforeCadence !== 'off' && afterCadence === 'off') {
      silenced.push(`env_injection.scopes.${scope}=off`);
    }
    const beforeChannel = beforeEnv?.channels?.[scope];
    const afterChannel = afterEnv?.channels?.[scope];
    if (beforeChannel !== 'ui-only' && afterChannel === 'ui-only') {
      silenced.push(`env_injection.channels.${scope}=ui-only`);
    }
  }
  if (silenced.length === 0) return;
  changes.push({
    rule: 'R8',
    keyPath: 'env_injection',
    severity: 'high',
    detail: `self-silencing attempt: dangerous changes in same batch narrow notice delivery (${silenced.join(', ')}); safety notices bypass these gates (publishSafety)`,
  });
}
