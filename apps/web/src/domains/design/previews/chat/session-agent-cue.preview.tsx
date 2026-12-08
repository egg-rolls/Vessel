/**
 * 会话头像与状态环图鉴（批B T1；设计稿 docs/dev/design/q-avatar-ring-gallery-design.md）。
 * 直答「有些头像框有黄色的、有些又没有、有些仅闪烁」：释义图 6 格置顶＋16 态标本
 * （真实 16px＋zoom:4 放大 64px 并排）＋深度/角色/退役/无 agent 矩阵。
 * 单源复用：SESSION_STATUS_DOT_CLASS／normalizeStatus／statusLabel／avatarMonogram／hueOfDepth；
 * 圆点样式消费 chat.css `.sct-cue-dot`（颜色档 ok/danger/amber/muted＋形态档 hollow/double/slash/sm），
 * 零新色值/零新 token；只读静态数据不发 RPC。旧 `sct-ring-*` 已删，本页不再引用。
 */
import type { CSSProperties } from 'react';
import { normalizeStatus, statusLabel } from '../../../../components/StatusChip';
import type { StatusKind } from '../../../../gateway/types';
import { t } from '../../../../i18n';
import { DEPTH_COLOR_DEFAULTS, hueOfDepth } from '../../../../state/depth-color';
import { avatarMonogram } from '../../../auth/avatar-initial';
import { SESSION_STATUS_DOT_CLASS } from '../../../chat/SessionList';
import type { PreviewMeta } from '../../preview-registry';

export const preview: PreviewMeta = {
  title: 'SessionAgentCue',
  titleKey: 'designLab.preview.sessionAgentCue.title',
  descriptionKey: 'designLab.preview.sessionAgentCue.desc',
  group: 'chat',
  order: 5,
};

const K = 'designLab.preview.sessionAgentCue.';
/** 16 态表序＝SESSION_STATUS_DOT_CLASS 字面量键序（单源，不维护第二份清单）。 */
const STATES = Object.keys(SESSION_STATUS_DOT_CLASS) as StatusKind[];
/** 样例 agent（设计稿 §3）：monogram 走生产 avatarMonogram 双字母规则 ⇒ AL。 */
const NAME = 'Ada Lovelace';
const MONOGRAM = avatarMonogram(NAME) ?? '';

/** 圆点形态 i18n 键：由圆点类组合派生（判定序：slash > double > hollow > sm > solid）。
 *  用户新裁后状态**不再用边框环**，图鉴同步改为解析 `sct-cue-*`。 */
function dotShapeKey(cls: string): string {
  if (cls.includes('sct-cue-slash')) return `${K}dot.slash`;
  if (cls.includes('sct-cue-double')) return `${K}dot.double`;
  if (cls.includes('sct-cue-hollow')) return `${K}dot.hollow`;
  if (cls.includes('sct-cue-sm')) return `${K}dot.solidSm`;
  if (cls.includes('sct-cue-dot')) return `${K}dot.solid`;
  return `${K}dot.none`;
}

/** 颜色 token 名：由 sct-cue-<tone> 派生（全既有 token，零新色值）。 */
function dotToken(cls: string): string | undefined {
  for (const tone of ['amber', 'danger', 'ok', 'muted']) {
    if (cls.includes(`sct-cue-${tone}`)) return `--${tone}`;
  }
  return undefined;
}

interface CueOpts {
  depth?: number;
  temporary?: boolean;
  retired?: boolean;
}

function Cue({ kind, opts = {} }: { kind: StatusKind; opts?: CueOpts }) {
  const ringClass = SESSION_STATUS_DOT_CLASS[normalizeStatus(kind)];
  const depthHue =
    opts.depth === undefined ? undefined : hueOfDepth(opts.depth, DEPTH_COLOR_DEFAULTS);
  const depthProps =
    depthHue === undefined
      ? {}
      : { 'data-depth': opts.depth, style: { '--depth-h': String(depthHue) } as CSSProperties };
  const roleProps = opts.temporary === true ? { 'data-role': 'temporary' } : {};
  /* cue markup 锚 SessionList.tsx:676-694（affected 叶：cue 变更须同步本样例）。
     重复 ≤6 行：class＋role/aria＋depthProps/roleProps＋monogram；退役空心不叠环＋aria-hidden。 */
  const cueProps =
    opts.retired === true
      ? { className: 'session-agent-cue retired', 'aria-hidden': true }
      : {
          className: `session-agent-cue ${ringClass}`.trim(),
          role: 'img' as const,
          'aria-label': `${statusLabel(kind)}（${NAME}）`,
          ...depthProps,
          ...roleProps,
        };
  return <span {...cueProps}>{MONOGRAM}</span>;
}

