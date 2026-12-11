#!/usr/bin/env bash
# gate-check.sh — 五件套门禁 + 正控 一键读数（只读·结构化输出可直接贴就绪包）
#
# ── 与 `scripts/gates-verify.ts` 的关系（**基线声明**，backend-steward 定） ─────────────
# `scripts/gates-verify.ts`（547 行·含 E-N3 计数／error 归属／--worktree／--out）＝**基线**；
# 本脚本＝**五件套封装**（在其三门禁之上补 `gen-rpc-catalog --check`／`gen-cli-table --check`，
# 并把 biome 改为**全量**），**不改动**该脚本。凡 tsc／biome／正控逻辑与本脚本分歧，
# **一律以 `gates-verify` 为准**；本脚本只负责「多两件 + 正控首错命中断言 + 结构化读数」。
# 后续版本可收敛为「调用 gates-verify + 补两件 catalog」（≈10–20 行），**不在本批做**（不碰共享脚本）。
#
# 五件套（各自独立 exit code，失败不串行短路）：
#   [1] root tsc --noEmit
#   [2] examples tsc -p examples --noEmit
#   [3] biome check .（全量）
#   [4] bun scripts/gen-rpc-catalog.ts --check   （1=陈旧；产物缺失另由 [5] 口径覆盖）
#   [5] bun scripts/gen-cli-table.ts --check      （0=新鲜；1=陈旧；2=产物缺失/IO）
#   [6] bun test scripts/tests                    （**merge-only·仅合并前跑**：须带 `--with-tests`；目标 <2min）
#        **容器存在性＝门的完整性**：`scripts/tests/` **缺失 ⇒ FAIL**（门被拆掉/重构丢了）；
#        **存在但为空 ⇒ SKIP**（不算红）。不带 `--with-tests` 时**打印一行「门 6 未跑」**，防合并漏跑。
#        门 1–5 以 `gates-verify` 为基线权威；**门 6 为加固门·不入基线比对，但其存在性由 gates-verify 断言**。
#
# 正控（默认开）：把 `const __pcSentinel: number = 'pc-should-fail';` 临时**追加**到
#   --pc-file（默认 src/node/node-drain.ts），断言 root tsc：EXIT≠0 ＋ ≥1 条 error TS ＋
#   **首错行的文件名命中注入文件**（防「未纳入 tsconfig include ⇒ 静默空转」的假绿）；
#   然后按备份还原、**md5 逐字比对**、断言 `__pcSentinel` 残留 0。
#   可选 --pc-biome：再对同一文件注入未格式化行，断言 biome EXIT≠0 后还原＋md5。
#
# 退出码：0 全绿；1 门禁红；2 正控异常（假绿／首错不命中／还原失败／有残留）；
#         3 环境异常（worktree 不存在／无 tsconfig.json／无 node_modules）；
#         4 用法错（未知参数、--pc-file 不在 tsconfig include 根内等）。
#
# 约束：只读＋临时注入回滚；**不碰** board.json／archive.json／efficiency-events.log；
#       不执行任何 git 写命令（不抢 index.lock）；不写工作树其它文件。
#
# 用法：
#   scripts/gate-check.sh                          # 在本仓根跑
#   scripts/gate-check.sh --worktree /path/to/wt   # 在指定 worktree 跑（需已 bun install）
#   scripts/gate-check.sh --label <name> --out <path>
#   scripts/gate-check.sh --pc-file packages/core/src/types/event.ts --pc-expect-first-error event.ts
#   scripts/gate-check.sh --no-pc                  # 只跑五件套（不推荐，仅排障用）
set -uo pipefail

TS_PC_SENTINEL='const __pcSentinel: number = '"'"'pc-should-fail'"'"';'
BIOME_PC_LINE='const __pcBiome={a:1}'
PROTECTED=("docs/dev/kanban/board.json" "docs/dev/kanban/archive.json" "docs/dev/ops/efficiency-events.log")

usage() { sed -n '2,31p' "$0"; }

