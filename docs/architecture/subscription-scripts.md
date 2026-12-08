---
title: 订阅脚本（doc-subscription script 源）
kind: current
triggers: [subscription script, subscription, 订阅脚本, 订阅, doc-sync, code-size, doc-lag, code-heaviness, allowlist, script source, interval, 真 timer, 空抑制, diff 去重, 首次全量, 单飞, fire-and-forget, ScriptRunner, 检测脚本, 厚重候选, 文档滞后, 确认无需改, doc-lag-marks]
paths: [plugins/context/doc-subscription/src/script.ts, plugins/context/doc-subscription/src/config.ts, plugins/context/doc-subscription/src/store.ts, plugins/context/doc-subscription/src/tool.ts, plugins/context/doc-subscription/src/hook.ts, plugins/context/doc-subscription/src/notice.ts, plugins/context/doc-subscription/src/index.ts, scripts/doc-sync.ts, scripts/code-size.ts, scripts/battery-check.ts]
---

# 订阅脚本（doc-subscription script 源）

> 通用检测脚本订阅机制（q-subscription-script P0 / P1）：被订阅的检测命令异步定时跑，
> 结果差异以环境信息投递（`vessel:notice`，scope 词见 [env-info-append-only](env-info-append-only.md)）。
> 脚本契约：**没问题就不输出，有问题输出差异/清单**；stdout 空 ⇒ 不投递（防消息爆炸）。

## 信任边界（fail-closed）

命令本体**只来自用户配置 allowlist**（`plugins.doc-subscription.config.scripts`）；模型经
`subscribe` 工具只能按名订阅已声明脚本（`source:'script'` + `name`/`names`），不能注入/修改
命令（未声明拒 `not_in_allowlist`，非法名拒 `invalid_script_name`）。argv 数组 spawn，
`shell:false`；cwd 来自用户配置（缺省装配层 agent cwd）；子进程继承 process.env（脚本是
用户信任的命令；env_allowlist 收紧留 P2）。整块配置非法 ⇒ 空清单，单条非法 ⇒ 跳过，不崩插件。

## 配置示例（可粘贴；生产启用归用户）

```yaml
plugins:
  - name: doc-subscription        # plugins 必须是数组条目形（- name: ...），map 形必撞校验，见下注
    enabled: true
    config:
      scripts:
        - name: doc-sync            # 订阅名（唯一键，[A-Za-z0-9_-]{1,64}）
          command: [bun, run, scripts/doc-sync.ts, --quiet]
          cwd: D:/Application/APP/Vessel/Vessel   # 缺省 = agent cwd
          scope: doc-lag            # 内置专词（未登记词回落 script）
        - name: code-size
          command: [bun, run, scripts/code-size.ts]
          cwd: D:/Application/APP/Vessel/Vessel
          scope: code-heaviness
        - name: my-check            # 任意用户脚本：共享兜底词 script
          command: [bun, run, scripts/my-check.ts]
          schedule: { interval_seconds: 300 }   # run（缺省）| request | interval 真 timer
          output: diff              # diff（缺省）| full
          timeout_ms: 30000         # 缺省 30s；stdout 上限 max_output_bytes 缺省 64KiB
```

**形状硬要求（防再漂移）**：`plugins` 必须是**数组条目形**（`- name: <插件名>` + `enabled` / `config`），
map 形（`plugins: doc-subscription: ...`）校验必失败——`packages/config/src/validator.ts`
「plugins must be an array」（:730-732，数组 + name 非空 + config 为对象）；canary 接线
`fleets/canary-config.yaml` doc-subscription 条目即同款正确形。裸名 `bun` 本机可 spawn
（npm root 下有真身 exe，L-072；command argv 数组直 spawn 不经 shell）。

camelCase/snake_case 双拼写；非法值回落默认；重名首条生效。canary 接线同款两条目
（doc-sync / code-size 带专词）已落 `fleets/canary-config.yaml`（外层仓，应用归 lead sync）。

