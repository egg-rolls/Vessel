#!/usr/bin/env bash
# q-tree-dev-drift 计数单一口径：读 stdin 的 `git status --porcelain=v1` 文本 ⇒
#   `tracked=<n> untracked=<n>`
# tracked ＝ 任一 porcelain v1 行的 X（索引态）或 Y（工作区态）非空格（每路径计 1）；
# untracked ＝ `??`；`!!`（ignored，正常不出现）不计。
#
# 假 0 病（今日头号教训）：**分类不出就 fail-closed** —— 印 `counts=unavailable(<reason>)`
# 并以退出码 1 返回，**绝不印 0 冒充「没有」**。调用方（tree-guard/tree-sync）收到非 0
# 必须拒跑/拒同步，不得回落成 0/0。
#
# 用法：git status --porcelain=v1 | bash scripts/tree-counts.sh
#      （测试/故障注入：printf '  \n' | bash scripts/tree-counts.sh ⇒ counts=unavailable rc=1）
set -uo pipefail
awk '
  BEGIN { t=0; u=0; ign=0; tot=0 }
  {
    tot++
    x=substr($0,1,1); y=substr($0,2,1)
    if (x=="?" && y=="?") { u++; next }
    if (x=="!" && y=="!") { ign++; next }
    if (x!=" " || y!=" ") { t++; next }
  }
  END {
    if (tot==0) { print "tracked=0 untracked=0"; exit 0 }
    if (t+u+ign != tot) {
      printf "counts=unavailable(porcelain=%d, %d unclassified)\n", tot, tot-(t+u+ign)
      exit 1
    }
    printf "tracked=%d untracked=%d\n", t, u
    exit 0
  }'
