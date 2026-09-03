# TODO

以代码现实为唯一事实来源。每条必须带证据（文件:行）；完成即删除该条，不留划线尸体。
审计基线：V2 主干（pane 后端、3 工具面、push 交付、stalled 只报不杀、pane resume）与 E1-E8 全部已实现；
P0 stale-ctx 崩溃已修（`8787834`）；tab 身份已统一到 taskId（`c39669e`）；P1 两条已收口
（stalled 判定加活体门 isChildAlive，pane 查 tab）；
P2 两条已收口：推送被抑制（session 切换）时经 `runtime/push-notify.ts` 发一次性 herdr 桌面通知指向
Job Board（去重 + notify 注入 + 静默降级）。
**rpc 后端已彻底删除**（pane 是唯一后端）：无 herdr 环境时 subagent 派发直接返回清晰拒绝
（`subagentDispatchBlocker()`，`runtime/pane-runner.ts`），不再有 headless rpc 自动 fallback；
`idle_timeout` 失败类别随之移除（旧台账由 `StateStore.load()` 宽容映射/丢弃），
墙钟 `timeoutSeconds` 是唯一超时兜底。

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
