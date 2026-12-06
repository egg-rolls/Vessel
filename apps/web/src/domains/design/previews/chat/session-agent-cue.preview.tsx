/**
 * 会话头像与状态环图鉴（批B T1；设计稿 docs/dev/design/q-avatar-ring-gallery-design.md）。
 * 直答「有些头像框有黄色的、有些又没有、有些仅闪烁」：释义图 6 格置顶＋16 态标本
 * （真实 16px＋zoom:4 放大 64px 并排）＋深度/角色/退役/无 agent 矩阵。
 * 单源复用：SESSION_RING_CLASS／normalizeStatus／statusLabel／avatarMonogram／hueOfDepth；
 * 环样式消费 chat.css sct-ring-*（全局 legacy 层），零新色值/零新 token；只读静态数据不发 RPC。
 */
import type { CSSProperties } from 'react';
import { normalizeStatus, statusLabel } from '../../../../components/StatusChip';
import type { StatusKind } from '../../../../gateway/types';
import { t } from '../../../../i18n';
import { DEPTH_COLOR_DEFAULTS, hueOfDepth } from '../../../../state/depth-color';
import { avatarMonogram } from '../../../auth/avatar-initial';
import { SESSION_RING_CLASS } from '../../../chat/SessionList';
import type { PreviewMeta } from '../../preview-registry';

export const preview: PreviewMeta = {
  title: 'SessionAgentCue',
  titleKey: 'designLab.preview.sessionAgentCue.title',
  descriptionKey: 'designLab.preview.sessionAgentCue.desc',
  group: 'chat',
  order: 5,
};

const K = 'designLab.preview.sessionAgentCue.';
/** 样例 agent（设计稿 §3）：monogram 走生产 avatarMonogram 双字母规则 ⇒ AL。 */
const NAME = 'Ada Lovelace';
const MONOGRAM = avatarMonogram(NAME) ?? '';

interface CueOpts {
  depth?: number;
  temporary?: boolean;
  retired?: boolean;
}

function Cue({ kind, opts = {} }: { kind: StatusKind; opts?: CueOpts }) {
  const ringClass = SESSION_RING_CLASS[normalizeStatus(kind)];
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
        {samples.map((s, i) => (
          <div key={`${s.kind}-${i}`} className="flex size-16 items-center justify-center">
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

export default function SessionAgentCuePreview() {
  return (
    <div className="flex flex-col gap-5">
      <ZoomStyle />
      <Legend />
    </div>
  );
}