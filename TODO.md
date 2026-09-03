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
P1 已清空：除上述两条，`resume` 忽略 `model` 覆盖也已收口——`ReviveRequest.model` 由 `revive()` 在非空且与
`task.model` 不同时覆盖并 `persist`（未传即沿用旧模型，行为逐字不变），`main.ts` 透传 `params.model` 且
providerBridge 按**生效模型**捕获；provider/配额类错误（`looksLikeProviderQuotaError`，不新增失败类别）在
终态报告与 resume 失败通知里追加“传 model 覆盖后重试 resume”提示；`makeDuplicateFingerprint` 只用
role + 客观文本 + 权限根，model 不参与指纹，所以覆盖既不扰重复派发守卫也不碰权限封套校验。

## P1 — 待查异常（未复现成因）

9. **嵌套使用时子代理 pane 在运行中途消失（`premature_exit`）**。
   实测：任务 `16d9d827`（fixer）连续 3 次 attempt 均在“child at a stable prompt”后约 30-60s 报
   `pane disappeared while the child was running` + `interrupt failed / screen capture failed / rename failed:
   pane wD:p25|p28|p2B not found`；第 3 次转录显示当时（15:37:14）仍在正常 `toolUse`（已耗 25k tokens），
   且它在 `verify:pane:resume` 里生成的孙进程 pane（`/tmp/sigma-resume-46fb0c97`，idle）在父 pane 死后仍短暂残留，
   约几分钟后自行消失。用户确认未手动关闭，怀疑是超时回收。
   可疑面（待证实，目测未下结论）：`FINISHED_PANE_TTL_MS` / `sweepDeadChildTabs()`（每次 spawn 都跑）/
   tab-claims `expiresAt` 在嵌套场景（子代理自己又跑起 TaskManager 的脚本）下的归属判定。
   复现路径：在一个 pane 后端子代理里执行会自己 spawn 孙进程的脚本（如 `verify:pane:resume`），
   观察子代理 pane 是否被提前关闭。影响：子代理不能跑“会开新 pane”的验收脚本（单层可行，已实测）。

## P3 — 功能增量（按需，非欠债）

5. **H2 结果卡渲染**：终态/stalled 推送目前是纯文本 content（`runtime/main.ts:203-210`）；
   pi 支持 `registerMessageRenderer`，可做结构化结果卡。附带决策：是否要常驻 widget（`ctx.ui.setWidget`）。
6. **H5 blocked 路由**：权限类 blocked 挂起等真人 + 桌面通知重复提醒，父侧只有取消权、无批准权
   （地基 D18 已通：`herdr-agent-state` 的 blocked 上报；`CHILD_FAILURE_KINDS` 尚无 `permission_blocked`，`runtime/types.ts:35-45`）。

## 未验证（环境依赖，遇到再验，不主动排期）

- V6b：第三方扩展自弹 dialog 如何归类为 `sigma:permission`（需 sigma-child 包 `ctx.ui`）
- V4b：herdr socket 断线重连与事件丢失窗口（只测过 150s 健康窗口）
- V11：报告长度逼近 TUI 极限时 jsonl 是否仍完整

## 部署

- 决策已定（symlink 承认派）：`install:runtime`（`scripts/link-runtime.sh`）将 `runtime/` 以 **symlink**
  接入 `~/.pi/agent/extensions/pi-sigma-runtime`，入口文件 `pi-sigma.ts` 则是仓库 `bootstrap/pi-sigma.ts` 的
  **副本**（`cp` + `cmp` 校验，改入口必须改仓库源再跑安装）。日常改 `runtime/` → `/reload` 即生效；
  移动/重命名仓库会断链，需在新位置重跑 `npm run install:runtime`。

## 历史文档

- DESIGN.md / DESIGN-v2.md 已删。代码注释中的 `§x` / `D-number` 引用是历史考古指针：
  用 `git log --diff-filter=D -- DESIGN-v2.md` 找到删除 commit，再 `git show <commit>^:DESIGN-v2.md` 查阅原文。
