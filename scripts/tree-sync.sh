#!/usr/bin/env bash
# q-tree-sync-guard：合入 ref 前进后「树与索引同步」的**单一入口**（谁用都行·不允许多套）。
#
# 一句话：同步动作**只做纯滞后追赶**——一旦有人在写，就**拒绝并上报**；
# 任何强制手段都必须显式、可复原、并大声说明丢了什么。
#
# ── 判别式（PM 2026-12-11 裁定·实现与判件都按此）──────────────────────────────
# 基线＝**显式记录的 `prev_head`**（`--prev-head=<sha>`；ff 前由 upgrade receipt 记下并传进来）。
# 基线**只认显式传入的绝对 commit**：禁用引用日志与 `@{N}` 相对式（rewrite/prune 后不可信）
# ⇒ 基线不可得＝fail-closed 拒绝（宁可不动树，也不猜）。
# 逐文件比「工作树 blob」与「`prev_head:<path>` blob」：
#   * 全等      ⇒ **纯滞后**（ff 之后的工作树＝上一个提交的内容）⇒ 允许 sync（仍备份＋夹 HEAD＋打印清单）
#   * 任一不等  ⇒ **有人在写** ⇒ `exit 2` ＋路径清单 ＋**不动树** ＋上报
#
# ── 顺序（不可交换）──────────────────────────────────────────────────────────
#   ① 打印「将被丢弃的 tracked 清单」（WILL-DISCARD，**任何 restore 之前**）
#   ② 备份（内容寻址命名，先落盘；拒绝时也留着，可重放）
#   ③ 判滞后/活（基线＝显式 --prev-head）  ④ 再取 HEAD 并断言未变  ⑤ restore  ⑥ 打印被改文件集合
#   注：备份提到判别之前是**有意**的——拒绝也要留可重放备份；「先打印后判」的顺序约束不变。
#
# ── 退出码三分（保护行为不该被当成失败）──────────────────────────────────────
#   0 ＝ 无需动作／仅 untracked 残留／纯滞后已同步
#   2 ＝ **主动拒绝**（有活内容，或基线不可得）——**未动工作树**，等人工拿主意
#   1 ＝ 执行失败（环境不可用、备份失败、restore 失败、HEAD 移动、恢复后仍有残留）
#
# ── 硬边界（本脚本永不做）────────────────────────────────────────────────────
#   `reset --hard`／`clean`／删 `*.lock`／任何形式的 `-f`；untracked 文件一律保留（不删、不动）。
#
# 用法：scripts/tree-sync.sh --repo=<绝对路径> [--dry-run] [--prev-head=<sha>] [--backup-dir=<abs>]
#                            [--force-restore --i-know=<备份文件名>]
#   --repo=<abs>           **必填**：要同步的那棵树的绝对路径。不给 ⇒ `rc=2`＋提示、**绝不动手**。
#   --backup-dir=<abs>     备份落点（默认 `<repo 同级>/TEMP/evidence/backups/<ts>-<sha>/`；也可用
#                          `TREE_SYNC_BACKUP_DIR`）。**给 `/tmp` 或 `/mnt/d/tmp` 一律拒绝**（`rc≠0`）：
#                          那是「重启后就没了」的位置，判据要看的文件不能放在那儿。
#                          （q-tree-sync-repo-root：本脚本一度按「调用者 cwd」解析仓库，结果对
#                           一个**非目标仓**跑过一次 restore、抹掉未提交改动。工具不许猜仓库。）
#   --dry-run              只算不动（**仍会写备份**——备份是取证，不是动作）
#   --prev-head=<sha>      滞后/活的判别基线（ff 前的 commit；不给且有 tracked 改动 ⇒ exit 2）
#   --force-restore        显式覆盖「有人在写」的拒绝。三重前置缺一不可：
#                          ①备份存在且非空 ②`git apply --check` 通过 ③`--i-know=<备份 basename>`
#                          恢复后把被改写文件清单打到 **stdout**（WORKTREE_REVERTED_BY_RESTORE）
#
# 自测 seam（**仅自测**，生产不设）：TREE_SYNC_STATUS_OVERRIDE（伪造 status 文本）、
# TREE_SYNC_HEAD_INJECT（在测量与 restore 之间移动 HEAD，验证 SYNC_HEAD_MOVED 分支）、
# TREE_SYNC_BACKUP_CORRUPT（把备份弄坏，验证 --force-restore 的 apply --check 前置）。
set -uo pipefail

