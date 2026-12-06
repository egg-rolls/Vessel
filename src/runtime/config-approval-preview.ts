/**
 * capability-approval M2：审批展示预览（设计 §3 硬要求）。
 *
 * 审批卡必须让人类看到**精确 key＋value＋diff**（现值→新值，结构 diff），
 * 仅 secret 值 redact（[REDACTED]＋长度/哈希，不显示明文）。本模块在桥 guardrail
 * 阶段（permission 判定之前）经本地 RPC `config.get`（已脱敏视图）读现值，
 * 派生预览对象注入最终 args（`approval_preview`）——permission 请求事件的 input
 * 随之携带，Web 审批卡原样展示（serializeInput 全量 JSON，无需前端改动）。
 *
 * 诚实边界：预览是展示增强，不是放行判据——服务端二次校验（A 档硬拒 / B 档
 * justification / 发起者 / 备份 fail-closed / 复核）不依赖预览在场。读现值失败 ⇒
 * 预览缺省（卡仍显示精确 key+value 原始 args，不是脱敏摘要）。
 *
 * @module vessel/config-approval-preview
 */

import {
  classifyConfigKey,
  configValueDiff,
  readConfigValueByPath,
  redactApprovalValue,
} from '../../packages/config/src/index';
import type { VesselRpcPort } from './vessel-meta';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 从 vessel args 提取 config 写目标（set_config / rpc config.set / rpc plugins.config.set）。 */
export function configWriteTargetOf(
  args: Record<string, unknown>,
): { key: string; value: unknown; method: string } | undefined {
  const op = args.op;
  if (op === 'set_config') {
    if (typeof args.key !== 'string' || args.key === '' || args.value === undefined)
      return undefined;
    return { key: args.key, value: args.value, method: 'config.set' };
  }
  if (op === 'rpc' && isRecord(args.params)) {
    const params = args.params;
    if (args.method === 'config.set') {
      if (typeof params.key !== 'string' || params.key === '' || params.value === undefined) {
        return undefined;
      }
      return { key: params.key, value: params.value, method: 'config.set' };
    }
    if (args.method === 'plugins.config.set') {
      if (
        typeof params.plugin !== 'string' ||
        typeof params.key !== 'string' ||
        params.value === undefined
      ) {
        return undefined;
      }
      return {
        key: `plugins.${params.plugin}.config.${params.key}`,
        value: params.value,
        method: 'plugins.config.set',
      };
    }
  }
  return undefined;
}

/**
 * 构造审批预览（精确 key+value+diff；secret 值 redact＋长度/哈希）。
 * 读现值失败 / 控制面不可用 ⇒ undefined（展示降级，放行判据不受影响）。
 */
export async function buildConfigApprovalPreview(
  rpc: VesselRpcPort | undefined,
  args: Record<string, unknown>,
): Promise<Record<string, unknown> | undefined> {
  const target = configWriteTargetOf(args);
  if (target === undefined || rpc === undefined) return undefined;
  const { key, value, method } = target;
  const classification = classifyConfigKey(key);
  let current: unknown;
  let currentExisted = false;
  try {
    const response = await rpc.dispatch({
      v: 1,
      id: `preview-${Date.now()}`,
      method: 'config.get',
    });
    if (response.ok && isRecord(response.result) && isRecord(response.result.config)) {
      const read = readConfigValueByPath(response.result.config, key);
      current = read.value;
      currentExisted = read.existed;
    }
  } catch {
    // 展示降级：现值不可读 ⇒ 预览仍给 next＋分类（不是脱敏摘要）。
  }
  const redactedCurrent = redactApprovalValue(key, current);
  const redactedNext = redactApprovalValue(key, value);
  return {
    key,
    method,
    current: redactedCurrent,
    current_existed: currentExisted,
    next: redactedNext,
    diff: configValueDiff(redactedCurrent, redactedNext),
    tier: classification.tier,
    // §4 一次性语义：默认 one-shot，remember 默认关（M3 才引入显式 remember）。
    one_shot: true,
    remember: false,
    ...(method === 'plugins.config.set'
      ? {
          warning:
            'If the value is outside the declared domain, plugin behavior is undefined (值域外 ⇒ 插件行为未定义).',
        }
      : {}),
    ...(classification.tier === 'B'
      ? {
          note: 'B-tier: human one-shot approval required; justification { why, alternatives } must accompany the request.',
        }
      : {}),
  };
}
