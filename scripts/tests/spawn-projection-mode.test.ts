/**
 * 回归测试：spawn 时声明投射模式（灰度A 前置·main 裁 a·additive 可选参数）。
 * 改坏即红：删掉 mapDerived 的 projection_mode 映射 ⇒ 第一组红；
 * 删掉 agents.create schema 的 projection_mode ⇒ 第二组红。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mapDerived } from '../../packages/agent/src/tool';

describe('hire 字段映射 · projection_mode → projection', () => {
  it('显式 passthrough 透传为 projection', () => {
    const input = mapDerived({ projection_mode: 'passthrough' }, {});
    expect(input.projection).toBe('passthrough');
  });
  it('缺省不写 projection（旧行为不变）', () => {
    const input = mapDerived({ name: 'x' }, {});
    expect('projection' in input).toBe(false);
  });
  it('非法值不在映射阶段抛错（由 service 逐条拒绝）', () => {
    const input = mapDerived({ projection_mode: 'externalize' }, {});
    expect(input.projection).toBe('externalize');
  });
});

describe('agents.create schema · projection_mode 在位', () => {
  it('item properties 含 projection_mode', () => {
    const catalog = JSON.parse(
      readFileSync(join(import.meta.dir, '../../docs/architecture/rpc-catalog.json'), 'utf8'),
    ) as {
      methods: Array<{
        name: string;
        params_schema?: {
          properties?: Record<string, { items?: { properties?: Record<string, unknown> } }>;
        };
      }>;
    };
    const method = catalog.methods.find((m) => m.name === 'agents.create');
    const items = method?.params_schema?.properties?.agents?.items?.properties ?? {};
    expect('projection_mode' in items).toBe(true);
  });
});
