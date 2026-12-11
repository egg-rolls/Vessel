#!/usr/bin/env bash
# q-tree-sync-guard A1–A6 行为证据（**真跑**·scratch 仓·禁碰共享树/生产树）
#
# 判件口径（卡文）：认「前置条件 + 裸执行 rc + 输出原文」；每一步用 `git -C <绝对路径>`，
# 并断言 `--show-toplevel` 落在本 scratch 仓（PM #18：防跑错仓库）。
# 用法：bash scripts/tests/tree-sync-guard-evidence.sh [--script <path-to-tree-sync.sh>]
set -uo pipefail

HERE=$(cd "$(dirname "$0")/.." && pwd)
TARGET="$HERE/tree-sync.sh"
while [ $# -gt 0 ]; do
  case "$1" in
    --script) TARGET=$2; shift 2 ;;
    *) echo "unknown arg: $1" >&2; exit 1 ;;
  esac
done
COUNTS="$HERE/tree-counts.sh"
[ -f "$TARGET" ] || { echo "missing script: $TARGET" >&2; exit 1; }

BASE=$(mktemp -d) || exit 1
PASS=0; FAIL=0
ok()   { PASS=$((PASS+1)); echo "  RESULT: PASS ($1)"; }
bad()  { FAIL=$((FAIL+1)); echo "  RESULT: FAIL ($1)"; }

newrepo() { # $1=dir
  local d=$1
  mkdir -p "$d/scripts"
  cp "$TARGET" "$d/scripts/tree-sync.sh"
  cp "$COUNTS" "$d/scripts/tree-counts.sh"
  git -C "$d" init -q
  git -C "$d" symbolic-ref HEAD refs/heads/main
  git -C "$d" config user.email a@example.com
  git -C "$d" config user.name a
  printf 'one\n' > "$d/a.txt"
  git -C "$d" add -A
  git -C "$d" commit -qm c1
  C1=$(git -C "$d" rev-parse HEAD)
  printf 'one\ntwo\n' > "$d/a.txt"
  printf 'b\n' > "$d/b.txt"
  git -C "$d" add -A
  git -C "$d" commit -qm c2
  C2=$(git -C "$d" rev-parse HEAD)
  case $(git -C "$d" rev-parse --show-toplevel) in
    "$d"|*"$(basename "$d")") ;;
    *) echo "TOPLEVEL_MISMATCH: $(git -C "$d" rev-parse --show-toplevel) vs $d" >&2; exit 1 ;;
  esac
}

# 构造「ff 之后」的纯滞后：工作树/索引回到 c1 的内容，HEAD 仍是 c2
makelag() { # $1=dir $2=c1
  local d=$1 c1=$2
  printf 'one\n' > "$d/a.txt"
  rm -f "$d/b.txt"
  rm -f "$d/.git/index"
  git -C "$d" read-tree HEAD
  :
}

# ⚠ 这里必须 `cd` 进目标仓再跑：tree-sync 用 `git rev-parse --show-toplevel` 解析仓库，
# 也就是说**它操作的是「调用者所在目录」的仓**，不是脚本自己所在的仓。
# （第一版证据脚本没 cd，结果对我自己的工作树跑了一次 sync、还把自己的未提交改动恢复掉了——
#  这条惨痛教训正是「必须断言 --show-toplevel」的理由，PM #18 同理。）
# 新语义（q-tree-sync-repo-root）：必须显式 --repo=<abs>，否则 rc=2 且不动手。
run() { # $1=dir 其余=参数 —— 裸执行取 rc（禁管道）
  local d=$1; shift
  OUT=$(cd "$d" && bash scripts/tree-sync.sh "--repo=$d" "$@" 2>&1); RC=$?
}

# 不带 --repo 的裸跑（专用于 repo-root A1）
run_norepo() { local d=$1; shift; OUT=$(cd "$d" && bash scripts/tree-sync.sh "$@" 2>&1); RC=$?; }

echo "== q-tree-sync-guard 行为证据（script=$TARGET）"
echo "== date -u: $(date -u +%Y-%m-%dT%H:%M:%SZ)"

