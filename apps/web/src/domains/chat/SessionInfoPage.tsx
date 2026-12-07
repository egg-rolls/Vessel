/**
 * 会话信息整页（q-session-detail-card S5 · 设计稿 D3-D6）：
 * 入口 = 会话卡 ⋯ 菜单第 3 项「查看信息」；桌面主区整页（≥1180 两栏）/ 移动整页（非弹层）。
 *
 * 数据口径（§2.4）：头部 + 基础信息先用内存 `SessionInfo` 立即渲染；
 * `sessions.get`（元数据小窗口）补②模型⑦最近运行⑧最近错误；组成区独立降级。
 * 地址副行复用会话卡四级第二行同一批事实（session.agent 主路径 + roster 反查回落），
 * 不新增第二套反查；查不到地址 ⇒ 不画副行（S8）。
 */

import { type CSSProperties, useEffect, useId, useRef, useState } from 'react';
import { StatusGlyph, statusLabel } from '../../components/StatusChip';
import { useToast } from '../../components/ToastProvider';
import { Tooltip } from '../../components/Tooltip';
import { formatBytes, formatTimestamp, formatTokenCount, relativeTime } from '../../format';
import type { GatewayClient } from '../../gateway/client';
import { GatewayHttpError } from '../../gateway/node/protocol';
import type { SessionInfo, SessionPlaceholder } from '../../gateway/types';
import { t } from '../../i18n';
import { useDepthColor } from '../../state/depth-color';
import { sessionTitle } from '../../state/sessions';
import { resourceData } from '../../state/useResource';
import { useConfigStoreApi } from '../../stores/useConfigStoreApi';
import { errorMessage } from './errors';
import { savedBytesOf, summaryLowerBoundCount } from './projection';
import { SessionCompositionSection } from './SessionCompositionSection';
import { useSessionInfo } from './useSessionInfo';

/** 时间行：绝对时间（本地）+ 相对时间括注（原型 fmtTimeRel 同读法，生产 helper 单源）。 */
function timeCell(ts: number | undefined): string {
  if (ts === undefined) return '';
  const rel = relativeTime(ts);
  const abs = formatTimestamp(ts);
  return rel ? `${abs}（${t(rel.key, 'params' in rel ? rel.params : {})}）` : abs;
}

/** run_id 中间截断（D6c：头 12 尾 6，title 给全值）。 */
function midTrunc(value: string, head: number, tail: number): string {
  if (value.length <= head + tail + 1) return value;
  return `${value.slice(0, head)}…${value.slice(value.length - tail)}`;
}

/**
 * M1a 投影模式 token → 人话标签键（四档全显示不隐藏；术语沿既有 proj 文案口径）。
 * 未知 token 不在此表 ⇒ 原样 mono＋「未知」标记（不猜语义、不隐藏）。
 */
const PROJECTION_MODE_LABEL_KEY: Record<string, string> = {
  placeholder: 'chat.sessionInfo.projectionMode.placeholder',
  passthrough: 'chat.sessionInfo.projectionMode.passthrough',
  archive_notice: 'chat.sessionInfo.projectionMode.archive_notice',
  externalize: 'chat.sessionInfo.projectionMode.externalize',
};

/**
 * 仅 archive_notice／externalize／未知 token 追加一行静音注记（lead 闸1 预裁·方案 C）；
 * placeholder／passthrough 不加注记（避免噪音）。来源位（legacy/声明）未下发 ⇒ 不标会话级/缺省。
 */
function projectionModeNoteKey(mode: string): string | undefined {
  if (mode === 'archive_notice') return 'chat.sessionInfo.projectionModeNote.archive_notice';
  if (mode === 'externalize') return 'chat.sessionInfo.projectionModeNote.externalize';
  if (PROJECTION_MODE_LABEL_KEY[mode] === undefined) {
    return 'chat.sessionInfo.projectionModeNote.unknown';
  }
  return undefined;
}

/**
 * config.get 快照 context.* 字段读取（camelCase 优先、snake_case 兜底，沿
 * state/auth-settings.readPath 双格式惯例）。**只读既有 config 快照，零新增 RPC、不推导**；
 * 键缺省 ⇒ undefined ⇒ 不画行（main 硬约束2：未读到就不画行，不自行填默认）。
 */
function contextField(
  ctx: Record<string, unknown> | undefined,
  camel: string,
  snake: string,
): unknown {
  if (ctx === undefined) return undefined;
  const value = ctx[camel];
  return value !== undefined ? value : ctx[snake];
}