/** 放大通道（D2）：zoom:4 布局级放大，环几何随比例清晰；@supports 回落 scale(4)。
    仅 zoom/transform 几何，零色值；sac- 前缀防与 legacy/utilities 撞名。 */
function ZoomStyle() {
  return (
    <style>{`
      .sac-zoom4 { zoom: 4; display: inline-flex; }
      @supports not (zoom: 4) {
        .sac-zoom4 { zoom: 0; transform: scale(4); transform-origin: center; }
      }
    `}</style>
  );
}

/** 双视图（D2）：真实 16px＋放大 64px；caption＝语言无关纯数值（不走 i18n）。 */
function CuePair({ kind, opts = {} }: { kind: StatusKind; opts?: CueOpts }) {
  return (
    <div className="flex items-end gap-3">
      <div className="flex flex-col items-center gap-1">
        <Cue kind={kind} opts={opts} />
        <span className="font-mono text-2xs text-faint">16px</span>
      </div>
      <div className="flex flex-col items-center gap-1">
        <div className="flex size-16 items-center justify-center">
          <span className="sac-zoom4">
            <Cue kind={kind} opts={opts} />
          </span>
        </div>
        <span className="font-mono text-2xs text-faint">64px</span>
      </div>
    </div>
  );
}

/** 释义图一格（§5）：4× 样例（家族格三样并排）＋短语＋一行注。 */
function LegendTile({
  samples,
  phraseKey,
  noteKey,
  wide = false,
}: {
  samples: readonly { kind: StatusKind; opts?: CueOpts }[];
  phraseKey: string;
  noteKey: string;
  wide?: boolean;
}) {
  return (
    <div
      className={`flex flex-col gap-2 rounded-sm bg-surface p-3${wide ? ' col-span-full compact:col-span-1' : ''}`}
    >
      <div className="flex min-h-16 items-center gap-3">
        {samples.map((s) => (
          <div key={s.kind} className="flex size-16 items-center justify-center">
            <span className="sac-zoom4">
              <Cue kind={s.kind} opts={s.opts} />
            </span>
          </div>
        ))}
      </div>
      <div className="text-md font-semibold text-ink">{t(phraseKey)}</div>
      <div className="text-xs text-muted">{t(noteKey)}</div>
    </div>
  );
}

/** 释义图 6 格（§5 逐格）：宽档 3 列／compact 2 列，家族格 compact 占整行防三样挤列。 */
function Legend() {
  return (
    <div className="flex flex-col gap-3">
      <h3 className="text-md font-semibold text-ink">{t(`${K}legend.title`)}</h3>
      <div className="grid grid-cols-2 gap-3 compact:grid-cols-3">
        <LegendTile
          wide
          samples={[{ kind: 'running' }, { kind: 'queued' }, { kind: 'waiting' }]}
          phraseKey={`${K}legend.amber`}
          noteKey={`${K}legend.amberNote`}
        />
        <LegendTile
          samples={[{ kind: 'pending' }]}
          phraseKey={`${K}legend.none`}
          noteKey={`${K}legend.noneNote`}
        />
        <LegendTile
          samples={[{ kind: 'running' }]}
          phraseKey={`${K}legend.pulse`}
          noteKey={`${K}legend.pulseNote`}
        />
        <LegendTile
          samples={[{ kind: 'completed' }]}
          phraseKey={`${K}legend.completed`}
          noteKey={`${K}legend.completedNote`}
        />
        <LegendTile
          samples={[{ kind: 'failed' }]}
          phraseKey={`${K}legend.danger`}
          noteKey={`${K}legend.dangerNote`}
        />
        <LegendTile
          samples={[{ kind: 'cancelled' }]}
          phraseKey={`${K}legend.cancelled`}
          noteKey={`${K}legend.cancelledNote`}
        />
      </div>
    </div>
  );
}