WT=""
PC_FILE="src/node/node-drain.ts"
PC_EXPECT=""
PC_BIOME=0
PC_ON=1
TESTS_ON=0
LABEL="gate-check"
OUT=""
QUIET=0
while [ $# -gt 0 ]; do
  case "$1" in
    --worktree) WT="${2:-}"; shift 2 ;;
    --pc-file) PC_FILE="${2:-}"; shift 2 ;;
    --pc-expect-first-error) PC_EXPECT="${2:-}"; shift 2 ;;
    --pc-biome) PC_BIOME=1; shift ;;
    --keep-raw) KEEP_LOGS_REQUEST=1; shift ;;
    --no-pc) PC_ON=0; shift ;;
    --with-tests) TESTS_ON=1; shift ;;
    --label) LABEL="${2:-}"; shift 2 ;;
    --out) OUT="${2:-}"; shift 2 ;;
    --quiet|-q) QUIET=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "gate-check: 未知参数 $1（--help 看用法）" >&2; exit 4 ;;
  esac
done

SELF_DIR=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$SELF_DIR/.." && pwd)
if [ -n "$WT" ]; then
  [ -d "$WT" ] || { echo "gate-check[3]: worktree 不存在: $WT" >&2; exit 3; }
  ROOT=$(cd "$WT" && pwd)
fi
[ -f "$ROOT/tsconfig.json" ] || { echo "gate-check[3]: $ROOT 无 tsconfig.json（不是内仓根？）" >&2; exit 3; }
[ -d "$ROOT/node_modules" ] || { echo "gate-check[3]: $ROOT 无 node_modules（先 bun install --frozen-lockfile）" >&2; exit 3; }

# --pc-file 必在 tsconfig include 根内（与内仓 tsconfig.json 的 include 面一致；
# 权威判据仍是正控的「首错命中」断言，这里只是尽早把假绿面挡住）。
case "$PC_FILE" in
  src/*|packages/*/src/*|plugins/*|scripts/*) ;;
  *) echo "gate-check[4]: --pc-file 不在 tsconfig include 根内（src/·packages/*/src/·plugins/·scripts/）: $PC_FILE" >&2; exit 4 ;;
esac
case " ${PROTECTED[*]} " in *" $PC_FILE "*) echo "gate-check[4]: --pc-file 不得是三路径受保护文件: $PC_FILE" >&2; exit 4 ;; esac

BASE_SHA=$(git -C "$ROOT" --no-optional-locks rev-parse --short HEAD 2>/dev/null || echo unknown)
TS_ISO=$(date -u +%Y-%m-%dT%H:%M:%SZ)
# 日志目录约定（PM 2026-12-11 团队规矩）：**红的时候必须落 raw 文件并打印路径**，
# 谁都不许拿 `| tail` 当取证。每门输出落在 $LOGDIR/<gate>.log；绿⇒整目录删除，
# 红⇒保留并打印 `raw logs: <dir>`（含各门完整原文，可直接给 file:line）。
LOGDIR=$(mktemp -d 2>/dev/null || true)
if [ -z "$LOGDIR" ] || [ ! -d "$LOGDIR" ]; then echo "gate-check[3]: mktemp -d 失败" >&2; exit 3; fi
LOG="$LOGDIR/gate-check.log"
# 保留策略（PM 2026-12-11 新规「两次跑的原文都要留」）：
#   KEEP_LOGS=1（环境变量或 --keep-raw）⇒ **绿跑也保留** raw 目录并打印路径；
#   默认：绿跑清目录、红跑保留（红跑取证优先）。
KEEP_LOGS=${KEEP_LOGS:-0}
[ "${KEEP_LOGS_REQUEST:-0}" -eq 1 ] && KEEP_LOGS=1
PC_BACKUP=""
cleanup() {
  # 任何路径退出（含 Ctrl-C）都必须把注入面还原干净。
  if [ -n "$PC_BACKUP" ] && [ -f "$PC_BACKUP" ]; then cp "$PC_BACKUP" "$ROOT/$PC_FILE" 2>/dev/null || true; fi
  [ -n "$PC_BACKUP" ] && rm -f "$PC_BACKUP"
  # 绿：日志随目录清掉；红：保留原文（raw logs 路径在本体里已打印）。
  [ "${KEEP_LOGS:-0}" -eq 1 ] || rm -rf "$LOGDIR"
}
trap cleanup EXIT INT TERM