## 调度与执行（kickoff / drain 分离）

- **kickoff fire-and-forget**（BeforeLlm hook 内，await 路径零子进程等待）：`run` = 每 run
  首请求；`request` = 每请求；`interval` = **真 timer**（P1 裁点变更，推翻 P0 惰性）：
  ScriptRunner 每订阅（session+name 键）setInterval，**idle 也跑**，unref 不独自撑进程；
  hook 每 run 幂等 arm（重启后首 run 重新 arm），tick 内 live 重读 allowlist/cadence，
  周期变更 tick 内幂等重 arm（同周期保留相位；idle 热改 intervalSeconds 下个 tick 即生效）。
- **单飞**：每订阅同时最多一个在飞进程（在飞 ⇒ 跳过本轮）；超时 kill（POSIX 进程组 /
  Windows taskkill /T）；stdout 超上限截断 + 标记；spawn 失败/崩溃/超时全 catch 不阻塞 run。
- **drain 每请求**（只读已完成结果，绝不等待）：结果在完成后下一个 BeforeLlm 投递（ambient）；
  run 结束才完成 ⇒ 下个 run 边界可见。结果队列内存 bounded（pending 持久化未做，重启丢一次
  可接受——检测会重跑）。
- **disarm 四路**：工具 remove / 插件 dispose / allowlist 删名或调度变更 / 本词 cadence off
  （hook 检查点 + tick live 自校验双保险，idle 热改也即时停）。**allowlist 除名 ⇒ 条目静默
  prune**（q-subscription-lifecycle B1 层①：目标已不存在且不可再订，config 除名是用户自己的
  动作无需通知；除名 ≠ cadence off——off 只是静默，条目保留）。
- **live getter**：cadence / channel / scripts / budgets / cwd / stateDir / **autoSubscribe mode**
  （B2：read 闸每次 AfterTool 读活配置，热改即时生效）每次 hook run /
  工具调用 / **自动订阅入口**（edit/write/read AfterTool）经 `deps.liveConfig()` 重新解析
  （装配 `buildPluginConfigMap` 注入，消费点同源；q-doc-subscription-hot-gate 收口残留：
  工具 add(file/health) 与 auto-sub 曾读 install 快照）；成员持父 hook 引用也读活配置
  （hot-gate 同族修复）。dispose 不永久禁用执行器（成员旧 hook 续活）。

## 降噪与投递（轴 B 实例）

空抑制（trim 空 ⇒ rev='empty' 静默推进、清 snapshot）；diff 模式与上一版成功 stdout 做
unifiedDiff（空 diff 只刷新观察值；超限全文兜底）；**首次全量**（无基线抑制，存量问题立刻
可见）；full 模式每次非空投全文。非零 exit / 超时 / spawn 失败**静默记录**执行事实
（last_exit / last_error 进 list / inspect；连续失败限频错误卡未做，留后续）。通知线格式
`notice.ts:formatScriptNotice`：首行 `<scope>: …` + 元数据行 `<script name exit bytes change/>`
+ 内容行（只跟第一个带内容条目）+ inspect 提示，≤11 行 / 字节预算同 files/health。

## scope 词（案 B 注册制）与 per-scope 热改

`script`（通用兜底）+ 内置专词 `doc-lag`（doc-sync --quiet）/ `code-heaviness`（code-size）。
`spec.scope` 须 ∈ 已登记词表（`REGISTERED_SCRIPT_SCOPES`，未登记回落 script）；登记 5 处
（config 表 / agent 词表 / i18n / 插件字面量 / 插件 `ENV_SCOPES` 声明——装配
`ENV_GRANULARITY_SCOPES` 派生自后者自动跟随，③F3）。hook 按 scope
分组出卡（同 scope 折叠一条消息，不同 scope 各一张卡）；cadence / channel **per-scope** 解析
（某词 off ⇒ 该词下订阅整段静默 + disarm，词与词互不拖累）。

