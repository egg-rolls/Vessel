/**
 * CLI 命令单一真相源 · 命令定义机器（W1-2 纯移动自 command-spec.ts，零行为变更）。
 *
 * defineCommand / defaultSummaryKey / SummaryField / DefaultSummaryKey 与私有 Camel
 * 派生原样搬移；脊柱 re-export 保持原导出面。域文件运行时 import 本文件；
 * 本文件对脊柱仅 import type（编译期擦除，零运行时环）。
 *
 * @module vessel/cli-command-spec
 */

import type { MessageKey } from '../../i18n';
import type { CommandContext, CommandSpec, CommandSpecBase, ParsedCommand } from '../command-spec';

// ── i18n 键 path 约定派生（§8.8 main 裁定） ──

/** 'install-service' → 'installService'（类型级）。 */
type CamelCase<S extends string> = S extends `${infer H}-${infer T}`
  ? `${H}${Capitalize<CamelCase<T>>}`
  : S;

/** ['gateway','nodes','list'] → 'gatewayNodesList'（类型级）。 */
type CamelPath<P extends readonly unknown[]> = P extends readonly [
  infer H extends string,
  ...infer T extends readonly unknown[],
]
  ? T extends readonly []
    ? CamelCase<H>
    : `${CamelCase<H>}${Capitalize<CamelPath<T>>}`
  : '';

/** 派生摘要键：help.cmd.<camelPath>。 */
export type DefaultSummaryKey<P extends readonly unknown[]> = `help.cmd.${CamelPath<P>}`;

/** 运行时派生（与类型级 CamelPath 同口径；投射层用）。 */
export function defaultSummaryKey(path: readonly string[]): string {
  const camel = path
    .map((segment, index) => {
      const parts = segment.split('-');
      const head = parts[0] ?? '';
      const tail = parts
        .slice(1)
        .map((p) => (p === '' ? '' : (p[0]?.toUpperCase() ?? '') + p.slice(1)))
        .join('');
      const joined = head + tail;
      return index === 0
        ? joined
        : joined === ''
          ? ''
          : (joined[0]?.toUpperCase() ?? '') + joined.slice(1);
    })
    .join('');
  return `help.cmd.${camel}`;
}

/**
 * 摘要键约束：派生键 ∈ MessageKey 时 summary 可省（投射层派生）；
 * 否则强制显式 MessageKey（既有键不合约定者，如 gateway install-service →
 * help.cmd.gatewayInstall）。编译期守卫不降（D3）。
 */
export type SummaryField<P extends readonly unknown[]> =
  DefaultSummaryKey<P> extends MessageKey
    ? { readonly summary?: MessageKey }
    : { readonly summary: MessageKey };

/**
 * 定义一条命令（const 泛型保留 flag/path 字面量 → ParsedFlags 映射互锁）。
 * summary 缺省时由 path 派生（§8.8）；派生键不在 catalog 时类型强制显式。
 * validate 接收完整 ParsedCommand（flags + positionals + globals；实施微调：
 * 跨字段约束需读全局层，如 stop 的 connect×selector，候 lead 知悉）。
 */
export function defineCommand<const P extends readonly unknown[], const S extends CommandSpecBase>(
  spec: S & { readonly path: P } & SummaryField<P> & {
      readonly groupSummary?: MessageKey;
      readonly validate?: (parsed: ParsedCommand<S>) => string | null | Promise<string | null>;
      readonly load: () => Promise<{
        run: (parsed: ParsedCommand<S>, ctx: CommandContext) => Promise<number | undefined>;
        domain?: (parsed: ParsedCommand<S>) => unknown;
      }>;
    },
): CommandSpec {
  const summary = (spec as { summary?: MessageKey }).summary;
  return {
    ...spec,
    summary: summary ?? (defaultSummaryKey(spec.path) as MessageKey),
  } as unknown as CommandSpec;
}