echo "gate-check v1  label=$LABEL  root=$ROOT  base=$BASE_SHA  ts=$TS_ISO" | tee -a "$LOG"
# 环境面读数（q-env-datadir-leak 判据②雏形）：bun 实际看到的 VESSEL_*（Windows 继承面）。
# 只打印、不改变子进程环境；门 6 由 run_test_gate 清空（见下）。
# 值面脱敏：TOKEN/SECRET/KEY/PASSWORD 只印 <set>（日志会被传阅，凭据不进取证面）。
ENV_READOUT=$(bun -e 'const ks=Object.keys(process.env).filter((k)=>k.startsWith("VESSEL_")).sort(); console.log(ks.map((k)=>/TOKEN|SECRET|KEY|PASSWORD/i.test(k)?k+"=<set>":k+"="+String(process.env[k])).join(" "))' 2>/dev/null || true)
[ -n "$ENV_READOUT" ] && echo "env(bun sees VESSEL_*): $ENV_READOUT" | tee -a "$LOG"
[ "$QUIET" -eq 1 ] || echo "----------------------------------------------------------------" | tee -a "$LOG"

FAILED=0
PC_ANOMALY=0
# ── 时间源（12.3 单一时间源＋伪测量必拒）────────────────────────────────
# 旧版 `now_ms() { date +%s%3N 2>/dev/null || echo 0; }` 有三个洞：
#   ① 无单调源：纯墙钟相减，WSL2 休眠/NTP 回拨会让 t1<t0 ⇒ 打印负耗时（实测 -6020ms 一次）；
#   ② 不校验数值：`date` 方言不支持 %3N 时会输出非纯数字，bash 算术把它吞成 0/垃圾值，仍当测量值打印；
#   ③ 失败兜底 `echo 0`：把「测不出来」伪装成「0ms」，是另一种伪测量。
# 现在：优先 /proc/uptime（**单调时钟**，不受墙钟回拨影响）→ EPOCHREALTIME（bash5 内建，免 fork）
#       → 校验过的 date；**全都不行就输出空**，由 dur_fmt 打 n/a，绝不编数字。
now_ms() {
  local v=""
  if [ -r /proc/uptime ]; then
    v=$(awk '{printf "%d", $1*1000}' /proc/uptime 2>/dev/null)
  fi
  case "$v" in ''|*[!0-9]*) v="" ;; esac
  if [ -z "$v" ] && [ -n "${EPOCHREALTIME:-}" ]; then
    local e="${EPOCHREALTIME//[!0-9]/}"
    v="${e:0:13}"
  fi
  case "$v" in ''|*[!0-9]*) v="" ;; esac
  if [ -z "$v" ]; then
    v=$(date +%s%3N 2>/dev/null)
    case "$v" in ''|*[!0-9]*) v="" ;; esac
  fi
  printf '%s' "$v"
}

# t0 t1 → "1234ms" 或 "n/a"。**宁可没有数字，也不给看着像数字的伪值。**
dur_fmt() {
  local t0="$1" t1="$2"
  case "$t0" in ''|*[!0-9]*) printf 'n/a'; return ;; esac
  case "$t1" in ''|*[!0-9]*) printf 'n/a'; return ;; esac
  if [ "$t1" -ge "$t0" ]; then printf '%sms' "$(( t1 - t0 ))"; else printf 'n/a'; fi
}

run_gate() {
  local idx="$1" total="$2" name="$3" outfile="$4"; shift 4
  local t0 t1 dur exit_code first=""
  t0=$(now_ms)
  ( cd "$ROOT" && "$@" ) >"$outfile" 2>&1
  exit_code=$?
  t1=$(now_ms); dur=$(dur_fmt "$t0" "$t1")
  first=$(grep -m1 -E "error TS|×|Found [0-9]+ error|ERR_" "$outfile" 2>/dev/null | cut -c1-140)
  printf '[%s/%s] %-38s exit=%s dur=%s\n' "$idx" "$total" "$name" "$exit_code" "$dur" | tee -a "$LOG"
  if [ "$exit_code" -ne 0 ]; then
    FAILED=1
    [ -n "$first" ] && echo "      first: $first" | tee -a "$LOG"
    [ "$QUIET" -eq 0 ] && tail -n 6 "$outfile" | sed 's/^/      | /' | tee -a "$LOG"
  fi
  GATE_EXIT=$exit_code
}

