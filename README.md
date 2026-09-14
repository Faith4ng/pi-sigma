# pi-sigma —— pi 的子代理编排扩展

把 `subagent` 委派变成日常可用的工具：每个孩子（child）在**自己的 herdr tab 里跑一个真实 pi 会话**，
你能看、能插话、能续跑；结果以折叠卡回到父会话；孩子卡在"等真人"时会主动提醒你。

- 待办、实测约束、已知风险、设计留档：[TODO.md](./TODO.md)（**唯一活文档**：设计与审计文档均已删，原文取法见该文件 §6；一切以代码与 TODO 为准）
- Runtime 源码：[`runtime/`](./runtime/) ｜ 扩展入口：[`runtime/main.ts`](./runtime/main.ts)（default export 即扩展工厂）
- 生效位置：以 **path source 包**登记在 `~/.pi/agent/settings.json` 的 `packages`（`../../Projects/pi-sigma`）

## 30 秒上手

```bash
npm run install             # = pi install . 把本仓库登记进 settings.json 的 packages
npm run verify:install      # 校验登记生效且无旧部署残留
npm test                    # typecheck + 全部单测，不调模型
```

然后在当前 pi 会话里执行 `/reload`（改 `runtime/` 任何文件都只需 `/reload`，入口也在其中）。
验证它真的活着：`npm run probe:pane`（**会真调模型**，约 1 分钟，20 项检查）。

## 你会用到的工具与命令

所有编排能力都在上面这张表里，**不依赖任何外部 orchestrator skill**（原来那个已移除，只在 `/tmp` 留了备份）。

| 名称 | 干什么 | 一句话用法 |
|---|---|---|
| `subagent` | 派发孩子。**只有发射后不管一种模式**：立即返回，孩子 settled 时报告自动以 steer 唤醒父回合 | 没有阻塞模式（`wait` 已删除，硬塞也会被忽略并回一句说明）；`resume: <taskId>` 续跑同一个会话 |
| `subagent_status` | 看 Job Board、看单任务、`includeReport` 取报告、`collect` 一次收割所有已到手的报告 | 经此读走的报告**不再重复推送**（不灌两遍上下文）；`collect` **绝不等待**，还在跑的任务只列出、不阻塞、不取消 |
| `subagent_message` | 给还在跑的孩子补一句指令或更正 | 孩子会把这条 follow-up 记进 lineage，并在 transcript 里可见 ack |
| `subagent_interrupt` | 向 `working` 孩子当前回合只注入一次 ESC，可选立即 `redirect` | 打断工具/生成但任务仍是 `running`；`took:false` 先看 tab，不得盲重试 |

**为什么没有“同步等孩子”这个选项**：父回合是你唯一的对话通道，工具在飞时它一个字也发不出来；
而过去解冻的唯一手段（ESC）会直接 `cancel` 孩子、丢掉它已经做完的活。所以“等”这个动作从模型手里收走了：
需要报告就结束本轮，推送会唤醒你；想盯着看用 `/live`；想一次拿多份用 `subagent_status` 的 `collect`（它只读不等）。
不变式由 `test/no-blocking-dispatch.test.ts` 守着。

后台 push 与取报告类 `subagent_status` 共享稳定的 report envelope：结构化摘要、任务标题、状态、模型/attempt 信息、raw report、transcript/report 路径和下一步动作彼此分开；TUI 中的结果、stalled、interrupted 消息则使用同一份数据渲染为可折叠卡片。

`subagent_message` 的消息和 `subagent_interrupt.redirect` 必须让孩子继续做**真实工作**，或要求它给出**真实进度报告**；
不要发“回答 OK / 收到请回复”之类寒暄。任意一句非空、且不以 toolCall 结尾的 assistant 短回复都会被
`lastSettledReport` 当作定稿，任务可能就以一句空话 exit 0。
| `/tasks` | Job Board：活跃/排队/未对账、follow-up、revive 次数、可续跑标记 | |
| `/live` | 把 herdr 焦点切到孩子的真实 tab；tab 已回收则按 session 重开只读 `↺` tab；都不适用才回落只读 overlay | 多个孩子在跑时进 chooser：`↑/↓` 选、Enter/1-9 跳 tab、`t` 看 transcript、`r` 刷新、Esc 关（提示串在 `runtime/live-viewer.ts:344`） |
| `/board` | 会话 board（本扩展的 session picker）：父子森林 + 搜索 + 折叠 + 改名 + 删组；`/resume` 也走它，但 pin 是 `/board` 专有 | 键位见下表 |
| `/pi-sigma` | 按角色交互设置孩子的模型与 thinking effort | 写入 `~/.pi/agent/pi-sigma.json`；绝不改 `runtime/agents/*.md` |