/** ADR-108 批 1：占位开关行键（契约概念 = 投影 projection；UI 术语 = 上下文压缩/占位）。 */
type ProjKey = 'toolResults' | 'thinking';
const PROJ_KEYS: readonly ProjKey[] = ['toolResults', 'thinking'];
/** 有效默认（core 语义：子键缺省 ⇒ 回落默认；工具结果开／思考块关）。 */
const PROJ_DEFAULTS: Record<ProjKey, boolean> = { toolResults: true, thinking: false };
/** 行标签键（失败带含行名复用行标签键，S-3 不另立键）。 */
const PROJ_LABEL_KEY: Record<ProjKey, string> = {
  toolResults: 'chat.sessionInfo.projToolResults',
  thinking: 'chat.sessionInfo.projThinking',
};
/** 开关描述键（常驻元素供 aria-describedby；桌面 Tooltip 同文案，移动行内可见）。 */
const PROJ_DESC_KEY: Record<ProjKey, string> = {
  toolResults: 'chat.sessionInfo.projToolResultsDesc',
  thinking: 'chat.sessionInfo.projThinkingDesc',
};
/** 锁定原因码 → 文案键（后端枚举三码＋未知兜底；客户端不推断，不消费 projection_locked）。 */
function projLockedTextKey(reason: string): string {
  if (reason === 'projection_mode_passthrough') return 'chat.sessionInfo.projLockedPassthrough';
  if (reason === 'session_closed') return 'chat.sessionInfo.projLockedClosed';
  if (reason === 'parent_constraint') return 'chat.sessionInfo.projLockedParent';
  return 'chat.sessionInfo.projLockedGeneric';
}

