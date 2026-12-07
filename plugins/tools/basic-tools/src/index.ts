/**
 * @vessel-agent/basic-tools - 基础工具插件（bash / read / edit / write / grep）
 * @module @vessel-agent/basic-tools
 *
 * 本项目唯一的工具包，只提供五个互不可替代的工具：
 * - `bash`：执行任意 shell 命令（cat / ls / mkdir / curl …… 全部由它承担），权限 ask
 * - `read`：带行号读文件（支持 offset/limit），权限 allow
 * - `edit`：精确且唯一匹配的字符串替换，权限 ask
 * - `write`：整文件创建 / 整体替换 / 追加（内容逐字节落盘，不经 shell），权限 ask
 * - `grep`：ripgrep 引擎文本搜索（pattern 当数据收，结构化 file:line:content），权限 allow
 *
 * 为什么 `write` 必须存在（0.56 真机事故）：`edit` 只能替换**已有文件里的精确文本**，
 * 于是「建文件」和「追加」只剩 bash heredoc / 重定向 —— 而那条路**不校验内容**，
 * 沙箱还会先把反引号 / `$(` / `${…}` 展开掉，模型连续三次把内容写变形且毫无反馈
 * （写架构文档时整段代码块直接消失）。`write` 把内容当**数据**收，不经 shell，
 * 于是「用 bash 写文件」这条路不再是必需项。
 *
 * 危险操作（bash / edit / write）经 `checkPermission` 返回 `ask`，由 core `PermissionPolicy`
 * 统一发出一次权限请求并等待用户授权（ADR-029 / ADR-079）。
 * `read` / `edit` / `write` / `bash` 额外受路径边界约束（0.8 E1）：内置敏感路径 denylist 直接拒绝；
 * 可选 `allowed_roots` 把越界访问降级为 ask。`..` 与符号链接按真实路径判定。
 * `bash` 另在命令文本里匹配内置 denylist 与配置 `deny_paths`（0.14.2 F2 / 0.15）：命中即拒绝。
 * 这不是沙箱——只做字符串/规范化路径匹配，变量拼接、`cd`、符号链接等仍可能绕过。
 * 可选 `cwd`（0.11.1）提供默认工作目录：`bash` 未显式传 `cwd` 时使用它，
 * `read` / `edit` / `write` 的相对路径按它解析；边界仍按解析后的绝对路径判定。
 *
 * 输出预算（0.55 / 0.56 闸上移）：任一工具的结果回给模型之前都过**同一个** token 闸
 * （core 的 `boundToolResult`：单条 ≤ 16k token，超了先落盘全文再按头 30% / 尾 70% + 一行
 * 省略标注裁切）。闸本体在 `packages/core/src/runtime/tool-result-gate.ts`，由 loop 一处
 * 收口 —— 所以 web_fetch / MCP / 未来插件的返回值也在闸内。本模块保留**第二道闸**：
 * bash / read / edit / write 自己先裁一遍并登记幂等回执（`markToolResultBounded`），loop 见到
 * `bounded` 就不再裁（再裁一次会把「完整输出：<路径>」那一行裁掉）。
 * 2000 行 / 2 MiB 两道旧闸保留作兜底，顺序是 token → 行 / 字节。
 * 事故校准：1,344 行 / 423 KB（≈106k token）的输出两道旧闸都没碰到，所以闸必须按 token 计。
 *
 * 异步（0.55）：`bash` 多一个 `async?: boolean`。缺省（不传）= 同步，行为与 0.54 逐字节相同；
 * `true` = 发起就返回，命令结束时把「退出码 + 头尾输出 + 落盘路径」以一条 `vessel:notice`
 * 尾消息注入该会话的下一次模型请求（复用 runtime notice 那条既有通道，不新造 RPC）。
 * 为什么不单开一个 `bash_async` 工具名：bash 的权限判定（deny 命令文本 / cwd 边界 / ask）、
 * 输出闸、落盘目录都必须与同步路径**同一份实现**，同名同参最不容易漂成两套。
 *
 * 写文件警告（只警告、不阻断）：`bash` 结果文本**末尾**追加一行提示（一次调用最多一行），
 * 覆盖 `sed -i` / `tee <file>` / 重定向到文件 / heredoc 带元字符 / 反引号。理由是这些写法
 * bash **不校验内容**：写坏了不报错、退出码照样 0，模型没有任何反馈可以自纠（实测 74 个会话
 * 1,700+ 次写文件，并且已经出过一次 heredoc 反引号被沙箱预处理掉的事故）。判定是纯文本
 * 正则 / 字符扫描，不改权限、不改退出码与 stdout/stderr；`edit` / `read` / `write` 的输出一个字节都不动。
 * 文案 0.56 订正：以前只说「建议改用 edit」，而 **edit 干不了建文件 / 追加** —— 那条建议本身
 * 就把模型推回 heredoc（今天连续三次写变形的直接原因）。现在按用途分流：
 * **建文件 / 追加用 `write`，局部改代码用 `edit`**。
 *
 * 写协调（蜂群 Phase 1，个人侧研究草案 swarm-shared-workspace-collaboration §3.4/§3.5/§3.6）：
 * - `write` mode=overwrite 可选 `expected_content`：写临界区内与当前内容逐字节比对，不符报错不写
 *   （逼重读，防陈旧 read 后静默抹除）；不传 = 旧行为零回归。「好设计省重试」。
 * - edit/write 写临界区前持 `<baseCwd>/.vessel/write.lock` 全工作区单锁（./write-lock.ts，
 *   data-lock 已验证原语），跨进程串行化**写动作**（毫秒级，非任务级 lease）；合作式协议，
 *   bash/IDE/git 非合作写入者不受约束（诚实边界，Windows 强制锁加固另批）。
 * - edit/write/read 可选 `subscribe:false`：缺省自动订阅（edit/write 所改文件、read 所读行范围；
 *   doc-subscription AfterTool hook，host 侧，覆盖两条执行路），opt-out 省 token；
 *   感知只在 run 边界（append-only）。read 行范围订阅为 line-level（蜂群协作增强）：
 *   追踪所读行，那几行变了推范围 diff，锚歧义回落整文件 rev。
 *
 * 传输层（WSL 启动器修复）：Windows 宿主上 `bash` 若解析到 system32 的 WSL 启动器，`-c` 的
 * 字符串会先被外层 shell 在 spawn cwd 解析一遍 —— 单引号里的反引号 / `$()` 也被提前展开，
 * 还在 cwd（多为仓库根）留下 0 字节垃圾文件。spawnBash 对此改走 base64 传输（编码后超长则
 * 落系统临时目录随机名脚本、进程退出后立即删除），命令文本逐字节到达内层 bash、只解析一次；
 * 已修复路径不再追加反引号 / heredoc 元字符那两条警告。非 Windows 与 Git Bash 的 argv 逐字节不变。
 */

