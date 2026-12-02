/**
 * 壳连接设置与凭据存储。
 *
 * 分平台口径（architect endorse a，brief 硬约束）：
 * - **Win**：safeStorage（DPAPI）加密持久，不依赖签名；
 * - **Linux**：safeStorage（libsecret/kwallet）加密持久；桌面环境无 secret service
 *   时 `isEncryptionAvailable()` 为 false ⇒ 降级 session-only（内存），连接页明示；
 * - **mac 未签名态**：session-only（内存，每次启动重输入），**禁明文落盘**。
 *   未来签名裁毕 additive 恢复持久（把 MAC_TOKEN_PERSISTENCE 改 true 即可，
 *   存储路径/加解密逻辑已在位）。
 *
 * 非敏感设置（gateway origin / 窗口 bounds / 选中 node）落 userData/settings.json；
 * 平台 token 单独走加密通道（credential.bin），两者不混一个文件。
 * 壳不另立桌面凭据体系：token 语义 = 平台 token（ADR-101 双 token），与 webui
 * bootstrap/session 单源同口径（webui 在页面内自管 sessionStorage，壳不碰）。
 *
 * @module @vessel-agent/desktop/main/settings-store
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { app, safeStorage } from 'electron';

/** mac 未签名态不持久凭据（brief 硬约束）；签名裁毕 additive 改 true 恢复。 */
const MAC_TOKEN_PERSISTENCE = false;

export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DesktopSettings {
  /** 已配置的平台 origin（checkGatewayUrl 归一后的值）；空串 = 尚未配置。 */
  gatewayUrl: string;
  /** 窗口位置/尺寸记忆（多显示器越界由 window.ts 回收）。 */
  windowBounds?: WindowBounds;
  /** 壳原生面（tray/通知）选中的 node_id；缺省取注册表第一个 up 节点。 */
  nodeId?: string;
}

const DEFAULT_SETTINGS: DesktopSettings = { gatewayUrl: '' };

function settingsPath(): string {
  return join(app.getPath('userData'), 'settings.json');
}

function credentialPath(): string {
  return join(app.getPath('userData'), 'credential.bin');
}

/** 读设置；损坏/缺失回落缺省（fail-loud 日志，不静默吞）。 */
export function loadSettings(): DesktopSettings {
  const path = settingsPath();
  if (!existsSync(path)) return { ...DEFAULT_SETTINGS };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<DesktopSettings>;
    return {
      gatewayUrl: typeof parsed.gatewayUrl === 'string' ? parsed.gatewayUrl : '',
      ...(parsed.windowBounds !== undefined ? { windowBounds: parsed.windowBounds } : {}),
      ...(typeof parsed.nodeId === 'string' ? { nodeId: parsed.nodeId } : {}),
    };
  } catch (error) {
    // benign: 设置文件损坏不阻断启动——回落缺省并留痕，用户重配即可。
    console.warn('[desktop] settings.json unreadable, falling back to defaults:', error);
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(patch: Partial<DesktopSettings>): DesktopSettings {
  const next = { ...loadSettings(), ...patch };
  mkdirSync(app.getPath('userData'), { recursive: true });
  writeFileSync(settingsPath(), `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return next;
}

/** 凭据持久化能力（连接页据此显示「未签名版不记住凭据」等明示文案）。 */
export function tokenPersistenceAvailable(): boolean {
  if (process.platform === 'darwin') return MAC_TOKEN_PERSISTENCE;
  return safeStorage.isEncryptionAvailable();
}

/** 平台 token 的 session-only 内存槽（mac 未签名 / Linux 无 secret service）。 */
let sessionToken: string | null = null;

/**
 * 读平台 token：持久态解密 credential.bin；session-only 态读内存。
 * 解密失败（换机/DPAPI 失效）⇒ 返回 null 并删坏文件，用户重输入（fail-loud 留痕）。
 */
export function loadToken(): string | null {
  if (!tokenPersistenceAvailable()) return sessionToken;
  const path = credentialPath();
  if (!existsSync(path)) return null;
  try {
    const decrypted = safeStorage.decryptString(readFileSync(path));
    return decrypted === '' ? null : decrypted;
  } catch (error) {
    console.warn('[desktop] credential decrypt failed, clearing stale credential:', error);
    // benign: 坏凭据文件删除是恢复动作，不是吞错——上面已留痕。
    try {
      rmSync(path);
    } catch {
      // benign: 删除失败不阻断（下次启动仍会走解密失败路径）。
    }
    return null;
  }
}

/**
 * 存平台 token。返回是否持久化（false = session-only，连接页明示每次启动重输入）。
 * 空串 = 清除（持久态删文件 + 内存槽清空）。
 */
export function saveToken(token: string): { persisted: boolean } {
  if (token === '') {
    sessionToken = null;
    if (existsSync(credentialPath())) {
      try {
        rmSync(credentialPath());
      } catch (error) {
        console.warn('[desktop] credential removal failed:', error);
      }
    }
    return { persisted: tokenPersistenceAvailable() };
  }
  if (!tokenPersistenceAvailable()) {
    sessionToken = token;
    return { persisted: false };
  }
  mkdirSync(app.getPath('userData'), { recursive: true });
  writeFileSync(credentialPath(), safeStorage.encryptString(token));
  sessionToken = null;
  return { persisted: true };
}
