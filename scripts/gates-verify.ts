#!/usr/bin/env bun

/**
 * gates-verify —— 守门门禁一键脚本：三门禁逐条独立 exit code + 正控 + 独立计数 + error 归属。
 * 零存储零状态零依赖（Bun 内置 + git/fs），与 code-size 同族同口径；唯一落盘 = --out 日志。
 *
 * 门禁：root tsc --noEmit / examples tsc -p examples --noEmit / biome check <改动 code 文件>。
 * 零 apps/web 改动 ⇒ 跳过 apps/web typecheck 并输出 git 自证豁免证据；非零 ⇒ 不豁免，
 * 加跑 apps/web typecheck 并提示需 build:web 窗（本脚本不执行 build:web，merge 窗另排）。
 * 正控：临时注入类型错误文件 ⇒ root tsc 必须失败（exit≠0 且 ≥1 条 error TS 且归属该文件），
 * 证 tsc 真跑非 shim 空转；finally 必删并断言工作树 dirty 回到注入前基线（基线干净则归零）。
 * 独立计数 E-N3：files/＋/－/commits/test 数/apps/web 数全部解析自 git numstat/shortstat/
 * rev-list，不读任何报告文件；numstat 与 shortstat 交叉核对，不一致即阻断。
 * 断言：零 test/spec 文件（宪法04）⇒ 违反即阻断。error 按文件归属并标注是否本批改动。
 *
 * 用法: bun run scripts/gates-verify.ts [--base <ref> --head <ref>] [--worktree]
 *       [--label <name>] [--out <path>]
 * 默认范围 origin/main..HEAD；--worktree = 工作树未提交改动（含未跟踪，commits 记 0）。
 * 范围模式要求 base 为 head 祖先（merge-base --is-ancestor），否则 exit 2 提示先 rebase
 * （两点 diff 在 base 前移时会混入他批反向改动，污染 E-N3 计数——活例已证）。
 * --out 默认外层仓 docs/dev/tmp/<label>/gates.log（无外层 docs/dev 时落本仓 docs/dev/tmp）。
 * 退出码（阻断性）：0 全绿；1 任一门禁/正控/断言/计数核对失败；2 参数/环境错误。
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
const USAGE =
  '用法: bun run scripts/gates-verify.ts [--base <ref> --head <ref>] [--worktree] [--label <name>] [--out <path>]\n';
const CONTROL_REL = 'scripts/gates-verify-positive-control.tmp.ts';
const CONTROL_MARK = 'gates-verify-positive-control';
const CONTROL_BODY = `// gates-verify 正控临时文件（brief 明示例外）：finally 必删，绝不提交。\nexport const ${CONTROL_MARK.replace(/-/g, '_')}: number = '${CONTROL_MARK}';\n`;
const CODE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|css|json)$/;
const TEST_PATH = /(^|\/)(__tests__|tests?|e2e)(\/|$)|\.(test|spec)\.[cm]?[jt]sx?$/;

interface ChangedFile {
  path: string;
  added: number;
  removed: number;
  binary: boolean;
  kind: 'code' | 'docs' | 'other';
  isTest: boolean;
  isWeb: boolean;
}

interface FileError {
  file: string;
  line: number;
  code: string;
  message: string;
  inBatch: boolean;
  note: string;
}

interface GateResult {
  name: string;
  command: string;
  exit: number;
  output: string;
  errors: FileError[];
  skipped: string;
}

class ArgError extends Error {}
class EnvError extends Error {}

/** L-057 环境适配：WSL 建的 worktree .git 指针为 /mnt/<盘>/ 形态，Windows git 不认；
 * win32 下以 GIT_DIR/GIT_WORK_TREE 显式覆盖（零文件改动）；主 checkout .git 为目录⇒无需覆盖。 */
function resolveGitEnv(): Record<string, string> {
  if (process.platform !== 'win32') return {};
  let content = '';
  try {
    content = readFileSync(join(ROOT, '.git'), 'utf8');
  } catch {
    // benign: .git 为目录（主 checkout）或不可读 ⇒ 原生 git 解析已足够
    return {};
  }
  const m = /^gitdir: \/mnt\/([a-z])\/(.+)$/m.exec(content.trim());
  if (m === null) return {};
  return { GIT_DIR: `${(m[1] ?? 'd').toUpperCase()}:/${m[2] ?? ''}`, GIT_WORK_TREE: ROOT };
}

