/**
 * Agent 编辑整页（canonical `agents.update`，单条批量形状）。
 *
 * name 立即生效；model 即时 respawn 生效（q-model-live-switch D-A=a，无活体 / 重生失败 ⇒
 * 下一具 body，respawn_error fail-loud）；system_prompt 从下一个 Body 生效。model 走 ModelPicker：
 * 存量 pin 经读 DTO 预填（model-registry A+B 用户批准，agents.* 只读回显 record.model），
 * 未注册 pin 原样显示 + 标记，不静默丢；空值项 = 不修改（保留现 pin）。
 * system_prompt 仍无读字段，留空表示不修改，不伪造现值。
 */
import { PageScaffold, TableToolbar } from '@vessel-agent/plugin-ui';
import { type FormEvent, useState } from 'react';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { ModelPicker } from '../../components/ModelPicker';
import { useToast } from '../../components/ToastProvider';
import { Button, Field, Input, Section, Textarea } from '../../components/ui';
import { type NodeView, useNodes } from '../../gateway/NodeProvider';
import { nodeKeyOf } from '../../gateway/nodes';
import { useProxyWriteGate } from '../../gateway/proxy-write-gate';
import type { RosterAgent } from '../../gateway/team-roster';
import type { AgentUpdateInput } from '../../gateway/types';
import { t, useLocale } from '../../i18n';
import { useSessionStore } from '../../stores/sessionStore';
import { useNodeNames } from '../nodes/useNodeNames';
import { agentErrorText } from './agent-errors';
import { type AgentDraft, buildAgentUpdateInput } from './agent-form';
import { agentDisplayName } from './agent-search';

