/**
 * compose 插件自持最小 i18n（C2.4）。
 * locale 链与宿主同口径（src/i18n）：VESSEL_LANG > LANG > LC_ALL > zh-CN（缺省）。
 * 插件不 import src/（workspace 包边界）；config.ui.language 层略（CLI 场景 env 足够）。
 * 仅编排输出行；manifest 校验错误保持英文（与宿主 plugin_manifest_invalid 同口径）。
 */

export type Locale = 'zh-CN' | 'en';

function normalize(tag: string): Locale | undefined {
  const lower = tag
    .trim()
    .toLowerCase()
    .replace(/\.utf-?8$/, '');
  if (lower === 'zh' || lower.startsWith('zh-') || lower.startsWith('zh_')) return 'zh-CN';
  if (lower === 'en' || lower.startsWith('en-') || lower.startsWith('en_')) return 'en';
  return undefined;
}

export function resolveLocale(env: Record<string, string | undefined>): Locale {
  for (const key of ['VESSEL_LANG', 'LANG', 'LC_ALL']) {
    const raw = env[key];
    if (raw !== undefined && raw.trim() !== '') {
      const locale = normalize(raw);
      if (locale !== undefined) return locale;
    }
  }
  return 'zh-CN';
}

const messages: Record<Locale, Record<string, string>> = {
  'zh-CN': {
    'up.header': 'compose up：{path}（{n} 个舰队，声明顺序）',
    'up.noFleets': 'compose up：未选择舰队',
    'up.started': '舰队 {key}：已启动',
    'up.skipped': '舰队 {key}：跳过（已在运行）',
    'up.failed': '舰队 {key}：失败（退出码 {code}；详见上方舰队输出）',
    'up.summary': 'compose up：{ok} 成功，{failed} 失败',
    'up.fixHint': 'compose up：修复后重跑——运行中舰队跳过，失败舰队收敛（不回滚）。',
    'up.codeHint': '注意：幂等跳过不生效代码变更；换代码请用 down+up（冷重启）。',
    'down.header': 'compose down：{path}（{n} 个舰队，逆序）',
    'down.noFleets': 'compose down：未选择舰队',
    'down.confirmTitle': 'compose down 将优雅停止以下舰队（声明逆序）：',
    'down.forceLine': '  --force：组件将被强制停止（有审计）',
    'down.proceed': '继续？[y/N] ',
    'down.cancelled': 'compose down：已取消',
    'down.nonInteractive': 'compose down 是破坏性操作：非交互用法需要 --yes',
    'down.stopped': '舰队 {key}：已停止',
    'down.failed': '舰队 {key}：失败（退出码 {code}；详见上方舰队输出）',
    'down.drainHint': '提示：drain 预算 {ms}ms 已用尽——可显式 --force 重跑升级（绝不自动强杀）。',
    'down.summary': 'compose down：{ok} 成功，{failed} 失败',
    'interrupt.first':
      '中断：当前舰队操作仍在进行（drain 由服务端自主完成）；用 vessel compose ps 复核。再次 Ctrl-C 退出编排。',
    'interrupt.upExit': 'compose up：编排已中断；已启动组件继续运行（用 vessel compose ps 复核）',
    'interrupt.downExit':
      'compose down：编排已中断；服务端 drain 继续自主进行（用 vessel compose ps 复核）',
  },
  en: {
    'up.header': 'compose up: {path} ({n} fleet(s), declaration order)',
    'up.noFleets': 'compose up: no fleets selected',
    'up.started': 'fleet {key}: started',
    'up.skipped': 'fleet {key}: skipped (already running)',
    'up.failed': 'fleet {key}: failed (exit {code}; see fleet output above)',
    'up.summary': 'compose up: {ok} ok, {failed} failed',
    'up.fixHint':
      'compose up: fix and re-run — running fleets skip, failed fleets converge (no rollback).',
    'up.codeHint':
      'Note: idempotent skip does NOT apply code changes; use down+up (cold restart) for that.',
    'down.header': 'compose down: {path} ({n} fleet(s), reverse order)',
    'down.noFleets': 'compose down: no fleets selected',
    'down.confirmTitle':
      'compose down will gracefully stop these fleets (reverse declaration order):',
    'down.forceLine': '  --force: components will be force-stopped (audited)',
    'down.proceed': 'Proceed? [y/N] ',
    'down.cancelled': 'compose down: cancelled',
    'down.nonInteractive': 'compose down is destructive: non-interactive use requires --yes',
    'down.stopped': 'fleet {key}: stopped',
    'down.failed': 'fleet {key}: failed (exit {code}; see fleet output above)',
    'down.drainHint':
      'hint: drain budget {ms}ms elapsed — re-run with --force to escalate explicitly (never automatic).',
    'down.summary': 'compose down: {ok} ok, {failed} failed',
    'interrupt.first':
      'interrupt: current fleet operation still in progress (drain is server-side autonomous); re-check with vessel compose ps. Press Ctrl-C again to exit orchestration.',
    'interrupt.upExit':
      'compose up: orchestration interrupted; started components keep running (re-check with vessel compose ps)',
    'interrupt.downExit':
      'compose down: orchestration interrupted; server-side drain continues autonomously (re-check with vessel compose ps)',
  },
};

export type T = (key: string, params?: Record<string, string | number>) => string;

export function createT(env: Record<string, string | undefined>): T {
  const locale = resolveLocale(env);
  return (key, params = {}) => {
    const template = messages[locale][key] ?? messages.en[key] ?? key;
    return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`));
  };
}
