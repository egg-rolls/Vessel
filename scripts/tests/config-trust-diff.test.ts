/**
 * config-trust C1（纯函数）：键路径 diff / 遮蔽 / 暂存分级。
 *
 * 断言锁住（改坏即红）：
 * 1. diff 到叶子：标量、嵌套对象、数组叶子（`permission.autoApprove` 整体一条）。
 * 2. `plugins` 按 name 寻址：entry 级增删一条，config 内叶子逐键。
 * 3. `revertPathsInConfig` 把指定路径换回 base 值（base 无 ⇒ 删除），且不改入参。
 * 4. 被删的 plugins entry 回退时**按原下标插回**（插件顺序有语义）。
 * 5. 暂存集合：`permission.*` / `auth.*` / `plugins.<name>.config(…)` / `plugins.<name>` 增删；
 *    **不含** `plugins.<name>.enabled`。
 */
import { describe, expect, it } from 'bun:test';
import {
  canonicalJson,
  diffConfigKeyPaths,
  digestOfValue,
  getConfigValueAtPath,
  isStagedKeyPath,
  revertPathsInConfig,
} from '../../packages/config/src/index';

function paths(before: unknown, after: unknown): string[] {
  return diffConfigKeyPaths(before, after).map((entry) => `${entry.change}:${entry.path}`);
}

describe('diffConfigKeyPaths', () => {
  it('无变化 ⇒ 空', () => {
    expect(diffConfigKeyPaths({ a: 1 }, { a: 1 })).toEqual([]);
  });

  it('标量/嵌套对象/新增/删除/类型变化', () => {
    expect(paths({ ui: { language: 'en' } }, { ui: { language: 'zh' } })).toEqual([
      'modify:ui.language',
    ]);
    expect(paths({}, { ui: { language: 'zh' } })).toEqual(['add:ui.language']);
    expect(paths({ ui: { language: 'zh' } }, {})).toEqual(['remove:ui.language']);
    expect(paths({ x: 1 }, { x: { y: 1 } })).toEqual(['modify:x']);
    expect(paths({ auth: {} }, { auth: { backend: { kind: 'x' } } })).toEqual([
      'add:auth.backend.kind',
    ]);
  });

  it('原始值数组当叶子（permission.autoApprove 一条）', () => {
    expect(
      paths(
        { permission: { autoApprove: ['bash'] } },
        { permission: { autoApprove: ['bash', 'write'] } },
      ),
    ).toEqual(['modify:permission.autoApprove']);
  });

  it('plugins 按 name 寻址（entry 增删一条，config 内逐键）', () => {
    expect(paths({ plugins: [] }, { plugins: [{ name: 'p', config: {} }] })).toEqual([
      'add:plugins.p',
    ]);
    expect(paths({ plugins: [{ name: 'p', config: { a: 1 } }] }, { plugins: [] })).toEqual([
      'remove:plugins.p',
    ]);
    expect(
      paths(
        { plugins: [{ name: 'p', config: { a: 1, keep: 2 }, enabled: true }] },
        { plugins: [{ name: 'p', config: { a: 2, keep: 2 }, enabled: true }] },
      ),
    ).toEqual(['modify:plugins.p.config.a']);
    expect(
      paths(
        { plugins: [{ name: 'p', config: {}, enabled: true }] },
        { plugins: [{ name: 'p', config: {}, enabled: false }] },
      ),
    ).toEqual(['modify:plugins.p.enabled']);
  });

  it('segments 可反解（段内含点也不歧义）', () => {
    const [entry] = diffConfigKeyPaths({}, { 'weird.key': { inner: 1 } });
    expect(entry?.segments).toEqual(['weird.key', 'inner']);
    expect(entry?.path).toBe('weird.key.inner');
  });
});

