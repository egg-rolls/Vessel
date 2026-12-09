/**
 * 回归测试：doc-subscription **去执行白名单**（用户裁 2026-12-09）。
 *
 * 锁住（改坏即红）：
 * 1. 名字校验：路径形通过；空 / `..` 穿越 / 非法字符拒；
 * 2. `scriptSpecFor` 优先级：config 同名声明 > 内联 `script_options` > 缺省 `bun run <name>`；
 * 3. 缺省 cwd＝`DEFAULT_SCRIPT_CWD`（`~/.vessel`，用户数据优先）、缺省 timeout＝30000。
 */
import { describe, expect, it } from 'bun:test';
import * as path from 'node:path';
import {
  DEFAULT_SCRIPT_CWD,
  type DocSubscriptionConfig,
  isValidScriptName,
  SCRIPT_DEFAULTS,
  scriptSpecFor,
} from '../../plugins/context/doc-subscription/src/config';
import { ScriptRunner } from '../../plugins/context/doc-subscription/src/script';

const emptyConfig = { scripts: [] } as unknown as DocSubscriptionConfig;

describe('isValidScriptName · 名字即路径', () => {
  it('普通名与路径形名通过', () => {
    expect(isValidScriptName('battery-check')).toBe(true);
    expect(isValidScriptName('scripts/foo.ts')).toBe(true);
    expect(isValidScriptName('C:/Users/Lirui/.vessel/scripts/battery-check.ts')).toBe(true);
  });

  it('空 / 穿越 / 非法字符拒', () => {
    expect(isValidScriptName('')).toBe(false);
    expect(isValidScriptName('../evil.ts')).toBe(false);
    expect(isValidScriptName('a/../b.ts')).toBe(false);
    expect(isValidScriptName('bad name.ts')).toBe(false);
  });
});

describe('scriptSpecFor · 声明 > 内联 > 缺省', () => {
  it('无声明无内联 ⇒ bun run <name> + ~/.vessel + 30s', () => {
    const spec = scriptSpecFor({ path: 'scripts/probe.ts' }, emptyConfig);
    expect(spec.command).toEqual(['bun', 'run', 'scripts/probe.ts']);
    expect(spec.cwd).toBe(DEFAULT_SCRIPT_CWD);
    expect(DEFAULT_SCRIPT_CWD.endsWith('.vessel')).toBe(true);
    expect(spec.timeoutMs).toBe(SCRIPT_DEFAULTS.timeoutMs);
    expect(spec.schedule).toBe('run');
  });

  it('内联 command/cwd/timeout 生效', () => {
    const spec = scriptSpecFor(
      {
        path: 'x.ts',
        script_options: { command: ['pwsh', '-File', 'x.ps1'], cwd: 'D:/tmp', timeoutMs: 5000 },
      },
      emptyConfig,
    );
    expect(spec.command).toEqual(['pwsh', '-File', 'x.ps1']);
    expect(spec.cwd).toBe(path.resolve('D:/tmp'));
    expect(spec.timeoutMs).toBe(5000);
  });

  it('同名 config 声明优先（兼容既有）', () => {
    const declared = {
      name: 'x.ts',
      command: ['node', 'x.js'],
      schedule: 'run',
      output: 'full',
      timeoutMs: 1234,
      maxOutputBytes: 999,
      scope: 'script',
    };
    const config = { scripts: [declared] } as unknown as DocSubscriptionConfig;
    const spec = scriptSpecFor(
      { path: 'x.ts', script_options: { command: ['bun', 'run', 'x.ts'] } },
      config,
    );
    expect(spec.command).toEqual(['node', 'x.js']);
    expect(spec.timeoutMs).toBe(1234);
    expect(spec.output).toBe('full');
  });
});

describe('ScriptRunner · 默认档缺文件 ⇒ 明写 not_found（M-1 回归）', () => {
  it('bun run <不存在文件> ⇒ 预检产 not_found 结果（exit 2），不静默', () => {
    const runner = new ScriptRunner();
    const spec = scriptSpecFor({ path: 'definitely-missing-xyz-12345.ts' }, emptyConfig);
    const started = runner.kickoff('s1:definitely-missing-xyz-12345.ts', spec, DEFAULT_SCRIPT_CWD);
    expect(started).toBe(true);
    const results = runner.drain('s1:definitely-missing-xyz-12345.ts');
    expect(results.length).toBe(1);
    expect(results[0]?.stdout.startsWith('script not_found:')).toBe(true);
    expect(results[0]?.exit).toBe(2);
  });
});
