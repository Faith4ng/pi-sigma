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
- **`subagent_message`** — 向活动 child 发送带 transcript-visible ack 的 follow-up

**唯一后端是 pane（herdr）**：child 以真实 pi 会话跑在自己的 herdr tab 里。没有 herdr 环境时
不提供 subagent 派发——`subagent` 直接返回清晰拒绝（“subagent dispatch requires a herdr
environment”），不再有 headless rpc 自动 fallback（rpc 后端已彻底删除）。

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

真实 pane 集成验证（需 herdr 环境，会调用当前配置的 provider，产生模型用量）：

```bash
npm run verify:pane:resume  # resume 续跑同一 transcript，恰好一次投递（D17）
npm run verify:pane:manager  # TaskManager 驱动 pane 后端：duplicate guard、lamp、parent link
npm run probe:stalled  # stalled 只报不杀：真 child、真 supervision tick、注入小预算
npm run probe:pane  # pane runner 全量 20 项检查
npm run probe:agent-state  # child 状态上报（herdr lamp）探针
```

`install:runtime` 不会删除已有 runtime；如目标不是正确 symlink，会先移动到 `/tmp` 备份。
安装或修改 runtime 后，在当前 Pi 会话执行 `/reload`。

**部署形态（有意为之）**：`install:runtime` 把本仓库的 `runtime/` 以 **symlink** 接入
`~/.pi/agent/extensions/pi-sigma-runtime`；入口文件 `pi-sigma.ts` 则是仓库 `bootstrap/pi-sigma.ts` 的
**副本**（`cp` + `cmp` 校验）。因此：日常改 `runtime/` → `/reload` 即生效；改入口必须改仓库源
再重跑安装；**移动或重命名本仓库会断链**，需在新位置重跑 `npm run install:runtime`。

**折叠卡行数可调**：`PI_SIGMA_CARD_LINES`（默认 5，限定 1-20）控制折叠态卡片显示多少行报告；
展开态（ctrl+o）始终给完整报告，所以这个参数只调节“免按 ctrl+o 能看多远”。

**H5：孩子等真人时会告谉你**。孩子扩展 `runtime/child/blocked-bridge.ts` 监听 pi 的
`ui_prompt_start` / `ui_prompt_end`（对话框真的挂着才会触发），由**孩子自己**往 herdr 写
`state_labels.blocked`（格式 `sigma:permission …` / `sigma:prompt …`）；父侧与 agent 状态机
**正交**地读标签（不依赖 `agent_status=blocked`，原因见 `TODO.md` 的“herdr 线上事实”），效果是：
Job Board 显示 `awaiting input`、tab 标题加 `⏸`、桌面通知**首次立即 + 每 5 分钟重复、上限 6 次**后静默。
父侧**只有取消权**：批准必须真人进 tab（`/live`），回答只能靠
`herdr agent send-keys <pane> enter`（`agent prompt` 在 blocked 时会被 herdr 拒）。

| 环境变量 | 默认 | 作用 |
|---|---|---|
| `PI_SIGMA_BLOCKED_LABEL_TTL_MS` | 120000 | 等待标签存活时长；**也是退休机制**（herdr 不吃显式清除）与陈旧 `⏸` 的上界 |
| `PI_SIGMA_BLOCKED_LABEL_REFRESH_MS` | 30000 | 对话框挂着时的续期间隔，必远小于 TTL |
| `PI_SIGMA_BLOCKED_REPEAT_MS` | 300000 | 重复通知间隔 |
| `PI_SIGMA_BLOCKED_NOTIFY_LIMIT` | 6 | 单次等待的通知上限，过后只留在板上不再告谉 |

子侧可用 `PI_SIGMA_BLOCKED_BRIDGE=0` 关掉整个上报（仅影响标签与通知，不影响对话框本身）。
