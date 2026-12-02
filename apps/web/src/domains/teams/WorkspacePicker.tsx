/**
 * Workspace 目录选择面板（q-team-workspace-path-picker B1，dir-only 内联薄面板）。
 *
 * 数据面纯 reuse `attachments.list`（teamControl(node).listAttachments，零服务端改动）；
 * 交互口径对齐 file-refs AttachSheet 浏览档（roots 第一屏 / 上级 / 面包屑 / 隐藏项开关 /
 * truncated 提示 / reason 人话），插件 embed 一行不动（宿主不可 import embed）。
 * 面包屑 trailFor 同族呈现辅助宿主自持（设计 §2.2：接受小段呈现层重复，不扩 plugin-sdk）。
 *
 * 形态：workspace Field 下方内联可折叠面板，非嵌套弹层（ModalShell 的 Esc/焦点圈/滚动锁
 * 是 document 级，嵌套两个 ModalShell 互相打架）。选择落值后手动 Input 仍可编辑；
 * 根外 / 尚不存在路径走手动输入（永久 compat，normalizeWorkspace 服务端单源校验）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '../../components/ui';
import { type NodeView, useNodes } from '../../gateway/NodeProvider';
import { ATTACHMENT_LIST_LIMIT, type AttachmentListResult } from '../../gateway/node/attachments';
import { nodeKeyOf } from '../../gateway/nodes';
import { t } from '../../i18n';

export interface WorkspacePickerProps {
  /** 表单当前所选节点；浏览的是该 node 自己的边界与 token（不跨节点串根）。 */
  node: NodeView | undefined;
  /** dir 行「选择」⇒ 落值 workspace Input（canonical 真实路径）+ 收起面板。 */
  onSelect: (path: string) => void;
}

/** 目录路径 → 面包屑（根之后按分隔符切，Windows / WSL 同一套；AttachSheet 同族）。 */
function trailFor(dir: string, roots: readonly string[]): { label: string; path: string }[] {
  const normalizedDir = dir.replace(/\\/g, '/');
  const root = roots.find((candidate) => {
    const normalizedRoot = candidate.replace(/\\/g, '/');
    return (
      normalizedDir === normalizedRoot ||
      normalizedDir.startsWith(normalizedRoot.endsWith('/') ? normalizedRoot : `${normalizedRoot}/`)
    );
  });
  if (root === undefined) return [];
  const rootLabel = root.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? root;
  const trail = [{ label: rootLabel, path: root }];
  let currentPath = root;
  const tail = dir
    .slice(root.length)
    .split(/[\\/]+/)
    .filter((part) => part.length > 0);
  for (const part of tail) {
    const separator = currentPath.endsWith('\\') || currentPath.endsWith('/') ? '' : '/';
    currentPath = `${currentPath}${separator}${part}`;
    trail.push({ label: part, path: currentPath });
  }
  return trail;
}

function reasonText(reason: NonNullable<AttachmentListResult['reason']>): string {
  switch (reason) {
    case 'refs_denied':
      return t('team.form.browse.reason.denied');
    case 'refs_outside_roots':
      return t('team.form.browse.reason.outside');
    default:
      return t('team.form.browse.reason.invalid');
  }
}

