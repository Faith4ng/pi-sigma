# pi-sigma-enhancements

升级 pi-sigma extension 的 subagent 派发与交互能力：去百家之长，按自身架构消化重组，不绑定任何单一参考实现。

- 待办清单：[TODO.md](./TODO.md)（设计文档已删，考古见文末说明）
- Runtime source：[`runtime/`](./runtime/)
- Pi bootstrap source：[`bootstrap/pi-sigma.ts`](./bootstrap/pi-sigma.ts)
- Live runtime：`~/.pi/agent/extensions/pi-sigma-runtime`（指向本仓库 `runtime/` 的 symlink）
- 参考实现：[alvinunreal/oh-my-opencode-slim](https://github.com/alvinunreal/oh-my-opencode-slim)（`src/agents/orchestrator.ts`、`src/hooks/task-session-manager/`、`docs/background-orchestration.md`）

## 借鉴来源

各取所长，均已在实现中落地或留有代码注释引用：

- [alvinunreal/oh-my-opencode-slim](https://github.com/alvinunreal/oh-my-opencode-slim)（omo-slim）
  — 编排骨架的最初蓝本：orchestrator 与 task-session-manager 的派发/会话管理思路，
  以及背景编排的交互模型（`docs/background-orchestration.md`）
- hazat/pi-extension、amosblomqvist 的 pi-extension subagents
  — 子代理生命周期的对照实现（activity/status/session/subagent-done 分层、
  `agents/*.md` 角色档案的形态，后者是 TODO 中 H3 的参照）
- tmux-pilot 与 libtmux 的自动化惯例
  — pane 就绪判定：生命周期状态 + "回到可接受输入的 prompt"双条件、永远带硬超时
  —— "Timing is a guess; a marker is a fact"（见 `runtime/pane-runner.ts` 注释）
- herdr（本地 CLI）— pane/tab 基础设施本身：真实 TUI tab、
  agent 状态上报、notify 与事件订阅（`runtime/herdr.ts`）
- pi 官方 extension API 的边界即约束：session 生命周期、stale-ctx 语义、无内置 subagent ——
  见各 timer/push 处注释（P0 修复 `8787834` 即源于此）

## 状态

Phase 1、Phase 2、Phase 3 已实现：

工具面为 **3 个**：

- **`subagent`** — 派发（默认 fire-and-forget，报告自动以 steer 唤醒父回合）；`wait: true` 保留同步语义；
  `resume: <taskId>` 续跑 preserved child session（E6 / failed / cancelled / orphaned，权限不变，上限 3 次）
- **`subagent_status`** — Job Board / 单任务 / `includeReport` 取报告 / `waitFor` 阻塞等多个孩子（超时不杀任务）；
  经此读走报告会同时抑制该任务的自动推送，避免重复灌入上下文
- **`subagent_message`** — 向活动 child 发送带 correlated ack 的 follow-up（pane 后端经 JSONL follow-up channel）

保留能力：terminal report 持久化对账、permission-aware duplicate guard 与 `allowDuplicate`、attempt-local
历史报告与 follow-up / revive lineage、child 任务拒绝与失败重派纪律（内嵌 promptGuidelines）。
- attempt-local 历史报告、follow-up / revive lineage 持久化
- child 任务拒绝指令和失败重派纪律（内嵌于工具 promptGuidelines）
- `/tasks` 展示未对账、follow-up、revived 与 REUSABLE 标记
- **`/live`（pane 后端）** 优先把 herdr 焦点切到 child 的真实 pi tab；tab 已被回收时按 session 重开只读 `↺` tab；两者都不适用才回落到只读 transcript overlay。多个孩子活跃时进 chooser（Enter / 1-9 跳 tab，`t` 面板内读 transcript）

编排能力完全内嵌于工具面，不再依赖外部 orchestrator SKILL（已移除，备份于 /tmp）。

## 安装与验证

```bash
npm run install:runtime
npm test
npm run verify:runtime
```

真实 Pi RPC 集成验证（会调用当前配置的 provider，产生模型用量）：

```bash
npm run test:rpc:e1  # streaming 中 steer + correlated ack
npm run test:rpc:e2  # cancel 后以同 task/session id revive
npm run test:rpc:e4e6  # spawn×2 → 部分 collect → completed 会话 continuation
npm run test:rpc:smoke  # rpc 逃生口最小 smoke：强制 rpc → 完成型 child → completed + 非空 report
```

**rpc 后端定位**：rpc 是无 herdr 环境（裸 SSH / CI）的**逃生口**，仅保 `test:rpc:smoke` 级最小验证，
不与 pane 路径对等演进；新交付/验证能力只落在 pane 后端。

`install:runtime` 不会删除已有 runtime；如目标不是正确 symlink，会先移动到 `/tmp` 备份。
安装或修改 runtime 后，在当前 Pi 会话执行 `/reload`。