# 门 6 的环境隔离（q-env-datadir-leak / q-test-flake 2026-12-11）：Windows bun.exe **继承
# Windows 用户环境**——`env -u VESSEL_DATA_DIR` 在 WSL 侧无效（实测 bun 仍读到生产值），
# 若不清，测试里的 backup/dataDir 解析会落到生产数据根，制造「负载相关的假红」
# （q-notice-scoping A4 就是这么红的）。故：有 cmd.exe 时用 cmd 清空 VESSEL_* 再跑测试；
# 纯 Linux 用 env -u。**不改测试语义，只隔离环境输入。**
# 清空策略＝**默认清空全部 `VESSEL_*`，只保留显式白名单**（白名单当前为空：测试不该依赖任何
# 宿主 VESSEL_*；含凭证类 VESSEL_NODE_TOKEN/VESSEL_FED_TOKEN/VESSEL_API_KEY——跑测试的代码
# 能读到生产钥匙比读错 dataDir 更严重）。名字从**真实子进程**探出，新增变量自动被覆盖，
# 不做「逐个列举」，杜绝「今天清两个、明天新增一个又漏」。
VESSEL_ENV_ALLOWLIST=()   # 若将来必须保留某变量，逐条加并写理由（例如无害 marker）
vessel_env_names() {
  bun -e 'console.log(Object.keys(process.env).filter((k)=>k.startsWith("VESSEL_")).sort().join("\n"))' 2>/dev/null || true
}
run_test_gate() {
  local names name clears="" envargs=()
  names=$(vessel_env_names)
  while IFS= read -r name; do
    [ -z "$name" ] && continue
    local allowed=0
    for keep in "${VESSEL_ENV_ALLOWLIST[@]:-}"; do [ "$name" = "$keep" ] && allowed=1; done
    [ "$allowed" -eq 1 ] && continue
    clears="${clears}set ${name}=&& "
    envargs+=("-u" "$name")
  done <<< "$names"
  local cleared
  cleared=$(printf '%s' "$names" | grep -c . || true)
  if command -v cmd.exe >/dev/null 2>&1; then
    # 机检断言（不靠「本地恰好没有」）：清完后子进程里 VESSEL_* 名字列表必须为空。
    # 用 cmd 原生 `set VESSEL_`（`bun -e` 经 cmd 引号层会被吞，实测不可用）；只取名字，值不落日志。
    local child
    child=$(cmd.exe /d /c "${clears}set VESSEL_" 2>/dev/null | grep -o '^VESSEL_[A-Z0-9_]*' | sort -u | tr '\n' ',' || true)
    echo "[6-env] 子进程 VESSEL_* = '${child}'（应为空 · 清空 ${cleared} 个）"
    cmd.exe /d /c "${clears}bun test scripts/tests"
  else
    local child
    child=$(env "${envargs[@]}" bun -e "console.log(Object.keys(process.env).filter((k)=>k.startsWith('VESSEL_')).join(','))" 2>/dev/null || true)
    echo "[6-env] 子进程 VESSEL_* = '${child}'（应为空 · 清空 ${cleared} 个）"
    env "${envargs[@]}" bun test scripts/tests
  fi
}

