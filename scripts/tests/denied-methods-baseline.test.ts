/**
 * 回归测试：`DENIED_RPC_METHODS` 内容基线（**排序 diff 为空**）。
 *
 * 背景：代理面新方向＝「只保留 DENIED 表，其余放行给已认证调用方」⇒ **这张表就是安全边界**，
 * 任何增删/改名都是协议面变更，必须显式（main 裁）。本测试把**当前基线**冻结为字面清单：
 * 若有人不小心增删条目，排序 diff 非空 ⇒ 必红；有意变更时同步改本清单即为「显式变更」。
 *
 * 说明：`DENIED_RPC_METHODS` 在 main 尚未导出（导出随 metrics 批），故这里**解析源码文本**取条目，
 * 避免为了测试而先改产品导出面。
 */

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const BASELINE = [
  'drain.abort',
  'engine.restart',
  'engine.start',
  'engine.status',
  'engine.stop',
  'gateway.install-service',
  'gateway.install.service',
  'gateway.reload',
  'gateway.restart',
  'gateway.shutdown',
  'node.restart',
  'node.restart.self',
  'node.shutdown',
  'node.update',
  'trace.prune',
];

function readDeniedEntries(): string[] {
  const file = join(import.meta.dir, '../../packages/serve/src/platform/proxy-config.ts');
  const source = readFileSync(file, 'utf8');
  const start = source.indexOf('DENIED_RPC_METHODS');
  const end = source.indexOf(']);', start);
  const block = source.slice(start, end);
  const entries = [...block.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
  // 去掉集合名本身可能被匹配的情况（当前不会，但防御）。
  return entries.filter((entry) => entry.includes('.')).sort();
}

describe('DENIED_RPC_METHODS 基线', () => {
  it('条目集合与冻结基线排序 diff 为空（增删/改名 ⇒ 红）', () => {
    const actual = readDeniedEntries();
    expect(actual).toEqual([...BASELINE].sort());
  });

  it('不含 metrics.reset（该条目的加入属独立协议面变更·须先过闸2）', () => {
    expect(readDeniedEntries()).not.toContain('metrics.reset');
  });
});
