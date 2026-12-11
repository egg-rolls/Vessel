#!/usr/bin/env bash
# q-tree-dev-drift A1/A2/A4：共享树内 build/gate/取证前强制断言 porcelain=0 ∧ HEAD==main。
# A1 拒跑：porcelain≠0 或 HEAD≠main ⇒ 退出码 1 + 打印差异计数（不许继续）。
# A2 正控：porcelain=0 ∧ HEAD==main ⇒ 放行（退出码 0）。
# A4 回执：任何通过/拒绝都打印 HEAD + porcelain 计数字段。
# 用法：scripts/tree-guard.sh [--quiet]   退出 0=放行 1=拒跑 2=环境错
# 语义写死：porcelain=0 ＝确实干净（不是「没检查」）。
set -uo pipefail
top=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "tree-guard: not a git repo" >&2; exit 2; }
cd "$top" || exit 2
head_sha=$(git rev-parse HEAD 2>/dev/null) || { echo "tree-guard: cannot read HEAD" >&2; exit 2; }
main_sha=$(git rev-parse refs/heads/main 2>/dev/null || git rev-parse origin/main 2>/dev/null || echo "")
branch=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo "?")
porc=$(git status --porcelain | wc -l | tr -d ' ')
reason=()
if [ "$porc" != "0" ]; then reason+=("porcelain=$porc (tree dirty)"); fi
if [ -z "$main_sha" ]; then reason+=("main ref unreadable"); 
elif [ "$head_sha" != "$main_sha" ]; then reason+=("HEAD≠main (HEAD=${head_sha:0:9} main=${main_sha:0:9})"); fi
if [ "${#reason[@]}" -ne 0 ]; then
  echo "REFUSE(build/gate/evidence): tree NOT aligned — ${reason[*]}" >&2
  echo "  HEAD=$head_sha main=$main_sha branch=$branch porcelain=$porc" >&2
  git status --porcelain | head -40 >&2
  # 差异计数（porcelain=v1 两字符语义：X=索引态 Y=工作区态；??=未跟踪）。
  # 今日头号病「0≠没有」：禁止「合计为0而porcelain≠0」自相矛盾输出——拿不到即
  # counts=unavailable(reason)，绝不印 0（product-manager A4 判据）。
  counts=$(git status --porcelain=v1 | awk '
    BEGIN { m=0; s=0; u=0; tot=0 }
    {
      tot++
      x=substr($0,1,1); y=substr($0,2,1)
      if (x=="?" && y=="?") { u++; next }
      if (x=="!" && y=="!") { next }
      if (x!=" ") s++
      if (y!=" ") m++
    }
    END {
      if (tot==0) { print "modified=0 staged=0 untracked=0"; exit }
      if (m+s+u==0) { printf "counts=unavailable(porcelain=%d but unclassified)\n", tot; exit }
      printf "modified=%d staged=%d untracked=%d\n", m, s, u
    }')
  echo "  diff-count: $counts" >&2
  echo "  → run scripts/tree-sync.sh to back up + sync to HEAD, then retry." >&2
  exit 1
fi
if [ "${1:-}" != "--quiet" ]; then
  echo "OK: tree aligned — HEAD=$head_sha == main, porcelain=0, branch=$branch"
fi
exit 0