## 状态与工具面

条目键 `script:<name>`（与 file/health 隔离）；执行事实块 `script`（last_started_at /
last_exit / last_duration_ms / last_error；schedule/output 不落快照，每次 kickoff live 重读）。
`list` 展示执行事实（running/failed/exit N）；`inspect` 返回最近成功 stdout 全文 + XML 信封
（推进 seen_rev）；`remove` 清条目 + disarm。rotate 收养 / 成员指针 / per-session 串行链复用
store 既有机器（**B2 起收养只携带持久层** manual/implicit；auto 层 read/edit rotate 退场，
再触碰文件下次 edit/write 自动重挂——工作集自愈，无 TTL；`list` 每条 additive `tier=auto|persistent`
标注，tierOf 单源 origin 派生，RPC/面板同值）。**生命周期 B1（q-subscription-lifecycle）**：`prune` action 一键清本 session
死目标（deleted 文件 / closed agent / registry 确证缺失 agent / 除名 script；死亡判据 `evaluateTargetDeath` 单源，
fail-closed 快照缺失/stat 非 ENOENT 失败/registry 读失败不判死，读错误≠缺失；B3 §6.1 扩展 missing 产出，三消费方单源同值）；`remove` 无单目标 ⇒ bulk 过滤
（source/tier/prefix/dead_only），裸全清缺省预览、`confirm:true` 才执行；死目标 remove 真删
（S3，含 friend 块），活 agent friend/implicit 仍 mute（D-4 逐字不动）。RPC 面
`subscription.prune` / `subscription.remove` 过滤同形状（write→ask）。

## 检测脚本（scripts/，信息性非 gate）

- `doc-sync.ts --quiet`：仅滞后文档（churnFiles>0 且 lag≥threshold），每行
  `滞后N次 <doc> (churn M)`（lag 降序 / path 字典序稳定排序——diff 模式前提）；无滞后 stdout
  全空 exit 0；`--quiet --json` ⇒ `{"docs":[…]}`；`--doc` 优先于 quiet。**「确认无需改」标记**
  （P1）：`docs/doc-lag-marks.json` 中央登记（语义确认者写入，reason 必填），双向 ancestor
  校验通过后 lag 只数 mark.sha 之后 churn（精确抑制虚高段）——契约见
  [DOC-MANAGEMENT §3.5](../DOC-MANAGEMENT.md)。
- `code-size.ts`：git 跟踪 *.ts/*.tsx（`--ext` 可配），行数 > 阈值（默认 **1000**）⇒
  `<path>: <N> lines`（行数降序 / path 字典序）；排除 node_modules/dist/assets/build/coverage
  目录段 + *.d.ts/*.gen.ts 后缀 + `--exclude` glob 追加；无候选 stdout 全空。
- `battery-check.ts`（q-battery-subscription）：Windows 电量检测（powershell
  `Get-CimInstance Win32_Battery` → `EstimatedChargeRemaining`，多电池取最小值）；
  **<20 输出固定警告串**（不带百分比数字——diff 去重下越限只通知一次；恢复 ≥20 空输出
  清基线，再次跌破按首次全量重投）；≥20 / 无电池 / 非 Windows ⇒ stdout 全空；
  powershell 失败 ⇒ exit 2（ScriptRunner 静默记录执行事实）。**只提醒不关机**：停机由
  **各舰队队长经主机侧 CLI（bash）执行 `vessel stop`**——**不得经 vessel 工具 admin RPC**
  （admin 属人工批准面）；**自限**：不得 stop 自身 runtime 所依的舰队（自身舰队上报 main／
  用户按端口 PID 兜底）；**执行前后各上报 main 与用户一次**。
  scope 用通用兜底词 `script`（未登记专词，勿扩词表）。
- 三脚本零存储零状态零依赖（Bun 内置 + git / powershell），永不 exit 1，不接 CI/hook。