#!/usr/bin/env bash
# q-evidence-landing 验收 A1–A5（**真跑**·scratch 仓放 TEMP 下·禁碰共享树/生产）
# 用法：bash scripts/tests/tree-sync-backup-dir-evidence.sh [--script <path>]
set -uo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd)
TARGET="$HERE/tree-sync.sh"
COUNTS="$HERE/tree-counts.sh"
[ "${1:-}" = "--script" ] && TARGET=$2
TEMP_ROOT=$(cd "$HERE/../../../.." && pwd)/TEMP
[ -d "$TEMP_ROOT" ] || TEMP_ROOT=/mnt/d/Application/APP/Vessel/TEMP
BASE="$TEMP_ROOT/scratch/backup-dir-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$BASE" || exit 1

PASS=0; FAIL=0
ok() { PASS=$((PASS+1)); echo "  RESULT: PASS ($1)"; }
bad() { FAIL=$((FAIL+1)); echo "  RESULT: FAIL ($1)"; }

newrepo() {
  local d=$1
  mkdir -p "$d/scripts"
  cp "$TARGET" "$d/scripts/tree-sync.sh"
  cp "$COUNTS" "$d/scripts/tree-counts.sh"
  git -C "$d" init -q
  git -C "$d" symbolic-ref HEAD refs/heads/main
  git -C "$d" config user.email a@example.com
  git -C "$d" config user.name a
  printf 'one\n' > "$d/a.txt"
  git -C "$d" add -A && git -C "$d" commit -qm c1
  C1=$(git -C "$d" rev-parse HEAD)
  printf 'one\ntwo\n' > "$d/a.txt"
  printf 'b\n' > "$d/b.txt"
  git -C "$d" add -A && git -C "$d" commit -qm c2
}

run() { local d=$1; shift; OUT=$(cd "$d" && bash scripts/tree-sync.sh "--repo=$d" "$@" 2>&1); RC=$?; }

echo "== q-evidence-landing 证据  script=$TARGET"
echo "== $(date -u +%Y-%m-%dT%H:%M:%SZ)  scratch=$BASE"

echo
echo "### A1 默认落点在 TEMP 下（无 /tmp、无 /mnt/d/tmp）且文件有大小"
D="$BASE/a1"; newrepo "$D"
printf 'one\ntwo\nWIP-marker\n' > "$D/a.txt"
run "$D" "--prev-head=$C1"
BKP=$(printf '%s\n' "$OUT" | sed -n 's/^BACKUP: tracked changes saved → \(.*\) ([0-9]* lines.*/\1/p')
echo "--- BACKUP 行原文: $(printf '%s\n' "$OUT" | grep '^BACKUP:')"
echo "--- ls -l: $(ls -l "$BKP" 2>/dev/null)"
case "$BKP" in
  /tmp/*|/mnt/d/tmp/*) echo "  ⇒ 落在作废位置"; bad "A1" ;;
  "$TEMP_ROOT"/*) [ -s "$BKP" ] && ok "A1（$BKP）" || bad "A1（文件为空）" ;;
  *) echo "  ⇒ 不在 TEMP 下：$BKP"; bad "A1" ;;
esac

echo
echo "### A2 可指定 --backup-dir；给 /tmp 或 /mnt/d/tmp 必须拒（rc≠0）且不动树"
D="$BASE/a2"; newrepo "$D"
printf 'one\ntwo\nWIP2\n' > "$D/a.txt"
CUSTOM="$BASE/a2-custom"
run "$D" "--prev-head=$C1" "--backup-dir=$CUSTOM"
IN_CUSTOM=$(ls "$CUSTOM"/*.patch 2>/dev/null | head -1)
echo "--- --backup-dir 生效: ${IN_CUSTOM:-（无）}  rc=$RC"
A_BEFORE=$(git -C "$D" diff HEAD)
run "$D" "--prev-head=$C1" "--backup-dir=/tmp/x"
RC_TMP=$RC; OUT_TMP=$OUT
run "$D" "--prev-head=$C1" "--backup-dir=/mnt/d/tmp/x"
RC_DTMP=$RC
A_AFTER=$(git -C "$D" diff HEAD)
echo "--- /tmp ⇒ rc=$RC_TMP；/mnt/d/tmp ⇒ rc=$RC_DTMP"
echo "--- 拒绝原文: $(printf '%s\n' "$OUT_TMP" | grep 'REFUSE' | head -2)"
if [ -n "$IN_CUSTOM" ] && [ "$RC_TMP" -ne 0 ] && [ "$RC_DTMP" -ne 0 ] && [ "$A_BEFORE" = "$A_AFTER" ]; then
  ok "A2"; else bad "A2"; fi

echo
echo "### A3 回执路径＝实际文件（同一字符串），且 BACKUP_DIR 前缀一致"
D="$BASE/a3"; newrepo "$D"
printf 'one\ntwo\nWIP3\n' > "$D/a.txt"
run "$D" "--prev-head=$C1"
BKP3=$(printf '%s\n' "$OUT" | sed -n 's/^BACKUP: tracked changes saved → \(.*\) ([0-9]* lines.*/\1/p')
BDIR=$(printf '%s\n' "$OUT" | sed -n 's/^BACKUP_DIR=//p')
echo "--- BACKUP=$BKP3"
echo "--- BACKUP_DIR=$BDIR"
if [ -f "$BKP3" ] && [ "$(dirname "$BKP3")" = "$BDIR" ]; then ok "A3"; else bad "A3"; fi

echo
echo "### A4 内容寻址不退化：两次运行 basename 相同（--i-know 才能跨次匹配）"
D="$BASE/a4"; newrepo "$D"
printf 'one\ntwo\nWIP4\n' > "$D/a.txt"
run "$D" "--prev-head=$C1"; B1=$(basename "$(printf '%s\n' "$OUT" | sed -n 's/^BACKUP: tracked changes saved → \(.*\) ([0-9]* lines.*/\1/p')")
run "$D" "--prev-head=$C1"; B2=$(basename "$(printf '%s\n' "$OUT" | sed -n 's/^BACKUP: tracked changes saved → \(.*\) ([0-9]* lines.*/\1/p')")
echo "--- basename1=$B1  basename2=$B2"
[ -n "$B1" ] && [ "$B1" = "$B2" ] && ok "A4" || bad "A4"

echo
echo "### A5 实现里不存在「以 /tmp 或 /mnt/d/tmp 为默认备份根」的可执行语句"
echo "--- grep -nE '/mnt/d/tmp|/tmp/' 命中（含注释与拒绝分支）："
grep -nE "/mnt/d/tmp|/tmp/" "$TARGET" | sed 's/^/    /'
DEFAULT_BAD=$(grep -nE '^[[:space:]]*(bkdir|BACKUP_DIR)=.*(/mnt/d/tmp|/tmp/)' "$TARGET" | grep -v 'REFUSE' || true)
echo "--- 可执行的默认值命中：${DEFAULT_BAD:-（无）}"
[ -z "$DEFAULT_BAD" ] && ok "A5" || bad "A5"

echo
echo "=================================================================="
echo "SUMMARY: PASS=$PASS FAIL=$FAIL  (A1/A2/A3/A4/A5)  scratch=$BASE"
[ "$FAIL" -eq 0 ] || exit 1