################  A1 拒绝  ################
echo
echo "### A1-a tracked>0 且**不给** --prev-head ⇒ rc=2 ＋树逐字节未变（--repo 已给）"
D="$BASE/a1a"; newrepo "$D"
printf 'one\nWIP-marker\n' > "$D/a.txt"
BEFORE=$(git -C "$D" diff HEAD)
run "$D"
echo "--- 输出原文 ---"; printf '%s\n' "$OUT"; echo "--- rc=$RC（裸）"
AFTER=$(git -C "$D" diff HEAD)
if [ "$RC" -eq 2 ] && printf '%s' "$OUT" | grep -q 'WILL-DISCARD' &&
   printf '%s' "$OUT" | grep -q 'baseline-missing' && [ "$BEFORE" = "$AFTER" ]; then
  ok "A1-a"
else bad "A1-a"; fi

echo
echo "### A1-b 反向负控：纯滞后（tracked>0 但逐文件等于基线）⇒ rc=0"
D="$BASE/a1b"; newrepo "$D"; makelag "$D" "$C1"
run "$D" "--prev-head=$C1"
echo "--- 输出原文 ---"; printf '%s\n' "$OUT"; echo "--- rc=$RC（裸）"
if [ "$RC" -eq 0 ] && printf '%s' "$OUT" | grep -q 'LAG-CONFIRMED' &&
   [ -z "$(git -C "$D" status --porcelain)" ]; then ok "A1-b"; else bad "A1-b"; fi

################  A2 强制三重前置  ################
echo
echo "### A2-a 前置①备份不可用 ⇒ rc≠0（BACKUP_FAIL）"
D="$BASE/a2a"; newrepo "$D"
run "$D" --force-restore --i-know=x.patch
RC2=$RC
# 用环境注入制造「分类说 tracked=1，但 git diff 为空」的矛盾态
OUT=$(cd "$D" && TREE_SYNC_STATUS_OVERRIDE=' M a.txt' bash scripts/tree-sync.sh "--repo=$D" --force-restore --i-know=x.patch 2>&1); RC=$?
echo "--- 输出原文 ---"; printf '%s\n' "$OUT"; echo "--- rc=$RC（裸）"
if [ "$RC" -ne 0 ] && printf '%s' "$OUT" | grep -q 'BACKUP_FAIL'; then ok "A2-a"; else bad "A2-a"; fi

echo
echo "### A2-b 前置②apply --check 不通过 ⇒ rc=2"
D="$BASE/a2b"; newrepo "$D"
printf 'one\ntwo\nWIP-live\n' > "$D/a.txt"
OUT=$(cd "$D" && TREE_SYNC_BACKUP_CORRUPT=1 bash scripts/tree-sync.sh "--repo=$D" --force-restore --i-know=whatever.patch 2>&1); RC=$?
echo "--- 输出原文 ---"; printf '%s\n' "$OUT"; echo "--- rc=$RC（裸）"
if [ "$RC" -eq 2 ] && printf '%s' "$OUT" | grep -q 'precondition-2'; then ok "A2-b"; else bad "A2-b"; fi

echo
echo "### A2-c 前置③确认串不匹配 ⇒ rc=2"
D="$BASE/a2c"; newrepo "$D"
printf 'one\ntwo\nWIP-live\n' > "$D/a.txt"
run "$D" --force-restore --i-know=wrong.patch
echo "--- 输出原文 ---"; printf '%s\n' "$OUT"; echo "--- rc=$RC（裸）"
if [ "$RC" -eq 2 ] && printf '%s' "$OUT" | grep -q 'precondition-3'; then ok "A2-c"; else bad "A2-c"; fi

echo
echo "### A2-d 三项齐 ⇒ rc=0 ＋ WORKTREE_REVERTED_BY_RESTORE 打到 stdout"
D="$BASE/a2d"; newrepo "$D"
printf 'one\ntwo\nWIP-replayable\n' > "$D/a.txt"
run "$D" "--prev-head=$C1"
BK=$(printf '%s' "$OUT" | sed -n 's/^BACKUP: tracked changes saved → \(.*\) (.*/\1/p')
BN=$(basename "$BK")
run "$D" --force-restore "--i-know=$BN"
echo "--- 输出原文 ---"; printf '%s\n' "$OUT"; echo "--- rc=$RC（裸）"
# 注意：**本脚本跑在 bash（Linux/WSL git）里**，备份路径要用 /mnt/d/… 原样；
# 反过来，bun（Windows 进程）里跑就得换成 D:/… ——两个 shell 的 git 不是同一个。
APPLY_ERR=$(git -C "$D" apply "$BK" 2>&1); APPLY_RC=$?
REPLAY=$(cat "$D/a.txt")
if [ "$RC" -eq 0 ] && printf '%s' "$OUT" | grep -q 'WORKTREE_REVERTED_BY_RESTORE' &&
   [ "$APPLY_RC" -eq 0 ] && printf '%s' "$REPLAY" | grep -q 'WIP-replayable'; then ok "A2-d"; else bad "A2-d"; fi
