/**
 * 会话页成员模型切换入口（model-registry P2）。
 *
 * 切换动作 = 成员级 pin 变更（canonical `agents.update {model}`，现有 wire 字段，零新增）：
 * q-model-live-switch D-A=a 即时 respawn —— 有活体 ⇒ 立即重生新 body 生效（当前 run 中断
 * 重启）；无活体 / 重生失败 ⇒ 下一具 body 生效（respawn_error fail-loud）。确认闸 = D-A/D-D
 * 合取：self（会话成员）+ 活跃 run ⇒ ConfirmDialog（run 中断臂）；self + 无活跃 run 免二次。
 * 新 body 首 run 由 backend 自动追加 model-change-notice 环境信息卡（前端零新卡）。
 * toast 按返回元数据三态诚实呈现，不造无条件「立即生效」假象。
 * 空 = 不修改（wire 拒空串 model；unpin 属另行批准的语义变更，本期不做）。
 *
 * 入口挂在会话输入框工具栏（`Composer` → `ComposerField` 扩展槽）：会话带归属成员
 * （`session.agent`）才显示；紧凑 pill 显示当前模型，读 `sessions.get.system_context.model`
 * （这具 body 最后看到的模型）。pill 窄宽（max-w-36）+ 截断，完整模型名进 Tooltip。
 * 打开弹窗时经 `agents.get` 读显式 pin（model-registry A+B 用户批准，只读 DTO），
 * 有 pin 则预填选择器并展示「当前固定」；读失败诚实降级（不显示 pin、不预填）。
 *
 * draft 模式（q-agent-model-selector B1）：`agentId` 缺省 = agent 尚未创建（新会话
 * 草稿）。不读 agents.get、不写 agents.update —— 选择落草稿槽 pending
 * （`draftModel` / `onDraftModelChange`，composerDraftStore 按 draftKey 键控），
 * 首次发送随 `agents.create` 透传落 agent 级单源。空值 = 清除 pending = 跟随节点
 * 默认（L-004 不物化）。pill / ModelPicker / 弹窗全 reuse agent 模式，不造第二套。
 */
import { useRef, useState } from 'react';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { ModalShell } from '../../components/Modal';
import { ModelPicker } from '../../components/ModelPicker';
import { useToast } from '../../components/ToastProvider';
import { Tooltip } from '../../components/Tooltip';
import { Button, cn, Field, Icon } from '../../components/ui';
import { useConnection } from '../../gateway/ConnectionProvider';
import { useNodes } from '../../gateway/NodeProvider';
import { t, useLocale } from '../../i18n';
import { composerQuietIconTone } from './composer-controls';
import { errorMessage } from './errors';

export interface MemberModelSwitchProps {
  /** agent 模式：归属成员 id。缺省 = draft 模式（agent 尚未创建，值落草稿槽）。 */
  agentId?: string;
  agentName?: string;
  /** 这具 body 最后看到的模型（system_context.model）；缺省 = 未知，不显示假值。 */
  currentModel?: string;
  /** draft 模式：草稿槽 pending 值；缺省 = 跟随节点默认（不物化）。 */
  draftModel?: string;
  /** draft 模式：写草稿槽（undefined = 清除 pending）。缺省时 draft 提交不可用。 */
  onDraftModelChange?: (model: string | undefined) => void;
}

/**
 * 工具栏紧凑 pill（文本控件）：与回形针 / 发送键同族 —— 同一个 --control-h 高度、
 * rounded-full、--surface-sunken 底、--line-strong 描边，色调复用次要动作 quiet 档
 * （静止 --muted、hover --ink、禁用 --faint 且形状不塌）。不是正圆所以不套
 * composerIconControlClass（那是 32px 方盒），只共享高度 / 底色 / 描边 token。
 * 宽度收窄到 max-w-36，模型名超长由内部 span 截断（ellipsis）。
 */
const memberModelPillClass = cn(
  'h-control max-w-36 flex-none gap-1 rounded-full border border-line-strong bg-sunken px-2.5 py-0 text-xs disabled:opacity-100',
  // 触屏 44px：与右侧思考 pill（plugin-ui TOOLBAR_PILL_CLASS 的 pointer-coarse:min-h-touch）
  // 同高 —— 同一行里两个 pill 不该一高一矮。
  'pointer-coarse:min-h-touch',
  // 键盘焦点环换低调灰（用户验收③，与 thinking pill 同构）：抵掉 Button 基类的
  // 主题色 ring-accent + offset；鼠标点击本就不触发 focus-visible，无额外 border。
  'focus-visible:ring-line-strong focus-visible:ring-offset-0',
  composerQuietIconTone,
);

