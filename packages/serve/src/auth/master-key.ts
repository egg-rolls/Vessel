/**
 * 0.57 master key（部署者紧急登录凭据）· 记录形状 / 校验 / 读盘。
 *
 * A1：只落 scrypt 密文，明文永不落盘；算法用 node:crypto 内置 scrypt（零新依赖），
 * 串格式与口令兜底路径同源（`scrypt$N=…,r=…,p=…$salt$hash`，复用 password.ts）。
 *
 * 写入方**只有 CLI**（`vessel auth master-key set|rotate|revoke|reset`），服务端从不写这个
 * 文件 ⇒ 服务端按需读盘（~200B）：set / rotate / revoke 不重启即生效；rotate / revoke 靠
 * `credentialId` 变化即时作废该代签发的全部 session。
 *
 * 读不到 / 损坏一律按「未配置」fail-closed：登录返 `master_key_disabled`，旧代 session
 * 一并失效；运维用 `vessel auth master-key reset` 恢复。
 *
 * @module @vessel-agent/serve/auth/master-key
 */

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { scryptHash, scryptVerify } from './password.js';

/** 落盘形状（version 1）。 */
export interface StoredMasterKey {
  version: 1;
  algorithm: 'scrypt';
  /** scrypt 串（含参数 + salt + 派生值）；非明文。 */
  value: string;
  /** 凭据代际 id：rotate / revoke 换新即作废该 id 签发的全部 session。 */
  credentialId: string;
  createdAt: number;
}

/** `<dataDir>/auth/` 下的文件名（单一真相源在 `@vessel-agent/config`）。 */
export { MASTER_KEY_FILE } from '@vessel-agent/config';

/** 新 key 的随机字节数（256-bit）。 */
const KEY_BYTES = 32;

/** 生成一把新 master key（明文只回显一次给运维，不落盘）。 */
export function generateMasterKey(): string {
  return randomBytes(KEY_BYTES).toString('base64url');
}

/** 规范化：去首尾空白；其余大小写敏感精确匹配（base64url 串本身无空白）。 */
export function normalizeMasterKey(input: unknown): string {
  return typeof input === 'string' ? input.trim() : '';
}

/** 生成落盘记录（scrypt 密文 + 新 credentialId）。 */
export async function hashMasterKey(key: string, now = Date.now()): Promise<StoredMasterKey> {
  return {
    version: 1,
    algorithm: 'scrypt',
    value: await scryptHash(normalizeMasterKey(key)),
    credentialId: randomBytes(16).toString('base64url'),
    createdAt: now,
  };
}

/** 恒定时间校验；空串 / 串损坏一律 false（不抛给请求线程）。 */
export async function verifyMasterKey(
  candidate: unknown,
  record: StoredMasterKey,
): Promise<boolean> {
  const normalized = normalizeMasterKey(candidate);
  if (normalized === '') return false;
  return scryptVerify(normalized, record.value);
}

/** 形状守卫：读盘结果不可信，逐字段核（版本 / 算法 / 串前缀 / 代际 id）。 */
export function isStoredMasterKey(value: unknown): value is StoredMasterKey {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<StoredMasterKey>;
  return (
    candidate.version === 1 &&
    candidate.algorithm === 'scrypt' &&
    typeof candidate.value === 'string' &&
    candidate.value.startsWith('scrypt$') &&
    typeof candidate.credentialId === 'string' &&
    candidate.credentialId !== '' &&
    typeof candidate.createdAt === 'number'
  );
}

/**
 * 读盘（每次调用都真读，服务端不缓存）。
 *
 * 缺文件 / 缺路径 = 未配置（null，不告警）；其它读错误或损坏 = null + `onProblem`
 * 告警（fail-closed：master key 不可用 + 旧代 session 失效）。
 */
export function readMasterKeyRecord(
  file: string | undefined,
  onProblem?: (reason: string) => void,
): StoredMasterKey | null {
  if (typeof file !== 'string' || file === '') return null;
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR')
      onProblem?.(`master key read failed: ${code ?? 'unknown'}`);
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    onProblem?.('master key file is not valid JSON');
    return null;
  }
  if (!isStoredMasterKey(parsed)) {
    onProblem?.('master key file has an unexpected shape');
    return null;
  }
  return parsed;
}

/** 落盘序列化（CLI 唯一写方用；服务端读盘靠 `isStoredMasterKey` 兜形状）。 */
export function serializeMasterKey(record: StoredMasterKey): string {
  return `${JSON.stringify(record, null, 2)}\n`;
}