原生 `/session`（pi builtin，打印 tokens / 费用统计）**不再被接管**：pi 先分发 builtin 命令、再看扩展命令，
扩展抢不到这个名字（早先的 `/session` 劫持只能靠改 `InteractiveMode.prototype` 做到，代价是丢掉 pi 唯一的
 token/费用读数）。所以会话 board 是注册出来的 `/board`，原先那个更弱的 `/session-info`（只有 id / 消息数 /
路径，没有 tokens 与费用）已删除。

#### `/board` 键位

| 键 | 行为 | 出处 / 备注 |
|---|---|---|
| 打字 | 搜索（标题 / 路径 / cwd 子串）；搜索态强制成树并把命中链自动展开 | `rebuild()` |
| `↑` / `↓` | 在可见行之间循环移动 | `move()`；走 `tui.select.up/down`，**可**改 |
| `←` / `→` | 折叠 / 展开当前行（只有带子节点的行有意义） | `collapseCurrent()` / `expandCurrent()` |
| `Space` | 折叠状态取反 | `toggleCurrent()` |
| `Enter` | 选中——正在跑的孩子进 `/live`，其余 `switchSession` 切过去 | `selectCurrent()`；走 `tui.select.confirm`，**可**改 |
| `Esc` | 关闭 | 走 `tui.select.cancel`，**可**改 |
| `Tab` / `Ctrl+I` | 切作用域：`All sessions` ↔ `Current folder` | 见下「Ctrl+I 就是 Tab」 |
| `Ctrl+S` | 切排序：`threaded`（父子树）↔ `recent`（按修改时间拍平） | recent 态会清掉折叠 |
| `Ctrl+N` | 只看已命名的（被本扩展管的孩子会话也算） | |
| `Ctrl+P` | 显示完整 session 路径 ↔ 显示 `cwd · 日期 · 消息数` | 与 pi 全局的模型循环切换无关，面板内专用 |
| `Ctrl+R` | 改名（弹输入框，写进该 session 的 JSONL） | |
| `Ctrl+T` | 固定 / 取消固定当前 session 到列表顶端 | 仅 `/board` 生效，`/resume` 不受影响；pin 列表存于 `~/.pi/agent/pi-sigma-pins.json`（全局一份，上限 200 条，只改顺序不改可见性） |
| `Ctrl+D` | 删除整组（连子会话一起）；随后 `Enter` 确认 / `Esc` 取消 | **含当前会话的组拒删** |
| `*` 前缀 | 标记“这一行就是当前会话” | 只读标记，不是按键 |
| `★` 前缀 | 标记“这一行已被 pin” | 只读标记；只有 `/board` 会显示（`/resume` 完全不知道 pin） |

- **能改的键只有四个**：`↑/↓/Enter/Esc` 通过 `tui.select.*` 走 `~/.pi/agent/keybindings.json`；其余全部硬编码在
  `runtime/picker.ts` 的 `handleInput()` 里，改配置文件无效。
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

`resume` 有上限（3 次），且**沿用原任务的权限根**；`model` 可覆盖，用于"原 provider 挂了/配额耗尽"时换模型继续。

完成后的 child tab 默认保留 5 分钟（`PI_SIGMA_TAB_TTL_MS=0` 仍表示立刻关闭）。宿主正常退出并发出
`session_shutdown(reason: "quit")` 时会立即回收本进程已进入保留期的 tab；异常退出留下的孤儿会在扩展
注册时扫描，并由 `subagent_status` 的 60 秒节流扫描继续兜底，不再依赖以后恰好派发新孩子。扫描只有正常
返回才记为完成，抛错后第一次 spawn 仍会重试。reload/new/resume/fork 与正在运行的孩子不在退出回收范围内；
若正常 TTL 或 quit 回收失败，原因会落进任务的 Job Board phase（同时留 stderr 审计行），而不是静默遗留 tab。

### 三种角色，工具边界写在档案里

