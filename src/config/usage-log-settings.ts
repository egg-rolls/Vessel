/**
 * run 级 usage JSONL 配置（q-gateway-run-level-usage-log）
 *
 * 配置段：`usageLog`（YAML `usage_log`）——**缺省启用**、保留 14 天、单文件 64MB、
 * compaction 行启用。缺省值单源在这里（与 `empty-response-settings` 同风格：段可整体缺省）。
 *
 * compaction 行另有**热旁路** `VESSEL_USAGE_LOG_COMPACTION=0|false|off`（写入器每行热读，
 * 零重启止血；见 `src/observability/usage-log.ts`）。
 *
 * @module vessel/usage-log-settings
 */

import type { VesselConfig } from '../../packages/config/src/index';
import {
  USAGE_LOG_DEFAULT_MAX_FILE_BYTES,
  USAGE_LOG_DEFAULT_RETENTION_DAYS,
  type UsageLogConfigLike,
} from '../observability/usage-log';

/** 配置 → 写入器配置面；段缺省时给出**全部缺省值**（不是 undefined）。 */
export function usageLogConfigOf(config: VesselConfig): UsageLogConfigLike {
  const section = config.usageLog;
  if (section === undefined) {
    return {
      enabled: true,
      retentionDays: USAGE_LOG_DEFAULT_RETENTION_DAYS,
      maxFileBytes: USAGE_LOG_DEFAULT_MAX_FILE_BYTES,
      compaction: { enabled: true },
    };
  }
  return {
    enabled: section.enabled !== false,
    retentionDays: section.retentionDays ?? USAGE_LOG_DEFAULT_RETENTION_DAYS,
    maxFileBytes: section.maxFileBytes ?? USAGE_LOG_DEFAULT_MAX_FILE_BYTES,
    compaction: { enabled: section.compaction?.enabled !== false },
  };
}