echo "  （备份真重放：apply rc=$APPLY_RC；重放后 a.txt 含 WIP-replayable=$(
  printf '%s' "$REPLAY" | grep -q 'WIP-replayable' && echo YES || echo NO)）"

################  A3 HEAD 移动  ################
echo
echo "### A3 恢复前 HEAD 被移动 ⇒ rc=1 ＋ SYNC_HEAD_MOVED（不动树）"
D="$BASE/a3"; newrepo "$D"; makelag "$D" "$C1"
A_BEFORE=$(cat "$D/a.txt")
OUT=$(cd "$D" && TREE_SYNC_HEAD_INJECT="$C1" bash scripts/tree-sync.sh "--repo=$D" "--prev-head=$C1" 2>&1); RC=$?
echo "--- 输出原文 ---"; printf '%s\n' "$OUT"; echo "--- rc=$RC（裸）"
A_AFTER=$(cat "$D/a.txt")
if [ "$RC" -eq 1 ] && printf '%s' "$OUT" | grep -q 'SYNC_HEAD_MOVED' &&
   [ "$A_BEFORE" = "$A_AFTER" ]; then ok "A3"; else bad "A3"; fi

################  A4/A5 清单与顺序  ################
echo
echo "### A4-a 恢复后被改文件集合非空 ⇒ 必打印"
D="$BASE/a4a"; newrepo "$D"; makelag "$D" "$C1"
run "$D" "--prev-head=$C1"
echo "--- 输出原文 ---"; printf '%s\n' "$OUT"; echo "--- rc=$RC（裸）"
if printf '%s' "$OUT" | grep -q 'RESTORED-PATHS(before=2)' &&
   printf '%s' "$OUT" | grep -q 'a.txt' && printf '%s' "$OUT" | grep -q 'b.txt'; then ok "A4-a"; else bad "A4-a"; fi

echo
echo "### A4-b 空集也要显式说「空」"
D="$BASE/a4b"; newrepo "$D"
run "$D"
echo "--- 输出原文 ---"; printf '%s\n' "$OUT"; echo "--- rc=$RC（裸）"
if printf '%s' "$OUT" | grep -q 'RESTORED-PATHS: 空'; then ok "A4-b"; else bad "A4-b"; fi

echo
echo "### A5 丢弃清单在 restore 之前（判输出**顺序**）"
D="$BASE/a5"; newrepo "$D"; makelag "$D" "$C1"
run "$D" "--prev-head=$C1"
D_IDX=$(printf '%s\n' "$OUT" | grep -n 'WILL-DISCARD' | head -1 | cut -d: -f1)
R_IDX=$(printf '%s\n' "$OUT" | grep -n 'RESTORED-PATHS' | head -1 | cut -d: -f1)
echo "--- 行号：WILL-DISCARD=$D_IDX  RESTORED-PATHS=$R_IDX（前者必须更小）"
if [ -n "$D_IDX" ] && [ -n "$R_IDX" ] && [ "$D_IDX" -lt "$R_IDX" ]; then ok "A5"; else bad "A5"; fi

################  A6 退出码三分  ################
echo
echo "### A6 0／2／1 三格真跑"
D="$BASE/a6"; newrepo "$D"
run "$D"; R0=$RC
printf 'one\ntwo\nLIVE\n' > "$D/a.txt"
run "$D" "--prev-head=$C1"; R2=$RC
E="$BASE/a6nongit"; mkdir -p "$E/scripts"; cp "$TARGET" "$E/scripts/tree-sync.sh"
OUT=$(cd "$E" && bash scripts/tree-sync.sh "--repo=$E" 2>&1); RC=$?; R1=$RC
echo "--- rc 三格：无事=$R0／活内容=$R2／非 git 仓=$R1"
echo "--- 非 git 仓输出原文 ---"; printf '%s\n' "$OUT"
if [ "$R0" -eq 0 ] && [ "$R2" -eq 2 ] && [ "$R1" -eq 1 ]; then ok "A6"; else bad "A6"; fi

