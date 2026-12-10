/**
 * M3（q-child-exit-detection-latency）：Win32 **真退出时刻**捕获（bun:ffi·win32 only）。
 *
 * 缺陷（architect 闸2 §9.1=A 已批）：`availability.noteFailure` 的 `last_failure.at`
 * 原为「检测时刻」（`Date.now()`），而事件 `at` 也是检测时刻 ⇒ `died_at ≡ observed_at`
 * 恒等别名、零独立信息（负控②语义违例）。本模块提供**内核记录的终止时刻**来源。
 *
 * 机制（勘察报告 §1.7 已实测）：进程存活时 `OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION)`
 * 开句柄并**持有**；`proc.exited` resolve 后 `GetProcessTimes` 读 `ExitTime`（FILETIME），
 * 换算 unix ms 后 `CloseHandle`。**句柄必须 spawn 时（存活）打开**——已死 pid 的
 * `OpenProcess` 返回 null（实测）。
 *
 * 边界（一律不抛、走 null）：非 win32 / dlopen 失败 / OpenProcess 失败 / GetProcessTimes
 * 失败 / ExitTime=0（未退出）⇒ `null` ⇒ 下游 `died_at` 落字符串 `"unknown"`。
 *
 * @module plugin-host/win-exit-time
 */

import { dlopen, FFIType, ptr } from 'bun:ffi';

/** PROCESS_QUERY_LIMITED_INFORMATION（winnt.h）：读退出时刻的最小权限。 */
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
/** FILETIME 纪元（1601-01-01）到 unix 纪元的毫秒差；FILETIME 单位 100ns。 */
const FILETIME_UNIX_OFFSET_MS = 11_644_473_600_000n;
const FILETIME_UNITS_PER_MS = 10_000n;

/** FILETIME(100ns since 1601) → unix 毫秒；`0` 表示「无该时刻」（未退出）。 */
export function filetimeToUnixMs(ft: bigint): number | null {
  if (ft <= 0n) return null;
  return Number(ft / FILETIME_UNITS_PER_MS - FILETIME_UNIX_OFFSET_MS);
}

/**
 * 持有的进程句柄。`handle` 关闭后置 `null` ⇒ `closeExitHandle` 幂等（无双重关闭）。
 * pid 仅作可观测字段（日志/单测断言）。
 */
export interface WinExitHandle {
  readonly pid: number;
  handle: number | null;
}

interface Kernel32 {
  OpenProcess: (access: number, inherit: boolean, pid: number) => number | null;
  GetProcessTimes: (
    handle: number,
    creation: unknown,
    exit: unknown,
    kernel: unknown,
    user: unknown,
  ) => boolean;
  CloseHandle: (handle: number) => boolean;
}

let cached: Kernel32 | null | undefined;

function loadKernel32(): Kernel32 | null {
  if (cached !== undefined) return cached;
  // 非 win32 不 dlopen（避免无 kernel32 平台抛错）。
  if (process.platform !== 'win32') {
    cached = null;
    return null;
  }
  try {
    cached = dlopen('kernel32.dll', {
      OpenProcess: {
        args: [FFIType.u32, FFIType.bool, FFIType.u32],
        returns: FFIType.ptr,
      },
      GetProcessTimes: {
        args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
        returns: FFIType.bool,
      },
      CloseHandle: { args: [FFIType.ptr], returns: FFIType.bool },
    }).symbols as unknown as Kernel32;
  } catch {
    cached = null;
  }
  return cached;
}

/**
 * 进程**存活时**开退出时刻句柄；失败返回 null（调用方按「未知」处理，不抛）。
 * 已死 pid 返回 null（进程对象已不可按 pid 打开）⇒ 必须在 spawn 成功后立即调用。
 */
export function openExitHandle(pid: number): WinExitHandle | null {
  const k32 = loadKernel32();
  if (k32 === null) return null;
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const handle = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (handle === null || handle === undefined || handle === 0) return null;
    return { pid, handle };
  } catch {
    return null;
  }
}

/**
 * 读退出时刻（unix ms）。进程未退出 / 句柄已关 / 调用失败 ⇒ null。
 * 进程已退出时仍可读：本进程持有句柄，进程对象不被回收。
 */
export function readExitTimeMs(h: WinExitHandle | null): number | null {
  if (h === null || h.handle === null) return null;
  const k32 = loadKernel32();
  if (k32 === null) return null;
  try {
    // FILETIME 四个 8 字节槽：creation@0 / exit@8 / kernel@16 / user@24。
    const buf = new Uint8Array(32);
    const ok = k32.GetProcessTimes(
      h.handle,
      ptr(buf.buffer, 0),
      ptr(buf.buffer, 8),
      ptr(buf.buffer, 16),
      ptr(buf.buffer, 24),
    );
    if (ok !== true) return null;
    return filetimeToUnixMs(new DataView(buf.buffer).getBigUint64(8, true));
  } catch {
    return null;
  }
}

/** 关句柄（幂等：关闭后置 null，重复调用为 no-op）。 */
export function closeExitHandle(h: WinExitHandle | null): void {
  if (h === null || h.handle === null) return;
  const handle = h.handle;
  h.handle = null;
  const k32 = loadKernel32();
  if (k32 === null) return;
  try {
    k32.CloseHandle(handle);
  } catch {
    // 关闭失败无可回收动作：句柄随进程退出释放。
  }
}
