/**
 * basic-tools 路径边界（W1-3 纯移动自 index.ts，零行为变更）：
 * baseCwd 解析、realpath 边界判定、bash 命令文本 denylist 匹配。
 */

import { existsSync, realpathSync, statSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { attachmentStagingRoot } from '@vessel-agent/core';
import type { BasicToolsConfig, WriteConfineMode } from './config.js';

// ── 路径边界（0.8 E1） ────────────────────────────

/**
 * 内置敏感路径：命中即 deny，不可通过 ask 放行。
 *
 * 2026-11-16 用户裁定：**把 `~/.vessel/config.yaml` 从这里移除**（原话「不怕 agent 会改坏，不要对 agent
 * 做过多限制，他们有自觉」）。它不再是"不可放行"的敏感路径——agent 可以读写自己的配置。
 * 保留 `~/.ssh` / `~/.aws` / `~/.gnupg`：那不是我们自己的配置，是**第三方凭据**，误改影响别人。
 * 若要进一步放开，改这里即可（只此一处，read/edit 路径边界与 bash 命令文本匹配同源）。
 *
 * capability-approval M4：additive 导出——ask authority 分类（core/runtime/ask-authority.ts
 * 经装配层注入）消费**同一份**凭据路径清单，禁止另立副本（设计 §8「分类清单与 A 档同源」）。
 */
export const DEFAULT_DENY_PATHS: readonly string[] = ['~/.ssh', '~/.aws', '~/.gnupg'];

/** 只展开开头的 `~`，不解析相对路径 */
function expandHomePrefix(entry: string): string {
  if (entry === '~') return os.homedir();
  if (entry.startsWith('~/') || entry.startsWith('~\\')) {
    return path.join(os.homedir(), entry.slice(2));
  }
  return entry;
}

/** 展开开头的 `~`；其余按 cwd 解析为绝对路径 */
function expandHome(entry: string): string {
  return path.resolve(expandHomePrefix(entry));
}

/** 解析后的默认工作目录；`issue` 只在配置了 cwd 且不可用时存在 */
export interface BaseCwd {
  path: string;
  issue?: string;
}

/** 目录存在且是目录（不跟随到文件） */
export function isDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 固定 baseCwd：未配置时用进程 cwd（旧行为）；配置后即使目录暂不存在也记录解析结果，
 * 真正用到时由工具返回明确错误（不静默回退到进程 cwd）。
 *
 * 0.51 起它只管**配置**（`agent.cwd`）这一层；成员 cwd 那一层见 `resolveCallCwd`。
 */
function resolveBaseCwd(config: BasicToolsConfig): BaseCwd {
  if (config.cwd === undefined) return { path: process.cwd() };
  const resolved = path.resolve(expandHome(config.cwd));
  if (isDirectory(resolved)) return { path: resolved };
  return {
    path: resolved,
    issue: `错误：配置的默认工作目录不存在或不是目录：${resolved}`,
  };
}

/**
 * 调用期解析默认工作目录（0.51 Bug 1 的 A 方案）。
 *
 * 优先级：**工具参数 cwd** > `agent.cwd`（本插件的配置 cwd）> **成员 cwd**（`ctx.cwd`）
 * > `process.cwd()`。参数 cwd 不在这里比（它在 `runBash` 里先判），本函数只决定「没写
 * 参数时用哪个」。
 *
 * 为什么必须等到调用期才算：工具对象由 `installPluginsIntoHost` 装**一次**，全 tenant
 * 的成员共用同一批闭包。0.50 及以前 baseCwd 在 install 时就算成常量，于是「成员在哪个
 * 目录」根本无处可传 —— 这正是 Bug 1 的成因（`agent.cwd` 全局一份 ⇒ 所有成员同一个目录）。
 *
 * 为什么成员 cwd 失效时要**降级**而不是硬错：成员 cwd 是**派生值**（Team 基础路径的
 * 快照），用户从没在工具配置里写过它。目录被删 / 换机器 / 快照过期都不该把这具 body 的
 * bash / read / edit 全部打死（`main` 曾因锚点目录不存在而面临同样风险）。降级链的
 * 终点是 `process.cwd()`；真正「降级了」这件事由 `packages/agent` 在 spawn 侧 warn 一次。
 * **显式配置**的 `agent.cwd` 维持原有硬错：那是用户亲手写的值，静默回退只会掩盖配置错误。
 */
export function resolveCallCwd(config: BasicToolsConfig, ctxCwd: string | undefined): BaseCwd {
  if (config.cwd !== undefined) return resolveBaseCwd(config);
  if (ctxCwd !== undefined && ctxCwd.trim() !== '') {
    const resolved = path.resolve(expandHome(ctxCwd));
    if (isDirectory(resolved)) return { path: resolved };
  }
  return { path: process.cwd() };
}

/** 工具路径解析：`~` 展开；相对路径按 baseCwd；绝对路径不变 */
export function resolveToolPath(baseCwd: string, entry: string): string {
  return path.resolve(baseCwd, expandHomePrefix(entry));
}

/**
 * 路径方言 fail-loud（q-edit-tool-root-ignores-worktree 批①；R1 残口确定性化）。
 *
 * 背景：文件工具跑在 **Windows 宿主**（bun.exe），而 bash 工具跑在 WSL —— 同一份
 * `/mnt/d/...` 在两边指不同位置。win32 上 `path.resolve('/mnt/d/x')` 会静默落到
 * 「当前盘根 + \\mnt\\d\\x」（例如 `C:\\mnt\\d\\x`），写出去的文件 bash 侧看不见
 * ＝ **静默丢失**（ws-resume-perf-lead 实证）。因此：win32 宿主 + POSIX 绝对路径
 * ⇒ 明确报错，绝不落盘。
 *
 * R1 残口（q-basic-tools-path-dialect-r1-residual）：
 * - `/mnt/<letter>/…`（含 `/mnt/<letter>` 本身）**确定性判不匹配**：win32 语义下
 *   `path.resolve` 永远产出 `<当前盘>:\\mnt\\<letter>\\…`，**不可能**等于
 *   `<LETTER>:\\…` ⇒ **不看 `existsSync`**（否则 C 盘恰好存在 `C:\mnt\d\x` 时会漏判成合法）。
 * - WSL-only 根前缀（`/tmp /home /root /dev /proc /etc /usr /var`）**确定性判不匹配**：
 *   这些根在 Windows 侧常有同名目录（如 `C:\tmp`），按存在性放行等于静默写错位置。
 * - 其余 POSIX 绝对路径维持原判据（按 Windows 语义解析后**不存在** ⇒ 报错）。
 *
 * 只在 handler 侧调用（read / edit / write / grep）；**bash 工具不适用**（它本来就跑在
 * POSIX 视图）。非 win32 宿主、相对路径、`~` 前缀、UNC（`//` 开头）一律不拦。
 *
 * **调用顺序（R1 ③／④）**：handler 侧须在「防御性边界 deny」**之后**调用 —— 先出既有
 * deny/ask 语义，再出方言错误；框架层 `checkPermission`（read / edit / write / grep 四处）
 * 已在 handler 之前完成策略判定，方言是**入参错误**、不是策略决定。
 */
const WSL_ONLY_ROOT_PREFIXES: readonly string[] = [
  'tmp',
  'home',
  'root',
  'dev',
  'proc',
  'etc',
  'usr',
  'var',
];

function dialectMismatchText(entry: string, resolved: string): string {
  return (
    `错误：路径方言不匹配——「${entry}」是 POSIX 绝对路径，在 Windows 宿主上不可解析` +
    `（会被当成当前盘根下的路径：${resolved}）。请改用 <盘符>:/... 形式（例如 D:/...）。`
  );
}

export function posixDialectIssue(entry: string, resolved: string): string | undefined {
  if (process.platform !== 'win32') return undefined;
  if (!entry.startsWith('/')) return undefined;
  if (entry.startsWith('//')) return undefined; // 合法 UNC（//server/share）＝Windows 原生语义，不判方言
  // R1 ①：/mnt/<letter>/（含 /mnt/<letter> 本身）确定性不匹配 —— 不看 existsSync（大小写不敏感）。
  if (/^\/mnt\/[A-Za-z](?:\/|$)/i.test(entry)) return dialectMismatchText(entry, resolved);
  // R1 ②：WSL-only 根前缀确定性不匹配 —— 不看 existsSync（大小写不敏感）。
  const firstSegment = entry.slice(1).split('/')[0]?.toLowerCase() ?? '';
  if (WSL_ONLY_ROOT_PREFIXES.includes(firstSegment)) return dialectMismatchText(entry, resolved);
  if (existsSync(resolved)) return undefined;
  return dialectMismatchText(entry, resolved);
}

/** 相对路径（且不是 `~`）才会依赖 baseCwd */
export function dependsOnBaseCwd(entry: string): boolean {
  if (entry === '~' || entry.startsWith('~/') || entry.startsWith('~\\')) return false;
  return !path.isAbsolute(entry);
}

/**
 * 取真实路径：存在则 realpath；不存在则对最近的已存在祖先做 realpath 再拼回剩余段，
 * 这样符号链接目录下的新路径也不会被词法前缀蒙混过去。
 */
export function canonicalPath(target: string): string {
  const absolute = path.resolve(target);
  try {
    return realpathSync.native(absolute);
  } catch {
    // 路径（或末端）不存在：沿父目录上溯到第一个可解析的位置
  }
  const suffix: string[] = [];
  let current = absolute;
  for (;;) {
    const parent = path.dirname(current);
    if (parent === current) return absolute;
    suffix.unshift(path.basename(current));
    current = parent;
    try {
      return path.join(realpathSync.native(current), ...suffix);
    } catch {
      // 继续上溯
    }
  }
}

/** candidate 是否等于 root 或位于 root 之下（按路径段，不按字符串前缀） */
function isWithin(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

/** 解析后的路径边界（配置在工具构造时固定，避免每次调用重复 realpath） */
export interface PathBoundary {
  /** 允许的根；空数组 = 不限制根 */
  allowedRoots: string[];
  denyRoots: string[];
  /** bash 命令文本匹配模式（内置 denylist + 配置 deny_paths） */
  commandPatterns: readonly DeniedCommandPattern[];
  /**
   * 批③：写类越根保护模式（配置 `write_confine`；缺省 `off`）。读类判定不看它。
   */
  writeConfine: WriteConfineMode;
  /**
   * 批③：受保护根（主 checkout＋其他成员 worktree＋fleets canary；已 canonical）。
   * **逐调用注入**（装配层 provider），安装期边界恒为空数组；仅 `writeConfine !== 'off'`
   * 且成员有显式 `activeWorkspace` 时才非空。
   */
  protectedRoots: string[];
  /**
   * 批③：成员**自己的**显式工作区（已 canonical）。仅在「受保护根枚举失败」时用于
   * fail-loud 判据（deny 模式拒绝 own 之外的一切写）；main 裁 ② 之后**不再**用于
   * 「他人 worktree 根优先」的常规豁免（受保护根命中即生效）。
   */
  ownWorkspace?: string;
  /**
   * 批③（main 裁 ①）：受保护根**枚举失败**（git 不可用／非仓库／超时／装配未注入 provider）。
   * `deny` 模式 ⇒ 拒绝 own 之外的一切写（fail-loud）；`ask` 模式 ⇒ 回落 ask；`off` ⇒ 不受限。
   */
  enumerationFailed: boolean;
}

/**
 * 构造边界：内置 denylist 始终生效，配置项追加/合并。
 * 导出供需要同一套 read/edit 路径边界的插件复用（不要复制第二套实现）。
 */
export function buildPathBoundary(config: BasicToolsConfig): PathBoundary {
  const denyEntries = [...DEFAULT_DENY_PATHS, ...(config.denyPaths ?? [])];
  const allowedRoots = (config.allowedRoots ?? []).map((entry) => canonicalPath(expandHome(entry)));
  // 附件暂存根（file-ref-ux A2/A3）：用户经浏览器上传的临时副本落在 dataDir 下，
  // 配置了 allowed_roots 时它通常在根外 —— 追加进允许根，media / ingest /
  // attachments.list 全部经这一份边界自动放行（deny 仍优先）。空 allowedRoots
  // 语义是「不限制根」，不能追加（追加会把 unrestricted 收成只剩暂存根）。
  if (allowedRoots.length > 0) {
    const staging = canonicalPath(attachmentStagingRoot());
    if (!allowedRoots.some((root) => isWithin(staging, root))) allowedRoots.push(staging);
  }
  return {
    allowedRoots,
    denyRoots: denyEntries.map((entry) => canonicalPath(expandHome(entry))),
    commandPatterns: buildDeniedCommandPatterns(denyEntries),
    // 批③：安装期只带模式；受保护根逐调用注入（`withWriteConfine`），空数组＝不启用。
    writeConfine: config.writeConfine ?? 'off',
    protectedRoots: [],
    enumerationFailed: false,
  };
}

/** 判定路径：deny 优先于 allow；配置 allowed_roots 后越界为 ask */
export function evaluatePath(target: string, boundary: PathBoundary): 'allow' | 'ask' | 'deny' {
  const canonical = canonicalPath(target);
  if (boundary.denyRoots.some((root) => isWithin(canonical, root))) return 'deny';
  if (
    boundary.allowedRoots.length > 0 &&
    !boundary.allowedRoots.some((root) => isWithin(canonical, root))
  ) {
    return 'ask';
  }
  return 'allow';
}

/**
 * 批③：写类（write / edit）路径判定 ＝ `evaluatePath` ＋ 受保护根（main 裁 P2/①/②）。
 *
 * 顺序：内置/配置 deny（不可放行）→ 受保护根（按 `writeConfine` 返回 `deny` / `ask`）→
 * allowed_roots 越界 ask → allow。
 *
 * - **main 裁 ②**：他人 worktree 根与主 checkout **优先于 own 豁免**——受保护根命中即生效；
 *   受保护根集已剔除 `own` 本身，故 own 恰为 worktree 根时其内可写；own 只是某 worktree 的
 *   子目录、或 own 是包含他人 worktree 的父目录时，落在受保护根内的路径仍按模式拦。
 * - **main 裁 ①**：受保护根枚举失败（`enumerationFailed`）⇒ `deny` 模式拒绝 own 之外的一切写
 *   （工具侧 `isWriteConfineEnumerationDenial` 给显式错误文案），`ask` 模式回落 `ask`。
 * - `writeConfine === 'off'` ⇒ 与 `evaluatePath` 逐字等价（零回归）。**bash 不走这里**（裁 c）。
 */
export function evaluateWritePath(
  target: string,
  boundary: PathBoundary,
): 'allow' | 'ask' | 'deny' {
  const canonical = canonicalPath(target);
  if (boundary.denyRoots.some((root) => isWithin(canonical, root))) return 'deny';
  if (boundary.writeConfine !== 'off') {
    if (boundary.enumerationFailed) {
      const own = boundary.ownWorkspace;
      const inOwn = own !== undefined && isWithin(canonical, own);
      if (!inOwn) return boundary.writeConfine;
    } else {
      // main 裁 ②：他人 worktree 根与主 checkout 优先于 own 豁免；仅当受保护根**恰好等于**
      // own 本身时跳过（provider 契约已剔除 own，此处是防御性兜底，不放宽子目录/父目录情形）。
      const own = boundary.ownWorkspace;
      const hit = boundary.protectedRoots.some((root) => root !== own && isWithin(canonical, root));
      if (hit) return boundary.writeConfine;
    }
  }
  if (
    boundary.allowedRoots.length > 0 &&
    !boundary.allowedRoots.some((root) => isWithin(canonical, root))
  ) {
    return 'ask';
  }
  return 'allow';
}

/** 批③（main 裁 ①）：`deny` 模式且受保护根枚举失败时的**显式**错误文案（工具侧单源）。 */
export const WRITE_CONFINE_ENUMERATION_FAILED_TEXT =
  'write_confine=deny：受保护根枚举失败（git worktree list 不可用或超时），' +
  '已拒绝 activeWorkspace 之外的一切写；请稍后重试或检查 git 可用性。';

/**
 * 批③（main 裁 ①）：`deny` 模式且受保护根枚举失败时，该目标是否落在 own 之外
 * （⇒ 工具侧给**显式**错误文案，而不是笼统的「被路径策略拒绝」）。
 */
export function isWriteConfineEnumerationDenial(target: string, boundary: PathBoundary): boolean {
  if (!boundary.enumerationFailed || boundary.writeConfine !== 'deny') return false;
  const own = boundary.ownWorkspace;
  return !(own !== undefined && isWithin(canonicalPath(target), own));
}

/** 受保护根 provider 的返回形状（单源＝批② `active-workspace.ts` 的 `protectedRootsFor`）。 */
export interface ProtectedRootsResolution {
  protectedRoots: string[];
  ownWorkspace?: string;
  /** 批③（main 裁 ①）：枚举失败（git 不可用／非仓库／超时）⇒ true。 */
  enumerationFailed?: boolean;
}

/** 受保护根 provider（装配层注入；逐调用按成员显式工作区解析）。 */
export type ProtectedRootsProvider = (
  activeWorkspace: string | undefined,
) => ProtectedRootsResolution;

let protectedRootsProvider: ProtectedRootsProvider | undefined;

/**
 * 装配层注入受保护根 provider（`src/tools-engine/wiring.ts`；幂等，重复注入覆盖同值）。
 * 缺省不注入 ⇒ 受保护根恒空（零回归；此时 `write_confine` 配了也不生效——见就绪包诚实界）。
 */
export function configureProtectedRootsProvider(
  provider: ProtectedRootsProvider | undefined,
): void {
  protectedRootsProvider = provider;
}

/**
 * 批③：按调用给边界补上受保护根（host 转发工厂与 host 侧 `checkPermission` 共用）。
 *
 * - `writeConfine === 'off'` ⇒ 原样返回（零回归）；
 * - 成员无**显式** `activeWorkspace` ⇒ 原样返回（main 裁 e：共享主 checkout 不算受保护根）；
 * - provider 未注入 ⇒ **视同枚举失败**（`enumerationFailed: true`，own 用入参 canonical 化）——
 *   main 裁 ①：deny 模式 fail-loud，绝不静默放行；
 * - provider 返回 `enumerationFailed` ⇒ 原样带到边界。
 */
export function withWriteConfine(
  boundary: PathBoundary,
  activeWorkspace: string | undefined,
): PathBoundary {
  if (boundary.writeConfine === 'off') return boundary;
  if (activeWorkspace === undefined || activeWorkspace.trim() === '') return boundary;
  const provider = protectedRootsProvider;
  if (provider === undefined) {
    return {
      ...boundary,
      protectedRoots: [],
      ownWorkspace: canonicalPath(activeWorkspace.trim()),
      enumerationFailed: true,
    };
  }
  const resolved = provider(activeWorkspace);
  return {
    ...boundary,
    protectedRoots: [...resolved.protectedRoots],
    ...(resolved.ownWorkspace !== undefined ? { ownWorkspace: resolved.ownWorkspace } : {}),
    enumerationFailed: resolved.enumerationFailed === true,
  };
}

// ── bash 命令文本 denylist（0.14.2 F2，best-effort） ──

/** 命令文本归一：大小写不敏感 + `\` 视作 `/`（Windows 两种分隔符都要命中） */
function normalizeCommandText(text: string): string {
  return text.replace(/\\/g, '/').toLowerCase();
}

/** 正则元字符转义 */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 一条 denylist 路径在命令文本里可能出现的写法：`~/`、`$HOME/`、`${HOME}/`、绝对路径 */
function deniedPathSpellings(entry: string): string[] {
  const trimmed = entry.trim();
  // biome-ignore lint/suspicious/noTemplateCurlyInString: `${HOME}` 在这里是**要匹配的 shell 变量字面量**（denylist 路径写法），不是模板占位符
  if (trimmed === '~') return ['~', '$HOME', '${HOME}', os.homedir()].map(normalizeCommandText);
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    const suffix = trimmed.slice(2);
    return [
      `~/${suffix}`,
      `$HOME/${suffix}`,
      `\${HOME}/${suffix}`,
      path.join(os.homedir(), suffix),
    ].map(normalizeCommandText);
  }
  if (path.isAbsolute(trimmed)) {
    return [trimmed, path.normalize(trimmed)].map(normalizeCommandText);
  }
  // 相对路径按进程 cwd 解析（与 buildPathBoundary 的 expandHome 一致）
  return [path.resolve(expandHomePrefix(trimmed))].map(normalizeCommandText);
}

/** 命令文本匹配模式（构造边界时算好，避免每条命令重复展开家目录） */
export interface DeniedCommandPattern {
  entry: string;
  pattern: RegExp;
}

/**
 * 为内置 denylist + 配置 `deny_paths` 生成命令文本匹配模式。
 * 命中后要求下一字符不是路径延续，避免把 `~/.sshd` 之类当作 `~/.ssh`。
 */
function buildDeniedCommandPatterns(entries: readonly string[]): DeniedCommandPattern[] {
  return entries.flatMap((entry) =>
    deniedPathSpellings(entry).map((spelling) => ({
      entry,
      pattern: new RegExp(`${escapeRegExp(spelling)}(?![\\w.-])`),
    })),
  );
}

/**
 * 命令文本是否写出了敏感路径；命中返回对应 denylist 条目。
 * 只做字符串匹配，不做 shell 解析：`cd` 后再访问相对路径、变量拼接、符号链接等仍可绕过。
 */
export function findDeniedPathInCommand(
  command: string,
  patterns: readonly DeniedCommandPattern[],
): string | undefined {
  const normalized = normalizeCommandText(command);
  for (const { entry, pattern } of patterns) {
    if (pattern.test(normalized)) return entry;
  }
  return undefined;
}

/** 命令文本命中 denylist 时的拒绝文本；`path_denied` 是稳定可判定的错误码 */
export function deniedCommandMessage(entry: string): string {
  return (
    `错误：path_denied：bash 命令写出了敏感路径（${entry}），已拒绝执行。` +
    '这是命令文本的字符串匹配，不是沙箱；变量拼接、cd、符号链接等仍可能绕过。'
  );
}
