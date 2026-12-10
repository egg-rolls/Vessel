/**
 * 上下文组成区块（q-session-detail-card S5 · 设计稿 D7-D9；comp-panel S1 家族语义色）：
 * 读数 + 纯文字类别 chips（A3）+ 家族语义色窗口条（A2／S1 黄金角同源）+ 图例 +
 * 历史条带（A1 新→旧）+ 成分行（新快照 13 行／旧快照 11 行）+ 零值折叠（A6 ▸▾）+
 * 脚注；态 = loading/error/empty/unsupported。
 *
 * 事实单源 = `sessions.composition` RPC（新→旧，index 0 = 最新）；
 * 8 类归类 / chips / 条带 / 折叠全是前端派生（S11：overhead 独立成类；S1：agents 第 8 类）。
 * 占比 = 服务端 share，前端不重算；缺省 ≠ 0（缺字段不画，不写 0 充数）。
 * 家族色相 = 与头像同一份 live depth-color params（useDepthColor／hueOfDepth，禁硬编码）；
 * disabled／hueStep=0／不支持 oklch ⇒ --ctx-fam-* 灰阶回落（agents 借 user 档）。
 */

import { type CSSProperties, useState } from 'react';
import { Tooltip } from '../../components/Tooltip';
import { formatTimestamp, formatTokenCount, relativeTime } from '../../format';
import type { SessionCompositionSnapshot, SessionDetail } from '../../gateway/types';
import { t } from '../../i18n';
import { hueOfDepth, useDepthColor } from '../../state/depth-color';
import type { SessionInfoData } from './useSessionInfo';

/**
 * R-29 渲染稳定契约：快照的**稳定业务身份**＝请求事件业务字段的确定性纯函数
 * （`run_id`/`attempt`/`at` 定位是哪一次请求，见 serve `sessions.composition` 契约注释）。
 * 同输入 ⇒ 同 key，跨 revalidate 稳定；无随机／生成时刻／数组位置分量。
 * 选中态按此身份外置（`selKey`），新请求前置（数组头部增长）不再让选中漂移。
 */
export function compositionSnapKey(snap: SessionCompositionSnapshot): string {
  return `${snap.run_id ?? 'na'}:${snap.attempt ?? 0}:${snap.at ?? 'na'}`;
}

/** core 固定键序（COMPOSITION_COMPONENT_KEYS 14 键，顺序即展示顺序，零值也写）。
 * 新快照隐藏 assistant 全量键（防双计：thinking+body=assistant）；旧快照滤三新键回 11 键序。 */
const COMPONENTS = [
  { key: 'system_prompt', unit: 'message', family: 'system' },
  { key: 'compaction_summary', unit: 'message', family: 'system' },
  { key: 'user_history', unit: 'message', family: 'user' },
  { key: 'current_input', unit: 'message', family: 'user' },
  { key: 'from_other_agents', unit: 'message', family: 'agents' },
  { key: 'assistant', unit: 'message', family: 'assistant' },
  { key: 'assistant_thinking', unit: 'message', family: 'assistant' },
  { key: 'assistant_body', unit: 'message', family: 'assistant' },
  { key: 'tool_results', unit: 'message', family: 'tools' },
  { key: 'tool_placeholders', unit: 'message', family: 'tools' },
  { key: 'notices', unit: 'message', family: 'env' },
  { key: 'images', unit: 'image', family: 'media' },
  { key: 'tools', unit: 'tool', family: 'tools' },
  { key: 'overhead', unit: 'message', family: 'overhead' },
] as const;

type Family = (typeof COMPONENTS)[number]['family'];

/** 图例 / chips 展示序（S4 钉死；原型 FAM_ORDER 同序）；灰阶档映射见 tokens.css --ctx-fam-*。 */
const FAMILIES: readonly Family[] = [
  'system',
  'user',
  'agents',
  'assistant',
  'tools',
  'env',
  'media',
  'overhead',
];

