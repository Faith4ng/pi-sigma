# TODO

以代码现实为唯一事实来源。每条必须带证据（文件:行）；完成即删除该条，不留划线尸体。
审计基线：V2 主干（pane 后端、3 工具面、push 交付、stalled 只报不杀、pane resume）与 E1-E8 全部已实现；
P0 stale-ctx 崩溃已修（`8787834`）；tab 身份已统一到 taskId（`c39669e`）；P1 两条已收口（stalled 判定加活体门 isChildAlive，pane 查 tab）；
P2 两条已收口：推送被抑制（session 切换）时经 `runtime/push-notify.ts` 发一次性 herdr 桌面通知指向
Job Board（去重 + notify 注入 + 静默降级）。
H3 角色档案已落地：`runtime/agents/<role>.md`（frontmatter `tools:` + 正文话术）每次 attempt 由
`runtime/role-profile.ts` 无缓存加载，manager 解析一次经 `ChildRunOptions.profile` 同源驱动
`--tools`、`PI_SIGMA_ALLOWED_TOOLS`（child access-guard）与 prompt 档案正文；
组装顺序固化为 envelope → 档案正文 → 代码注入的 `CHILD_DISCIPLINE` 纪律条款（`ROLE_INSTRUCTIONS` 降为内置 fallback）。
决策：档案只管软的（tools + 话术），代码管硬的（`childExtensions()` 扩展 + 权限根不进档案）；
失败两档：文件缺失 → 内置 fallback + 一次性 stderr 提示，frontmatter 损坏/未知工具 → 拒绝 spawn，
任务以 `markUnexpectedFailure`（"manager failure"，不新增失败类别、不自动重试——静态配置错误重试无意义）终态化。
**rpc 后端已彻底删除**（pane 是唯一后端）：无 herdr 环境时 subagent 派发直接返回清晰拒绝
（`subagentDispatchBlocker()`，`runtime/pane-runner.ts`），不再有 headless rpc 自动 fallback；
`idle_timeout` 失败类别随之移除（旧台账由 `StateStore.load()` 宽容映射/丢弃），
墙钟 `timeoutSeconds` 是唯一超时兜底。
H2 结果卡已落地：`runtime/report-card.ts` 为纯数据模块（不 import pi/pi-tui，24 条单测），`runtime/main.ts` 给
`sigma_result`/`sigma_stalled` 注册同一渲染器；折叠=一行头 + `PI_SIGMA_CARD_LINES` 行报告（默认 5，限定 1-20），
ctrl+o 展开**完整**报告（展开态不再重复折叠行，折叠是展开的前缀）；`content`/`details` 契约未动，
渲染异常一律回落纯 `Text(content)`。常驻 widget（`ctx.ui.setWidget`）明确不做。
P1 已清空：除上述两条，`resume` 忽略 `model` 覆盖也已收口——`ReviveRequest.model` 由 `revive()` 在非空且与
`task.model` 不同时覆盖并 `persist`（未传即沿用旧模型，行为逐字不变），`main.ts` 透传 `params.model` 且
providerBridge 按**生效模型**捕获；provider/配额类错误（`looksLikeProviderQuotaError`，不新增失败类别）在
终态报告与 resume 失败通知里追加“传 model 覆盖后重试 resume”提示；`makeDuplicateFingerprint` 只用
role + 客观文本 + 权限根，model 不参与指纹，所以覆盖既不扰重复派发守卫也不碰权限封套校验。

## P1 已清空：嵌套 pane 误杀已根因开除