角色档案在 [`runtime/agents/`](./runtime/agents/)（`explorer.md` / `librarian.md` / `fixer.md`），
frontmatter 的 `tools` 是**唯一真相源**——它同时决定 `--tools` 和 `PI_SIGMA_ALLOWED_TOOLS`，两处同源由测试钉住。

| 角色 | 工具 | 说明 |
|---|---|---|
| `explorer` | `read, grep, find, ls` | **没有 bash**，只能读 |
| `librarian` | `read, grep, find, ls, web_search, web_fetch` | 联网调研（两个工具都是本仓库注册的；早先的 `sigma_web_*` 同义别名已删） |
| `fixer` | `read, grep, find, ls, edit, write, run` | `run` 是受限执行器（见 `runtime/child/exec-policy.ts`），不是任意 shell |

档案里出现未知工具名会**拒绝派发**，不会静默放宽边界。工具名集合由 `runtime/types.ts:15-21` 钉住，
profile 只能从这个集合里挑（`KNOWN_TOOLS`，`runtime/role-profile.ts:60,132-137`）——**profile 加不了
`bash`**，那需要改代码。

#### fixer `run` 的进程与环境边界

`run` 以独立 process group 启动命令；timeout、abort，以及 leader 正常退出后都会先向整个 group 发
`SIGTERM`，5 秒后再发 `SIGKILL`，避免 `npm → node → 子进程` 留在后台。Linux 下还会尽力记录并回收主动
`setsid()` 逃出 group 的 descendant。

child env 是 fail-closed allowlist：只继承存在的 `PATH`、`USER`、`LOGNAME`、`SHELL`、`TERM`、`LANG`、
`TZ`、`CI` 和 `LC_*`。每次固定设置 `HOME=<scratch>/run-home`、`TMPDIR=<scratch>/run-home-tmp`
（**HOME 的兄弟目录**，因为 `safeTempRoot()` 禁止 temp 落在 `~` 内，放 `$HOME/tmp` 会让本仓库自己的
suite 在 hardened `run` 里跑不起来）、`npm_config_cache=$HOME/.npm`、`GIT_CONFIG_GLOBAL=/dev/null`、`GIT_CONFIG_NOSYSTEM=1`、
`GIT_TERMINAL_PROMPT=0`、`npm_config_update_notifier=false`；这些目录权限为 `0700`。因此 child 看不到真实
`~/.npmrc`、`~/.ssh` 或 `~/.pi`，npm cache 首次运行会是 cold start。**这不阻止用 absolute path 读取真实
home**；那属于单独的 sandbox 设计，而不是 `HOME` 隔离能提供的保证。

确需额外环境变量的仓库可在 parent 设置 `PI_SIGMA_RUN_ENV_ALLOW='["NAME"]'`。变量必须确实存在，JSON
必须是 string array；名称命中 `KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|COOKIE|AUTH` 时一律拒绝，不能用此
入口转交 credentials。

`run` 会把 `HERDR_SOCKET_PATH` 转发给它自己启动的 `herdr` 命令（**只给 herdr**，`npm`/`node` 拿不到）：herdr 客户端按这个变量找
socket，而沙箱 HOME 会让它去 `<scratch>/run-home/.config/herdr/herdr.sock` 找，于是所有 herdr 读数都报
`server_not_running`（2026-09-10 实测：fixer 孩子用 `herdr agent list` 想读自己的 pane 页脚时撞到）。转发的是**路径**不是权限——
孩子的 herdr 能力仍由 argv 白名单决定（只读 verb；`herdr tab close` 已从孩子白名单里移除：裸 CLI 关 tab 会绕过
`runtime/herdr.ts` 的 claim 围栏，而孩子本来也不拥有 teardown）。

#### 孩子的默认模型：`model:` 钉住

frontmatter 还可以写一个可选的 `model:`，表示**这个角色的默认模型**（当前 `explorer`/`librarian` 钉在
`opencode-go/glm-5.3-flash:max`，`fixer` 钉在 `openai-codex/gpt-5.6-sol:high`——只读任务用轻模型、改代码用强模型）。派发时的优先级：

```
显式 model 参数  >  /pi-sigma override  >  角色档案 model:  >  继承父会话模型
```

