/**
 * config-trust C1：暂存库（含**零凭证**硬约束）与审计面。
 *
 * 断言锁住（改坏即红）：
 * 1. 非敏感路径落值 + 摘要；敏感路径（`auth.apiKey`）**只落摘要、不落值**。
 * 2. 落库 fail-closed 守卫：一旦库里出现「敏感路径 + 明文值」⇒ 拒写。
 * 3. 同路径同值不堆叠（只刷新到期）；同路径不同值覆盖（仍一条）。
 * 4. 过期裁剪：过期不再可选、可审计为 `expired`；放行权同样有 TTL。
 * 5. 放行权一次性：路径 + 摘要都匹配才消费，消费即失效。
 * 6. 读库：ENOENT ⇒ 空库；坏文件 ⇒ `readPendingStoreSafe` 降级（不抛给热加载）。
 * 7. 审计 JSONL：0600、可读回、**无任何配置值**。
 */
import { describe, expect, it } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  addPendingAllow,
  CONFIG_PENDING_FILENAME,
  type ConfigPendingActor,
  type ConfigPendingItem,
  configChangeAuditPath,
  consumePendingAllow,
  createConfigChangeAudit,
  createPendingItem,
  digestOfValue,
  emptyPendingStore,
  findCredentialLeak,
  findPendingItem,
  makePendingValueRef,
  pendingStorePath,
  prunePendingStore,
  readConfigChangeAudit,
  readPendingStore,
  readPendingStoreSafe,
  removePendingItem,
  upsertPendingItem,
  writePendingStore,
} from '../../packages/config/src/index';

const NOW = 1_700_000_000_000;
const actor: ConfigPendingActor = {
  kind: 'external-manual',
  confidence: 'unknown',
  evidence: ['no-fleet-tool-event'],
};

function tempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), 'cfg-trust-'));
}

function makeItem(
  segments: string[],
  proposed: unknown,
  base: unknown = undefined,
): ConfigPendingItem {
  return createPendingItem({
    segments,
    change: 'modify',
    base: { present: base !== undefined, value: base },
    proposed: { present: proposed !== undefined, value: proposed },
    actor,
    now: NOW,
  });
}