子代理跑 `verify:pane:resume` 时连 3 次 `premature_exit`（attempt 存活 6min / 93s / 68s，均在脚本运行中）：
脚本收尾循环**无条件关掉工作区内所有 σ/✓/↺ tab**（`scripts/verify-pane-resume.ts:139`、
`scripts/verify-pane-manager.ts:173`、`scripts/probe-pane-runner.ts:113`、`scripts/probe-herdr.ts:216`），
且先 `owned.claimTab()` 自我授权绕过内存围栏；自 `c39669e` 起孩子的 tab 也带 sigma 标记，
于是“孩子在 `run` 里跑验收脚本”就会关掉**自己父会话**的 tab。判别证据：脚本进程（孙 pane）
活过了孩子的 pane ⇒ 是 pi 自身退出，不是外部关 tab（否则 SIGHUP 会连带杀脚本）。
修复是**一处围栏而非逐个改脚本**：`Herdr.assertCloseableTab()`（`runtime/herdr.ts` 的 `closeTab`/`closeTabAsync`）
查持久化 claim 台账，`owned-live` 且非本进程 → 抛 `owned_by_other_parent`；`mine`/`stale`/`expired`/`unclaimed`
行为逐字不变（父会话照旧回收自己的孩子、清扫照旧清孤儿），而四处脚本早已有 `try/catch /* not ours */`。
验证：3 条围栏单测（外国拥有拒 / unclaimed 放行 / own 放行）+ A/B 实测（同一脚本在主会话跑，
修复前把受害者 tab 清零，修复后受害者存活）。副产品：**子代理现在可以跑会开新 pane 的验收脚本**。

跟进收口的两处（同一个围栏的延伸）：
- 围栏曾可被**裸 CLI 绕过**：`scripts/probe-stalled.ts:565` 与 `scripts/probe-pane-runner.ts:73` 直调
  `execFileSync("herdr", ["tab","close"])`。现在走 `closeTabViaCli()`（`runtime/herdr.ts`）——同一归属判定，
  但不依赖内存围栏（跨进程场景本进程从未创建该 tab）。新增第 4 条单测钉住“裸 CLI 路径同样受限”，
  并把 `test/probe-stalled.test.ts` 的静态禁串改为禁 `herdr.closeTab(` 与 `"tab", "close"`、要求必须出现围栏助手。
- `probe:pane` 的“无残留 σ tab”检查原本把**别人家的活 tab** 当自己的垃圾（围栏生效后必FAIL），
  现按 `classifyClaim` 分区：只计入自己的/孤儿（stale/expired/unclaimed），外国活 tab 另行走 `[observe]`。

### 围栏的已知残余窗口（未修，故意留下）

- **spawn 与 claim 之间的窗口**：claim 在 tab 创建之后才落盘（`:940 → ` claim 行），此期间 tab 是
  `unclaimed` → 可被关。此刻孩子还未起，危害有限。
- **不是安全边界**：台账在共享可写的 `/tmp`，同用户任何进程可 unlink/覆写。围栏是防误杀的礼仪，
  不是访问控制。

已收口：~~24h TTL 失效~~ → `childClaimTtlMs()`（`runtime/pane-runner.ts`）把活孩子的 claim TTL 改为
派生自本次 attempt 的墙钟预算（`wall + FINISHED_PANE_TTL_MS + 10min`），取代旧的黑码 24h——
旧值恰好与墙钟上限（24h）齐平，使得满额长跑任务在后半段失去保护。单测钉住“TTL 必大于墙钟+保留期”
且对 0/负/NaN 仍有正数兼底。

## herdr 线上事实（H5 实测，别再试探）

四条均由 `npm run probe:blocked`（23/23）与 `scripts/spike-blocked*.ts` 实测得到。每一条都推翻过
一个看似合理的设计，记住比重新验证便宜：

1. **`pane.report_agent` 的 `message` 不在线上**：事件 schema 没有 `message` 属性
   （`herdr api schema --json`：`PaneReportAgentParams` 有、`PaneAgentStatusChangedEvent` 无），
   父侧永远读不到。任何“靠状态上报带文本”的方案直接作废。
2. **`state_labels` 是唯一可读文本通道**，且只认属主：孩子自己（pane 内进程）发
   `pane.report_metadata{state_labels, ttl_ms}` 可读写入；父进程代写被接受（`{"type":"ok"}`）
   但**不生效**（probe `c1`）—— 与 D21 钉子“父侧不得替 pane 报状态”同构。
3. **退休靠 TTL，不靠 clear**：属主的 retire 写（空值 + `clear_state_labels:true` +
   `applies_to_source`）被接受但标签不消，直到 TTL 到期才变成 `{"blocked":""}`（= 无等待）。
   所以 `DEFAULT_BLOCKED_LABEL_TTL_MS` 同时是“陈旧 `⏸` 最长存活时间”，刷新间隔必须远小于它
   （现 30s / 120s）。见 `runtime/blocked-policy.ts:118-140`。
