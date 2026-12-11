/**
 * CLI 命令单一真相源 · flag 规范表（W1-2 纯移动自 command-spec.ts，零行为变更）。
 *
 * FlagValueKind / FlagSpec / FLAG_DEFS / flagDef 原样搬移；脊柱 re-export 保持
 * 原导出面。FlagLiteral（keyof typeof FLAG_DEFS）留脊柱。
 *
 * @module vessel/cli-command-spec
 */

import type { MessageKey } from '../../i18n';
import {
  parseAttentionSelect,
  parseHubEnvName,
  parseInstanceName,
  parseOlderThanMs,
  parsePort,
  parseReloadScopes,
  parseTimeoutMs,
} from '../parse-validators';

// ── flag 取值形态（单一声明，三处投射：解析 arity / help 占位 / 补全候选） ──

/** flag 取值形态（设计 §2.2 sketch）。 */
export type FlagValueKind =
  | { readonly kind: 'boolean' }
  | {
      readonly kind: 'string';
      readonly placeholder: string;
      readonly parse?: (raw: string) => { ok: true; value: string } | { ok: false; error: string };
    }
  | {
      readonly kind: 'number';
      readonly placeholder: string;
      readonly parse: (raw: string) => number | null;
    }
  | {
      readonly kind: 'enum';
      readonly candidates: readonly string[];
      /** 展示占位覆盖（--state <state> 先例：候选供补全，help 占位保持现态文案） */
      readonly placeholder?: string;
    }
  | {
      readonly kind: 'dynamic';
      readonly placeholder: string;
      /** 可选校验（--instance 语法 / --scope逗号列表 / --dimension 枚举校验先例） */
      readonly parse?: (raw: string) => { ok: true; value: unknown } | { ok: false; error: string };
    }
  | { readonly kind: 'optional-string'; readonly placeholder: string };

/** 一个 flag 的完整声明（合并现 CLI_FLAG_VALUE / CLI_FLAG_HELP / 补全三清单 / 解析校验）。 */
export interface FlagSpec {
  /** 长字面量 '--instance'（const 推断下为字面量类型成员） */
  readonly flag: string;
  /** 短别名 '-n'（今天只活在补全/解析，收敛到此；解析归一 + 补全候选） */
  readonly aliases?: readonly string[];
  readonly value: FlagValueKind;
  /** 说明键（现 CLI_FLAG_HELP）；入口专用 flag（不上命令页）可省 */
  readonly help?: MessageKey;
  /** 全局 flag（现 GLOBAL_FLAGS）：任何命令可叠加，入口层处理 */
  readonly global?: boolean;
  /** 必填（现 CliHelpCommand.required）：usage 行不加方括号 */
  readonly required?: boolean;
  /** 弃用 warning 键（--stop-nodes 先例）：解析保留 + warning，help 带弃用标注 */
  readonly deprecated?: MessageKey;
  /** 解析但不渲染 / 不补全（内部 --orchestrate / --handoff 先例） */
  readonly hidden?: boolean;
  /** 可重复 flag（--filter / --allowed-origin / --mention 先例）：产物为数组 */
  readonly repeatable?: boolean;
  /** 补全静态候选（独立于 value.kind 校验；--scope config,plugins 先例） */
  readonly candidates?: readonly string[];
  /** 缺值错误文案（现态 parser 口径 parity；缺省 `Missing value for <flag>`） */
  readonly missingError?: string;
  /** 非法值错误文案（现态 parser 口径 parity；缺省 `Invalid value for <flag>: <raw>`） */
  readonly invalidError?: (raw: string) => string;
}

// ── flag 规范表（每个 flag 单一声明；命令以字面量引用） ──

/**
 * 全部 flag 的规范声明（合并现 CLI_FLAG_VALUE / CLI_FLAG_HELP / 补全三清单 /
 * 解析校验器）。命令 spec.flags 只写字面量引用此表——flag 数据不重复，
 * 字面量 ⊆ keyof FLAG_DEFS 编译期校验（D3 守卫）。S2-S4 转录现态。
 * 实施微调（设计 sketch flags: FlagSpec[] → 字面量引用 + 规范表，候 lead 知悉）：
 * 守卫强度不变（ParsedFlags 仍由声明字面量映射），消除 ~96 命令的 FlagSpec 重复。
 */