usage() {
  sed -n '2,60p' "$0" | sed 's/^# \{0,1\}//'
}

DRY_RUN=0
REPO_ARG=""
BK_DIR_ARG=""
PREV_HEAD=""
FORCE_RESTORE=0
I_KNOW=""
expect_repo=0
expect_bkdir=0
for arg in "$@"; do
  if [ "$expect_repo" = "1" ]; then
    REPO_ARG="$arg"
    expect_repo=0
    continue
  fi
  if [ "$expect_bkdir" = "1" ]; then
    BK_DIR_ARG="$arg"
    expect_bkdir=0
    continue
  fi
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --prev-head=*) PREV_HEAD="${arg#--prev-head=}" ;;
    --repo) expect_repo=1 ;;
    --backup-dir) expect_bkdir=1 ;;
    --backup-dir=*) BK_DIR_ARG="${arg#--backup-dir=}" ;;
    --repo=*) REPO_ARG="${arg#--repo=}" ;;
    --force-restore) FORCE_RESTORE=1 ;;
    --i-know=*) I_KNOW="${arg#--i-know=}" ;;
    -h|--help) usage; exit 0 ;;
    *) echo "tree-sync: unknown argument: $arg" >&2; exit 1 ;;
  esac
done
[ "$expect_repo" = "1" ] && { echo "tree-sync: --repo 缺少路径" >&2; exit 1; }
[ "$expect_bkdir" = "1" ] && { echo "tree-sync: --backup-dir 缺少路径" >&2; exit 1; }

if [ -z "$REPO_ARG" ]; then
  # 未给目标仓：**不动手**。cwd 探测只用于告诉调用者「你大概想动哪棵树」。
  cwd_probe=$(git rev-parse --show-toplevel 2>/dev/null || echo '(not a git repo)')
  echo "REFUSE(repo-not-given): 必须显式指定 --repo=<绝对路径>。" >&2
  echo "  原因：本脚本按 cwd 解析仓库时曾对**非目标仓**执行 restore、抹掉未提交改动（事故回归 A4）。" >&2
  echo "  你的 cwd 解析结果是：$cwd_probe （仅供参考，本脚本不会对它动手）" >&2
  echo "REFUSE: 未动任何工作树"
  exit 2
fi
# 路径记法适配：本脚本可能被 WSL bash 或 git-bash 调用，而两者的 `git -C` 认不同记法
# （WSL 认 /mnt/c/…，git-bash 认 C:/…）。**只做记法转换，不猜仓**：转换后仍必须被 git 解析成功。
norm_path() {
  local p=$1
  if [ -r /proc/version ] && grep -qi microsoft /proc/version 2>/dev/null; then
    case "$p" in
      [A-Za-z]:[\\/]*)
        local d
        d=$(printf '%s' "${p:0:1}" | tr 'A-Z' 'a-z')
        p="/mnt/$d/${p:3}"
        p=$(printf '%s' "$p" | tr '\\' '/')
        ;;
    esac
  fi
  printf '%s' "$p"
}
REPO_ARG=$(norm_path "$REPO_ARG")
top=$(git -C "$REPO_ARG" rev-parse --show-toplevel 2>/dev/null) || {
  echo "tree-sync: --repo=$REPO_ARG 不是可解析的 git 仓库" >&2
  exit 1
}
cd "$top" || exit 1
repo_root=$top
head_sha=$(git rev-parse HEAD 2>/dev/null) || { echo "tree-sync: cannot read HEAD" >&2; exit 1; }
main_sha=$(git rev-parse refs/heads/main 2>/dev/null || echo '?')
branch=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo "?")
if [ -n "${TREE_SYNC_STATUS_OVERRIDE:-}" ]; then
  status_all="$TREE_SYNC_STATUS_OVERRIDE"
else
  status_all=$(git status --porcelain=v1 2>/dev/null) || { echo "tree-sync: cannot read status" >&2; exit 1; }
fi
porc=0
[ -z "$status_all" ] || porc=$(printf '%s\n' "$status_all" | wc -l | tr -d ' ')

# 计数单一口径（scripts/tree-counts.sh）。守卫脚本不能依赖工作树：共享树常态滞后，
# 常见形态是「脚本已在 HEAD 树里、工作树却是 staged 删除」⇒ 最需要闸的时刻脚本不在盘上。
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