与 `model` 参数不同，档案里的 pin **会在派发前查表校验**（`runtime/model-default.ts`）：模型不存在
或凭据没解析成功，就回退到父会话模型，并在派发结果里**明说回退了**——不静默降级。
之所以必须事前查：`pi` 拿到不认识的模型 id 只在首个请求上 401，**进程退出码仍是 0**，事后无从判定。

两条约束：

- 值必须写全 `provider/id`。本机的 `qwen3.8-flash` 在 `qwen-token-plan-cn` 和 `opencode-go` 下**同时存在**，
  裸 id 有歧义，校验会直接拒绝。
- 每次派发都重读档案、无缓存：**改这一行 + 下次派发即生效，不用 `/reload`**（新增 `model:` 这个键本身
  属于代码改动，需要 `/reload`）。

#### `/pi-sigma` 角色覆盖

`/pi-sigma` 把用户级覆盖写到 `~/.pi/agent/pi-sigma.json`，不会改动仓库里的 `runtime/agents/*.md`：

```json
{
  "version": 1,
  "roles": {
    "explorer": { "model": "opencode-go/glm-5.3-flash", "thinking": "max" }
  }
}
```

完整优先级是 `显式 model 参数 > /pi-sigma override > 角色档案 model: > 继承父会话`。`model` 保存不带
thinking 后缀的 `provider/id`，`thinking` 单独保存为七档之一；两条轴可以各自继承，也可以独立覆盖。
每次派发都重新读取此文件。覆盖模型不可用时，只丢弃这次覆盖并回退到角色档案 pin（而不是直接跳到父会话），
同时在派发结果中明确说明丢弃原因与实际回退目标。

#### 运行期降级链：`modelFallbacks:`

pin 只在**派发前**查表校验；provider 当场挂或配额耗尽发生在运行期，pin 拦不住。现状是 `pi` 会因为
`Error: fetch failed` 重试 3 次后放弃、**进程退出码仍是 0**，孩子最终以 `missing_report` 终态化——
本机 24h 内撞了两次。所以档案还可以写一个可选的 `modelFallbacks:`
列表（最多 2 条，与 `tools:` 一样支持块列表与内联两种写法）。三个角色当前都是：

```yaml
model: openai-codex/gpt-5.6-sol:high   # 这是 fixer 的 pin；explorer/librarian 是 opencode-go/glm-5.3-flash:max
modelFallbacks:
  - parent          # 符号：父会话当前模型，派发期解析成具体 provider/id
```

- **顺位总数硬上限 3**（`model:` 一条 + 最多 2 条 fallback）；`PI_SIGMA_MODEL_FALLBACKS=off|0|1|2` 只能**收紧**不能放宽。
- 派发期就把整条链解析完：每个显式条目过与 pin 同一套查表校验，`parent` 不查表（父会话正在用它），
  不可用的条目不占位但会在派发结果里**逐条明说被丢弃**；结果里会打印 `Model chain: tier 1/N; fallbacks: …`。
- **运行期只在很窄的条件下推进**：该 attempt **没有产出任何报告**、失败类别是 `missing_report|premature_exit|process_error`、
  失败文本里有以 `Error:` 开头的 provider 特征行（quota / auth / transport）。孩子的报告正文**永不参与判定**
  （它引用的任何 `429 quota exceeded` 都不会换模型）；长静默（stall）与丢 pane 也不算 provider 故障。
- 一次推进消耗的是**同一个** `MAX_ATTEMPTS=3` attempt 预算（换模型 ≠ 多给重试）；换过不再回头，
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
2. **根内的 symlink 会被判越界**：授权比较走 canonical（会跟随 symlink），所以 `node_modules/...`
   这类指向仓库外的 symlink 目录读不到。拒绝报文现在会直接给出 realpath 并提示用 `authorizedPaths`
   显式授权它——**不放宽默认判定是刻意选择**，放宽等于允许 symlink 把请求带出围栏。
3. **敏感文件与不可写区域优先于授权根**：孩子不得读写 `.env*`、private key、credentials/secrets、
   database/log、`.ssh` 等敏感路径；目录 `grep` 必须给 narrowing `glob`，`grep`/`find` 的 catch-all 或
   sensitive pattern 会被拒。任何 `.git` metadata 与 `~/miniconda3`（可由 `PI_SIGMA_WRITE_DENY_ROOTS`
   扩展）永久不可写，`authorizedPaths` 不能覆盖这些禁令。

### 并发与重试上限（`runtime/types.ts:2-4`）

