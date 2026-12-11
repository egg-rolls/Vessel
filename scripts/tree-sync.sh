#!/usr/bin/env bash
# q-tree-dev-drift A3/A4：合入 ref 前进后「树与索引同步」的单一入口（谁用都行·不允许多套）。
#
# A3 不丢活：检测到 **tracked** 改动 ⇒ 先 `git diff HEAD --binary` 备份到 patch 并打印路径，
#   再 `git restore --source=HEAD --staged --worktree`（**禁止 reset --hard**、禁止丢弃改动）。
#   未跟踪文件一律保留（不删、不动）。
# A4 回执：同步后打印 HEAD + main + branch + porcelain 行数 + tracked=<n> untracked=<n>。
#
# 退出码（PM 2026-12-11 修订口径）：
# - 0 ＝ tracked 已对齐 HEAD；**仅有 untracked 残留也是成功**（保留是成功不是失败），
#       注记 `tracked synced·untracked preserved (N)`。
# - 1 ＝ tracked 恢复失败，或备份失败（此时可能丢活 ⇒ 必须非 0），或 tracked 仍有残留。
# - 2 ＝ 环境错（不是 git 仓 / 读 HEAD 失败）。
#
# 用法：scripts/tree-sync.sh [--dry-run]
set -uo pipefail
top=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "tree-sync: not a git repo" >&2; exit 2; }
cd "$top" || exit 2
head_sha=$(git rev-parse HEAD 2>/dev/null) || { echo "tree-sync: cannot read HEAD" >&2; exit 2; }
main_sha=$(git rev-parse refs/heads/main 2>/dev/null || echo '?')
branch=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo "?")
# 故障注入 seam（**仅自测**）：同 tree-guard——验证「分类不出 ⇒ counts=unavailable ⇒ 不静默
# 当 0 处理」这条 fail-closed 分支。
if [ -n "${TREE_SYNC_STATUS_OVERRIDE:-}" ]; then
  status_all="$TREE_SYNC_STATUS_OVERRIDE"
else
  status_all=$(git status --porcelain=v1 2>/dev/null) || { echo "tree-sync: cannot read status" >&2; exit 2; }
fi
porc=0
[ -z "$status_all" ] || porc=$(printf '%s\n' "$status_all" | wc -l | tr -d ' ')

# 计数单一口径（scripts/tree-counts.sh；分类不出 ⇒ 非 0 + counts=unavailable）。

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

before="tracked=0 untracked=0"
counts_rc=0
if [ "$porc" != "0" ]; then
  before=$(printf '%s\n' "$status_all" | counts_from_stdin)
  counts_rc=$?
fi
if [ "$counts_rc" -ne 0 ]; then
  echo "tree-sync: $before（porcelain=$porc 但分类不出·fail-closed，不印 0、不动工作树）" >&2
  exit 1
fi
tracked_before=$(printf '%s' "$before" | sed -n 's/^tracked=\([0-9][0-9]*\) untracked=.*/\1/p')

backend_patch="(none)"
if [ "${tracked_before:-0}" != "0" ] && [ -n "${tracked_before:-}" ]; then
  ts=$(date -u +%Y%m%dT%H%M%SZ)
  backend_patch="/mnt/d/tmp/shared-tree-uncommitted-${ts}.patch"
  mkdir -p "$(dirname "$backend_patch")" 2>/dev/null || true
  # 备份「staged + 工作区」的 tracked 全部改动为可重放 patch（含新增/删除/修改）。
  if ! git diff HEAD --binary > "$backend_patch" 2>/dev/null; then
    echo "BACKUP_FAIL: tracked changes could not be written to $backend_patch（不敢继续·可能丢活）" >&2
    exit 1
  fi
  if [ -s "$backend_patch" ]; then
    echo "BACKUP: tracked changes saved → $backend_patch ($(wc -l < "$backend_patch") lines, $(wc -c < "$backend_patch") bytes)"
  else
    echo "BACKUP_FAIL: tracked=$tracked_before 但 patch 为空（索引/工作树状态矛盾·停手上报）" >&2
    backend_patch="(empty)"
    exit 1
  fi
elif [ -z "${tracked_before:-}" ]; then
  echo "tree-sync: $before（porcelain=$porc 但分类不出·fail-closed）" >&2
  exit 1
fi

if [ "${1:-}" = "--dry-run" ]; then
  echo "DRY-RUN: would restore tracked --source=HEAD (porcelain=$porc); backup=$backend_patch"
  echo "HEAD=$head_sha main=$main_sha branch=$branch porcelain=$porc $before"
  exit 0
fi

# 不 reset --hard：只把 tracked 的 index/工作树对齐 HEAD；未跟踪文件一律保留。
# stderr 必须可见（PM/merge-runner 口径：失败取证靠原文，不靠猜）。并发 git 进程持有
# `.git/index.lock` 时 git 会报 `Unable to create '…/index.lock'`——此时**不是恢复失败**，
# 是「有别的 git 在跑」：正确动作＝等它结束再重跑，**绝不手删 lock、绝不 reset**。
restore_err=$(git restore --source=HEAD --staged --worktree -- . 2>&1)
restore_rc=$?
if [ "$restore_rc" -ne 0 ]; then
  case "$restore_err" in
    *index.lock*)
      echo "RESTORE_FAIL(concurrent_git): 检测到 .git/index.lock 被占用（别的 git 进程在跑）" >&2
      echo "  原文：$restore_err" >&2
      echo "  处置：等该 git 进程结束→重跑本脚本；**勿删 lock、勿 reset --hard**；备份在 $backend_patch" >&2
      ;;
    *)
      echo "RESTORE_FAIL: git restore failed（备份在 $backend_patch·可用 git apply 重放）" >&2
      echo "  原文：$restore_err" >&2
      ;;
  esac
  exit 1
fi
status_after=$(git status --porcelain=v1 2>/dev/null) || status_after=""
porc_after=0
[ -z "$status_after" ] || porc_after=$(printf '%s\n' "$status_after" | wc -l | tr -d ' ')
after="tracked=0 untracked=0"
if [ "$porc_after" != "0" ]; then
  after=$(printf '%s\n' "$status_after" | counts_from_stdin) || true
fi
tracked_after=$(printf '%s' "$after" | sed -n 's/^tracked=\([0-9][0-9]*\) untracked=.*/\1/p')
untracked_after=$(printf '%s' "$after" | sed -n 's/^tracked=[0-9][0-9]* untracked=\([0-9][0-9]*\)$/\1/p')

if [ -z "$tracked_after" ]; then
  echo "SYNCED-partial: HEAD=$head_sha main=$main_sha branch=$branch porcelain=$porc → $porc_after" >&2
  echo "  $after（分类不出·需人工核）" >&2
  exit 1
fi
if [ "$tracked_after" != "0" ]; then
  echo "RESIDUAL: HEAD=$head_sha main=$main_sha branch=$branch porcelain=$porc → $porc_after tracked=$tracked_after untracked=${untracked_after:-?}" >&2
  echo "  tracked changes still present after restore — 需要人核（备份 $backend_patch）" >&2
  exit 1
fi
# tracked 已对齐：仅 untracked 残留＝成功（保留不是失败）。
echo "SYNCED: HEAD=$head_sha main=$main_sha branch=$branch porcelain=$porc → $porc_after tracked=0 untracked=${untracked_after:-0}（tracked synced·untracked preserved (${untracked_after:-0})）"
echo "HEAD=$head_sha porcelain=$porc_after $after"
exit 0