describe('revertPathsInConfig', () => {
  it('权限面叶子换回旧值，且不改入参', () => {
    const next = { permission: { autoApprove: ['bash', 'write'] }, ui: { language: 'zh' } };
    const base = { permission: { autoApprove: ['bash'] }, ui: { language: 'en' } };
    const masked = revertPathsInConfig(next, base, [['permission', 'autoApprove']]);
    expect(masked.permission.autoApprove).toEqual(['bash']);
    expect(masked.ui.language).toBe('zh');
    expect(next.permission.autoApprove).toEqual(['bash', 'write']);
  });

  it('base 不存在 ⇒ 删除（entry 新增被遮蔽）', () => {
    const next = {
      plugins: [
        { name: 'p', config: { a: 1 } },
        { name: 'q', config: {} },
      ],
    };
    const base = { plugins: [{ name: 'p', config: {} }] };
    const masked = revertPathsInConfig(next, base, [['plugins', 'q']]);
    expect(masked.plugins.map((entry) => entry.name)).toEqual(['p']);
  });

  it('被删 entry 按原下标插回（插件顺序有语义）', () => {
    const base = {
      plugins: [
        { name: 'a', config: {} },
        { name: 'b', config: { x: 1 } },
        { name: 'c', config: {} },
      ],
    };
    const next = {
      plugins: [
        { name: 'a', config: {} },
        { name: 'c', config: {} },
      ],
    };
    const masked = revertPathsInConfig(next, base, [['plugins', 'b']]);
    expect(masked.plugins.map((entry) => entry.name)).toEqual(['a', 'b', 'c']);
    expect(masked.plugins[1]?.config).toEqual({ x: 1 });
  });

  it('整块 block 被删 ⇒ 回退整块；整块新增 ⇒ 删除整块', () => {
    const masked = revertPathsInConfig<Record<string, unknown>>(
      {},
      { permission: { autoApprove: ['bash'] } },
      [['permission']],
    );
    expect(masked.permission).toEqual({ autoApprove: ['bash'] });

    const removed = revertPathsInConfig<Record<string, unknown>>(
      { permission: { autoApprove: ['write'] } },
      {},
      [['permission']],
    );
    expect(removed.permission).toBeUndefined();
  });
});

describe('getConfigValueAtPath / canonicalJson', () => {
  it('按 name 读 plugins entry 内的叶子', () => {
    const root = { plugins: [{ name: 'p', config: { deep: { v: 7 } } }] };
    expect(getConfigValueAtPath(root, ['plugins', 'p', 'config', 'deep', 'v'])).toEqual({
      value: 7,
      existed: true,
    });
    expect(getConfigValueAtPath(root, ['plugins', 'zzz'])).toEqual({
      value: undefined,
      existed: false,
    });
  });

  it('规范化 JSON：键序无关、undefined 丢弃、摘要稳定', () => {
    expect(canonicalJson({ b: 1, a: [2, undefined, { d: 3, c: 4 }] })).toBe(
      canonicalJson({ a: [2, null, { c: 4, d: 3 }], b: 1 }),
    );
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
    expect(digestOfValue({ a: 1 })).toBe(digestOfValue({ a: 1 }));
    expect(digestOfValue({ a: 1 })).not.toBe(digestOfValue({ a: 2 }));
  });
});

describe('isStagedKeyPath（暂存集合 · PM 2026-12-11 裁定）', () => {
  it.each([
    [['permission'], true],
    [['permission', 'autoApprove'], true],
    [['auth'], true],
    [['auth', 'enabled'], true],
    [['plugins'], true],
    [['plugins', 'basic-tools'], true],
    [['plugins', 'basic-tools', 'config'], true],
    [['plugins', 'basic-tools', 'config', 'apiKey'], true],
    [['plugins', 'basic-tools', 'enabled'], false],
    [['ui', 'language'], false],
    [['mcpServers', 'fs', 'config'], false],
    [['permission2', 'x'], false],
    [[], false],
  ])('%j ⇒ %s', (segments, expected) => {
    expect(isStagedKeyPath(segments as string[])).toBe(expected);
  });
});
