/**
 * basic-tools 调用期边界注入 + 边界序列化（W1-3 纯移动自 index.ts，零行为变更；
 * tools-engine P2，契约 §5 / §3）。
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { runWithToolOutputScope } from '@vessel-agent/core';
import type { PathBoundary } from './path-boundary.js';

// ── 调用期边界注入 + 边界序列化（tools-engine P2，契约 §5 / §3） ──
//
// worker 执行**同一份** handler 源码，但 boundary 来自信封（host 权威），不是安装期闭包：
// engine 入口逐调用包一层 `runWithBasicToolsCallScope`。host in-process 路径没有 scope
// → 回退安装期闭包，行为逐字不变。**不加 ToolContext 字段**（core 仅增 S11 输出作用域机制，
// 见个人侧 CONTRACT-engine-pool.md；boundary 注入本身仍零 core 改动）。
// cwd 不走 scope：信封 cwd 进 ctx.cwd，worker 侧 config 为空 ⇒ resolveCallCwd 自然落到它。

/**
 * 调用期注入 scope：boundary 单权威 host（worker 不持久化 / 不自决）。
 * engine 池 S12 增可选 dirs：host 装配权威的落盘根 / 数据目录，逐调用注入；
 * 缺省（child 模式 / host in-process）不带 → env fallback 逐字不变（零回归）。
 */
export interface BasicToolsCallScope {
  boundary: PathBoundary;
  toolOutputDir?: string;
  dataDir?: string;
}

export const callScopeStorage = new AsyncLocalStorage<BasicToolsCallScope>();

/**
 * 以给定边界 scope 包裹一次工具调用（worker 入口用；host in-process 路径不调用）。
 * scope 带 dirs 时复合 core 输出作用域（S11）：writeToolOutput / asyncLogDir 经
 * toolOutputRoot() 自动作用域化；不带 dirs 走现态逐字。
 */
export function runWithBasicToolsCallScope<T>(scope: BasicToolsCallScope, fn: () => T): T {
  if (scope.toolOutputDir !== undefined || scope.dataDir !== undefined) {
    return callScopeStorage.run(scope, () =>
      runWithToolOutputScope({ toolOutputDir: scope.toolOutputDir, dataDir: scope.dataDir }, fn),
    );
  }
  return callScopeStorage.run(scope, fn);
}

/** handler 取边界：调用期注入优先；无 scope 回退安装期闭包（host 路径一字不改）。 */
export function activeBoundary(installed: PathBoundary): PathBoundary {
  return callScopeStorage.getStore()?.boundary ?? installed;
}

/** 边界序列化形状（wire JSON）：RegExp 不可直传，存 source + flags，worker 重建。 */
export interface SerializedBoundary {
  allowedRoots: string[];
  denyRoots: string[];
  commandPatterns: { entry: string; source: string; flags: string }[];
  /** 批③（main 裁 g）：写类越根保护四字段随信封过 worker；缺省＝旧 host（零回归）。 */
  writeConfine?: 'off' | 'ask' | 'deny';
  protectedRoots?: string[];
  ownWorkspace?: string;
  enumerationFailed?: boolean;
}

/** 序列化边界（host 转发工厂用）。单实现 —— 禁复制第二套（契约 §8）。 */
export function serializeBoundary(boundary: PathBoundary): SerializedBoundary {
  return {
    allowedRoots: [...boundary.allowedRoots],
    denyRoots: [...boundary.denyRoots],
    commandPatterns: boundary.commandPatterns.map(({ entry, pattern }) => ({
      entry,
      source: pattern.source,
      flags: pattern.flags,
    })),
    writeConfine: boundary.writeConfine,
    protectedRoots: [...boundary.protectedRoots],
    ...(boundary.ownWorkspace !== undefined ? { ownWorkspace: boundary.ownWorkspace } : {}),
    enumerationFailed: boundary.enumerationFailed,
  };
}

/** 从序列化形状重建边界（worker 用）：`new RegExp(source, flags)` 逐条重建。 */
export function deserializeBoundary(serialized: SerializedBoundary): PathBoundary {
  // 批③（main 裁 g）：新字段形状非法 ⇒ 抛错（worker 侧折 `boundary malformed`，fail-closed）。
  const writeConfine = serialized.writeConfine ?? 'off';
  if (writeConfine !== 'off' && writeConfine !== 'ask' && writeConfine !== 'deny') {
    throw new Error('boundary malformed: writeConfine');
  }
  const protectedRoots = serialized.protectedRoots ?? [];
  if (!Array.isArray(protectedRoots) || protectedRoots.some((root) => typeof root !== 'string')) {
    throw new Error('boundary malformed: protectedRoots');
  }
  const ownWorkspace = serialized.ownWorkspace;
  if (ownWorkspace !== undefined && typeof ownWorkspace !== 'string') {
    throw new Error('boundary malformed: ownWorkspace');
  }
  const enumerationFailed = serialized.enumerationFailed ?? false;
  if (typeof enumerationFailed !== 'boolean') {
    throw new Error('boundary malformed: enumerationFailed');
  }
  return {
    allowedRoots: [...serialized.allowedRoots],
    denyRoots: [...serialized.denyRoots],
    commandPatterns: serialized.commandPatterns.map(({ entry, source, flags }) => ({
      entry,
      pattern: new RegExp(source, flags),
    })),
    writeConfine,
    protectedRoots: [...protectedRoots],
    ...(ownWorkspace !== undefined ? { ownWorkspace } : {}),
    enumerationFailed,
  };
}
