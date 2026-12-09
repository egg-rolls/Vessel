/**
 * 回归测试：agents.update 动态改上级（q-agents-update-parent-id·main 裁·用户裁）。
 * ① owner 同步（parent=owner 单一语义）；② 防环（parent 不能是自己/后代）；
 * ③ team-scoped 新 parent 须同 team；④ 显式 parent_id 优先于角色转换派生值。
 * 防环核心逻辑提为纯函数 parentChainHasCycle（与 memberDepths 同口径）⇒ 可单测；
 * 集成面（owner 同步/schema/team-scoped/优先级）用源码锁。行为级归 canary 窗。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parentChainHasCycle } from '../../packages/agent/src/registry';

const serviceSource = readFileSync(
  join(import.meta.dir, '../../packages/agent/src/service.ts'),
  'utf8',
);
const wireSource = readFileSync(
  join(import.meta.dir, '../../packages/serve/src/gateway/methods/agents.ts'),
  'utf8',
);
const adapterSource = readFileSync(
  join(import.meta.dir, '../../src/agent/agent-control.ts'),
  'utf8',
);
const lifecycleTypes = readFileSync(
  join(import.meta.dir, '../../packages/agent/src/types/lifecycle.ts'),
  'utf8',
);

/** 用合成 parent 链构造 getParent 解析器。 */
function chainOf(map: Record<string, string | undefined>): (id: string) => string | undefined {
  return (id) => map[id];
}

describe('parentChainHasCycle · 防环纯函数', () => {
  it('自环：newParent === target ⇒ true', () => {
    expect(parentChainHasCycle(chainOf({ a: undefined }), 'a', 'a')).toBe(true);
  });
  it('直接后代：target=a 是 newParent=b 的父 ⇒ b 设为 a 的 parent 成环 ⇒ true', () => {
    // 链：b.parent=a（a 是 b 的父）。把 a.parent 设成 b ⇒ a→b→a 环。
    expect(parentChainHasCycle(chainOf({ a: undefined, b: 'a' }), 'a', 'b')).toBe(true);
  });
  it('深后代：a→b→c→d，把 a.parent 设成 d ⇒ true', () => {
    const chain = chainOf({ a: undefined, b: 'a', c: 'b', d: 'c' });
    expect(parentChainHasCycle(chain, 'a', 'd')).toBe(true);
  });
  it('合法：把 c.parent 设成 a（a 是 c 的祖先，非后代）⇒ false', () => {
    const chain = chainOf({ a: undefined, b: 'a', c: 'b', d: 'c' });
    expect(parentChainHasCycle(chain, 'c', 'a')).toBe(false);
  });
  it('合法：兄弟节点互设（b.parent=c，c 不是 b 的后代）⇒ false', () => {
    const chain = chainOf({ a: undefined, b: 'a', c: 'a' });
    expect(parentChainHasCycle(chain, 'b', 'c')).toBe(false);
  });
  it('合法：newParent 是根（无 parent）且非 target ⇒ false', () => {
    expect(parentChainHasCycle(chainOf({ a: 'root', root: undefined }), 'a', 'root')).toBe(false);
  });
  it('孤儿防御：newParent 的链指向缺失 id ⇒ 链尾停止 ⇒ false（不死循环）', () => {
    expect(parentChainHasCycle(chainOf({ a: undefined, b: 'ghost' }), 'a', 'b')).toBe(false);
  });
  it('存量环防御：链上已有环（x→y→x）且不含 target ⇒ seen 集止环 ⇒ false', () => {
    const chain = chainOf({ a: undefined, x: 'y', y: 'x' });
    expect(parentChainHasCycle(chain, 'a', 'x')).toBe(false);
  });
  it('存量环含 target：x→y→x，target=x，newParent=y ⇒ 上溯命中 x ⇒ true', () => {
    const chain = chainOf({ x: 'y', y: 'x' });
    expect(parentChainHasCycle(chain, 'x', 'y')).toBe(true);
  });
});

describe('集成源码锁 · owner 同步＋防环＋team-scoped＋优先级', () => {
  it('service：parent_id 变更时 owner 同步为同一值（单一语义）', () => {
    expect(serviceSource.includes('target.parentId = newParentId;')).toBe(true);
    expect(serviceSource.includes('target.owner = newParentId;')).toBe(true);
    expect(serviceSource.includes("changed.push('parent_id');")).toBe(true);
    expect(serviceSource.includes("changed.push('owner');")).toBe(true);
  });
  it('service：写前过 assertParentAssignable（存在性＋防环），且用纯函数 parentChainHasCycle', () => {
    expect(serviceSource.includes('this.assertParentAssignable(target, newParentId);')).toBe(true);
    expect(serviceSource.includes('parentChainHasCycle(')).toBe(true);
    expect(serviceSource.includes('parent_not_found:')).toBe(true);
    expect(serviceSource.includes('cannot be a descendant of the agent (cycle)')).toBe(true);
    expect(serviceSource.includes('parent_id cannot be the agent itself')).toBe(true);
  });
  it('service：显式 parent_id 优先于角色转换派生 owner/parentId（转换块守卫）', () => {
    // 转换块内 owner/parentId 赋值被 newParentId === undefined 守卫包裹。
    const guardIdx = serviceSource.indexOf('if (newParentId === undefined) {');
    const convOwnerIdx = serviceSource.indexOf('target.owner = conversion.owner;');
    expect(guardIdx).toBeGreaterThan(-1);
    expect(convOwnerIdx).toBeGreaterThan(-1);
    expect(guardIdx).toBeLessThan(convOwnerIdx);
  });
  it('service：parentId 纳入「至少一个字段」校验', () => {
    expect(serviceSource.includes('newParentId === undefined &&')).toBe(true);
    expect(serviceSource.includes("readUpdateString(record, 'parentId')")).toBe(true);
  });
  it('wire：params_schema 含 parent_id；handler 读取并透传', () => {
    expect(wireSource.includes("parent_id: { type: 'string', minLength: 1 }")).toBe(true);
    expect(wireSource.includes("optionalEntryString(entry, 'parent_id', 'agents.update')")).toBe(
      true,
    );
    expect(wireSource.includes('...(parentId !== undefined ? { parent_id: parentId } : {})')).toBe(
      true,
    );
  });
  it('wire：team-scoped 令牌新 parent 须同 team（越权拒）', () => {
    expect(wireSource.includes('team-scoped token cannot set parent outside its team scope')).toBe(
      true,
    );
    expect(wireSource.includes('const newParent = await control.get(parentId);')).toBe(true);
  });
  it('adapter：parent_id → parentId 映射进 service.update', () => {
    expect(
      adapterSource.includes(
        '...(input.parent_id !== undefined ? { parentId: input.parent_id } : {})',
      ),
    ).toBe(true);
  });
  it('types：AgentUpdateField 含 parent_id/owner；AgentUpdateInput 含 parentId', () => {
    expect(lifecycleTypes.includes("| 'parent_id'")).toBe(true);
    expect(lifecycleTypes.includes("| 'owner';")).toBe(true);
    expect(lifecycleTypes.includes('parentId?: string;')).toBe(true);
  });
});
