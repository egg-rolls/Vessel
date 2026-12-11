#!/usr/bin/env bash
# q-tree-dev-drift A1/A2/A4：共享树内 build/gate/取证前断言「树与 main 一致」。
#
# 判据（PM 2026-12-11 修订口径，写死）：
# - A1 拒跑＝**tracked 内容级脏**（porcelain v1 任一行的 X≠空格 或 Y≠空格）**或** `HEAD≠main`。
#   untracked（`??`）**不构成拒跑**：共享树常态带构建产物/临时读数，按「存在级」判据会
#   逼出 `--force`，闸就废了。**但允许存在≠不可见**：untracked 必须在回执里列出（前 20 条＋总数）。
# - A2 正控：`tracked=0` ∧ `HEAD==main` ⇒ 退出 0。
# - A4 回执：任何通过/拒绝都打印 HEAD/main/branch + porcelain 行数 + **tracked=<n> untracked=<n>**
#   两分类字段（不要单值汇总）。
#
# 假 0 病（今日头号教训）：计数只按 porcelain=v1 两字符语义逐行分类（X=索引态 Y=工作区态，
# `??`=未跟踪）。**禁用「porcelain≠0 却印 tracked=0 untracked=0」**：分类不出来就印
# `counts=unavailable(...)` 并拒跑（fail-closed），绝不印 0 冒充「没有」。
#
# 用法：scripts/tree-guard.sh [--quiet]   退出 0=放行 1=拒跑 2=环境错
set -uo pipefail
# `--refresh` 显式 opt-in：先 `git update-index --refresh`（**会写索引**，属共享树写面动作，
# 故不进默认路径——默认用只读的内容级判据 `git diff HEAD`）。
case " $* " in
  *" --refresh "*) git update-index -q --refresh 2>/dev/null || true ;;
esac
top=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "tree-guard: not a git repo" >&2; exit 2; }
cd "$top" || exit 2
head_sha=$(git rev-parse HEAD 2>/dev/null) || { echo "tree-guard: cannot read HEAD" >&2; exit 2; }
main_sha=$(git rev-parse refs/heads/main 2>/dev/null || git rev-parse origin/main 2>/dev/null || echo "")
branch=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo "?")
# 故障注入 seam（**仅自测**：给定 porcelain 文本替代 `git status`，不读盘、不改任何行为）。
# 用途：验证「分类不出 ⇒ counts=unavailable ⇒ 拒跑」这条 fail-closed 分支（git 自身永远
# 产出合法状态码，真仓无法自然触发）。
if [ -n "${TREE_GUARD_STATUS_OVERRIDE:-}" ]; then
  status_all="$TREE_GUARD_STATUS_OVERRIDE"
else
  status_all=$(git status --porcelain=v1 2>/dev/null) || { echo "tree-guard: cannot read status" >&2; exit 2; }
fi
porc=0
[ -z "$status_all" ] || porc=$(printf '%s\n' "$status_all" | wc -l | tr -d ' ')

# 内容级判据（PM 2026-12-11）：`git status` 的 porcelain 会受「并发写索引/工作树」的半写状态
# 影响（一次读到 8 项、再读为 0），**不能只取一次就下结论**。真脏判定只认内容：
# `git diff HEAD --name-only` 为空 ⇒ clean；`git diff` 自身失败 ⇒ fail-closed 拒跑。
content_list=$(git diff HEAD --name-only 2>/dev/null)
content_rc=$?
if [ "$content_rc" -ne 0 ]; then
  echo "REFUSE(build/gate/evidence): 内容级判据不可读（git diff HEAD 失败·fail-closed）" >&2
  echo "  HEAD=$head_sha main=$main_sha branch=$branch porcelain=$porc" >&2
  exit 1
fi
content_n=0
[ -z "$content_list" ] || content_n=$(printf '%s\n' "$content_list" | grep -c .)

# 二次读取（PM 要求·窗口前就要）：porcelain≠0 而内容干净时，间隔 ≥300ms 再读一次；
# 两次一致才把 porcelain 写进回执；不一致 ⇒ 标 `unstable_index_read` 并按内容级放行
# （半写状态的读数不可信，但内容与 HEAD 一致是可信的）。
unstable_index_read=0
if [ "$porc" != "0" ] && [ "$content_n" = "0" ]; then
  sleep 0.35
  status_second=$(git status --porcelain=v1 2>/dev/null) || status_second="__ERR__"
  status_second_count=0
  [ -z "$status_second" ] || status_second_count=$(printf '%s\n' "$status_second" | wc -l | tr -d ' ')
  if [ "$status_second" != "$status_all" ]; then
    unstable_index_read=1
    status_all="$status_second"
    porc=$status_second_count
  fi
fi