/** family → 会话色 depth 索引（S1 D1：与头像 hueOfDepth 同式同源；组件内常量不落 token）。 */
const FAMILY_DEPTH: Record<Family, number> = {
  system: 0,
  user: 1,
  assistant: 2,
  tools: 3,
  env: 4,
  media: 5,
  overhead: 6,
  agents: 7,
};

const compName = (key: string): string => t(`chat.sessionInfo.comp.${key}`);
const familyName = (family: Family): string => t(`chat.sessionInfo.family.${family}`);

/** 占比（服务端 share 0..1）：<0.1% 给下界文案，其余一位小数。 */
function fmtPct(share: number): string {
  const value = share * 100;
  if (value > 0 && value < 0.1) return '<0.1%';
  return `${value.toFixed(1)}%`;
}

/** 相对时间文案（D7 区块头「最近一次请求 · 相对时间」；生产 relativeTime 单源）。 */
function relText(ts: number): string {
  const rel = relativeTime(ts);
  if (!rel) return '';
  return t(rel.key, 'params' in rel ? rel.params : {});
}

/** 用量色阶沿 ComposerContextMeter 单源：<60 muted / 60–89 amber / ≥90 danger。 */
function pctTone(pct: number | null): string {
  return pct === null ? 'muted' : pct >= 90 ? 'danger' : pct >= 60 ? 'amber' : 'muted';
}

