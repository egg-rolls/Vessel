/**
 * 直写归属关联器（q-config-backup-3f-hardening ③-e，probe §2 设计权威）。
 *
 * 舰队内工具事件关联（选项 C）：watch 检测到变更时，回看事件流近期
 * `tool.call.started`（write/edit 的 path 参数 == configPath；bash 命令文本含
 * configPath——启发式），时间窗 [mtime-δ, detectedAt]。覆盖主威胁 A1（舰队内
 * 成员经工具面直写 config 绕过 RPC）；舰队外外部写（A2）诚实 unknown。
 *
 * **分级铁律（A3 / main 硬约束 e）**：启发式永不冒充确证——
 * - 单候选 ⇒ confidence `heuristic`（措辞必须带「疑似」）；
 * - 多候选 ⇒ **全列** candidates，不挑一个冒充确证；
 * - 零候选 ⇒ `unknown-external` + confidence `unknown`（绝不猜）。
 *
 * **装配层落点（②-b）**：本模块是纯函数（事件快照进、归属出），watch 模块保持
 * 纯 fs 语义零新依赖；事件回看 / mtime 读取 / 自写标记都在装配层（cli.ts watch
 * 接线处，与 validate/apply/notify 注入同风格）。
 *
 * **诚实降级（L-041）**：事件流是长驻环形缓冲非历史——回看窗起点早于缓冲最旧
 * 事件时 windowDegraded=true，零候选的 unknown 是「证据不全的未知」而非「确证
 * 无舰队内写者」。δ 缺省 2s【待测：canary 直写验程实测窗口】；bash 路径提取是
 * 命令文本子串匹配，误报率【待测】（cat/grep 提及路径也命中——heuristic 分级
 * 已诚实标注，消费方不得当确证）。
 *
 * **隐私边界（probe §2.4）**：只记 session/runId + 工具名，绝不记 bash 命令全文/
 * 参数值（可能含 secret，isSensitiveKey 同精神）。
 *
 * @module vessel/config-attribution
 */

import * as path from 'node:path';
import type { ConfigBackupAttribution } from '../../packages/config/src/index';

/** 关联窗缺省（毫秒）：δ=2s【待测：canary 直写验程实测回填】。 */
export const ATTRIBUTION_WINDOW_MS = 2_000;

/** 事件回看的最小形状（RunEvent 结构子集；装配层喂 events.getHistory() 快照）。 */
export interface ToolEventLike {
  type: string;
  ts: number;
  run_id?: string;
  data?: Record<string, unknown>;
}

export interface CorrelateConfigWriteInput {
  /** 被监听的 config 绝对路径。 */
  configPath: string;
  /** watch 检测趟的时刻（Date.now()）。 */
  detectedAt: number;
  /** 文件 mtime（毫秒）；缺省用 detectedAt（读不到 mtime 的降级口径）。 */
  mtimeMs?: number;
  /** 事件流快照（时间升序；装配层 getHistory() 传入）。 */
  events: readonly ToolEventLike[];
  /** 关联窗覆盖（缺省 ATTRIBUTION_WINDOW_MS）。 */
  windowMs?: number;
}