import type { Plugin, PluginHost, ToolDefinition } from '@vessel-agent/core';
import { type BasicToolsConfig, parseBasicToolsConfig } from './config.js';
import { buildPathBoundary } from './path-boundary.js';
import {
  ASYNC_BASH_NOTICE_HOOK,
  createAsyncBashNoticeHook,
  createBashTool,
  DEFAULT_ASYNC_BASH_TIMEOUT_MS,
  DEFAULT_MAX_ASYNC_JOBS,
  setAsyncBashLimits,
} from './tools/bash.js';
import { createEditTool } from './tools/edit.js';
import { createGrepTool } from './tools/grep.js';
import { createReadTool } from './tools/read.js';
import { createWriteTool } from './tools/write.js';
import { createWriteCoordNoticeHook, WRITE_COORD_NOTICE_HOOK } from './write-coord.js';

// q-restart-pa：装配层注入权威 dataDir（作业元数据持久化 / 重启意图判据同根）。
export { configureBackgroundJobsDataDir, killBackgroundJobsForExit } from './background-jobs.js';
export {
  type BasicToolsCallScope,
  deserializeBoundary,
  runWithBasicToolsCallScope,
  type SerializedBoundary,
  serializeBoundary,
} from './call-scope.js';
export {
  type BasicToolsConfig,
  parseBasicToolsConfig,
  type WriteConfineMode,
} from './config.js';
export {
  type BaseCwd,
  buildPathBoundary,
  canonicalPath,
  configureProtectedRootsProvider,
  type DeniedCommandPattern,
  evaluatePath,
  evaluateWritePath,
  isWriteConfineEnumerationDenial,
  type PathBoundary,
  type ProtectedRootsProvider,
  type ProtectedRootsResolution,
  resolveCallCwd,
  WRITE_CONFINE_ENUMERATION_FAILED_TEXT,
  withWriteConfine,
} from './path-boundary.js';
export { splitLines } from './text.js';
export {
  ASYNC_BASH_NOTICE_HOOK,
  type AsyncBashCompletion,
  type AsyncBashCompletionSink,
  type AsyncBashJobSnapshot,
  type AsyncBashJobStart,
  type AsyncBashLimits,
  type AsyncBashMuteGate,
  type AsyncBashStartSink,
  createAsyncBashNoticeHook,
  DEFAULT_BASH_TIMEOUT_MS,
  getAsyncBashLimits,
  listAsyncBashJobs,
  readAsyncBashJobLogTail,
  registerAsyncBashCompletionSink,
  registerAsyncBashMuteGate,
  registerAsyncBashStartSink,
} from './tools/bash.js';
export { adoptBackgroundJobs, type BackgroundJobAdoptResult } from './tools/bash-async.js';
export { DEFAULT_READ_LIMIT } from './tools/read.js';
export { createWriteCoordNoticeHook, ENV_SCOPES, WRITE_COORD_NOTICE_HOOK } from './write-coord.js';

