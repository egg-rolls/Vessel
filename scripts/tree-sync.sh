#!/usr/bin/env bash
# q-tree-dev-drift A3/A4：合入 ref 前进后「树与索引同步」的单一入口（谁用都行·不允许多套）。
# A3 不丢活：检测到 staged/工作区改动 ⇒ 先备份到 patch 并打印路径，再 restore --source=HEAD
#   （禁止 reset --hard、禁止丢弃未提交改动）。今日备份 /mnt/d/tmp/shared-tree-staged-*.patch 即此形态。
# A4 回执：同步后打印 HEAD + porcelain 两字段。
# 用法：scripts/tree-sync.sh [--dry-run]
set -uo pipefail
top=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "tree-sync: not a git repo" >&2; exit 2; }
cd "$top" || exit 2
head_sha=$(git rev-parse HEAD)
branch=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo "?")
porc=$(git status --porcelain | wc -l | tr -d ' ')
backend_patch=""
if [ "$porc" != "0" ]; then
  ts=$(date -u +%Y%m%dT%H%M%SZ)
  backend_patch="/mnt/d/tmp/shared-tree-uncommitted-${ts}.patch"
  mkdir -p "$(dirname "$backend_patch")" 2>/dev/null || true
  # 备份「staged + 工作区」全部改动为可重放 patch（含新增/删除/修改）。
  git diff HEAD --binary > "$backend_patch" 2>/dev/null || true
  if [ -s "$backend_patch" ]; then
    echo "BACKUP: uncommitted changes saved → $backend_patch ($(wc -l < "$backend_patch") lines, $(wc -c < "$backend_patch") bytes)"
  else
    echo "BACKUP: no patchable diff (only untracked?) — untracked files NOT deleted; list:" 
    git ls-files --others --exclude-standard | head -20
    backend_patch="(none; untracked preserved)"
  fi
fi
if [ "${1:-}" = "--dry-run" ]; then
  echo "DRY-RUN: would restore --source=HEAD (porcelain=$porc → 0); backup=$backend_patch"
  echo "HEAD=$head_sha porcelain=$porc branch=$branch"
  exit 0
fi
# 不 reset --hard：只把 tracked 的 index/工作树对齐 HEAD；未跟踪文件一律保留。
git restore --source=HEAD --staged --worktree -- . 2>/dev/null || { echo "tree-sync: restore failed" >&2; exit 1; }
porc_after=$(git status --porcelain | wc -l | tr -d ' ')
echo "SYNCED: HEAD=$head_sha main=$(git rev-parse refs/heads/main 2>/dev/null || echo '?') branch=$branch porcelain=$porc → $porc_after"
echo "HEAD=$head_sha porcelain=$porc_after"
[ "$porc_after" = "0" ] || { echo "tree-sync: residual changes remain (untracked preserved): $porc_after" >&2; exit 1; }
exit 0