- 同时最多 **3** 个活跃孩子，多余的排队（`task-manager.ts:1110`）
- 可重试类失败**自动**重派，最多 3 次尝试（`MAX_ATTEMPTS`）；手动 `resume` 不叠加自动重试（只跑一次）
- 手动 `resume`（revive）上限 3 次（`MAX_REVIVES`）

## 后端前提：只有 pane（herdr）

`subagent` 只在 herdr 环境里工作。**没有 herdr 就直接拒绝**（返回 `subagent dispatch requires a
herdr environment`），不会偷偷降级——headless rpc 后端已彻底删除，因为"看不见孩子在干什么"的
子代理没有价值。

## 孩子等真人的时候会发生什么

pi 里只有扩展自己的对话框（`ctx.ui.select/confirm/input/editor/custom`）会真的挂住等人——内置工具
越界一律返回错误、不弹框。所以本扩展的处理是：

1. **孩子自己**往 herdr 写一个等待标签（`runtime/child/blocked-bridge.ts`，随 pi 的
   `ui_prompt_start/end` 生灭）
2. 父侧**独立于 agent 状态机**读这个标签：Job Board 显示 `awaiting input`、孩子 tab 标题加 `⏸`、
   桌面通知**首次立即 + 每 5 分钟一次、上限 6 次**后静默（等待态一直留在板上）
3. 父侧有三种严格分开的权力：**取消权**结束任务；**打断权**只能对 `working` 回合发一次 ESC、不得进入
   `blocked` 权限框；**批准权仍只在真人**。要放行必须你本人进 tab 操作；程序化 prompt 在这种时刻会被
   herdr 拒（`agent prompt` → `agent_blocked`），只能由真人在 tab 中确认。

为什么不直接用 herdr 的 `blocked` 状态：实测释放它时 4 次有 3 次会插入一个 `done`。ESC 也属于
`send-keys` 家族。runner 不依赖调用者身份，而是识别 transcript 的两种结构化中断证据：generation 写
assistant `stopReason:"aborted"`；tool 写 `toolResult.details.status:"aborted"` + `aborted:true`。无论父侧工具
还是你在孩子 tab 里亲手按 ESC，随后 live pane 的 `done`/`idle` 都由 run 级中断证据挂起终局，直到孩子
收到新方向并产出中断后的真报告；pane 死亡与墙钟仍兜底。若无人驱动，父会话会收到
一次 report-only steer 提醒（任务仍 running），之后 stalled 仍照常提醒。完整实测记录见 TODO 的
「herdr 线上事实」一节，**改这块之前先读它**。

## 配置

### 行为调节（父侧，随时可改，改完 `/reload`）

