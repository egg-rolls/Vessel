/**
 * 设置「引擎」节（冻结规范 §2.5，D-C 裁可；桌面壳专属，bridge 闸）。
 *
 * §2.5 张力裁准解（steward ec0f7883 / main 裁认）：本节 = 只读 StatusChip +
 * 人话说明 + 高级诊断默认折叠（S5）+ 状态机感知入口按钮 → 导航类 IPC
 * open-engine-page（仅 loadFile 壳自有管理页，零生命周期副作用）；真
 * start/stop/restart 在 file:// 管理页（变更类 senderFrame 闸红线不放宽）。
 *
 * 复用第一（§4.1）：StatusChip/Button/Tooltip 既有组件，零新组件零新 token。
 *
 * @module @vessel-agent/web/domains/settings/dialog/EngineSection
 */

import { useEngineState } from '../../../app/use-desktop-shell';
import { StatusChip } from '../../../components/StatusChip';
import { Tooltip } from '../../../components/Tooltip';
import { Button } from '../../../components/ui';
import { t } from '../../../i18n';

/** phase → StatusKind（字形/tone）+ 人话 label/desc key（S5：技术 phase 名仅诊断可见）。 */
const ENGINE_STATUS: Record<string, string> = {
  running: 'connected',
  adopted: 'connected',
  starting: 'running',
  stopping: 'cancelling',
  error: 'failed',
  absent: 'disconnected',
};
const ENGINE_LABEL: Record<string, string> = {
  running: 'engine.chip.running',
  adopted: 'engine.chip.running',
  starting: 'engine.chip.starting',
  stopping: 'engine.chip.stopping',
  error: 'engine.chip.error',
  absent: 'engine.chip.stopped',
};
const ENGINE_DESC: Record<string, string> = {
  running: 'engine.section.desc.running',
  adopted: 'engine.section.desc.adopted',
  starting: 'engine.section.desc.starting',
  stopping: 'engine.section.desc.stopping',
  error: 'engine.section.desc.error',
  absent: 'engine.section.desc.absent',
};

export function EngineSection() {
  const state = useEngineState();
  const bridge = window.vesselDesktop;
  if (state === undefined || bridge === undefined) {
    return <p className="text-sm text-muted">{t('engine.section.unavailable')}</p>;
  }
  const busy = state.phase === 'starting' || state.phase === 'stopping';
  const entryLabel =
    state.phase === 'absent' || state.phase === 'error'
      ? t('engine.action.start')
      : state.phase === 'running'
        ? t('engine.action.restart')
        : t('engine.action.manage');
  const facts = [
    `phase: ${state.phase}`,
    `dataDir: ${state.dataDir}`,
    `port: ${state.port}`,
    `pid: ${state.pid ?? '—'}`,
    `version: ${state.version ?? '—'}`,
    `config: ${state.configPath}`,
    `restarts: ${state.restartCount}`,
    `sidecar: ${state.sidecarAvailable ? 'ok' : 'missing'}`,
  ].join('\n');

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <StatusChip
          status={ENGINE_STATUS[state.phase]}
          label={t(ENGINE_LABEL[state.phase] ?? 'engine.chip.stopped')}
        />
        <span className="text-muted">
          {t(ENGINE_DESC[state.phase] ?? 'engine.section.desc.absent')}
        </span>
      </div>
      <Tooltip label={busy ? t('engine.reason.busy') : t('engine.entry.tooltip')}>
        <Button
          variant="primary"
          size="small"
          className="self-start"
          disabled={busy}
          title={busy ? t('engine.reason.busy') : t('engine.entry.tooltip')}
          onClick={() => void bridge.openEnginePage()}
        >
          {entryLabel}
        </Button>
      </Tooltip>
      {/* S5：技术事实唯一归处——默认折叠（无 open），mono sunken 井。 */}
      <details className="text-sm text-muted">
        <summary className="cursor-pointer select-none">{t('engine.diag.title')}</summary>
        <div className="mt-2 rounded-sm bg-sunken p-3 font-mono text-xs break-all whitespace-pre-wrap text-muted">
          {facts}
        </div>
        <div className="mt-2 rounded-sm bg-sunken p-3 font-mono text-xs break-all whitespace-pre-wrap text-faint">
          {state.logTail !== '' ? state.logTail : '—'}
        </div>
      </details>
    </div>
  );
}
