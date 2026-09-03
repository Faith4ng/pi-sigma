# pi-sigma v2：基于 herdr pane 的 subagent 重构设计

> 蓝本：[HazAT/pi-interactive-subagents](https://github.com/HazAT/pi-interactive-subagents)（及其
> tmux-only fork [amosblomqvist/pi-interactive-subagents](https://github.com/amosblomqvist/pi-interactive-subagents)）
> 的调度与交互模型。
> 差异：把它的 multiplexer 抽象层（`cmux.ts` 1334 行 / `tmux.ts` 354 行）整体换成
> **herdr socket API（protocol 20）**——herdr 原生提供 agent 生命周期状态、pane→session 路径映射、
> 就绪门、事件推送和 git worktree，因此 reference 里三块"补丁式"实现可以直接删除。
> 参考代码本地副本：`/tmp/refs/hazat`、`/tmp/refs/amos-sub`。

## 0. 决策摘要（本次会话锁定）

| # | 决策 | 取值 |
|---|---|---|
| 1 | 拓扑 | **每个 child 独占一个 tab**，label `σ <role>·<name>`（完成后 `✓ <role>·<name>`）；一律 `--no-focus`；回收即 `tab close`（tab 数上限 1 + 3 = 4，已确认接受） |
| 2 | child 结束后 | **不自动 close**：`pane rename ✓<name>`，保留 10 分钟可回看；`/live` 可重新呼出该 tab 查看 |
| 3 | 并发上限 | 保持 `MAX_ACTIVE_CHILDREN = 3` |
| 4 | blocked 处置 | 默认**人答**。仅 `sigma:ask` 在 30s 无响应后交给父代答；**权限类（越界写/危险命令）不猜、保持等待**——父只有取消权，无批准权 |
| 5 | 运行形态 | child = **真实 pi TUI 进程 + 独占 herdr pane**；`pi --mode rpc` 降级为非 herdr 环境的 fallback |
| 6 | 交付模型 | 推：child 完成时 `pi.sendMessage({deliverAs:"steer", triggerTurn:true})` 唤醒父回合 |
| 7 | 工具面 | 6 → 3（`subagent` / `subagent_message` / `subagent_status`）+ child-only `ask_question` |

---

## 1. 动机：v1 四个不可修的痛点（证据）

| 痛点 | 机制 | 出处 |
|---|---|---|
| 日志看不全 | 只取最近 240 条消息 / 单条截 6000 字 / 工具结果截 2000 字 | `runtime/live-viewer.ts:16-19` |
| 看不懂 | 自制 `renderMessage`，非 pi 原生渲染器（无 tool renderer / theme / Ctrl+O / `/tree`） | `live-viewer.ts:71-99,281-340` |
| 窗口很小 | `/live` 是父 TUI 内的自制 `Component.render(width)`，拿不到独立 PTY 宽高 | `live-viewer.ts:134,281` |
| 权限受限 | child 的**所有** `extension_ui_request` 被无条件回 `cancelled:true` | `runner.ts:664-666` |

结论：`/live` 要做到"和正常 pi 一样"，等于在 pi 内部重写一个 pi TUI + 反向 dialog RPC，无底洞且永远二等。
**v2 不修 viewer，删掉 viewer**——child 本来就是真 pi。

---

## 2. 借鉴映射：reference 模块 → v2 实现

| reference 1 的模块 | v2 处置 | 理由 |
|---|---|---|
| `cmux.ts` / `tmux.ts` 后端抽象 | **重写为 `runtime/herdr.ts`** | 见 §4 |
| `activity.ts`（child 写活性快照，511 行） | **删除** | herdr 已有 `AgentStatus = idle\|working\|blocked\|done\|unknown`，且由已装的 `~/.pi/agent/extensions/herdr-agent-state.ts` 自动上报 |
| `pollForExit` 每秒 `capture-pane` 找 `__SUBAGENT_DONE_n__` | **删除** | `events.subscribe`（`pane_agent_status_changed` / `pane_exited`） |
| `subagent-registry.json` 名字注册表 | **保留 + 缩减** | herdr agent name **在 agent 退出时会被清除**，故持久句柄仍需自建（§3.3） |
| `caller_ping`/`ask_question` 的 `.ask` sidecar | **删除** | child `pi.events.emit("herdr:blocked")` → 原生 `blocked` 状态 |
| `.exit` sidecar（区分报错退出） | **保留（简化）** | 仍需区分"provider 报错退出"与"干净完成"；改为 child 侧 jsonl + `pane_exited` 合并判定 |
| `auto-exit`（回合结束即退进程） | **不采用** | pane 模型下 child 停在 `idle/done` 即可，进程存活才能被 steer/接管/resume |
| `subagent_interrupt`（发 Escape） | **采用** | `herdr agent send-keys <name> esc`（键位先校验再写字节） |
| 声明式 `agents/*.md` + frontmatter | **采用** | 取代 `types.ts:14-22` 的 `ROLE_TOOLS` 硬编码 |
| default-deny `--no-extensions` + `--tools` + 回填 `-e` | **采用** | v1 已有雏形（`runner.ts:189-206`），缺"只回填所需扩展" |
| loadout 快照 `<session>.loadout.json` + resume 重放 | **采用** | 修复"resume 时沙箱漂移" |
| `pi.sendMessage(steer, triggerTurn)` 推回父 | **采用（核心）** | 解决拉模型（`subagent_collect` 阻塞父回合）这一根因 |
| 工具描述里的"禁轮询/禁编造/立即结束回合"纪律 | **采用** | 替换 E8 那一大段 systemPrompt 注入 |
| `@artifactPath` 传长 prompt + launch script 落盘 | **采用** | 消掉 argv 长度与 shell 转义 |
| 确定性 child session 路径预生成 | **采用（修正）** | v1 已有 `--session-id`；实测文件名含 pi 生成时间戳且首条消息前不落盘 → 路径从 herdr `agent_session.value` 回填（§6.2、V5） |
| `registerMessageRenderer` 结果卡片 + Ctrl+O 展开 | **采用** | 取代父内自制 transcript |
| `ctx.ui.setWidget` 常驻面板 | **采用** | 取代一行 `setStatus`；数据源 = `herdr api snapshot` 单次调用 |
| `tools/safe-bash.ts` | 采用（fixer/librarian 可选） | |
| role folder（`cwd` 带独立 CLAUDE.md/.pi） | 采用 | 与 v1 `workspaceRoot` 语义合并 |
| `/plan`、`/iterate` 工作流 | 暂不做 | 与本次痛点无关，可后续当技能加 |
| Claude CLI 后端 + plugin hooks | 不做 | |
| **v1 独有、必须保住** | `path-policy.ts`、`child/access-guard.ts`、`child/fixer-guard.ts`、duplicate guard、report artifact、`session-lineage.ts` | reference 里没有这层安全模型 |

---

## 3. 目标架构

### 3.1 三通道

```
父 sigma (pi TUI, wA:t1:p1)                    子 (真 pi TUI, 独占 tab wA:t2, --no-focus)
  │                                              ┌──────────────────────────────┐
  │ 1 tab create --label "σ role·name" --cwd      │ shell @ workspaceRoot        │
  │ 2 agent start <name> --kind pi -- <沙箱参数>   │  ├ herdr-agent-state.ts ─────┼──▶ herdr server
  │ 3 agent prompt <name> "@artifacts/context.md" │  └ sigma-child.ts (guard/ask)│    (状态 + session 路径)
  │                                              └──────────────────────────────┘
  │ 4 events.subscribe(pane_agent_status_changed / pane_exited)   ← 观测（推送）
  │ 5 读 agent_session.value 指向的 jsonl 末条 assistant message  ← 取交付物
  │ 6 pi.sendMessage({customType:"sigma_result"}, {steer,triggerTurn:true}) ← 交付
  ▼
  控制回程：herdr agent prompt <name>（steer）｜send-keys esc（打断）｜
            pane rename ✓name（完成）｜10min 后 tab close｜同名 resume 重开 tab
```

- **控制通道** = herdr `agent prompt` / `agent send-keys`（有就绪门、`agent_blocked`、`agent_prompt_stalled` 错误码）
- **观测通道** = herdr 状态事件 + child 的 session jsonl（路径由 herdr 直接给出，无需反查）
- **交付通道** = `pi.sendMessage` steer（父回合被唤醒，结果卡片进会话上下文）
- **整屏即默认**：每 child 一个 tab ⇒ 永远完整宽高，`pane zoom` 与 split-ratio 逻辑不再需要（`pane split` 仅留给未来"同 tab 内并排"）

独立 tab 的额外收益：herdr 的 `idle`（该 tab 已被看过）vs `done`（未看过的后台 tab 完成）正好对应"你看过了 / 还没看"，两者均可当完成信号用（§5.1），不区分你是否切过去看过。

### 3.2 为什么不用 `--mode rpc` 了

RPC 精准（correlated ack、结构化事件），但 child 无 UI ⇒ 必然重演 §1 的"权限受限"。
pane 模型放弃的只有一项：**steer 的 correlated ack**（§13 R7 用状态序列号 + 轮次计数补偿）。

### 3.3 命名与句柄（两层）

| 层 | 载体 | 生命周期 |
|---|---|---|
| 活动期句柄 | herdr agent name，必须匹配 `[a-z][a-z0-9_-]{0,31}`、同 session 内唯一 | agent 退出/被 release 即失效 |
| 持久句柄 | `~/.pi/agent/sessions/<workspace>/sigma/registry.json`：`name → {taskId, role, paneId, agentName, sessionFile, loadoutPath, finishedAt}` | 跨 pi 重启有效 |

约束：`subagent_message({name})` 与 `/live <name>` 一律**先查 registry 再解析 herdr name**；sigma name 由
`<role>-<taskIdPrefix>` 规范化生成（小写、非 `[a-z0-9_-]` 转 `-`、截 32 字），并做去重后缀。

---

## 4. `runtime/herdr.ts`（新，≈300 行）

### 4.1 传输策略

| 用途 | 方式 | 理由 |
|---|---|---|
| 低频动作（split / start / prompt / rename / close / focus） | `execFileSync("herdr", [...])`，解析单行 JSON | 语义稳定，不耦合协议 |
| 高频读（widget 刷新、状态查询） | `herdr api snapshot` 一次调用取全量（实测含 `agents[].pane_id/agent_status/agent_session.value/cwd/terminal_title`） | 一次调用替代 N 次查询 |
| 事件（完成、blocked、崩溃） | Unix socket NDJSON：`events.subscribe`（长连接）或 `events.wait`（单发，带 `match_event`） | 消除轮询 |

### 4.2 需要的 API 面（已实测存在）

```
pane split [--pane ID] --direction right|down [--ratio F] [--cwd PATH] [--env K=V] [--no-focus]   → .result.pane.pane_id
pane close <id> / pane rename <id> <label> / pane read <id> --source recent-unwrapped --format ansi
pane zoom [id] --on|--off / pane resize / pane layout --pane ID / pane get <id> / pane list --workspace W
pane run <id> <cmd> / pane wait-output <id> (--match T|--regex P) [--timeout MS]
agent start <NAME> --kind pi --pane <ID> [--timeout MS] -- [agent args…]      # 就绪门；blocked 时返回 agent_not_ready 但 name 仍可用
agent prompt <NAME> <TEXT> [--wait] [--until STATUS] [--timeout MS]           # 尊重 bracketed paste；已 blocked → agent_blocked；5s 无变化 → agent_prompt_stalled
agent send-keys <NAME> esc|ctrl+c / agent wait <NAME> --until blocked --timeout MS
agent get <NAME> / agent list / agent focus <NAME> / agent read <NAME> / agent attach <NAME> --takeover
tab create --label "σ role·name" --cwd P --env K=V --no-focus   # → .result.tab + .result.root_pane（child 主路径）
tab list --workspace W / tab focus <ID> / tab get <ID> / tab close <ID> / tab rename <ID> <TEXT>
worktree create [--branch B] [--base REF] [--path P] [--no-focus] / worktree open / worktree remove --workspace W
notification show <TITLE> --body TEXT --position top-right --sound request
events.subscribe / events.wait {match_event:{event:"pane_agent_status_changed", pane_id}}
pane report_agent --current --state idle|working|blocked|unknown [--message M] [--seq N] [--agent-session-path P]   # child 侧使用
```

### 4.3 硬性安全规则（写进代码，不靠 prompt）

1. 只允许操作 **自己创建并登记在 registry 里的 pane id**；禁止 `--current`、禁止裸 target（会命中用户焦点 pane）。
2. 禁止 `pane close`/`tab close`/`workspace close` 目标不在 registry 中；`herdr server stop` 永久禁止。
3. `HERDR_ENV != 1` 或 `herdr status` protocol ≠ 20 → 走 fallback，并在 board 上标注"headless（无 pane）"。
4. 所有创建命令带 `--no-focus`；所有动作失败即返回 JSON error（server error 在 stderr + exit 1，需分别解析）。

---

## 5. 生命周期状态机

### 5.1 状态

`queued → starting → active ⇄ waiting → (blocked →) done | failed | cancelled`，外加 `stalled`（观测态，非终态）。

| 状态 | 判定来源 |
|---|---|
| `starting` | pane 已建、`agent start` 未返回 ready |
| `active` | herdr `working`（scope 细化：child 侧 `report_metadata --token sigma.tool=<name>`，供 widget 显示） |
| `waiting` | herdr `idle`/`done` 且任务未交付（例如人正在 pane 里打字） |
| `blocked` | herdr `blocked` → 进 §9 路由 |
| `done` | 状态跃迁到 idle/done 且 jsonl 末条 assistant 非空 → 取报告 |
| `failed` | `pane_exited`（非预期退出/崩溃）或 jsonl 末条带 error stopReason |
| `stalled` | 距上次有效状态跃迁 > 60s 且无新 tool/turn 事件 → **仅 steer 一次，不杀进程** |

> **V4/V9 实测修正**：单看状态跃迁不够——child 从 `blocked` 被释放后会落到 `done`（未看过的 tab），看起来与"任务完成"相同。
> 所以完成判定 = **状态∈{idle,done} 且 jsonl 出现了比上次计数更新的、无待决 tool call 的 assistant 条目**。两个条件缺一不可。

### 5.2 删除的 v1 机制

- `idle_timeout` 杀进程树（`runner.ts:705-725`）→ 删除，`CHILD_FAILURE_KINDS` 移除 `idle_timeout`。
- `wall_timeout`（默认 1800s）**保留**：唯一能自动终止 child 的路径 = `send-keys esc` → 等 `idle` → `pane close`（记 `wall_timeout`）。blocked 状态不冻结 wall clock；权限类 blocked 最终会以 `permission_blocked` 失败类结束（§9.4）。
- 自动重试 `MAX_ATTEMPTS=3`：只对基础设施失败（spawn/pane 创建失败、`pane_exited` 且 jsonl 为空）重试。

### 5.3 取消与 resume

- 取消（父或人）：`agent send-keys <name> esc` → 会话与 pane 保留 → 任务进 `cancelled`，session 路径入 registry → 同名 `subagent_message` 原地续跑。
- 已结束 10 分钟后 pane 被回收：`subagent_message({name})` 重新 `pane split` + `agent start -- --session <原路径>` 并**重放 loadout**（§8.3）。

---

## 6. spawn 时序（H1′ 落地细节）

1. 为该 child 创建 tab：`herdr tab create --label "σ <role>·<name>" --cwd <workspaceRoot> --no-focus` → 读 `.result.tab.tab_id` 与 `.result.root_pane.pane_id`（**不再 split，child 天生整屏**）。
2. 预定 child session 标识：`--session-id <taskId>` + `--session-dir <sigma/sessions>`。**V5 实测：session 文件在第一条消息写入前并不存在于磁盘**，且文件名含 pi 自己生成的时间戳，所以 TaskRecord 先只记 `sessionId`，`sessionFile` 从 `agent start` / `agent get` 返回的 `agent_session.value` 回填（备选：按 `*_<sessionId>.jsonl` 后缀匹配）。
3. 写任务信封到 `…/sigma/artifacts/context/<name>-<ts>.md`（含 role 档案正文、报告格式、授权根说明）。
4. tab 的 root pane 就是 child 专用终端；创建时直接带 env：`--env PI_SIGMA_TASK_ID=… --env PI_SIGMA_ROLE=… [--env PI_SIGMA_ALLOWED_READ_ROOTS=…]`。
   （**用 `--env` 取代 v1 的进程 env 前缀拼接**；`HERDR_*` 由 herdr 自动注入 child。）
5. `agent start <sigmaName> --kind pi --pane <newPaneId> --timeout 60000 -- <沙箱参数 §8.2>`。
6. 就绪后 `agent prompt <sigmaName> "@/…/context/<name>-<ts>.md" --timeout 30000`（不带 `--wait`，立即返回）。
7. registry 落盘；widget 更新；**`subagent` 工具返回**：`{taskId, name, role, paneId, sessionFile, tab:"agents"}`。
8. 后台 watcher：`events.wait` 循环订阅该 pane 的状态事件与 `pane_exited`。
9. 完成 → 尾读 jsonl 取末条 assistant（=完整报告）→ 写 report artifact → `pi.sendMessage(steer)` → `pane rename ✓<role>·<name>`（tab label 同步）→ 10min 定时器 `tab close`。
10. widget 每 1s 调一次 `herdr api snapshot`（单调用，含全部 child 状态）。

---

## 7. 工具面 6 → 3

```python
subagent(agent, task, name?, model?, cwd?, workspaceRoot?, authorizedPaths?, wait?, timeoutSeconds?, allowDuplicate?)
subagent_message(name, message)                      # 运行中=steer；已结束=resume 重放沙箱
subagent_status(target?, includeReport?)             # 无 target → Job Board；数据源 herdr snapshot + TaskRecord
ask_question(question)                               # child-only → 转 herdr blocked + 30s 路由
```

- 删除：`subagent_spawn`、`subagent_collect`、`subagent_revive`、`/tasks`、`/live` 的自制 transcript 渲染。
- `subagent_status` 的 board 输出必须区分三态：`active`（真在跑）／`⛔ awaiting human permission`（§9.4）／`waiting`（空闲可续），避免把停滞误读成进展。
- `wait: true` 保留同步语义（父在本回合等），实现为"等同一 Promise"，不是轮询。
- `subagent` 描述照搬 reference 的纪律段（英文）：fire-and-forget、harness 会自动唤醒你、**禁止**写 sleep/tail/轮询脚本、**禁止**为"检查状态"再调工具、**禁止**编造结果；spawn 后要么结束回合，要么做别的独立工作。
- E8 的"任务拒绝指令 / 失败重派纪律"移入 child 侧任务信封模板，不再占父侧 prompt。

---

## 8. child 沙箱与声明式档案

### 8.1 `agents/*.md`（发现优先级 project `.pi/agents/` > global `~/.pi/agent/agents/` > bundled）

```markdown
---
name: explorer            # 保留 v1 三个角色名作 bundled 档案，向后兼容
description: Read-only codebase recon
model: qwen-token-plan-cn/qwen3.8-flash
thinking: low
tools: read, grep, find, ls
subagent_agents:          # 非空即授予 spawn 工具集，且限定目标白名单
auto-exit: false
interactive: false
read-roots: workspace, /tmp
blocked-reads: .env*, *.pem, *.key, credentials, secrets, *.sqlite, *.db
---
正文 = 角色 identity（system-prompt: append 时写入 --append-system-prompt）
```

### 8.2 参数构造（唯一入口 `buildChildArgs(loadout)`，spawn 与 resume 共用，杜绝漂移）

```
pi --session-dir <…> --session-id <…> --no-extensions --no-context-files --no-skills
   --no-prompt-templates --tools <allowlist> --model <provider/id:thinking>
   -e ~/.pi/agent/extensions/herdr-agent-state.ts   # ★ 必须回填，否则丢状态与 session 上报
   -e <runtime>/child/sigma-child.ts                # guard + ask_question + metadata token
   [-e <runtime>/child/librarian-tools.ts]          # 仅当 allowlist 含 web_search/web_fetch
```

### 8.3 loadout 快照

`<sessionFile>.sigma-loadout.json`：`{agent, toolAllowlist, model, thinking, spawnable, cwd, agentDir, readRoots, writeRoots, blockedReads, identityHash}`。
resume 时读取并交给同一个 `buildChildArgs()`——修掉 v1 "resume 可能带着全量扩展启动" 的风险。

---

## 9. blocked 路由（决策 4 的实现）

### 9.1 "30s 无键盘响应"用什么信号

herdr 事件词汇表**没有** input/keypress 事件（只有 `pane_output_changed`、`pane_focused`、`pane_agent_status_changed`、`pane_scroll_changed`…）。
语义等价信号 = **pane 状态是否离开 `blocked`**：child 侧 dialog 被答完，`pi.events.emit("herdr:blocked",{active:false})` →
状态回落 `working`/`idle`。因此实现为：父收到 `blocked` 起 30s 定时器，收到任一"离开 blocked"即取消。
（辅助判据：`agent read --source recent-unwrapped` 差分，用于 debug，不作决策依据。）

### 9.2 分流

| kind | 触发者 | 30s 后人仍无响应 | 通知 |
|---|---|---|---|
| `sigma:ask` | child 的 `ask_question` | **30s 后父可代答**：`agent prompt <name> "<答案>"` | `notification show --sound request` |
| `sigma:permission` | `access-guard` / `fixer-guard` 命中未授权根、危险命令 | **不猜、保持等待（永不 30s 升级）**。父无批准权 | 同上，widget 行常驻标红；每 5 分钟重复提醒 |
| `sigma:ui` | 第三方扩展自弹 dialog | 不猜，保持等待（永不升级） | 同上 |
| `unknown` | herdr 分类不确定 | 不做任何自动动作 | 仅 widget |

```ts
// sigma-child.ts 侧的权限类 blocked 必须带 kind=permission，父侧硬编码：
const PARENT_MAY_ANSWER_KINDS  = new Set(["sigma:ask"]);              // 只有 ask 能被父代答
const PARENT_MAY_CANCEL_KINDS  = new Set(["sigma:ask", "sigma:permission", "sigma:ui", "unknown"]);
// ↑ 父对权限类只有「取消 / 不重派」的权利，没有批准权
```

**语义**：权限类 blocked 是一次**人的决策**，超时不改变它的归属。宁可停滞，不可静默放行——这正是 §1 里"权限受限"被修好后唯一需要守住的边界。

### 9.4 权限类长期阻塞的兜底

父不会被唤醒代批，因此需要明确的"停滞可见性"：

1. child 进入权限类 blocked 时，widget 行常驻 `⛔ awaiting human permission · <被挡路径/命令>`；`subagent_status` 的 board 里同一条目单独成段（不是 `running`）。
2. `notification show --sound request` 每 5 分钟重复，直到离开 blocked（首次触发立即发）。
3. **wall clock 不因 blocked 冻结**：到 `timeoutSeconds`（默认 1800s）走 `send-keys esc` → 等 `idle` → `pane close`，任务以新增失败类 `permission_blocked` 结束（`types.ts` 的 `CHILD_FAILURE_KINDS` 增项），报告里带**具体被挡路径与所需授权参数**，父据此改写任务书重派，而不是猜。
4. 并发槽位：权限类 blocked 会占住 `MAX_ACTIVE_CHILDREN=3` 之一（见 R9）；队列泵送 `pump()` 照常，不会饿死其他任务，只是少一格。

### 9.3 v1 对照

v1 行为 = 全部 dialog 静默 `cancelled`（`runner.ts:664-666`），父不知、人不知。v2 是最差路径的替代：显式、可路由、可归因。

---

## 10. `/live` 新语义（决策 2 的延伸）

| 调用 | 行为 |
|---|---|
| `/live` | 列出 registry + `herdr api snapshot` 里的 child tabs（≥2 个时用现有 `picker.ts` 选）→ `herdr tab focus <tabId>`；只有 1 个活动 child 时直接跳过去 |
| `/live <name>` | `herdr tab focus <该 name 的 tabId>`（等价于"跳到那个真 pi 会话"）。**无需 zoom**——独立 tab 本来就是整屏，"窗口很小"由拓扑解决 |
| child 已回收 | 提示"pane 已回收，session 在 `<path>`"，`/live <name> --resume` 重开 pane 并 replay loadout |
| 非 herdr 环境 | 退回 v1 jsonl viewer：文件冻结为 `live-viewer-legacy.ts`，只维持可读，不再加功能 |

副作用说明：herdr 里 `idle` = "就绪且其 tab 已被看过"，未看过的后台 tab 完成报 `done`。独立 tab 拓扑下两者都当完成信号处理，所以"你没切过去看"不会误判，也不会影响交付。

---

## 11. 兼容性与迁移

- TaskRecord 增量字段：`paneId`、`herdrAgentName`、`loadoutPath`、`blockedSince`、`tabId`。旧字段全部保留（`reports/`、`attempts/`、`objectiveHash`、`systemSnapshot`）。
- 一轮 deprecation shim：`subagent_spawn → subagent`、`subagent_collect → subagent_status(wait)`、`subagent_revive → subagent_message`；命中即在返回里打迁移提示。
- v1 E1–E8 归属：E1/E2/E4/E6 语义保留换实现；E3 数据源改 herdr snapshot；E5 duplicate guard 原样保留；E7 降级为 board 字段（push 模型下仍需"已读"标记，但不再要求显式 collect）；E8 大部分删除。
- `AGENTS.md` 的"委派"小节需同步改写（工具面 6→3、`/live` 语义变化）。

---

## 12. 分期与验收

| 阶段 | 内容 | 验收（可跑） |
|---|---|---|
| **H1** | `runtime/herdr.ts` + pane runner；**每 child 一个 tab**（`tab create --label σ role·name --no-focus`）；删 RPC runner 主路径与 idle-kill | 同一父会话并发 3 个 child，各自独占一个整屏 tab（label 带 role）看得见真 pi 在跑；父不阻塞；结果自动以卡片进会话 |
| **H2** | 事件驱动状态机 + `pi.sendMessage(steer)` 交付；`/live` 改 focus/zoom；删 `live-output.ts` | 慢 provider 不再被误杀；stalled 只报一次；`esc` 打断后同名可续 |
| **H3** | `agents/*.md` 档案 + `buildChildArgs()` + loadout 快照 | 不改代码新增一个受限 agent；重启后按 name resume 仍带同一沙箱（校验 `--tools` 与 `-e` 集合） |
| **H4** | 工具面 6→3 + widget + `registerMessageRenderer` | 父侧工具 prompt 字符数 ≥ −40%；`/live <name>` 一次调用全屏可读 |
| **H5** | blocked 路由（ask 30s / 权限类永不升级）+ `notification show` 重复提醒 + `permission_blocked` 失败类 + fixer worktree 隔离（可选开） | 越界写：pane 停在 blocked，父**不会**被唤醒代批（构造用例断言）；父取消可成功；到 wall timeout 得到含被挡路径与所需参数的失败报告 |
| **H6** | headless fallback 收口 + 集成测试（隔离 herdr session，**禁止触碰当前 wA workspace**） | `npm run test:integration` 覆盖 spawn→steer→ask_question→interrupt→resume→回收全链 |

删除清单：`live-viewer.ts`(696，降级为 legacy fallback)、`live-output.ts`(40)、`main.ts` 里 `subagent_spawn/collect/revive` 三个注册块、`runner.ts` 的 `idleCheckHandle` 与 dialog 自动拒绝块、`types.ts` 的 `idle_timeout` 失败类、E8 父侧纪律段。

---

## 13. 风险

| # | 风险 | 缓解 |
|---|---|---|
| R1 | herdr 是私有协议（protocol 20 / schema_version 1），升级可能 breaking | 启动时 `herdr status` 版本闸门；只用 CLI 稳定子集；`herdr api schema` 生成契约测试 |
| R2 | 1 child = 1 个完整 TUI 进程（内存、滚动缓冲） | 并发保持 3；完成后 10 分钟回收；widget 折叠 |
| R3 | `agent prompt` 是"打字"，无 correlated ack | 用 `state_change_seq` / jsonl 轮次计数确认落包；超时未变 → 明确报 `not_delivered` 而不是假装成功 |
| R4 | alt-screen 滚出的内容不可回捞（herdr 文档明确） | 报告**只**从 jsonl 取，`pane read` 仅用于 debug 证据 |
| R5 | `--no-extensions` 忘记回填 herdr integration → 活性与 session 路径全瞎 | `buildChildArgs()` 内硬断言该扩展必须在列表里 |
| R6 | child TUI 会继承 `HERDR_*`，可自行 `pane close` 别人 | sigma-child 侧不注册任何 herdr 控制工具；guard 扩展拒绝 child 执行 `herdr pane/agent/tab/worktree` 写命令 |
| R7 | 30s 升级误判（人在 child pane 里打字但状态还没变） | 升级前做一次 `agent get` 复查状态；仍在 blocked 才 steer 父 |
| R8 | tab focus 打断用户视线 | 只有用户主动 `/live` 才 focus；系统侧永不 focus（`--no-focus`） |
| R10 | 每 child 一个 tab ⇒ tab 数增至 4（已确认接受） | 回收即 `tab close`；`agent_panel_sort = "spaces"` 下 `σ` 前缀会让 child tabs 自然聚在一起 |
| R9 | 权限类 blocked 永不升级 ⇒ 可能长期占死 3 个并发槽之一 | 唯一解锁者是用户本人（批或改派）；重复桌面通知 + widget 标红 + `subagent_status` 单独成段保证不"静默失踪"；最终受 wall timeout 收敛为 `permission_blocked`。缓解手段是把 fixer 默认放进 git worktree（H5），让授权根在 spawn 时就给够，而不是运行时讨要 |

---

## 14. V 系列实测结果（已跑完，实验室 tab `wA:t2` 已关闭）

实验环境：临时 tab `σ-v0 lab`（同一 workspace `wA`，`--no-focus` 创建，全程未抢用户焦点），
在其中跑真 pi TUI 子会话，共 3 次极小模型调用。产物保留在 `/tmp/sigma-v0/`（session、探针扩展、订阅脚本、事件日志）。

| # | 结论 | 证据 | 对设计的影响 |
|---|---|---|---|
| **V1** | ✅ `--append-system-prompt "@/abs/path"` 会**读文件内容** | child 原样拄出了只存在于 `sp.md` 里的 `PROBE-SYS-Prompt-MARKER-1234` | identity 走文件引用， argv 长度/转义不用担心（§8） |
| **V2** | ✅ argv 逐字传递，含空格项不被切分 | `agent start` 返回体直接回显 `argv:[…, "--name", "sigma v0 probe with spaces", …]` | 沙箱参数可靠；**返回体自带 argv → 直接当审计日志** |
| **V3** | ✅ `tab create --env` 完整继承 | pane 内 `env=[hello]`、`HERDR_PANE_ID=wA:p2`、`HERDR_SOCKET_PATH=…/herdr.sock` | 授权根用 `--env` 传递成立；child 内可直接调 herdr CLI |
| **V4** | ✅ 长连接订阅可用，一包多订阅 | `subscription_started` + `pane.agent_status_changed` 实时推送 | 有两个坑，见修正 ①② |
| **V5** | ⚠️ 部分：`--session-id` 接受任意串（实测 `sigma-v0-e1`），但**文件在首条消息前不存在** | `ls sessions/` 空 → prompt 后 3535 字节 | §6 步骤 2 已改为从 `agent_session.value` 回填 |
| **V6** | ✅ 核心机制：child 内自定义扩展能驱动 `blocked` | `pi.events.emit("herdr:blocked",{active:true,label})` → 3s 后 `agent_status:"blocked"` 且事件被推送 | §9 全链路成立，无需 `.ask` sidecar |
| **V7** | ✅ 结构确认 | session 条目带 `parentId` 链；末条 assistant 即最新回复 | 报告取末条 assistant；H2 补多轮 steer 用例 |
| **V8** | ✅ resume 无损 | `/quit` 退出（name 自动释放、pane 回 shell）→ `--session <旧路径>` 重启后正确复述上一轮标记词 | 持久句柄必须自建（herdr name 退出即没）；§3.3 两层句柄得到实证 |
| **V9** | ✅ `blocked` 无 herdr 侧超时 | 保持 `blocked` ≈88s 不被重分类，直到主动释放 | **支撑你定的"权限类不猜、保持等待"在技术上真能等** |
| **V10** | ✅ guard 可以挂起等人 | pi 官方范例：`pi.on("tool_call", async (e,ctx) => { const ok = await ctx.ui.confirm(…); if (!ok) return {block:true} })` | `access-guard` 从 `deny` 改 `await 人` 可行（§9.4） |

### 据此的设计修正

① **`events.subscribe` 的 `pane_id` 过滤被接受但不执行**（实测：订阅时写 `{type:"pane.exited", pane_id:"wA:p7"}`，服务端回 `subscription_started`，
然后照样推来 `w8:p1-p4` / `w9:p1-p2` 的 `pane_exited` 和 `wA:t2…t6`（本会话早先已关闭的 tab）的 `tab_closed`）；`pane_id:"*"` 被拒（`pane_not_found`）。
→ **唯一可靠的守卫是客户端自己的 watch list**（pane ∷ tab 两级，均在事件携带时才比对；两者都没有的事件一律丢弃），
并且：**破坏型事件（`pane_exited` / `agent_status:unknown`）必须再用 `Herdr.isPaneLive()`（一帧 `api snapshot`）确认后才能判定死亡**。

①′ `pane.agent_status_changed` 的事件体**不含 `state_change_seq`**（字段：`agent/agent_status/display_agent/pane_id/state_labels/title/workspace_id`）
→ seq 单调过滤仅对带 seq 的事件族有效，不能当作主防线。

② **事件名是逐族混用的，不是 subscribe/wait 各一套**（实测：`pane.agent_status_changed` 以点号抵达，
而 `pane_exited` / `tab_closed` 以下划线抵达，尽管两者都是用点号名订阅的）
→ 入口处 `canonicalEventName()` 统一为下划线规范名，业务代码**永不**直接比较服务端原始字串（`rawEvent` 另存一份供诊断）。

③ **状态跃迁不足以判完成**（blocked 释放后也是 `done`）→ 已写进 §5.1 判定式。

④ **`agent start` 返回体的 `focused:true` 是 pane 内焦点，不是 UI 焦点**（实测 `workspace.active_tab_id` 始终为 `wA:t1`）
→ R8 成立；但系统侧永不主动 `tab focus`。

⑤ **steer 消息不需要 flatten 换行**（实测：带 `\n` 的 prompt 原样落到**一条** user 消息，未被拆成多轮）
→ reference 1 为 tmux 写的 `replace(/\s*\n\s*/g," ")` 补丁**不搬**，`subagent_message` 可以直接发 markdown。

⑥ **session 文件不记录 system prompt**（只有 `session` / `session_info` / `model_change` / `thinking_level_change` / `message`）
→ 无法从 jsonl 审计子会话被套了什么指令 → §8.3 的 loadout 快照不是可选项，是必需项。

⑦ 实测 `thinking_level_change: max`：child 会继承全局思考级别 → 档案里**必须显式写 `thinking`**，否则 scout 也会用 max 烧 token。

⑧ 运维坑记录：实验里 `pkill -f sigma-v0/sub.mjs` 自匹配到了调用它的 bash，直接杀掉了自己——
→ H1 的 cleanup/回收代码里**禁止用 `pkill -f <包含在自身命令行的模式>`**，统一用记录的 pid 或 `pgrep -P`。

⑨ **同步 herdr 调用会饿死事件订阅**（实测：`herdrCli` 用 `execFileSync`，child 整个 turn 期间事件循环被占住，
`events.subscribe` 已送达的数据只能留在 socket buffer 里，导致刚 prompt 完就断言事件时拿到空集）
→ 代码层已分两个入口：`herdrCli`（sync，仅限非等待型快调用）与 `herdrCliAsync`（`execFile`）；
**所有 wait 样式（`prompt --wait`、`agent wait`、`agent start`）必须走异步**，`Herdr.promptAsync` 已提供。
→ 副作用：异步 prompt 返回后仍需至少 yield 一次再断言事件（探针里用 300ms）。

⑩ `pane.agent_status_changed` 的 event data **不含 `state_change_seq`**（字段为 `agent/agent_status/display_agent/pane_id/state_labels/title/workspace_id`），
所以单调过滤只能防住带 seq 的那类事件；`stale` 判定不能单独依赖事件体，必须同时按 pane 过滤且仅接受自己正在跟踪的 pane。

⑪ **错误回复可能带派生 id**（实测：请求 id `sub2`，错误回复 id 变成 `sub2:sub:0:probe`）
→ 若只按精确 id 匹配，该 pending 永不会结算，调用方只能干等到自己的超时。
`HerdrSocket.dispatch` 已改为“先精确、后 `key:` 前缀”匹配，并由单测 `derived error ids still resolve` 固定行为。

⑫ **服务商会直接重置连接**（实测：非法订阅后另一条连接收到 `ECONNRESET`）
→ 重连改为指数退避 + 上限 8 次，超限后发 `reconnect_gave_up`，调用方降级为 `Herdr.snapshot()` 轮询（可降级，但不能静默）。

---

## 15. 实施进度

> **本节的使用规则**：只有下面的《当前状态》是权威的。往下各 `Dxx` 小节是**过程记录**，
> 允许保留已被推翻的判断（它们解释了坑是怎么踩出来的），但每当中途结论被推翻，必须在
> 小节标题里写"历史/已被下文取代"——一份在错误地图上做规划的进度文档比没有更危险。
> 本轮就出现过：`待做` 里还挂着早已完成的 H1-b/H1-c，以及一句已被实测推翻的
> "D17 blocked-on-herdr"。

### 当前状态（交接链路 `5dd9082 → a94f2c0 → 703776f → 2f7e1fb → dc06624 → 8a00703 → probe-stalled → 本文档更正`，工作树干净）

| 里程碑 | 状态 | 证据 / 缺口 |
|---|---|---|
| H1-a herdr 客户端 + 围栏 | ✅ | `test/herdr.test.ts`、`probe:herdr` |
| H1-b pane 版 runner | ✅ | `probe:pane` **19/19** |
| H1-c 后端选择 + 推式交付 | ✅ | `verify-push-rpc`、`test/backend.test.ts` |
| H1-d `/live` 跳真实 tab | ✅ | D13/D14 修完，真人可用 |
| D19 fixer 的 `run` | ✅ | `d4b1ebf`，`test/fixer-exec.test.ts` |
| D21 父链接 + 灯（两全） | ✅ | `verify-pane-manager` PASS：`unknown, idle, working` + header `parentSession` |
| 就绪门（加强版：稳定 idle + 超时快照 + 可见判决） | ✅ | `probe:pane` **20/20**；`phases: child ready in pane \| child at a stable prompt \| child working \| task delivered` |
| D22 kill-switch 未知取值 | ✅ | 4 类取值钉死，含"强制 rpc 时不得探测" |
| **D17 pane resume** | ✅ **已闭合并放开** | `verify-pane-resume` **PASS**：同文件原地续写、session id 保留、两轮恰好 2 条 user 消息；`main.ts` 的拒绝分支已删除。回归尺子：`npm run verify:pane:resume` |
| **H2 剩余三项** | ❌ | 父侧 cancel 出口（今天只能去 tab 里手工打断）、**结果卡渲染**；第三项 stalled 已落 `703776f`，**3f 已闭**（`probe:stalled` 7/7 ×3 真跑），收口只剩 3e 与 3g |
| **H3 角色档案** | ❌ | 工具面目前只有 `ROLE_TOOLS`，explorer 仍拿得到 bash |
| **H5-blocked 路由** | ❌ 未做 | 地基已在 D18 打通 |
| **rpc fallback 是否会退化** | ❓ 未验 | 本轮所有验收只覆盖 pane 路径；rpc 侧无预写 header、无父链接 |
| 单元层 | ✅ | `npm test` **112/112**、typecheck 0 real / 0 noise；`probe:pane` **20/20**；`probe:stalled` **7/7 ×3** |
| 安装链路 | ✅ | `verify-runtime-link.sh` → in sync |

### 交接（本会话暂停；下一会话从这里接手）

**接手前先确认环境一致**（30 秒，别用叙述代替）：

```bash
cd /home/oyxl/Projects/pi-sigma-enhancements && git log --oneline -3 && git status --short
npm test                                   # 期望 107/107 + typecheck 0/0
~/Tools/scripts/idle-run 75 780 -- npm run probe:pane   # 期望 20/20，无残留 tab
```

**HEAD 里确实有的**（逐条可回查）：

| 提交 | 内容 | 证据状态 |
|---|---|---|
| `5dd9082` | `attemptDurationSeconds` 只计本轮 | 单测钉住 |
| `a94f2c0` | `/live` 认 tab 上那串 session 前缀（别名解析，歧义时拒猜） | 单测 + 真人待验 |
| `703776f` | **F1 `stalled` 判定，只报不杀**（阈值 180s、三来源活动信号、5 个清标点、Job Board/`/tasks`/详情四处呈现、steer 推送上限 2） | 单测 8 条厚覆盖 **+ 真实孩子上 3/3 次观察到标记升起与清除**（`probe:stalled` 7/7，注入 20s 预算，监督 tick 独自判定） |
| `2f7e1fb` | `idle-run` 对策略**透明**（递归校验 `--` 后的命令、resolved 绝对路径匹配、禁嵌套） | 单测钉住 `-- rm -rf` / `-- bash -c` / `-- node -e` 仍被拒 |
| `dc06624` + `8a00703` | 撤回**从未存在**的转录 heal 的悬空 import；§16 假通过清单 | 见 §16.2，本会话最重要的教训 |
| `7b3d462` | `scripts/probe-stalled.ts` + 5 条离线测试 + `probe:stalled` script（**3f 闭合**，子代理 `775c9629` 交付） | 父侧亲验 `npm test` 112/112、typecheck 0/0 |
| `3cee2c8` | 本交接段的更正：3f 记为已闭、撤回“两次派发都被拒”那句错误论断、新增 §16.4 | 文档-only |

**HEAD 里没有的（别以为有）**：

- 转录改名 heal（`newestTranscriptFor` / `noteTranscriptMoved`）**从未进树**。`2f7e1fb` 的 message 描述了它，`dc06624` 已纠正。→ **3i 已被反例否证**（`probe:stalled` 3/3：记录路径全程存在且持续增长、目录里带该 uuid 的文件只有 1 个），**不要再按“pi 改名”假设重写**。同时留下更硬的一条：3 次运行清除 stalled **全部**靠转录 mtime 救援，没有一次来自 progress——真实 pane 孩子单回合内根本不发 progress，所以 `transcriptActivityMs` 是这条路径上**唯一**的救命信号，它一坏 180s 阈值就会常态化误报（→ 提高 3g 的优先级）。
- **3e**（`stalled` 会给已消失的记录 nag 一次）**未修**。它与 3i 极可能同根因，但**没有任何证据支持这个因果**——今晚那次 `stalled` 通知对应的孩子没有活体对应（`active: []`、0 个 running 记录、全库按 uuid 搜不到转录、无 tab），这既是事实也是谜。**3f 给了它一条约束**：真孩子的 mtime 与 progress 信号都被证明是好的，所以幽灵不可能来自“读不到活动”，只能来自“记录还活着而孩子早死了”——修法因此是**活体门**（pane 存活 + 记录未被终态化才允许标 stalled），不是活动信号加固。

**派发的真实结局（我差点把交接写反）**：两次 `subagent` 都回 `No result provided`，我便写下“两次都被拒”——**错**。Job Board 里 `775c9629 “3f 端到端” status=completed`，磁盘上有 `scripts/probe-stalled.ts`（30KB）+ `package.json` 新 script + 5 条离线测试，`npm test` 112/112 我亲自验过。⇒ **该返回值只说明“结果没交到我手上”，不说明孩子没跑**；判据只能是 `subagent_status` + 磁盘现场。教训并入 §16.4。只有“3i 取证”确实没有对应记录（探针运行中反倒看到一个来源未查的 `σ fixer·26a8` tab）。

1. **3i 不必按原样重做**（假设已被 3f 否证）。要闭合它请改做：**复现今晚那次幽灵告警**（记录在、`active: []`、无转录、无 tab），并顺带覆盖 `pane disappeared` 与 workspace 换代（`wA→wD`）两条路径。
1x. **（原文，供对照）3i（取证，应拆成只读一步）**——把自己当样本：读自己那条 `tasks/*.json` 的 `childSessionPath` / `attempts[].sessionPath`，`test -e` 那个路径，再 `ls | grep <uuid>` 看同 uuid 文件名集合与 mtime（间隔 20s 采两次）。三选一结论：(A) 改名成立→才允许动 `runtime/task-manager.ts` + 新 `test/transcript-heal.test.ts`；(B) 不成立→F1 信号是好的，误报另有原因；(C) 样本不足。**建议改用 explorer 做第 1 步**（只读、无写权限诉求），把"若 (A) 才实现"作为第二跳——被拒原因未知，但把取证与实现塞进同一个 fixer 任务、且授权 `/home/oyxl/.pi/agent/sessions`（家目录子树），是嫌疑最大的两处。
2. **3e（下一个最该做）**——给 `stalled` 加**活体门**：只有该任务仍有可指认的活 attempt（pane 存活 + 记录未被终态化）时才允许标 stalled，否则宁可什么都不报。3f 提供了约束性反例：真孩子的 mtime 信号完好，所以幽灵不可能来自“读不到活动”，只能来自“记录还活着而孩子早死了”。
2x. **（已完成，任务书留档）3f（端到端观察 stalled）**——写 `scripts/probe-stalled.ts` + `package.json` 一条 `probe:stalled`：阈值用 **构造选项注入**（`TaskManager` 支持，见 `test/stalled.test.ts`；注意 `STALLED_THRESHOLD_MS` 是模块加载时从 env 算的，改 env 需重启父进程，别走这条路），跑 4 项断言：标起来 / 落下去（phase 恢复真实文本）/ 全程 `status===running` 且 `pid` 不变且 abort 未触发 / 顺带观测 `childSessionPath` 是否存在（**只观测不断言**，3i 在独立取证）。禁止改 `runtime/*`。
3. **本会话终点**：工作树干净；HEAD 以 `git log --oneline -1` 为准（本节自身的最后几次更正提交会让任何写死的 sha 立刻过期——上一版写 `3cee2c8` 时 HEAD 已经是它后面那个）。没有未提交的代码改动，没有活跃子代理（`active: []`、`queued: []`）。父侧模块（`exec-policy`/`task-manager`/`probe-stalled`）需 `/reload` 后生效——**本轮已 reload 过一次**，所以 `7b3d462` 之后的两次提交只需再 reload 才会被下一次会话读到（文档改动不需 reload）。
   环境侧一处遗留状态由父 agent 手动改回：`~/.pi/agent/settings.json` 已恢复原样（此前一次技能装试用 `enabledSkills` 白名单挡过 35 个陈旧的 `max/*`，现已撤销）；`maxplus` 技能**未安装**，`max:write-release-notes` 在 `~/.pi/agent/skills/max/` 下**不存在**——这两件事本会话未处理，别在交接里当成已完成。
4. **3g（真正的分辨率修复，落在 `pane-runner.ts`）**——`activityAt` 只在 herdr 状态**跃变**时发，所以阈值只能取 180s 兜；要降到 30-60s，需把 tool 级事件（`report_metadata --token sigma.tool=<name>`）或 `pane read` 尾部哈希变化接到同一个 `progress()`。这是 F1 的上限，不是它的补丁。

**纪律（本会话实证过的四条）**：脚本化编辑后立刻 `git diff --stat`，只有 import 变化就是没落地（§16.2）；绿灯只证明既有断言未坏；并发有孩子活着时**禁止按 `σ` 前缀批量回收 tab**，逐个核对 label 与自己孩子的短 id（`probe-stalled` 已把这条写成离线测试：只有本次运行自己的 tab 可被回收）；以及**判断派发结局只能看 `subagent_status` + 磁盘现场，不能看工具返回值**（§16.4）。


已知未消除的耦合（不是待做，是要盯着的风险）：
1. 就绪判定用的是 `agent_status === "idle"`——这是我**推断**出的 herdr 行为契约，herdr 文档没写。
   **已缓解（不是消除）**：门的条件改成"连续 `IDLE_STABLE_SAMPLES=2` 帧 idle"+ 硬超时，超时会带上
   `readinessSnapshot()`（`status/interactive_ready/title/session`）；外部先例（tmux-pilot 的
   `tp send --wait`，其支持列表恰好含 `pi`）用的正是"生命周期态 ∧ 提示符可输入"的合取式，并一律带超时。
   判决还通过 `progress()` 进入任务记录（成功运行时的 `note()`/stderr **只在失败时才被持久化**，
   `task-manager.ts:989`，所以只写 stderr 的诊断在健康状态下等于没有）——`probe:pane` 现在有专门一条
   断言"readiness 判决必须作为 phase 出现"。
   **残留代价**：若 herdr 从此不再报 `idle`，每个孩子都会先白等满 `READY_TIMEOUT_MS`（60s）再落到
   投递确认环；这是拿启动延迟换正确性，值得，但要知道它在那儿。
2. `pane run` 的引用正确性只对 bash 类 shell 成立（round-trip 断言用 bash）。
3. 3 路并发 + sweep 的组合在新路径上没测过（脚本最多 2 个孩子）。

### 历史小节（结论可能已被推翻，按时间顺序往下读）

### H1-a（已完成）：`runtime/herdr.ts` + 冒烟探针

交付：
- `runtime/herdr.ts`：上下门探测与协议闸门（`detectContext` / `status` / `SUPPORTED_HERDR_PROTOCOL`）、双传输（`herdrCli` / `herdrCliAsync` / `HerdrSocket`）、
  `OwnedSurfaces` 安全围栏（非自建 pane/tab 一律 `not_owned` 拒绝）、facade（`createChildTab` / `startAgent` / `promptAsync` / `interrupt` / `quit` /
  `get` / `snapshot` / `renamePane` / `closeTab` / `notify`）、命名与 blocked label 编解码。
- `scripts/probe-herdr.ts`：契约测试/冒烟 harness（`npm run probe:herdr`），**只操作自建 tab**，跑完自动回收。

### 实测输出（三轮）

| 模式 | 结果 | 耗时 | 模型调用 |
|---|---|---|---|
| `--no-prompt` | 11/11 PASS | 5.8s | 0 |
| 完整 | 18/18 PASS | 7.6s | 1 次极小 |
| `npm test` | 41/41 PASS | 2.2s | 0（含 11 个新增 herdr 单测） |

完整链路已验：`tab create --no-focus` → 用户焦点未被抢（`focused_tab_id` 仍为 `wA:t1`）→ `agent start` 就绪门（3.1s）
→ argv 回显审计 → herdr 报出 session 路径 → socket 订阅 + watch → `promptAsync --wait` 收到
`working → done` 事件流 → 从 jsonl 取到末条 assistant（"PROBE-OK 7"）→ `agent read` 文本（1363 字）
→ `isPaneLive` 双向断言 → `✓` 重命名 → `/quit` → `tab close` → owned 集清空。

### H1-a′（已完成）：接口自评 + 实测回坑修复

复审发现 7 个真缺陷，已全部修并回验（`--no-prompt` 11/11、完整 18/18、`npm test` 41/41）：

| # | 缺陷 | 后果（若不修） | 处置 |
|---|---|---|---|
| D1 | `readAgent` 走 JSON 解码 | `pane read`/`agent read` 实测是**纯文本** → 直接抛 `bad_json` | 新增 `herdrCliText` 传输，read 类走它 |
| D2 | 依赖服务端 `pane_id` 过滤 | 过滤**不生效** → 其他 session 的积压 `pane_exited` 会被误读成“孩子死了” | 客户端 watch list（pane+tab）+ `isPaneLive()` 二阶确认 |
| D3 | 事件名按“subscribe 点号 / wait 下划线”理解 | 理解本身就是错的（逐族混用）→ 字符串比较全部失效 | `canonicalEventName()` + `HERDR_EVENT` 常量，`rawEvent` 仅供诊断 |
| D4 | pending 按精确 id 匹配 | 错误回复带派生 id → **请求永不结算，runner 挂死** | 前缀匹配 + 单测固定 |
| D5 | `startAgent` 同步且可阻 60s | 多 child 场景下会冻结 widget 与其他 child 的事件处理 | `startAgentAsync`；同步版注明仅限无订阅时 |
| D6 | 重连固定 2s 无限重试 | 服务端已死时无限背重试、永不降级 | 指数退避 + 8 次上限 + `reconnect_gave_up` |
| D7 | 死代码 `Herdr.events` 字段 | 删字段时漏删 `setMaxListeners` → 构造即崩溃（被冒烟测试当场抓住） | 已清；证明“有可跑冒烟测试”本身就是价值 |

新增可测试接缝：`HerdrSocket.ingestLine(line)`——把“服务端不会按需重现”的重放过滤语义变成确定性单测。
未动接口：`Snapshot` 补 `focused_tab_id/panes/tabs/protocol/version` 字段（实测 `api snapshot` 全部具备）。

### H1-b（已完成）：`runtime/pane-runner.ts` + 端到端验收

交付：`runPaneChild(options) → ChildRunResult`，与 legacy RPC runner **同一契约**（`ChildRunOptions`），
`TaskManager` 可无感换后端（`options.runChild` 注入点已存在）。含任务信封落盘、`--env` 授权根下传、
电平触发监督、jsonl 报告提取、基于 transcript 的真 ack 转发通道、取消/超时 interrupt、10 分钟保留回收。

```
npm test          51/51 PASS  2.6s    （0 token）
npm run probe:pane 19/19 PASS  38.8s  （3 次模型调用：完成 / steer / 取消）
```

关键验收事实：`report extracted "PANE-OK 7"`、`steer acked via transcript`、
`steered child reports the steered answer "STEER-ACK 300"`（运行中纠偏真的生效并被等到）、
`cancel returns cancelled exit=130 partial=58B`（取消保留部分产出与会话）、`no leftover σ tabs`。

### H1-b 期间新发现的 4 个坑（都已进代码）

| # | 坑 | 处置 |
|---|---|---|
| D8 | `tab create` 不带 `--workspace` 时，child tab 会落到**别的 workspace**（实测 `wB:t3`，而调用者在 `wA`） | `createChildTab` 强制带 `--workspace`，默认取 `HERDR_WORKSPACE_ID`；无 id 直接报 `no_workspace` |
| D9 | 新建 tab 的 shell **还没到提示符**，此时 `pane run` 的命令被静默丢弃（首两次"env 没生效"就是这个假象） | 新增 `runInPaneUntil`：写文件 + split-marker（`echo SIG""MA_DONE0`）等 `wait-output`；`agent start` 自带就绪门，只有"往 shell 打字"这条路需要它 |
| D10 | `wait-output` 会被 shell **回显的命令行本身**匹配到 → 假阳性（曾误报"命令已落地"） | marker 用拆分写法：回显里是拆分形态，输出里才是合并形态 |
| D11 | **未应答的 steer 会被当成完成**：child 正在输出长回答时，steer 已进 transcript，但最后一条 assistant 还是 steer 前的内容 → 旧判定直接返回旧答案，**纠偏被静默吞掉** | `lastSettledReport` 增加"最新一条 message 必须是 assistant"规则；配单测 `an unanswered steer blocks completion` |

另：`--env` 传**含空格与引号的 JSON 原样可用**（实测 `{"roots":["/tmp/a b","/tmp/c,d"],"n":7}` 逐字到达），
所以 v1 的授权根可以继续走 env，不需要 base64；但路径含 `"` 的场景仍建议 base64（已验证同样可用）。

### H1-c（已完成代码，待一次真人冒烟）：后端选择 + 推式交付

交付：
- `runtime/backend.ts`：`selectBackend()` 三态（`auto`/`pane`/`rpc`）+ `runnerFor()`。
  `PI_SIGMA_BACKEND=rpc` 是即时回退开关（不用改代码）；不在 herdr 里自动降级 RPC。
- `runtime/main.ts`：
  - `RuntimeEntry` 带 `backend`/`reason`，`TaskManager` 通过既有 `runChild` 注入点换后端（编排逻辑零改动）。
  - `pushTerminalResult()`：`awaitTerminal` → `pi.sendMessage({customType:"sigma_result"}, {triggerTurn:true, deliverAs:"steer"})`，
    即 §0 决策 6 的"父不必 collect、结果自己唤醒父回合"。**带一个守卫**：投递前比对 `activeSessionFile` 与派生时的
    session 文件，用户已切走时不投（报告仍留在 board 上，由 `subagent_status` 取）。
  - `subagent` 默认**非阻塞**（返回 `delivery: "push"` 确认），保留 `wait: true` 的同步语义；
    工具描述换成 reference 的纪律段（禁止轮询/禁止编造结果/ spawn 后要么结束回合要么做别的）。
- 加载体检（0 token）：`pi --mode rpc --no-extensions -e runtime/main.ts` + `/tasks` 扩展命令
  → 收到 `No Pi Sigma …` 的 `extension_ui_request`，证明新 `main.ts` 能被真实 pi 加载并注册命令/工具。

### 已证明 vs 未证明（不含糊）

| 已实测证明 | 还差一次真人冒烟 |
|---|---|
| pane 后端端到端：完成/steer 真 ack/取消保留会话/无泄漏（`probe:pane` 19/19） | `pi.sendMessage` 在**真实父会话**里把报告推成新一轮 turn（需要 `/reload` 后真人跑一次） |
| TaskManager 注入点可换后端（51/51 单测 + 加载体检） | `/live` 改成"跳到 child tab"（下一步 H1-d） |
| 扩展命令路径可加载执行 | `--session-id` 在 pane 模式下的 revive/续跑语义（v1 已验证，pane 需复验） |

### H1-d（已完成）：`/live` = 跳到 child 的真实 tab

- `Herdr.findTabByLabel(label)`（只读查表）。
- `focusChildTab(task)`（放在 `pane-runner.ts`，不是 UI 模块：`live-viewer.ts` 依赖 `pi-tui`，
  裸 node 测不了；挪出来之后可直接验证）：由 `(role, sessionId)` 重建 label → `claimTab` →
  `tab focus` → `releaseTab`（围栏只在调用期间临时放行，因为 `/reload` 会清空进程内归属表）。
- `openLiveViewer(..., { preferTab })`：pane 后端优先跳 tab，找不到 tab（已回收/非 pane 模式）
  才回落到只读 transcript overlay。`main.ts` 按 `runtime.backend === "pane"` 传入。
- 实测（0 token）：`focusedTab: wA:t1 -> wA:t14 (CHANGED)`；label `σ explorer·8ee7` 与真人冒烟里
  观察到的 tab 名一致；不存在的 label → `{ok:false, reason}` 不抛异常；两次调用后归属表回到 0。
- 命名成为**契约**并有单测保护（`paneRunTarget` 是唯一真源，label 用 sessionId 前 4 位、agent name 用前 8 位）。
  53/53 单测通过。

### D12：结果卡可能报告"上一个孩子"（真 bug，冒烟时暴露）

`pushTerminalResult` 的闭包以 `spawnedIn = resolve(记录时的 activeSessionFile)` 为准；若父会话在此期间
被换名/换文件（例如 `/new` 之后 id 改变），守卫比不上就不投，但**没有区分"换会话"与"同一会话换名"**。
现状：宁可留在 board 上不误投（保守），但用户看不到提示。H2 要补：
(a) 守卫比较 sessionId 而不是文件路径；(b) 被抑制时用 `herdr notify` 提醒用户板上有未取报告。

### D13：tab 回收后 `/live` 退化成旧 overlay（用户实测反馈）

`FINISHED_PANE_TTL_MS`（10 分钟）到期后 tab 被回收，`/live` 找不到 label 就落回只读 transcript 面板——
这正是重构前的体验，等于"迟到的人看不到全屏"。但**持久工件是 session jsonl，不是 tab**，
所以 tab 任何时候都能重开。

修正：`openSessionTab(task, sessionPath)`（在 `pane-runner.ts`）
- 用 `pi --no-extensions --session <path> --tools read,grep,find,ls` 在同一工作台开一个 **view-only tab**，
  label 前缀换成 `↺`（区别于跑任务的 `σ` 和完成的 `✓`）；
- 幂等：已开则聚焦既有 tab（`reopened: true`）；
- 只读工具集 + 不加载 sigma child 扩展：翻看旧答案不可能顺手写盘；父侧 `subagent_message`
  对终态任务本就被状态守卫拒绝，所以这个 tab 没有报告通道，也不该有；
- `/live` 顺序：聚焦实时 tab → 失败则重开 view tab → 再失败（无 transcript/非 herdr）才用 overlay；
- 保留时长改为可配：`PI_SIGMA_TAB_TTL_MS`。

实测（0 token，孩子早已跑完 15 分钟之后）：
```
open #1: {"ok":true,"label":"↺ explorer·8ee7","tabId":"wA:t15"}
open #2 (idempotent): {...,"reopened":true}
snapshot pane: agent=pi status=idle focused=true scroll.max_offset_from_bottom=194
pane 文本：│ runtime/task-manager.ts │ 1446 │ …   ← 屏幕上是那个孩子当年的完整答案表
```
另：跨进程 `readPane(wA:p15)` 被归属围栏拒绝（`not_owned`），证明围栏在真实场景里没被 `/live` 路径绕过；
`snapshot()` 是无守卫的全局读，所以取证据走它。

### D14：多 SA 时 `/live` 不该猜（用户实测反馈）

D13 的修法引入了新问题：`/live` 无参时直接跳 `tasks[0]`，等于把原来的**选择面板入口吃掉**了——
同时挂着 2-3 个孩子时，"最新的"是瞎猜。

新策略（`runtime/live-policy.ts::resolveLiveJump`，纯判定、可单测）：

| 情况 | 行为 |
|---|---|
| `/live <id\|前缀>` | 就去那个孩子（显式意图优先，哪怕多个在跑） |
| 只有一个**活着**的孩子 | 直接跳它（活着的优先于已完成的——已完成正是"不在看"的东西） |
| 全局只有一个任务 | 直接跳（回收了就 `↺` 重开） |
| ≥2 个在跑 / 全完成但 >1 | 打开面板当 **tab 切换器**：`Enter` 或 `1-9` 跳到那行的 tab，`t` 才是在面板里读 transcript |
| 跳转失败 | 面板不关，行内显示 `last jump failed: <reason>`，可改用 `t` |

结构性教训（第二次踩）：`live-viewer.ts` 依赖 `pi-tui`，裸 node 无法 import，任何写在里面的判定逻辑
都等于没有测试。所以 `focusChildTab` 挪进 `pane-runner.ts`（D13），`resolveLiveJump` 落到新建的
`live-policy.ts`（D14）。规则：**先问这段逻辑能不能脱离 pi-tui 被断言，不能就换模块**。
5 条新单测覆盖上表 5 行；58/58 通过。

### H4-lite（已完成）：工具面 6 → 3

`subagent_spawn` / `subagent_collect` / `subagent_revive` 合并：spawn 即 `subagent` 默认路径、
collect 即 `subagent_status` 的 `waitFor`、revive 即 `subagent` 的 `resume`（同一 role 才允许，
默认也走 push）。`task-manager.ts` 里三处提示语同步改名（否则错误信息会继续教模型用不存在的工具）。

新增 `pushSuppressed` 记账：经 `subagent_status`（`includeReport` 或 `waitFor`）读走的报告不再自动推送，
避免同一报告两次进入上下文。

实测（`scripts/verify-push-rpc.ts`，真实 headless 父 pi + pane 后端，3 次小模型调用 / 12.3s）：

```
[4.8s]  ACK    "Spawned explorer child 90b28df4… (pane backend)"   ← 非阻塞、确认语已修
[7.2s]  turn #1 ended                                             ← 父回合自己结束
[10.1s] PUSH   role=custom customType=sigma_result "completed (5s) … PONG"
[12.3s] turn #2 ended                                             ← 报告把父回合自己唤醒，并复述了 PONG
PASS push delivery with the 3-tool surface
```

### D15：父进程死亡 → child tab 永久泄漏（真 bug，验证时踩到）

保留期是**父进程内的 `setTimeout`**，所以 `/reload` 或父进程被杀都会让计时器消失，tab 留在用户工作区。
`verify-push-rpc` 结束时 SIGKILL 父进程，当场留下 `σ explorer·5e59`。

修复：`sweepDeadChildTabs()`，每个父进程首次 spawn 时跑一次。判据必须跨进程安全——**只看 pane 里还活着
的进程是不是 pi agent**（`processInfo().name` 以 `π`/`pi` 开头）：是则保留（可能是另一个父会话的活跃孩子，
或用户正在看的 `↺` 只读 tab），否则关闭。σ/✓/↺ 三个 mark 都属于 sigma，其它 label 一律不碰。
实测（0 token）：`closed: ["σ explorer·5e59"]` → `after: []`。

### D17：pane 后端的 resume 不成立（四层原因已诊断 → 投递已接上，验收脚本已改硬）

用 `verify-pane-resume.ts` 追到底，四层原因叠在一起：

1. **agent 名撞车（先修掉）**：孩子身份原本由 `sessionId` 派生，但 sessionId 是**跨 attempt 保留**的
   （为了续 transcript），而 herdr 的 agent name 每个 *run* 必须唯一 →
   `agent name explorer-016c70c0 is already used; status=Idle [agent_name_taken]`。
   修：身份改用 `attemptId`（`paneRunTarget(role, runId)`、`focusChildTab` 取最后一个 attempt）。
2. **`--session-id` 不续跑**：pi 自己说得很清楚 —— `Warning: No project session found with id '…';
   creating a new session with that id.`。真正的续跑是 `--session <path>`（pi --help：
   `--session <path|id>  Use specific session file or partial UUID`）。
   实测（1 次调用，纯 pi 不走 sigma）：`--session <path> -p "我刚才让你记住的是哪个数字？"` → 答 `7`，
   **同一文件追加、不新建** → flag 语义确认。
3. **`findSessionFile` 对同 id 多文件有歧义**：resume 失败后目录里会同时存在
   `20-34-26_<id>.jsonl`（attempt 1，1 条 user）与 `20-34-31_<id>.jsonl`（attempt 2，3 条 user），
   `readdirSync` 顺序命中旧文件 → 探针永远看不到增长。
   修：`newestSessionFile()` + 探针按 mtime 取最新。
4. **revive 送的是原任务而不是续跑指令**：`start()` 组装 `prompt: task.prompt`，`pendingRevive.message`
   在 RPC 路径另有投递方式，pane 路径没接上 → 孩子收到的是昨天那道题。

**止血过程本身也暴露一个方法论错误（记为纪律）**：我给"prompt 是否落地"加确认时顺手加了 3 次盲重发，
结果探针因第 3 点看不到文件，于是把**同一个原始 prompt 投了 3 份**（`grep -c '"role":"user"'` = 3）。
"确认失败就重发"在有歧义观测下是放大错误，不是恢复。现在：`DELIVERY_ROUNDS = 1`，确认不到就快速失败
（20s 内报错，而不是烧光 180s wall budget），注释里写死禁止盲重发的理由。

**实现（本轮）——不新增 `resumeMessage` 字段**：续跑指令早就已经在 v1 的投递契约里。
`TaskManager.runTask()` 每次 attempt 都组装 `task.childPrompt`（revive → `makeRevivePrompt(…, pendingRevive.message, …)`，
completed → `makeContinuationPrompt(…, pendingRevive.message, …)`）并以 `childPrompt` 传给 runner
（`task-manager.ts:834-856`、`:884`）；RPC runner 投的就是它（`runner.ts:542`：
`options.childPrompt ?? makeChildPrompt(...)`）。pane runner 却在读 `options.prompt` —— 缺的不是字段，是**读取**。
修：`childBrief(options) = childPrompt?.trim() || options.prompt`（`pane-runner.ts`），pane 的信封落盘与内联投递
都用它，两个后端从此共用同一条通道。`main.ts` 里 pane 的显式拒绝守卫已删（止血完成），role 不匹配与
找不到任务的校验保留；resume 仍默认 push（非阻塞）。副作用顺带修好两件：pane 孩子第一次真正拿到
role 指令 / 权限根 / 报告契约（此前只有裸任务），而且 `systemSnapshot`（= childPrompt 的哈希）与 `/live`
展示的“EFFECTIVE PROMPT SENT TO CHILD”终于与事实一致。

**纪律复核**：`DELIVERY_ROUNDS` 仍为 1，本轮没有为“确认落地”加任何重发。resume 的 user 计数基线是
**继承来的 transcript**（attempt 1 已占 1 条），一次续跑提问只应把它推到 2。`verify-pane-resume.ts` 现在把
四个条件当硬判据：`status=completed` + 报告含 `7` + `same file: true` + transcript 里 user 计数**恰好 2**
（同时校 `parsed` 与 `grep -c '"role":"user"'`，两值不一致 = 探针有歧义，直接判 FAIL）。
出现 3 就是重发，不再依赖人眼看 grep。

（上一轮记的验收数字——`verify-pane-manager` PASS、59/59 单测、加载体检、`after: []`——是“显式拒绝”守卫还在时
测的，本轮改完必须重跑：`verify-pane-resume`、`verify-pane-manager`、`npm test`、`probe-agent-state`。）

### D18：孩子 tab 的状态灯永远报 `idle`（已修）

实测：`wA:t1S  label=σ fixer·033a  status=idle`——孩子在工作，灯不亮。状态灯不是 sigma 自己的信号，而是
herdr 自带的 pi 集成 `<agentDir>/extensions/herdr-agent-state.ts` 在 **TUI 里**用
`session_start` / `agent_start` / `agent_settled` 上报的（它自己注释写明：RPC/print 是 headless，不报）。
pane 孩子以 `--no-extensions` 起步，所以灯亮不亮完全取决于一句 `-e` 有没有命中路径。

修：`herdrStateCandidates(agentDir)` 做**特征探测**——`$PI_CODING_AGENT_DIR` → `agentDir` → `~/.pi/agent`
三个根下的 `extensions/herdr-agent-state.ts`，取第一个存在的；`buildPaneChildArgs` 往 stderr 留**审计行**
（`herdr state reporter: <path>`，或 "not installed (looked for …) → 灯会一直 idle"），**缺失绝不拦阻 spawn**
（没装这个集成的机器照样能起孩子）。`--no-extensions` 保留：只对这一个文件开特例，否则 `pi-sigma.ts`
会在孩子里再注册一套 subagent 工具，造成递归委派；`--no-skills` / `--no-context-files` /
`--no-prompt-templates` 不动。

验收：`node scripts/probe-agent-state.ts`（`npm run probe:agent-state`）——不经 sigma 父会话、不经 TaskManager，
直接 `runPaneChild()`，手剥 `{"result":{"tabs":[…]}}` 轮询 herdr CLI。三条断言：tab label 前缀是 `σ`、
运行期间至少出现过一次 `working`、结束后回到 `idle`；跑完 `quit` + `closeTab` + `sweepDeadChildTabs()` 清场。

**§9 的实现路径已确认：可复用 herdr-agent-state 的 `blocked` 通道**。本轮只点亮状态，**不实现 §9**。

### D21 定位过程（历史）：孩子的黄灯为什么永远不亮

用户的 bug。单变量双向复现（`parentSessionEnv` 是唯一差别，其余 argv/扩展/env 完全相同）：

```
parentSessionEnv=off  sequence=["idle","working","idle"]  → working=YES
parentSessionEnv=ON   sequence=["idle"]                   → working=NO
```

根因：`runtime/child/session-lineage.ts` 在 `session_start` 处理器里调
`ctx.sessionManager.newSession({ id, parentSession })` 挂父链接。herdr 的上报器
（`~/.pi/agent/extensions/herdr-agent-state.ts`，herdr 托管、不可改）把 `agent_start`
处理器用 `if (!rootSession) return;` 挡住，而 `rootSession` 只在它自己的 `session_start` 里置真；
newSession() 之后它的上报实例不再产生 `working`（它自己的注释也承认"扩展可能被替换而不再发 agent_start"）。
孩子退出后 tab 上看到的 `idle` 是 herdr 按进程判活给的默认值，不是上报器报的。

已排除的修法（都做过实验）：
- **父进程替孩子上报** —— `pane.report_agent` 从外部发，herdr 回 `{"type":"ok"}` 但状态纹丝不动；
  先补登记 `pane.report_agent_session`（用真实存在的 transcript 路径）也一样，第二发直接 EPIPE。
  结论：agent 状态只认"拥有该 pane 的那个进程"。`Herdr.reportAgentState()` 作为证据保留、**无人调用**。
- **补 `-e herdr-agent-state.ts`**（D18 那次改动）—— 无关：该文件在 R5 注释下早就带着了。

正解候选（下一次做，判据都是"真实孩子运行期间 `herdr tab list` 出现 `working`"）：
1. 把 lineage 的 `newSession()` 从 `session_start` 挪到首轮结束（`agent_settled`）之后 —— 最小改动，代价是父链接晚一步落地；
2. 彻底不用 `newSession()`：runner 预写 session header（含 `parentSession`）后用 `--session <path>` 启动 —— 更干净但要验 pi 对我们手写的 header 的容忍度；
3. 往 herdr 上游要一个"代表 pane 上报"的 API（跨进程可信来源问题在他们那边才有解）。

### D20：误关他人保留 tab + 错误 JSON 漏进用户终端（已修）

- **D20a** `sweepDeadChildTabs` 只看"pane 里没有活 pi"就把 tab 当孤儿关掉，而保留 tab 的归属只写在**父进程内存**里 → 别的进程一清扫就把人家用了 10 分钟的 tab 删了，父进程再对死句柄补发 prompt/send-keys/read/close。修：新增 `runtime/tab-claims.ts`（`/tmp/pi-sigma/tab-claims/<tab>.json` 记 pid+到期），创建即 claim、进保留期续约、关闭即释放；清扫只在 `mine|stale|expired` 时动手，`owned-live` 与 `unclaimed` 一律不碰（**没有归属记录 = 未知 = 不许猜**）。三条假 herdr 差分测试锁住。
- **D20b** 三处 `execFileSync` 未指定 `stdio` → node 默认**继承 stderr**，herdr 的错误 JSON 直接打进用户终端。修：`stdio:["ignore","pipe","pipe"]`。
- 顺带记一条能力缺口：**父侧没有 cancel 出口**（3 工具面里中断能力只在内部），用户只能手工去 tab 里打断；steer 在通道已死时返回 `no active child follow-up channel`，也无法用来止损 → 列入 H2。

### D21 中间态（历史）：灯亮了，但父链接丢了 —— 该代价已消除，见下文"最终解"

把 `newSession()` 从 `session_start` 挪走之后，真实路径实测：

```
t+2s  σ explorer·b3dc:unknown
t+6s  σ explorer·b3dc:working     ← 用户的 bug 修好了
t+14s σ explorer·b3dc:done
[result] status=completed  PASS pane backend through TaskManager     79/79 单测
```

**但代价没付清**：延后挂链接的两次实现都没有真正落地 ——
- 第 1 次把 `pi.on("agent_settled")` 注册在 `session_start` 处理器**内部** → 永不触发（实测 transcript 里 `grep -c parentSession` = 0，而我那个 `catch {}` 把它变静默，属于我的错）
- 第 2 次改成加载期注册 + `isIdle()` 守卫 → 事件确实会触发（上报器同类守卫产出了 `done`），但 transcript 里仍然 `parentSession` = 0，即 `newSession()` 那条链接没有写进去（原因未查完：可能是 handler 内抛错、也可能新 session 写到了别处）

所以现状是**明确取舍**：亮灯（用户可见的 bug）优先，**session lineage 的父链接暂时失效**（v1 里有，`{"type":"session",…,"parentSession":"…"}` 曾实测存在）。这不是可以长期留下的状态，收口路径三条：
1. 查 `newSession()` 在首轮后调用为什么没写进 header（最直接，可能只是 ctx 生命周期问题）；
2. runner 预写 header（已实现，见 `writeChildSessionHeader`）——但被 herdr 的另一个限制挡住：**`--session <path>` 启动时 `agent start --kind pi` 就绪门超时**（pi 在恢复而非新建会话）。因此该路径目前藏在 `PI_SIGMA_PREWRITE_HEADER=1` 开关后面，默认关闭；同一个门也解释了 D17 的 resume 为什么一直不通；
3. 放弃 `newSession()`，把父链接降级为 transcript 里我们自己的一条 `session_info` 记录（不依赖 pi 的会话切换语义）。

未证明：`agent_settled` 时调用 `newSession()` 是否还会重新踩掉上报器（若会，方案 1 直接作废，必须走 3）。
### D21 最终解（两全，实测）：`pane run` 启动 + 按 pane id 寻址

用户拒绝"放弃父链接"这个代价，重做后有解。**父链接与灯本来就不互斥，互斥的是父链接与
herdr 的 `agent start` 就绪门**——而那个门可以不走：

```
[backend] pane — herdr detected
[lamp] statuses seen: unknown, idle, working
[link] parentSession=/tmp/sigma-pane-mgr-736972d9/parent.jsonl
[link] pi appended to our file (no rotation)=true
PASS pane backend through TaskManager
```

机制：`pane run` 把 `pi --session <预写 header 的文件>` 打进 pane 的 shell，herdr **自己检测到
agent**（`herdr.get(<pane_id>)` 有记录、tab 状态开始上报），此后所有调用一律用 **pane id** 作
target（herdr 文档：`targets accept unique agent names and pane ids that currently host agents`）。
pi 沿用我们预写的那份文件继续追加 → `parentSession` 在启动瞬间就存在，且没有 rotate。

一次改动同时给到四样：原生父链接（启动即有）、灯（`working` 实测）、D17 出路（不再有就绪门）、
transcript 路径确定（D16 的"同 id 多文件"歧义从根上消失）。

实现要点（`runtime/pane-runner.ts`）：
- `paneLaunchMode()`：默认 `run`，`PI_SIGMA_PANE_LAUNCH=start` 退回旧的 `agent start`；
- `shellQuote()`/`paneRunCommand()`：`pane run` 交给真实 shell，**必须逐项引用**。实现里最初用的是
  `'it\'\''s'` 这种反斜杠写法——在单引号串内反斜杠是**字面字符**，会多出一个 `\`；已改为 POSIX 的
  `'"'"'`。回归靠 `test/pane-launch.test.ts` 里那条 `eval "set -- …"` 真过一遍 bash 的 round-trip 断言；
- 启动前先 `runInPaneUntil(paneId,"true")` 确认 shell 已到 prompt（D9 的丢命令坑）；
- `waitForPaneAgent()` 轮询 herdr 的检测取代就绪门；投递仍有 transcript 确认兜底（早投递自愈）。

### 两条被自动化断言救回来的教训（写死，别再犯）

1. **断言必须能区分"没有"和"看不见"**：`[lamp] SAMPLER FAILURE — no observations at all` 这条
   空判定，就是为了不让测量工具失效伪装成"灯没亮"。它当场抓住了三个自己的 bug：
   进程内采样器被同步 CLI 调用饿死（采样器必须是独立进程）、模板字面量把 `"\n"` 解析成
   真换行导致采样器源码语法错误（`stdio:"ignore"` 把报错全吞了）、以及**顺序错**——
   采样器在 `manager.spawn()` 之后启动，skip 列表里已经含孩子自己的 tab，于是它正确地
   跳过了唯一该看的那个。三条都是"看着 PASS 实则空转"。
2. **`child_process.spawn()` 的 fork 走 libuv 线程池、需要事件循环推进**；被同步调用占死的
   进程里，它可能到 kill 之后才起来。需要"在阻塞区间里存活"的子进程时，用阻塞 bash
   `nohup … &` 拉起并显式 kill（见 `scripts/verify-pane-manager.ts` 的注释）。

### D21 遗留：`session-lineage.ts` 已删且**不需要复活**

父链接现在由预写的 session header 提供，`PI_SIGMA_PREWRITE_HEADER=0` 可退回无链接的
`--session-id` 启动。回归护栏：`test/pane-runner.test.ts`（禁止再加载 lineage、必须加载
`herdr-agent-state.ts`）+ `test/pane-launch.test.ts`（引用、启动模式、`--session` 优先）。

### 绕开就绪门的代价（已修）：`pane run` 必须自己等 `idle`

第一次 `probe:pane` 在新路径上 17/19，steer 场景里那个孩子的转录**一条 user 消息都没有**。
正是我自己写在注释里的 D17 坑：`--session <path>` 下 pi 先恢复转录，恢复期打进去的字无声消失；
旧的 `agent start` 门（"ready for input"）本来挡住了这段窗口，我绕开门时把它一起绕掉了。
修：`waitForPaneAgent()` 不再以"herdr 认出了 agent"为就绪，而是等到 `agent_status === "idle"`
（真正停在提示符上），超时才交给投递确认环兜底。修后 **19/19**：

```
PASS follow-up channel registered — after 3323ms
PASS steer acked via transcript — queued=true
PASS steered child answered with a fresh turn — 13B answer="STEER-ACK 300"
PASS cancel returns cancelled — exit=130
PASS no leftover sigma tabs — clean
19/19 checks passed in 57.7s
```

顺带修掉探针的两处自身缺陷：`reclaim()` 按 agent name 找 tab（`pane run` 下 herdr 自己命名 →
3 个 tab 泄漏），改按 label 后缀的 4 位 run id 匹配；以及把"模型有没有说那个词"从基础设施断言里
摘出去（模型曾把 steer 答成 `PEER-NONE`，那是内容抖动，不是投递失败）。

### 尚未量过的尺子

`verify-pane-resume`（D17：同 transcript 续跑、不 fork）现在具备了通过的条件——就绪门不再是障碍，
`--session <path>` 实测可用——但还没跑过，且 `main.ts` 里 pane 后端的 `resume` 仍是显式拒绝状态。

### D21 弯路（历史）：把"删掉父链接"当成代价的收口方案 —— 已被最终解取代，勿据此实现

**决定（用户选 A）**：放弃在 pi 的会话语义里挂父链接。`newSession()` 无论放在
`session_start`（灯全灭）还是延到首轮 `agent_settled`（实测 **no-op**，`grep -c parentSession` = 0，
且没有 rotate 出第二个文件），都不能既保留链接又保留上报器；pi 也没有"不切会话写 header"的公开写法
（`appendSessionInfo` 只收 name）。

因此 `runtime/child/session-lineage.ts` **已删除**，两个后端的加载列表都摘掉它。链接改由 sigma 自己持有：
`task.parentSessionPath` + `task.childSessionPath`，并出现在 push 结果的 `details` 里。

实测（真实父会话，独立进程每秒采样）：

```
t+1s   σ explorer·1a38:working        ← 连续 24 次采样都是 working
t+25s  σ explorer·1a38:idle           ← 收尾
completed (31s)
```

回归护栏（0 token）：`test/pane-runner.test.ts` 断言三个角色**都不得**再加载 `session-lineage`、
且必须加载 `herdr-agent-state.ts`。`npm test` → **85/85**。

### D22（孩子发现的、我自己写坏的 kill-switch，已修）

`selectBackend()` 的"未知取值"分支**无条件返回 pane**，reason 还谎称 auto-detecting：
`PI_SIGMA_BACKEND=Pnae`（打错）或空串/纯空白，在裸 SSH 上会让每个孩子都起不来——正是我承诺的退路被打穿。
修：未知值一律落到与 auto 相同的 gate 判定，并给 `selectBackend(env, gate)` 加注入 seam；
`test/backend.test.ts` 钉住 4 类取值（含"强制 rpc 时不得探测 herdr"用抛异常的假 gate 证明惰性）。

发现者是一个 fixer 孩子——它现在有 `run`，会自己去读代码、跑测试并回报缺陷（D19 的直接回报）。

### D17 阻塞原因的**修正**（先前写的 "blocked-on-herdr" 是错的，已被实测推翻）

诊断到"pi 用 `--session <path>` 启动时 `agent start --kind pi` 就绪门超时"这一步是对的，
但**结论错了**：那是 `agent start` 这一个命令的门，不是 herdr 的能力边界。改用 `pane run`
启动（见上文 D21 最终解）后门根本不存在，`--session <path>` 实测可用——于是父链接与 resume
同时从"被上游堵住"变成"我们这边只差验收"。

代价也实测过：绕过那道门等于绕过它顺手做的"ready for input"保护，pi 恢复转录期打进去的字
**无声消失**（第一次跑新路径时那个孩子的转录里一条 user 消息都没有）。现在用
`agent_status === "idle"` 自己等这个状态，语义等价但归我们控制。

**当前真实状态**：`main.ts` 对 pane 后端的 `resume` 仍显式拒绝；`verify-pane-resume`
（同 transcript 续跑、不 fork、user 计数 +1）在新路径上一次都没跑过。**先跑尺子，再放开策略。**

### 待做（按当前实际顺序，H1-b/H1-c 均已完成并从列表移除）

1. ~~D17 收口~~ **已完成**：`verify-pane-resume` PASS 后 `main.ts` 的拒绝分支已删（`f248795` 之后）。
   注意那次修复顺带发现：脚本原本把 spawn 权限根塞进 `ReviveOptions` 位，所以**它以前的通过记录都不作数**。
2. **H2 剩余两项**（同 §12）：`stalled` 只报不杀的收口、结果卡渲染。
   （原列的"父侧 cancel 出口"是误判——`/live` 里 `x` 早就接 `manager.cancel`（`live-viewer.ts:256,260`）。
   但**等待中的取消**曾是死的：`main.ts` 那个 `signal ?? new AbortController()` 联合类型让
   `collect()` 收到 `undefined`，已在 `a6008e9` 修掉。）
3. **rpc fallback 的验收补齐**，或者明确写死它只是逃生口、不再与 pane 路径同步演进——
   现在这条路径无人验证，出事时才想起它坏了，kill switch 就失去意义。
4. **H3 角色档案**：把 `ROLE_TOOLS` 扩成真正的角色边界（explorer 不该有 bash）。
5. **H5-blocked 路由**（地基已在 D18 打通）：接 `herdr-agent-state` 的 `blocked` 上报做 §9 路由——
   权限类 blocked 挂起等真人 + 桌面通知重复提醒，父侧只有取消权、无批准权。

### 未验证（延后）

| # | 内容 | 时机 |
|---|---|---|
| V6b | 第三方扩展自弹 dialog 如何归类为 `sigma:permission`（需在 sigma-child 里包 `ctx.ui`） | H5 |
| V4b | socket 断线重连与事件丢失窗口（本次只测了 150s 健康窗口） | H1 |
| V11 | 报告长度逼近 TUI 极限时 jsonl 是否仍完整（alt-screen 不可回捞已实测确认，所以只靠 jsonl） | H1 |

---

## 附：本地证据索引

- herdr 能力实测：`herdr --skill`、`herdr agent`、`herdr pane`、`herdr api schema`（副本 `/tmp/herdr-schema.json`）、`herdr agent list`（含 `agent_session.value` = pi session jsonl 绝对路径）
- 当前 pi 的 herdr 上下文：`HERDR_ENV=1`、`HERDR_PANE_ID=wA:p1`、`HERDR_WORKSPACE_ID=wA`、protocol 20
- reference：`/tmp/refs/hazat/pi-extension/subagents/{index,cmux,activity,status,session,subagent-done}.ts`；`/tmp/refs/amos-sub/pi-extension/subagents/{index,tmux,activity,status,session,subagent-done}.ts`、`tools/safe-bash.ts`、`agents/*.md`、`test/integration/harness.ts`
- v1 证据：`runtime/runner.ts:189-206,664-666,705-725`、`runtime/live-viewer.ts:16-19,134,281`、`runtime/types.ts:14-22`

---

## 16. 假通过：本仓库踩过的三类（每次改动的门都从这里出发）

### 16.1 计数脚本自己造 0

`scripts/count-tests.ts` 在 suite 模式给 `ℹ tests 0` 补 `+1`，而 node 的 TAP 输出里根本没有那行 →
"pass 0 / fail 0 / exit 0" 一路绿灯。判据：**门禁的数值必须能在原始输出里逐字找到**（`node --test test/x.test.ts | grep '^ℹ tests'`）。

### 16.2 用脚本改文件之后，唯一有效的门是 `git diff`

`typecheck` / `npm test` 全绿只证明"没有语法错、既有断言未坏"，**不证明你的改动存在**。

实例：给 `transcriptActivityMs` 加"按 uuid 找回被 pi 改名的转录"。脚本先把新函数算进 `s`，随后又重新 `open(p).read()` 得到 `h`、在 `h` 上改 import 并写回——**函数体整段被丢弃，只有 import 留下**。于是 typecheck 0 error、测试全绿、`2f7e1fb` 的 message 描述了一段不存在的代码，之后六轮都在调一个不存在的实现。

规则：
- 写文件优先用 `edit`/`write` 工具，不要内联 python 打补丁
- 脚本化编辑后**立刻** `git diff --stat` 并看关键 hunk，再谈编译与测试
- 提交 message 声称"实现了 X"之前，`grep -c X` 一次

### 16.4 工具的“没结果”不等于“没执行”

`subagent` 返回 `No result provided` 时我写成“两次派发都被拒绝”。真相：其中一次**跑完并交付了 30KB 探针 + 5 条测试 + 112/112**。判据只能是 `subagent_status` 的 Job Board 与磁盘现场（新文件、mtime），不是工具返回值。写交接文档时这条尤其致命——下一个会话若照着“没跑”去重发，就会把已完成的交付变成重复劳动。

同一小时还出现过第三例：我给 `§16.3` 打的补丁连续两次因**自身脚本的引号问题**没 parse，于是文档里那句错误论断一直活着——`git diff` 是唯一能说清“改没改上”的东西。

### 16.3 "没有失败证据"不等于"没有风险"，反之亦然

`stalled` 的转录 mtime 救援是否因 pi 改名而失效，是一个**未证**假设（见 §15 的 3i）：撤回改动不等于证明它错，测试失败也不等于实现对——那次失败纯粹因为实现不在树上。取证在先：先 dump 真实 running 孩子的 `attempts.at(-1)` / `childSessionPath` 与磁盘上同 uuid 的文件集合，再决定怎么写。