| 环境变量 | 默认 | 作用 |
|---|---|---|
| `PI_SIGMA_CARD_LINES` | `1`（限 1-20） | 折叠结果卡默认仅显示 header + 1 条报告摘要；fullscreen 中可点击单卡展开/收起，`ctrl+o` 统一展开/收起全部卡，展开态始终给完整报告 |
| `PI_SIGMA_DONE_GRACE_MS` | `30000` | 一般 `done` 无报告的宽限期；`0` 仅让一般 `done` 退回当场 `missing_report`，不关闭结构化中断证据触发的挂起 |
| `PI_SIGMA_STALLED_MS` | `180000` | 非 fixer 角色多久无活动算 stalled（**只报不杀**；`subagent_interrupt` 是人/父显式发起的另一件事，stalled 路径自身绝不打断） |
| `PI_SIGMA_STALLED_MS_FIXER` | `300000` | fixer 单独的无活动阈值：它的合法静默含长 `run` 与多文件编辑空档，默认 5 分钟（实测 09e92d3a 静默 3m03s 仍健康完成） |
| `PI_SIGMA_STALLED_TICK_MS` | `5000` | stalled 巡检节拍 |
| `PI_SIGMA_STALLED_PUSH` | 开 | `=0` 完全关闭 stalled 推送（标记仍留在板上） |
| `PI_SIGMA_INTERRUPT_PUSH` | 开 | `=0` 关闭“孩子已被 ESC 中断但无人给下一步”的父侧 steer 提醒；不影响中断识别与终局挂起 |
| `PI_SIGMA_STALLED_PUSH_LIMIT` | `2` | 同一次 silence 最多推送几次 |
| `PI_SIGMA_PANE_LIVENESS_AFTER_MS` | `45000` | 静默多久后开始读子会话 pane footer 的 `↑/↓` token 计数作为补充活动证据。`0` = 关闭该探针。只认两次采样之间的**计数变化**，且刻意排除时钟与 spinner；实测 footer 的 usage 累计也可能直到整条消息结束才跳，所以它不能覆盖 thinking-only 长回合 |
| `PI_SIGMA_GENERATION_REFRESH_MS` | `15000` | 子进程内 `message_update` 生成心跳的最小发布间隔；实测 thinking-only 回合中 herdr 状态/计数器、转录 mtime、pane 正文和 footer usage 可同时静止 196s～462s，只有 provider delta 事件仍在动。只数事件次数，不读取正文；`tokens.sigma_gen` 带 TTL，孩子死亡后自行过期 |
| `PI_SIGMA_GENERATION_BRIDGE` | 开 | `=0` 完全关闭通过 herdr `tokens` 通道发布的子进程生成心跳；默认与 footer 活性探针并存，任一出现**采样间变化**都算活动 |
| `PI_SIGMA_TOOL_INFLIGHT` | 开 | 工具在飞期间也算活动（否则长而静默的命令会假报 stalled）。两条腿：孩子侧在同一个 `tokens` 心跳里发“工具在飞”心跳，父侧另有一条转录兜底（末条 assistant 以未配对 `toolCall` 结尾）。`=0` 同时关掉两条腿，退回旧行为 |
| `PI_SIGMA_TOOL_INFLIGHT_MAX_MS` | `900000` | 从本轮第一个工具起算的上界：到点后不再算活动，token 自然 TTL 过期 → 真挂死的工具仍能被报出来。两条腿共用这一个值 |

> herdr 的 `state_labels` 是固定词表，新键会被服务端拒收；任意键元数据（包括生成心跳）必须使用 `tokens`。
| `PI_SIGMA_TAB_TTL_MS` | `300000` | 孩子结束后其 tab 的保留时长 |
| `PI_SIGMA_REUSE_WINDOW_MINUTES` | `120` | 重复派发抑制窗口（同任务不静默重跑） |
| `PI_SIGMA_REUSE_MAX_PER_ROLE` | `2` | 窗口内同角色可保留的任务数 |
| `PI_SIGMA_BLOCKED_REPEAT_MS` | `300000` | 等待提醒的重复间隔 |
| `PI_SIGMA_BLOCKED_NOTIFY_LIMIT` | `6` | 单次等待的通知上限，过后只留在板上 |
| `PI_SIGMA_BLOCKED_LABEL_TTL_MS` | `120000` | 等待标签存活时长；因为 herdr 不吃显式清除，**它同时是陈旧 `⏸` 的上界** |
| `PI_SIGMA_BLOCKED_LABEL_REFRESH_MS` | `30000` | 对话框挂着时的续期间隔，必须远小于 TTL |
| `PI_SIGMA_BLOCKED_BRIDGE` | 开 | `=0` 关掉子侧等待上报（只影响标签与通知，不影响对话框本身） |

### 部署相关（一般不用碰）

| 环境变量 | 默认 | 作用 |
|---|---|---|
| `PI_SIGMA_PI_BIN` | `pi` | 孩子用哪个 pi 可执行文件 |
| `PI_SIGMA_PANE_LAUNCH` | `run` | `run` = 直接跑本轮 prompt；`start`/`agent` = 起会话后再投递（与父链接、`resume` 不兼容） |
| `PI_SIGMA_TMP_ROOT` | 未设（用系统 tmp） | 重定位整个 sigma 临时根（含 tab claim 台账）；也是测试隔离用的 seam |

`PI_SIGMA_CHILD` / `PI_SIGMA_ROLE` / `PI_SIGMA_TASK_ID` / `PI_SIGMA_WORKSPACE_ROOT` /
`PI_SIGMA_ALLOWED_*` / `PI_SIGMA_BLOCKED_READ_ROOTS` / `PI_SIGMA_SCRATCH_ROOT` 等是**父子之间的协议变量**，
由 `childEnv()` 注入；手设不会提高权限（守卫只认自己算出来的根）。其中
`PI_SIGMA_WORKSPACE_ROOT` 只参与上文那条一致性自检（只会多报一条告警，不会放宽任何判定）。

