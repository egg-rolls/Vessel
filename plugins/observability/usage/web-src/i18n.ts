/**
 * Usage plugin copy. English is the fallback; `?lang=zh-CN` (or `zh`) selects
 * the Chinese table. Strings live here, not in `@vessel-agent/plugin-ui`.
 */

export type Lang = 'en' | 'zh-CN';

type Vars = Record<string, string | number>;

const EN = {
  'common.loading': 'Loading…',
  'common.updating': 'Updating…',
  'common.stale': 'Update failed; showing data from {time}.',
  'common.retry': 'Retry',
  'common.refresh': 'Refresh',
  'common.apply': 'Apply',
  'common.prev': 'Previous',
  'common.next': 'Next',
  'common.loadError': 'Could not load this view',
  'common.status.ok': 'ok',
  'common.status.failed': 'failed',

  'loading.skeleton': 'Loading usage…',
  'loading.partialN': 'Showing the last {days} days first · filling in the {target}-day totals…',
  'loading.partialEmpty':
    'No records in the last {days} days · filling in the {target}-day totals…',
  'loading.partialEmptyAll': 'No records in the last {days} days · filling in all-time totals…',
  'loading.partialAll': 'Showing the last {days} days first · filling in all-time totals…',
  'loading.slow': 'Still counting… {n}s elapsed',
  'loading.requery': 'Re-query',
  'loading.trySmaller': 'You can view {r1} / {r7} first.',
  'error.pluginTimeout.title': 'Statistics timed out',
  'error.pluginTimeout.body':
    'The query may be too heavy or the plugin was restarted. Try {r1} / {r7} first, or retry later.',
  'error.auth.title': 'Session expired',
  'error.auth.body': 'Your sign-in has expired. Sign in to view usage.',
  'error.auth.action': 'Sign in again',
  'error.network.body': 'The node is unreachable or the network failed.',
  'error.parseEmpty.title': 'Usage stats look wrong',
  'error.parseEmpty.body':
    'Read {files} sessions ({size}) but no usage records were parsed — this is not the same as having no usage. Retry, and report this if it persists.',

  'range.label': 'Time range',
  'range.1': 'Today',
  'range.7': '7 days',
  'range.30': '30 days',
  'range.90': '90 days',
  'range.0': 'All time',
  'range.custom': 'Custom range',
  'range.from': 'From',
  'range.to': 'To',
  'range.apply': 'Apply range',
  'range.clear': 'Back to presets',
  'range.invalid': 'Pick a start before the end.',

  'usage.title': 'Usage',
  'usage.description': 'Token usage, cache hits and cost.',
  'usage.toolbar': 'Usage controls',
  'usage.requests': 'Requests',
  'usage.promptTokens': 'Prompt tokens',
  'usage.completionTokens': 'Completion tokens',
  'usage.cacheRead': 'Cache read',
  'usage.inputShare': 'Input share',
  'usage.prefixHealth': 'Prefix health',
  'usage.cost': 'Cost',
  'usage.failedRuns': '{n} failed run(s)',
  'usage.promptHint': 'Includes cache counters',
  'usage.cacheNotReported': 'Not reported by provider',
  'usage.cacheHint': 'Read from the prompt cache',
  'usage.inputShareHint': 'Cache read / prompt tokens',
  'usage.prefixHealthHint': 'Cache read / (read + write)',
  'usage.costNoPrice': 'No configured price for these models',
  'usage.costPartial': '{n} unpriced request(s); total covers priced models',
  'usage.costHint': 'USD, from configured prices',
  'usage.byDay': 'By day',
  'usage.dayPagination': 'Daily rows pagination',
  'usage.dayPage': 'Showing {from}–{to} of {total}',
  'usage.byModel': 'By model',
  'usage.empty.title': 'No usage data yet',
  'usage.empty.description':
    'Run a request through Vessel. Usage appears here once the event log has records in the selected range.',
  'usage.th.day': 'Day',
  'usage.th.requests': 'Requests',
  'usage.th.prompt': 'Prompt',
  'usage.th.completion': 'Completion',
  'usage.th.cacheRead': 'Cache read',
  'usage.th.failed': 'Failed',
  'usage.th.unpriced': 'Unpriced',
  'usage.th.cost': 'Cost',

  'ratio.noRequests': 'No requests in range',
  'ratio.noCacheFields': 'Provider did not report cache',
  'ratio.zeroDenominator': 'No cache activity in range',
  'ratio.promptNotInclusive': 'Cache counters exceed prompt tokens',
  'ratio.writeNotReported': 'Cache writes were not reported',

  'chart.badge.partial': 'Partial total',
  'chart.badge.window': 'First {days} days',
  'chart.readout.empty': 'Select a bar to read exact values',
  'chart.readout.coverage': '{files}/{total} sessions read',
  'chart.readout.none': 'No records',
  'chart.readout.noneUncertain': 'Not read or no records — cannot tell',
  'chart.filter.day': 'Filtered: {date}',
  'chart.byModel.encoding': 'Bar length = Tokens',
  'chart.a11y.byDay': 'Tokens per day, {days} days, {from} to {to}',
  'chart.a11y.byModel': 'Tokens by model, {count} models',
  'chart.a11y.bar': '{label}: requests {requests}, prompt {prompt}, completion {completion}',

  'logs.title': 'Logs',
  'logs.description': 'Per-request usage and latency, newest first.',
  'logs.toolbar': 'Log filters',
  'logs.session': 'Session',
  'logs.model': 'Model',
  'logs.status': 'Status',
  'logs.sessionPlaceholder': 'Session id',
  'logs.modelPlaceholder': 'Model',
  'logs.allStatuses': 'All statuses',
  'logs.optionOk': 'OK',
  'logs.optionFailed': 'Failed',
  'logs.th.time': 'Time',
  'logs.th.status': 'Status',
  'logs.th.model': 'Model',
  'logs.th.session': 'Session',
  'logs.th.prompt': 'Prompt',
  'logs.th.completion': 'Completion',
  'logs.th.cacheRead': 'Cache read',
  'logs.th.duration': 'Duration',
  'logs.th.cost': 'Cost',
  'logs.empty.title': 'No request logs yet',
  'logs.empty.filtered': 'No matching requests',
  'logs.empty.description': 'Logs are read from each session\u2019s timeline (wal.log).',
  'logs.state.range': 'Range: {range}',
  'logs.state.custom': 'Range: {from} to {to}',
  'logs.state.page': 'Page {page}, {n} rows',
  'logs.state.more': 'more available',
  'logs.state.end': 'no more rows',
  'logs.state.conditions': 'Filters: {conditions}',
  'logs.pagination': 'Log pages',
  'logs.truncated.files':
    'Read cap reached: only {files} of {total} session timelines in this range were counted. Sessions in the same range that were not read are missing, so this is a partial count, not the total.',
  'logs.truncated.partial':
    'Partial read: {files} session timeline(s) in this range were only counted partially (only their newest events were read), so those sessions may be missing requests.',
  'source.retired':
    'Usage cannot be computed: this page reads the session timeline (sessions/<id>/wal.log), and no session on disk has one. Sessions from before 0.55 only carry events.ndjson, which Vessel can no longer read. The numbers here are empty because the source is unreadable, not because there was no usage.',
  'source.unreadable':
    'Not counted: {files} session(s) on disk have no readable timeline (pre-0.55 events.ndjson only). Their usage is missing from these totals, not zero.',

  'leaderboard.th.model': 'Model',
  'leaderboard.th.requests': 'Requests',
  'leaderboard.th.tokens': 'Tokens',
  'leaderboard.th.cacheRead': 'Cache read',
  'leaderboard.th.cost': 'Cost',
  'leaderboard.empty.title': 'No model usage yet',
  'leaderboard.empty.description':
    'Run a request through Vessel. Models appear here once usage records exist.',
  'leaderboard.empty.incomplete':
    'Some sessions have not been fully read yet, so model usage may be missing. Still counting — retry in a moment.',
  'leaderboard.empty.failedOnly':
    '{n} request(s) failed in this range and produced no model usage.',
} as const;