const GIT_ENV = resolveGitEnv();

function git(...args: string[]): string {
  const r = spawnSync('git', args, {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ...GIT_ENV },
  });
  if (r.status !== 0) {
    const detail = (r.stderr ?? '').trim() || String(r.error ?? 'unknown');
    throw new EnvError(`git ${args.join(' ')} -> exit ${String(r.status)}: ${detail}`);
  }
  return r.stdout ?? '';
}

function parseArgs(argv: string[]): {
  base: string;
  head: string;
  worktree: boolean;
  label: string;
  out: string;
} {
  let base = 'origin/main';
  let head = 'HEAD';
  let worktree = false;
  let label = 'scripts-gates-verify';
  let out = '';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = (): string => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new ArgError(`参数 ${a} 缺值`);
      return v;
    };
    if (a === '--base') base = next();
    else if (a === '--head') head = next();
    else if (a === '--worktree') worktree = true;
    else if (a === '--label') label = next();
    else if (a === '--out') out = next();
    else if (a === '--help' || a === '-h') {
      process.stdout.write(USAGE);
      process.exit(0);
    } else throw new ArgError(`未知参数: ${a}\n${USAGE}`);
  }
  if (worktree && (argv.includes('--base') || argv.includes('--head'))) {
    throw new ArgError('--worktree 与 --base/--head 互斥（范围模式二选一）');
  }
  if (!/^[A-Za-z0-9._/-]+$/.test(label)) throw new ArgError(`--label 非法: ${label}`);
  return { base, head, worktree, label, out };
}
function countLines(text: string): number {
  if (text === '') return 0;
  const parts = text.split('\n');
  if (parts[parts.length - 1] === '') parts.pop();
  return parts.length;
}

function classify(path: string): {
  kind: 'code' | 'docs' | 'other';
  isTest: boolean;
  isWeb: boolean;
} {
  const kind =
    /\.md$/.test(path) || path.startsWith('docs/')
      ? 'docs'
      : CODE_EXT.test(path)
        ? 'code'
        : 'other';
  return { kind, isTest: TEST_PATH.test(path), isWeb: path.startsWith('apps/web/') };
}

interface ChangeSet {
  files: ChangedFile[];
  commits: number;
  numstatRaw: string;
  shortstatRaw: string;
  untracked: string[];
}

function collectChanges(base: string, head: string, worktree: boolean): ChangeSet {
  let numstatRaw: string;
  let shortstatRaw: string;
  let commits: number;
  let untracked: string[] = [];
  if (worktree) {
    numstatRaw = git('diff', '--numstat', '--no-renames', 'HEAD');
    shortstatRaw = git('diff', '--shortstat', '--no-renames', 'HEAD');
    commits = 0;
    untracked = git('ls-files', '--others', '--exclude-standard')
      .split('\n')
      .filter((s) => s !== '');
  } else {
    git('rev-parse', '--verify', `${base}^{commit}`);
    git('rev-parse', '--verify', `${head}^{commit}`);
    const anc = spawnSync('git', ['merge-base', '--is-ancestor', base, head], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, ...GIT_ENV },
    });
    if (anc.status !== 0) {
      throw new EnvError(
        `base ${base} 非 head ${head} 祖先（origin/main 可能已前移）：先 rebase；两点 diff 会混入他批反向改动污染计数`,
      );
    }
    numstatRaw = git('diff', '--numstat', '--no-renames', `${base}..${head}`);
    shortstatRaw = git('diff', '--shortstat', '--no-renames', `${base}..${head}`);
    commits = Number(git('rev-list', '--count', `${base}..${head}`).trim());
  }
  const files: ChangedFile[] = [];
  for (const line of numstatRaw.split('\n')) {
    if (line === '') continue;
    const [a, r, p] = line.split('\t');
    if (p === undefined) throw new EnvError(`numstat 行解析失败: ${line}`);
    const binary = a === '-' || r === '-';
    files.push({
      path: p,
      added: binary ? 0 : Number(a),
      removed: binary ? 0 : Number(r),
      binary,
      ...classify(p),
    });
  }
  for (const p of untracked) {
    const abs = join(ROOT, p);
    const added = existsSync(abs) ? countLines(readFileSync(abs, 'utf8')) : 0;
    files.push({ path: p, added, removed: 0, binary: false, ...classify(p) });
  }
  return { files, commits, numstatRaw, shortstatRaw, untracked };
}
/**
 * 门 6（加固门）**存在性断言**：`gate-check.sh` 必须保留 `--with-tests` 分支与 `[6/` 输出字面量。
 *
 * 目的：防「门 6 被删/被重构掉，而 gates-verify 仍绿」＝静默退化。
 * 边界：门 6 的**数值**不入本脚本基线比对（它不是基线门）；本函数只断言它**存在**。
 */