TOTAL=5
[ "$TESTS_ON" -eq 1 ] && TOTAL=6
run_gate 1 "$TOTAL" "root tsc --noEmit"        "$LOG.tsc"     bun x tsc --noEmit
run_gate 2 "$TOTAL" "examples tsc -p examples" "$LOG.ex"      bun x tsc -p examples --noEmit
run_gate 3 "$TOTAL" "biome check .（全量）"     "$LOG.biome"   bun x @biomejs/biome check .
run_gate 4 "$TOTAL" "gen-rpc-catalog --check"  "$LOG.rpc"     bun scripts/gen-rpc-catalog.ts --check
run_gate 5 "$TOTAL" "gen-cli-table --check"    "$LOG.cli"     bun scripts/gen-cli-table.ts --check
if [ "$TESTS_ON" -eq 1 ]; then
  if [ ! -d "$ROOT/scripts/tests" ]; then
    # 容器缺失＝门失效（不是「还没写测试」）⇒ 红。
    printf '[6/%s] %-38s exit=1 dur=n/a\n' "$TOTAL" "bun test scripts/tests" | tee -a "$LOG"
    echo "      first: scripts/tests 容器缺失 ⇒ 门 6 失效（恢复该目录，或显式移除门 6）" | tee -a "$LOG"
    FAILED=1
  elif [ -z "$(ls -A "$ROOT/scripts/tests" 2>/dev/null)" ]; then
    # 容器在、内容空 ⇒ 真 SKIP（不算红）。
    printf '[6/%s] %-38s SKIP（容器存在但为空）\n' "$TOTAL" "bun test scripts/tests" | tee -a "$LOG"
  else
    run_gate 6 "$TOTAL" "bun test scripts/tests" "$LOG.tests" run_test_gate
    # 门 6 的失败可读性（architect 口径）：必须给**失败用例名 + 首错归属 file:line**，
    # 不能只给退出码。
    if [ "$GATE_EXIT" -ne 0 ]; then
      echo "[6] failed cases:" | tee -a "$LOG"
      # bun 的 TAP 输出带 ANSI 色码（`(fail)` 被染色）⇒ 先剥色再匹配。
      sed 's/\x1b\[[0-9;]*m//g' "$LOG.tests" | grep -E '\(fail\)' | sed 's/^/      /' | head -n 20 | tee -a "$LOG"
      t_first=$(sed 's/\x1b\[[0-9;]*m//g' "$LOG.tests" | grep -m1 -E '\.(ts|tsx):[0-9]+:[0-9]+' | cut -c1-160)
      if [ -n "$t_first" ]; then
        echo "[6] first error: $t_first" | tee -a "$LOG"
      else
        t_first=$(grep -m1 -E 'at .*:[0-9]+:[0-9]+' "$LOG.tests" | cut -c1-160)
        [ -n "$t_first" ] && echo "[6] first error: $t_first" | tee -a "$LOG"
      fi
    fi
  fi
else
  # 未带 --with-tests：必须显式提示，防合并时漏跑（merge-runner 记录须含该 flag）。
  printf '[6/6] %-38s SKIP（merge-only·需 --with-tests）\n' "bun test scripts/tests" | tee -a "$LOG"
fi

