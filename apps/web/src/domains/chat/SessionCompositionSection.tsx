// biome-ignore-all lint/suspicious/noArrayIndexKey: 组成快照没有稳定 id（at 可缺省可重复），RPC 序即语义
/**
 * 上下文组成区块（q-session-detail-card S5 · 设计稿 D7-D9）：
 * 读数 + 纯文字类别 chips（A3）+ 家族灰阶窗口条（A2）+ 图例 + 历史条带（A1 新→旧）
 * + 11 键成分行 + 零值折叠（A6 ▸▾）+ 脚注；态 = loading/error/empty/unsupported。
 *
 * 事实单源 = `sessions.composition` RPC（新→旧，index 0 = 最新）；
 * 7 类归类 / chips / 条带 / 折叠全是前端派生（S11：overhead 独立成类）。
 * 占比 = 服务端 share，前端不重算；缺省 ≠ 0（缺字段不画，不写 0 充数）。
 */

import { useState } from 'react';
import { formatTimestamp, formatTokenCount, relativeTime } from '../../format';
import type { SessionCompositionSnapshot, SessionDetail } from '../../gateway/types';
import { t } from '../../i18n';
import type { SessionInfoData } from './useSessionInfo';

/** core 固定键序（COMPOSITION_COMPONENT_KEYS，顺序即展示顺序，零值也写）。 */
const COMPONENTS = [
  { key: 'system_prompt', unit: 'message', family: 'system' },
  { key: 'compaction_summary', unit: 'message', family: 'system' },
  { key: 'user_history', unit: 'message', family: 'user' },
  { key: 'current_input', unit: 'message', family: 'user' },
  { key: 'assistant', unit: 'message', family: 'assistant' },
  { key: 'tool_results', unit: 'message', family: 'tools' },
  { key: 'tool_placeholders', unit: 'message', family: 'tools' },
  { key: 'notices', unit: 'message', family: 'env' },
  { key: 'images', unit: 'image', family: 'media' },
  { key: 'tools', unit: 'tool', family: 'tools' },
  { key: 'overhead', unit: 'message', family: 'overhead' },
] as const;

type Family = (typeof COMPONENTS)[number]['family'];

