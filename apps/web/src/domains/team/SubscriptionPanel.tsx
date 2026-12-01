/**
 * 成员订阅面板（q-subscription-control B4，设计 q-member-depth-subscription §3.3）。
 *
 * 冻结稿 P3.3「订阅管理面板」落地：view / delete / add + 池目录，全部经
 * subscription.* 控制面 RPC（node client 走 teamControl 先例）。注册表是
 * per-agent 私有状态（冻结稿 §9.2），本面板是其唯一自然管理面（L-051）。
 *
 * - view：显式条目表（source/target/origin/rev/muted/friend）+ 隐式源默认态行；
 * - delete：显式条目 → subscription.remove（ConfirmDialog；write→ask 权限闸在
 *   RPC 层）；隐式源静音开关 → mute/unmute；
 * - add：源选择 + 目标输入（catalog 候选 datalist / 自由输入，校验在 RPC 单源）；
 * - 池目录：catalog 表层投影（L-073 只读元数据有界；script 只名+摘要，D-10）。
 *
 * 诚实降级：旧 gateway 无 catalog（method_not_found / not_supported）⇒ 池区
 * 降级提示，add 仍可自由输入（服务端校验兜底）；远端管理候 P3，不预支。
 */
import { useCallback, useMemo, useState } from 'react';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { ErrorState, LoadingState } from '../../components/States';
import { useToast } from '../../components/ToastProvider';
import { Badge, Button, Section, Select } from '../../components/ui';
import type { TeamControl } from '../../gateway/team-control';
import type {
  SubscriptionCatalogResult,
  SubscriptionEntry,
  SubscriptionListResult,
} from '../../gateway/types';
import { t } from '../../i18n';
import { usePolledAction } from '../../stores/usePolledAction';
import { agentErrorText } from '../agents/agent-errors';

/** 面板最小 RPC 面（GatewayClient / TeamControl 都满足）。 */
export type SubscriptionPanelClient = Pick<
  TeamControl,
  | 'listSubscriptions'
  | 'muteSubscription'
  | 'unmuteSubscription'
  | 'addSubscription'
  | 'removeSubscription'
  | 'subscriptionCatalog'
>;

/** 显式源（add/remove 只收这些；隐式源走 mute/unmute，与 RPC 同口径）。 */
const EXPLICIT_SOURCES = ['file', 'health', 'script', 'agent', 'team-log'] as const;
type ExplicitSource = (typeof EXPLICIT_SOURCES)[number];

/** 条目是否显式订阅（隐式 muted 条目归隐式区管理）。 */
function isExplicitEntry(entry: SubscriptionEntry): boolean {
  return (EXPLICIT_SOURCES as readonly string[]).includes(entry.source);
}

/** catalog 候选（按源取 datalist；无 catalog ⇒ 空，自由输入）。 */
function candidatesFor(
  catalog: SubscriptionCatalogResult | null,
  source: ExplicitSource,
): string[] {
  if (catalog === null) return [];
  if (source === 'script') return catalog.scripts.map((item) => item.name);
  if (source === 'health') return catalog.nodes.map((item) => item.node_id);
  if (source === 'agent') return catalog.agents.map((item) => item.id);
  if (source === 'team-log') return catalog.teams.map((item) => item.team_id);
  return [];
}