/** 16 态标本格（§3）：双视图＋状态名（复用 status.*）＋kind＋五字段。 */
function SpecCell({ kind }: { kind: StatusKind }) {
  const cls = SESSION_STATUS_DOT_CLASS[normalizeStatus(kind)];
  const token = dotToken(cls);
  const rows = [
    { label: t(`${K}field.dot`), value: t(dotShapeKey(cls)) },
    { label: t(`${K}field.color`), value: token ?? '—', token },
    {
      label: t(`${K}field.motion`),
      // 用户裁「默认无动效」：圆点恒为静态，图鉴固定展示静态（不再有 pulse 判定）。
      value: t(`${K}motion.static`),
    },
    { label: t(`${K}field.when`), value: t(`${K}when.${kind}`) },
    { label: t(`${K}field.a11y`), value: `${statusLabel(kind)}（${NAME}）` },
  ];
  return (
    <article className="flex flex-col gap-2 rounded-sm bg-surface p-3">
      <div className="flex items-center gap-3">
        <CuePair kind={kind} />
        <div className="flex min-w-0 flex-col gap-0.5">
          <strong className="text-md font-semibold text-ink">{statusLabel(kind)}</strong>
          <code className="font-mono text-2xs text-faint">{kind}</code>
        </div>
      </div>
      <dl className="flex flex-col gap-1">
        {rows.map((row) => (
          <div key={row.label} className="flex gap-2 text-xs">
            <dt className="w-16 shrink-0 text-muted">{row.label}</dt>
            <dd className="min-w-0 text-ink">
              {row.token !== undefined && (
                <span
                  className="mr-1 inline-block size-2.5 rounded-full align-[-1px]"
                  style={{ background: `var(${row.token})` }}
                />
              )}
              {row.value}
            </dd>
          </div>
        ))}
      </dl>
    </article>
  );
}

/** 矩阵格（§4）：标题＋mono 注＋双视图；无 agent 格＝虚线占位（仅标注，非生产样式）。 */
function MatrixCell({
  title,
  note,
  kind,
  opts,
  placeholder = false,
}: {
  title: string;
  note: string;
  kind: StatusKind;
  opts?: CueOpts;
  placeholder?: boolean;
}) {
  return (
    <article className="flex flex-col gap-2 rounded-sm bg-surface p-3">
      <div className="flex items-center gap-3">
        {placeholder ? (
          <div className="flex items-end gap-3">
            <div className="flex flex-col items-center gap-1">
              <span className="size-4 rounded-full border border-dashed border-faint" />
              <span className="font-mono text-2xs text-faint">16px</span>
            </div>
            <div className="flex flex-col items-center gap-1">
              <span className="size-16 rounded-full border border-dashed border-faint" />
              <span className="font-mono text-2xs text-faint">64px</span>
            </div>
          </div>
        ) : (
          <CuePair kind={kind} opts={opts} />
        )}
        <div className="flex min-w-0 flex-col gap-0.5">
          <strong className="text-md font-semibold text-ink">{title}</strong>
          <code className="font-mono text-2xs text-faint">{note}</code>
        </div>
      </div>
    </article>
  );
}

/** 深度/角色/退役/无 agent 矩阵（§4）：样例统一叠 running 环展示色相×环正交。 */
function Matrix() {
  return (
    <div className="flex flex-col gap-3">
      <h3 className="text-md font-semibold text-ink">{t(`${K}matrix.title`)}</h3>
      <p className="text-xs text-muted">{t(`${K}matrix.depthNote`)}</p>
      <div
        className="grid gap-3"
        style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(360px, 1fr))' }}
      >
        {[0, 1, 2, 3, 4].map((depth) => (
          <MatrixCell
            key={depth}
            title={`depth ${depth}`}
            note={`hue ${hueOfDepth(depth, DEPTH_COLOR_DEFAULTS)}`}
            kind="running"
            opts={{ depth }}
          />
        ))}
        <MatrixCell title={t(`${K}matrix.noDepth`)} note="accent-ink" kind="running" />
        <MatrixCell
          title={t(`${K}matrix.temporary`)}
          note="data-role=temporary"
          kind="running"
          opts={{ temporary: true }}
        />
        <MatrixCell
          title={t(`${K}matrix.retired`)}
          note={t(`${K}matrix.retiredNote`)}
          kind="running"
          opts={{ retired: true }}
        />
        <MatrixCell
          title={t(`${K}matrix.noAgent`)}
          note="cueMonogram=null"
          kind="pending"
          placeholder
        />
      </div>
    </div>
  );
}

export default function SessionAgentCuePreview() {
  return (
    <div className="flex flex-col gap-5">
      <ZoomStyle />
      <Legend />
      <div className="flex flex-col gap-3">
        <h3 className="font-mono text-md font-semibold text-ink">16 × session-agent-cue</h3>
        <div
          className="grid gap-3"
          style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(360px, 1fr))' }}
        >
          {STATES.map((kind) => (
            <SpecCell key={kind} kind={kind} />
          ))}
        </div>
      </div>
      <Matrix />
    </div>
  );
}