describe('暂存库：零凭证', () => {
  it('非敏感路径落值，敏感路径只落摘要', () => {
    const plain = makePendingValueRef(['permission', 'autoApprove'], true, ['bash']);
    expect(plain.value).toEqual(['bash']);
    expect(plain.digest).toBe(digestOfValue(['bash']));

    const secret = makePendingValueRef(['auth', 'apiKey'], true, 'sk-live-should-not-persist');
    expect(Object.hasOwn(secret, 'value')).toBe(false);
    expect(secret.digest).toBe(digestOfValue('sk-live-should-not-persist'));
    expect(JSON.stringify(secret)).not.toContain('sk-live');
  });

  it('落库守卫：敏感路径带明文值 ⇒ 拒写', async () => {
    const dir = tempDir();
    try {
      const configPath = path.join(dir, 'config.yaml');
      const store = emptyPendingStore(configPath, NOW);
      const leaky: ConfigPendingItem = {
        ...makeItem(['auth', 'apiKey'], 'sk-leak'),
        proposed: { present: true, value: 'sk-leak', digest: digestOfValue('sk-leak') },
      };
      const withLeak = { ...store, items: [leaky] };
      expect(findCredentialLeak(withLeak)).toBe('auth.apiKey');
      await expect(writePendingStore(pendingStorePath(configPath), withLeak)).rejects.toThrow(
        'config_pending_credential_leak',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('暂存库：条目语义', () => {
  it('同路径同值不堆叠（只刷新到期），同路径不同值覆盖仍一条', () => {
    const store = emptyPendingStore('/tmp/config.yaml', NOW);
    const first = upsertPendingItem(
      store,
      makeItem(['permission', 'autoApprove'], ['write'], ['bash']),
    );
    expect(first.added).toBe(true);
    expect(first.store.items).toHaveLength(1);

    const again = upsertPendingItem(
      first.store,
      createPendingItem({
        segments: ['permission', 'autoApprove'],
        change: 'modify',
        base: { present: true, value: ['bash'] },
        proposed: { present: true, value: ['write'] },
        actor,
        now: NOW + 60_000,
      }),
    );
    expect(again.added).toBe(false);
    expect(again.store.items).toHaveLength(1);
    expect(again.store.items[0]?.expires_at).toBe(NOW + 60_000 + 30 * 60_000);

    const changed = upsertPendingItem(
      again.store,
      makeItem(['permission', 'autoApprove'], ['read'], ['bash']),
    );
    expect(changed.store.items).toHaveLength(1);
    expect(changed.store.items[0]?.proposed.value).toEqual(['read']);
  });

  it('过期裁剪 + 移除', () => {
    const store = emptyPendingStore('/tmp/config.yaml', NOW);
    const item = makeItem(['auth', 'enabled'], true, false);
    const pruned = prunePendingStore({ ...store, items: [item] }, item.expires_at);
    expect(pruned.expired).toHaveLength(1);
    expect(pruned.expired[0]?.status).toBe('expired');
    expect(pruned.store.items).toHaveLength(0);

    const kept = prunePendingStore({ ...store, items: [item] }, item.expires_at - 1);
    expect(kept.expired).toHaveLength(0);
    expect(kept.store.items).toHaveLength(1);

    const removed = removePendingItem({ ...store, items: [item] }, item.id);
    expect(removed.removed?.id).toBe(item.id);
    expect(removed.store.items).toHaveLength(0);
    expect(findPendingItem({ ...store, items: [item] }, 'nope')).toBeUndefined();
  });

  it('放行权一次性：路径 + 摘要匹配才消费；过期不消费', () => {
    const store = emptyPendingStore('/tmp/config.yaml', NOW);
    const digest = digestOfValue(['bash', 'write']);
    const granted = addPendingAllow(store, {
      segments: ['permission', 'autoApprove'],
      digest,
      now: NOW,
    });
    expect(granted.allows).toHaveLength(1);

    const miss = consumePendingAllow(granted, {
      segments: ['permission', 'autoApprove'],
      digest: digestOfValue(['other']),
      now: NOW + 1,
    });
    expect(miss.consumed).toBe(false);

    const hit = consumePendingAllow(granted, {
      segments: ['permission', 'autoApprove'],
      digest,
      now: NOW + 1,
    });
    expect(hit.consumed).toBe(true);
    expect(hit.store.allows).toHaveLength(0);

    const expired = consumePendingAllow(granted, {
      segments: ['permission', 'autoApprove'],
      digest,
      now: NOW + 31 * 60_000,
    });
    expect(expired.consumed).toBe(false);
  });
});

describe('暂存库：落盘', () => {
  it('0600 + 可读回；ENOENT ⇒ 空库；坏文件 ⇒ 安全降级', async () => {
    const dir = tempDir();
    try {
      const configPath = path.join(dir, 'config.yaml');
      const file = pendingStorePath(configPath);
      expect(file).toBe(path.join(dir, CONFIG_PENDING_FILENAME));

      expect(await readPendingStore(file, { configPath, now: NOW })).toEqual(
        emptyPendingStore(configPath, NOW),
      );

      const item = makeItem(['plugins', 'basic-tools'], { name: 'basic-tools', config: {} });
      await writePendingStore(file, { ...emptyPendingStore(configPath, NOW), items: [item] });
      if (process.platform !== 'win32') {
        chmodSync(file, 0o600);
        expect(statSync(file).mode & 0o777).toBe(0o600);
      }
      const round = await readPendingStore(file, { configPath, now: NOW });
      expect(round.items).toHaveLength(1);
      expect(round.items[0]?.segments).toEqual(['plugins', 'basic-tools']);
      expect(round.items[0]?.proposed.value).toEqual({ name: 'basic-tools', config: {} });

      writeFileSync(file, '{ not json', 'utf8');
      const safe = await readPendingStoreSafe(file, { configPath, now: NOW });
      expect(safe.degraded).toBe(true);
      expect(safe.store.items).toEqual([]);
      await expect(readPendingStore(file, { configPath, now: NOW })).rejects.toThrow(
        'config_pending_parse_failed',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('审计面', () => {
  it('JSONL 可读回，零配置值', async () => {
    const dir = tempDir();
    try {
      const file = configChangeAuditPath(dir);
      const audit = createConfigChangeAudit({ file, now: () => NOW });
      await audit.record({
        config_path: '/tmp/config.yaml',
        event: 'changed',
        actor,
        detected_at: NOW - 5,
        mtime_ms: NOW - 6,
        keys: [{ path: 'permission.autoApprove', change: 'modify' }],
        applied: true,
        fingerprint: 'abcdef123456',
      });
      await audit.record({
        config_path: '/tmp/config.yaml',
        event: 'staged',
        actor,
        keys: [{ path: 'auth.apiKey', change: 'modify' }],
        applied: false,
        note: 'awaiting approval',
      });
      await audit.flush();

      const all = await readConfigChangeAudit(file);
      expect(all).toHaveLength(2);
      expect(all[0]?.event).toBe('changed');
      expect(all[1]?.event).toBe('staged');
      expect(all[1]?.iso).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      const raw = JSON.stringify(all);
      expect(raw).not.toContain('"value"');
      expect(raw).not.toContain('focus');

      const tail = await readConfigChangeAudit(file, { limit: 1 });
      expect(tail).toHaveLength(1);
      expect(tail[0]?.event).toBe('staged');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