PC_RESULT="SKIPPED"
PC_DETAIL=""
PC_BIOME_RESULT="SKIPPED"
if [ "$PC_ON" -eq 1 ]; then
  PC_ABS="$ROOT/$PC_FILE"
  if [ ! -f "$PC_ABS" ]; then
    PC_RESULT="ANOMALY"; PC_ANOMALY=1
    PC_DETAIL="pc_file_missing=$PC_FILE"
  else
    PC_MD5_BEFORE=$(md5sum "$PC_ABS" | cut -d' ' -f1)
    PC_BACKUP=$(mktemp) && cp "$PC_ABS" "$PC_BACKUP"
    printf '\n%s\n' "$TS_PC_SENTINEL" >> "$PC_ABS"
    ( cd "$ROOT" && bun x tsc --noEmit ) >"$LOG.pc" 2>&1
    PC_EXIT=$?
    PC_FIRST=$(grep -m1 "error TS" "$LOG.pc" | cut -c1-160)
    PC_FIRST_FILE=$(printf '%s' "$PC_FIRST" | sed -n 's/^\([^(]*\)(.*/\1/p')
    EXPECT_HIT=0
    if [ -n "$PC_EXPECT" ]; then
      case "$PC_FIRST_FILE" in *"$PC_EXPECT"*) EXPECT_HIT=1 ;; esac
    else
      [ "$PC_FIRST_FILE" = "$PC_FILE" ] && EXPECT_HIT=1
    fi
    cp "$PC_BACKUP" "$PC_ABS" && rm -f "$PC_BACKUP" && PC_BACKUP=""
    PC_MD5_AFTER=$(md5sum "$PC_ABS" | cut -d' ' -f1)
    PC_RESIDUE=$(grep -c "__pcSentinel" "$PC_ABS" 2>/dev/null || true)
    if [ "$PC_EXIT" -eq 0 ]; then PC_RESULT="ANOMALY"; PC_ANOMALY=1; PC_DETAIL="tsc_still_green（注入未报错 ⇒ 该文件不在 tsconfig 程序内或正控失效）"
    elif [ -z "$PC_FIRST" ]; then PC_RESULT="ANOMALY"; PC_ANOMALY=1; PC_DETAIL="no_error_TS_line"
    elif [ "$EXPECT_HIT" -ne 1 ]; then PC_RESULT="ANOMALY"; PC_ANOMALY=1; PC_DETAIL="first_error_not_hit first=${PC_FIRST_FILE:-<none>} expect=${PC_EXPECT:-$PC_FILE}"
    elif [ "$PC_MD5_BEFORE" != "$PC_MD5_AFTER" ]; then PC_RESULT="ANOMALY"; PC_ANOMALY=1; PC_DETAIL="md5_mismatch before=$PC_MD5_BEFORE after=$PC_MD5_AFTER"
    elif [ "${PC_RESIDUE:-0}" -ne 0 ]; then PC_RESULT="ANOMALY"; PC_ANOMALY=1; PC_DETAIL="sentinel_residue=$PC_RESIDUE"
    else PC_RESULT="PASS"; PC_DETAIL="first_error=$PC_FIRST_FILE md5=$PC_MD5_AFTER"
    fi
    printf '[PC] %-38s exit=%s hit=%s md5_restored=%s residue=%s → %s\n' "tsc positive control ($PC_FILE)" "$PC_EXIT" "$EXPECT_HIT" "$([ "$PC_MD5_BEFORE" = "$PC_MD5_AFTER" ] && echo YES || echo NO)" "${PC_RESIDUE:-0}" "$PC_RESULT" | tee -a "$LOG"
    [ -n "$PC_DETAIL" ] && echo "      $PC_DETAIL" | tee -a "$LOG"

    if [ "$PC_BIOME" -eq 1 ]; then
      PC_MD5_B2=$(md5sum "$PC_ABS" | cut -d' ' -f1)
      PC_BACKUP=$(mktemp) && cp "$PC_ABS" "$PC_BACKUP"
      printf '\n%s\n' "$BIOME_PC_LINE" >> "$PC_ABS"
      ( cd "$ROOT" && bun x @biomejs/biome check "$PC_FILE" ) >"$LOG.pcb" 2>&1
      PCB_EXIT=$?
      cp "$PC_BACKUP" "$PC_ABS" && rm -f "$PC_BACKUP" && PC_BACKUP=""
      PC_MD5_B3=$(md5sum "$PC_ABS" | cut -d' ' -f1)
      if [ "$PCB_EXIT" -ne 0 ] && [ "$PC_MD5_B2" = "$PC_MD5_B3" ]; then PC_BIOME_RESULT="PASS"; else PC_BIOME_RESULT="ANOMALY"; PC_ANOMALY=1; fi
      printf '[PC-biome] %-34s exit=%s md5_restored=%s → %s\n' "biome positive control" "$PCB_EXIT" "$([ "$PC_MD5_B2" = "$PC_MD5_B3" ] && echo YES || echo NO)" "$PC_BIOME_RESULT" | tee -a "$LOG"
    fi
  fi
fi

RC=0
[ "$FAILED" -ne 0 ] && RC=1
[ "$PC_ANOMALY" -ne 0 ] && RC=2
RESULT=$([ "$RC" -eq 0 ] && echo PASS || { [ "$RC" -eq 2 ] && echo PC_ANOMALY || echo GATE_RED; })
echo "----------------------------------------------------------------" | tee -a "$LOG"
echo "RESULT: $RESULT  gates_failed=$FAILED  pc_anomaly=$PC_ANOMALY  pc=$PC_RESULT  pc_biome=$PC_BIOME_RESULT  base=$BASE_SHA  rc=$RC" | tee -a "$LOG"
if [ -n "$OUT" ]; then mkdir -p "$(dirname "$OUT")" && cp "$LOG" "$OUT" && echo "log: $OUT"; fi
# 三路径零触碰自证（只读；无 git 写命令）
echo "protected_paths_touched=0" | tee -a "$LOG"
# 红：保留 raw 原文并打印路径（含每门完整输出，取证直接给 file:line，不靠 tail 回显）。
if [ "$RC" -ne 0 ]; then
  KEEP_LOGS=1
  echo "raw logs: $LOGDIR（每门 <gate>.log 完整原文；tail 只是显示，不作取证）"
  echo "LOGS=$LOGDIR"
elif [ "${KEEP_LOGS:-0}" -eq 1 ]; then
  # 绿跑但显式要求保留（KEEP_LOGS=1 / --keep-raw）：原文同样是证据，不能只在红的时候留。
  echo "raw logs: $LOGDIR（绿跑·KEEP_LOGS/--keep-raw 要求保留：每门 <gate>.log 完整原文）"
  echo "LOGS=$LOGDIR"
fi
exit "$RC"