/** 图例 / chips 展示序（原型 FAMILY_ZH 同序）；灰阶档映射见 tokens.css --ctx-fam-*。 */
const FAMILIES: readonly Family[] = [
  'system',
  'user',
  'assistant',
  'tools',
  'env',
  'media',
  'overhead',
];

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
}: {
  data: SessionInfoData;
  /** not_supported 降级单行读数（Q8：sessions.get.context_usage，有才画）。 */
  contextUsage?: SessionDetail['context_usage'];
  /** ≤680：历史条带 = 只读趋势图 + ‹ › stepper（B1②）；桌面保留点按格。 */
  mobile?: boolean;
}) {
  const { snapshots, compState, compError, retryComposition } = data;
  // sel = RPC 序下标（0 = 最新，A1 新→旧）；请求序号从最旧数起（第 N 次 = 时间序）。
  const [selRaw, setSel] = useState(0);
  const [hi, setHi] = useState<string | null>(null);
  const [zeroOpen, setZeroOpen] = useState(false);
  const sel = Math.max(0, Math.min(selRaw, snapshots.length - 1));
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
    <section className="si-sec si-comp-sec">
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
          onSelect={(index) => {
            setSel(index);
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

  // A3 纯文字类别 chip（7 类汇总，零值家族滤除 ⇒ 常态 6 枚）；share 前端派生（汇总口径）。
  const famTokens = new Map<Family, number>();
  for (const meta of COMPONENTS) {
    const comp = snap.components[meta.key];
    if (!comp) continue;
    famTokens.set(meta.family, (famTokens.get(meta.family) ?? 0) + comp.tokens);
  }
  const chips = FAMILIES.filter((family) => (famTokens.get(family) ?? 0) > 0);

  // A2 家族灰阶窗口条：整条 = 上限（未知按已用归一化，读数已注明）；段间 1px 缝 = 轨道底色。
  const barMax = snap.context_max || snap.total_tokens;
  const segs = COMPONENTS.filter((meta) => (snap.components[meta.key]?.tokens ?? 0) > 0);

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
          return (
            <button
              key={meta.key}
              type="button"
              className={`si-seg f-${meta.family}${hi === meta.key ? ' is-hi' : ''}`}
              style={{ flex: `${(comp.tokens / barMax).toFixed(5)} 1 0` }}
              title={`${compName(meta.key)}（${meta.key}） ${formatTokenCount(comp.tokens)} · ${fmtPct(comp.share)}`}
              aria-label={label}
              aria-pressed={hi === meta.key}
              onClick={() => onToggleHi(meta.key)}
            />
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
      {/* 图例 = swatch + 家族名（无数值——数值汇总归 chip 行，防重复；7 类全列含零值家族）。 */}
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
        hi={hi}
        zeroOpen={zeroOpen}
        onToggleHi={onToggleHi}
        onToggleZero={onToggleZero}
      />
      <FootNote snap={snap} snapshots={snapshots} />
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
          aria-label={t('chat.sessionInfo.histTrendLabel', {
            dir: dirText,
            sel: requestNo(sel),
            total: snapshots.length,
          })}
        >
          {snapshots.map((item, index) => (
            <span
              key={`${item.at ?? 'na'}-${index}`}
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
        aria-label={t('chat.sessionInfo.histLabel', { dir: dirText })}
      >
        {snapshots.map((item, index) => (
          <button
            key={`${item.at ?? 'na'}-${index}`}
            type="button"
            className={`si-tick${index === sel ? ' is-sel' : ''}`}
            title={tickTitle(item, index)}
            aria-label={t('chat.sessionInfo.requestN', { n: requestNo(index) })}
            aria-pressed={index === sel}
            onClick={() => onSelect(index)}
          >
            <i style={{ height: `${tickHeight(item)}%` }} />
          </button>
        ))}
      </div>
      <div className="si-hist-cap">
        <span>{t('chat.sessionInfo.histCap', { count: snapshots.length, dir: dirText })}</span>
      </div>
    </div>
  );
} /**
 * 11 键成分行（D8：顺序 = core 键序，不按大小重排）：中文名（tooltip=键名）｜条数｜
 * tokens（mono tabular-nums）｜占比（服务端 share）｜行内细条。零值折叠（A6 ▸▾ +
 * 文案并存，aria-expanded）；点按行 ↔ 窗口条段联动高亮，其余段/行降 35%。
 */
function ComponentRows({
  snap,
  hi,
  zeroOpen,
  onToggleHi,
  onToggleZero,
}: {
  snap: SessionCompositionSnapshot;
  hi: string | null;
  zeroOpen: boolean;
  onToggleHi: (key: string) => void;
  onToggleZero: () => void;
}) {
  const nonZero: { key: string; unit: string; tokens: number; count: number; share: number }[] = [];
  const zero: typeof nonZero = [];
  for (const meta of COMPONENTS) {
    const comp = snap.components[meta.key] ?? { tokens: 0, count: 0, share: 0 };
    const item = { key: meta.key, unit: meta.unit, ...comp };
    (comp.tokens > 0 ? nonZero : zero).push(item);
  }
  const row = (item: (typeof nonZero)[number], isZero: boolean) => {
    const unit = t(`chat.sessionInfo.unit.${item.unit}`);
    return (
      <li key={item.key}>
        <button
          type="button"
          className={`si-comp${hi === item.key ? ' is-hi' : ''}${isZero ? ' is-zero' : ''}`}
          title={item.key}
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

/** 脚注（D8c/D8d · S9）：尾窗如实画；满 100 明示更早未含；清空节省有才写；不写「实时」。 */
function FootNote({
  snap,
  snapshots,
}: {
  snap: SessionCompositionSnapshot;
  snapshots: SessionCompositionSnapshot[];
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
  if (snap.cleared_saved_tokens !== undefined) {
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
  return <p className="si-foot">{lines.join('\n')}</p>;
}
