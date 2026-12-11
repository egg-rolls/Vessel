/**
 * R-34（q-config-change-trust / q-r34-missing-faces）红绿回归：变更三元组 /
 * R7 第二轴 / 生效位回读 / 写面归并 / process-start 发射。
 *
 * 单源红线（PM 批）：旧独立变更记录模块不建；三元组单源 =
 * packages/config/src/config-audit.ts（ConfigChangeAuditRecord/ConfigPendingActor/
 * record()）；分类/归属/diff 复用 config-danger/config-backup/gateway-reload-wiring。
 *
 * 两批制（PM 6df1141e）：本文件 A 批 = ①②③④⑤⑥⑧⑨⑪（纯函数/写面/装配发射）；
 * B 批（cli.ts 决策链适配）追加 ⑦ config-watch 拒阻语义 + ⑩ 装配顺序契约锁。
 *
 * actor 断言映射（约束②⑤·不弱化说明）：旧支 ConfigChangeActor（kind=
 * ConfigBackupAttribution kind＋principal＋attribution_degraded）→ main 单源
 * ConfigPendingActor（C3 冻结形状：kind＋confidence＋agent/session＋evidence）。
 * 语义强度逐条保留：缺归属⇒external-manual＋confidence unknown（不回落 main/human）；
 * heuristic⇒agent-tool＋confidence heuristic（照实降级，不冒充确证）；rpc⇒
 * authoritative＋session（写时事实）；任何输出 JSON 不出现 main/human。
 *
 * 锁住（改坏即红）：
 * 1. R7 第二轴：plugins[].enabled 启用→显式关 = high（修前静默）；mcp 双向；
 *    原安全轴不被覆盖（re-enable/added 仍 high，config/expose 仍 warning）。
 * 2. core 单源：CORE_RUNTIME_PLUGINS = FACTORY_PLUGINS ∩ CORE_PLUGINS 派生量
 *    （禁第二份名单·等式机检），engine-client 在集内。
 * 3. actor 三级不回落（见上映射）。
 * 4. changed[]：键路径＋前后值＋脱敏＋上限截断；插件数组按 name 下钻同形路径。
 * 5. R7-high 应用门：未归因＋high ⇒ rejected＋actor_unknown_r7high；确证不受影响；
 *    process-start 确证 ⇒ applied。
 * 6. 生效位回读：活快照不一致/child 无差量/in-process/factory-core ⇒ applied:false
 *    ＋apply_verify_failed；child 真差量 ⇒ true；摘要含 reload failed ⇒ false。
 * 8. config.loaded 载荷：actor/changed/applied/outcome/reason/fingerprint；投递失败不抛。
 * 9. D5 写面归并：登记位写事实（status/previous/configPath，无请求值回声）；
 *    marketplace 同口径；defaultConfigPath 认 VESSEL_USER_CONFIG；写面三元组落
 *    config-audit record()（applied:false＋note registry_face_only·约束③）。
 * 11. process-start 发射：一次装配 publish 一次 config.loaded（数事件条数·约束①），
 *     actor.kind='process-start'，既有 sources/keys 字段保留。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConfigBackupAttribution, VesselConfig } from '../../packages/config/src/index';
import {
  buildConfigChangeEntries,
  CONFIG_CHANGE_REASONS,
  CONFIG_CHANGED_MAX,
  configChangeAuditPath,
  createConfigChangeAudit,
  decideConfigChange,
  publishConfigLoaded,
  readConfigChangeAudit,
} from '../../packages/config/src/index';
import { Runtime } from '../../packages/core/src/index';
import { configActorOf, startupConfigActor } from '../../src/config/config-actor';
import {
  configContentFingerprint,
  verifyConfigApplied,
} from '../../src/config/config-change-verify';
import { classifyDangerousChanges } from '../../src/config/config-danger';
import { startConfigWatch } from '../../src/config/config-watch';
import { resolveSingleTenantPaths } from '../../src/data/data-paths';
import { CORE_PLUGINS } from '../../src/plugin/core-plugins';
import { setPluginEnabled as hostSetPluginEnabled } from '../../src/plugin/plugin-config';
import {
  CORE_RUNTIME_PLUGINS,
  FACTORY_PLUGINS,
  PluginLoader,
} from '../../src/plugin/plugin-loader';
import { buildTenantRuntime } from '../../src/runtime/tenant-runtime-factory';

const roots: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'r34-trust-'));
  roots.push(dir);
  return dir;
}
afterAll(() => {
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Windows 上运行期句柄可能仍持锁（watch/备份异步收尾）：临时目录留给系统清理。
    }
  }
});

function cfg(partial: Record<string, unknown>): VesselConfig {
  return partial as unknown as VesselConfig;
}

function high(changes: ReturnType<typeof classifyDangerousChanges>) {
  return changes.filter((change) => change.severity === 'high');
}

describe('① R7 第二轴：禁用/收缩方向 = high（修前静默）', () => {
  it('plugins[].enabled true→false 是 high（可用性轴），false→true 仍 high（安全轴不丢）', () => {
    const before = cfg({ plugins: [{ name: 'basic-tools', enabled: true }] });
    const after = cfg({ plugins: [{ name: 'basic-tools', enabled: false }] });
    const disabled = high(classifyDangerousChanges(before, after));
    expect(disabled).toHaveLength(1);
    expect(disabled[0]?.rule).toBe('R7');
    expect(disabled[0]?.keyPath).toBe('plugins[basic-tools].enabled');
    expect(disabled[0]?.detail).toContain('availability surface shrunk');

    const reEnabled = high(
      classifyDangerousChanges(
        cfg({ plugins: [{ name: 'basic-tools', enabled: false }] }),
        cfg({ plugins: [{ name: 'basic-tools', enabled: true }] }),
      ),
    );
    expect(reEnabled).toHaveLength(1);
    expect(reEnabled[0]?.detail).toContain('re-enabled');
  });

  it('工厂/核心插件置关：high + 意图面不可达标注（core 另有 R-33 保护标注）', () => {
    const changes = high(
      classifyDangerousChanges(
        cfg({ plugins: [{ name: 'engine-client', enabled: true }] }),
        cfg({ plugins: [{ name: 'engine-client', enabled: false }] }),
      ),
    );
    expect(changes[0]?.severity).toBe('high');
    expect(changes[0]?.detail).toContain('intent face unreachable');
    expect(changes[0]?.detail).toContain('R-33 core protection');
  });

  it('插件新增 / config 变更仍按原轴（added=high，config=warning 不变）', () => {
    const added = high(
      classifyDangerousChanges(cfg({ plugins: [] }), cfg({ plugins: [{ name: 'skills' }] })),
    );
    expect(added[0]?.detail).toContain('plugin added');
    const configChanged = classifyDangerousChanges(
      cfg({ plugins: [{ name: 'marketplace', config: { a: 1 } }] }),
      cfg({ plugins: [{ name: 'marketplace', config: { a: 2 } }] }),
    );
    expect(configChanged).toHaveLength(1);
    expect(configChanged[0]?.severity).toBe('warning');
  });

  it('mcp enabled 双向都 high（true→false = 收缩，修前「不报」）', () => {
    const before = cfg({ mcpServers: { probe: { command: 'x', enabled: true } } });
    const after = cfg({ mcpServers: { probe: { command: 'x', enabled: false } } });
    const changes = high(classifyDangerousChanges(before, after));
    expect(changes).toHaveLength(1);
    expect(changes[0]?.rule).toBe('R6');
    expect(changes[0]?.detail).toContain('availability surface shrunk');
    const reEnabled = high(classifyDangerousChanges(after, before));
    expect(reEnabled[0]?.detail).toContain('re-enabled');
  });
});

describe('② core 单源：CORE_RUNTIME_PLUGINS 是派生量', () => {
  it('⊂ FACTORY_PLUGINS ∧ ⊂ CORE_PLUGINS，且含 engine-client', () => {
    expect(CORE_RUNTIME_PLUGINS.size).toBeGreaterThan(0);
    for (const name of CORE_RUNTIME_PLUGINS) {
      expect(FACTORY_PLUGINS.has(name)).toBe(true);
      expect(CORE_PLUGINS.includes(name)).toBe(true);
    }
    expect(CORE_RUNTIME_PLUGINS.has('engine-client')).toBe(true);
  });

  it('等式机检：= FACTORY_PLUGINS ∩ CORE_PLUGINS（改任一单源派生随之变·禁第二份名单）', () => {
    const derived = [...FACTORY_PLUGINS].filter((name) => CORE_PLUGINS.includes(name)).sort();
    expect([...CORE_RUNTIME_PLUGINS].sort()).toEqual(derived);
  });
});

describe('③ actor：三级不回落 main/human（ConfigPendingActor 单源形状）', () => {
  it('缺归属 ⇒ external-manual + confidence unknown（attribution-unavailable 证据）', () => {
    const actor = configActorOf(undefined);
    expect(actor).toEqual({
      kind: 'external-manual',
      confidence: 'unknown',
      evidence: ['attribution-unavailable'],
    });
  });

  it('heuristic（member-tool 单候选）照实降级并带疑似身份', () => {
    const attribution: ConfigBackupAttribution = {
      kind: 'member-tool',
      confidence: 'heuristic',
      agent: 'agent-7',
      windowMs: 2000,
    };
    const actor = configActorOf(attribution);
    expect(actor.kind).toBe('agent-tool');
    expect(actor.agent).toBe('agent-7');
    expect(actor.confidence).toBe('heuristic');
    expect(actor.evidence).toContain('fleet-tool-window-match');
  });

  it('rpc 写时事实：authoritative，身份取 caller；不伪造体', () => {
    const actor = configActorOf({
      kind: 'rpc',
      confidence: 'authoritative',
      session: 'sess-1',
    });
    expect(actor).toEqual({
      kind: 'rpc',
      confidence: 'authoritative',
      session: 'sess-1',
      evidence: ['rpc-self-write-marker'],
    });
    expect(JSON.stringify(actor)).not.toContain('main');
    expect(JSON.stringify(actor)).not.toContain('human');
  });
});

describe('④ changed[]：路径+前后值+脱敏+上限', () => {
  it('插件数组按 name 下钻到分类器同形路径，并标 R7 high', () => {
    const before = cfg({ plugins: [{ name: 'skills', enabled: true }] });
    const after = cfg({ plugins: [{ name: 'skills', enabled: false }] });
    const dangers = classifyDangerousChanges(before, after);
    const { changed, truncated } = buildConfigChangeEntries(before, after, dangers);
    expect(truncated).toBe(false);
    const entry = changed.find((item) => item.keyPath === 'plugins[skills].enabled');
    expect(entry).toBeDefined();
    expect(entry?.before).toBe(true);
    expect(entry?.after).toBe(false);
    expect(entry?.r7).toBe('high');
  });

  it('敏感值脱敏：apiKey 只留 [REDACTED]+长度+sha256，明文绝不进事件', () => {
    const before = cfg({ provider: { apiKey: 'sk-plaintext-before' } });
    const after = cfg({ provider: { apiKey: 'sk-plaintext-after' } });
    const { changed } = buildConfigChangeEntries(before, after, []);
    const entry = changed.find((item) => item.keyPath === 'provider.apiKey');
    expect(entry).toBeDefined();
    const serialized = JSON.stringify(entry);
    expect(serialized).not.toContain('sk-plaintext');
    expect(serialized).toContain('[REDACTED]');
  });

  it('条目上限：超出 CONFIG_CHANGED_MAX 截断 + truncated:true', () => {
    const before = cfg({
      ui: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, 1])),
    });
    const after = cfg({
      ui: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, 2])),
    });
    const { changed, truncated } = buildConfigChangeEntries(before, after, []);
    expect(changed).toHaveLength(CONFIG_CHANGED_MAX);
    expect(truncated).toBe(true);
  });

  it('无变更 ⇒ 空数组（启动装配趟同口径）', () => {
    const same = cfg({ plugins: [{ name: 'skills' }] });
    expect(buildConfigChangeEntries(same, same, []).changed).toEqual([]);
  });

  it('内容指纹 = sha256(stableValue(config))：同内容同指纹、绝不回显配置值', () => {
    const one = configContentFingerprint(cfg({ provider: { apiKey: 'sk-plain-secret' } }));
    const two = configContentFingerprint(cfg({ provider: { apiKey: 'sk-plain-secret' } }));
    const other = configContentFingerprint(cfg({ provider: { apiKey: 'sk-other' } }));
    expect(one).toMatch(/^[0-9a-f]{64}$/);
    expect(one).toBe(two);
    expect(one).not.toBe(other);
    expect(one).not.toContain('sk-plain-secret');
  });
});

describe('⑤ R7-high 应用门：未归因即拒（修前全部照常 applied）', () => {
  const highDangers = () =>
    classifyDangerousChanges(
      cfg({ plugins: [{ name: 'basic-tools', enabled: true }] }),
      cfg({ plugins: [{ name: 'basic-tools', enabled: false }] }),
    );

  it('unknown-external + high ⇒ rejected + 受控 reason', () => {
    const decision = decideConfigChange({
      actor: configActorOf(undefined),
      dangers: highDangers(),
    });
    expect(decision).toEqual({ outcome: 'rejected', reason: 'actor_unknown_r7high' });
    expect(CONFIG_CHANGE_REASONS).toContain('actor_unknown_r7high');
  });

  it('heuristic（疑似成员工具）+ high ⇒ rejected（不冒充确证）', () => {
    const decision = decideConfigChange({
      actor: configActorOf({ kind: 'member-tool', confidence: 'heuristic', tool: 'bash' }),
      dangers: highDangers(),
    });
    expect(decision.outcome).toBe('rejected');
  });

  it('确证 actor（cli）+ high ⇒ applied（二步不阻碍确证写径）；普通变更不受门影响', () => {
    const cli = configActorOf({ kind: 'cli', confidence: 'authoritative' });
    expect(decideConfigChange({ actor: cli, dangers: highDangers() }).outcome).toBe('applied');
    expect(decideConfigChange({ actor: configActorOf(undefined), dangers: [] }).outcome).toBe(
      'applied',
    );
  });

  it('process-start（启动装配趟）确证 ⇒ applied；kind  additive 不改既有语义', () => {
    const actor = startupConfigActor();
    expect(actor.kind).toBe('process-start');
    expect(actor.confidence).toBe('authoritative');
    expect(decideConfigChange({ actor, dangers: highDangers() }).outcome).toBe('applied');
  });
});

describe('⑥ 生效位回读：applied 只由读数成立（修前一律「成功」）', () => {
  const before = cfg({ ui: { theme: 'light' } });

  it('普通键：活快照与期望相等 ⇒ applied', () => {
    const next = cfg({ ui: { theme: 'dark' } });
    expect(
      verifyConfigApplied({ before, next, live: cfg({ ui: { theme: 'dark' } }) }).applied,
    ).toBe(true);
  });

  it('普通键：活快照仍旧值 ⇒ applied:false + apply_verify_failed（不是「写了就算成功」）', () => {
    const next = cfg({ ui: { theme: 'dark' } });
    expect(verifyConfigApplied({ before, next, live: before })).toEqual({
      applied: false,
      reason: 'apply_verify_failed',
    });
  });

  it('applier 摘要含 reload failed ⇒ applied:false', () => {
    const next = cfg({ ui: { theme: 'dark' } });
    expect(
      verifyConfigApplied({
        before,
        next,
        live: next,
        summaries: ['permission: reload failed (boom)'],
      }),
    ).toEqual({ applied: false, reason: 'apply_verify_failed' });
  });

  it('child 插件真差量 ⇒ applied；无差量/in-process ⇒ false', () => {
    const b = cfg({ plugins: [{ name: 'doc-subscription', enabled: true }] });
    const n = cfg({ plugins: [{ name: 'doc-subscription', enabled: false }] });
    expect(
      verifyConfigApplied({
        before: b,
        next: n,
        live: n,
        pluginReload: { added: [], removed: [], changed: ['doc-subscription'], errors: [] },
      }).applied,
    ).toBe(true);
    expect(
      verifyConfigApplied({
        before: b,
        next: n,
        live: n,
        pluginReload: { added: [], removed: [], changed: [], errors: [] },
      }),
    ).toEqual({ applied: false, reason: 'apply_verify_failed' });
    expect(
      verifyConfigApplied({
        before: b,
        next: n,
        live: n,
        pluginReload: { added: [], removed: [], changed: ['doc-subscription'], errors: [] },
        inProcessPlugins: ['doc-subscription'],
      }),
    ).toEqual({ applied: false, reason: 'apply_verify_failed' });
  });

  it('factory/core 插件（R-33 读数交付前）⇒ applied:false + apply_verify_failed', () => {
    const b = cfg({ plugins: [{ name: 'engine-client', enabled: true }] });
    const n = cfg({ plugins: [{ name: 'engine-client', enabled: false }] });
    expect(
      verifyConfigApplied({
        before: b,
        next: n,
        live: n,
        pluginReload: { added: [], removed: [], changed: ['engine-client'], errors: [] },
      }),
    ).toEqual({ applied: false, reason: 'apply_verify_failed' });
  });
});

describe('⑧ config.loaded 载荷：三字段 + outcome（热应用趟不再零事件）', () => {
  it('publish 出 actor/changed/applied/outcome/reason/fingerprint', () => {
    const events: Array<Record<string, unknown>> = [];
    const ok = publishConfigLoaded(
      { publish: (event) => events.push(event as unknown as Record<string, unknown>) },
      {
        sources: ['/tmp/config.yaml'],
        keys: ['plugins'],
        actor: configActorOf(undefined),
        changed: [{ keyPath: 'plugins[x].enabled', before: true, after: false, r7: 'high' }],
        applied: false,
        outcome: 'rejected',
        reason: 'actor_unknown_r7high',
        fingerprint: 'fp',
      },
      123,
    );
    expect(ok).toBe(true);
    expect(events).toHaveLength(1);
    const event = events[0] as {
      type: string;
      run_id: string;
      ts: number;
      data: Record<string, unknown>;
    };
    expect(event.type).toBe('config.loaded');
    expect(event.run_id).toBe('config');
    expect(event.ts).toBe(123);
    expect(event.data.actor).toBeDefined();
    expect(Array.isArray(event.data.changed)).toBe(true);
    expect(event.data.applied).toBe(false);
    expect(event.data.outcome).toBe('rejected');
    expect(event.data.reason).toBe('actor_unknown_r7high');
    expect(event.data.fingerprint).toBe('fp');
  });

  it('投递失败不抛出（管线不因事件出口挂掉）', () => {
    expect(
      publishConfigLoaded(
        {
          publish: () => {
            throw new Error('sink down');
          },
        },
        {
          sources: [],
          keys: [],
          actor: configActorOf(undefined),
          changed: [],
          applied: true,
          outcome: 'applied',
        },
      ),
    ).toBe(false);
  });
});

describe('⑨ D5 写面归并：登记位写事实、禁回声、路径认隔离 seam、审计 applied:false', () => {
  it('宿主 setPluginEnabled 返回 status/previous/configPath（无请求值回声字段）', async () => {
    const dir = scratch();
    const configPath = join(dir, 'config.yaml');
    writeFileSync(configPath, 'plugins:\n  - name: skills\n    enabled: false\n');
    // 隔离：备份根谱系不得落到宿主 env 的生产 dataDir（否则 lineage guard 拒写）。
    const previousDataDir = process.env.VESSEL_DATA_DIR;
    process.env.VESSEL_DATA_DIR = join(dir, 'data');
    try {
      const first = await hostSetPluginEnabled('skills', true, { configPath });
      expect(first.status).toBe('updated');
      expect(first.previous).toBe(false);
      expect(first.configPath).toBe(configPath);
      expect(Object.hasOwn(first as object, 'enabled')).toBe(false);
      expect(readFileSync(configPath, 'utf8')).toContain('enabled: true');
      const created = await hostSetPluginEnabled('brand-new', false, { configPath });
      expect(created.status).toBe('created');
      expect(created.previous).toBeUndefined();
    } finally {
      if (previousDataDir === undefined) delete process.env.VESSEL_DATA_DIR;
      else process.env.VESSEL_DATA_DIR = previousDataDir;
    }
  });

  it('宿主写面三元组落 config-audit record()：applied:false + note registry_face_only（约束③）', async () => {
    const dir = scratch();
    const configPath = join(dir, 'config.yaml');
    writeFileSync(configPath, 'plugins:\n  - name: skills\n    enabled: false\n');
    const previousDataDir = process.env.VESSEL_DATA_DIR;
    process.env.VESSEL_DATA_DIR = join(dir, 'data');
    try {
      const auditFile = configChangeAuditPath(join(dir, 'data'));
      const audit = createConfigChangeAudit({ file: auditFile });
      await hostSetPluginEnabled('skills', true, {
        configPath,
        attribution: { kind: 'cli', confidence: 'authoritative' },
        audit,
      });
      await audit.flush();
      const records = await readConfigChangeAudit(auditFile, { limit: 10 });
      expect(records).toHaveLength(1);
      const record = records[0];
      expect(record?.event).toBe('changed');
      expect(record?.actor.kind).toBe('cli');
      expect(record?.actor.confidence).toBe('authoritative');
      expect(record?.keys).toEqual([{ path: 'plugins[skills].enabled', change: 'modify' }]);
      // 受理未生效绝不 applied:true（登记位写成功 ≠ 插件已生效）。
      expect(record?.applied).toBe(false);
      expect(record?.note).toBe('registry_face_only');
    } finally {
      if (previousDataDir === undefined) delete process.env.VESSEL_DATA_DIR;
      else process.env.VESSEL_DATA_DIR = previousDataDir;
    }
  });

  it('marketplace 本地 setPluginEnabled 同口径：不回显请求值', async () => {
    const dir = scratch();
    const configPath = join(dir, 'config.yaml');
    writeFileSync(configPath, 'plugins:\n  - name: skills\n    enabled: false\n');
    const { setPluginEnabled: pluginSetPluginEnabled } = await import(
      '../../plugins/marketplace/marketplace/src/config'
    );
    const result = await pluginSetPluginEnabled({
      configPath,
      name: 'skills',
      enabled: true,
      defaultNames: ['skills'],
    });
    expect(result.status).toBe('updated');
    expect(result.entries).toContain('skills');
    expect(Object.hasOwn(result as object, 'enabled')).toBe(false);
    expect(readFileSync(configPath, 'utf8')).toContain('enabled: true');
  });

  it('defaultConfigPath 认 VESSEL_USER_CONFIG（修前硬编码 homedir = 两文件分裂根）', async () => {
    const dir = scratch();
    const isolated = join(dir, 'isolated-config.yaml');
    const previous = process.env.VESSEL_USER_CONFIG;
    try {
      process.env.VESSEL_USER_CONFIG = isolated;
      const { defaultConfigPath } = await import(
        '../../plugins/marketplace/marketplace/src/install'
      );
      expect(defaultConfigPath()).toBe(isolated);
    } finally {
      if (previous === undefined) delete process.env.VESSEL_USER_CONFIG;
      else process.env.VESSEL_USER_CONFIG = previous;
    }
  });
});

describe('⑪ process-start 发射：一次装配一条 config.loaded（约束①·数事件条数）', () => {
  it('memory+mock 装配：config.loaded 恰 1 条，actor=process-start，sources/keys 保留', async () => {
    const dir = scratch();
    const config = cfg({ session: { backend: 'memory' } });
    const bundle = await buildTenantRuntime({
      tenantId: 'r34-start',
      runtime: new Runtime(),
      config,
      tenantPaths: resolveSingleTenantPaths(dir, 'r34-start'),
      nodeId: 'node-r34-test',
      useMock: true,
      headless: true,
      registerAskUser: false,
      loader: new PluginLoader({ roots: [] }),
      configSources: { session: 'user' },
    });
    try {
      const loaded = bundle.events
        .getHistory('config')
        .filter((event) => event.type === 'config.loaded');
      // 数事件条数：第二条 config.loaded 即红（不许再发，只许同一条加字段）。
      expect(loaded).toHaveLength(1);
      const data = loaded[0]?.data as Record<string, unknown>;
      expect(data.actor).toEqual({ kind: 'process-start', confidence: 'authoritative' });
      expect(data.changed).toEqual([]);
      expect(data.applied).toBe(true);
      expect(data.outcome).toBe('applied');
      // 既有字段保留（additive，不是替换载荷）。
      expect(data.sources).toEqual(['user']);
      expect(data.keys).toEqual(Object.keys(config));
    } finally {
      await bundle.close();
    }
  });
});

// ── B 批（cli.ts 决策链适配）追加：⑦ config-watch 拒阻语义 / ⑩ 装配顺序契约锁 /
// ⑫ 合法变更正控（PM B 批约束②：普通键改动仍 applied）。──

describe('⑦ config-watch 拒阻语义：R7-high 候确认 vs R-33 core 拒阻', () => {
  interface Harness {
    trigger: () => Promise<void>;
    applyCalls: () => number;
    notices: () => unknown[];
    close: () => void;
    write: (body: string) => void;
  }

  function harness(rejection: { keepFingerprintBaseline?: boolean }): Harness {
    const dir = scratch();
    const configPath = join(dir, 'config.yaml');
    writeFileSync(configPath, 'ui:\n  theme: light\n');
    let applyCalls = 0;
    const notices: unknown[] = [];
    const handle = startConfigWatch({
      configPath,
      validate: async () => ({ valid: true, errors: [], fingerprint: 'fp-content' }),
      apply: async () => {
        applyCalls += 1;
        return { rejected: true as const, summary: 'rejected by gate', ...rejection };
      },
      notify: (notice) => notices.push(notice),
      debounceMs: 0,
      stabilizePollMs: 1,
      stabilizeMaxWaitMs: 5,
      verifyDelayMs: 100000,
      watchFactory: () => ({ close() {} }),
      schedule: () => 1,
      cancelSchedule: () => {},
    });
    if (handle === undefined) throw new Error('watch did not start');
    return {
      trigger: () => handle.trigger(),
      applyCalls: () => applyCalls,
      notices: () => notices,
      close: () => handle.close(),
      write: (body) => {
        writeFileSync(configPath, body);
      },
    };
  }

  it('keepFingerprintBaseline：拒阻不推进 O6 指纹 ⇒ 同一内容可被确证写径二次消费', async () => {
    const arm = harness({ keepFingerprintBaseline: true });
    try {
      await arm.trigger();
      expect(arm.applyCalls()).toBe(1);
      // 内容未变（确认写径重放同一内容）：O6 指纹没被拒阻趟消费 ⇒ 再进 apply。
      arm.write('ui:\n  theme: light\n');
      await arm.trigger();
      expect(arm.applyCalls()).toBe(2);
    } finally {
      arm.close();
    }
  });

  it('默认拒阻（R-33 core）：消费 O6 指纹 ⇒ 同一内容不再重试（防风暴）', async () => {
    const arm = harness({});
    try {
      await arm.trigger();
      expect(arm.applyCalls()).toBe(1);
      arm.write('ui:\n  theme: light\n');
      await arm.trigger();
      expect(arm.applyCalls()).toBe(1);
      expect(arm.notices().length).toBeGreaterThan(0);
    } finally {
      arm.close();
    }
  });
});

describe('⑩ 装配顺序契约锁（负控：不是「拒了但已应用」）', () => {
  const cliSource = readFileSync(join(import.meta.dir, '..', '..', 'src', 'cli.ts'), 'utf8');
  const start = cliSource.indexOf('startConfigWatch({');
  // main cli.ts 含 C3 staging 段较旧支长；region 取 24000 字符覆盖到 audit/notice
  // （harness  plumbing，非断言弱化；断言逐条与旧支同）。
  const region = cliSource.slice(start, start + 24000);

  it('归因/分类/判定在 apply 动作之前（消灭「先应用后归因」）；旧 post-apply 分类消失', () => {
    const decisionIdx = region.indexOf('decideConfigChange({ actor, dangers })');
    const reloadIdx = region.indexOf('reloadWithSummaries(scopes)');
    expect(decisionIdx).toBeGreaterThan(0);
    expect(reloadIdx).toBeGreaterThan(0);
    expect(decisionIdx).toBeLessThan(reloadIdx);
    expect(region).not.toContain('classifyDangerousChanges(before, liveConfig)');
  });

  it('拒阻分支在应用动作之前 return（生效面保旧值 = 负控成立），且两条路径都发 config.loaded', () => {
    const rejected = region.indexOf("outcome: 'rejected'");
    const reloadIdx = region.indexOf('reloadWithSummaries(scopes)');
    expect(rejected).toBeGreaterThan(0);
    expect(rejected).toBeLessThan(reloadIdx);
    const rejectBlock = region.slice(rejected, reloadIdx);
    expect(rejectBlock).toContain('return {');
    expect(rejectBlock).toContain('keepFingerprintBaseline: true as const');
    const publishes = region.match(/publishConfigLoaded\(/g) ?? [];
    expect(publishes.length).toBeGreaterThanOrEqual(2);
  });

  it('生效位回读门存在（applied 不再是无条件 true）', () => {
    expect(region).toContain('verifyConfigApplied({');
    expect(region).toContain('applied: verify.applied');
  });
});

describe('⑫ 合法变更正控（PM B 批约束②：普通键改动仍热应用，门不误拒）', () => {
  it('普通键（ui.theme）改动：无 high 危险 ⇒ 即使 actor 未归因也 applied', () => {
    const before = cfg({ ui: { theme: 'light' } });
    const after = cfg({ ui: { theme: 'dark' } });
    const dangers = classifyDangerousChanges(before, after);
    expect(dangers.filter((d) => d.severity === 'high')).toHaveLength(0);
    expect(decideConfigChange({ actor: configActorOf(undefined), dangers }).outcome).toBe(
      'applied',
    );
  });
});