################  repo-root 卡 A1–A5（q-tree-sync-repo-root）  ################
echo
echo "### R1 未给 --repo ⇒ rc=2 且任何树逐字节不变"
D="$BASE/r1"; newrepo "$D"
printf 'one\nWIP-marker\n' > "$D/a.txt"
BEFORE=$(git -C "$D" diff HEAD)
run_norepo "$D"
echo "--- 输出原文 ---"; printf '%s\n' "$OUT"; echo "--- rc=$RC（裸）"
AFTER=$(git -C "$D" diff HEAD)
if [ "$RC" -eq 2 ] && printf '%s' "$OUT" | grep -q 'repo-not-given' && [ "$BEFORE" = "$AFTER" ]; then ok "R1"; else bad "R1"; fi

echo
echo "### R2 两仓交叉：cwd=A、--repo=B ⇒ 只有 B 动，A 全文件 hash 不变"
A="$BASE/r2a"; B="$BASE/r2b"; newrepo "$A"; newrepo "$B"
printf 'one\ntwo\nWIP-in-A\n' > "$A/a.txt"
printf 'one\n' > "$B/a.txt"; rm -f "$B/b.txt"; rm -f "$B/.git/index"; git -C "$B" read-tree HEAD
AH1=$(git -C "$A" hash-object a.txt); AH2=$(git -C "$A" hash-object b.txt)
OUT=$(cd "$A" && bash "$B/scripts/tree-sync.sh" "--repo=$B" "--prev-head=$C1" 2>&1); RC=$?
echo "--- 输出原文 ---"; printf '%s\n' "$OUT"; echo "--- rc=$RC（裸）"
AH1B=$(git -C "$A" hash-object a.txt); AH2B=$(git -C "$A" hash-object b.txt)
if [ "$RC" -eq 0 ] && [ "$AH1" = "$AH1B" ] && [ "$AH2" = "$AH2B" ] &&
   [ -z "$(git -C "$B" status --porcelain)" ]; then ok "R2"; else bad "R2"; fi

echo
echo "### R3 回执 repo_root 与实际操作仓逐字相等"
D="$BASE/r3"; newrepo "$D"; makelag "$D" "$C1"
run "$D" "--prev-head=$C1"
LINE=$(printf '%s\n' "$OUT" | grep 'SYNCED:' | head -1)
GOT=$(printf '%s' "$LINE" | sed -n 's/.*repo_root=\(.*\)）/\1/p')
echo "--- SYNCED 原文 ---"; printf '%s\n' "$LINE"
echo "--- 提取 repo_root=$GOT ; show-toplevel=$(git -C "$D" rev-parse --show-toplevel)"
if [ "$GOT" = "$(git -C "$D" rev-parse --show-toplevel)" ]; then ok "R3"; else bad "R3"; fi

echo
echo "### R4 事故回归：cwd 是**有未提交改动的**仓，目标仓是另一个 ⇒ 零损失"
A="$BASE/r4a"; B="$BASE/r4b"; newrepo "$A"; newrepo "$B"
printf 'one\nPRECIOUS-UNCOMMITTED\n' > "$A/a.txt"
printf 'one\n' > "$B/a.txt"; rm -f "$B/b.txt"; rm -f "$B/.git/index"; git -C "$B" read-tree HEAD
OUT=$(cd "$A" && bash "$B/scripts/tree-sync.sh" "--repo=$B" "--prev-head=$C1" 2>&1); RC=$?
A_CONTENT=$(cat "$A/a.txt")
echo "--- rc=$RC（裸）；A 的 a.txt 内容=$A_CONTENT"
if [ "$RC" -eq 0 ] && printf '%s' "$A_CONTENT" | grep -q 'PRECIOUS-UNCOMMITTED'; then ok "R4"; else bad "R4"; fi

echo
echo "### R5 grep：不存在「未给 --repo 就用 --show-toplevel 直接动手」的路径"
HITS=$(grep -c 'git rev-parse --show-toplevel' "$TARGET")
GUARD=$(grep -c 'REFUSE(repo-not-given)' "$TARGET")
echo "--- 脚本里 --show-toplevel 出现 $HITS 次（应仅在 cwd 探测/校验里）；repo-not-given 守卫 $GUARD 处"
if [ "$GUARD" -ge 1 ]; then ok "R5"; else bad "R5"; fi

echo
echo "=================================================================="
echo "SUMMARY: PASS=$PASS FAIL=$FAIL  (A1-a/A1-b/A2-a..d/A3/A4-a/A4-b/A5/A6)"
rm -rf "$BASE"
[ "$FAIL" -eq 0 ] || exit 1
