/**
 * `vessel session composition [--id <session>] [--limit <n>] [--json]`
 * （AX 自服务 · 自观组 · O8 AI-first parity G3）。
 *
 * 只读包装既有 RPC `sessions.composition`（permission read）：请求视图 token
 * 按成分分解（固定键集复用 core `context/composition.ts` 的
 * `COMPOSITION_COMPONENT_KEYS`，勿本地另抄；composition-assistant-split 起 14 键，
 * 旧快照缺新键显示 `—`），回答「窗口被什么占据」。
 * 顺序新 → 旧；无数据 = 空数组（exit 0，非错误）；端口缺省 ⇒ not_supported
 * （可读错误 exit 1，提示旧装配，不谎报空数据）。
 *
 * 缺省身份链（与 status 同口径，**复用**其解析 helper，不另造解析）：显式 `--id` >
 * env `VESSEL_SESSION_ID`（trim 非空）> operator `resolveCallerSessionId`（main
 * primary body）。env 命中跳过 `agents.list`；脏 env ⇒ not_found 可读错误点名
 * VESSEL_SESSION_ID，绝不回落 main。授权由 gateway 权限链判定，本命令不绕过。
 * 不 bootstrap、不获取 tenant 写锁、不输出 token / 密钥。
 *
 * @module vessel/session-composition-command
 */