# 被改动的 **tracked** 路径清单（untracked=`??` 不算：它们一律保留）。
tracked_paths() {
  printf '%s\n' "${status_all:-}" | awk 'NF>=2 && substr($0,1,2) != "??" {
    p = $0
    sub(/^.../, "", p)
    print p
  }' | sed 's/^"//; s/"$//'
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
untracked_before=$(printf '%s' "$before" | sed -n 's/^tracked=[0-9][0-9]* untracked=\([0-9][0-9]*\)$/\1/p')
if [ -z "${tracked_before:-}" ]; then
  echo "tree-sync: $before（porcelain=$porc 但分类不出·fail-closed）" >&2
  exit 1
fi

# ── ① 任何 restore 之前：先打印「将被丢弃的 tracked 清单」（A5·顺序不可换）──
discard_list=""
if [ "$tracked_before" != "0" ]; then
  discard_list=$(tracked_paths)
  echo "WILL-DISCARD(tracked=$tracked_before):"
  printf '%s\n' "$discard_list" | sed 's/^/  - /'
  echo "  备份先落盘后才会 restore；untracked 一律保留。"
fi

# ── ② 备份（先落盘：拒绝也要留可重放备份）（在任何 restore 之前；备份失败＝可能丢活 ⇒ exit 1）──
# 名字**内容寻址**（`<git hash-object of patch>`）：同样内容的两次运行得到同名备份 ⇒
# 操作者从第一次拒绝回执里拿到的 basename，第二次 `--i-know=` 就能匹配（否则确认串永远对不上）。
backend_patch="(none)"
if [ "$tracked_before" != "0" ]; then
  # 落点解析（q-evidence-landing）：显式参数 > 环境变量 > 默认 TEMP/evidence/backups/<ts>-<sha>。
  # **/tmp 与 /mnt/d/tmp 一律拒绝**：重启后就不在的位置不许当证据（PM 裁·无例外）。
  raw_bkdir="${BK_DIR_ARG:-${TREE_SYNC_BACKUP_DIR:-}}"
  if [ -z "$raw_bkdir" ]; then
    ts_dir=$(date -u +%Y%m%dT%H%M%SZ)
    bkdir="${top}/../TEMP/evidence/backups/${ts_dir}-$(printf '%s' "$head_sha" | cut -c1-8)"
  else
    bkdir="$raw_bkdir"
  fi
  case "$bkdir" in
    /tmp|/tmp/*|/mnt/d/tmp|/mnt/d/tmp/*)
      echo "REFUSE(backup-dir-ephemeral): 备份落点 '$bkdir' 位于 /tmp 或 /mnt/d/tmp —— 重启即失，不能当证据。" >&2
      echo "  请改用 --backup-dir=<TEMP 下的绝对路径> 或 TREE_SYNC_BACKUP_DIR；默认落点＝<repo 同级>/TEMP/evidence/backups/<ts>-<sha>/" >&2
      exit 2
      ;;
  esac
  if ! mkdir -p "$bkdir"; then
    echo "BACKUP_FAIL: 无法创建备份目录 $bkdir（不敢继续·可能丢活）" >&2
    exit 1
  fi
  # 规范化（去掉 `..` 段）：回执里的路径要能**逐字**被读者 `ls`，不许留 `a/../TEMP` 这种形状。
  bkdir=$(cd "$bkdir" 2>/dev/null && pwd -P) || bkdir=$(cd "$bkdir" && pwd)
  tmp_patch=$(mktemp) || { echo "BACKUP_FAIL: mktemp 失败（不敢继续·可能丢活）" >&2; exit 1; }
  if ! git diff HEAD --binary > "$tmp_patch" 2>/dev/null; then
    rm -f "$tmp_patch"
    echo "BACKUP_FAIL: tracked changes could not be written（不敢继续·可能丢活）" >&2
    exit 1
  fi
  if [ ! -s "$tmp_patch" ]; then
    rm -f "$tmp_patch"
    echo "BACKUP_FAIL: tracked=$tracked_before 但 patch 为空（索引/工作树状态矛盾·停手上报）" >&2
    exit 1
  fi
  if [ -n "${TREE_SYNC_BACKUP_CORRUPT:-}" ]; then
    # 仅自测：把备份弄坏，验证 --force-restore 的 apply --check 前置会拒
    printf '\n@@ -999,1 +999,1 @@\n-bogus\n+bogus\n' >> "$tmp_patch"
  fi
  patch_hash=$(git hash-object "$tmp_patch" 2>/dev/null || echo "nohash$$")
  backend_patch="${bkdir}/shared-tree-uncommitted-${patch_hash}.patch"
  if ! mv -f "$tmp_patch" "$backend_patch" 2>/dev/null; then
    rm -f "$tmp_patch"
    echo "BACKUP_FAIL: 无法落盘到 $backend_patch（不敢继续·可能丢活）" >&2
    exit 1
  fi
  echo "BACKUP: tracked changes saved → $backend_patch ($(wc -l < "$backend_patch") lines, $(wc -c < "$backend_patch") bytes)"
  echo "BACKUP_DIR=$bkdir"
fi

# ── ③ 滞后 vs 活内容 ──
lag_only=0
if [ "$tracked_before" != "0" ]; then
  live_list=""
  if [ -z "$PREV_HEAD" ]; then
    echo "REFUSE(baseline-missing): tracked=$tracked_before 有改动，但未给 --prev-head=<sha>。" >&2
    echo "  基线必须显式传入（绝对 commit；**禁用引用日志、禁用 @{N} 相对式**）；基线不可得 ⇒ 不猜、不动树。" >&2
    echo "  处置：ff 前把 prev_head 记进 receipt，再执行 tree-sync --prev-head=<prev_head>；确需覆盖 ⇒ --force-restore --i-know=<备份 basename>。" >&2
    if [ "$FORCE_RESTORE" = "1" ]; then
      echo "  （已给 --force-restore：按下面三重前置判定）"
    else
      echo "REFUSE: 未动工作树（porcelain=$porc tracked=$tracked_before）"
      exit 2
    fi
  elif ! git cat-file -e "${PREV_HEAD}^{commit}" 2>/dev/null; then
    echo "REFUSE(baseline-invalid): --prev-head=$PREV_HEAD 不是本仓可解析的 commit。" >&2
    if [ "$FORCE_RESTORE" != "1" ]; then
      echo "REFUSE: 未动工作树（porcelain=$porc tracked=$tracked_before）"
      exit 2
    fi
  else
    while IFS= read -r f; do
      [ -z "$f" ] && continue
      # 两侧都缺（基线里没有该文件、工作树也删了/没有）⇒ 视为一致：统一用 ABSENT 哨兵，
      # 否则 'MISSING' 与 'ABSENT' 两个失败串会互不相等，把纯滞后误判成「有人在写」。
      wt_blob=$(git hash-object -- "$f" 2>/dev/null) || wt_blob='ABSENT'
      prev_blob=$(git rev-parse "$PREV_HEAD:$f" 2>/dev/null) || prev_blob='ABSENT'
      if [ "$wt_blob" != "$prev_blob" ]; then
        live_list="${live_list}${f}"$'\n'
      fi
    done <<EOF
$discard_list
EOF
    if [ -z "$live_list" ]; then
      lag_only=1
      echo "LAG-CONFIRMED: $tracked_before 个 tracked 改动逐文件等于基线 $PREV_HEAD 的 blob ⇒ 纯滞后追赶（可安全 sync）"
    elif [ "$FORCE_RESTORE" != "1" ]; then
      live_count=$(printf '%s' "$live_list" | grep -c .)
      echo "REFUSE(live-content): 下列 tracked 文件与基线 $PREV_HEAD **不一致**（有人在写）：" >&2
      printf '%s' "$live_list" | sed 's/^/  - /' >&2
      echo "  未动工作树；untracked 保留。确需覆盖 ⇒ --force-restore --i-know=<备份 basename>（三重前置）。" >&2
      echo "REFUSE: 未动工作树（porcelain=$porc tracked=$tracked_before live=$live_count）"
      exit 2
    else
      echo "FORCE-OVERRIDE: 有人在写（$(printf '%s' "$live_list" | grep -c .) 个文件），按 --force-restore 显式覆盖"
    fi
  fi
fi

# ── ③b --force-restore 三重前置 ──
if [ "$FORCE_RESTORE" = "1" ]; then
  if [ "$tracked_before" = "0" ]; then
    echo "FORCE-NOOP: 没有 tracked 改动，无需 --force-restore（未动树）"
    echo "HEAD=$head_sha main=$main_sha branch=$branch porcelain=$porc $before repo_root=$repo_root"
    exit 0
  fi
  if [ ! -s "$backend_patch" ]; then
    echo "FORCE_REFUSE(precondition-1): 备份不存在或为空（$backend_patch）⇒ 不动树" >&2
    exit 2
  fi
  # ② 备份可重放：备份是「工作树相对 HEAD」的差，此刻工作树**已含**这些改动，
  #    所以正向 apply --check 会因「已应用」而失败；**正向或反向任一通过**即证明补丁与当前树
  #    精确互逆（既可重放、也没多记东西）。两者都不过 ⇒ 备份不可信，拒绝。
  if ! git apply --check "$backend_patch" 2>/dev/null &&
     ! git apply --check -R "$backend_patch" 2>/dev/null; then
    echo "FORCE_REFUSE(precondition-2): git apply --check（正/反向）均未通过（备份不可重放：$backend_patch）⇒ 不动树" >&2
    exit 2
  fi
  if [ -z "$I_KNOW" ] || [ "$I_KNOW" != "$(basename "$backend_patch")" ]; then
    echo "FORCE_REFUSE(precondition-3): 确认串不匹配。需 --i-know=$(basename "$backend_patch") ⇒ 不动树" >&2
    exit 2
  fi
  echo "FORCE-PRECONDITIONS: ①备份可读 ②apply --check 通过 ③确认串匹配 ⇒ 允许强制恢复"
fi

if [ "$DRY_RUN" = "1" ]; then
  echo "DRY-RUN: would restore tracked --source=HEAD (porcelain=$porc tracked=$tracked_before lag_only=$lag_only); backup=$backend_patch"
  echo "HEAD=$head_sha main=$main_sha branch=$branch porcelain=$porc $before repo_root=$repo_root"
  exit 0
fi

# ── ④ 恢复前再取一次 HEAD 并断言未变（A3）──
if [ -n "${TREE_SYNC_HEAD_INJECT:-}" ]; then
  # 仅自测：模拟并发 ref 移动
  git update-ref HEAD "$TREE_SYNC_HEAD_INJECT" 2>/dev/null || true
fi
head_now=$(git rev-parse HEAD 2>/dev/null || echo '?')
if [ "$head_now" != "$head_sha" ]; then
  echo "SYNC_HEAD_MOVED: 测量时 HEAD=$head_sha，恢复前 HEAD=$head_now ⇒ abort（未动工作树）" >&2
  echo "  并发 git/ref 移动期间不做恢复；等稳定后重跑。备份在 $backend_patch" >&2
  exit 1
fi

# ── ⑤ restore（不 reset --hard；untracked 保留）──
# stderr 必须可见（失败取证靠原文，不靠猜）。并发 git 持有 `.git/index.lock` 时 git 会报
# `Unable to create '…/index.lock'`——这不是恢复失败，是「有别的 git 在跑」：等它结束重跑，
# **绝不手删 lock、绝不 reset**。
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

# ── ⑥ 恢复后被改文件集合（A4：非空必打印；空集也要明说「空」）──
status_after=$(git status --porcelain=v1 2>/dev/null) || status_after=""
porc_after=0
[ -z "$status_after" ] || porc_after=$(printf '%s\n' "$status_after" | wc -l | tr -d ' ')
after="tracked=0 untracked=0"
if [ "$porc_after" != "0" ]; then
  after=$(printf '%s\n' "$status_after" | counts_from_stdin) || true
fi
tracked_after=$(printf '%s' "$after" | sed -n 's/^tracked=\([0-9][0-9]*\) untracked=.*/\1/p')
untracked_after=$(printf '%s' "$after" | sed -n 's/^tracked=[0-9][0-9]* untracked=\([0-9][0-9]*\)$/\1/p')
if [ "$tracked_before" != "0" ]; then
  echo "RESTORED-PATHS(before=$tracked_before):"
  printf '%s\n' "$discard_list" | sed 's/^/  - /'
  if [ "$FORCE_RESTORE" = "1" ]; then
    echo "WORKTREE_REVERTED_BY_RESTORE:"
    printf '%s\n' "$discard_list" | sed 's/^/  - /'
  fi
else
  # A4 另一半：**空集也要显式说「空」**（沉默不是「没动过」，读者无法区分）。
  echo "RESTORED-PATHS: 空（无 tracked 改动需要恢复；untracked 一律保留）"
fi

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
echo "SYNCED: HEAD=$head_sha main=$main_sha branch=$branch porcelain=$porc → $porc_after tracked=0 untracked=${untracked_after:-0}（tracked synced·untracked preserved (${untracked_after:-0})·baseline=${PREV_HEAD:-none}·lag_only=$lag_only·repo_root=$repo_root）"
echo "HEAD=$head_sha porcelain=$porc_after $after repo_root=$repo_root"
exit 0
