/**
 * CLI 侧 lifecycle.stage 发射适配（R-24／R-27 共用）。
 *
 * 只管三件 CLI 特有的事，事件形状/校验全部复用 `@vessel-agent/serve` 的
 * `lifecycle-stage.ts`（纯零 IO）：
 * 1. **actor 派生**：CLI 没有 principal，principal_key 用既有**面标记**
 *    `cli:gateway`（restart-audit.ts 先例，非身份）；kind 用 `isHumanTerminal()` 的
 *    TTY 提示级判定（human / agent）。**不新增身份源、不读 SERVER_ENV**。
 * 2. **发射通道复用**：stdout 走 `formatEventLine('lifecycle.stage', fields)`；
 *    需要落盘时走既有 `persistStopAuditLine`（同一 sink，零新通道）。
 * 3. action_id 起点：一次 stop/restart 动作创建一个 emitter，stopGateway / 各组件
 *    阶段共用同一实例（elapsed 不中途归零）。
 *
 * @module vessel/cli/fleet/lifecycle-stage-emit
 */

import {
  CLI_RESTART_PRINCIPAL_KEY,
  createLifecycleStageEmitter,
  formatEventLine,
  LIFECYCLE_STAGE_EVENT,
  type LifecycleStageActor,
  type LifecycleStageEmitter,
  lifecycleActorFromSourceMarker,
  lifecycleStageFields,
  newLifecycleActionId,
} from '../../../../packages/serve/src/index';
import { isHumanTerminal } from '../../../gateway/gateway-banner';
import { persistStopAuditLine } from '../../../gateway/stop-drain';
import { ui } from '../../output';

/**
 * CLI actor：面标记 + TTY 提示级 kind。
 *
 * 诚实界：非 TTY 无法区分「agent 经 bash 调 CLI」与「非交互人类」——这里按 agent
 * 记（动作回执的**发起面**是工具/脚本），principal_key 恒为面标记哈希；真正的
 * 身份归因仍在 capability-audit（writer_role，既有口径）。
 */
export function cliLifecycleActor(options: { humanTerminal?: boolean } = {}): LifecycleStageActor {
  const humanTerminal = options.humanTerminal ?? isHumanTerminal();
  return lifecycleActorFromSourceMarker(
    CLI_RESTART_PRINCIPAL_KEY,
    humanTerminal ? 'human' : 'agent',
  );
}

export interface CliLifecycleStageEmitterOptions {
  /** 显式 action id（--self 编排者复用交接文件里的 id）；缺省新生成。 */
  actionId?: string;
  actor?: LifecycleStageActor;
  print: (line: string) => void;
  printErr?: (line: string) => void;
  /** 落盘目标（gateway.log / node-*.log）；省略 = 只 stdout。 */
  logPath?: string;
  monotonicNow?: () => number;
  wallNow?: () => number;
}

/** CLI 侧 emitter（形状/校验在 core；这里只接通道）。 */
export function createCliLifecycleStageEmitter(
  options: CliLifecycleStageEmitterOptions,
): LifecycleStageEmitter {
  const actionId = options.actionId ?? newLifecycleActionId();
  const actor = options.actor ?? cliLifecycleActor();
  const printErr = options.printErr ?? options.print;
  return createLifecycleStageEmitter({
    actionId,
    actor,
    ...(options.monotonicNow !== undefined ? { monotonicNow: options.monotonicNow } : {}),
    ...(options.wallNow !== undefined ? { wallNow: options.wallNow } : {}),
    emit: (event) => {
      const line = formatEventLine(LIFECYCLE_STAGE_EVENT, lifecycleStageFields(event));
      if (event.outcome === 'failed' || event.outcome === 'partial') {
        printErr(ui.warn(line));
      } else if (event.stage === 'stopped' || event.stage === 'ready') {
        options.print(ui.ok(line));
      } else {
        options.print(ui.dim(line));
      }
      if (options.logPath !== undefined) {
        // 同一持久化 sink（persistStopAuditLine），不新开第三通道。
        void persistStopAuditLine(options.logPath, line);
      }
    },
  });
}