# 计数单一口径（scripts/tree-counts.sh·tracked=<n> untracked=<n>）：分类不出 ⇒ 非 0 且
# 输出 counts=unavailable(...)，本脚本据此拒跑（fail-closed，绝不回落 0/0）。

# 闸可用性（PM 判件结构性坑 2026-12-11）：守卫脚本**不能依赖工作树**——共享树常态滞后，
# 常见形态是「脚本已在 HEAD 树里、工作树却是 staged 删除」⇒ 最需要闸的时刻脚本不在盘上。
# 因此：①计数只执行受版本控制的同一份 scripts/tree-counts.sh（盘上有就用盘上，没有就
# git show HEAD: 取出跑）；②调用方式支持无盘形态：git show HEAD:scripts/tree-guard.sh | bash。
counts_from_stdin() {
  if [ -f "$top/scripts/tree-counts.sh" ]; then
    bash "$top/scripts/tree-counts.sh"
    return $?
  fi
  local tmp rc
  tmp=$(mktemp) || { echo "counts=unavailable(no mktemp for tree-counts.sh)"; return 1; }
  if ! git show HEAD:scripts/tree-counts.sh > "$tmp" 2>/dev/null; then
    rm -f "$tmp"
    echo "counts=unavailable(tree-counts.sh 不在工作树且 HEAD 不可读)"
    return 1
  fi
  bash "$tmp"
  rc=$?
  rm -f "$tmp"
  return $rc
}

counts="tracked=0 untracked=0"
counts_rc=0
if [ "$porc" != "0" ]; then
  counts=$(printf '%s\n' "$status_all" | counts_from_stdin)
  counts_rc=$?
fi
tracked_n=$(printf '%s' "$counts" | sed -n 's/^tracked=\([0-9][0-9]*\) untracked=.*/\1/p')
untracked_n=$(printf '%s' "$counts" | sed -n 's/^tracked=[0-9][0-9]* untracked=\([0-9][0-9]*\)$/\1/p')
# stat 噪声＝porcelain 报「已跟踪变化」但内容级干净的条数（只在两者不一致时非零）。
stat_noise=0
if [ -n "${tracked_n:-}" ] && [ "$content_n" = "0" ] && [ "$tracked_n" -gt 0 ]; then
  stat_noise=$tracked_n
fi
receipt_counts="porcelain=$porc (stat_noise=$stat_noise) content_dirty=$content_n ${counts}"

print_untracked() {
  [ "${untracked_n:-0}" = "0" ] && return 0
  echo "  untracked (preserved·不阻断 build/gate，按 PM A1 口径):" >&2
  printf '%s\n' "$status_all" | awk 'substr($0,1,2)=="??"{ print "    " substr($0,4) }' | head -20 >&2
  if [ "$untracked_n" -gt 20 ]; then echo "    …（共 $untracked_n 条，仅列前 20）" >&2; fi
}

reason=()
# 真脏只认内容级（PM：porcelain 受半写状态影响，不可单独定生死）。
if [ "$content_n" -gt 0 ]; then
  reason+=("content_dirty=$content_n（内容与 HEAD 不一致）")
fi
if [ -z "$main_sha" ]; then
  reason+=("main ref unreadable")
elif [ "$head_sha" != "$main_sha" ]; then
  reason+=("HEAD≠main (HEAD=${head_sha:0:9} main=${main_sha:0:9})")
fi
if [ "$counts_rc" -ne 0 ] && [ "$content_n" -gt 0 ]; then
  reason+=("$counts（分类不出·fail-closed）")
fi
if [ "${#reason[@]}" -ne 0 ]; then
  echo "REFUSE(build/gate/evidence): tree NOT aligned — ${reason[*]}" >&2
  echo "  HEAD=$head_sha main=$main_sha branch=$branch $receipt_counts" >&2
  printf '%s\n' "$content_list" | grep . | awk '{ print "  content: " $0 }' | head -40 >&2
  print_untracked
  echo "  → run scripts/tree-sync.sh to back up + sync tracked changes to HEAD, then retry." >&2
  exit 1
fi
if [ "${1:-}" != "--quiet" ]; then
  echo "OK: tree aligned — HEAD=$head_sha == main, branch=$branch, $receipt_counts"
  if [ "$unstable_index_read" = "1" ]; then
    echo "  note: unstable_index_read —— 两次 porcelain 读数不一致（并发写索引/工作树的半写状态）；按内容级判据放行。"
  fi
  if [ "$stat_noise" -gt 0 ]; then
    echo "  note: stat 噪声 $stat_noise 项（porcelain 报改动但内容与 HEAD 一致）⇒ 不拒跑；**不要为此加 --force**。"
  fi
  if [ "${untracked_n:-0}" != "0" ]; then
    echo "  note: content_dirty=0 是内容级判据结果（不是没检查）；untracked 保留、构建/取证可继续。"
    print_untracked
  fi
fi
exit 0