export function SessionCompositionSection({
  data,
  contextUsage,
  mobile = false,
  hideClearedFootnote = false,
}: {
  data: SessionInfoData;
  /** not_supported 降级单行读数（Q8：sessions.get.context_usage，有才画）。 */
  contextUsage?: SessionDetail['context_usage'];
  /** ≤680：历史条带 = 只读趋势图 + ‹ › stepper（B1②）；桌面保留点按格。 */
  mobile?: boolean;
  /**
   * ADR-108 批 1（D6/B-3 条件移除）：仅当「基础信息子块已画 且 工具 meta 已画」时
   * 由页面置 true ⇒ 脚注节省行（clearedSaved/clearedOriginal）不画（节省 token 全页
   * 只内联一次，归子块 meta；原文上界归桌面 Tooltip）。入口行/不画/降级态保留现态脚注。
   */
  hideClearedFootnote?: boolean;
}) {
  const { snapshots, compState, compError, retryComposition } = data;
  // S1：家族色相读与头像同一份 live depth-color params（Settings 调 ui.depthColor.* 即联动）；
  // disabled／hueStep=0 ⇒ 根挂 .is-gray 回落 --ctx-fam-* 灰阶（不支持 oklch 由 @supports 护栏兜底）。
  const { params } = useDepthColor();
  const gray = !params.enabled || params.hueStep === 0;
  const famStyle = gray
    ? undefined
    : ({
        '--fam-h-system': String(hueOfDepth(FAMILY_DEPTH.system, params)),
        '--fam-h-user': String(hueOfDepth(FAMILY_DEPTH.user, params)),
        '--fam-h-agents': String(hueOfDepth(FAMILY_DEPTH.agents, params)),
        '--fam-h-assistant': String(hueOfDepth(FAMILY_DEPTH.assistant, params)),
        '--fam-h-tools': String(hueOfDepth(FAMILY_DEPTH.tools, params)),
        '--fam-h-env': String(hueOfDepth(FAMILY_DEPTH.env, params)),
        '--fam-h-media': String(hueOfDepth(FAMILY_DEPTH.media, params)),
        '--fam-h-overhead': String(hueOfDepth(FAMILY_DEPTH.overhead, params)),
      } as CSSProperties);
  // sel = RPC 序下标（0 = 最新，A1 新→旧）；请求序号从最旧数起（第 N 次 = 时间序）。
  // R-29：选中态**按业务身份外置**（selKey=null = 跟随最新，默认态）；下标只在渲染时
  // 由身份回投。revalidate 重建数组 / 新请求前置时下标会漂移，身份不会 ⇒ 选中不漂移。
  // 选中的快照跌出 limit 窗口（findIndex=-1）⇒ 回落最新，不卡死。
  const [selKey, setSelKey] = useState<string | null>(null);
  const [hi, setHi] = useState<string | null>(null);
  const [zeroOpen, setZeroOpen] = useState(false);
  const selFound =
    selKey === null ? -1 : snapshots.findIndex((s) => compositionSnapKey(s) === selKey);
  const sel = selFound >= 0 ? selFound : 0;
  const snap = snapshots[sel];
  const requestNo = (index: number): number => snapshots.length - index;
  const toggleHi = (key: string) => setHi((value) => (value === key ? null : key));

  const meta =
    compState === 'pending'
      ? t('chat.sessionInfo.loading')
      : compState === 'error'
        ? t('chat.sessionInfo.loadFailed')
        : compState === 'unsupported'
          ? t('chat.sessionInfo.unavailable')
          : compState === 'empty'
            ? t('chat.sessionInfo.noData')
            : snap
              ? `${sel === 0 ? t('chat.sessionInfo.latest') : t('chat.sessionInfo.requestN', { n: requestNo(sel) })}${snap.at !== undefined ? ` · ${relText(snap.at)}` : ''}`
              : '';

  return (
    <section className={`si-sec si-comp-sec${gray ? ' is-gray' : ''}`} style={famStyle}>
      <div className="si-sec-head">
        <h2 className="si-sec-title">{t('chat.sessionInfo.composition')}</h2>
        <span className="si-sec-meta">{meta}</span>
      </div>
      {compState === 'pending' && (
        <>
          <div className="si-skel skeleton-pulse w-40" />
          <div className="si-skel skeleton-pulse w-70" />
          <div className="si-skel skeleton-pulse" />
        </>
      )}
      {compState === 'error' && (
        <div className="si-notice-band" role="alert">
          <span>{compError ?? t('chat.sessionInfo.loadFailed')}</span>
          <button type="button" className="si-retry" onClick={retryComposition}>
            {t('common.retry')}
          </button>
        </div>
      )}
      {compState === 'unsupported' && (
        <>
          <p className="si-state-line">
            <b>{t('chat.sessionInfo.unsupported')}</b>
            {t('chat.sessionInfo.unsupportedHint')}
          </p>
          {contextUsage !== undefined && (
            <UsageLine
              used={contextUsage.used}
              max={contextUsage.max}
              note={t('chat.sessionInfo.degradedUsage')}
            />
          )}
        </>
      )}
      {compState === 'empty' && (
        <p className="si-state-line">
          <b>{t('chat.sessionInfo.empty')}</b>
          {t('chat.sessionInfo.emptyHint')}
        </p>
      )}
      {compState === 'ready' && snap !== undefined && (
        <CompositionBody
          snap={snap}
          snapshots={snapshots}
          sel={sel}
          hi={hi}
          zeroOpen={zeroOpen}
          mobile={mobile}
          hideClearedFootnote={hideClearedFootnote}
          onSelect={(index) => {
            // R-29：显式选择＝钉住该请求的身份（含「最新」——此后新请求前置
            // 不再把选中悄悄带走）；默认未选（null）才跟随最新。
            const target = snapshots[index];
            setSelKey(target === undefined ? null : compositionSnapKey(target));
            setHi(null);
          }}
          onToggleHi={toggleHi}
          onToggleZero={() => setZeroOpen((value) => !value)}
        />
      )}
    </section>
  );
}

