# pi-sigma —— pi 的子代理编排扩展

把 `subagent` 委派变成日常可用的工具：每个孩子（child）在**自己的 herdr tab 里跑一个真实 pi 会话**，
你能看、能插话、能续跑；结果以折叠卡回到父会话；孩子卡在"等真人"时会主动提醒你。

- 当前待执行任务：[TODO.md](./TODO.md)
- 长期约束与安全边界：[维护说明](./docs/MAINTENANCE.md)
- 已完成验收、历史事故与旧设计取法：[历史归档](./docs/HISTORY.md)
- Runtime 源码：[`runtime/`](./runtime/) ｜ 扩展入口：[`index.ts`](./index.ts)（default export 即扩展工厂）
- 生效位置：用 `pi list` 核对实际加载的包目录。Git 注册时 Pi 加载托管副本，修改开发目录不会自动更新它。

## 支持平台和安装

支持目标为 **Windows 11** 和 **原生 Linux**。两端使用同一套扩展代码，按当前宿主检测依赖。缺少依赖时只拒绝受影响的操作，已保存的子任务和报告仍可查看。Linux 物理机接手时请先读[开发交接与验收清单](./docs/LINUX-HANDOFF.md)。

| 功能 | Windows 11 | 原生 Linux |
|---|---|---|
| 配置、角色、会话列表、`/board`、`/live` 历史记录、`/tasks` 子任务 | 本机运行 | 本机运行 |
| 子代理新建和续跑 | Herdr 工作区、命名管道、PowerShell 和可用的 Pi 启动命令 | Herdr 工作区、Unix 套接字、POSIX shell 和可用的 Pi 启动命令 |
| Fixer `run` | 工作区 Node 脚本和白名单中的原生只读工具。拒绝需要 POSIX 脚本守卫的 npm 调用 | 同一白名单，支持受保护的 npm 脚本 |
| Librarian `web_search` | 用户临时目录下的授权文件和本地命名管道 | 私有授权文件和 Unix 套接字 |
| `sigma_build`、`sigma_job` | 明确提示需要 Linux，拒绝启动 | 启动需要持久化父会话、可读的 `/proc`、tmux 和 Herdr。缺少运行依赖时仍可查看本会话已保存的结果 |
| [Reviewer](./docs/reviewer-runtime.md) | 不开放 | 仅开放给满足身份核验和权限条件的托管 Pi 1.11.0 |

两端都需要 Node.js ≥22.19.0 和已安装的 Pi。以下命令从仓库根目录执行。已有 Git 或本地注册的用户先用 `pi list` 核对实际加载路径，避免重复登记。`npm ci` 会重建本机依赖，跨系统交接时只传源码和锁文件。

```text
npm ci --ignore-scripts
pi install .
```

首次登记后在 Pi 中执行 `/reload`。将 Herdr 的 Windows 默认 shell 配置为 PowerShell，Linux 使用 POSIX shell。子代理派发需要 `HERDR_ENV=1`、`HERDR_SOCKET_PATH`、`HERDR_WORKSPACE_ID` 以及可用的 Herdr CLI。不要在普通终端手工伪造这些值。CLI 可通过 `HERDR_BIN_PATH` 指定，Pi 启动程序可通过 `PI_SIGMA_PI_BIN` 指定。只重试无副作用的就绪探测，实际启动命令只发送一次。