import { COMPOSITION_COMPONENT_KEYS } from '../../../../packages/core/src/context/composition';
import { t } from '../../../i18n';
import { RpcClientError } from '../../../rpc';
import {
  type ControlPlaneTarget,
  type ControlPlaneTargetOptions,
  resolveControlPlaneTarget,
} from '../../control-plane-target';
import { ui } from '../../output';
import { resolveCallerSessionId, resolveFlagOrEnvSessionId } from './session-status-command';

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface SessionCompositionCommandOptions extends ControlPlaneTargetOptions {
  json?: boolean;
  /** 显式会话 id；缺省＝env VESSEL_SESSION_ID（trim 非空）> operator main primary body。 */
  id?: string;
  /** 回看最近几次请求（1..100，spec 闸越界报错）；缺省随 RPC 缺省 = 1。 */
  limit?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pickString(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function pickNumber(record: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = record?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function formatShare(share: number | undefined): string {
  return share === undefined ? '—' : `${(share * 100).toFixed(1)}%`;
}

/**
 * 成分表：固定键集（core `COMPOSITION_COMPONENT_KEYS`）缺键显示 `—`；未知键
 * additive 容忍（一并渲染不崩）。排序按 tokens 降序（缺值排尾）；share 渲染为百分比。
 */
function componentRows(components: Record<string, unknown>): string[] {
  const entries = new Map<string, Record<string, unknown> | undefined>();
  for (const key of COMPOSITION_COMPONENT_KEYS) entries.set(key, undefined);
  for (const [key, value] of Object.entries(components)) {
    entries.set(key, isRecord(value) ? value : undefined);
  }
  const rows = [...entries.entries()].map(([key, value]) => ({
    key,
    tokens: pickNumber(value, 'tokens'),
    count: pickNumber(value, 'count'),
    share: pickNumber(value, 'share'),
  }));
  rows.sort((a, b) => (b.tokens ?? -1) - (a.tokens ?? -1));
  const header = [
    t('sessionComposition.component').padEnd(20),
    t('sessionComposition.tokens').padStart(8),
    t('sessionComposition.count').padStart(7),
    t('sessionComposition.share').padStart(8),
  ].join('');
  const lines = [`  ${header}`];
  for (const row of rows) {
    const tokens = row.tokens === undefined ? '—' : String(row.tokens);
    const count = row.count === undefined ? '—' : String(row.count);
    lines.push(
      `  ${row.key.padEnd(20)}${tokens.padStart(8)}${count.padStart(7)}${formatShare(row.share).padStart(8)}`,
    );
  }
  return lines;
}

/** 单条快照一屏块：at/model/total/corrected/context_max/message_count + 成分表。 */
function renderSnapshot(snapshot: Record<string, unknown>, index: number): string[] {
  const lines: string[] = [];
  const at = pickNumber(snapshot, 'at');
  const header = `${t('sessionComposition.snapshot')} #${index + 1}`;
  lines.push(ui.section(at !== undefined ? `${header} · ${new Date(at).toISOString()}` : header));
  lines.push(ui.kv(t('sessionComposition.model'), pickString(snapshot, 'model') ?? '—', 12));
  lines.push(
    ui.kv(t('sessionComposition.total'), String(pickNumber(snapshot, 'total_tokens') ?? '—'), 12),
  );
  const corrected = pickNumber(snapshot, 'corrected_tokens');
  if (corrected !== undefined) {
    lines.push(ui.kv(t('sessionComposition.corrected'), String(corrected), 12));
  }
  const contextMax = pickNumber(snapshot, 'context_max');
  if (contextMax !== undefined) {
    lines.push(ui.kv(t('sessionComposition.contextMax'), String(contextMax), 12));
  }
  lines.push(
    ui.kv(
      t('sessionComposition.messages'),
      String(pickNumber(snapshot, 'message_count') ?? '—'),
      12,
    ),
  );
  const components = isRecord(snapshot.components) ? snapshot.components : {};
  lines.push(...componentRows(components));
  return lines;
}

/** RPC 调用 + 错误映射：not_found/not_supported 可读文案，其余原样上抛不吞。 */
async function requestComposition(
  target: ControlPlaneTarget,
  sessionId: string,
  limit: number | undefined,
  resolvedFrom: 'flag' | 'env' | 'main-agent',
): Promise<{ ok: true; snapshots: unknown[] } | { ok: false; error: CommandResult }> {
  let result: unknown;
  try {
    result = await target.request('sessions.composition', {
      session_id: sessionId,
      ...(limit !== undefined ? { limit } : {}),
    });
  } catch (error) {
    if (error instanceof RpcClientError && error.code === 'not_found') {
      return {
        ok: false,
        error: {
          exitCode: 1,
          stdout: '',
          stderr: t(
            resolvedFrom === 'env' ? 'sessionStatus.notFoundEnv' : 'sessionStatus.notFound',
            { id: sessionId },
          ),
        },
      };
    }
    if (error instanceof RpcClientError && error.code === 'not_supported') {
      return {
        ok: false,
        error: { exitCode: 1, stdout: '', stderr: t('sessionComposition.notAvailable') },
      };
    }
    return {
      ok: false,
      error: {
        exitCode: 1,
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
      },
    };
  }
  const record = isRecord(result) ? result : undefined;
  if (record === undefined || !Array.isArray(record.snapshots)) {
    return {
      ok: false,
      error: { exitCode: 1, stdout: '', stderr: t('sessionComposition.notAvailable') },
    };
  }
  return { ok: true, snapshots: record.snapshots };
}

/**
 * `vessel session composition`：人类输出走海洋绿样式，`--json` 原样透传
 * `{snapshots}`（机器可消费，无 ANSI）。空数组 ⇒ exit 0 非错误。
 */
export async function sessionCompositionCommand(
  options: SessionCompositionCommandOptions = {},
): Promise<CommandResult> {
  const json = options.json === true;
  const resolved = await resolveControlPlaneTarget(options);
  if (!resolved.ok) {
    return { exitCode: 1, stdout: '', stderr: resolved.error };
  }
  const target = resolved.target;
  try {
    // ── 1. 会话 id：显式 --id > env VESSEL_SESSION_ID > operator 缺省（main primary body）──
    const env = options.env ?? process.env;
    const explicit = resolveFlagOrEnvSessionId(options.id, env.VESSEL_SESSION_ID);
    let sessionId = explicit.sessionId;
    const resolvedFrom = explicit.resolvedFrom;
    if (sessionId === undefined) {
      let agentsResult: unknown;
      try {
        agentsResult = await target.request('agents.list', {});
      } catch (error) {
        return {
          exitCode: 1,
          stdout: '',
          stderr: error instanceof Error ? error.message : String(error),
        };
      }
      sessionId = resolveCallerSessionId(agentsResult);
      if (sessionId === undefined) {
        return { exitCode: 1, stdout: '', stderr: t('sessionStatus.noMain') };
      }
    }
    // ── 2. RPC（limit 缺省不传 = RPC 缺省 1；越界已在 spec 闸报错不静默截断）──
    const fetched = await requestComposition(target, sessionId, options.limit, resolvedFrom);
    if (!fetched.ok) return fetched.error;
    const snapshots = fetched.snapshots;
    if (json) {
      return { exitCode: 0, stdout: JSON.stringify({ snapshots }, null, 2), stderr: '' };
    }
    // ── 3. 人类输出：无快照如实渲染 exit 0；有则最近 N 次逐块（新 → 旧）──
    const lines: string[] = [];
    lines.push(ui.title(t('sessionComposition.title')));
    lines.push(ui.rule(48));
    lines.push(ui.kv(t('sessionStatus.session'), sessionId, 12));
    if (snapshots.length === 0) {
      lines.push(t('sessionComposition.empty'));
    } else {
      snapshots.forEach((snapshot, index) => {
        if (isRecord(snapshot)) lines.push(...renderSnapshot(snapshot, index));
      });
    }
    lines.push(
      ui.kv(
        t('sessionComposition.source'),
        `${target.baseUrl}${target.instance !== undefined ? ` (${target.instance})` : ''}`,
        12,
      ),
    );
    return { exitCode: 0, stdout: lines.join('\n'), stderr: '' };
  } finally {
    await target.close().catch(() => undefined); // benign: 探针客户端关闭，失败不掩盖结果。
  }
}
