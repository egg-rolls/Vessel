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
if [ "$counts_rc" -ne 0 ]; then
  echo "REFUSE(build/gate/evidence): counts unavailable（fail-closed，不印 0）— $counts" >&2
  echo "  HEAD=$head_sha main=$main_sha branch=$branch porcelain=$porc" >&2
  echo "  → 无法把 porcelain 行分类成 tracked/untracked；先人工核 git status --porcelain=v1 原文。" >&2
  exit 1
fi
tracked_n=$(printf '%s' "$counts" | sed -n 's/^tracked=\([0-9][0-9]*\) untracked=.*/\1/p')
untracked_n=$(printf '%s' "$counts" | sed -n 's/^tracked=[0-9][0-9]* untracked=\([0-9][0-9]*\)$/\1/p')

print_untracked() {
  [ "${untracked_n:-0}" = "0" ] && return 0
  echo "  untracked (preserved·不阻断 build/gate，按 PM A1 口径):" >&2
  printf '%s\n' "$status_all" | awk 'substr($0,1,2)=="??"{ print "    " substr($0,4) }' | head -20 >&2
  if [ "$untracked_n" -gt 20 ]; then echo "    …（共 $untracked_n 条，仅列前 20）" >&2; fi
}

reason=()
if [ -z "$tracked_n" ]; then
  reason+=("$counts（porcelain=$porc 但分类不出·fail-closed）")
elif [ "$tracked_n" -gt 0 ]; then
  reason+=("tracked=$tracked_n dirty (tracked 内容级脏)")
fi
if [ -z "$main_sha" ]; then
  reason+=("main ref unreadable")
elif [ "$head_sha" != "$main_sha" ]; then
  reason+=("HEAD≠main (HEAD=${head_sha:0:9} main=${main_sha:0:9})")
fi
if [ "${#reason[@]}" -ne 0 ]; then
  echo "REFUSE(build/gate/evidence): tree NOT aligned — ${reason[*]}" >&2
  echo "  HEAD=$head_sha main=$main_sha branch=$branch porcelain=$porc $counts" >&2
  printf '%s\n' "$status_all" | awk 'substr($0,1,2)!="??"{ print "  " $0 }' | head -40 >&2
  print_untracked
  echo "  → run scripts/tree-sync.sh to back up + sync tracked changes to HEAD, then retry." >&2
  exit 1
fi
if [ "${1:-}" != "--quiet" ]; then
  echo "OK: tree aligned — HEAD=$head_sha == main, branch=$branch, porcelain=$porc $counts"
  if [ "${untracked_n:-0}" != "0" ]; then
    echo "  note: tracked=0 是逐行分类结果（不是没检查）；untracked 保留、构建/取证可继续。"
    print_untracked
  fi
fi
exit 0