### librarian 的 web 出口信任（透明代理 / fake-IP）

librarian 的 `web_search` / `web_fetch` 在放行前会校验目标主机的**每一个**解析地址，默认拒绝 loopback、
RFC1918、CGNAT、link-local、ULA、云 metadata 和 `198.18.0.0/15`。这在 Clash/mihomo 一类**透明代理 + fake-IP**
网络里会误伤：DNS 返回的是代理伪造的地址，读起来就是私网地址，于是报
`web_fetch blocked <host>: <addr> is ...`——很容易被误读成"被沙箱拦了"（pi 本身没有内建 sandbox）。

两个开关都由**父侧**决定，并经 `childEnv()` 显式转发，子会话不能自行放宽：

| 环境变量 | 默认 | 作用 |
|---|---|---|
| `PI_SIGMA_EGRESS_TRUST` | 空 | 设 `proxy` 时信任 Clash/mihomo 的 fake-IP 默认段：IPv4 `198.18.0.0/15`、IPv6 `fdfe:dcba:9876::/48`（即 `fake-ip-range` / `fake-ip-range-v6` 的默认值）。其他值直接报错 |
| `PI_SIGMA_TRUSTED_EGRESS_CIDRS` | 空 | 逗号分隔的信任段，**IPv4 与 IPv6 都收**（裸 IP 等价 `/32`、`/128`；`::ffff:a.b.c.d` 按 IPv4 处理），与 `proxy` 叠加生效。任一条目非法即 fail-closed 并点名该条目 |

信任只作用于**解析出来的地址**：主机名级拦截（`localhost`、`*.localhost`、`metadata.*`）任何模式下都不放宽，
未列入信任的 RFC1918 / ULA / loopback 也照旧拒绝；默认姿态是"什么都不信"。被拦时报错会给出该地址属于哪类保留段，
以及能覆盖它的 CIDR 和 `PI_SIGMA_EGRESS_TRUST=proxy` 两条修复路径。

排障顺序：

1. 确认是不是 fake-IP：
   `node --input-type=module -e "import('node:dns/promises').then(async ({lookup}) => console.log(await lookup('<host>', {all: true, verbatim: true})))"`
2. 返回 `198.18.x.x` 或 `fdfe:dcba:9876::*` → 按报错里的提示补 CIDR，或直接 `export PI_SIGMA_EGRESS_TRUST=proxy`
3. **必须重启 pi**：`childEnv()` 读的是父进程环境，`/reload` 不会改变已运行进程的 env

安全边界：信任某个 CIDR 等于"该网段内的任何 DNS 答案都放行"，所以只填你自己代理的伪造段；
不要用 `0.0.0.0/0` 或 `::/0` 把整层 SSRF 防护关掉。

### librarian 的 web 搜索运营商链

`web_search` 的 canonical 顺序是 **Exa → Tavily → DuckDuckGo**。`PI_SIGMA_WEB_PROVIDER` 经 trim/lowercase 后决定主腿，
合法值为 `exa | tavily | duckduckgo`，空值默认 `exa`；其余运营商仍按 canonical 顺序顺延。例如选 `duckduckgo` 时顺序为
DuckDuckGo → Exa → Tavily。Exa 与 DuckDuckGo 恒可用；Tavily 仅在非空 `TAVILY_API_KEY` 存在时进入链。第一个非空结果胜出，
主腿失败或返回空集都不会禁用后续运营商。

| 环境变量 | 默认 | 作用 |
|---|---|---|
| `PI_SIGMA_WEB_PROVIDER` | `exa` | 选择主腿；合法值为 `exa`、`tavily`、`duckduckgo` |
| `EXA_API_KEY` | 空 | 有值时以 `Authorization: Bearer` 头发给 `mcp.exa.ai/mcp`（不放 URL 查询参数）；无值时 Exa 仍使用 keyless 共享端点 |
| `TAVILY_API_KEY` | 空 | 非空时启用 Tavily，并以 `Authorization: Bearer` 头发给 `api.tavily.com/search` |

- **只转发给 librarian**：`childEnv()` 仅在 `role === "librarian"` 时转发 `EXA_API_KEY`、`TAVILY_API_KEY` 与运营商选择；explorer/fixer 不会收到这三个键
- 失败按 `policy | dns | timeout | tls | http | network | auth | rate_limit` 分类；顺延成功时提示统一为
  `[Pi Sigma: <failed provider> failed (<category>); served by <provider>]`，`auth` / `rate_limit` 还会附对应凭据或额度建议，且不会泄露 key