export function AgentEditView({
  node,
  agent,
  onBack,
  onSaved,
}: {
  node: NodeView;
  agent: RosterAgent;
  onBack: () => void;
  onSaved: () => void;
}) {
  useLocale();
  const toast = useToast();
  const { teamControl } = useNodes();
  const nodeNames = useNodeNames();
  const member = agent.member;
  const displayName = agentDisplayName(member);
  const [draft, setDraft] = useState<AgentDraft>({
    name: member.name?.trim() ?? '',
    // 预填显式 pin（A+B）；缺省 '' = 跟随默认（空值项语义 = 不修改）。
    model: member.model ?? '',
    systemPrompt: '',
    teamId: '',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // D-A/D-D 合取确认（闸1 修订）：model 变更径持已构建 input 候确认；取消 = 不 update。
  const [confirm, setConfirm] = useState<{
    input: AgentUpdateInput;
    reason: 'cross' | 'run' | 'both';
  } | null>(null);
  // self = 当前 chat 会话 agent（sessionStore 现态源，内部 hook 零新 props）；
  // 不可得（null）⇒ fail-closed 按跨成员处理。
  const selfAgentId = useSessionStore((state) => {
    const selected = state.sessions.find((s) => s.session_id === state.selectedId);
    return selected?.agent?.id ?? null;
  });

  const set = (key: keyof AgentDraft) => (value: string) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
    setError(null);
  };

  // 代理模式写面门（G1 · P2 档1）：保存 agent 属写操作。
  const writeGate = useProxyWriteGate();
  const writeBlocked = writeGate.allWritesDisabled || writeGate.crossNodeWriteDisabled;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || confirm !== null) return;
    const result = buildAgentUpdateInput(
      member.agent_id,
      // baseline 含现 pin：未触碰的 pin 不算变更、不重发（A+B）。
      { name: member.name ?? '', model: member.model ?? '', systemPrompt: '' },
      draft,
    );
    if (!result.ok || !result.input) {
      setError(t('agents.form.noChange'));
      return;
    }
    // 非 model 变更（name / system_prompt）不 respawn ⇒ 无确认闸。
    if (result.input.model === undefined) {
      await doSave(result.input);
      return;
    }
    // D-A/D-D 合取：ConfirmDialog iff 跨成员 OR 目标有活跃 run（respawn 将中断）。
    // 活跃 run 源 = submit 时 agents.list 新鲜读回（现有 RPC，同控制面）；
    // running / waiting_permission = 活跃（口径锚 member-status.ts）；读回失败 /
    // state 缺失 ⇒ fail-closed 确认。self + 无活跃 run 免二次。
    setBusy(true);
    setError(null);
    const cross = selfAgentId === null || member.agent_id !== selfAgentId;
    let activeRun = true;
    try {
      const agents = await teamControl(node).listAgents();
      const target = agents.find((a) => (a.agent_id ?? a.id) === member.agent_id);
      const raw = (target?.state ?? '').trim().toLowerCase();
      activeRun = raw === '' ? true : raw === 'running' || raw === 'waiting_permission';
    } catch {
      // fail-closed：读回不可得 ⇒ 按有活跃 run 处理，走确认。
    }
    setBusy(false);
    if (cross || activeRun) {
      setConfirm({
        input: result.input,
        reason: cross && activeRun ? 'both' : cross ? 'cross' : 'run',
      });
      return;
    }
    await doSave(result.input);
  };

  /** 真正落 wire（免确认直提 / 确认后同径）；M3 三态 toast 不变。 */
  const doSave = async (input: AgentUpdateInput) => {
    setBusy(true);
    setError(null);
    try {
      const saved = await teamControl(node).updateAgent(input);
      const savedName = saved.name?.trim() || draft.name.trim() || displayName;
      // M3 三态诚实（仅 model 变更径；绑定 C）：respawn_error fail-loud；respawned 才说
      // 「已重生」；next_body / 缺省 / 非 model 变更沿用现 saved 文案。
      if (input.model !== undefined && saved.respawn_error !== undefined) {
        toast.error(
          t('agents.form.respawnFailed', { name: savedName, error: saved.respawn_error }),
        );
      } else if (input.model !== undefined && saved.applies_to === 'respawned') {
        toast.success(t('agents.form.updatedRespawned', { name: savedName }));
      } else {
        toast.success(t('agents.form.updated', { name: savedName }));
      }
      setConfirm(null);
      onSaved();
      onBack();
    } catch (caught) {
      setError(agentErrorText(caught, 'agents.form.updateFailed'));
      // 确认径失败：关确认、错误呈现于表单（fail-loud 不静默）。
      setConfirm(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-x-clip overflow-y-auto overscroll-contain">
      <PageScaffold title={t('agents.edit.title')} subtitle={t('agents.edit.subtitle')}>
        <TableToolbar label={t('agents.detailActions')}>
          <Button onClick={onBack}>{t('agents.back')}</Button>
        </TableToolbar>
        <Section>
          <p className="mt-1.5 max-w-prose text-md leading-relaxed text-muted">
            {nodeNames.get(nodeKeyOf(node)) ?? '—'}
            {agent.team ? ` · ${agent.team.name || agent.team.team_id}` : ''} · {displayName}
          </p>
          <form className="flex flex-col gap-2" onSubmit={submit}>
            <div className="form-grid mt-1">
              <Field label={t('team.form.name')} htmlFor="agent-edit-name">
                <Input
                  id="agent-edit-name"
                  value={draft.name}
                  onChange={(event) => set('name')(event.target.value)}
                  spellCheck={false}
                  autoComplete="off"
                />
              </Field>

              <Field
                label={t('agents.form.model')}
                htmlFor="agent-edit-model"
                hint={t('agents.form.modelHint')}
              >
                <ModelPicker
                  id="agent-edit-model"
                  node={node}
                  value={draft.model}
                  onChange={set('model')}
                  emptyLabel={t('modelPicker.keepUnchanged')}
                  aria-label={t('agents.form.model')}
                />
              </Field>

              <Field
                className="col-span-full"
                label={t('agents.form.systemPrompt')}
                htmlFor="agent-edit-system-prompt"
                hint={t('agents.form.systemPromptHint')}
              >
                <Textarea
                  id="agent-edit-system-prompt"
                  className="min-h-24 resize-y text-sm leading-normal"
                  value={draft.systemPrompt}
                  onChange={(event) => set('systemPrompt')(event.target.value)}
                  rows={6}
                  spellCheck={false}
                />
              </Field>
            </div>

            {(error ?? (writeBlocked ? t('proxy.write.disabled') : null)) && (
              <p className="form-error" role="alert">
                {error ?? t('proxy.write.disabled')}
              </p>
            )}

            <div className="form-actions">
              <Button onClick={onBack} disabled={busy}>
                {t('common.cancel')}
              </Button>
              <Button type="submit" variant="primary" disabled={busy || writeBlocked}>
                {busy ? t('common.processing') : t('team.form.submitEdit')}
              </Button>
            </div>
          </form>
        </Section>
      </PageScaffold>
      {confirm && (
        <ConfirmDialog
          title={t('agents.form.confirmTitle', { name: displayName })}
          body={t(
            confirm.reason === 'both'
              ? 'agents.form.confirmBodyBoth'
              : confirm.reason === 'cross'
                ? 'agents.form.confirmBodyCross'
                : 'agents.form.confirmBodyRun',
            { name: displayName, model: draft.model },
          )}
          danger
          busy={busy}
          confirmLabel={t('team.form.submitEdit')}
          onConfirm={() => void doSave(confirm.input)}
          onCancel={() => {
            if (!busy) setConfirm(null);
          }}
        />
      )}
    </div>
  );
}