export type MessageKey = keyof typeof EN;

const ZH: Record<MessageKey, string> = {
  'common.loading': '加载中…',
  'common.updating': '更新中…',
  'common.stale': '更新失败，显示 {time} 的数据。',
  'common.retry': '重试',
  'common.refresh': '刷新',
  'common.apply': '应用',
  'common.prev': '上一页',
  'common.next': '下一页',
  'common.loadError': '无法加载此视图',
  'common.status.ok': '成功',
  'common.status.failed': '失败',

  'loading.skeleton': '正在加载用量…',
  'loading.partialN': '先显示近 {days} 天 · 正在补齐 {target} 天…',
  'loading.partialEmpty': '近 {days} 天暂无记录 · 正在补齐 {target} 天…',
  'loading.partialEmptyAll': '近 {days} 天暂无记录 · 正在补齐全部时间…',
  'loading.partialAll': '先显示近 {days} 天 · 正在补齐全部时间…',
  'loading.slow': '仍在统计…已 {n} 秒',
  'loading.requery': '重新查询',
  'loading.trySmaller': '可先看「{r1} / {r7}」',
  'error.pluginTimeout.title': '统计超时',
  'error.pluginTimeout.body': '查询量过大或插件已重启。可先看 {r1} / {r7}，或稍后重试。',
  'error.auth.title': '会话已失效',
  'error.auth.body': '登录状态已过期，重新登录后即可查看用量。',
  'error.auth.action': '请重新登录',
  'error.network.body': '节点不可达或网络异常。',
  'error.parseEmpty.title': '统计异常',
  'error.parseEmpty.body':
    '已读取 {files} 个会话（{size}）但未解析出任何用量记录——这不是「没有用量」。请重试；若持续出现请反馈此问题。',

  'range.label': '时间范围',
  'range.1': '今天',
  'range.7': '7 天',
  'range.30': '30 天',
  'range.90': '90 天',
  'range.0': '全部时间',
  'range.custom': '自定义区间',
  'range.from': '开始',
  'range.to': '结束',
  'range.apply': '应用区间',
  'range.clear': '回到预设范围',
  'range.invalid': '开始时间必须早于结束时间。',

  'usage.title': '用量',
  'usage.description': 'Token 用量、缓存命中与成本概览。',
  'usage.toolbar': '用量控件',
  'usage.requests': '请求数',
  'usage.promptTokens': 'Prompt Token',
  'usage.completionTokens': 'Completion Token',
  'usage.cacheRead': '缓存读取',
  'usage.inputShare': '输入占比',
  'usage.prefixHealth': '前缀健康度',
  'usage.cost': '成本',
  'usage.failedRuns': '{n} 次运行失败',
  'usage.promptHint': '包含缓存计数',
  'usage.cacheNotReported': '提供商未上报',
  'usage.cacheHint': '从 prompt 缓存读取',
  'usage.inputShareHint': '缓存读取 / prompt Token',
  'usage.prefixHealthHint': '缓存读取 / (读取 + 写入)',
  'usage.costNoPrice': '这些模型未配置价格',
  'usage.costPartial': '{n} 次请求未计价；合计仅含已定价模型',
  'usage.costHint': '美元，按已配置价格计算',
  'usage.byDay': '按天',
  'usage.dayPagination': '按天分页',
  'usage.dayPage': '显示 {from}–{to} / {total}',
  'usage.byModel': '按模型',
  'usage.empty.title': '暂无用量数据',
  'usage.empty.description':
    '在 Vessel 中发起一次请求。事件日志有所选范围内的记录后，用量会显示在这里。',
  'usage.th.day': '日期',
  'usage.th.requests': '请求数',
  'usage.th.prompt': 'Prompt',
  'usage.th.completion': 'Completion',
  'usage.th.cacheRead': '缓存读取',
  'usage.th.failed': '失败',
  'usage.th.unpriced': '未计价',
  'usage.th.cost': '成本',

  'ratio.noRequests': '范围内没有请求',
  'ratio.noCacheFields': '提供商未上报缓存',
  'ratio.zeroDenominator': '范围内没有缓存活动',
  'ratio.promptNotInclusive': '缓存计数超过 prompt Token',
  'ratio.writeNotReported': '未上报缓存写入',

  'chart.badge.partial': '部分合计',
  'chart.badge.window': '前 {days} 天',
  'chart.readout.empty': '选中柱体查看精确值',
  'chart.readout.coverage': '已读 {files}/{total} 个会话',
  'chart.readout.none': '无记录',
  'chart.readout.noneUncertain': '未读到或无记录，无法区分',
  'chart.filter.day': '筛选：{date}',
  'chart.byModel.encoding': '条长 = Token',
  'chart.a11y.byDay': '按天 Token，{days} 天，{from} 至 {to}',
  'chart.a11y.byModel': '按模型 Token，{count} 个模型',
  'chart.a11y.bar': '{label}：请求 {requests}，Prompt {prompt}，Completion {completion}',

  'logs.title': '日志',
  'logs.description': '按时间查看每次请求的用量与延迟。',
  'logs.toolbar': '日志筛选',
  'logs.session': '会话',
  'logs.model': '模型',
  'logs.status': '状态',
  'logs.sessionPlaceholder': '会话 ID',
  'logs.modelPlaceholder': '模型',
  'logs.allStatuses': '全部状态',
  'logs.optionOk': '成功',
  'logs.optionFailed': '失败',
  'logs.th.time': '时间',
  'logs.th.status': '状态',
  'logs.th.model': '模型',
  'logs.th.session': '会话',
  'logs.th.prompt': 'Prompt',
  'logs.th.completion': 'Completion',
  'logs.th.cacheRead': '缓存读取',
  'logs.th.duration': '耗时',
  'logs.th.cost': '成本',
  'logs.empty.title': '暂无请求日志',
  'logs.empty.filtered': '没有匹配的请求',
  'logs.empty.description': '日志来自每个会话的时间线（wal.log）。',
  'logs.state.range': '范围：{range}',
  'logs.state.custom': '范围：{from} 至 {to}',
  'logs.state.page': '第 {page} 页，本页 {n} 条',
  'logs.state.more': '还有更多',
  'logs.state.end': '已到底',
  'logs.state.conditions': '筛选：{conditions}',
  'logs.pagination': '日志分页',
  'logs.truncated.files':
    '已触及读取上限：该范围内只统计了 {files}/{total} 个会话时间线，同一范围内未读取的会话没有计入 —— 这是真实截断后的部分合计，不是总量。',
  'logs.truncated.partial':
    '部分读取：该范围内有 {files} 个会话时间线只统计了尾部（更早的事件没读），这些会话可能缺少请求记录。',
  'source.retired':
    '用量无法统计：本页读取会话时间线（sessions/<id>/wal.log），而盘上没有任何会话带有它。0.55 之前的会话只有 events.ndjson，Vessel 已经无法解析。这里的空数字是数据源读不到，不是没有用量。',
  'source.unreadable':
    '未计入：盘上有 {files} 个会话没有可读的时间线（只有 0.55 之前的 events.ndjson）。它们的用量不在这些合计里 —— 不是 0。',

  'leaderboard.th.model': '模型',
  'leaderboard.th.requests': '请求数',
  'leaderboard.th.tokens': 'Token',
  'leaderboard.th.cacheRead': '缓存读取',
  'leaderboard.th.cost': '成本',
  'leaderboard.empty.title': '暂无模型用量',
  'leaderboard.empty.description': '在 Vessel 中发起一次请求。有用量记录后模型会显示在这里。',
  'leaderboard.empty.incomplete': '部分会话尚未读完，模型用量可能缺失；正在补齐，可稍后重试。',
  'leaderboard.empty.failedOnly': '该范围内 {n} 次请求失败，未产生模型用量。',
};

export function normalizeLang(raw: string | undefined): Lang {
  return raw?.trim().toLowerCase().startsWith('zh') === true ? 'zh-CN' : 'en';
}

function interpolate(template: string, vars?: Vars): string {
  if (vars === undefined) return template;
  let text = template;
  for (const [name, value] of Object.entries(vars)) {
    text = text.split(`{${name}}`).join(String(value));
  }
  return text;
}

export type Translator = (key: MessageKey, vars?: Vars) => string;

/** Translate `key` for `lang`; falls back to English, then to the key. */
export function translator(lang: string | undefined): Translator {
  const table = I18N[normalizeLang(lang)];
  return (key, vars) => interpolate(table[key] ?? EN[key] ?? key, vars);
}

export const I18N: Record<Lang, Record<MessageKey, string>> = {
  en: EN,
  'zh-CN': ZH,
};
