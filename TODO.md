# TODO

以代码现实为唯一事实来源。每条必须带证据（文件:行）；完成即删除该条，不留划线尸体。
审计基线：V2 主干（pane 后端、3 工具面、push 交付、stalled 只报不杀、pane resume）与 E1-E8 全部已实现；
P0 stale-ctx 崩溃已修（`8787834`）；tab 身份已统一到 taskId（`c39669e`）。

## P1 — 行为与描述不一致

1. **`idleTimeoutSeconds` 在 pane 后端是静默 no-op**。
   工具描述向模型承诺 "No-valid-RPC-activity timeout, default 120 seconds"（`runtime/main.ts:267`），
   但 `runtime/pane-runner.ts` 全文不实现 idle-kill，仅 rpc 后端有效（`runtime/runner.ts:725-735` 一带）。
   决策二选一：pane 实现 idle 判定（用已有的 stable-idle 采样），或改描述并标注仅 rpc 后端生效。
2. **stalled 判定无活体门（幽灵告警风险）**。
   `observeActivity`（`runtime/task-manager.ts:291-340`）只按时间 + transcript mtime 判定，
   不检查 pane/pid 存活。补：pane 在但记录未终态化才允许 raise；pane 已消失则直接终态化。

## P2 — 体验收口

3. **推送被抑制时无桌面提醒**。
   session 切换导致推送放弃后完全静默（`runtime/main.ts:188-193`、stalled 守卫 `:108-109`）；
   `herdr.ts:845` 的 `notify()` 能力已存在但零调用方。接上：抑制分支发一次性桌面通知指向 Job Board。
4. **rpc fallback 的定位决策**。
   该路径无人验证、无验收（`runtime/runner.ts` rpc 分支完整存在但多年未跑真环境）。
   二选一：补验收脚本（沿用 `scripts/verify-*` 模式），或写死"仅逃生口、不再与 pane 路径同步演进"并加最小 smoke。
   无人验证的 kill switch 是负资产。

## P3 — 功能增量（按需，非欠债）

5. **H2 结果卡渲染**：终态/stalled 推送目前是纯文本 content（`runtime/main.ts:203-210`）；
   pi 支持 `registerMessageRenderer`，可做结构化结果卡。附带决策：是否要常驻 widget（`ctx.ui.setWidget`）。
6. **H3 角色档案**：`ROLE_TOOLS`（`runtime/types.ts:15-22`）扩成真正的角色边界（tools + prompt 档案 + loadout）。
   事实纠正：explorer 现在就**没有** bash（`read,grep,find,ls`），旧设计文档的说法是错的——本项缺的是档案机制，不是工具收权。
7. **H5 blocked 路由**：权限类 blocked 挂起等真人 + 桌面通知重复提醒，父侧只有取消权、无批准权
   （地基 D18 已通：`herdr-agent-state` 的 blocked 上报；`CHILD_FAILURE_KINDS` 尚无 `permission_blocked`，`runtime/types.ts:35-45`）。

## 未验证（环境依赖，遇到再验，不主动排期）

- V6b：第三方扩展自弹 dialog 如何归类为 `sigma:permission`（需 sigma-child 包 `ctx.ui`）
- V4b：herdr socket 断线重连与事件丢失窗口（只测过 150s 健康窗口）
- V11：报告长度逼近 TUI 极限时 jsonl 是否仍完整

## 部署

8. **自包含矛盾**：入口注释（`~/.pi/agent/extensions/pi-sigma.ts:4-5`）声称 runtime "installed beside this
   entrypoint" 且不依赖开发仓库，实际 `pi-sigma-runtime` 是指向本仓库的 symlink。
   决策：改为真安装（copy + 安装脚本），或改注释承认 symlink 部署并写清前提。

## 历史文档

- DESIGN.md / DESIGN-v2.md 已删。代码注释中的 `§x` / `D-number` 引用是历史考古指针：
  用 `git log --diff-filter=D -- DESIGN-v2.md` 找到删除 commit，再 `git show <commit>^:DESIGN-v2.md` 查阅原文。