4. **刻意不驱动 herdr 的 `blocked` 状态机**：`pi.events.emit("herdr:blocked")` 确实能让
   `herdr-agent-state.ts:187-195` 报出 blocked（灯会亮），但释放边 4 次里 3 次插入 `done`，
   而 `runtime/pane-runner.ts:1245` 把 `idle|done` 当终止 → 会把“真人刚答完话”的孩子误判成
   `missing_report` 并永久丢报告。H5 改成标签与状态正交，灯用 tab 的 `⏸` 补
   （`rename` 不是状态上报，不碰 `runtime/pane-runner.ts:1157-1163` 的 D21 钉子）。
   上述行号为当时快照（现 `idle|done` 判据在 `:1414`）；而“误判成 `missing_report`”这一步本身已由
   V13 修掉：`done` 不再当场终局化，见上文「已修：V13」。

## P3 — 功能增量（按需，非欠债）

5. **H4 `/live` 跳转体验**：`runtime/live-policy.ts` 目前只管“选哪个 tab”；等真人的孩子除了
   `⏸` tab 标记与 Job Board 的 `awaiting input` phase 外无入口区分，待定是否给 `⏸` 优先跳转权。

## 未验证（环境依赖，遇到再验，不主动排期）

- V4b：herdr socket 断线重连与事件丢失窗口（只测过 150s 健康窗口）
- V11：报告长度逼近 TUI 极限时 jsonl 是否仍完整
- V12：子侧 `blocked-bridge` 只测过 `confirm`；`select/input/editor/custom` 同源，但 `custom()`
  固定不带 title（`dist/core/extensions/runner.js:279-280`）→ 永远只能归 `sigma:prompt`
- V14：`test/stalled.test.ts:645`（“supervision tick raises the stall marker…”）据报偶发 fail
  （一次 46ms 就返回，正常应 ~1650ms）。**本轮专门调查：未复现，且不改测试。**
  - 复现尝试：11 次孤立运行 + 3 次满载全量（16 个空转进程，loadavg 16.92）= 14 次额外暴露，全绿
  - 两个竞态假设已静态排除：标记与 phase 在**同一同步块**写完（`runtime/task-manager.ts:419-424`）；
    `until()` 窗口 3000ms vs 阈值 1200ms（`test/stalled.test.ts:208-215`），饥饿只会慢到 3s 而不是 46ms 失败
  - ⇒ 46ms 失败只能是“更早一处直接抛错”，而那份 `✖` 断言正文在子代理汇总时被丢掉了，无原始报错可查
  - **为何不改：**该用例存在的理由就是“生产里没人poll，interval 自己触发”（见 `:637-642` 注释）；
    改成注入时钟会取消对真实定时器的覆盖。拿一个未复现的观察去换真实路径的覆盖是亏的
  - **下次再发生时要做的事：**先把 `✖` 块连同 `AssertionError` / `actual` / `expected` / `at`
    完整保留下来再动手，不要第三次“听说它抖”

### 已修：V13 —— mid-run `done` 不再当场终局化孩子

herdr 会在**孩子还在产出**时插一个 `done`（`npm run probe:blocked` 实录
`3s:idle -> 24s:working -> 25s:done -> 131s:done`，25s 那次转写里没有定稿、pane tail 131.9s 仍有模型
正文）。`done` 是 herdr 侧派生态（`~/.pi/agent/extensions/herdr-agent-state.ts` 的 `desiredState()`
只会产生 `blocked|working|idle`），而旧判据把「`done` + 转写无定稿」直接终态化 →
`missing_report`，孩子随后产出的真报告被永久丢弃。

修复只收紧 `done` 这一条（`idle` 分支逐字不变，`idle|done` 的**识别**也未动）：命中 `done` 且仍无定稿时
先进入**有界宽限窗口**，窗口内继续轮询；出现定稿 → 成功。只有 (a) 窗口到期或 (b) `isPaneLive` 为假才落
`missing_report`，墙钟 `wall_timeout` 仍是最终兜底。窗口起点用单调时钟（`monotonicMs()`），事件以
`mid-run done` phase + stderr note 暴露给 Job Board；**不新增失败类别、不动 `TASK_STATUSES` /
`CHILD_FAILURE_KINDS`**。开关 `PI_SIGMA_DONE_GRACE_MS`（默认 30000，`0` = 完全退回旧行为，垃圾值回落默认）。