export function SessionInfoPage({
  session,
  onBack,
  mobile = false,
  client,
  epoch,
  agentAddresses,
  agentAddressesById,
  agentLabels,
  agentRetiredLabels,
  agentDepths,
  agentRoles,
}: {
  session: SessionInfo;
  onBack: () => void;
  /** ≤680 移动整页（mobile-page 范式）；桌面主区整页。 */
  mobile?: boolean;
  client: GatewayClient;
  epoch: number;
  agentAddresses?: ReadonlyMap<string, string>;
  agentAddressesById?: ReadonlyMap<string, { node: string; team?: string }>;
  agentLabels?: ReadonlyMap<string, string>;
  agentRetiredLabels?: ReadonlyMap<string, string>;
  agentDepths?: ReadonlyMap<string, number>;
  agentRoles?: ReadonlyMap<string, 'member' | 'temporary'>;
}) {
  const toast = useToast();
  const { hueOf } = useDepthColor();
  const title = sessionTitle(session);
  const data = useSessionInfo(client, session.session_id, epoch);
  const { detail, detailState } = data;
  // S4 loading 两子态：get 未回 ⇒ 隐藏②模型⑦最近运行⑧最近错误（三者皆 get 来源）。
  const getPending = detailState === 'pending';
  // ②模型：最近一次有 model 的快照（RPC 序新→旧）→ system_context.model → 不显示该行。
  const model =
    data.snapshots.find((snap) => snap.model !== undefined)?.model ?? detail?.system_context?.model;
  const messageCount = detail?.messages_total ?? session.message_count;

  // ── M1a 五组只读增强：只准既有 RPC 读数（config.get context.* ＋ sessions.get detail），不推导 ──
  // 全局压缩配置只读快照（useConfigStoreApi 既有 config.get；缺键 ⇒ 不画行，不自行填默认）。
  const { config: configResource } = useConfigStoreApi();
  const configRoot = resourceData(configResource)?.config;
  const contextConfig =
    typeof configRoot?.context === 'object' && configRoot.context !== null
      ? (configRoot.context as Record<string, unknown>)
      : undefined;
  const autoCompactRaw = contextField(contextConfig, 'autoCompact', 'auto_compact');
  const autoCompact = typeof autoCompactRaw === 'boolean' ? autoCompactRaw : undefined;
  const compactThresholdRaw = contextField(contextConfig, 'compactThreshold', 'compact_threshold');
  const compactThreshold =
    typeof compactThresholdRaw === 'number' && Number.isFinite(compactThresholdRaw)
      ? compactThresholdRaw
      : undefined;
  const whitelistRaw = contextField(contextConfig, 'toolResultWhitelist', 'tool_result_whitelist');
  // 键缺省（undefined）⇒ 不画行；显式 [] ⇒ 关闭；显式列表 ⇒ 自定义（整体替换，不合并）。
  const whitelist = Array.isArray(whitelistRaw) ? whitelistRaw : undefined;
  const whitelistRules = (whitelist ?? []).filter(
    (rule): rule is { tool: string; action?: string } =>
      typeof rule === 'object' &&
      rule !== null &&
      typeof (rule as { tool?: unknown }).tool === 'string',
  );
  // 投影模式：sessions.get body.session 直读（不推导）；缺省 ⇒ 不画行。
  const projectionMode = detail?.projection_mode;
  // 最近消息：detail 优先、内存 SessionInfo 兜底（同 messageCount 口径）；缺省 ⇒ 不画行。
  const lastMessage = detail?.last_message ?? session.last_message;
  // 状态：detail 优先、内存兜底；statusLabel 给文字（非仅色）。
  const status = detail?.status ?? session.status;
  // 投影汇总：缺省 = 无任何被投影条目（服务端 total>0 才下发）⇒ 不画行；净值走 savedBytesOf clamp。
  const projectionSummary = detail?.projection_summary;
  // 零行分组不渲染（canary 同步窗目视 2026-12-07：无 projection_summary 时「用量」只剩标题＝空卡片）：
  // 「用量」组仅含投影汇总行，整组随该行存在与否；「运行」组三行全为条件行，同理用 hasRunRows 守卫。
  const hasRunRows =
    !getPending &&
    (detail?.run_id !== undefined ||
      detail?.completed_at !== undefined ||
      (detail?.error !== undefined && detail.error !== ''));

  // ── ADR-108 批 1：「上下文压缩」子块（三档绘制＋两开关；设计稿 D1-D9）──
  // 能力/存储/锁定只读信封字段（useSessionInfo 只读通道；不入 SessionDetail）。
  const { projection } = data;
  const projSupported = projection.placeholder_supported === true;
  const projPlaceholder = projection.placeholder;
  // 入口行「设置」本地展开（首写前；服务端仍档②）。
  const [projExpanded, setProjExpanded] = useState(false);
  // 乐观翻转值（pending 行不被 sessions.get 重读覆盖：乐观值优先于信封存储值）。
  const [projOptimistic, setProjOptimistic] = useState<Partial<Record<ProjKey, boolean>>>({});
  // 写成功落定值（update result 生效值）：优先于信封旧值，重读落定后清（防成功瞬间旧值闪烁）。
  const [projSettled, setProjSettled] = useState<Partial<Record<ProjKey, boolean>>>({});
  const [projPending, setProjPending] = useState<Partial<Record<ProjKey, boolean>>>({});
  // 逐行失败带（含行名；forbidden 子态无重试、开关保持可操作）；reset=true ⇒ 重试重发 null。
  const [projFails, setProjFails] = useState<
    Partial<Record<ProjKey, { code: string; message: string; reset?: boolean }>>
  >({});
  const [projResetPending, setProjResetPending] = useState(false);
  // 写拒 placeholder_locked ⇒ 即时转 locked（reason 取 error.details）；重读落定后
  // 以读侧单源为准（projection 变化 ⇒ 清本地 override）。
  const [projWriteLocked, setProjWriteLocked] = useState<{ reason: string } | null>(null);
  const projId = useId();
  const projFirstSwitchRef = useRef<HTMLButtonElement>(null);
  const projSetupRef = useRef<HTMLButtonElement>(null);
  const projFocusSetupRef = useRef(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: projection 身份变化 = 重读落定触发器（清写拒 locked 本地 override 与 settled 落定值，以读侧单源为准）
  useEffect(() => {
    setProjWriteLocked(null);
    setProjSettled({});
  }, [projection]);
  // 展开后焦点移至首枚开关（D7 焦点管理）。
  useEffect(() => {
    if (projExpanded) projFirstSwitchRef.current?.focus();
  }, [projExpanded]);
  // 恢复默认发 null 回入口行后焦点回「设置」钮（D7）。
  useEffect(() => {
    if (projFocusSetupRef.current && projPlaceholder === undefined) {
      projFocusSetupRef.current = false;
      projSetupRef.current?.focus();
    }
  }, [projPlaceholder]);

  const projLocked = projection.placeholder_locked ?? projWriteLocked ?? undefined;
  /** 有效值 = 乐观值 ?? result 落定值 ?? 存储子键 ?? 默认（显式值与缺省值仅靠 note 区分）。 */
  const projEffective = (key: ProjKey): boolean =>
    projOptimistic[key] ?? projSettled[key] ?? projPlaceholder?.[key] ?? PROJ_DEFAULTS[key];
  // 三档：supported!==true ⇒ 都不画；supported && placeholder undefined && !展开 ⇒ 入口行；否则完整子块。
  const projSwitchForm = projSupported && (projPlaceholder !== undefined || projExpanded);
  const projAnyPending = projPending.toolResults === true || projPending.thinking === true;
  // 工具侧 meta 与组成区同源（最新快照 index 0，不另起 RPC）；任一缺 ⇒ 不画（缺字段不画，不写 0）。
  const projLatestSnap = data.snapshots[0];
  const projToolCount = projLatestSnap?.components.tool_placeholders?.count;
  const projToolSaved = projLatestSnap?.cleared_saved_tokens;
  const projToolMetaReady = projToolCount !== undefined && projToolSaved !== undefined;
  const projToolOriginal = projLatestSnap?.cleared_original_tokens;
  // D6/B-3 条件移除：子块已画 且 工具 meta 已画 ⇒ 组成区节省脚注不画（否则保留现态承载）。
  const hideClearedFootnote = projSwitchForm && projToolMetaReady;

  /** 切换写：恒携两子字段当前有效值（整体替换语义，防静默重置另一开关，B-2）。
   * 任一行 pending 即拒写：防另一行把未确认乐观值跨行一并持久化。 */
  const projWrite = (key: ProjKey, next: boolean) => {
    if (projAnyPending || projLocked !== undefined) return;
    const payload: SessionPlaceholder = {
      toolResults: key === 'toolResults' ? next : projEffective('toolResults'),
      thinking: key === 'thinking' ? next : projEffective('thinking'),
    };
    setProjOptimistic((v) => ({ ...v, [key]: next }));
    setProjPending((v) => ({ ...v, [key]: true }));
    setProjFails((v) => ({ ...v, [key]: undefined }));
    client
      .updateSessionPlaceholder(session.session_id, payload)
      .then((result) => {
        setProjOptimistic((v) => ({ ...v, [key]: undefined }));
        setProjPending((v) => ({ ...v, [key]: undefined }));
        // 写成功以 result 生效值落定（整体替换回读）；重读排在 settle 之后
        // （update result 不带 placeholder_supported ⇒ 仍须重读 sessions.get）。
        setProjSettled({
          toolResults: result.placeholder?.toolResults ?? PROJ_DEFAULTS.toolResults,
          thinking: result.placeholder?.thinking ?? PROJ_DEFAULTS.thinking,
        });
        data.retryDetail();
      })
      .catch((error: unknown) => {
        // 回滚服务端值（清乐观值 ⇒ 有效值回落信封存储值）。
        setProjOptimistic((v) => ({ ...v, [key]: undefined }));
        setProjPending((v) => ({ ...v, [key]: undefined }));
        const code = error instanceof GatewayHttpError ? error.code : 'internal';
        if (code === 'placeholder_locked') {
          // 写拒同锁定枚举 ⇒ 转 locked（reason 取 details，与读侧同词表）＋重读核实。
          const details = error instanceof GatewayHttpError ? error.details : undefined;
          const reason =
            typeof details === 'object' &&
            details !== null &&
            typeof (details as { reason?: unknown }).reason === 'string'
              ? (details as { reason: string }).reason
              : 'unknown';
          setProjWriteLocked({ reason });
          data.retryDetail();
          return;
        }
        // forbidden（写侧 RPC 错误码，非锁定枚举）⇒ 行名 alert＋开关保持可操作＋无重试；
        // 其余瞬态 ⇒ 行名 alert＋重试只重发失败行。raw code 不入主表面（人话链 errorMessage）。
        setProjFails((v) => ({ ...v, [key]: { code, message: errorMessage(error) } }));
      });
  };

  /** 恢复默认设置：发 null ⇒ 回读后 placeholder 不存在 ⇒ 回入口行（locked 态不画该钮）。 */
  const projReset = () => {
    if (projResetPending || projAnyPending || projLocked !== undefined) return;
    setProjResetPending(true);
    client
      .updateSessionPlaceholder(session.session_id, null)
      .then(() => {
        setProjResetPending(false);
        setProjExpanded(false);
        setProjOptimistic({});
        setProjSettled({});
        setProjFails({});
        projFocusSetupRef.current = true;
        data.retryDetail();
      })
      .catch((error: unknown) => {
        setProjResetPending(false);
        const code = error instanceof GatewayHttpError ? error.code : 'internal';
        if (code === 'placeholder_locked') {
          const details = error instanceof GatewayHttpError ? error.details : undefined;
          const reason =
            typeof details === 'object' &&
            details !== null &&
            typeof (details as { reason?: unknown }).reason === 'string'
              ? (details as { reason: string }).reason
              : 'unknown';
          setProjWriteLocked({ reason });
          data.retryDetail();
          return;
        }
        // 恢复默认失败：两行逐行列带（整体写失败归属两行；重试重发失败的 null 写）。
        const fail = { code, message: errorMessage(error), reset: true };
        setProjFails({ toolResults: fail, thinking: fail });
      });
  };

  // 四级第二行（与 SessionList 同源口径）：节点地址 → 会话自带归属 → roster 反查 → 退役标签。
  const ownAgent = session.agent;
  const ownAgentName = ownAgent?.name?.trim();
  const agentAddress = agentAddresses?.get(session.session_id);
  const ownAgentAddress = ownAgent === undefined ? undefined : agentAddressesById?.get(ownAgent.id);
  const ownAgentScope =
    ownAgentAddress === undefined
      ? t('team.member.primaryBadge')
      : `${ownAgentAddress.node}:${ownAgentAddress.team ?? t('team.member.primaryBadge')}`;
  const ownAgentTitle =
    agentAddress || ownAgentName === undefined ? undefined : `${ownAgentName}@${ownAgentScope}`;
  const agentLabel =
    agentAddress || ownAgentName ? undefined : agentLabels?.get(session.session_id);
  const retiredLabel =
    agentAddress || ownAgentTitle || agentLabel
      ? undefined
      : agentRetiredLabels?.get(session.session_id);
  const subText = agentAddress ?? ownAgentTitle ?? agentLabel ?? retiredLabel;
  const retired =
    !agentAddress &&
    ((ownAgentTitle !== undefined && ownAgent?.primary !== true) || retiredLabel !== undefined);
  // depth 色相 / temporary opacity 只给现役地址档（退役灰档不加——状态语义优先）。
  const depth = session.agent?.depth ?? agentDepths?.get(session.session_id);
  const depthHue = retired ? undefined : hueOf(depth);
  const role = session.agent?.role ?? agentRoles?.get(session.session_id);
  const subProps = {
    ...(depthHue !== undefined
      ? { 'data-depth': depth, style: { '--depth-h': String(depthHue) } as CSSProperties }
      : {}),
    ...(!retired && role === 'temporary' ? { 'data-role': 'temporary' } : {}),
  };

  const copyId = () => {
    if (!navigator.clipboard?.writeText) {
      toast.error(t('common.clipboardUnsupported'));
      return;
    }
    void navigator.clipboard
      .writeText(session.session_id)
      .then(() => toast.success(t('chat.session.copiedId')))
      .catch((error: unknown) =>
        toast.error(error instanceof Error ? error.message : String(error)),
      );
  };

  /** M1a 运行组：run_id 短显示＋复制全值（沿 copyId 同一剪贴板/Toast 口径）。 */
  const copyRun = (runId: string) => {
    if (!navigator.clipboard?.writeText) {
      toast.error(t('common.clipboardUnsupported'));
      return;
    }
    void navigator.clipboard
      .writeText(runId)
      .then(() => toast.success(t('chat.session.copiedId')))
      .catch((error: unknown) =>
        toast.error(error instanceof Error ? error.message : String(error)),
      );
  };

  return (
    <div className={`session-info-page${mobile ? ' mobile-page' : ''}`}>
      <div className="si-bar">
        <button type="button" className="si-back" onClick={onBack}>
          <span aria-hidden="true">‹</span> {t('chat.sessionInfo.back')}
        </button>
        <span className="si-bar-title">{t('chat.sessionInfo.title')}</span>
      </div>
      <div className="si-body">
        <div className="si-detail">
          <header className="si-head">
            <div className="si-title-row">
              <StatusGlyph status={session.status} showCompleted />
              <h1 className="si-title" title={title}>
                {title}
              </h1>
            </div>
            {subText !== undefined && (
              <span className={`si-sub${retired ? ' is-retired' : ' is-live'}`} {...subProps}>
                {subText}
              </span>
            )}
          </header>
          {/* M1a 五组 IA：左栏堆叠（身份／时间与规模／上下文压缩），右栏＝用量组
              （投影汇总行＋既有组成区复用为上下文用量展示）＋运行组（置末）。
              阅读序 身份→时间规模→上下文压缩→用量→运行（C1 §1，桌面与窄屏一致）。缺省 ≠ 0：缺字段不画该行。 */}
          <div className="si-basic">
            {/* 身份组 */}
            <section className="si-sec">
              <div className="si-sec-head">
                <h2 className="si-sec-title">{t('chat.sessionInfo.secIdentity')}</h2>
              </div>
              <dl className="si-kv">
                <dt>{t('chat.sessionInfo.sessionId')}</dt>
                <dd className="is-wide">
                  <span className="si-with-copy">
                    <span className="si-mono" title={session.session_id}>
                      {midTrunc(session.session_id, 12, 6)}
                    </span>
                    <button
                      type="button"
                      className="si-copy-btn"
                      title={t('chat.session.copyId')}
                      onClick={copyId}
                    >
                      {t('common.copy')}
                    </button>
                  </span>
                </dd>
                {/* 标题来源（title_source 缺失 ⇒ 不画，缺省≠0 既有口径）。 */}
                {session.title_source !== undefined && (
                  <>
                    <dt>{t('chat.sessionInfo.titleSource')}</dt>
                    <dd>{t(`chat.sessionInfo.titleSource.${session.title_source}`)}</dd>
                  </>
                )}
                {!getPending && model !== undefined && (
                  <>
                    <dt>{t('chat.sessionInfo.model')}</dt>
                    <dd>
                      <span className="si-mono si-clamp2" title={model}>
                        {model}
                      </span>
                    </dd>
                  </>
                )}
                {session.branch !== undefined && session.branch !== '' && (
                  <>
                    <dt>{t('chat.sessionInfo.branch')}</dt>
                    <dd>
                      <span className="si-mono si-clamp2" title={session.branch}>
                        {session.branch}
                      </span>
                    </dd>
                  </>
                )}
                {/* 状态：detail 优先、内存兜底；statusLabel 文字承载（非仅色）。 */}
                {status !== undefined && (
                  <>
                    <dt>{t('chat.sessionInfo.status')}</dt>
                    <dd>{statusLabel(status)}</dd>
                  </>
                )}
              </dl>
            </section>
            {/* 时间与规模组（消息数只此一处，C6 由此满足） */}
            <section className="si-sec">
              <div className="si-sec-head">
                <h2 className="si-sec-title">{t('chat.sessionInfo.secTimeSize')}</h2>
              </div>
              <dl className="si-kv">
                {session.started_at !== undefined && (
                  <>
                    <dt>{t('chat.sessionInfo.createdAt')}</dt>
                    <dd>{timeCell(session.started_at)}</dd>
                  </>
                )}
                {session.updated_at !== undefined && (
                  <>
                    <dt>{t('chat.sessionInfo.updatedAt')}</dt>
                    <dd>{timeCell(session.updated_at)}</dd>
                  </>
                )}
                {typeof messageCount === 'number' && (
                  <>
                    <dt>{t('chat.sessionInfo.messageCount')}</dt>
                    <dd>{t('chat.sessionInfo.messageCountValue', { count: messageCount })}</dd>
                  </>
                )}
                {/* 最近消息：截断预览（si-clamp2＋title 全文）；truncated 追加截断标记。 */}
                {lastMessage !== undefined && (
                  <>
                    <dt>{t('chat.sessionInfo.lastMessage')}</dt>
                    <dd>
                      <span className="si-clamp2" title={lastMessage.text}>
                        {lastMessage.text}
                        {lastMessage.truncated && t('chat.sessionInfo.lastMessageTruncated')}
                      </span>
                    </dd>
                  </>
                )}
              </dl>
            </section>
            {/* 上下文压缩组（核心）：只读概览 4 行＋其后原样保留既有「投影」子块（h3，含写开关）。 */}
            <section className="si-sec">
              <div className="si-sec-head">
                <h2 className="si-sec-title">{t('chat.sessionInfo.secCompaction')}</h2>
              </div>
              <dl className="si-kv">
                {/* 投影模式：原始 token（si-mono）＋人话标签并置，四档全显示不隐藏；
                    仅 archive_notice/externalize/未知追加静音注记；不标会话级/缺省（来源位未下发）。 */}
                {projectionMode !== undefined &&
                  (() => {
                    const noteKey = projectionModeNoteKey(projectionMode);
                    const labelKey = PROJECTION_MODE_LABEL_KEY[projectionMode];
                    return (
                      <>
                        <dt>{t('chat.sessionInfo.projectionMode')}</dt>
                        <dd>
                          <span className="si-mono">{projectionMode}</span>{' '}
                          <span>
                            {labelKey !== undefined
                              ? t(labelKey)
                              : t('chat.sessionInfo.projectionMode.unknown')}
                          </span>
                          {noteKey !== undefined && (
                            <div className="si-proj-note">{t(noteKey)}</div>
                          )}
                        </dd>
                      </>
                    );
                  })()}
                {/* 自动压缩：开/关文字（沿 projOn/projOff）＋「继承全局默认」标记（值来自 config.get）。 */}
                {autoCompact !== undefined && (
                  <>
                    <dt>{t('chat.sessionInfo.autoCompact')}</dt>
                    <dd>
                      {autoCompact ? t('chat.sessionInfo.projOn') : t('chat.sessionInfo.projOff')}{' '}
                      <span className="si-proj-note">{t('chat.sessionInfo.inheritGlobal')}</span>
                    </dd>
                  </>
                )}
                {/* 压缩阈值：百分比显示（值来自 config.get 读数，严禁硬编码）。 */}
                {compactThreshold !== undefined && (
                  <>
                    <dt>{t('chat.sessionInfo.compactThreshold')}</dt>
                    <dd>
                      {t('chat.sessionInfo.compactThresholdValue', {
                        value: Math.round(compactThreshold * 100),
                      })}{' '}
                      <span className="si-proj-note">{t('chat.sessionInfo.inheritGlobal')}</span>
                    </dd>
                  </>
                )}
                {/* 工具结果白名单：键缺省 ⇒ 不画行；[] ⇒ 关闭；列表 ⇒ 自定义＋条目（tool·action，mono）。 */}
                {whitelist !== undefined && (
                  <>
                    <dt>{t('chat.sessionInfo.toolResultWhitelist')}</dt>
                    <dd>
                      {whitelistRules.length === 0
                        ? t('chat.sessionInfo.whitelistOff')
                        : t('chat.sessionInfo.whitelistCustom')}{' '}
                      <span className="si-proj-note">{t('chat.sessionInfo.inheritGlobal')}</span>
                      {whitelistRules.length > 0 && (
                        <div className="si-proj-note">
                          {whitelistRules.map((rule, index) => {
                            const label =
                              rule.action !== undefined && rule.action !== ''
                                ? `${rule.tool}·${rule.action}`
                                : rule.tool;
                            return (
                              // biome-ignore lint/suspicious/noArrayIndexKey: 只读 config 白名单，顺序即配置序，无重排/增删；序号前置防重复 tool·action 键冲突
                              <span className="si-mono" key={`${index}:${label}`}>
                                {label}
                              </span>
                            );
                          })}
                        </div>
                      )}
                    </dd>
                  </>
                )}
              </dl>
              {/* ADR-108 批 1：「上下文压缩」子块（D1：si-basic 内、dl.si-kv 之后，零新容器）。
                三档绘制：supported!==true ⇒ 入口行与子块都不画（不做错误码推断）；
                supported && placeholder undefined && !展开 ⇒ 入口行；对象/已展开 ⇒ 完整子块。 */}
              {projSupported && !projSwitchForm && (
                <div className="si-proj">
                  <div className="si-proj-entry">
                    <h3 className="si-proj-title">{t('chat.sessionInfo.projTitle')}</h3>
                    <span className="si-proj-unset">{t('chat.sessionInfo.projUnset')}</span>
                    <button
                      type="button"
                      className="si-retry si-proj-setup"
                      ref={projSetupRef}
                      disabled={projLocked !== undefined}
                      aria-disabled={projLocked !== undefined || undefined}
                      onClick={() => setProjExpanded(true)}
                    >
                      {t('chat.sessionInfo.projSetUp')}
                    </button>
                  </div>
                  {/* 入口行形态遇 locked ⇒ 设置钮禁用＋原因常显（双档）。 */}
                  {projLocked !== undefined && (
                    <p className="si-proj-locked" id={`${projId}-locked`}>
                      {t(projLockedTextKey(projLocked.reason))}
                    </p>
                  )}
                </div>
              )}
              {projSwitchForm && (
                <div className="si-proj">
                  <h3 className="si-proj-title">{t('chat.sessionInfo.projTitle')}</h3>
                  {PROJ_KEYS.map((key) => {
                    const checked = projEffective(key);
                    const pending = projPending[key] === true;
                    const locked = projLocked !== undefined;
                    const fail = projFails[key];
                    const label = t(PROJ_LABEL_KEY[key]);
                    const desc = t(PROJ_DESC_KEY[key]);
                    const descId = `${projId}-desc-${key}`;
                    const describedBy = [
                      `${projId}-hint`,
                      descId,
                      ...(projPlaceholder === undefined && projExpanded ? [`${projId}-note`] : []),
                      ...(locked ? [`${projId}-locked`] : []),
                      ...(key === 'toolResults' && !checked ? [`${projId}-offhint`] : []),
                      ...(fail !== undefined ? [`${projId}-err-${key}`] : []),
                    ].join(' ');
                    const switchButton = (
                      <button
                        type="button"
                        className="si-switch"
                        role="switch"
                        aria-checked={checked}
                        aria-label={label}
                        aria-describedby={describedBy}
                        aria-busy={pending || undefined}
                        aria-disabled={locked || undefined}
                        disabled={projAnyPending || locked}
                        ref={key === 'toolResults' ? projFirstSwitchRef : undefined}
                        onClick={() => projWrite(key, !checked)}
                      >
                        <span className="si-switch-thumb" aria-hidden="true" />
                      </button>
                    );
                    // 工具行 meta（思考行批 1 恒不画）；任一缺 ⇒ 不画（缺字段不画，不写 0）。
                    const metaText =
                      key === 'toolResults' &&
                      projToolCount !== undefined &&
                      projToolSaved !== undefined
                        ? t('chat.sessionInfo.projMeta', {
                            count: projToolCount,
                            saved: formatTokenCount(projToolSaved),
                          })
                        : undefined;
                    return (
                      <div className="si-proj-row" key={key}>
                        {/* 桌面 Tooltip 承载同一描述（既有组件）；移动不挂（行内小字承载）。 */}
                        {mobile ? switchButton : <Tooltip label={desc}>{switchButton}</Tooltip>}
                        <span className="si-proj-label">{label}</span>
                        <span className="si-proj-state">
                          {pending
                            ? t('chat.sessionInfo.projSaving')
                            : checked
                              ? t('chat.sessionInfo.projOn')
                              : t('chat.sessionInfo.projOff')}
                        </span>
                        {metaText !== undefined &&
                          (mobile || projToolOriginal === undefined ? (
                            <span className="si-proj-meta">{metaText}</span>
                          ) : (
                            <Tooltip
                              label={t('chat.sessionInfo.projOriginalTip', {
                                value: formatTokenCount(projToolOriginal),
                              })}
                            >
                              <span className="si-proj-meta">{metaText}</span>
                            </Tooltip>
                          ))}
                        {/* 描述元素常驻 id（S-2）：桌面 sr-only＋Tooltip 同文案；移动行内可见小字。 */}
                        <span id={descId} className={`si-proj-desc${mobile ? '' : ' sr-only'}`}>
                          {desc}
                        </span>
                      </div>
                    );
                  })}
                  {/* R7：toolResults 有效值为关 ⇒ faint 提示（开态不画；位置=行后 note/hint 前）。 */}
                  {!projEffective('toolResults') && (
                    <p className="si-proj-offhint" id={`${projId}-offhint`}>
                      {t('chat.sessionInfo.projToolOffHint')}
                    </p>
                  )}
                  {/* note 仅展开未首写态（显式对象态不画，防常驻噪音）。 */}
                  {projPlaceholder === undefined && projExpanded && (
                    <p className="si-proj-note" id={`${projId}-note`}>
                      {t('chat.sessionInfo.projDefaultNote')}
                    </p>
                  )}
                  <p className="si-proj-hint" id={`${projId}-hint`}>
                    {t('chat.sessionInfo.projEffectHint')}
                  </p>
                  {/* 恢复默认设置（发 null 回入口行）；locked 态不画；任一 pending 时禁用防并发写。 */}
                  {projLocked === undefined && (
                    <button
                      type="button"
                      className="si-retry si-proj-reset"
                      disabled={projResetPending || projAnyPending}
                      onClick={projReset}
                    >
                      {t('chat.sessionInfo.projResetDefault')}
                    </button>
                  )}
                  {/* 锁定原因双档常显（仅来自 placeholder_locked.reason；无重试/无恢复默认）。 */}
                  {projLocked !== undefined && (
                    <p className="si-proj-locked" id={`${projId}-locked`}>
                      {t(projLockedTextKey(projLocked.reason))}
                    </p>
                  )}
                  {/* 逐失败行列带（含行名，role=alert）；forbidden 无重试、开关保持可操作；
                    重试只重发失败行（翻转该行有效值，整对象恒携两子字段）。 */}
                  {PROJ_KEYS.map((key) => {
                    const fail = projFails[key];
                    if (fail === undefined) return null;
                    const forbidden = fail.code === 'forbidden';
                    return (
                      <div
                        className="si-proj-err"
                        role="alert"
                        id={`${projId}-err-${key}`}
                        key={key}
                      >
                        <span>
                          {t(PROJ_LABEL_KEY[key])}：
                          {forbidden
                            ? t('chat.sessionInfo.projForbidden')
                            : `${t('chat.sessionInfo.projFailBand')} · ${fail.message}`}
                        </span>
                        {!forbidden && (
                          <button
                            type="button"
                            className="si-retry"
                            disabled={projAnyPending}
                            onClick={() =>
                              fail.reset === true
                                ? projReset()
                                : projWrite(key, !projEffective(key))
                            }
                          >
                            {t('chat.sessionInfo.projRetry')}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
          {/* 用量组（右栏）：投影汇总行＋既有组成区（上下文用量展示复用，不另造第二处）＋运行组。 */}
          <div className="si-comp-sec">
            {projectionSummary !== undefined && (
              <section className="si-sec">
                <div className="si-sec-head">
                  <h2 className="si-sec-title">{t('chat.sessionInfo.secUsage')}</h2>
                </div>
                {/* 投影汇总：缺省 = 无被投影条目 ⇒ 整组不画（零行分组不渲染）；净值走 savedBytesOf clamp，下界注明。 */}
                <dl className="si-kv">
                  <dt>{t('chat.sessionInfo.projectionSummary')}</dt>
                  <dd>
                    {t('chat.sessionInfo.projectionSummaryValue', {
                      count: projectionSummary.total,
                      saved: formatBytes(savedBytesOf(projectionSummary)),
                    })}
                    {summaryLowerBoundCount(projectionSummary) > 0 && (
                      <div className="si-proj-note">
                        {t('chat.sessionInfo.projectionSummaryLowerBound', {
                          count: summaryLowerBoundCount(projectionSummary),
                        })}
                      </div>
                    )}
                  </dd>
                </dl>
              </section>
            )}
            {/* 上下文组成（D7-D9）：独立取数独立降级；复用为用量组的上下文用量展示。 */}
            <SessionCompositionSection
              data={data}
              contextUsage={detail?.context_usage}
              mobile={mobile}
              hideClearedFootnote={hideClearedFootnote}
            />
            {/* 运行组：最近运行（run_id 短显示＋复制）／完成时间／最近错误。
                置右栏末（组成区之后）⇒ 桌面与窄屏阅读序均为 身份→时间规模→上下文压缩→用量→运行（C1 §1）。 */}
            {hasRunRows && (
              <section className="si-sec">
                <div className="si-sec-head">
                  <h2 className="si-sec-title">{t('chat.sessionInfo.secRuns')}</h2>
                </div>
                <dl className="si-kv">
                  {!getPending && detail?.run_id !== undefined && (
                    <>
                      <dt>{t('chat.sessionInfo.lastRun')}</dt>
                      <dd className="is-wide">
                        <span className="si-with-copy">
                          <span className="si-mono" title={detail.run_id}>
                            {midTrunc(detail.run_id, 12, 6)}
                          </span>
                          <button
                            type="button"
                            className="si-copy-btn"
                            title={t('chat.session.copyId')}
                            onClick={() => copyRun(detail.run_id as string)}
                          >
                            {t('common.copy')}
                          </button>
                        </span>
                      </dd>
                    </>
                  )}
                  {!getPending && detail?.completed_at !== undefined && (
                    <>
                      <dt>{t('chat.sessionInfo.completedAt')}</dt>
                      <dd>{timeCell(detail.completed_at)}</dd>
                    </>
                  )}
                  {!getPending && detail?.error !== undefined && detail.error !== '' && (
                    <>
                      <dt>{t('chat.sessionInfo.lastError')}</dt>
                      <dd>
                        <span className="si-err-text" title={detail.error}>
                          {detail.error}
                        </span>
                      </dd>
                    </>
                  )}
                </dl>
              </section>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