/** 路径归一（跨 WSL/Windows 形态：/mnt/d/… ≡ D:/…；分隔符统一；win32 大小写不敏感）。 */
function normalizePath(value: string): string {
  let text = value.replace(/\\/g, '/').trim();
  const wsl = /^\/mnt\/([a-z])\//i.exec(text);
  if (wsl !== null) text = `${(wsl[1] ?? '').toLowerCase()}:/${text.slice('/mnt/x/'.length)}`;
  const resolved = path.resolve(text);
  const normalized = resolved.replace(/\\/g, '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * 命令文本归一（bash 子串匹配用）：**不做 path.resolve**（命令不是纯路径），
 * 全局替换 /mnt/<盘>/ → <盘>:/（WSL 形态可能出现在命令任意位置），win32 大小写不敏感。
 */
function normalizeCommandText(value: string): string {
  let text = value.replace(/\\/g, '/');
  text = text.replace(/\/mnt\/([a-z])\//gi, (_match, drive: string) => `${drive.toLowerCase()}:/`);
  return process.platform === 'win32' ? text.toLowerCase() : text;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** 一条疑似候选（隐私边界：只有身份 + 工具名，零参数值）。 */
interface Candidate {
  session?: string;
  runId?: string;
  tool?: string;
}

/**
 * 工具事件是否指向 configPath（write/edit 精确路径匹配；bash 命令文本子串——
 * 启发式，误报由 heuristic 分级诚实承载）。
 */
function eventTargetsConfig(event: ToolEventLike, configNormalized: string): boolean {
  const data = event.data ?? {};
  const tool = readString(data.tool_name);
  if (tool === undefined) return false;
  const args = data.arguments ?? data.args;
  if (tool === 'write' || tool === 'edit') {
    const target = readString((args as Record<string, unknown> | undefined)?.path);
    return target !== undefined && normalizePath(target) === configNormalized;
  }
  if (tool === 'bash') {
    const command = readString((args as Record<string, unknown> | undefined)?.command);
    if (command === undefined) return false;
    // 命令文本含 config 路径（任一形态）即疑似——子串匹配是启发式【待测误报率】。
    return normalizeCommandText(command).includes(configNormalized);
  }
  return false;
}

/**
 * 关联一次 config 变更的写归属（纯函数；输入事件快照不被修改）。
 * 装配层在 watch 检测趟调用；RPC 自写回声由装配层自写标记先行拦截（不走本函数）。
 */
export function correlateConfigWrite(input: CorrelateConfigWriteInput): ConfigBackupAttribution {
  const windowMs = input.windowMs ?? ATTRIBUTION_WINDOW_MS;
  const anchor = input.mtimeMs ?? input.detectedAt;
  const windowStart = anchor - windowMs;
  const windowEnd = input.detectedAt;
  const configNormalized = normalizePath(input.configPath);

  // L-041 诚实降级：缓冲最旧事件晚于窗起点 ⇒ 窗口覆盖不全（证据不全的未知）。
  const oldest = input.events.length > 0 ? input.events[0]?.ts : undefined;
  const windowDegraded = oldest === undefined || oldest > windowStart;

  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  for (const event of input.events) {
    if (event.type !== 'tool.call.started') continue;
    if (event.ts < windowStart || event.ts > windowEnd) continue;
    if (!eventTargetsConfig(event, configNormalized)) continue;
    const data = event.data ?? {};
    const session = readString(data.session_id);
    const runId = readString(data.run_id) ?? event.run_id;
    const tool = readString(data.tool_name);
    const candidate: Candidate = {
      ...(session !== undefined ? { session } : {}),
      ...(runId !== undefined ? { runId } : {}),
      ...(tool !== undefined ? { tool } : {}),
    };
    // 同身份同工具去重（一个写者多次工具调用 = 一个候选）。
    const key = `${candidate.session ?? ''}|${candidate.runId ?? ''}|${candidate.tool ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(candidate);
  }

  if (candidates.length === 0) {
    return {
      kind: 'unknown-external',
      confidence: 'unknown',
      windowMs,
      ...(windowDegraded ? { windowDegraded: true } : {}),
    };
  }
  if (candidates.length === 1) {
    const only = candidates[0] as Candidate;
    return {
      kind: 'member-tool',
      confidence: 'heuristic',
      ...only,
      windowMs,
      ...(windowDegraded ? { windowDegraded: true } : {}),
    };
  }
  // 多候选全列（A3：不挑一个冒充确证）；摘要字段缺省，消费方逐候选带「疑似」。
  return {
    kind: 'member-tool',
    confidence: 'heuristic',
    candidates,
    windowMs,
    ...(windowDegraded ? { windowDegraded: true } : {}),
  };
}

/**
 * 归属 → 人类可读摘要行（notice 措辞分级，②-e 强制「疑似」分级词）。
 * 纯函数；装配层合流危险 notice / watch 变更 notice 共用。
 */
export function describeAttribution(attribution: ConfigBackupAttribution): string {
  if (attribution.kind === 'unknown-external') {
    const degraded = attribution.windowDegraded === true ? ' (event window degraded)' : '';
    return `writer unknown${degraded} — no fleet tool event matched; external direct write or unrecorded path`;
  }
  if (attribution.kind === 'member-tool') {
    const fmt = (c: { session?: string; runId?: string; tool?: string }): string =>
      [
        c.tool ?? 'tool',
        c.session !== undefined ? `session ${c.session}` : undefined,
        c.runId !== undefined ? `run ${c.runId}` : undefined,
      ]
        .filter((part) => part !== undefined)
        .join(', ');
    if (attribution.candidates !== undefined && attribution.candidates.length > 0) {
      return `suspected member-tool write (heuristic, ${attribution.candidates.length} candidates): ${attribution.candidates.map(fmt).join(' | ')}`;
    }
    return `suspected member-tool write (heuristic): ${fmt(attribution)}`;
  }
  if (attribution.kind === 'rpc') {
    const caller = [
      attribution.agent !== undefined ? `agent ${attribution.agent}` : undefined,
      attribution.session !== undefined ? `session ${attribution.session}` : undefined,
    ]
      .filter((part) => part !== undefined)
      .join(', ');
    return caller === '' ? 'RPC write (caller identity not recorded)' : `RPC write (${caller})`;
  }
  return `${attribution.kind} write (this process)`;
}