- 代码：判据 `runtime/pane-runner.ts:1430-1462`（`done` 分支），窗口状态 `:1376`，
  `DEFAULT_DONE_GRACE_MS` / `doneGraceMs()` / `monotonicMs()` / `doneVerdict()` `:103-165`。
- 测试（先红后绿）：`test/done-grace.test.ts` —
  `a mid-run done keeps polling and still returns the report the child writes later` /
  `the grace is bounded: a done with no report still ends in missing_report, after the window` /
  `PI_SIGMA_DONE_GRACE_MS=0 restores the old immediate judgement` /
  `PI_SIGMA_DONE_GRACE_MS defaults to 30s, allows 0 as the kill switch, never propagates junk` /
  `the grace is measured on a monotonic clock and closes on a dead pane immediately`。
  修复前 2 例 fail（`actual: 'missing_report'`），修复后 `npm test` 202/202（基线 197 + 5）。
- 注入缝：`runtime/pane-runner.ts` 的 `__testOnly`（herdr/socket 工厂）。仅测试赋值，生产路径上始终为
  `null`；被替换的只是两个 I/O 源，驱动的是生产轮询循环本体（含 `settledTranscript()` 与终局后的
  interrupt/兜底块）。H5 的四条静态钉子（`test/pane-runner.test.ts`）全部仍绿，`reportAgentState()`
  钉子未被触碰。
- 实测回归：`npm run probe:pane` 20/20，正常路径的 `done` 仍在 `task delivered` 之后立即定稿
  （`child ready in pane | child at a stable prompt | child working | task delivered | child done`，exit=0）。

## 部署

- 决策已定（symlink 承认派）：`install:runtime`（`scripts/link-runtime.sh`）将 `runtime/` 以 **symlink**
  接入 `~/.pi/agent/extensions/pi-sigma-runtime`，入口文件 `pi-sigma.ts` 则是仓库 `bootstrap/pi-sigma.ts` 的
  **副本**（`cp` + `cmp` 校验，改入口必须改仓库源再跑安装）。日常改 `runtime/` → `/reload` 即生效；
  移动/重命名仓库会断链，需在新位置重跑 `npm run install:runtime`。

## 备份（已离盘：远端 = 私有 GitHub 仓库）

`origin = https://github.com/Faith4ng/pi-sigma-enhancements`（**private**）。已用真克隆验收：
`git clone` 后 `origin/main..origin/feat/phase-2-interaction-revive` = 37 commit、tip 与本地一致、
`git fsck` 无错、远端副本里 `runtime/child/blocked-bridge.ts` 等 H5 新文件存在、5 个 tag 到位。

每个里程碑后的一步（取代以前“刷 bundle”的习惯）：

```bash
cd ~/Projects/pi-sigma-enhancements
git push origin --all && git push origin --tags      # 这一条就是备份，推完算完成
```

bundle 降为**双保险**（同一块盘上的时间点副本，防误推/防 force push 事故）：

```bash
git tag -f backup-$(date +%Y%m%d)-<sha7> -m "backup: <一句话>"
git bundle create ~/backups/pi-sigma-enhancements-$(date +%Y%m%d-%H%M%S).bundle --all
git bundle verify ~/backups/pi-sigma-enhancements-*.bundle   # 未 verify 的备份等于没有备份
```

恢复：`git clone origin`（首选），或 `git clone <bundle> <dir>` / `git fetch <bundle> 'refs/*:refs/*'`。

**残余风险**：WSL 根与 `~/backups` 在同一块盘（`/dev/sdd`），所以本地 bundle 不算异地；
而 GitHub 仓库只有这一个 owner、无 fork、无第二份。若要进一步加固：推到第二个
host（如 maxwell，需开机；目前 `Connection closed by 192.168.130.228:22`）或开 Actions artifact。

## 历史文档

- DESIGN.md / DESIGN-v2.md 已删。代码注释中的 `§x` / `D-number` 引用是历史考古指针：
  用 `git log --diff-filter=D -- DESIGN-v2.md` 找到删除 commit，再 `git show <commit>^:DESIGN-v2.md` 查阅原文。