export function MemberModelSwitch({
  agentId,
  agentName,
  currentModel,
  draftModel,
  onDraftModelChange,
}: MemberModelSwitchProps) {
  useLocale();
  const toast = useToast();
  const { client, hasToken, connectionState } = useConnection();
  const { current } = useNodes();
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  const [pin, setPin] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // D-A/D-D 合取确认（闸1 修订）：confirming = picker 已关、ConfirmDialog 独占壳（绑定 D）。
  const [confirming, setConfirming] = useState(false);
  // self = 该会话 agent（agentId prop 本身，会话面「自己」= 当前会话成员）⇒ 本组件
  // 跨成员臂恒假，确认仅由「活跃 run（respawn 将中断）」臂触发；roster 选择源已弃
  // （确认态不随无关导航漂移）。活跃 run 源 = submit 时 agents.get 新鲜读回（现有 RPC）。
  // 打开序号：防止上一次打开的迟到 fetch 覆盖本次状态。
  const openSeq = useRef(0);
  // draft 模式（B1）：agent 尚未创建 —— 不读 agents.get / 不写 agents.update，
  // 选择落草稿槽 pending，首次发送随 createAgent 透传。
  const isDraft = agentId === undefined;
  const name = agentName?.trim() || agentId || '';
  const canWrite = hasToken && connectionState === 'open';
  const shownModel = isDraft ? draftModel : currentModel;
  const knownModel = shownModel !== undefined && shownModel !== '' ? shownModel : undefined;
  // Tooltip / 无障碍名：动作说明 + 完整模型名（pill 内截断，悬浮看全名）。
  const tooltipBase = isDraft ? t('chat.memberModel.draftTooltip') : t('chat.memberModel.tooltip');
  const label = knownModel !== undefined ? `${tooltipBase} · ${knownModel}` : tooltipBase;

  const openModal = () => {
    const seq = ++openSeq.current;
    setValue(isDraft ? (draftModel ?? '') : '');
    setPin(undefined);
    setError(null);
    setOpen(true);
    // draft：无 agent 记录可回读，预填草稿 pending 即可。
    if (isDraft) return;
    // 显式 pin 只读回显（A+B）；agents.get 不可用 / 旧 gateway 无字段 → 静默降级。
    client
      .rpc<{ agent?: { model?: string } }>('agents.get', { agent_id: agentId })
      .then((result) => {
        if (seq !== openSeq.current) return;
        const model = result.agent?.model;
        if (typeof model === 'string' && model !== '') {
          setPin(model);
          setValue(model);
        }
      })
      .catch(() => {}); // benign: 切换器当前模型读探针——失败保持旧显示（submit 路径自有错误处理）。
  };

  const submit = async () => {
    if (isDraft) {
      // draft：写草稿槽 pending（空 = 清除 = 跟随节点默认，L-004）；不上 wire。
      if (onDraftModelChange === undefined || value === (draftModel ?? '')) return;
      onDraftModelChange(value === '' ? undefined : value);
      setOpen(false);
      return;
    }
    if (busy || value === '' || value === pin) return;
    // D-A 用户裁「中断当前 run 须确认」：submit 时 agents.get 新鲜读回目标 state；
    // running / waiting_permission = 活跃 run（口径锚 member-status.ts）⇒ respawn 将中断
    // ⇒ ConfirmDialog（初始焦点取消；取消 = 不 update 不 respawn）。读回失败 / state 缺失
    // ⇒ fail-closed 确认。self + 无活跃 run 免二次（pill→submit 已是显式动作）。
    setBusy(true);
    let activeRun = true;
    try {
      const info = await client.rpc<{ agent?: { state?: string } }>('agents.get', {
        agent_id: agentId,
      });
      const raw = (info.agent?.state ?? '').trim().toLowerCase();
      activeRun = raw === '' ? true : raw === 'running' || raw === 'waiting_permission';
    } catch {
      // fail-closed：读回不可得 ⇒ 按有活跃 run 处理，走确认。
    }
    setBusy(false);
    if (activeRun) {
      setConfirming(true);
      setOpen(false);
      return;
    }
    await doUpdate();
  };

  /** agent 模式真正落 wire（self 无活跃 run 直提 / 活跃 run 确认后同径）。 */
  const doUpdate = async () => {
    if (isDraft || busy || value === '' || value === pin) return;
    setBusy(true);
    setError(null);
    try {
      const saved = await client.updateAgent({ agent_id: agentId, model: value });
      // M3 三态诚实（绑定 C）：respawn_error fail-loud 不静默；respawned 才说「已重生」；
      // next_body / 缺省（旧 gateway）沿用诚实「下一具 body」文案，禁无条件「已重生」。
      if (saved.respawn_error !== undefined) {
        toast.error(t('chat.memberModel.respawnFailed', { name, error: saved.respawn_error }));
      } else if (saved.applies_to === 'respawned') {
        toast.success(t('chat.memberModel.savedRespawned', { name }));
      } else {
        toast.success(t('chat.memberModel.saved', { name }));
      }
      setConfirming(false);
      setOpen(false);
      setValue('');
    } catch (caught) {
      setError(`${t('chat.memberModel.failed')}: ${errorMessage(caught)}`);
      // 确认径失败：关确认、重开 picker 呈现错误（value 保留，不静默）。
      setConfirming(false);
      setOpen(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Tooltip label={label}>
        <Button
          variant="plain"
          disabled={!canWrite}
          aria-label={label}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={openModal}
          className={memberModelPillClass}
        >
          <span className="min-w-0 truncate font-mono">
            {knownModel ?? t('chat.memberModel.button')}
          </span>
          <Icon name="chevron" size={12} className="rotate-90 text-faint" />
        </Button>
      </Tooltip>
      {open && (
        <ModalShell
          label={isDraft ? t('chat.memberModel.draftTitle') : t('chat.memberModel.title', { name })}
          onClose={() => {
            if (!busy) setOpen(false);
          }}
          closeOnBackdrop={!busy}
          closeLabel={t('common.close')}
          size="sm"
        >
          <h2 className="modal-title">
            {isDraft ? t('chat.memberModel.draftTitle') : t('chat.memberModel.title', { name })}
          </h2>
          <div className="flex flex-col gap-2">
            {pin !== undefined && (
              <p className="mt-1 mb-0 text-sm text-muted">
                {t('chat.memberModel.currentPin', { model: pin })}
              </p>
            )}
            {!isDraft && (
              <p className="mt-1 mb-0 text-sm text-muted">
                {knownModel !== undefined
                  ? t('chat.memberModel.currentBody', { model: knownModel })
                  : t('chat.memberModel.currentUnknown')}
              </p>
            )}
            <Field
              label={t('agents.form.model')}
              htmlFor="member-model-picker"
              hint={isDraft ? t('chat.memberModel.draftHint') : t('chat.memberModel.hint')}
            >
              <ModelPicker
                id="member-model-picker"
                node={current ?? undefined}
                value={value}
                onChange={setValue}
                aria-label={t('agents.form.model')}
              />
            </Field>
            {error && (
              <p className="form-error" role="alert">
                {error}
              </p>
            )}
            <div className="modal-actions">
              <Button onClick={() => setOpen(false)} disabled={busy}>
                {t('common.cancel')}
              </Button>
              <Button
                variant="primary"
                disabled={
                  busy ||
                  (isDraft
                    ? onDraftModelChange === undefined || value === (draftModel ?? '')
                    : value === '' || value === pin)
                }
                onClick={() => void submit()}
              >
                {busy
                  ? t('common.processing')
                  : isDraft
                    ? t('common.confirm')
                    : t('team.form.submitEdit')}
              </Button>
            </div>
          </div>
        </ModalShell>
      )}
      {confirming && (
        <ConfirmDialog
          title={t('chat.memberModel.crossConfirmTitle', { name })}
          body={t('chat.memberModel.runConfirmBody', { name, model: value })}
          danger
          busy={busy}
          confirmLabel={t('team.form.submitEdit')}
          onConfirm={() => void doUpdate()}
          onCancel={() => {
            if (!busy) setConfirming(false);
          }}
        />
      )}
    </>
  );
}