// ── 插件导出 ──────────────────────────────────────

/**
 * 创建五个基础工具。
 * 不传配置时只启用内置 denylist（不限制根）、默认工作目录按调用期解析，与旧行为兼容。
 *
 * 0.51：三个工具都**不再**在 install 期固定工作目录 —— 那是全 tenant 一份的常量，
 * 成员 cwd 无处可传（Bug 1）。默认目录在每次 handler / checkPermission 调用时由
 * `resolveCallCwd` 算出（配置 cwd > `ctx.cwd` > 进程 cwd）。
 *
 * 0.56 加入 `write`：它和 read / edit 共用同一个 `boundary`，所以路径语义（deny_paths /
 * 内置 denylist / allowed_roots / symlink）各工具是同一套，不新增第二份实现。
 * q-tooling 加入 `grep`：只读文本搜索，同一条 boundary（与 read 同口径）。
 */
export function createBasicTools(config: BasicToolsConfig = {}): ToolDefinition[] {
  const boundary = buildPathBoundary(config);
  return [
    createBashTool(boundary, config),
    createReadTool(boundary, config),
    createEditTool(boundary, config),
    createWriteTool(boundary, config),
    createGrepTool(boundary, config),
  ];
}

/**
 * basic-tools 插件——唯一工具包，install 时把五个工具注册进 PluginHost。
 *
 * 0.55：install 还要注册 BeforeLlm hook（异步 bash 的完成通知；M3 起又加写协调 lock/conflict
 * 通知）。按名字幂等：热应用的旁路 host 会为算目标工具集反复 install 同一个插件，重复注册
 * 会让同一条通知被注入两次。
 */
export const basicToolsPlugin: Plugin = {
  name: 'basic-tools',
  version: '0.1.0',
  description:
    'bash / read / edit / write / grep — the minimal tool set everything else composes from',
  install(host: PluginHost, options?: { config?: Record<string, unknown> }) {
    const config = parseBasicToolsConfig(options?.config);
    // 异步预算进程级生效（与作业表同口径）：热应用重装即更新，下一条作业用新值；
    // 已在跑的作业保持起作业时的快照（killOnTimeout / timeoutMs），不中途变语义。
    setAsyncBashLimits({
      asyncTimeoutMs: config.asyncTimeoutMs ?? DEFAULT_ASYNC_BASH_TIMEOUT_MS,
      killOnTimeout: config.killOnTimeout ?? false,
      maxAsyncJobs: config.maxAsyncJobs ?? DEFAULT_MAX_ASYNC_JOBS,
    });
    for (const tool of createBasicTools(config)) {
      host.registerTool(tool);
    }
    // 幂等注册：同一个 host 上只留一个（`RUNTIME_NOTICE_HOOK` / `REFS_NOTICE_HOOK` 同口径）
    if (!host.getHooks().some((hook) => hook.name === ASYNC_BASH_NOTICE_HOOK)) {
      host.registerHook(createAsyncBashNoticeHook());
    }
    // 写协调通知（lock/conflict）：cadence 从 install config 的 envGranularity 读，
    // 缺省不注入 ⇒ producer 用内置字面量默认（request）。
    if (!host.getHooks().some((hook) => hook.name === WRITE_COORD_NOTICE_HOOK)) {
      host.registerHook(createWriteCoordNoticeHook(config.envGranularity, config.envChannels));
    }
  },
  /**
   * 刻意**不**在这里杀在跑作业。
   *
   * 真机教训（0.55）：宿主会为每一次 body 收口调用插件的 `dispose()`（交互式 REPL 里跑完一轮
   * 就会发生），而作业表是**进程级**的 —— 在 dispose 里杀，等于「任何一次收口都把别的会话
   * 的长作业杀掉」，实测表现为「起了后台作业，回合结束那一刻它就被杀」。
   * 作业的收口只有两个：自己的超时，和进程退出时的那一次兜底。
   */
  dispose() {
    // 见上：不杀作业，也不清表（进程还活着，别的会话可能还要它）。
  },
};

export { bashJobSource } from './bash-source.js';

export default basicToolsPlugin;