/** 读数行：已用 X / 上限 Y + Z%（max 缺省不画比例，S8）+ 副行注记。 */
function UsageLine({ used, max, note }: { used: number; max?: number; note: string }) {
  const pct = max ? Math.min(100, Math.round((used / max) * 100)) : null;
  return (
    <div className="si-usage">
      <span className="si-usage-main">
        {formatTokenCount(used)}
        <span className="si-of">
          {max ? ` / ${formatTokenCount(max)}` : ` · ${t('chat.sessionInfo.limitUnknown')}`}
        </span>
      </span>
      {pct !== null && <span className={`si-usage-pct tone-${pctTone(pct)}`}>{pct}%</span>}
      <span className="si-usage-note">{note}</span>
    </div>
  );
} /** 组成区主体（ready 态）：读数 / chips / 窗口条 / 图例 / 历史条带 / 成分行 / 脚注。 */
function CompositionBody({
  snap,
  snapshots,
  sel,
  hi,
  zeroOpen,
  mobile,
  hideClearedFootnote,
  onSelect,
  onToggleHi,
  onToggleZero,
}: {
  snap: SessionCompositionSnapshot;
  snapshots: SessionCompositionSnapshot[];
  sel: number;
  hi: string | null;
  zeroOpen: boolean;
  mobile: boolean;
  hideClearedFootnote: boolean;
  onSelect: (index: number) => void;
  onToggleHi: (key: string) => void;
  onToggleZero: () => void;
}) {
  // S2 副行只「本次 N 条消息」；模型单源在基础信息②。校正/尝试序有才写（缺省 ≠ 0）。
  const notes = [t('chat.sessionInfo.estimatedNote')];
  if (snap.corrected_tokens !== undefined) {
    notes.push(t('chat.sessionInfo.corrected', { value: formatTokenCount(snap.corrected_tokens) }));
  }
  notes.push(t('chat.sessionInfo.messagesThis', { count: snap.message_count }));
  if (snap.attempt !== undefined && snap.attempt > 1) {
    notes.push(t('chat.sessionInfo.attemptN', { n: snap.attempt }));
  }

  // S1 三新键：存在性即版本信号（新快照零值也写 ⇒ 恒 true；旧快照/旧网关恒 false）。
  // 新快照隐藏 assistant 全量键防双计（thinking+body=assistant）；旧快照滤三新键回 11 键序。
  const split = 'assistant_body' in snap.components;
  const rows = COMPONENTS.filter((meta) =>
    split
      ? meta.key !== 'assistant'
      : meta.key !== 'from_other_agents' &&
        meta.key !== 'assistant_thinking' &&
        meta.key !== 'assistant_body',
  );

  // A3 纯文字类别 chip（8 类汇总，零值家族滤除全家族通用；split 态 assistant=拆二之和）；
  // share 前端派生（汇总口径）。旧快照无 agents 行 ⇒ agents chip 不列（缺键不补 0）。
  const famTokens = new Map<Family, number>();
  for (const meta of rows) {
    const comp = snap.components[meta.key];
    if (!comp) continue;
    famTokens.set(meta.family, (famTokens.get(meta.family) ?? 0) + comp.tokens);
  }
  const chips = FAMILIES.filter((family) => (famTokens.get(family) ?? 0) > 0);

  // A2 家族语义色窗口条：整条 = 上限（未知按已用归一化，读数已注明）；段间 1px 缝 = 轨道底色。
  const barMax = snap.context_max || snap.total_tokens;
  const segs = rows.filter((meta) => (snap.components[meta.key]?.tokens ?? 0) > 0);

  return (
    <>
      <UsageLine used={snap.total_tokens} max={snap.context_max} note={notes.join(' · ')} />
      {/* biome-ignore lint/a11y/useSemanticElements: chip 汇总行 = 纯展示分组，fieldset 带表单语义 */}
      <div className="si-cat-legend" role="group" aria-label={t('chat.sessionInfo.chipsLabel')}>
        {chips.map((family) => {
          const tokens = famTokens.get(family) ?? 0;
          const share = snap.total_tokens > 0 ? tokens / snap.total_tokens : 0;
          return (
            <span key={family} className="si-cat-chip">
              <span>{familyName(family)}</span>
              <span className="si-mono">
                {formatTokenCount(tokens)} · {fmtPct(share)}
              </span>
            </span>
          );
        })}
      </div>
      {/* biome-ignore lint/a11y/useSemanticElements: 窗口条 = flex 容器 + button 分段，fieldset 带表单语义与默认样式 */}
      <div className="si-winbar" role="group" aria-label={t('chat.sessionInfo.winbarLabel')}>
        {segs.map((meta) => {
          const comp = snap.components[meta.key];
          if (!comp) return null;
          const label = `${compName(meta.key)} ${formatTokenCount(comp.tokens)} ${fmtPct(comp.share)}`;
          const seg = (
            <button
              key={meta.key}
              type="button"
              className={`si-seg f-${meta.family}${hi === meta.key ? ' is-hi' : ''}`}
              style={{ flex: `${(comp.tokens / barMax).toFixed(5)} 1 0` }}
              aria-label={label}
              aria-pressed={hi === meta.key}
              onClick={() => onToggleHi(meta.key)}
            />
          );
          // S1 D6：桌面统一 Tooltip（title 全移除防双气泡）；移动档不挂（点按即动作，aria-label 承载）。
          return mobile ? (
            seg
          ) : (
            <Tooltip
              key={meta.key}
              label={`${compName(meta.key)}（${meta.key}） ${formatTokenCount(comp.tokens)} · ${fmtPct(comp.share)}`}
            >
              {seg}
            </Tooltip>
          );
        })}
        {snap.context_max !== undefined && snap.total_tokens < snap.context_max && (
          <span
            className="si-seg-free"
            style={{
              flex: `${((snap.context_max - snap.total_tokens) / barMax).toFixed(5)} 1 0`,
            }}
          />
        )}
      </div>
      {/* 图例 = swatch + 家族名（无数值——数值汇总归 chip 行，防重复；8 类全列含零值家族）。 */}
      {/* biome-ignore lint/a11y/useSemanticElements: 图例 = 纯展示分组，fieldset 带表单语义 */}
      <div className="si-fam-legend" role="group" aria-label={t('chat.sessionInfo.legendLabel')}>
        {FAMILIES.map((family) => (
          <span key={family} className={`si-fam-chip f-${family}`}>
            <span>{familyName(family)}</span>
          </span>
        ))}
      </div>
      {snapshots.length > 1 && (
        <HistoryStrip snapshots={snapshots} sel={sel} mobile={mobile} onSelect={onSelect} />
      )}
      <ComponentRows
        snap={snap}
        rows={rows}
        hi={hi}
        zeroOpen={zeroOpen}
        mobile={mobile}
        onToggleHi={onToggleHi}
        onToggleZero={onToggleZero}
      />
      <FootNote snap={snap} snapshots={snapshots} hideCleared={hideClearedFootnote} />
    </>
  );
} /**
 * 历史条带（D8c · A1 新→旧 = RPC 序原样，最新在左；A5 紧凑左对齐）。
 * 格高 = 该次已用 / 上限；缺 context_max 回退全局 maxOf（v2 补句）。
 * 桌面 = 点按格切快照；移动 = 只读趋势图 + ‹ › stepper（B1②，aria-live 位置读数、端点 disabled）。
 */
