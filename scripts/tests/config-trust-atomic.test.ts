/**
 * config-trust C2：原子校验（一次读盘 + 保护闸绑生效值）与 watch apply 契约。
 *
 * 断言锁住（改坏即红）：
 * A1 真实 loader：「半合法半非法」文件 ⇒ `valid=false` 且错误**全收集**（≥2）；并能看到
 *    `loadConfig` 即使非法也返回合并对象（合法字段在场）——这正是「谁绕过 validation
 *    谁就半边生效」的风险面，闸必须挡在它前面。
 * A2 watch 层：校验失败 ⇒ **apply 调用 0 次**、只发 1 条 ok:false notice、活配置保持旧值。
 * A3 同一 watcher 之后来一份合法内容 ⇒ apply 恰好 1 次 + ok:true（失败不锁死）。
 * A4 YAML 语法错/解析失败形态 ⇒ 同样零应用（且真实 loader 下用户值全丢，说明闸的必要性）。
 * A5 apply 返回 `ConfigApplyResult.consumedRaw/fingerprint`（暂存面回退写）⇒ watch 以它
 *    作为新基准：同一内容的后续 trigger 不再重复应用。
 * A6 交棒不变量：`createConfigApplyPass` + 真实 reload runner ⇒ **零次重新读盘**，
 *    保护闸比对的配置与各 applier 生效的配置是**同一个对象**（R-33 真洞修复的可机检形式）；
 *    收棒后回落读盘（RPC 路径行为不变）。
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadConfig, type VesselConfig } from '../../packages/config/src/index';
import { createConfigApplyPass } from '../../src/config/config-apply-pass';
import {
  type ConfigReloadOutcome,
  type ConfigWatchOptions,
  startConfigWatch,
} from '../../src/config/config-watch';
import { createGatewayReloadRunner, stableValue } from '../../src/gateway/gateway-reload-wiring';

type Notice = { ok?: boolean; summary?: string; details?: string[]; scope?: string };

interface WatchFixture {
  dir: string;
  restoreEnv: () => void;
  configPath: string;
  notices: Notice[];
  applyCalls: number;
  applied: string[];
  trigger: () => Promise<void>;
  close: () => void;
}

function makeWatch(input: {
  content: string;
  validate: (content: string) => ConfigReloadOutcome;
  apply?: () => Promise<
    string[] | { summaries: string[]; consumedRaw?: string; fingerprint?: string }
  >;
}): WatchFixture {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cfg-trust-atomic-'));
  const configPath = path.join(dir, 'config.yaml');
  // 快照包裹根按 dataDir 谱系选取：把 dataDir 指到本次临时树内，既让谱系自洽，
  // 也绝不触生产 dataDir（生产 dataDir 下会因谱系不一致被拒写，实测见 §9）。
  const previousDataDir = process.env.VESSEL_DATA_DIR;
  process.env.VESSEL_DATA_DIR = path.join(dir, 'data');
  const restoreEnv = (): void => {
    if (previousDataDir === undefined) delete process.env.VESSEL_DATA_DIR;
    else process.env.VESSEL_DATA_DIR = previousDataDir;
  };
  writeFileSync(configPath, input.content, 'utf8');
  const notices: Notice[] = [];
  const applied: string[] = [];
  let applyCalls = 0;
  const handle = startConfigWatch({
    configPath,
    debounceMs: 0,
    stabilizePollMs: 1,
    verifyDelayMs: 60_000,
    // 测试注入：不跑真实定时器（写后强读验证不是本组断言的对象）。
    schedule: () => 0,
    cancelSchedule: () => {},
    watchFactory: () => ({ close: () => {} }),
    validate: async () => input.validate(writeAndRead(configPath)),
    apply: async () => {
      applyCalls += 1;
      const out = (await input.apply?.()) ?? [];
      if (Array.isArray(out)) return out;
      return out;
    },
    notify: (notice) => {
      notices.push(notice as unknown as Notice);
      const summary = (notice as unknown as Notice).summary;
      if (typeof summary === 'string') applied.push(summary);
    },
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    } as unknown as ConfigWatchOptions['logger'],
  } satisfies ConfigWatchOptions);
  if (handle === undefined) throw new Error('config watch unavailable in test');
  return {
    dir,
    restoreEnv,
    configPath,
    notices,
    get applyCalls() {
      return applyCalls;
    },
    applied,
    trigger: () => handle.trigger(),
    close: () => handle.close(),
  };
}

function writeAndRead(configPath: string): string {
  const { readFileSync } = require('node:fs') as typeof import('node:fs');
  return readFileSync(configPath, 'utf8');
}

function cleanup(fixture: WatchFixture): void {
  fixture.close();
  fixture.restoreEnv();
  try {
    rmSync(fixture.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // 临时目录交给系统回收
  }
}

describe('A1 真实 loader：整份校验、错误全收集', () => {
  it('半合法半非法 ⇒ valid=false 且错误 ≥2（不是首错即停）', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cfg-trust-loader-'));
    try {
      const configPath = path.join(dir, 'config.yaml');
      writeFileSync(
        configPath,
        [
          'ui:',
          '  language: zh',
          'bogus_key: 1',
          'plugins:',
          '  - name: basic-tools',
          '    config: not-an-object',
          '',
        ].join('\n'),
        'utf8',
      );
      const loaded = await loadConfig({
        userConfigPath: configPath,
        configPath: path.join(dir, 'vessel.yaml'),
      });
      expect(loaded.validation.valid).toBe(false);
      expect(loaded.validation.errors.length).toBeGreaterThanOrEqual(2);
      const paths = loaded.validation.errors.map((error) => error.path);
      expect(paths.some((p) => p.includes('bogus'))).toBe(true);
      expect(paths.some((p) => p.includes('plugins'))).toBe(true);
      // 风险面如实记录：非法时 loadConfig 仍返回合并对象（合法字段在场）——
      // 所以「谁不看 validation 谁就半边生效」，闸必须挡在它前面。
      expect((loaded.config.ui as { language?: string }).language).toBe('zh');
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  it('YAML 语法错 ⇒ valid=false，且合并结果里用户值全丢（若被应用＝覆盖用户配置）', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cfg-trust-loader-'));
    try {
      const configPath = path.join(dir, 'config.yaml');
      writeFileSync(configPath, ['ui:', '  language: zh', ' x: 1', ''].join('\n'), 'utf8');
      const loaded = await loadConfig({
        userConfigPath: configPath,
        configPath: path.join(dir, 'vessel.yaml'),
      });
      expect(loaded.validation.valid).toBe(false);
      expect(loaded.config.ui?.language).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });
});

describe('A2/A3/A4 watch 闸：失败零应用，且不锁死', () => {
  it('校验失败 ⇒ apply 0 次、1 条 ok:false、旧配置保持；随后合法内容 ⇒ 应用 1 次', async () => {
    let live = 'old-config';
    const fixture = makeWatch({
      content: 'v1',
      validate: (content) =>
        content.includes('BOGUS')
          ? {
              valid: false,
              errors: ['bogus: Unknown configuration key "bogus"', 'other: second error'],
              fingerprint: `fp-${content}`,
            }
          : { valid: true, errors: [], fingerprint: `fp-${content}` },
      apply: async () => {
        live = writeAndRead(fixture.configPath);
        return ['config: hot-applied (changed: ui.language)'];
      },
    });
    try {
      // 半合法半非法内容
      writeFileSync(fixture.configPath, 'HALF-LEGAL + BOGUS', 'utf8');
      await fixture.trigger();
      expect(fixture.applyCalls).toBe(0);
      expect(fixture.notices).toHaveLength(1);
      expect(fixture.notices[0]?.ok).toBe(false);
      expect(String(fixture.notices[0]?.summary)).toContain('not applied');
      expect(live).toBe('old-config');

      // 只报一条错误（summary = 首错），其余进 details（≤10）
      expect(fixture.notices[0]?.details?.length ?? 0).toBeLessThanOrEqual(10);

      // 合法内容 ⇒ 应用恰好一次
      writeFileSync(fixture.configPath, 'VALID', 'utf8');
      await fixture.trigger();
      expect(fixture.applyCalls).toBe(1);
      expect(fixture.notices.at(-1)?.ok).toBe(true);
      expect(live).toBe('VALID');
    } finally {
      cleanup(fixture);
    }
  });

  it('apply 抛错 ⇒ 失败 notice，基准不推进（可重试）', async () => {
    const fixture = makeWatch({
      content: 'v1',
      validate: (content) => ({ valid: true, errors: [], fingerprint: `fp-${content}` }),
      apply: async () => {
        throw new Error('boom');
      },
    });
    try {
      writeFileSync(fixture.configPath, 'v2', 'utf8');
      await fixture.trigger();
      expect(fixture.notices).toHaveLength(1);
      expect(String(fixture.notices[0]?.summary)).toContain('apply failed');
    } finally {
      cleanup(fixture);
    }
  });
});

describe('A5 apply 可回传本趟消费的新基准（暂存面回退写用）', () => {
  it('consumedRaw/fingerprint 被采纳：同一内容不再重复应用', async () => {
    let calls = 0;
    const fixture = makeWatch({
      content: 'USER-EDIT',
      validate: (content) => ({ valid: true, errors: [], fingerprint: `fp-${content}` }),
      apply: async () => {
        calls += 1;
        // 模拟：应用侧把暂存键回退成生效值后写回文件（内容变成 REVERTED）
        writeFileSync(fixture.configPath, 'REVERTED', 'utf8');
        return {
          summaries: ['config: staged (pending approval): 1 change'],
          consumedRaw: 'REVERTED',
          fingerprint: 'fp-REVERTED',
        };
      },
    });
    try {
      await fixture.trigger();
      expect(calls).toBe(1);
      // 文件已是应用侧写回的内容；再 trigger 同一内容 ⇒ 基准相同，不再应用（不重复回退写）
      await fixture.trigger();
      expect(calls).toBe(1);
    } finally {
      cleanup(fixture);
    }
  });
});

describe('A6 交棒不变量：零次重新读盘 + 闸与 applier 同源', () => {
  const base = {
    plugins: [{ name: 'core-tools', enabled: true }],
    ui: { language: 'zh' },
  } as unknown as VesselConfig;
  const next = {
    plugins: [{ name: 'core-tools', enabled: true }],
    ui: { language: 'zh' },
    permission: { autoApprove: ['write'] },
  } as unknown as VesselConfig;

  it('handoff 期间所有 applier 读同一对象且不读盘；收棒后回落读盘', async () => {
    const pass = createConfigApplyPass();
    let freshLoads = 0;
    const seen: VesselConfig[] = [];
    const reload = async (): Promise<VesselConfig> => {
      const handed = pass.take();
      if (handed !== undefined) return handed;
      freshLoads += 1;
      return base;
    };
    const runner = createGatewayReloadRunner({
      gateway: () => null,
      currentConfig: () => base,
      reloadConfig: reload,
      refreshPlugins: () => {},
      appliers: {
        permission: async () => {
          seen.push(await reload());
          return [];
        },
        tools: async () => {
          seen.push(await reload());
          return [];
        },
        log: async () => {
          seen.push(await reload());
          return [];
        },
        mcp: async () => {
          seen.push(await reload());
          return [];
        },
      },
    });

    pass.hand(next);
    const gateConfig = pass.take(); // 保护闸比对的配置（cli.ts 同序）
    expect(gateConfig).toBeDefined();
    expect(gateConfig).toBe(next as VesselConfig);
    const gateConfigRef = gateConfig as VesselConfig;
    await runner.reloadWithSummaries(['config', 'permission', 'tools', 'log', 'mcp']);
    expect(freshLoads).toBe(0);
    expect(seen.length).toBeGreaterThanOrEqual(4);
    for (const config of seen) expect(config).toBe(gateConfigRef);
    const firstSeen = seen[0];
    expect(firstSeen).toBeDefined();
    expect(stableValue(firstSeen as VesselConfig)).toBe(stableValue(next as VesselConfig));

    pass.release();
    await runner.reloadWithSummaries(['permission']);
    expect(freshLoads).toBe(1);
  });

  it('finally 语义：release 幂等，且未交棒时 take() 为 undefined', () => {
    const pass = createConfigApplyPass();
    expect(pass.active()).toBe(false);
    expect(pass.take()).toBeUndefined();
    pass.hand(next);
    expect(pass.active()).toBe(true);
    pass.release();
    pass.release();
    expect(pass.active()).toBe(false);
    expect(pass.take()).toBeUndefined();
  });
});
