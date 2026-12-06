/**
 * usage 图表组件（q-usage-charts 设计 §12.2 M1）。
 *
 * 本批只有 C1 比率细条接入页面（经 `Stat` 的 `hint` 槽注入）；`ChartFrame` /
 * `ChartLegend` / `ChartBadge` 是为 M2（C2 按天柱）/ M3（C4 按模型条）预留的
 * 静态骨架——纯 props 驱动、零数据逻辑、零新增依赖（手写 HTML，§11）。
 * 配色只走既有语义 token（§8）：填充 `--accent`、轨 `--surface-sunken`、
 * Completion 图例 `--muted`；不写任何色值字面量，深色由 token 层自动切换。
 */
import { Badge } from '@vessel-agent/plugin-ui';
import type { ReactNode } from 'react';
import type { Translator } from './i18n';

/**
 * C1 比率细横条（§2.1）：轨 = 100%，填充 = 比率；长度是唯一编码，单色。
 * `undefined` / 非法值**不画条也不画空轨**（空轨会被读成 0%，§5.3 / R3 / R11）；
 * 真实 0 值画空填充的轨（0% 是事实）。填充截到 100%，不外推（R11）。
 * 装饰性 `aria-hidden`：精确值已在 `Stat` 的 value 文本里（§10.2）。
 * 两个 `<span>`（§11.1），可合法注入 `Stat` hint 的 `<span>` 槽。
 */
export function RatioMeter({ value }: { value: number | undefined }) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  // 两位小数足够：DOM 里不出现 97.83456789% 这种噪声（承 ComposerContextMeter 口径）。
  const percent = Math.round(Math.min(1, value) * 10000) / 100;
  return (
    <span aria-hidden="true" className="block h-1.5 w-full overflow-hidden rounded-full bg-sunken">
      <span className="block h-full rounded-full bg-accent" style={{ width: `${percent}%` }} />
    </span>
  );
}

/**
 * 图框（§3.3）：沿用既有容器族 `rounded-md bg-raised shadow-elev-1 px-4 py-3`，
 * 图头沿用 `TableHeading` 字号族（h2 · mono · 2xs · uppercase），不新造容器样式。
 * M2/M3 预留接口：
 * - `actions`：图头右侧槽（M2 放 `SegmentedTabs` 度量切换＋图例＋徽标；M3 放筛选 chip）；
 * - `children`：绘图区（M2 的 C2 槽位柱图 / M3 的 C4 横条），本批不实现；
 * - `skeleton`：S1 图框骨架——绘图区一块 sunken 占位，**不画假柱**（§5.2），
 *   高度按三档图高预算（绘图区 108/128/148px，§3.3）。
 */
export function ChartFrame({
  title,
  actions,
  children,
  skeleton = false,
}: {
  title: string;
  actions?: ReactNode;
  children?: ReactNode;
  skeleton?: boolean;
}) {
  return (
    <section className="flex flex-col gap-2 rounded-md bg-raised px-4 py-3 shadow-elev-1">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-mono text-2xs uppercase tracking-widest text-muted">{title}</h2>
        {actions != null ? <div className="ml-auto flex items-center gap-2">{actions}</div> : null}
      </div>
      {skeleton ? (
        <div
          aria-hidden="true"
          className="h-[108px] animate-pulse rounded-xs bg-sunken motion-reduce:animate-none compact:h-[128px] wide:h-[148px] dark:bg-deep"
        />
      ) : (
        children
      )}
    </section>
  );
}

/**
 * 图例（§3.4 / §8.2）：Prompt = `--accent`、Completion = `--muted`，两系列同一
 * 组件在 C2 / C4 图头各渲染一次（M2/M3 接入）。色块装饰性 `aria-hidden`，
 * 系列名是可见文本——颜色不是唯一载体（R10）。复用既有键，不新增 i18n。
 */
export function ChartLegend({ t }: { t: Translator }) {
  return (
    <span className="flex items-center gap-2 text-xs text-muted">
      <span className="flex items-center gap-1">
        <span aria-hidden="true" className="size-2 rounded-xs bg-accent" />
        {t('usage.th.prompt')}
      </span>
      <span className="flex items-center gap-1">
        <span aria-hidden="true" className="size-2 rounded-xs bg-muted" />
        {t('usage.th.completion')}
      </span>
    </span>
  );
}

/**
 * 图头徽标（§6.4 / §9.2）：`partial`＝覆盖不全「部分合计」（M2 起与斜纹成对
 * 出现，R1/R2/R10）；`window`＝S2 渐进中间态「前 {days} 天」（§5.4，只标当前
 * 窗口，不与页面级「正在补齐」重复语义）。复用既有 `Badge`（neutral），不新造
 * 样式；徽标是可见文本，纹理对读屏无意义时由它承担语义。
 */
export type ChartBadgeProps =
  | { kind: 'partial'; t: Translator }
  | { kind: 'window'; days: number; t: Translator };

export function ChartBadge(props: ChartBadgeProps) {
  return (
    <Badge>
      {props.kind === 'partial'
        ? props.t('chart.badge.partial')
        : props.t('chart.badge.window', { days: props.days })}
    </Badge>
  );
}