function HistoryStrip({
  snapshots,
  sel,
  mobile,
  onSelect,
}: {
  snapshots: SessionCompositionSnapshot[];
  sel: number;
  mobile: boolean;
  onSelect: (index: number) => void;
}) {
  const maxOf = snapshots.reduce(
    (acc, item) => Math.max(acc, item.context_max || item.total_tokens),
    1,
  );
  const dirText = t('chat.sessionInfo.dirNewFirst');
  const requestNo = (index: number): number => snapshots.length - index;
  const tickHeight = (item: SessionCompositionSnapshot): number => {
    const ratio = Math.min(1, item.total_tokens / (item.context_max || maxOf));
    return Math.max(4, Math.round(ratio * 100));
  };
  const tickTitle = (item: SessionCompositionSnapshot, index: number): string =>
    `${t('chat.sessionInfo.requestN', { n: requestNo(index) })}${item.at !== undefined ? ` · ${formatTimestamp(item.at)}` : ''} · ${formatTokenCount(item.total_tokens)}`;

  if (mobile) {
    // 只读趋势图：span 格（aria-hidden），整条 role=img 给趋势读数；切快照走 stepper。
    // ‹ = 上一次（更旧，下标 +1）；› = 下一次（更新，下标 -1）；端点 disabled。
    return (
      <div className="si-hist-wrap">
        <div
          className="si-hist is-readonly"
          role="img"
          data-testid="si-hist"
          aria-label={t('chat.sessionInfo.histTrendLabel', {
            dir: dirText,
            sel: requestNo(sel),
            total: snapshots.length,
          })}
        >
          {snapshots.map((item, index) => (
            <span
              key={compositionSnapKey(item)}
              data-testid={`si-tick:${compositionSnapKey(item)}`}
              className={`si-tick${index === sel ? ' is-sel' : ''}`}
              aria-hidden="true"
            >
              <i style={{ height: `${tickHeight(item)}%` }} />
            </span>
          ))}
        </div>
        <div className="si-hist-cap has-step">
          <button
            type="button"
            className="si-hist-step"
            data-testid="si-hist-prev"
            aria-label={t('chat.sessionInfo.prevRequest')}
            disabled={sel >= snapshots.length - 1}
            onClick={() => onSelect(sel + 1)}
          >
            ‹
          </button>
          <span className="si-hist-pos" aria-live="polite">
            {t('chat.sessionInfo.histPos', {
              sel: requestNo(sel),
              total: snapshots.length,
              dir: dirText,
            })}
          </span>
          <button
            type="button"
            className="si-hist-step"
            data-testid="si-hist-next"
            aria-label={t('chat.sessionInfo.nextRequest')}
            disabled={sel <= 0}
            onClick={() => onSelect(sel - 1)}
          >
            ›
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="si-hist-wrap">
      {/* biome-ignore lint/a11y/useSemanticElements: 条带 = flex 容器 + button 格，fieldset 带表单语义 */}
      <div
        className="si-hist"
        role="group"
        data-testid="si-hist"
        aria-label={t('chat.sessionInfo.histLabel', { dir: dirText })}
      >
        {snapshots.map((item, index) => (
          <Tooltip key={compositionSnapKey(item)} label={tickTitle(item, index)}>
            <button
              type="button"
              data-testid={`si-tick:${compositionSnapKey(item)}`}
              className={`si-tick${index === sel ? ' is-sel' : ''}`}
              aria-label={t('chat.sessionInfo.requestN', { n: requestNo(index) })}
              aria-pressed={index === sel}
              onClick={() => onSelect(index)}
            >
              <i style={{ height: `${tickHeight(item)}%` }} />
            </button>
          </Tooltip>
        ))}
      </div>
      <div className="si-hist-cap">
        <span>{t('chat.sessionInfo.histCap', { count: snapshots.length, dir: dirText })}</span>
      </div>
    </div>
  );
} /**
 * 成分行（D8：顺序 = core 键序，不按大小重排；S1 新快照 13 行／旧快照 11 行）：中文名
 * （桌面 Tooltip=名（key））｜条数｜tokens（mono tabular-nums）｜占比（服务端 share）｜
 * 行内细条（S1 D5 同家族色，is-hi 仍 ink）。零值折叠（A6 ▸▾ + 文案并存，aria-expanded）；
 * 点按行 ↔ 窗口条段联动高亮，其余段/行降 35%。
 */
function ComponentRows({
  snap,
  rows,
  hi,
  zeroOpen,
  mobile,
  onToggleHi,
  onToggleZero,
}: {
  snap: SessionCompositionSnapshot;
  rows: readonly (typeof COMPONENTS)[number][];
  hi: string | null;
  zeroOpen: boolean;
  mobile: boolean;
  onToggleHi: (key: string) => void;
  onToggleZero: () => void;
}) {
  const nonZero: {
    key: string;
    unit: string;
    family: Family;
    tokens: number;
    count: number;
    share: number;
  }[] = [];
  const zero: typeof nonZero = [];
  for (const meta of rows) {
    const comp = snap.components[meta.key] ?? { tokens: 0, count: 0, share: 0 };
    const item = { key: meta.key, unit: meta.unit, family: meta.family, ...comp };
    (comp.tokens > 0 ? nonZero : zero).push(item);
  }
  const row = (item: (typeof nonZero)[number], isZero: boolean) => {
    const unit = t(`chat.sessionInfo.unit.${item.unit}`);
    const button = (
      <button
        type="button"
        className={`si-comp f-${item.family}${hi === item.key ? ' is-hi' : ''}${isZero ? ' is-zero' : ''}`}
        aria-pressed={hi === item.key}
        onClick={() => onToggleHi(item.key)}
      >
        <span className="si-comp-name">
          {compName(item.key)}
          <span className="si-comp-count">{unit ? `${item.count} ${unit}` : item.count}</span>
        </span>
        <span className="si-comp-tokens">{formatTokenCount(item.tokens)}</span>
        <span className="si-comp-share">{fmtPct(item.share)}</span>
        <span className="si-comp-bar">
          <i style={{ width: `${(item.share * 100).toFixed(2)}%` }} />
        </span>
      </button>
    );
    return (
      <li key={item.key}>
        {/* S1 D6：桌面统一 Tooltip 补「中文名↔机器键」映射；移动档不挂（行内数值全显）。 */}
        {mobile ? (
          button
        ) : (
          <Tooltip label={`${compName(item.key)}（${item.key}）`}>{button}</Tooltip>
        )}
      </li>
    );
  };
  return (
    <div>
      <ul
        className={`si-comps${hi ? ' has-hi' : ''}`}
        aria-label={t('chat.sessionInfo.compListLabel')}
      >
        {nonZero.map((item) => row(item, false))}
        {zeroOpen && zero.map((item) => row(item, true))}
      </ul>
      {zero.length > 0 && (
        <button
          type="button"
          className="si-zero-toggle"
          aria-expanded={zeroOpen}
          onClick={onToggleZero}
        >
          <span aria-hidden="true">{zeroOpen ? '▾' : '▸'}</span>{' '}
          {t('chat.sessionInfo.zeroRest', { count: zero.length })}
        </button>
      )}
    </div>
  );
}

/** 脚注（D8c/D8d · S9）：尾窗如实画；满 100 明示更早未含；清空节省有才写；不写「实时」。
 * ADR-108 批 1（B-3）：hideCleared=true（子块+工具 meta 已画）⇒ 节省行条件移除，
 * 既有键 clearedSaved/clearedOriginal 保留不删（保留态脚注仍用）。 */
function FootNote({
  snap,
  snapshots,
  hideCleared,
}: {
  snap: SessionCompositionSnapshot;
  snapshots: SessionCompositionSnapshot[];
  hideCleared: boolean;
}) {
  const lines = [
    snap.at !== undefined
      ? t('chat.sessionInfo.tailNote', {
          count: snapshots.length,
          at: formatTimestamp(snap.at),
        })
      : t('chat.sessionInfo.tailNoteNoAt', { count: snapshots.length }),
  ];
  if (snapshots.length === 100) lines.push(t('chat.sessionInfo.hundredNote'));
  if (!hideCleared && snap.cleared_saved_tokens !== undefined) {
    lines.push(
      t('chat.sessionInfo.clearedSaved', {
        value: formatTokenCount(snap.cleared_saved_tokens),
      }) +
        (snap.cleared_original_tokens !== undefined
          ? t('chat.sessionInfo.clearedOriginal', {
              value: formatTokenCount(snap.cleared_original_tokens),
            })
          : ''),
    );
  }
  // S1 D3：旧快照（无三新键）追加脚注如实注（缺键容忍，不补 0 不猜）。
  if (!('assistant_body' in snap.components)) lines.push(t('chat.sessionInfo.legacyCompNote'));
  return <p className="si-foot">{lines.join('\n')}</p>;
}
