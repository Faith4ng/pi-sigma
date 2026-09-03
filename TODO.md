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

## P3 — 功能增量（按需，非欠债）

5. **H5 blocked 路由**：权限类 blocked 挂起等真人 + 桌面通知重复提醒，父侧只有取消权、无批准权
   （地基 D18 已通：`herdr-agent-state` 的 blocked 上报；`CHILD_FAILURE_KINDS` 尚无 `permission_blocked`，`runtime/types.ts:35-45`）。

## 未验证（环境依赖，遇到再验，不主动排期）

- H2-V：卡片在真人 TUI 的**折叠/展开两态观感**（缩进、背景、是否仍淹没屏幕）无法在测试中验证
  （测试不导入 pi-tui），需主会话 `/reload` 后实收一条推送并按 ctrl+o 看。
- V6b：第三方扩展自弹 dialog 如何归类为 `sigma:permission`（需 sigma-child 包 `ctx.ui`）
- V4b：herdr socket 断线重连与事件丢失窗口（只测过 150s 健康窗口）
- V11：报告长度逼近 TUI 极限时 jsonl 是否仍完整

## 部署

- 决策已定（symlink 承认派）：`install:runtime`（`scripts/link-runtime.sh`）将 `runtime/` 以 **symlink**
  接入 `~/.pi/agent/extensions/pi-sigma-runtime`，入口文件 `pi-sigma.ts` 则是仓库 `bootstrap/pi-sigma.ts` 的
  **副本**（`cp` + `cmp` 校验，改入口必须改仓库源再跑安装）。日常改 `runtime/` → `/reload` 即生效；
  移动/重命名仓库会断链，需在新位置重跑 `npm run install:runtime`。

## 备份（仓库无 remote，32 个 commit 仅存本地）

快照命令（已执行，bundle 已 `git bundle verify` 报“complete history”）：

```bash
cd ~/Projects/pi-sigma-enhancements
git tag -f backup-$(date +%Y%m%d)-<sha7> -m "backup: <一句话>"
git bundle create ~/backups/pi-sigma-enhancements-$(date +%Y%m%d-%H%M%S).bundle --all
git bundle verify ~/backups/pi-sigma-enhancements-*.bundle
```

恢复：`git clone <bundle> <dir>` 或 `git fetch <bundle> 'refs/*:refs/*'`。

**待办：离盘副本。** WSL 根与 `~/backups` 在同一块盘（`/dev/sdd` 就是 WSL 本身，无第二块物理盘）。
可选目标：`ssh maxwell`（需机器开机，目前 `Connection closed by 192.168.130.228:22`）或建私有
GitHub 仓库推上去（需批准）。卡死已发生过一次，这类备份丢了找不回。

## 历史文档

- DESIGN.md / DESIGN-v2.md 已删。代码注释中的 `§x` / `D-number` 引用是历史考古指针：
  用 `git log --diff-filter=D -- DESIGN-v2.md` 找到删除 commit，再 `git show <commit>^:DESIGN-v2.md` 查阅原文。
