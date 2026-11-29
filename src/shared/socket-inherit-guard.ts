/**
 * R-5 监听 socket 句柄防继承 —— 兼容 shim（q-spawn-hardening）。
 *
 * 本体已下沉 packages/core/src/socket-inherit-guard.ts（packages/serve 的
 * node/platform 主监听接线需要向下可达；serve 不能反向依赖 src/shared）。
 * 本文件保留原路径 re-export，既有调用点（hub / engine 池 / agent-owner /
 * doctor / nodes 探针）零改动。新代码请直接 import
 * `@vessel-agent/core/socket-inherit-guard`。
 *
 * @module vessel/socket-inherit-guard
 */

export { guardListenerInheritance } from '@vessel-agent/core/socket-inherit-guard';
