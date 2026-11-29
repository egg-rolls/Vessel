/**
 * CLI 命令单一真相源 · 跨域共享 helper（W1-2 纯移动自 command-spec.ts，零行为变更）。
 *
 * gateway/node/hub 组件族辅助：selectorFromFlags/gatewayPortOverride/
 * selectorExclusiveError/normalizedSelector 供 gateway 与 misc（start/stop/restart），
 * unknownFor/targetingError 供多域。原样搬移，仅加 export。
 *
 * @module vessel/cli-command-spec
 */

import type { Globals } from '../command-spec';
import { parsePort } from '../parse-validators';
import type { FlagValueKind } from './flags';

// ── gateway / node / hub 组件族辅助（S3） ──

/** 选择器 flags → GatewaySelector（现 parseGatewaySelectorArg 口径）。 */
export function selectorFromFlags(f: {
  '--instance'?: string;
  '--port'?: number;
  '--all'?: boolean;
}): {
  instance?: string;
  port?: number;
  all?: boolean;
} {
  return {
    ...(f['--instance'] !== undefined ? { instance: f['--instance'] } : {}),
    ...(f['--port'] !== undefined ? { port: f['--port'] } : {}),
    ...(f['--all'] === true ? { all: true } : {}),
  };
}

/** gateway stop/status/restart/reload --port：拒绝 0 + 每命令文案。 */
export function gatewayPortOverride(command: string): {
  value: FlagValueKind;
  invalidError: (raw: string) => string;
} {
  return {
    value: {
      kind: 'number',
      placeholder: '<N>',
      parse: (raw) => {
        const p = parsePort(raw);
        return p === null || p === 0 ? null : p;
      },
    },
    invalidError: (raw) => `Invalid --port for gateway ${command}: ${raw} (1-65535)`,
  };
}

/** 选择器互斥文案（现 gatewaySelectorError）。 */
export function selectorExclusiveError(command: string): string {
  return `gateway ${command} accepts only one of --instance, --port, --all`;
}

/** 未知 flag 文案（现态 parser 默认口径：Unknown argument for <label>: X）。 */
export function unknownFor(label: string): (token: string) => string {
  return (token) => `Unknown argument for ${label}: ${token}`;
}

/** agent/team/federation targeting 校验（现 extractTargetFlags 口径：--connect 或 --node）。 */
export function targetingError(g: Globals): string | null {
  const connectOnly =
    g.connectTokenArg !== null ? '--connect-token' : g.caArg !== null ? '--ca' : null;
  if (connectOnly !== null && g.connectArg === null && g.nodeTargetArg === null) {
    return `${connectOnly} requires --connect or --node`;
  }
  return null;
}

/** 空选择器归一 {all:true}（现 parseStopArgs/parseRestartArgs 口径）。 */
export function normalizedSelector(f: {
  '--instance'?: string;
  '--port'?: number;
  '--all'?: boolean;
}): {
  instance?: string;
  port?: number;
  all?: boolean;
} {
  const selector = selectorFromFlags(f);
  const hasSelector =
    selector.instance !== undefined || selector.port !== undefined || selector.all === true;
  return hasSelector ? selector : { all: true };
}