`/pi-sigma` 打开设置，`/pi-gate` 显示命令检查范围。开发时运行[定向验证](#验证)。新增工具时同步更新代码白名单、角色档案和生成文件，重新加载后再派发。

## 你会用到的工具与命令

编排能力由扩展提供，无需额外安装 orchestrator skill。

| 名称 | 干什么 | 一句话用法 |
|---|---|---|
| `subagent` | 派发孩子。**只有发射后不管一种模式**：立即返回，孩子 settled 时报告自动以 steer 唤醒父回合 | 没有阻塞模式（`wait` 已删除，硬塞也会被忽略并回一句说明）；`resume: <taskId>` 续跑同一个会话 |
| `subagent_status` | 看 Job Board、看单任务、`includeReport` 取报告、`collect` 一次收割所有已到手的报告 | 经此读走的报告**不再重复推送**（不灌两遍上下文）；`collect` **绝不等待**，还在跑的任务只列出、不阻塞、不取消 |
| `subagent_message` | 给还在跑的孩子补一句指令或更正 | 区分已发送与 transcript 中已观察到；`ackedAt` 只证明记录可见，不证明模型已理解或处理 |
| `subagent_interrupt` | 向 `working` 孩子当前回合只注入一次 ESC，可选立即 `redirect` | 打断工具/生成但任务仍是 `running`；`took:false` 先看 tab，不得盲重试 |
| `sigma_build` | 派发已获授权的本地构建，或读取本会话构建的状态 | `start` 传绝对 `cwd`、`argv` 和 `timeoutSeconds`；`status` 传完整 `id`；不等待构建结束 |
| `sigma_job` | 用同一 runner 派发其他已获授权的长时本地任务（下载、解压、校验、上传步骤），或读取状态 | 参数同 `sigma_build`；状态落在 `pi-sigma/jobs/<id>/`，取消时留 30 秒写完中断报告 |

**为什么没有“同步等孩子”这个选项**：父回合是你唯一的对话通道，工具在飞时它一个字也发不出来；
而过去解冻的唯一手段（ESC）会直接 `cancel` 孩子、丢掉它已经做完的活。所以“等”这个动作从模型手里收走了：
需要报告就结束本轮，推送会唤醒你；想盯着看用 `/live`；想一次拿多份用 `subagent_status` 的 `collect`（它只读不等）。
不变式由 `test/subagent/no-blocking-dispatch.test.ts` 守着。
内部 `TaskManager.submit()`、阻塞 `collect()` 和 `CollectResult` 已退役；仓外直接调用者需迁移到
`spawn()` + `awaitTerminal()` 并自行选择取消策略，或用非阻塞 `harvest()`。模型侧 `subagent_status.collect` 不变，旧参数和旧台账兼容保留。

后台 push 与取报告类 `subagent_status` 共享 report envelope；raw report 与摘要、运行状态、模型/attempt、路径和下一步动作分开。TUI 中结果、stalled、interrupted 使用可折叠卡片。

**运行结束不等于交付完成，更不等于验证通过**：
- `status` 仅描述运行终态，`completed` 表示已有最终报告，不判断任务是否完成。
- `delivery_self_report`：`completed | partial | blocked | unknown`；`verification_self_report`：`not_run | passed | failed | unknown`。
- 两轴来自可选的 `self_report` 工具；缺失、非法或过期声明均为 `unknown`，不能把“没有声明”推断为“未运行”。
  `passed` 也只是**子代理自报，未经独立验证**，不授权额外测试；交付 `blocked` 与等待真人的 live blocked marker 无关。
- 声明须在其他工作结束后、最终正文前单独调用。父侧从同次报告的 transcript 工具结果取值，核对当前 branch 的 call/result 配对；
  新用户消息、后续工具、ESC、retry/续跑不能继承旧声明。声明只附于 attempt，不重写 `TaskStatus`，也不改变报告正文格式。

`subagent_message` 的消息和 `subagent_interrupt.redirect` 必须让孩子继续做**真实工作**，或要求它给出**真实进度报告**；
不要发“回答 OK / 收到请回复”之类寒暄。任意一句非空、且不以 toolCall 结尾的 assistant 短回复都会被
`lastSettledReport` 当作定稿，任务可能就以一句空话 exit 0。

| 命令 | 干什么 | 用法 |
|---|---|---|
| `/tasks` | Job Board：子代理与 `build` 同板展示，各自记账 | 选构建可查看结果、接回 Herdr tab 或取消 |
| `/live` | 把 herdr 焦点切到孩子的真实 tab；tab 已回收则按 session 重开只读 `↺` tab；都不适用才回落只读 overlay | 多任务 chooser 稳定前置等待真人的 `⏸` 孩子，不隐藏其他任务；`↑/↓` 选、Enter/1-9 跳 tab、`t` 看 transcript、`r` 刷新、Esc 关 |
| `/board` | 会话 board（本扩展的 session picker）：父子森林 + 搜索 + 折叠 + 改名 + 删组；`/resume` 也走它，但 pin 是 `/board` 专有 | 键位见下表 |
| `/pi-sigma` | 角色 tab：三角色同屏，`↑/↓` 选角色，`Enter` 换模型，`t` 改思考，`s` 切范围 | 「默认配置」写入 `~/.pi/agent/pi-sigma.json` 的 `roles`（唯一持久源）；「当前会话」写入本父会话的 pi session entry；两者都不改 `runtime/agents/*.md`。非角色 tab 仍是通用设置 |
| `/pi-gate` | 查看当前会话的命令防护范围 | 随 Sigma 启用，不需要单独安装 |

原生 `/session`（pi builtin，打印 tokens / 费用统计）**不再被接管**：pi 先分发 builtin 命令、再看扩展命令，
扩展抢不到这个名字（早先的 `/session` 劫持只能靠改 `InteractiveMode.prototype` 做到，代价是丢掉 pi 唯一的
 token/费用读数）。所以会话 board 是注册出来的 `/board`，原先那个更弱的 `/session-info`（只有 id / 消息数 /
路径，没有 tokens 与费用）已删除。

### 本地构建与长任务

`sigma_build` 供持久的 Linux 父会话运行**已获授权的非交互式本地构建和编译**，`sigma_job` 用同一套 runner 承载**其他已获授权的长时本地任务**（下载、解压、校验、上传步骤等）。两者都不占子代理名额，不接管普通 `bash`、安装、提权或远端命令，也不是沙箱。它在当前 Herdr 工作区创建不抢焦点的 `build: …` / `job: …` tab；无法创建可查看的 tab 时不降级为隐藏运行。命令以明确的 `cwd`、`argv` 和 `timeoutSeconds` 派发，不接受内联 shell 命令，也不接受 `sudo`/`ssh` 等提权或远端程序。不要在 argv 里传凭据（argv 会记入任务台账）。

- **关 tab 不等于取消**：每次任务有独立的 `tmux` server 和会话。误关 tab 或退出 Pi 都不取消已开始的任务，也不延长时限；在同一个 Herdr server 中，从原 Pi 会话的 `/tasks` 可接回同一次运行。取消或到达时限时，runner 向受管进程组发出终止信号，必要时强制停止，不自动重试。构建的强停宽限为 1 秒，`sigma_job` 为 30 秒，便于下载/解压进程写完中断报告。主机关机、tmux server 被停止或命令自行脱离进程组，不在保证范围内。
- **先保存再关**：构建状态位于 `$XDG_STATE_HOME/pi-sigma/builds/<id>/`，长任务位于 `…/pi-sigma/jobs/<id>/`（默认在 `~/.local/state/` 下）。`build.log` 实时保存输出，`result.json` 记录结果、时间和实际观察到的退出码或信号。结果不明、日志不完整、tab 正在被看或无法确认 tab 归属/焦点时不自动关。查询焦点与关闭不是原子操作。
- **完成后的 job tab**：新 `sigma_job` 与 subagent 共用 `panes.finishedPaneTtlMs`（默认保留 5 分钟，0 表示结果保存后立即尝试关闭）。长任务在提交时记下时长，由独立 runner 在完成后计时，不因 `/reload` 或切换会话而中断。Pi 正常退出时只提前回收本进程已经完成、且能确认可安全关闭的 job tab；仍在运行的任务不受影响，完成后照常计时。新 job 不再接受永久保留的 `keepTab` 参数，不追溯处理旧标签页。关闭后结果和日志路径仍可在 `/tasks` 查看。`sigma_build` 仍按原规则完成即尝试关闭，支持显式 `keepTab: true`。
- **滚动输出**：在 `build:` / `job:` tab 里用滚轮或触控板回看 tmux 的输出。若 `Ctrl+b` 能传给 tmux，也可以再按 `[` 进入回看，用 `PageUp` / `PageDown` 翻页，按 `q` 退出；Herdr 的默认前缀也是 `Ctrl+b`，可能先拦截它。超出滚动缓冲区的输出可在 `build.log` 查看。
- **回传到原会话**：`sigma_job` 和 `sigma_build` 完成时会通知仍打开的原会话。成功或失败默认都会回唤，父会话忙或有消息排队时，等到空闲且队列清空后再投递。同一分支内，询问进度或发送其他指令（包括排队的 `steer` / `followUp`）不会取消在途任务的回唤，也不影响待投递、待重试或待确认的结果。
- **回唤不等于授权**：根据原任务和最新用户指令决定下一步，优先遵守用户的修改或撤销。只做仍获授权的工作，不自动重跑命令或重复已完成的工作；不明确时先询问。不自动读取整份日志或清理历史日志。
- **回唤边界**：非零退出（如 `2`）仍标为 `failed`。`sigma_build` 需确认日志已保存才能回唤；`sigma_job` 有明确退出码时，即使日志不完整也会回唤，此时会提示日志不完整并保留 tab。`continueAfter: false`、取消、超时或结果不明时只通知。中止父回合或用 `/tree` 切换分支后，旧任务也只通知。
- **漏通知的处理**：除文件事件外，父进程每 5 秒检查一次仍在监听的任务是否已写出 `result.json`。Pi 明确拒收时只重试一次消息，不重跑命令；若发送后 60 秒内未确认消息进入父会话，会提示查看 `/tasks`，不重复唤醒。
- **同一会话 `/reload`**：在同一个 Pi 进程中重载扩展，会接回正在监听的任务和待回唤的结果。重载期间完成的任务也会按原规则交付，不会重新执行命令或恢复已失效的回唤资格。切换会话或重启 Pi 后只在原会话的 `/tasks` 查看，不自动补发。
- **环境与文件**：runner 继承调用方环境（仅删除 `HERDR_*` / `PI_SIGMA_*`）并把 `PATH` 固定为派发时的值，因此任务脚本需要的变量应在脚本内显式设置。任务产物及其日志默认不删除。

`tmux` 默认从 `PATH` 查找。也可在 `pi-sigma.json` 配置 `builds.tmuxPath` 为可执行的绝对路径（构建与长任务共用）；无效时明确报错，不擅自安装或降级。同进程 `/reload` 支持从旧版共享订阅表一次性交接给新槽。更早的版本若完全没有交接数据，升级前应等在途任务结束。父会话会给超时后的停止、排空输出和结果落盘留出时间，命令本身的时限保持不变。

### `/board` 键位

| 键 | 行为 | 出处 / 备注 |
|---|---|---|
| 打字 | 搜索（标题 / 路径 / cwd 子串）；搜索态强制成树并把命中链自动展开 | `rebuild()` |
| `↑` / `↓` | 在可见行之间循环移动 | `move()`；走 `tui.select.up/down`，**可**改 |
| `←` / `→` | 折叠 / 展开当前行 | `▸` 表示已折叠，`▾` 表示已展开 |
| `Space` | 切换当前行的折叠状态 | 只对有子会话的行生效 |
| `Enter` | 选中——正在跑的孩子进 `/live`，其余 `switchSession` 切过去 | `selectCurrent()`；走 `tui.select.confirm`，**可**改 |
| `Esc` | 关闭 | 走 `tui.select.cancel`，**可**改 |
| `Tab` / `Ctrl+I` | 切作用域：`All sessions` ↔ `Current folder` | 见下「Ctrl+I 就是 Tab」 |
| `Ctrl+S` | 切换 `threaded`（父子树）和 `recent`（按修改时间平铺） | 平铺时可直接看到子会话，切回树形时保留折叠状态 |
| `Ctrl+N` | 只看已命名的（被本扩展管的孩子会话也算） | |
| `Ctrl+P` | 显示完整 session 路径 ↔ 显示 `cwd · 日期 · 消息数` | 与 pi 全局的模型循环切换无关，面板内专用 |
| `Ctrl+R` | 改名（弹输入框，写进该 session 的 JSONL） | |
| `Ctrl+T` | 固定 / 取消固定当前 session 到列表顶端 | 仅 `/board` 生效，`/resume` 不受影响；pin 列表存于 `~/.pi/agent/pi-sigma-pins.json`（全局一份，上限 200 条，只改顺序不改可见性） |
| `Ctrl+D` | 删除整组（连子会话一起）；随后 `Enter` 确认 / `Esc` 取消 | **含当前会话的组拒删** |
| `*` 前缀 | 标记“这一行就是当前会话” | 只读标记，不是按键 |
| `★` 前缀 | 标记“这一行已被 pin” | 只读标记；只有 `/board` 会显示（`/resume` 完全不知道 pin） |

- **能改的键只有四个**：`↑/↓/Enter/Esc` 通过 `tui.select.*` 走 `~/.pi/agent/keybindings.json`；其余全部硬编码在
  `runtime/modules/subagent/picker.ts` 的 `handleInput()` 里，改配置文件无效。
- **查找子会话**　在 `Current folder` 下，`/board` 和 `/resume` 都会显示当前项目会话关联的子会话，包括在其他工作目录运行的历史任务。当前会话和它的上级默认展开，其他父会话默认折叠。折叠行旁的 `2 children` 表示当前范围内有两个直接子会话。按 `→` 展开，或用 `Ctrl+S` 平铺查看。
  切到新会话后，仍能打开旧父会话下的历史记录。只有当前父会话管理的活动任务能从这里进入 `/live`。
- **识别重试**　同一任务的首次投递未获确认时，`/board` 会显示 `! [1/2 failed · prompt unconfirmed]`。若第二次成功，对应的子会话显示 `✓ [2/2 retry succeeded]`。可以搜索 `failed` 或 `retry succeeded`，按 `Enter` 打开选中的记录。手动续跑复用原文件，显示最近一次 `resume` 的结果。
  标记取自当前项目台账。切换父会话后仍可查看已结束的尝试。台账缺失或无法确认归属时保留原会话，不凭同名或 `0 msg` 推断失败。单独删除旧失败会话会保留仍在运行的重试和其他会话对应的报告。
- **列表分阶段加载**：同一 Pi 进程内优先显示内存里的上次结果；首次打开先预览当前目录和已知子会话，再补齐全局索引。
  预览期间可浏览和搜索（结果可能不全），刷新完成后才可操作。面板打开时每 5 秒更新任务状态，磁盘全量索引约每 30 秒刷新一次；本地改名、删组等会使索引提前失效。
- **pin 只改顺序，不改可见性**：树形态下被搬走的是 pinned 行**连同它当前展开的子树**，pinned 之间保持 `modified`
  降序（不按 pin 时间排）。scope 过滤、折叠、`Ctrl+N`、搜索命中的规则一律不变，所以被过滤掉或被折叠隐藏的 pinned 行
  不会凭空出现；pin 过的 session 文件被删掉时该条记录只是匹配不上，不报错也不自行清理。
- **Ctrl+I 就是 Tab**：传统终端把 Ctrl+I 报成 0x09，pi 直接解析成 `tab`（`pi-tui/dist/keys.js`），两者本来就是同一个键。
  `handleInput()` 额外显式匹配了 `ctrl+i`，这样协商了 Kitty 键盘协议 / modifyOtherKeys 的终端（那里 Ctrl+I 是独立键）
  也能用；否则它会掉进 fallback，被当成正往搜索框里敲一串转义序列。
- **搜索框打不进空格**：`Space` 在“折叠取反”那一步就被截获，永远到不了 fallback 的输入处理，所以带空格的查询词
  无法直接输入 —— 改用不含空格的词，或者上 `Ctrl+N`。
- **面板自己吃掉所有按键**：除了上表，其余输入全部落进搜索框；但改名 / 删组在进行中（`busy`）时按键会被直接丢弃，
  而 `Ctrl+D` 后的确认态只认 `Enter` / `Esc`，其他键一律不响应。
- 面板底栏那两行提示是这套键位的**运行时镜像**（`render()` 里的 muted 行），两边不一致时以实现为准。

`resume` 有上限（3 次），且**沿用原任务的权限根**：resume **不需要传 `workspaceRoot`**（传了会被忽略，返回文案会明说），也不弹授权框、不重新解析 workspace——它继续用被保留任务的 workspace 与原权限根。resume **默认沿用任务创建时的模型**（不重新应用角色默认/会话临时值），只有显式传 `model` 才换，用于"原 provider 挂了/配额耗尽"时换模型继续。

`RESUME RECOMMENDED` 只是推荐：`reuseSessionsPerRole` / `reuseWindowMinutes` 控制推荐数量与新近窗口；0 可隐藏推荐，
不禁止对池外或较旧会话显式 `resume`。原有权限、保留会话与 revive 预算要求仍适用。

完成后的 child tab 默认保留 5 分钟（`panes.finishedPaneTtlMs` 设 0 表示报告落地即关）。宿主正常退出并发出
`session_shutdown(reason: "quit")` 时会回收仍然 idle/done 的保留 tab；用户手动续跑到 working/blocked 或无法确认状态时保留，不强关。
异常退出留下的孤儿会在扩展
注册时扫描，并由 `subagent_status` 的 60 秒节流扫描继续兜底，不再依赖以后恰好派发新孩子。扫描只有正常
返回才记为完成，抛错后第一次 spawn 仍会重试。reload/new/resume/fork 与正在运行的孩子不在退出回收范围内；
若正常 TTL 或 quit 回收失败，原因会落进任务的 Job Board phase（同时留 stderr 审计行），而不是静默遗留 tab。

### 台账、单 writer 与 reload

- 已取消的子任务可能仍在收尾。此时 `subagent_status` 的 `collect` 会把它列入 `unfinished`，`includeReport` 只返回状态。两种操作都不消费临时取消说明，等执行器退出后才能收取最终报告。尚未启动就被取消的排队任务可立即收取。
- 子任务结束后，私有临时目录默认保留一小时。重新启动 Pi 并打开该父会话时，按原到期时间补清理或恢复倒计时。续跑会取消上一轮的清理计划，处于 `orphaned` 的任务保留目录。
- 台账在 `<系统临时目录>/pi-sigma/state/<cwd hash>/tasks.d/` 按任务原子写入，多个父进程不会再读改写同一份总表。旧 `tasks.json` 只读兼容；删除写 tombstone，不重写总表。坏 JSON、未知版本和坏任务记录会明确拒绝读写，保留原文件，不按空台账覆盖。
- 同一个父会话只允许一个 Sigma supervisor；同一 child transcript 只允许一个 Sigma writer。租约非阻塞，两端记录 PID，Linux 还会核对内核启动时间。无法确认属主已经退出时保留租约，无法核对进程身份时不凭旧 PID 发信号。不要混跑升级前后的父进程。
- 续跑前必须确认旧 pane 已退出。仍在 working/blocked、人类拥有的 tab、Herdr 不可读或 close 未确认都拒绝续跑。历史 `/live` 的 `↺` tab 打开独立副本，不再把原始 transcript 当只读文件交给可写 Pi。
- 同进程 `/reload` 复用真实监督器、队列、取消控制器与 follow-up 通道，重新挂接结果交付；父回合的 abort 锁存不会被 reload 清空，晚到报告不触发自动续跑。真正进程重启后，没有控制器的旧活动记录标记 orphaned，不自动重放，也不回收可能仍被孩子使用的 scratch。
- wall budget 包含启动与投递；取消在这些阶段也会停止等待并回收已创建的 surface。即使诊断文件写失败，也先中止执行。回收不向孩子输入 `/quit`。
- `/board` 删除需要 PATH 中的 `gio trash` 或 `trash`。缺少这两种工具时会先提示，保留文件和运行中的任务。通过检查后还需核实 Herdr 中的会话归属，等待本监督器结束写入并取得租约，才会尝试移入回收站。移入失败时保留原文件。

首次升级到本版本时，先结束旧版本仍运行的父/子任务再重启 Pi，让进程内注册表生效。此后 reload 可保留运行中的监督器；修改监督器类本身的代码仍建议在任务结束后重启，避免旧实例继续使用旧方法。

后续加固：stall 的工具兜底最多同步读取 transcript 尾部 64 KiB，超大/不完整尾记录不能作为隐藏 stall 的证据；正常监督仍用异步增量 reader。
监督循环的 pane 存活检查、页脚读取及启动确认改走可取消的异步 Herdr CLI，不再在这些高频路径等待同步 CLI。
socket 共享连接中的一次拨号、逐字节保留 UTF-8 状态，重连丢弃旧帧碎片；旧连接的晚到 close/data 不能影响新连接的请求，订阅按事件与 pane 完整恢复。

父回合的 stop 决定还写入本会话的 `pi-sigma-parent-stop` entry（带 session owner），冷启动在挂报告推送前恢复；旧会话的原生 assistant abort 也作为保守兜底。
只有新的 user 回合清除 stop，后台报告不会清除。记录写入失败会诊断，但内存里的停止决定仍生效。
新报告从 transcript 提取、task/attempt artifact 写入到恢复读取均保留首尾空白，不再补换行或 trim；旧 artifact 保留现有字节，不改写历史。

### 内置 pi-gate 误操作防护

Sigma 在执行前检查模型发出的 `bash` 命令，以及 `sigma_build` 和 `sigma_job` 的 `start` 参数。
它会直接拒绝关机、终止会话、退出 Niri、关闭显示器、发送进程信号和已识别的服务管理 D-Bus 写操作，
不弹出确认框。`systemctl` 和 `loginctl` 仅允许明确列出的查询，例如 `systemctl --user status`；
`kill -0` 这类进程存在性探测仍可用。
手动输入的 `!` / `!!`、任务 `status` 查询和 Sigma 内部取消操作不受影响。

只有 Fixer 接入 `run` 参数检查和 npm 脚本检查，原有工具白名单不变。
**这不是沙箱**：它只检查可识别的字面命令，不追踪任意脚本内部或运行时生成的命令。停用 Sigma 也会停用内置防护。

**从独立版迁移**：确认 Pi 实际加载的 Sigma 目录已包含 `runtime/modules/gate/` 后，
在 `pi config` 中停用独立的 `extensions/pi-gate/index.ts`，保留文件以便回退。
在空闲的父会话执行 `/reload`，再用 `/pi-gate` 确认显示 `built into Pi Sigma`。
新启动或恢复的 Fixer 使用内置版本，已经运行的子进程不会自动切换。

### 三种角色，工具边界写在档案里

角色档案在 [`runtime/agents/`](./runtime/agents/)（`explorer.md` / `librarian.md` / `fixer.md`），
frontmatter 的 `tools` 是**唯一真相源**——它同时决定 `--tools` 和 `PI_SIGMA_ALLOWED_TOOLS`，两处同源由测试钉住。
档案正文与 `tools` 仍是**唯一人工维护源**；`modelFallbacks:` 也继续在档案中声明，但不纳入生成表。缺文件时的工具/正文 fallback 表由
`node scripts/generate-role-fallbacks.ts` 生成到 `runtime/generated/role-fallbacks.ts`。
`bash scripts/test.sh` 的第一步只做**只读**漂移检查（`--check`），不会替你重写文件；改完档案要自己再生成一次。

| 角色 | 工具 | 说明 |
|---|---|---|
| `explorer` | `read, grep, find, ls, self_report` | **没有 bash**，文件操作只读 |
| `librarian` | `read, grep, find, ls, web_search, web_fetch, self_report` | 联网调研；搜索使用父会话获准的 Exa REST 或 Pi MCP，网页抓取单独校验 |
| `fixer` | `read, grep, find, ls, edit, write, run, self_report` | `run` 是受限执行器（见 `runtime/modules/subagent/child/exec-policy.ts`），不是任意 shell |

`self_report` 只返回两项声明，不读写文件、不执行命令、不联网、不终结任务。只有角色工具表显式列出时才激活；
调用可选，不能违反 Task 的禁工具要求，也不要求给 JSON/纯数字等正文加标题或尾注。
缺档案时的生成 fallback 不含模型 pin；档案存在但损坏则拒绝，不静默降级。迁移后**缺 profile 不再丢角色默认模型**（模型单源在 `settings.roles`），但仍拿不到档案的 `tools`/instructions（改用内建）与 `modelFallbacks`。

档案里出现未知工具名会**拒绝派发**，不会静默放宽边界。工具名集合是**代码白名单**
（`KNOWN_CHILD_TOOLS`，`runtime/sigma/role-profile.ts`）——**profile 加不了 `bash`**，也不靠生成的 fallback 表自扩权，
那需要改代码。

#### fixer `run` 的进程与环境边界

两端都只接收通过白名单检查的 argv，使用 `shell: false`。它会保留必要的 `PATH`、用户、语言、时区和终端变量，同时把 `HOME`、`TMPDIR` 和 npm 缓存指向任务的私有目录。Git 使用系统空设备作为全局配置，禁用系统配置和交互提示。仅执行 Herdr 读取时转交 `HERDR_SOCKET_PATH`。

- **Windows 11** 直接启动当前 Node 或 PATH 中的原生 `.exe`，不借助 `cmd.exe` 执行脚本。保留 `SystemRoot`、`WINDIR`，把 `USERPROFILE`、`APPDATA`、`LOCALAPPDATA`、`TEMP` 和 `TMP` 指向私有工作区。超时或取消时仅通过仍有效的直接子进程句柄停止命令，不能保证回收脚本自行派生的所有后台进程。文件访问权限由所在用户目录的 ACL 控制。请使用个人临时目录，避免共享可写目录。
- **Linux** 把命令放入独立进程组。超时、取消或组长退出时开始回收，先发 `SIGTERM`，必要时在 5 秒后强停。对自行 `setsid()` 的后代尽力通过 `/proc` 启动时间核对身份后回收。组长退出后停止命令计时，继续读取输出。若后台进程仍占用管道，最多再等 6.5 秒，并在结果中标明输出截断。私有目录权限为 `0700`，授权文件为 `0600`。

重定向环境变量不能阻止程序用绝对路径读写其他文件，工作区脚本仍拥有当前用户的系统权限。

确需额外环境变量的仓库可在 parent 设置 `PI_SIGMA_RUN_ENV_ALLOW='["NAME"]'`。变量必须确实存在，JSON
必须是 string array；名称命中 `KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|COOKIE|AUTH` 时一律拒绝，不能用此
入口转交 credentials。

Linux 上 `npm` 的子命令放行时会**强制注入** `--ignore-scripts` 后的 argv（位置在 `npm` 之后、子命令之前）：npm 会用
shell 解释 package.json 里的 `pre*`/`post*` 生命周期钩子，所以裸 `npm test` / `npm run <script>` 实际是一次
任意 shell 执行（npm 11.8.0 实测：`npm test` 触发 `pretest`，`npm run verify` 触发 `preverify`）。注入后
钩子被跳过而脚本主体照常运行，`-- <args>` 透传不受影响。pi-gate 使用包内的 `npm-script-shell.sh` 检查
npm 实际交给 shell 的脚本。包装脚本缺失、不可执行，或无法将 npm 的 shell 解析为可执行的 `sh`、`bash`、`dash` 时，
Fixer 拒绝这次 npm 验证，不会跳过检查继续执行。**残余风险**：`node <workspace 内脚本>` 仍以完整
OS 用户权限运行，不受 read/write roots 约束（见[执行权限风险](./docs/MAINTENANCE.md#fixer-security)与[待实现的沙箱设计](./docs/MAINTENANCE.md#sandbox)）。

`run` 会把 `HERDR_SOCKET_PATH` 转发给它自己启动的 `herdr` 命令（**只给 herdr**，`npm`/`node` 拿不到）：herdr 客户端按这个变量找
socket，而沙箱 HOME 会让它去 `<scratch>/run-home/.config/herdr/herdr.sock` 找，于是所有 herdr 读数都报
`server_not_running`（2026-09-10 实测：fixer 孩子用 `herdr agent list` 想读自己的 pane 页脚时撞到）。转发的是**路径**不是权限——
孩子的 herdr 能力仍由 argv 白名单决定（只读 verb；`herdr tab close` 已从孩子白名单里移除：裸 CLI 关 tab 会绕过
`runtime/sigma/herdr.ts` 的 claim 围栏，而孩子本来也不拥有 teardown）。

#### 孩子的默认模型：持久默认在 `settings.roles`

角色的**默认配置**（`roles.<role>.model` / `.thinking`）持久保存在 `<agentDir>/pi-sigma.json`，
用 `/pi-sigma` 的角色 tab 编辑：`s` 切到「默认配置（全局）」，选中角色后用 `Enter` 编辑 model、`t` 编辑 thinking。
`runtime/agents/*.md` 里的 `model:` 行**已退役**：为兼容手改档案保留语法解析，但**不参与模型选择**，
只在派发结果里报一条「该行已被忽略」的提示。显式 `model`（含可选 thinking 后缀）整体优先；未显式指定时，角色的 **model 与 thinking 两条轴独立解析**：

```text
显式 model 参数  >  当前父会话临时值（每轴）  >  默认配置 settings.roles（每轴）  >  父会话模型 / 模型默认值
```

- 只影响**新任务**：不改已建任务的 retry，也不改正在运行的孩子。
- `resume` **沿用任务创建时的模型**，除非显式传 `model`；临时值与默认配置都不会在 resume 时重新应用。
- 配置的模型在派发前查表校验：不可用就大声丢弃该层并逐层回落（会话值坏 → 默认值，再 → 父会话模型），
  在派发结果里说明原因与实际落点。**没有档案 pin 这一层**。坏掉/非法的配置在加载时收敛或忽略并给一条告警，绝不静默采用。
- 「模型默认值」指所选模型自身的 thinking 后缀/默认；完全没有模型可挂载的 thinking 配置会被标为 inert，而不是静默丢弃。

两条约束：

- 值必须写全 `provider/id`（不带 thinking 后缀）。本机的 `qwen3.8-flash` 在 `qwen-token-plan-cn` 和 `opencode-go` 下
  **同时存在**，裸 id 有歧义，校验会直接拒绝。
- 每次派发都重新读取配置文件与当前会话快照、无缓存：**改完 + 下次派发即生效，不用 `/reload`**。

#### `/pi-sigma` 面板：范围选择与临时覆盖

角色 tab 一次列出三个角色在当前编辑范围内的取值；每次打开默认编辑**当前会话**，按 `s` 切到**默认配置（全局）**。切换范围本身不会保存。

```json
{
  "version": 1,
  "roleDefaultsVersion": 1,
  "roles": {
    "explorer": { "model": "opencode-go/glm-5.3-flash", "thinking": "max" }
  }
}
```

- **默认配置**（范围「默认配置」）写进上面这个文件的 `roles`，是**唯一的持久来源**，对随后所有新任务生效。
- **当前会话**（范围「当前会话」）写入**本父会话的 pi session entry**，不是配置文件。它只影响本父会话之后新派发的任务：
  - `/reload` 以及退出后重新打开同一 session **均保留**；**新建会话与 fork 不继承**（每条记录带属主标识，只认当前会话那条）；
  - 会话内的 branch 导航**不会撤销**它；明确清除后也不会回退到更旧的值。
  - 边界：文件会话在**首条 user/assistant 消息之前**只存在于内存，临时值随首条消息 flush；没有任何消息就退出时，本就没有可恢复的会话文件，自然也无从恢复。
- 角色页只展开所选角色的**配置预览**及各轴来源，真正派发时仍会校验模型。默认配置里被会话覆盖的字段单独标 `*`。
- 模型搜索把「继承」列为单独一项，同时显示继承目标（默认配置 / 父模型 / Pi 默认）；显式候选中的当前会话覆盖会标 `[会话覆盖]`。选「继承」撤掉当前范围的模型值，选同名候选仍是显式固定，不影响思考档位。
- 键位：`Tab/←/→` 切主标签，`↑/↓` 选角色，`Enter/Space` 换模型，`t` 改思考，`s` 切范围，`r` 后按 `Enter` 清除选中角色的会话覆盖。模型页直接输入搜索，`Enter` 保存，`Esc` 返回。
- 面板使用 Pi 当前主题的背景色，固定 10 行，操作提示始终在底部。模型、思考档位和通用设置列表超出可见行数时在面板内滚动。

#### 运行期降级链：`modelFallbacks:`

配置提供的 tier 1 在**派发前**查表校验（显式 `model` 仍按原约定透传）；provider 当场挂或配额耗尽发生在运行期，预检查拦不住。现状是 `pi` 会因为
`Error: fetch failed` 重试 3 次后放弃、**进程退出码仍是 0**，孩子最终以 `missing_report` 终态化——
本机 24h 内撞了两次。所以档案还可以写一个可选的 `modelFallbacks:`
列表（最多 2 条，与 `tools:` 一样支持块列表与内联两种写法）。三个角色当前都是：

```yaml
modelFallbacks:
  - parent          # 符号：父会话当前模型，派发期解析成具体 provider/id
```

- **顺位总数硬上限 3**（tier 1 一条 + 最多 2 条 fallback）；`limits.modelFallbacks`（0|1|2）只能**收紧**不能放宽。
- tier 1 的来源已从档案 `model:` 改为上面的优先级链；**fallback 链的声明与运行期推进策略本身不变**。
- 派发期就把整条链解析完：每个显式条目过与 tier 1 同一套查表校验，`parent` 不查表（父会话正在用它），
  不可用的条目不占位但会在派发结果里**逐条明说被丢弃**；结果里会打印 `Model chain: tier 1/N; fallbacks: …`。
- **运行期只在很窄的条件下推进**：该 attempt **没有产出任何报告**、失败类别是 `missing_report|premature_exit|process_error`、
  失败文本里有以 `Error:` 开头的 provider 特征行（quota / auth / transport）。孩子的报告正文**永不参与判定**
  （它引用的任何 `429 quota exceeded` 都不会换模型）；长静默（stall）与丢 pane 也不算 provider 故障。
- 切换模型会占用 `limits.maxAttempts` 的一次尝试（默认共 3 次），不会增加重试预算。换过不再回头，
  `revive`/continuation 里从不自动推进。
- 留痕：`task.modelAdvances` / `attempts[].model` / phase 文本 / 推送报告首行 `[model fallback] …` /
  终态报告的 `## Model chain` 段。
- **显式 `model` 参数领链但不关闭链**：它成为 tier 1，档案声明的 fallback 仍然跟在后面；`resume` 带 `model`
  覆盖时按“重新锚定”处理（覆盖成为新 tier 1，尚未用过的声明顺位跟在后面，已用过的档不回退）。
- 没写 `modelFallbacks:` 的角色行为与之前**逐字相同**（派发文案、报告、phase 都不变）。

### 文件边界的硬规则（踩过再来读）

1. **孩子的相对路径以它自己的 `workspaceRoot` 为基准**，不是父会话目录，也不是 pane 起在哪。pi 把
   transcript header 的 `cwd` 当作孩子的 `ctx.cwd`，全部内置文件工具按它解析相对路径；而受限的 `run`
   在 pane 进程目录执行。两者历史上确实分家过（fixer 改一棵树、验另一棵），现由 `task-manager.ts`
   钉成同值，子侧守卫再比对 `PI_SIGMA_WORKSPACE_ROOT` 做一致性自检，不一致就一次性告警
   （`runtime/child/access-guard.ts`），不再依赖人跑 grep 才能发现。
2. **读取按链接的实际目标核验**。指向未授权目录的链接（如仓外的 `node_modules/...`）会被拒绝，提示中会给出实际路径及 `authorizedPaths` 用法。
   失效或循环链接不能用于读取、额外路径授权或 Fixer 的 Node 脚本。脚本路径及实际目标都必须留在工作区内。写入路径的任何一段都不能是符号链接。
3. **敏感文件与不可写区域优先于授权根**：孩子不得读写 `.env*`、private key、credentials/secrets、
   database/log、`.ssh` 等敏感路径；目录 `grep` 必须给 narrowing `glob`，`grep`/`find` 的 catch-all 或
   sensitive pattern 会被拒。拒绝报文区分“实际路径被禁止”与“搜索模式无法证明安全”，后者给出窄查询建议，
   并不表示已发现或读取敏感文件；这不是放宽过滤规则。任何 `.git` metadata 与 `~/miniconda3`（可由 `PI_SIGMA_WRITE_DENY_ROOTS`
   扩展）永久不可写，`authorizedPaths` 不能覆盖这些禁令。

### 并发与重试上限

- `limits.maxActiveChildren` 默认允许 3 个活跃子任务，其余排队。
- `limits.maxAttempts` 默认最多 3 次尝试。可重试类失败自动重派，手动 `resume` 只跑一次。
- 自动 sibling 是新会话，但会收到上一 attempt ID、失败类别与至多 2000 字符的已有报告片段（未验证数据）。无报告表示进度/副作用未知，不等于没有改动；不编造文件归属、不自动回滚，原 Task 与权限不变。
- `limits.maxRevives` 默认允许手动续跑 3 次。`/live`、推送和收割按当前轮次显示模型、耗时与续跑次数，等待下一轮时不会沿用上一轮自报。
- [数值规则](./runtime/sigma/setting-limits.ts)统一定义默认值和范围，解析器与设置面板共用。

## 后端前提：只有 pane（herdr）

`subagent` 只在 herdr 环境里工作。**没有 herdr 就直接拒绝**（返回 `subagent dispatch requires a
herdr environment`），不会偷偷降级——headless rpc 后端已彻底删除，因为"看不见孩子在干什么"的
子代理没有价值。

### 子代理何时接收任务

Explorer、Librarian 和 Fixer 启动或续跑时，父进程会等到 Herdr 连续两次报告目标窗格空闲，且 Pi 在对应会话的 `session_start` 写入本次启动的就绪回执，再发送任务。回执是元数据，不增加消息数。等待最长 60 秒，同时受任务总时限约束。仅有空闲信号或上次运行的回执时不会发送提示。

每次尝试只投递一次。发送后仍会等待最多 20 秒，确认会话里新增了用户消息。如果启动或投递失败，符合重试条件的任务可在剩余次数内启动新尝试，原记录保留在 `/board`。

### 子代理使用 pi-open-tui

在 Windows 11 和原生 Linux 上，如果父会话通过用户级 Pi 包加载了 `pi-open-tui`，新建、重试和续跑的 Explorer、Librarian、Fixer 会使用同一个界面扩展。通过 `/live` 或 `/board` 重新打开历史任务的只读标签页也会加载它。已打开的标签页保持原样。

- 在父会话用 `/open-tui` 启用或调整界面。子会话由扩展读取所在 Pi 用户目录的 `open-tui.json`，无需再配置 Sigma。缺少该包或未启用界面时仍可使用 Pi 原生界面。
- Sigma 保留 `--no-extensions`，只追加父会话中已登记的用户包入口。项目内同名扩展、临时 `-e` 和遗留安装目录不会自动传给子任务。
- 界面不改变角色工具范围。历史回看仍只提供 `read`、`grep`、`find` 和 `ls`。未安装 Herdr 时，本地报告和历史查看器仍然可用。

## 孩子等真人的时候会发生什么

pi 里只有扩展自己的对话框（`ctx.ui.select/confirm/input/editor/custom`）会真的挂住等人——内置工具
越界一律返回错误、不弹框。所以本扩展的处理是：

1. **孩子自己**往 herdr 写一个等待标签（`runtime/modules/subagent/child/blocked-bridge.ts`，随 pi 的
   `ui_prompt_start/end` 生灭）
2. 父侧**独立于 agent 状态机**读这个标签：Job Board 显示 `awaiting input`、孩子 tab 标题加 `⏸`、
   桌面通知**首次立即 + 每 5 分钟一次、上限 6 次**后静默（等待态一直留在板上）
3. 父侧有三种严格分开的权力：**取消权**结束任务；**打断权**只能对 `working` 回合发一次 ESC、不得进入
   `blocked` 权限框；**批准权仍只在真人**。要放行必须你本人进 tab 操作；程序化 prompt 在这种时刻会被
   herdr 拒（`agent prompt` → `agent_blocked`），只能由真人在 tab 中确认。

通知账本**随等待生命周期回收，不按数量淘汰**：每个 runtime（一个父会话）一个
`BlockedWaitNotifier`，由该 manager 的权威活跃等待集合 `{taskId, blockedSince}` 同步。只要等待仍在
（无论多少条，`limit: 0` 的静默等待也一样），它的预算与冻结节奏就保留；一旦结束（标签消失、取消、
完成、失败、retry、revive）立即释放，账本回到 0，父会话之间互不影响。因此活跃等待永远不会被
FIFO 挤出而重置预算（那会重复打扰已看过的真人），也不需要为旧容量测试保留降级路径。

为什么不直接用 herdr 的 `blocked` 状态：实测释放它时 4 次有 3 次会插入一个 `done`。ESC 也属于
`send-keys` 家族。runner 不依赖调用者身份，而是识别 transcript 的两种结构化中断证据：generation 写
assistant `stopReason:"aborted"`；tool 写 `toolResult.details.status:"aborted"` + `aborted:true`。无论父侧工具
还是你在孩子 tab 里亲手按 ESC，随后 live pane 的 `done`/`idle` 都由 run 级中断证据挂起终局，直到孩子
收到新方向并产出中断后的真报告；墙钟仍兜底。中断后 pane 消失且没有新报告时，任务记为
`cancelled`，不再作为 `premature_exit` 自动重派。若无人驱动，父会话会收到一次只显示、不触发
模型回合的中断提醒（任务仍 running），之后 stalled 提醒也不会自动续跑这个孩子。
父会话自身被 abort 后，后台结果和提醒仍可显示，但不能重新唤醒模型；新的用户回合才恢复正常唤醒。
显式 `subagent_message` 或 interrupt 的 `redirect` 仍可继续工作。协议事实与不变式见
[维护说明](./docs/MAINTENANCE.md#herdr-protocol)，实测证据见[历史归档](./docs/HISTORY.md#real-acceptance)；**改这块之前先读它们**。

监督读取缓存每个孩子的 transcript 路径，只异步读取新增 JSONL 字节；定位只读有界文件头，
优先匹配 session ID 文件名，不再反复同步读取同目录下全部历史会话正文。

## 配置

配置的持久来源只有**一个文件**：`<agentDir>/pi-sigma.json`（默认 `~/.pi/agent/pi-sigma.json`）。
用 `/pi-sigma` 打开面板改，或直接编辑该文件；两处等价，面板只是把它变成 `←/→` 切标签的界面。
唯一例外是角色 tab 的「当前会话」范围：那是一个**临时覆盖**，写进本父会话的 pi session entry，不落在本文件（见上文）。

环境变量**不参与配置**：本扩展要能作为一个包分发出去，而 shell profile 不是扩展契约的一部分。
（仅少数运行时管道仍走环境变量：父子进程 IPC、沙盒边界、herdr 宿主探测。它们是实现细节，不是可调项。）

```jsonc
{
  "version": 1,
  "roleDefaultsVersion": 1,     // 已完成旧角色默认迁移；清空 roles 不会重新导入
  "language": "zh",              // 面板语言：zh | en
  "roles": {                     // 角色默认配置（唯一持久源）；本会话临时例外存 session entry，不写此文件
    "fixer": { "model": "d1api/deepseek-v4.1-flash", "thinking": "high" }
  },
  "limits": {
    "maxActiveChildren": 3,      // 并发子任务上限
    "maxAttempts": 3,            // 每任务自动尝试次数
    "maxRevives": 3,             // 每任务 revive 预算
    "modelFallbacks": 2,         // 模型回退档位，0 关闭回退链
    "reuseSessionsPerRole": 2,   // 每角色续跑推荐上限；0 隐藏推荐
    "reuseWindowMinutes": 120,   // 推荐新近窗口，不限制旧会话显式 resume
    "defaultTimeoutSeconds": 1800
  },
  "supervision": {
    "stalledMs": 180000,         // explorer/librarian 无活动多久算 stalled
    "stalledMsFixer": 300000,    // fixer 单独阈值
    "doneGraceMs": 30000         // done 无报告的宽限窗，0 = 立即判定
  },
  "panes": {
    "finishedPaneTtlMs": 300000  // 完成的子代理和 job tab 保留时长，0 = 保存结果后立即尝试关闭
  },
  "builds": {
    "tmuxPath": ""              // 非空须为绝对可执行路径；空字符串从 PATH 查找
  },
  "notifications": {
    "stalledPush": true,         // 卡住时唤醒父会话（只报不杀）
    "stalledPushLimit": 2,       // 每段卡住最多推送几次
    "interruptPush": true,       // 子任务被打断时唤醒父会话
    "blockedRepeatMs": 300000,   // 等待真人提醒的重复间隔
    "blockedNotifyLimit": 6      // 每段等待最多通知几次，0 = 静默
  },
  "librarian": {
    "searchBackends": ["mcp__exa__web_search_exa"], // 也可选 ["exa-rest"]；按顺序尝试，[] 禁用
    "egressTrust": "",           // 仅 web_fetch；"proxy" 信任 Clash/mihomo 的 fake-IP 段
    "trustedEgressCidrs": ""     // 仅 web_fetch；额外放行 CIDR，逗号分隔
  },
  "display": {
    "cardLines": 1               // 报告卡折叠行数，1-20
  },
  "authorization": {
    "enabled": false,            // 路径授权弹窗自动处理；默认关闭，仍只由真人回答
    "timeoutMs": 30000,          // 弹窗出现后的等待时长，1000-86400000 ms
    "timeoutAction": "deny"       // 真正的超时动作：deny | accept
  }
}
```

保存即生效，**无需 `/reload`**。`roles` 是**持久默认**，即面板「默认配置」范围的唯一来源；「当前会话」范围的临时值不走这个文件，而是写进本父会话的 pi session entry（见 `/pi-sigma` 面板），所以不随文件共享、新建/fork 会话也不继承。少数按运行单元取值的项有明确语义：

| 项 | 何时生效 |
|---|---|
| `stalledMs` / `stalledMsFixer` | 每次监管 tick |
| `maxAttempts` / `defaultTimeoutSeconds` | 每次任务运行开始时快照（保证同任务的持久化文案分母一致） |
| `reuseSessionsPerRole` / `reuseWindowMinutes` | 每个父会话的 manager 构造时 |
| `blockedRepeatMs` / `blockedNotifyLimit` | 每段等待首次通知时锚定（中途改不重排已发节拍） |
| `authorization.*` | 每个路径授权弹窗出现时快照（中途改不影响已弹出的那个弹窗） |
| `librarian.searchBackends` | 每次派发或续跑时快照；工具的实际连接、权限和状态由父 Pi 决定 |
| `librarian.egressTrust` / `librarian.trustedEgressCidrs` | `web_fetch` 策略在子进程启动时注入 |
| 其余 | 每次读取即时生效 |

**写坏的字段不会让扩展崩溃**：加载时逐字段校验，非法值收敛到合法范围或回退默认值。
文件缺失时会写入一份带迁移默认与标记的新文件；JSON 损坏、`version` 不为 1 则退回全部默认值且**不改写文件**（见下）。

**旧 `model:` pin 的一次性迁移**：首次加载（旧版本升级的无标记文档，或全新安装尚无配置文件）时，原本写在
`runtime/agents/*.md` 的 `model:` 默认会**逐轴**导入 `roles`（用户已选且有效的轴优先，缺的或非法的轴才用旧值），
并写回文件、标记 `roleDefaultsVersion: 1`。带标记的文件不会再被旧值覆盖，所以**清除某个角色默认后它不会复活**。

文件级损坏**绝不**被自动覆写：JSON 不可解析或 `version` 不为 1 时退回默认值 + 一条告警，**文件保持原样**；
`roleDefaultsVersion` 是未知值时不迁移、保留其余（已收敛的）用户取值 + 告警，文件同样不改。
单条非法值在加载时收敛或忽略并给告警；迁移写盘失败时本次生效值仍可用，只多一条 warning（下次加载会再试）。

### 路径授权弹窗的自动处理（`authorization`）

主会话在派发孩子时，若 `authorizedPaths` 指向孩子自动根之外的位置，会弹出
`Authorize Pi Sigma child path?` 让真人放行。`authorization` 组只影响**这一个**弹窗：

- `enabled`（默认 `false`）：关闭时行为与从前逐字相同——只由真人回答，无计时、无自动动作。
- `timeoutMs`（默认 `30000`，范围 `1000..86400000`）：弹窗出现后等待多久；`0` **不是**关闭开关，
  非法/过小值会上提到下限，真正的开关是 `enabled`。
- `timeoutAction`（默认 `deny`）：**真正的超时**才按它决定——`deny` 拒绝、`accept` 放行并在父会话给出
  可见提示。

结算优先级（弹窗 promise 结算那一刻求值，越靠前越优先）：

1. **取消永远赢**：调用方的 abort signal 已中止 → 拒绝（`aborted`），即使同一刻手动点了 `Yes`，
   或超时本会 `accept`；被取消的回合绝不会被自动放行。
2. **手动 `Yes`** → 放行（`manual`）。已结算的真人回答不会被迟到或同刻的超时翻转。
3. **真超时** → 按 `timeoutAction` 决定（`timeout`）。`accept` 会在父会话给出可见提示。
4. **手动 `No` / ESC** → 拒绝（`manual`）。

定时器在弹窗结算的瞬间就被清除，所以迟到超时无法翻转已结算的回答；手动 `No` 也不会被
`accept` 升级为放行。UI 异常（dialog 抛错、`notify` 抛错）一律当作拒绝（`error`），
绝不会 reject 出 helper，也不会变成接受；无 UI 仍由更早的硬拒绝拦截。

边界不变：`~`、**文件系统根 `/`**、系统 temp 顶层的硬拒绝发生在弹窗**之前**，`.git`、`~/miniconda3` 等永久禁令与
path-policy 一律保留，`accept` 只作用于弹窗本身，不会放宽角色权限或绕过任何硬拒绝。面板在
**监管** tab（而非通知 tab）提供这三个字段，避免与“通知”语义混淆。

> 取消来源：调用链显式把子工具 `execute` 收到的运行 signal（pi 的 `agent.signal`，它会传给
> `execute` 与 `ctx.signal` 同一个对象）穿过 `resolveSpawnContext`/`authorizeChildPaths`，并
> 以 `ctx.signal` 作 fallback；回合 ESC、会话拆除（`AgentSession.dispose()` → `agent.abort()`）
> 都会中止它。会话拆除还会由 pi 隐藏同一弹窗（`resetExtensionUI()`），两条路都指向拒绝。

> 迁移提示：早期版本用 `PI_SIGMA_*` 环境变量配置。这些变量现在**被完全忽略**，
> 请把它们的内容搬进 `pi-sigma.json`（面板里改一遍即可）。

### librarian 的搜索与网页抓取

`web_search({ query, limit?, objective? })` 由**父会话**执行，走 Pi 的 `tool_call` 权限检查。子会话不能指定服务地址、工具名或请求头，也不加载父会话的 MCP 工具。只向列表中明确批准的后端发送查询；最多四个，按顺序尝试，`[]` 禁用。权限拒绝或权限决策未完成时不会切到另一个后端。每次尝试有独立、随运行结束撤销的本地授权；换父会话或 `/reload` 后，旧子会话如需搜索，需从当前父会话重新派发或续跑。

**直接使用 Exa（不需要 MCP）：**

1. 在 [Exa 控制台](https://dashboard.exa.ai/) 建立 API key。免费额度、消耗与账户限制以 [官方价格页](https://exa.ai/pricing) 为准；免费额度仍需要 key。
2. 通过自己的密钥管理方式，将 `EXA_API_KEY` 只注入启动父 Pi 的进程环境。不要把 key 填入面板、`pi-sigma.json` 或会话；Sigma 不向子会话转发。给已运行的进程新增 key 需重新启动父 Pi，`/reload` 不会重新导入 shell 环境。
3. 在 `/pi-sigma` → 网络检索 → 搜索后端填 `["exa-rest"]`，从新版父会话派发一个新的 `librarian`，让它用 `web_search` 查一条已知的公开资料。看到结果后，可在 `/mcp` 停用旧 Exa 服务；只选 `exa-rest` 不会回退到 MCP。

`exa-rest` 固定调用 [Exa Search API](https://exa.ai/docs/reference/search) 的 `lite` 模式，只返回有界的标题、链接和摘要；不实时抓取页面、不跟随重定向、不自动升级搜索档位。

**继续使用 Pi MCP：** 在 `/mcp` 启用只读搜索工具（`deferred`、`codemode` 或已启用的 `direct`，不能是 `hidden`），再填实际注册的全名。原有默认 `mcp__exa__web_search_exa` 不变。常见参数会从当前 schema 匹配；命名不同时可显式映射：

```json
["mcp__exa__web_search_exa", { "tool": "mcp__docs__search", "queryParam": "phrase", "limitParam": "top_k" }]
```

无法提供的必填参数会报不兼容。MCP 连接未就绪时，先检查父会话的 `/mcp`；此时查询尚未发送，调整抓取 CIDR 不会修复搜索。

旧 `librarian.webProvider` 及向子进程转发 `EXA_API_KEY` / `TAVILY_API_KEY` 的做法已退役。旧默认 Exa 迁移到同名 Pi MCP 搜索；旧 Tavily / DuckDuckGo 首选且未指定新列表时，不会自动转向其它服务。

Librarian 启动时先注册工具。首次有效的 `web_search` 请求才加载子进程的搜索桥接模块，`web_fetch` 首次通过地址校验后才加载 `undici`。同类并发请求共享模块加载过程，各自使用独立的取消信号和连接。缺少抓取依赖时，搜索和本地读取仍可用。

`web_fetch` **不使用搜索后端**，也不会因 URL 来自搜索结果就信任它。每跳先校验全部 DNS 地址，再固定连接地址；HTTP(S) 代理 CONNECT 同样固定 IP，保留 Host、TLS/SNI 和证书校验。`egressTrust` / `trustedEgressCidrs` 仅影响 `web_fetch`，不用于修复搜索。若真实目的地址无法验证，默认拒绝；不会暗中改用其它抓取服务。

`web_fetch` 遵循大小写 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` 与 `NO_PROXY`（小写优先），不支持 SOCKS/PAC 或代理失败后悄悄直连。响应按解压后的字节流式限长 2 MiB；30 秒期限覆盖 DNS、重定向、响应头与正文，结束或取消时释放连接。

## 源码结构

`index.ts` 是唯一的包入口，调用 `runtime/main.ts` 组装公共功能和四个模块。直接使用 `-e runtime/main.ts` 时仍以该文件为工具来源。

| 目录 | 职责 |
|---|---|
| [`runtime/sigma/`](./runtime/sigma/) | 公共配置、角色档案、Herdr 通信、路径与文件操作、会话兼容和 `/tasks` 界面 |
| [`runtime/modules/subagent/`](./runtime/modules/subagent/) | Explorer、Librarian、Fixer 的派发和监督，子会话、报告、`/board` 和 `/live` |
| [`runtime/modules/job/`](./runtime/modules/job/) | `sigma_build` 和 `sigma_job` 的 tmux 执行、台账、完成回唤和标签页回收 |
| [`runtime/modules/gate/`](./runtime/modules/gate/) | 内置 pi-gate 误操作防护，含 `/pi-gate`、字面命令检查、Fixer `run` 的 npm 脚本 shell 对接 |
| [`runtime/modules/reviewer/`](./runtime/modules/reviewer/) | [宿主绑定的独立只读审查](./docs/reviewer-runtime.md)，目前只向 Pi 1.11.0 开放，不是普通子角色 |

`/tasks` 合并显示子任务、构建和长任务，各自保留原来的状态和操作。Reviewer 使用同一并发队列，但只通过宿主接口交付结果。`runtime/agents/` 仍是角色档案的编辑位置。测试按 `test/sigma/`、`test/subagent/`、`test/job/`、`test/gate/`、`test/reviewer/` 分组，测试入口和探针测试留在 `test/` 根目录。

## 部署形态（有意为之，别踩）

本仓库是一个 **pi package**（`package.json` 的 `pi.extensions` 声明入口为 `./index.ts`）。
使用 `pi install .` 时以**本地路径**登记进 user settings。pi 对 path source **直接引用磁盘目录、不复制、
不代装依赖、`pi update` 自动跳过**，因此：

- 改 `runtime/`（含入口）→ `/reload` 即生效，无需重跑安装
- **移动或重命名本仓库** → 重跑 `pi install .`（settings 里存的是相对 `~/.pi/agent` 的路径）
- `~/.pi/agent/extensions/` 下**不应**再有 `pi-sigma.ts` 或 `pi-sigma-runtime`：pi 按 canonical path
  去重，散文件副本与包入口是两个不同路径，会**双载并因工具名冲突报错**（实测过）。
  Linux 可用 `bash scripts/check-install.sh` 检查，Windows 11 用 `pi list` 核对包路径和旧入口。
- 依赖自理：Node.js ≥22.19.0，运行时另依赖锁定版本 `undici`，为 DNS 固定与代理 CONNECT 提供配套 fetch/Dispatcher；升级代码后先执行 `npm ci --ignore-scripts`。使用 Linux Bash 验证入口前再执行 `bash scripts/link-pi-types.sh`。原生 Node 验证入口直接读取托管 SDK。

仓库搬迁后还须 `/reload`：旧父进程仍可能从旧位置读取角色档案，缺文件会回退内建工具/正文并丢失档案里的 `modelFallbacks`。角色默认模型仍来自 `settings.roles`，不随档案丢失；不要以“启动没报错”代替部署检查。新增工具同样须先 reload，使父进程白名单与新档案一致。

> 旧部署（runtime symlink + bootstrap copy）已于本次迁移退役：`scripts/link-runtime.sh`、
> `scripts/verify-runtime-link.sh`、`bootstrap/pi-sigma.ts` 均不再需要。

## 验证

以下是可选验证入口，代理仅在用户明确要求后执行。原生 Linux 的实测环境、结果与未执行范围见[交接记录](./docs/LINUX-HANDOFF.md#linux-results)，其他验收证据见[历史归档](./docs/HISTORY.md#verification)，探针夹具约定见[维护说明](./docs/MAINTENANCE.md#probe-fixtures)。

**两端通用的定向检查**直接读取 `~/.pi/agent/install/current-version`，也可用 `PI_MANAGED_INSTALL_ROOT` 指向包含此文件的安装目录。验证过程不改写安装目录和 `node_modules`，不启动真实 Herdr 或调用模型。`package.json` 中的 `typecheck` 也转发到此入口。仓库没有 `npm test` 别名。

```text
node scripts/check.ts
node scripts/check.ts --portable
node scripts/check.ts test/sigma/platform.test.ts test/job/reload.test.ts
```

第一条检查角色档案和 TypeScript，第二条追加跨平台回归，第三条只追加列出的测试文件。Windows 11 上缺少 Linux 进程接口的用例会标记跳过。Linux 的 npm 用例在私有临时项目内执行本地脚本。

在原生 Linux 上执行 `node scripts/check.ts --linux-handoff` 可以一次复跑[交接清单](./docs/LINUX-HANDOFF.md)的定向检查，覆盖 `--portable` 及进程、权限、子任务、Job 和 Reviewer 的补充用例。完整套件和真实验收需单独安排。

**原生 Linux 的补充入口**保留 Bash 验证流程。全量测试使用 `openssl` 生成本地 TLS 测试证书，建议先在独立工作副本中确认它在 `PATH` 内。以下检查不调用在线模型，最后一条会创建真实的 Herdr 标签页和 tmux 会话。

```bash
bash scripts/link-pi-types.sh
bash scripts/test.sh              # 角色漂移检查 + typecheck + 单测
bash scripts/test.sh test/job/*.test.ts  # 示例：只跑 Job 组单测，仍检查角色漂移和类型
node scripts/verify-test-temp-clean.ts --isolated # 全量验证并检查测试目录、认领文件和运行目录中的残留文件
bash scripts/check-install.sh     # 安装态校验（packages 登记 + 入口存在 + 无旧残留）
node scripts/probe-builds.ts /absolute/path/to/tmux # 真实 Herdr + 独立测试 Pi，只执行无模型的短命令
```

构建探针增加 `--check-focus` 可验证任务结束时保留聚焦标签页。该选项要求专用工作区内仅有发起测试的标签页。Reviewer 的独立终端验收按 [Linux 交接清单](./docs/LINUX-HANDOFF.md#c-额外验收)选择与 Pi 版本匹配的离线场景。

调真模型、真开 pane（会花用量，逐条按需跑）：

```bash
node scripts/probe-pane-runner.ts    # pane runner 全量 20 项（就绪判定、投递、steer、取消、清扫）
node scripts/probe-stalled.ts        # 10 项，arm=rescued：心跳+footer 开着，健康孩子不得被抬标
env PI_SIGMA_PANE_LIVENESS_AFTER_MS=0 PI_SIGMA_GENERATION_BRIDGE=0 node scripts/probe-stalled.ts
                                     # 同一段沉默，关掉那两个通道（=修复前的形态），必须抬标再自愈
node scripts/probe-blocked.ts        # 23 项：等待标签 / 通知预算 / ⏸ / 谁能写标签
node scripts/probe-interrupt.ts      # 父侧与真人 ESC 中断验收
node scripts/probe-agent-state.ts    # 孩子状态上报（herdr lamp）
node scripts/verify-pane-resume.ts   # 立即续跑同一会话，核对每轮投递次数、尝试次数和本轮耗时
node scripts/verify-pane-manager.ts  # TaskManager 驱动 pane：duplicate guard、lamp、父子链接
```

## 代码仓库与备份

私有远端：[`Faith4ng/pi-sigma`](https://github.com/Faith4ng/pi-sigma)（GitHub，**private**；仓库与本地目录同名）。
推送分支、标签和远端范围须按用户授权；历史上的全分支／标签备份做法不构成自动推送授权，不默认强推。

- `main` 相对本地记录的远端分支领先量：`git rev-list --count origin/main..HEAD`。其他分支对照各自对应的远端分支，别拿 main 当统一基准；这不是“未备份量”，远端跟踪记录也可能过期。
- 远端 tag 查询：`git ls-remote --tags`；annotated tag 可能有 tag 对象和解引用两行，不能直接按行计数。
- 推送到私有远端才是离盘保存；`~/backups/*.bundle` 只是同盘双保险。单 owner／单远端等恢复风险见[维护说明](./docs/MAINTENANCE.md#backups)，本次文档拆分不代表新增备份已完成。

## 借鉴来源

编排骨架与交互模型的出处，均已落地并在代码注释中引用：

- [alvinunreal/oh-my-opencode-slim](https://github.com/alvinunreal/oh-my-opencode-slim)（omo-slim）
  — orchestrator / task-session-manager 的派发与会话管理思路，背景编排交互模型
- hazat/pi-extension、amos Blomqvist 的 pi-extension subagents — 子代理生命周期分层
  （activity / status / session / done）与 `agents/*.md` 角色档案形态
- tmux-pilot、libtmux 的自动化惯例 — pane 就绪的双条件判定与"永远带硬超时"
  （*Timing is a guess; a marker is a fact*，见 `runtime/modules/subagent/pane-runner.ts`）
- herdr（本地 CLI）— pane / tab / agent 状态 / notify / 事件订阅，本项目的唯一后端
- pi 官方 extension API 的边界即约束 — session 生命周期、stale-ctx 语义、**没有内置 subagent**
  （P0 修复 `8787834` 即源于此）
