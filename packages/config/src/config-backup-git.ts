/**
 * config 备份 git 版本层（q-config-backup-3f-hardening ③-f ①-e/①-g/①-d）。
 *
 * **增强层，不是保护核心**（①-d architect 裁，两层失败语义勿混）：
 * - 密文信封落盘 = 保护核心，失败 fail-loud 拒写（config-backup.ts 承担）；
 * - git commit = 增强层，任何失败（git 缺席 ENOENT / 仓库损坏 / index.lock
 *   竞争 / spawn 超时）⇒ **E 形降级**（密文快照已在盘，无 git 历史）+
 *   响亮降级广播（sink → 装配层 notice；未注册 → stderr），**绝不拒写**
 *   （可用性不耦合外部工具，probe T6）。
 *
 * 串行队列（①-g）：同目录 git 操作经模块级 promise 链串行（config-lock.ts
 * chains 同形状），防并发 index.lock；S1 锁内只落密文（commit 入队异步），
 * 锁持有时间不拉长。跨进程竞争（gateway + CLI 同时 commit）仍可能撞
 * index.lock ⇒ 同样走降级（有界，下一份快照再试），不重试不阻塞。
 *
 * 全历史保留（①-e）：N=20 修剪退役，密文对象逐快照 commit，磁盘 ≈9MB/年
 * 外推【待测：长期实跑回填】。git 仓**新建**于 config-backups/ 内（非复用
 * 既有仓——外层 fleets gitignore 矛盾测量在案，probe §6.1）。
 *
 * 只提交本机制的 .enc.json 密文文件；**遗留明文 .yaml 快照绝不进 git**
 * （明文进历史 = T2 永久泄漏面），留目录内未跟踪，restore 仍消费。
 *
 * @module @vessel-agent/config
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** git 单命令超时（防挂起拖垮队列；超时走降级）。 */
const GIT_TIMEOUT_MS = 10_000;

/** 一次 git 降级的事实（进 notice/日志，不含配置内容）。 */
export interface ConfigBackupGitDegradation {
  /** 被保护的 config 文件路径。 */
  configPath: string;
  /** 备份目录（git 仓根）。 */
  dir: string;
  /** 已落盘的密文快照文件名。 */
  file: string;
  /** 降级原因（git 错误消息，非机密）。 */
  reason: string;
}

type DegradationSink = (degradation: ConfigBackupGitDegradation) => void;

let degradationSink: DegradationSink | undefined;

/**
 * 注册降级广播出口（装配层单点：gateway 接 notice bus；一次性 CLI 进程不注册
 * ⇒ 缺省 stderr 响亮）。传 undefined 注销（进程内单例，后注册覆盖）。
 */
export function setConfigBackupGitDegradationSink(sink: DegradationSink | undefined): void {
  degradationSink = sink;
}

/** 同目录 git 操作串行链（config-lock.ts chains 同形状；跨目录互不阻塞）。 */
const chains = new Map<string, Promise<void>>();

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: GIT_TIMEOUT_MS,
    // 提交身份随命令注入（不写持久 git config；机器无全局 user.name 也能 commit）。
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
}

/** 一次快照提交：首次 git init（新建仓）→ add 密文文件 → commit。 */
async function commitSnapshot(dir: string, file: string, message: string): Promise<void> {
  if (!existsSync(path.join(dir, '.git'))) {
    await git(dir, ['init', '-q']);
  }
  await git(dir, ['add', '--', file]);
  try {
    await git(dir, [
      '-c',
      'user.name=vessel-config-backup',
      '-c',
      'user.email=config-backup@vessel.local',
      'commit',
      '-q',
      '-m',
      message,
    ]);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    // benign: 同文件已在历史（重试/竞态残留）⇒ 无新可提交，目标已达成。
    if (detail.includes('nothing to commit')) return;
    throw error;
  }
}

/**
 * 把一份已落盘的密文快照排入 git 提交队列（fire-and-forget：调用方不 await，
 * 失败走降级广播，绝不反压保护核心）。message 非机密（source+sha8+ts+note）。
 */
export function enqueueConfigBackupCommit(
  configPath: string,
  dir: string,
  file: string,
  message: string,
): void {
  const previous = chains.get(dir) ?? Promise.resolve();
  const task = previous
    .then(() => commitSnapshot(dir, file, message))
    .catch((error: unknown) => {
      const degradation: ConfigBackupGitDegradation = {
        configPath,
        dir,
        file,
        reason: error instanceof Error ? error.message : String(error),
      };
      if (degradationSink !== undefined) {
        degradationSink(degradation);
      } else {
        // 缺省响亮出口（B 有界降级：保护降级被广播而非隐藏，①-d）。
        process.stderr.write(
          `config backup git history degraded (snapshot kept without git): ${degradation.reason}\n`,
        );
      }
    });
  chains.set(dir, task);
  void task.then(() => {
    if (chains.get(dir) === task) chains.delete(dir);
  });
}

/**
 * 退出前 drain 提交队列（OBS-1：一次性 CLI 的 fire-and-forget 与 process.exit
 * 竞态，慢成功静默丢失）。await 全部在飞链（含 drain 期间新入队），上界
 * timeoutMs（缺省 = 单命令超时）；超时 ⇒ stderr 响亮注记后返回 false，
 * **绝不抛错反压退出**（密文快照已在盘，git 历史可能有界缺口）。
 * 空队列立即返回 true（长驻进程无需调用；自然退出的进程事件循环自会等完）。
 */
export async function drainConfigBackupGitQueue(
  timeoutMs: number = GIT_TIMEOUT_MS,
): Promise<boolean> {
  // ref 定时器（勿 unref，bun 1.3.9 unref 可能不触发，config-write-apply 同注）：
  // bounded 兜底，最多让进程多活 timeoutMs。
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  const drainAll = (async (): Promise<true> => {
    for (;;) {
      const pending = [...chains.values()];
      if (pending.length === 0) return true;
      await Promise.all(pending); // 链自带 catch，永不 reject
    }
  })();
  const drained = await Promise.race([drainAll, deadline]);
  clearTimeout(timer);
  if (!drained) {
    process.stderr.write(
      `config backup git drain timed out after ${timeoutMs}ms; pending commits may be lost ` +
        '(snapshots kept on disk, git history may have a gap)\n',
    );
  }
  return drained;
}