export function WorkspacePicker({ node, onSelect }: WorkspacePickerProps) {
  const { teamControl } = useNodes();
  const [open, setOpen] = useState(false);
  const [listing, setListing] = useState<AttachmentListResult | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [unavailable, setUnavailable] = useState(false);
  const [includeHidden, setIncludeHidden] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const nodeKey = node ? nodeKeyOf(node) : '';

  const load = useCallback(
    async (dir: string | undefined, hidden: boolean) => {
      if (!node) return;
      setLoading(true);
      setError(undefined);
      try {
        const result = await teamControl(node).listAttachments({
          limit: ATTACHMENT_LIST_LIMIT,
          ...(dir !== undefined ? { dir } : {}),
          ...(hidden ? { include_hidden: true } : {}),
        });
        setListing(result);
      } catch (failure) {
        const code = (failure as { code?: string } | null)?.code;
        // 旧 gateway 无 attachments.list ⇒ 隐藏浏览入口，手动输入不受影响。
        if (code === 'not_found' || code === 'not_supported') {
          setUnavailable(true);
          setOpen(false);
          return;
        }
        setListing(undefined);
        setError(
          t('team.form.browse.error', {
            message: failure instanceof Error ? failure.message : String(failure),
          }),
        );
      } finally {
        setLoading(false);
      }
    },
    [node, teamControl],
  );

  // node 切换 ⇒ 面板重置（roots 重取）；load 经 ref 读最新闭包，避免 node 对象
  // 每轮 roster 更新换引用导致 effect 重跑（usePolledAction actionRef 同族口径）。
  const loadRef = useRef(load);
  loadRef.current = load;
  const openRef = useRef(open);
  openRef.current = open;
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在 nodeKey 变化时重置；load/open 经 ref 读最新
  useEffect(() => {
    setListing(undefined);
    setError(undefined);
    setIncludeHidden(false);
    setUnavailable(false);
    if (openRef.current) void loadRef.current(undefined, false);
  }, [nodeKey]);

  const toggle = () => {
    if (open) {
      setOpen(false);
      buttonRef.current?.focus();
    } else {
      setOpen(true);
      void load(undefined, includeHidden);
      panelRef.current?.focus();
    }
  };

  const choose = (path: string) => {
    onSelect(path);
    setOpen(false);
    buttonRef.current?.focus();
  };

  // 能力探测降级：旧 gateway ⇒ 按钮隐藏 + 一句降级提示（手动输入恒可用）。
  if (unavailable) {
    return (
      <p className="col-span-full m-0 text-xs text-faint">{t('team.form.browse.unavailable')}</p>
    );
  }

  const currentDir = listing?.dir;
  const roots = listing?.roots ?? [];
  // workspace 是目录：file 行不渲染（减噪）。
  const dirs = (listing?.entries ?? []).filter((entry) => entry.kind === 'dir');
  const trail = currentDir === undefined ? [] : trailFor(currentDir, roots);

  return (
    <div className="col-span-full flex flex-col gap-1">
      <div>
        <Button
          ref={buttonRef}
          type="button"
          size="small"
          onClick={toggle}
          aria-expanded={open}
          aria-controls="team-create-workspace-picker"
        >
          {open ? t('team.form.browse.collapse') : t('team.form.browse.open')}
        </Button>
      </div>
      {open ? (
        <div
          ref={panelRef}
          id="team-create-workspace-picker"
          tabIndex={-1}
          className="flex flex-col gap-1 rounded-sm border border-line p-2 focus-visible:outline-none"
        >
          <div className="flex flex-wrap items-center gap-2">
            {listing?.parent !== undefined ? (
              <Button
                type="button"
                size="small"
                onClick={() => void load(listing?.parent, includeHidden)}
              >
                {t('team.form.browse.up')}
              </Button>
            ) : null}
            <label className="flex items-center gap-1 text-xs text-muted">
              <input
                type="checkbox"
                className="h-3.5 w-3.5 accent-accent"
                checked={includeHidden}
                onChange={(event) => {
                  const next = event.target.checked;
                  setIncludeHidden(next);
                  void load(currentDir, next);
                }}
              />
              {t('team.form.browse.hidden')}
            </label>
            {loading ? (
              <span className="text-xs text-faint" role="status">
                {t('common.loading')}
              </span>
            ) : null}
          </div>

          {trail.length > 0 ? (
            <nav
              className="flex flex-wrap items-center gap-1 text-xs"
              aria-label={t('team.form.browse.crumbs')}
            >
              {trail.map((crumb, index) => (
                <span key={crumb.path} className="flex items-center gap-1">
                  {index > 0 ? (
                    <span aria-hidden="true" className="text-faint">
                      /
                    </span>
                  ) : null}
                  <button
                    type="button"
                    className="text-accent underline-offset-2 hover:underline"
                    onClick={() => void load(crumb.path, includeHidden)}
                  >
                    {crumb.label}
                  </button>
                </span>
              ))}
            </nav>
          ) : null}

          {error !== undefined ? (
            <p className="m-0 text-xs text-danger" role="alert">
              {error}
            </p>
          ) : null}
          {listing?.reason !== undefined ? (
            <p className="m-0 text-xs text-danger" role="alert">
              {reasonText(listing.reason)}
            </p>
          ) : null}

          {currentDir === undefined && error === undefined && listing !== undefined ? (
            <div className="flex flex-col gap-1">
              <p className="m-0 text-xs text-faint">{t('team.form.browse.roots')}</p>
              <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
                {roots.map((root) => (
                  <li key={root} className="flex items-center gap-2">
                    <button
                      type="button"
                      className="min-w-0 flex-1 truncate text-left text-sm text-ink hover:text-accent"
                      onClick={() => void load(root, includeHidden)}
                      title={root}
                    >
                      {root}
                    </button>
                    <Button type="button" size="small" onClick={() => choose(root)}>
                      {t('team.form.browse.select')}
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {currentDir !== undefined &&
          dirs.length === 0 &&
          listing?.reason === undefined &&
          !loading ? (
            <p className="m-0 text-xs text-faint">{t('team.form.browse.empty')}</p>
          ) : null}

          {dirs.length > 0 ? (
            <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
              {dirs.map((entry) => (
                <li key={entry.path} className="flex items-center gap-2">
                  <button
                    type="button"
                    className="min-w-0 flex-1 truncate text-left text-sm text-ink hover:text-accent"
                    onClick={() => void load(entry.path, includeHidden)}
                    title={entry.path}
                  >
                    {entry.name}
                  </button>
                  <Button type="button" size="small" onClick={() => choose(entry.path)}>
                    {t('team.form.browse.select')}
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}

          {listing?.truncated ? (
            <p className="m-0 text-xs text-warn">
              {t('team.form.browse.truncated', { limit: ATTACHMENT_LIST_LIMIT })}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