export function SubscriptionPanel({
  client,
  agentId,
  hasToken,
}: {
  client: SubscriptionPanelClient;
  agentId: string;
  hasToken: boolean;
}) {
  const toast = useToast();
  const [list, setList] = useState<SubscriptionListResult | null>(null);
  const [catalog, setCatalog] = useState<SubscriptionCatalogResult | null>(null);
  const [catalogDegraded, setCatalogDegraded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  const [addSource, setAddSource] = useState<ExplicitSource>('file');
  const [addTarget, setAddTarget] = useState('');
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);

  const [removeEntry, setRemoveEntry] = useState<SubscriptionEntry | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await client.listSubscriptions(agentId);
      setList(next);
      setLoadError(null);
    } catch (error) {
      setLoadError(agentErrorText(error, 'team.member.subs.error'));
    } finally {
      setLoaded(true);
    }
    // catalog 独立降级：旧 gateway 无该方法不影响已订视图。
    try {
      setCatalog(await client.subscriptionCatalog());
      setCatalogDegraded(false);
    } catch {
      // benign: 发现面降级（池区提示 + 自由输入），不阻断注册表视图。
      setCatalog(null);
      setCatalogDegraded(true);
    }
  }, [client, agentId]);

  usePolledAction(() => void load(), { enabled: hasToken, pollMs: 10_000, deps: [agentId] });

  const explicitEntries = useMemo(() => (list?.entries ?? []).filter(isExplicitEntry), [list]);

  const submitAdd = async () => {
    const target = addTarget.trim();
    if (target === '' || adding) return;
    setAdding(true);
    setAddError(null);
    try {
      await client.addSubscription(agentId, addSource, target);
      toast.success(t('team.member.subs.addSuccess', { target }));
      setAddTarget('');
      await load();
    } catch (error) {
      setAddError(agentErrorText(error, 'team.member.subs.error'));
    } finally {
      setAdding(false);
    }
  };

  const submitRemove = async () => {
    if (removeEntry === null || removing) return;
    setRemoving(true);
    setRemoveError(null);
    try {
      const result = await client.removeSubscription(
        agentId,
        removeEntry.source,
        removeEntry.target,
      );
      toast.success(
        result.outcome === 'muted'
          ? t('team.member.subs.removeMuted')
          : t('team.member.subs.removeSuccess'),
      );
      setRemoveEntry(null);
      await load();
    } catch (error) {
      setRemoveError(agentErrorText(error, 'team.member.subs.error'));
    } finally {
      setRemoving(false);
    }
  };

  const toggleImplicit = async (source: string, target: string, muted: boolean) => {
    const key = `${source}:${target}`;
    if (busyKey !== null) return;
    setBusyKey(key);
    try {
      if (muted) await client.unmuteSubscription(agentId, source, target);
      else await client.muteSubscription(agentId, source, target);
      await load();
    } catch (error) {
      toast.error(agentErrorText(error, 'team.member.subs.error'));
    } finally {
      setBusyKey(null);
    }
  };

  if (!hasToken) {
    return <ErrorState message={t('team.error.noToken')} />;
  }
  if (!loaded) return <LoadingState rows={3} />;
  if (list === null) {
    return (
      <ErrorState message={loadError ?? t('team.member.subs.error')} onRetry={() => void load()} />
    );
  }

  const candidates = candidatesFor(catalog, addSource);

  return (
    <div className="flex w-full flex-col gap-5">
      {/* 已订显式条目（view + delete） */}
      <Section
        title={t('team.member.subs.title')}
        actions={
          <span className="ml-auto text-sm tabular-nums text-muted">{explicitEntries.length}</span>
        }
      >
        {explicitEntries.length === 0 ? (
          <p className="m-0 text-sm text-faint">{t('team.member.subs.empty')}</p>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {explicitEntries.map((entry) => (
              <li
                key={entry.key}
                className="flex flex-wrap items-center gap-2 rounded-md border border-line bg-surface px-3 py-2"
              >
                <Badge>{entry.source}</Badge>
                {/* tier 分账徽章（B2 additive：auto=系统挂的工作集，persistent=显式/成员级事实；旧 gateway 无字段不渲染） */}
                {entry.tier !== undefined && <Badge>{entry.tier}</Badge>}
                <span className="min-w-0 break-all font-mono text-sm">{entry.target}</span>
                {entry.muted && <Badge>{t('team.member.subs.muted')}</Badge>}
                {entry.friend !== undefined && (
                  <Badge>{t('team.member.subs.friend', { origin: entry.friend.origin })}</Badge>
                )}
                <span className="ml-auto flex items-center gap-2">
                  <span className="text-xs text-faint">
                    {t('team.member.subs.origin', { origin: entry.origin })}
                  </span>
                  <Button
                    variant="dangerGhost"
                    onClick={() => {
                      setRemoveError(null);
                      setRemoveEntry(entry);
                    }}
                  >
                    {t('team.member.subs.remove')}
                  </Button>
                </span>
              </li>
            ))}
          </ul>
        )}
      </Section>
      {/* 隐式源默认态（开/静音；管理走 mute/unmute） */}
      <Section title={t('team.member.subs.implicitTitle')}>
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {list.implicit.map((row) => {
            const key = `${row.source}:${row.target}`;
            return (
              <li
                key={key}
                className="flex flex-wrap items-center gap-2 rounded-md border border-line bg-surface px-3 py-2"
              >
                <Badge>{row.source}</Badge>
                <span className="font-mono text-sm">{row.target}</span>
                <span className="text-xs text-faint">
                  {row.muted ? t('team.member.subs.muted') : t('team.member.subs.on')}
                </span>
                <Button
                  className="ml-auto"
                  disabled={busyKey !== null}
                  onClick={() => void toggleImplicit(row.source, row.target, row.muted)}
                >
                  {row.muted ? t('team.member.subs.unmute') : t('team.member.subs.mute')}
                </Button>
              </li>
            );
          })}
        </ul>
      </Section>{' '}
      {/* 增订（源选择 + 目标输入；校验在 RPC 单源） */}
      <Section title={t('team.member.subs.addTitle')}>
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-1.5" htmlFor="subscription-add-source">
            <span className="text-xs text-faint">{t('team.member.subs.addSource')}</span>
            <Select
              id="subscription-add-source"
              aria-label={t('team.member.subs.addSource')}
              value={addSource}
              onChange={(event) => {
                setAddSource(event.target.value as ExplicitSource);
                setAddError(null);
              }}
            >
              {EXPLICIT_SOURCES.map((source) => (
                <option key={source} value={source}>
                  {source}
                </option>
              ))}
            </Select>
          </label>
          <label className="flex min-w-52 grow flex-col gap-1.5">
            <span className="text-xs text-faint">{t('team.member.subs.addTarget')}</span>
            <input
              className="rounded-md border border-line bg-surface px-2.5 py-2 font-mono text-sm text-ink"
              value={addTarget}
              list="subscription-add-candidates"
              placeholder={t('team.member.subs.addPlaceholder')}
              onChange={(event) => setAddTarget(event.target.value)}
            />
            <datalist id="subscription-add-candidates">
              {candidates.map((candidate) => (
                <option key={candidate} value={candidate} />
              ))}
            </datalist>
          </label>
          <Button
            variant="primary"
            disabled={adding || addTarget.trim() === ''}
            onClick={() => void submitAdd()}
          >
            {t('team.member.subs.add')}
          </Button>
        </div>
        {addError && (
          <p className="mt-2 mb-0 text-xs text-danger" role="alert">
            {addError}
          </p>
        )}
      </Section>
      {/* 池目录（发现面；L-073 表层只读元数据） */}
      <Section title={t('team.member.subs.poolTitle')}>
        {catalogDegraded || catalog === null ? (
          <p className="m-0 text-sm text-faint">{t('team.member.subs.degraded')}</p>
        ) : (
          <div className="flex flex-col gap-3 text-sm">
            <p className="m-0 text-xs text-faint">{t('team.member.subs.pool.implicitHint')}</p>
            {catalog.scripts.length > 0 && (
              <div className="flex flex-col gap-1">
                <span className="text-xs text-faint">{t('team.member.subs.pool.scripts')}</span>
                <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
                  {catalog.scripts.map((script) => (
                    <li key={script.name}>
                      <Badge>
                        {script.name} · {script.scope} ·{' '}
                        {script.schedule === 'interval'
                          ? t('team.member.subs.schedule.interval', {
                              seconds: script.interval_seconds ?? 0,
                            })
                          : t(`team.member.subs.schedule.${script.schedule}`)}
                      </Badge>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {catalog.nodes.length > 0 && (
              <div className="flex flex-col gap-1">
                <span className="text-xs text-faint">{t('team.member.subs.pool.nodes')}</span>
                <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
                  {catalog.nodes.map((node) => (
                    <li key={node.node_id}>
                      <Badge>{node.name || node.node_id}</Badge>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {catalog.agents.length > 0 && (
              <div className="flex flex-col gap-1">
                <span className="text-xs text-faint">{t('team.member.subs.pool.agents')}</span>
                <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
                  {catalog.agents.map((agent) => (
                    <li key={agent.id}>
                      <Badge>{agent.name?.trim() || agent.id}</Badge>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {catalog.teams.length > 0 && (
              <div className="flex flex-col gap-1">
                <span className="text-xs text-faint">{t('team.member.subs.pool.teams')}</span>
                <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
                  {catalog.teams.map((team) => (
                    <li key={team.team_id}>
                      <Badge>{team.name || team.team_id}</Badge>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {catalog.file.allowed_roots.length > 0 && (
              <div className="flex flex-col gap-1">
                <span className="text-xs text-faint">{t('team.member.subs.pool.file')}</span>
                <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
                  {catalog.file.allowed_roots.map((root) => (
                    <li key={root}>
                      <Badge>{root}</Badge>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {catalog.truncated && (
              <p className="m-0 text-xs text-faint">{t('team.member.subs.truncated')}</p>
            )}
          </div>
        )}
      </Section>
      {removeEntry !== null && (
        <ConfirmDialog
          title={t('team.member.subs.removeTitle')}
          body={
            <>
              <p className="m-0">{t('team.member.subs.removeBody')}</p>
              <p className="m-0 font-mono text-sm">
                {removeEntry.source}: {removeEntry.target}
              </p>
              {removeEntry.friend !== undefined && (
                <p className="m-0 text-xs text-faint">{t('team.member.subs.removeFriendHint')}</p>
              )}
              {removeError && (
                <p className="m-0 text-xs text-danger" role="alert">
                  {removeError}
                </p>
              )}
            </>
          }
          confirmLabel={t('team.member.subs.remove')}
          danger
          busy={removing}
          onConfirm={() => void submitRemove()}
          onCancel={() => {
            if (!removing) setRemoveEntry(null);
          }}
        />
      )}
    </div>
  );
}