export const FLAG_DEFS = {
  // ── 全局 / 入口 flag（声明序 = 现 GLOBAL_FLAGS 序；global:true 派生补全顶层清单） ──
  '--help': {
    flag: '--help',
    aliases: ['-h'],
    value: { kind: 'boolean' },
    help: 'flag.help',
    global: true,
  },
  '--version': { flag: '--version', aliases: ['-v'], value: { kind: 'boolean' }, global: true },
  '--tools': { flag: '--tools', value: { kind: 'boolean' }, global: true },
  '--feishu': { flag: '--feishu', value: { kind: 'boolean' }, global: true },
  '--run': {
    flag: '--run',
    aliases: ['-p', '--print'],
    value: { kind: 'optional-string', placeholder: '<prompt>' },
    help: 'flag.run',
    global: true,
  },
  '--continue': { flag: '--continue', aliases: ['-c'], value: { kind: 'boolean' }, global: true },
  '--resume': {
    flag: '--resume',
    aliases: ['-r'],
    value: { kind: 'optional-string', placeholder: '<id>' },
    global: true,
  },
  '--session': {
    flag: '--session',
    aliases: ['-s'],
    value: { kind: 'dynamic', placeholder: '<id>' },
    help: 'flag.session',
    global: true,
  },
  '--resume-run': {
    flag: '--resume-run',
    value: { kind: 'optional-string', placeholder: '<runId>' },
    global: true,
  },
  '--serve': {
    flag: '--serve',
    value: { kind: 'optional-string', placeholder: '[N]' },
    global: true,
  },
  '--serve-host': {
    flag: '--serve-host',
    value: { kind: 'dynamic', placeholder: '<host>' },
    global: true,
  },
  '--allow-remote': {
    flag: '--allow-remote',
    value: { kind: 'boolean' },
    help: 'flag.allowRemote',
    global: true,
  },
  '--tls-cert': {
    flag: '--tls-cert',
    value: { kind: 'dynamic', placeholder: '<path>' },
    help: 'flag.tlsCert',
    global: true,
  },
  '--tls-key': {
    flag: '--tls-key',
    value: { kind: 'dynamic', placeholder: '<path>' },
    help: 'flag.tlsKey',
    global: true,
  },
  '--data-dir': {
    flag: '--data-dir',
    value: { kind: 'dynamic', placeholder: '<path>' },
    help: 'flag.dataDir',
    global: true,
  },
  '--production-data-dir': {
    // 部署锚（q-env-datadir-leak 判据②）：显式声明生产数据根，用于 env_hygiene 比对；
    // 不从进程/pid record 猜（它们不携带运行中节点 dataDir）。
    flag: '--production-data-dir',
    value: { kind: 'dynamic', placeholder: '<path>' },
    help: 'flag.productionDataDir',
  },
  '--connect': {
    flag: '--connect',
    value: { kind: 'dynamic', placeholder: '<url>' },
    help: 'flag.connect',
    global: true,
  },
  '--connect-token': {
    flag: '--connect-token',
    value: { kind: 'dynamic', placeholder: '<token>' },
    help: 'flag.connectToken',
    global: true,
  },
  '--ca': {
    flag: '--ca',
    aliases: ['--connect-ca'],
    value: { kind: 'dynamic', placeholder: '<path>' },
    help: 'flag.ca',
    global: true,
  },
  '--allowed-origin': {
    flag: '--allowed-origin',
    value: { kind: 'dynamic', placeholder: '<origin>' },
    global: true,
    repeatable: true,
  },
  // ── 命令 flag（现 CLI_FLAG_VALUE 序；kind 合并 args 解析 / completion 三清单） ──
  // boolean（CLI_FLAG_VALUE null 占位）
  '--json': { flag: '--json', value: { kind: 'boolean' }, help: 'flag.json' },
  '--daemon': { flag: '--daemon', value: { kind: 'boolean' }, help: 'flag.daemon' },
  '--foreground': { flag: '--foreground', value: { kind: 'boolean' }, help: 'flag.foreground' },
  '--keep-nodes': { flag: '--keep-nodes', value: { kind: 'boolean' }, help: 'flag.keepNodes' },
  '--keep-platform': {
    flag: '--keep-platform',
    value: { kind: 'boolean' },
    help: 'flag.keepPlatform',
  },
  '--no-keep-nodes': {
    flag: '--no-keep-nodes',
    value: { kind: 'boolean' },
    help: 'flag.noKeepNodes',
  },
  // 弃用 flag（args 接受；help 不声明 → 各命令 hidden 覆盖；warning 在命令层）
  '--stop-nodes': { flag: '--stop-nodes', value: { kind: 'boolean' } },
  // node token --print：独立布尔 flag（异于入口 --print = --run 别名；引擎按命令字面量优先）
  '--print': { flag: '--print', value: { kind: 'boolean' }, help: 'flag.nodeTokenPrint' },
  // restart 内部 flag（不对人类暴露；各命令 hidden 覆盖）
  '--orchestrate': { flag: '--orchestrate', value: { kind: 'boolean' } },
  '--handoff': { flag: '--handoff', value: { kind: 'string', placeholder: '<path>' } },
  // help --search（入口 live 分支；help-search.ts 自有解析，此声明供补全候选）
  '--search': { flag: '--search', value: { kind: 'string', placeholder: '<query>' } },
  '--force': { flag: '--force', value: { kind: 'boolean' }, help: 'flag.force' },
  '--yes': { flag: '--yes', aliases: ['-y'], value: { kind: 'boolean' }, help: 'flag.yes' },
  // q-upgrade-loop upgrade：升级目标（sha 或 ref；缺省 refs/heads/main）
  '--target': {
    flag: '--target',
    value: { kind: 'dynamic', placeholder: '<sha|ref>' },
    help: 'flag.target',
  },
  '--check': { flag: '--check', value: { kind: 'boolean' }, help: 'flag.check' },
  '--deep': { flag: '--deep', value: { kind: 'boolean' }, help: 'flag.deep' },
  // q-error-e3（rebase 吸收）：doctor --errors 近期错误 + 注册表漂移巡检
  '--errors': { flag: '--errors', value: { kind: 'boolean' }, help: 'flag.errors' },
  '--rpc': { flag: '--rpc', value: { kind: 'boolean' }, help: 'flag.rpc' },
  '--sources': { flag: '--sources', value: { kind: 'boolean' }, help: 'flag.sources' },
  // q-config-backup-3f-hardening ③-f ①-h：config restore --list / --at
  '--list': { flag: '--list', value: { kind: 'boolean' }, help: 'flag.list' },
  '--at': {
    flag: '--at',
    value: { kind: 'string', placeholder: '<timestamp-prefix|sha8>' },
    help: 'flag.at',
  },
  '--dry-run': { flag: '--dry-run', value: { kind: 'boolean' }, help: 'flag.dryRun' },
  // q-config-secret-source-envelope ①-f：config migrate-secrets --credential-id
  '--credential-id': {
    flag: '--credential-id',
    value: { kind: 'string', placeholder: '<id>' },
    help: 'flag.credentialId',
  },
  '--apply': { flag: '--apply', value: { kind: 'boolean' }, help: 'flag.apply' },
  '--interactive': { flag: '--interactive', value: { kind: 'boolean' }, help: 'flag.interactive' },
  '--all-nodes': { flag: '--all-nodes', value: { kind: 'boolean' }, help: 'flag.allNodes' },
  '--all': { flag: '--all', value: { kind: 'boolean' }, help: 'flag.all' },
  '--allow': { flag: '--allow', value: { kind: 'boolean' }, help: 'flag.allow' },
  '--deny': { flag: '--deny', value: { kind: 'boolean' }, help: 'flag.deny' },
  '--remember': { flag: '--remember', value: { kind: 'boolean' }, help: 'flag.remember' },
  '--interrupt': { flag: '--interrupt', value: { kind: 'boolean' }, help: 'flag.interrupt' },
  '--allow-auto-create': {
    flag: '--allow-auto-create',
    value: { kind: 'boolean' },
    help: 'flag.allowAutoCreate',
  },
  '--allow-network': {
    flag: '--allow-network',
    value: { kind: 'boolean' },
    help: 'flag.allowNetwork',
  },
  '--no-auto-start': {
    flag: '--no-auto-start',
    value: { kind: 'boolean' },
    help: 'flag.noAutoStart',
  },
  '--systemd': { flag: '--systemd', value: { kind: 'boolean' }, help: 'flag.systemd' },
  '--launchd': { flag: '--launchd', value: { kind: 'boolean' }, help: 'flag.launchd' },
  '--schtasks': { flag: '--schtasks', value: { kind: 'boolean' }, help: 'flag.schtasks' },
  '--clear-description': {
    flag: '--clear-description',
    value: { kind: 'boolean' },
    help: 'flag.clearDescription',
  },
  '--self': { flag: '--self', value: { kind: 'boolean' }, help: 'flag.self' },
  '--value-stdin': { flag: '--value-stdin', value: { kind: 'boolean' }, help: 'flag.valueStdin' },
  '--allow-directory': {
    flag: '--allow-directory',
    value: { kind: 'boolean' },
    help: 'flag.allowDirectory',
  },
  // enum（静态候选 → 补全 flagValues；--state 占位保持现态 '<state>' 文案）
  '--channel': {
    flag: '--channel',
    value: { kind: 'enum', candidates: ['latest', 'beta'] },
    help: 'flag.channel',
    invalidError: (raw) => `Invalid channel: ${raw} (expected "latest" or "beta")`,
  },
  '--visibility': {
    flag: '--visibility',
    value: { kind: 'enum', candidates: ['private', 'team', 'tenant'] },
    help: 'flag.visibility',
  },
  '--state': {
    flag: '--state',
    value: {
      kind: 'enum',
      candidates: [
        'created',
        'idle',
        'running',
        'waiting_permission',
        'completed',
        'failed',
        'cancelled',
        'closed',
        'stale',
      ],
      placeholder: '<state>',
    },
    help: 'flag.state',
  },
  '--status': {
    flag: '--status',
    value: { kind: 'enum', candidates: ['pending', 'orphaned'] },
    help: 'flag.status',
  },
  '--order': {
    flag: '--order',
    value: { kind: 'enum', candidates: ['oldest', 'newest'] },
    help: 'flag.order',
  },
  '--direction': {
    flag: '--direction',
    value: { kind: 'enum', candidates: ['in', 'out', 'both'] },
    help: 'flag.direction',
  },
  // number（无静态候选 → 补全 DYNAMIC 派生含 number；校验器引 parse-validators）
  '--port': {
    flag: '--port',
    value: { kind: 'number', placeholder: '<N>', parse: parsePort },
    help: 'flag.port',
  },
  '--limit': {
    flag: '--limit',
    value: {
      kind: 'number',
      placeholder: '<n>',
      parse: (raw) =>
        /^\d+$/.test(raw) && Number.parseInt(raw, 10) > 0 ? Number.parseInt(raw, 10) : null,
    },
    help: 'flag.limit',
    invalidError: (raw) => `Invalid --limit: ${raw}`,
  },
  '--members': {
    flag: '--members',
    value: {
      kind: 'number',
      placeholder: '<n>',
      parse: (raw) => (/^\d+$/.test(raw) ? Number.parseInt(raw, 10) : null),
    },
    help: 'flag.members',
    invalidError: (raw) => `Invalid --members: ${raw} (expected 1..100)`,
  },
  '--lines': {
    flag: '--lines',
    aliases: ['-n'],
    value: {
      kind: 'number',
      placeholder: '<n>',
      parse: (raw) => (/^\d+$/.test(raw) ? Number.parseInt(raw, 10) : null),
    },
    help: 'flag.lines',
  },
  '--ttl': {
    flag: '--ttl',
    value: {
      kind: 'number',
      placeholder: '<seconds>',
      parse: (raw) => (/^\d+$/.test(raw) ? Number.parseInt(raw, 10) : null),
    },
    help: 'flag.ttl',
  },
  '--timeout': {
    flag: '--timeout',
    value: { kind: 'number', placeholder: '<dur>', parse: parseTimeoutMs },
    help: 'flag.timeout',
  },
  '--wait-timeout': {
    flag: '--wait-timeout',
    value: { kind: 'number', placeholder: '<dur>', parse: parseTimeoutMs },
    help: 'flag.waitTimeout',
    invalidError: (raw) => `Invalid --wait-timeout: ${raw} (expected e.g. 120s)`,
  },
  // q-restart-p2a（§11.3 裁定①）：run-end 断点的 CLI 拼写（缺省 boundary 安全点暂停）。
  '--wait-runs': { flag: '--wait-runs', value: { kind: 'boolean' }, help: 'flag.waitRuns' },
  // q-restart-preflight（R-20）：只读重启预检（can/cannot＋原因＋正确命令）。
  '--preflight': { flag: '--preflight', value: { kind: 'boolean' }, help: 'flag.preflight' },
  '--older-than': {
    flag: '--older-than',
    value: { kind: 'number', placeholder: '<dur>', parse: parseOlderThanMs },
    help: 'flag.olderThan',
  },
  // dynamic（现 DYNAMIC_VALUE_FLAGS：无静态候选，补全回落文件/默认）
  '--out': { flag: '--out', value: { kind: 'dynamic', placeholder: '<path>' }, help: 'flag.out' },
  '--filter': {
    flag: '--filter',
    value: { kind: 'dynamic', placeholder: '<tag>' },
    help: 'flag.filter',
    repeatable: true,
  },
  '--source': {
    flag: '--source',
    value: { kind: 'dynamic', placeholder: '<path>' },
    help: 'flag.source',
  },
  '--from': {
    flag: '--from',
    value: { kind: 'dynamic', placeholder: '<value>' },
    help: 'flag.from',
  },
  '--to': { flag: '--to', value: { kind: 'dynamic', placeholder: '<value>' }, help: 'flag.to' },
  '--name': {
    flag: '--name',
    value: { kind: 'dynamic', placeholder: '<name>' },
    help: 'flag.name',
  },
  '--model': {
    flag: '--model',
    value: { kind: 'dynamic', placeholder: '<model>' },
    help: 'flag.model',
  },
  '--system-prompt': {
    flag: '--system-prompt',
    value: { kind: 'dynamic', placeholder: '<text>' },
    help: 'flag.systemPrompt',
  },
  '--startup-prompt': {
    flag: '--startup-prompt',
    value: { kind: 'dynamic', placeholder: '<text>' },
    help: 'flag.startupPrompt',
  },
  '--startup-prompt-file': {
    flag: '--startup-prompt-file',
    value: { kind: 'dynamic', placeholder: '<path>' },
    help: 'flag.startupPromptFile',
  },
  '--workspace': {
    flag: '--workspace',
    value: { kind: 'dynamic', placeholder: '<path>' },
    help: 'flag.workspace',
  },
  '--mention': {
    flag: '--mention',
    value: { kind: 'dynamic', placeholder: '<name|id>' },
    help: 'flag.mention',
    repeatable: true,
  },
  '--hub-url': {
    flag: '--hub-url',
    value: { kind: 'dynamic', placeholder: '<URL>' },
    help: 'flag.hubUrl',
  },
  '--token-env': {
    flag: '--token-env',
    value: {
      kind: 'dynamic',
      placeholder: '<ENV>',
      parse: (raw) => parseHubEnvName(raw, '--token-env'),
    },
    help: 'flag.tokenEnv',
  },
  '--code': {
    flag: '--code',
    value: { kind: 'dynamic', placeholder: '<CODE>' },
    help: 'flag.code',
  },
  '--code-env': {
    flag: '--code-env',
    value: {
      kind: 'dynamic',
      placeholder: '<ENV>',
      parse: (raw) => parseHubEnvName(raw, '--code-env'),
    },
    help: 'flag.codeEnv',
  },
  '--public-url': {
    flag: '--public-url',
    value: { kind: 'dynamic', placeholder: '<url>' },
    help: 'flag.publicUrl',
  },
  '--conversation': {
    flag: '--conversation',
    value: { kind: 'dynamic', placeholder: '<id>' },
    help: 'flag.conversation',
  },
  '--dimension': {
    flag: '--dimension',
    value: { kind: 'dynamic', placeholder: '<hops|turns|tokens|wall_clock|cycle>' },
    help: 'flag.dimension',
  },
  '--max': {
    flag: '--max',
    value: { kind: 'dynamic', placeholder: '<n|unlimited>' },
    help: 'flag.max',
  },
  '--agent': {
    flag: '--agent',
    value: { kind: 'dynamic', placeholder: '<name>' },
    help: 'flag.agent',
  },
  '--cursor': {
    flag: '--cursor',
    value: { kind: 'dynamic', placeholder: '<cursor>' },
    help: 'flag.cursor',
  },
  '--select': {
    flag: '--select',
    value: {
      kind: 'dynamic',
      placeholder: '<ids>',
      parse: (raw) => {
        const v = parseAttentionSelect(raw);
        return v === null
          ? { ok: false, error: `Invalid --select: ${raw} (expected 1,3,...)` }
          : { ok: true, value: v };
      },
    },
    help: 'flag.select',
  },
  '--answers': {
    flag: '--answers',
    value: { kind: 'dynamic', placeholder: '<json>' },
    help: 'flag.answers',
  },
  '--entry': {
    flag: '--entry',
    value: { kind: 'dynamic', placeholder: '<json>' },
    help: 'flag.entry',
  },
  '--value-env': {
    flag: '--value-env',
    value: {
      kind: 'dynamic',
      placeholder: '<ENV>',
      parse: (raw) => parseHubEnvName(raw, '--value-env'),
    },
    help: 'flag.valueEnv',
  },
  '--instance': {
    flag: '--instance',
    value: {
      kind: 'dynamic',
      placeholder: '<name>',
      parse: (raw) => {
        const v = parseInstanceName(raw);
        return v === null
          ? {
              ok: false,
              error: `Invalid --instance: ${raw} (expected ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$)`,
            }
          : { ok: true, value: v };
      },
    },
    help: 'flag.instance',
  },
  '--host': { flag: '--host', value: { kind: 'dynamic', placeholder: '<H>' }, help: 'flag.host' },
  '--log': { flag: '--log', value: { kind: 'dynamic', placeholder: '<path>' }, help: 'flag.log' },
  '--config': {
    flag: '--config',
    value: { kind: 'dynamic', placeholder: '<path>' },
    help: 'flag.config',
  },
  '--scope': {
    flag: '--scope',
    value: {
      kind: 'dynamic',
      placeholder: '<config,plugins>',
      parse: (raw) => {
        const v = parseReloadScopes(raw);
        return v === null
          ? { ok: false, error: `Invalid --scope: ${raw} (expected e.g. config,plugins)` }
          : { ok: true, value: v };
      },
    },
    help: 'flag.scope',
    candidates: ['config', 'plugins'],
  },
  '--team': {
    flag: '--team',
    value: { kind: 'dynamic', placeholder: '<team_id>' },
    help: 'flag.team',
  },
  // string（有值但现态不在 DYNAMIC 清单：补全不回落、无静态候选，保持现态）
  '--message-id': {
    flag: '--message-id',
    value: { kind: 'string', placeholder: '<id>' },
    help: 'flag.messageId',
  },
  '--id': { flag: '--id', value: { kind: 'string', placeholder: '<id>' }, help: 'flag.id' },
  '--member': {
    flag: '--member',
    value: { kind: 'string', placeholder: '<id>' },
    help: 'flag.member',
  },
  '--description': {
    flag: '--description',
    value: { kind: 'string', placeholder: '<text>' },
    help: 'flag.description',
  },
  '--policy': {
    flag: '--policy',
    value: { kind: 'string', placeholder: '<json>' },
    help: 'flag.policy',
  },
  '--policy-file': {
    flag: '--policy-file',
    value: { kind: 'string', placeholder: '<path>' },
    help: 'flag.policyFile',
  },
  '--conversation-id': {
    flag: '--conversation-id',
    value: { kind: 'string', placeholder: '<id>' },
    help: 'flag.conversationId',
  },
  '--prompt': {
    flag: '--prompt',
    value: { kind: 'string', placeholder: '<text>' },
    help: 'flag.prompt',
  },
  '--node': { flag: '--node', value: { kind: 'string', placeholder: '<name>' }, help: 'flag.node' },
  '--column': {
    flag: '--column',
    value: { kind: 'string', placeholder: '<column>' },
    help: 'flag.column',
  },
  '--owner': {
    flag: '--owner',
    value: { kind: 'string', placeholder: '<owner>' },
    help: 'flag.owner',
  },
  '--base-url': {
    flag: '--base-url',
    value: { kind: 'string', placeholder: '<url>' },
    help: 'flag.baseUrl',
  },
  '--api-key-env': {
    flag: '--api-key-env',
    value: {
      kind: 'string',
      placeholder: '<ENV>',
      parse: (raw) => parseHubEnvName(raw, '--api-key-env'),
    },
    help: 'flag.apiKeyEnv',
  },
  '--credential': {
    flag: '--credential',
    value: { kind: 'string', placeholder: '<id>' },
    help: 'flag.credential',
  },
  '--provider': {
    flag: '--provider',
    value: { kind: 'string', placeholder: '<name>' },
    help: 'flag.provider',
  },
  '--node-id': {
    flag: '--node-id',
    value: { kind: 'string', placeholder: '<node_id>' },
    help: 'flag.nodeId',
  },
  '--team-id': {
    flag: '--team-id',
    value: { kind: 'string', placeholder: '<team_id>' },
    help: 'flag.teamId',
  },
  '--peer-team-id': {
    flag: '--peer-team-id',
    value: { kind: 'string', placeholder: '<team_id>' },
    help: 'flag.peerTeamId',
  },
  '--url': {
    flag: '--url',
    value: { kind: 'string', placeholder: '<base-url>' },
    help: 'flag.url',
  },
  '--local-team-id': {
    flag: '--local-team-id',
    value: { kind: 'string', placeholder: '<team_id>' },
    help: 'flag.localTeamId',
  },
  '--ca-file': {
    flag: '--ca-file',
    value: { kind: 'string', placeholder: '<path>' },
    help: 'flag.caFile',
  },
  // S2b 新增（args 接受但现 CLI_FLAG_VALUE 漏声明；D-13 token 族 help 缺失同源）
  '--purpose': {
    flag: '--purpose',
    value: { kind: 'string', placeholder: '<platform|hub|node|proxy>' },
    help: 'flag.purpose',
  },
  '--allow-non-interactive': {
    flag: '--allow-non-interactive',
    value: { kind: 'boolean' },
    help: 'flag.allowNonInteractive',
  },
  // ── perf（`vessel perf rpc` 测量工具；additive，不改任何既有命令行为） ──
  // 采样面：逗号列表（list=sessions.list / detail=会话详情首屏 / inbox=投递→可见）。
  '--face': {
    flag: '--face',
    value: {
      kind: 'string',
      placeholder: '<list,detail,inbox>',
      parse: (raw) => {
        const faces = raw
          .split(',')
          .map((item) => item.trim())
          .filter((item) => item !== '');
        const invalid = faces.filter(
          (face) => face !== 'list' && face !== 'detail' && face !== 'inbox',
        );
        if (faces.length === 0 || invalid.length > 0) {
          return { ok: false, error: `Invalid --face: ${raw} (expected list,detail,inbox)` };
        }
        return { ok: true, value: [...new Set(faces)].join(',') };
      },
    },
    help: 'flag.face',
    invalidError: (raw) => `Invalid --face: ${raw} (expected list,detail,inbox)`,
  },
  // 每面采样次数（1..1000）：p95 至少要 20 个样本才有意义，默认 10 是「够快够看」。
  '--samples': {
    flag: '--samples',
    value: {
      kind: 'number',
      placeholder: '<n>',
      parse: (raw) => {
        if (!/^\d+$/.test(raw)) return null;
        const value = Number.parseInt(raw, 10);
        return value >= 1 && value <= 1000 ? value : null;
      },
    },
    help: 'flag.samples',
    invalidError: (raw) =>
      /^\d+$/.test(raw) ? `Invalid --samples: ${raw} (1-1000)` : `Invalid --samples: ${raw}`,
  },
  // 暖机次数（0..100）：不计入分位——只用来把一次性成本（首连 / 缓存冷）摘出去。
  '--warmup': {
    flag: '--warmup',
    value: {
      kind: 'number',
      placeholder: '<n>',
      parse: (raw) => {
        if (!/^\d+$/.test(raw)) return null;
        const value = Number.parseInt(raw, 10);
        return value >= 0 && value <= 100 ? value : null;
      },
    },
    help: 'flag.warmup',
    invalidError: (raw) =>
      /^\d+$/.test(raw) ? `Invalid --warmup: ${raw} (0-100)` : `Invalid --warmup: ${raw}`,
  },
  // 新鲜度断言：写一笔可识别标记 → 秒级采样三面可见时间（**仅 scratch**）。
  '--freshness': {
    flag: '--freshness',
    value: { kind: 'boolean' },
    help: 'flag.freshness',
  },
  // 隔离实例声明：写标记 / inbox 投递这类**写路径探针**必须显式声明隔离。
  '--scratch': {
    flag: '--scratch',
    value: { kind: 'boolean' },
    help: 'flag.scratch',
  },
  // 队列争用覆盖：默认 running>0 直接拒采（测的是队列不是接口）。
  '--allow-busy': {
    flag: '--allow-busy',
    value: { kind: 'boolean' },
    help: 'flag.allowBusy',
  },
} as const satisfies Readonly<Record<string, FlagSpec>>;

/** 运行时 flag 规范查找（宽形状访问器；字面量互锁经 ParsedFlags 映射，不在此）。 */
export function flagDef(flag: string): FlagSpec | undefined {
  return (FLAG_DEFS as Readonly<Record<string, FlagSpec>>)[flag];
}