function assertGateSixPresent(): void {
  const file = join(ROOT, 'scripts/gate-check.sh');
  if (!existsSync(file)) {
    throw new EnvError('scripts/gate-check.sh 缺失：门 6 存在性断言无法执行');
  }
  const source = readFileSync(file, 'utf8');
  const missing: string[] = [];
  if (!source.includes('--with-tests')) missing.push('--with-tests 分支');
  // 用 `[6/` 而非 `[6/6]`：源码里动态输出是 `'[6/%s]'`，锚全量字面量会恒红。
  if (!source.includes('[6/')) missing.push('[6/ 输出标签');
  // 锚住**被测命令本体**，防「开关在、门被改名/缩小（如只跑某文件）」仍然绿。
  // 必须**只认执行行**：注释/printf/echo 里出现同一字符串不算（architect ③ 形态）。
  // **整串边界匹配**：`bun test scripts/tests/only-one`／`--filter` 等「缩小门」不得算通过。
  const CALL = /(^|\s)bun test scripts\/tests(\s|$)/;
  const callLines = source
    .split('\n')
    .filter((line) => !/^\s*(#|printf|echo)/.test(line))
    .filter((line) => CALL.test(line));
  if (callLines.length === 0) {
    missing.push('门 6 调用行（`bun test scripts/tests` 整串·未被注释/printf/echo 包裹）');
  }
  if (!existsSync(join(ROOT, 'scripts/tests'))) missing.push('scripts/tests 目录');
  if (missing.length > 0) {
    throw new EnvError(`门 6 存在性断言失败：缺少 ${missing.join(' / ')}`);
  }
}

function assertToolchain(): void {
  for (const p of ['node_modules/typescript', 'node_modules/@biomejs/biome']) {
    if (!existsSync(join(ROOT, p))) {
      throw new EnvError(`${p} 缺失：先 bun install --frozen-lockfile（L-060 门禁前补装）`);
    }
  }
}

function runTool(args: string[]): { exit: number; output: string } {
  const r = spawnSync(process.execPath, args, {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error !== undefined || r.status === null) {
    throw new EnvError(`bun ${args.join(' ')} 无法执行: ${String(r.error ?? 'signal killed')}`);
  }
  return { exit: r.status, output: (r.stdout ?? '') + (r.stderr ?? '') };
}

function normPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

function attribute(file: string, changed: Set<string>): { inBatch: boolean; note: string } {
  const inBatch = changed.has(file);
  if (file.startsWith('apps/web/') && !existsSync(join(ROOT, 'apps/web/node_modules'))) {
    return { inBatch, note: '环境因：apps/web 依赖未装（非码缺陷）' };
  }
  return { inBatch, note: inBatch ? '本批改动' : '存量（非本批改动文件）' };
}

function parseTscErrors(output: string, changed: Set<string>): FileError[] {
  const errors: FileError[] = [];
  for (const m of output.matchAll(/^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/gm)) {
    const file = normPath(m[1] ?? '');
    errors.push({
      file,
      line: Number(m[2]),
      code: m[4] ?? '',
      message: m[5] ?? '',
      ...attribute(file, changed),
    });
  }
  return errors;
}

function parseBiomeErrors(output: string, changed: Set<string>): FileError[] {
  const errors: FileError[] = [];
  const matches = [...output.matchAll(/^(.+?):(\d+):(\d+) (\S+) ━/gm)];
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    if (m === undefined) continue;
    const file = normPath(m[1] ?? '');
    const seg = output.slice(m.index ?? 0, matches[i + 1]?.index ?? output.length);
    const msg = (/× (.*)/.exec(seg)?.[1] ?? '(无 × 消息行)').trim();
    errors.push({
      file,
      line: Number(m[2]),
      code: m[4] ?? '',
      message: msg,
      ...attribute(file, changed),
    });
  }
  return errors;
}

function runGate(
  name: string,
  args: string[],
  changed: Set<string>,
  parse: (output: string, changed: Set<string>) => FileError[],
): GateResult {
  const { exit, output } = runTool(args);
  return {
    name,
    command: `bun ${args.join(' ')}`,
    exit,
    output,
    errors: parse(output, changed),
    skipped: '',
  };
}
interface ControlReading {
  pass: boolean;
  exit: number;
  errorTsCount: number;
  controlErrors: number;
  firstError: string;
  dirtyBefore: number;
  dirtyAfter: number;
  dirtyRestored: boolean;
  output: string;
}

/** 正控：注入类型错误 ⇒ root tsc 必须真失败且 error 归属注入文件；finally 必删 + dirty 回基线。 */
function positiveControl(): ControlReading {
  const controlAbs = join(ROOT, CONTROL_REL);
  if (existsSync(controlAbs)) throw new EnvError(`正控路径已存在，拒绝覆盖: ${CONTROL_REL}`);
  const before = git('status', '--porcelain');
  let exit = -1;
  let output = '';
  let errorTsCount = 0;
  let controlErrors = 0;
  let firstError = '';
  try {
    writeFileSync(controlAbs, CONTROL_BODY, 'utf8');
    const r = runTool(['x', 'tsc', '--noEmit']);
    exit = r.exit;
    output = r.output;
    const errLines = output.split('\n').filter((l) => l.includes('error TS'));
    errorTsCount = (output.match(/error TS\d+/g) ?? []).length;
    controlErrors = errLines.filter((l) => normPath(l).includes(CONTROL_REL)).length;
    firstError = errLines[0] ?? '';
  } finally {
    if (existsSync(controlAbs)) unlinkSync(controlAbs);
  }
  const after = git('status', '--porcelain');
  const dirtyRestored = after === before;
  const pass = exit !== 0 && errorTsCount >= 1 && controlErrors >= 1 && dirtyRestored;
  return {
    pass,
    exit,
    errorTsCount,
    controlErrors,
    firstError,
    dirtyBefore: before === '' ? 0 : before.split('\n').length,
    dirtyAfter: after === '' ? 0 : after.split('\n').length,
    dirtyRestored,
    output,
  };
}
interface Counts {
  files: number;
  added: number;
  removed: number;
  commits: number;
  tests: number;
  web: number;
  binary: number;
}

/** E-N3 独立计数：全部来自 git numstat/rev-list 解析，不读任何报告文件。 */
function independentCounts(cs: ChangeSet): Counts {
  return {
    files: cs.files.length,
    added: cs.files.reduce((s, f) => s + f.added, 0),
    removed: cs.files.reduce((s, f) => s + f.removed, 0),
    commits: cs.commits,
    tests: cs.files.filter((f) => f.isTest).length,
    web: cs.files.filter((f) => f.isWeb).length,
    binary: cs.files.filter((f) => f.binary).length,
  };
}

/** numstat 合计 vs shortstat 交叉核对（未跟踪文件不在 shortstat 内，单独剔除后比）。 */
function crossCheck(cs: ChangeSet): { ok: boolean; detail: string } {
  const un = new Set(cs.untracked);
  const tracked = cs.files.filter((f) => !un.has(f.path));
  const tAdded = tracked.reduce((s, f) => s + f.added, 0);
  const tRemoved = tracked.reduce((s, f) => s + f.removed, 0);
  const s = cs.shortstatRaw.trim();
  const sf = Number(/(\d+) files? changed/.exec(s)?.[1] ?? 0);
  const si = Number(/(\d+) insertion/.exec(s)?.[1] ?? 0);
  const sd = Number(/(\d+) deletion/.exec(s)?.[1] ?? 0);
  const ok = sf === tracked.length && si === tAdded && sd === tRemoved;
  return {
    ok,
    detail: `numstat(tracked)=${tracked.length}files/+${tAdded}/-${tRemoved} vs shortstat=${sf}files/+${si}/-${sd} ⇒ ${ok ? '一致' : '不一致（阻断）'}`,
  };
}

/** 零 apps/web 豁免的 git 自证证据（命令原文 + 空输出 + numstat grep 计数）。 */
function webExemptionEvidence(
  base: string,
  head: string,
  worktree: boolean,
  cs: ChangeSet,
): string[] {
  const rangeArgs = worktree ? ['HEAD'] : [`${base}..${head}`];
  const cmd = `git diff --name-only ${rangeArgs.join(' ')} -- apps/web`;
  const out = git('diff', '--name-only', ...rangeArgs, '--', 'apps/web').trim();
  const grepWeb = cs.numstatRaw.split('\n').filter((l) => l.includes('\tapps/web/')).length;
  const untrackedWeb = cs.untracked.filter((p) => p.startsWith('apps/web/')).length;
  return [
    `[exemption] apps/web typecheck 跳过自证（零 apps/web 改动）:`,
    `  $ ${cmd}`,
    `  output: ${out === '' ? '(empty)' : out}`,
    `  numstat grep 'apps/web/' 命中行数 = ${grepWeb}；未跟踪 apps/web 文件数 = ${untrackedWeb}`,
    `  结论: apps/web 改动数 = 0 ⇒ 豁免成立，跳过 apps/web typecheck（非静默跳过，证据在案）`,
  ];
}
function resolveOut(out: string, label: string): string {
  if (out !== '') return out;
  const outerDev = join(ROOT, '..', 'docs', 'dev');
  const baseDir = existsSync(outerDev) ? join(outerDev, 'tmp') : join(ROOT, 'docs', 'dev', 'tmp');
  return join(baseDir, label, 'gates.log');
}

function errorSummary(g: GateResult, log: string[]): void {
  const byFile = new Map<string, FileError[]>();
  for (const er of g.errors) {
    const list = byFile.get(er.file) ?? [];
    list.push(er);
    byFile.set(er.file, list);
  }
  for (const [file, errs] of byFile) {
    const first = errs[0];
    log.push(
      `  [归属] ${file}: ${errs.length} errors [${first?.note ?? ''}] 首错: ${first?.code ?? ''} ${first?.message ?? ''}`,
    );
  }
}

/** 三门禁 + 零测试断言 + apps/web 豁免/加跑 + 正控；返回阻断码（0/1）。 */
function verifyGates(
  cs: ChangeSet,
  args: ReturnType<typeof parseArgs>,
  say: (s: string) => void,
  log: string[],
): number {
  let code = 0;
  const changed = new Set(cs.files.map((f) => f.path));
  // 宪法04（zero-test）在**门 6 引入后**的边界：`scripts/tests/**` 是门 6 的测试容器，
  // 由 `gate-check --with-tests` 管理；其余位置仍维持 zero-test（用户裁＋main 预批门禁变更）。
  const testFiles = cs.files.filter((f) => f.isTest && !f.path.startsWith('scripts/tests/'));
  const webFiles = cs.files.filter((f) => f.isWeb);
  say(
    `[gate] zero-test（宪法04·scripts/tests 由门 6 管理）EXIT ${testFiles.length === 0 ? 0 : 1}（test/spec 文件=${testFiles.length}）`,
  );
  if (testFiles.length > 0) {
    code = 1;
    for (const f of testFiles) log.push(`  违反宪法04: ${f.path}`);
  }
  const gates: GateResult[] = [
    runGate('root tsc --noEmit', ['x', 'tsc', '--noEmit'], changed, parseTscErrors),
    runGate(
      'examples tsc -p examples --noEmit',
      ['x', 'tsc', '-p', 'examples', '--noEmit'],
      changed,
      parseTscErrors,
    ),
  ];
  const codeFiles = cs.files
    .filter((f) => f.kind === 'code' && existsSync(join(ROOT, f.path)))
    .map((f) => f.path);
  gates.push(
    codeFiles.length === 0
      ? {
          name: 'biome check <改动 code 文件>',
          command: 'bun x @biomejs/biome check（空集）',
          exit: 0,
          output: '',
          errors: [],
          skipped: '改动 code 文件集为空 ⇒ 跳过，空集通过显式记录',
        }
      : runGate(
          'biome check <改动 code 文件>',
          ['x', '@biomejs/biome', 'check', ...codeFiles],
          changed,
          parseBiomeErrors,
        ),
  );
  if (webFiles.length === 0) {
    for (const l of webExemptionEvidence(args.base, args.head, args.worktree, cs)) say(l);
  } else {
    say(
      `[apps/web] 改动=${webFiles.length} ⇒ 不豁免：加跑 apps/web typecheck；build:web 需另窗（merge 串行独立窗，本脚本不执行 build:web）`,
    );
    gates.push(
      runGate(
        'apps/web typecheck',
        ['run', '--cwd', 'apps/web', 'typecheck'],
        changed,
        parseTscErrors,
      ),
    );
  }
  for (const g of gates) {
    say(
      `[gate] ${g.name} EXIT ${g.exit}${g.skipped === '' ? '' : `（${g.skipped}）`} | $ ${g.command}`,
    );
    if (g.exit !== 0) code = 1;
    errorSummary(g, log);
    log.push(`[output ${g.name}]\n${g.output}`);
  }
  const ctl = positiveControl();
  say(
    `[正控] ${ctl.pass ? 'PASS' : 'FAIL'} | tsc EXIT ${ctl.exit} | error TS 条数=${ctl.errorTsCount} | 归属注入文件=${ctl.controlErrors} | dirty ${ctl.dirtyBefore}→${ctl.dirtyAfter} restored=${ctl.dirtyRestored}`,
  );
  say(`[正控] 首错: ${ctl.firstError}`);
  if (!ctl.pass) code = 1;
  log.push(`[正控 output]\n${ctl.output}`);
  return code;
}
function main(): number {
  const args = parseArgs(process.argv.slice(2));
  const log: string[] = [];
  const say = (s: string): void => {
    log.push(s);
    console.log(s);
  };
  let code = 0;
  try {
    assertToolchain();
    assertGateSixPresent();
    const cs = collectChanges(args.base, args.head, args.worktree);
    const counts = independentCounts(cs);
    const range = args.worktree ? 'worktree(vs HEAD，含未跟踪)' : `${args.base}..${args.head}`;
    say(`gates-verify | range=${range} | label=${args.label} | at=${new Date().toISOString()}`);
    say(
      `[E-N3 独立计数] files=${counts.files} +${counts.added} -${counts.removed} commits=${counts.commits} test=${counts.tests} apps/web=${counts.web} binary=${counts.binary}（源=git numstat/shortstat/rev-list，未读任何报告文件）`,
    );
    log.push(
      `[E-N3 raw] numstat:\n${cs.numstatRaw}[E-N3 raw] shortstat: ${cs.shortstatRaw.trim() || '(empty)'}\n[E-N3 raw] rev-list --count ${range} = ${counts.commits}`,
    );
    const cross = crossCheck(cs);
    say(`[计数核对] ${cross.detail}`);
    if (!cross.ok) code = 1;
    if (verifyGates(cs, args, say, log) !== 0) code = 1;
    say(
      `[判定] ${code === 0 ? 'ALL GREEN' : 'FAIL'}（阻断性：任一门禁/正控/断言/计数核对失败 ⇒ exit 1；参数/环境错误 ⇒ exit 2）`,
    );
  } catch (e) {
    const msg = e instanceof Error ? (e.stack ?? e.message) : String(e);
    say(`[${e instanceof ArgError ? '参数' : '环境'}] ${msg}`);
    code = 2;
  }
  const out = resolveOut(args.out, args.label);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${log.join('\n')}\n`, 'utf8');
  console.log(`[log] ${out}`);
  return code;
}

process.exit(main());