- `web_fetch` **不走搜索运营商链**，继续使用原有直连 SSRF 守卫版 fetch
- 存放建议：`~/.config/zsh/secrets.zsh` + `chmod 600`；不要在交互式 shell 里直接 `export`，明文会留在 `.zsh_history`
- 改完要重启 pi：子会话环境取自父进程 `process.env`，`/reload` 不生效

## 部署形态（有意为之，别踩）

本仓库是一个 **pi package**（`package.json` 的 `pi.extensions` 声明入口为 `./runtime/main.ts`），
通过 `pi install .` 以**本地路径**登记进 user settings。pi 对 path source **直接引用磁盘目录、不复制、
不代装依赖、`pi update` 自动跳过**，因此：

- 改 `runtime/`（含入口）→ `/reload` 即生效，无需重跑安装
- **移动或重命名本仓库** → 重跑 `npm run install`（settings 里存的是相对 `~/.pi/agent` 的路径）
- `~/.pi/agent/extensions/` 下**不应**再有 `pi-sigma.ts` 或 `pi-sigma-runtime`：pi 按 canonical path
  去重，散文件副本与包入口是两个不同路径，会**双载并因工具名冲突报错**（实测过）。
  `npm run verify:install` 就是钉这一条
- 依赖自理：本扩展运行时只 import `node:*` 与 pi 自带的 `@earendil-works/*`，无第三方依赖

> 旧部署（runtime symlink + bootstrap copy）已于本次迁移退役：`scripts/link-runtime.sh`、
> `scripts/verify-runtime-link.sh`、`bootstrap/pi-sigma.ts` 均不再需要。

## 验证

不调模型（可随时跑）：

```bash
npm test                          # typecheck + 单测
npm run verify:install            # 安装态校验（packages 登记 + 入口存在 + 无旧残留）
```

调真模型、真开 pane（会花用量，逐条按需跑）：

```bash
npm run probe:pane                # pane runner 全量 20 项（就绪判定、投递、steer、取消、清扫）
npm run probe:stalled             # 10 项，arm=rescued：心跳+footer 开着，健康孩子不得被抬标
npm run probe:stalled:unrescued   # 同一段沉默，关掉那两个通道（=修复前的形态），必须抬标再自愈
npm run probe:stalled:ab          # 两个臂连着跑，这一对才是因果结论
npm run probe:blocked             # 23 项：等待标签 / 通知预算 / ⏸ / 谁能写标签
npm run probe:agent-state         # 孩子状态上报（herdr lamp）
npm run verify:pane:resume        # resume 续跑同一 transcript，恰好一次投递
npm run verify:pane:manager       # TaskManager 驱动 pane：duplicate guard、lamp、父子链接
```

## 代码仓库与备份

私有远端：[`Faith4ng/pi-sigma`](https://github.com/Faith4ng/pi-sigma)（GitHub，**private**；仓库与本地目录同名）。
每个里程碑 `git push origin --all && git push origin --tags`；更细的备份口径、远端/本地对照方法见
TODO.md §1.2，**未推送量的正确算法以那里为准**（对着各自远端的对应分支算，别拿 main 当基准）。

## 借鉴来源

编排骨架与交互模型的出处，均已落地并在代码注释中引用：

- [alvinunreal/oh-my-opencode-slim](https://github.com/alvinunreal/oh-my-opencode-slim)（omo-slim）
  — orchestrator / task-session-manager 的派发与会话管理思路，背景编排交互模型
- hazat/pi-extension、amos Blomqvist 的 pi-extension subagents — 子代理生命周期分层
  （activity / status / session / done）与 `agents/*.md` 角色档案形态
- tmux-pilot、libtmux 的自动化惯例 — pane 就绪的双条件判定与"永远带硬超时"
  （*Timing is a guess; a marker is a fact*，见 `runtime/pane-runner.ts`）
- herdr（本地 CLI）— pane / tab / agent 状态 / notify / 事件订阅，本项目的唯一后端
- pi 官方 extension API 的边界即约束 — session 生命周期、stale-ctx 语义、**没有内置 subagent**
  （P0 修复 `8787834` 即源于此）
