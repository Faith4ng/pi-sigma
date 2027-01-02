# 维护说明与安全边界

这里维护运行时不变式、已知风险及后续功能设计；实际执行清单见 TODO，本文不是新的执行授权。使用与验证命令以 [README](../README.md) 为入口，待办见 [TODO](../TODO.md)，历史验收与事故证据见 [历史归档](./HISTORY.md)。

拆分依据为提交 549c672 的 TODO.md。用户随后已将 bwrap 沙箱和 provider bridge 转为待执行，但尚未实现：fixer 仍无内核级沙箱，安全边界不能按未来设计宣称已加固。协议和 provider 实测只代表记录时的环境；实现变化时须重新核对。

<a id="design"></a>

## 1. 设计红线

`runtime/main.ts` 只组装模块。`runtime/sigma/` 不导入业务模块；模块提供 `/tasks` 的展示行和选中动作，不共享状态机。Reviewer 通过绑定票据进入 `subagent` 工具，只借用 `runReview` 队列接口，不进入普通角色列表。保留入口文件作为工具来源，不能把 Reviewer 的 `origin` 改成模块文件。

跨 `/reload` 的注册表键以原 `runtime/` 路径为准。`runtime/child/` 保留 Pi 子扩展与 SDK 启动入口，`runtime/builds/runner.ts` 兼容已加载的旧宿主；业务代码在 `runtime/modules/` 下。老进程按路径枚举子扩展并过滤不存在的文件，直接移除入口会漏载守卫。

进程内跨 `/reload` 状态统一由 `runtime/sigma/host-runtime.ts` 的共享框架管理：长期状态用 `hostState(key, create, isCompatible)`，一次性交接用 `reloadHandoff(key, isCompatible)`（`save` / `take` / `clear`）。同进程的其他 Pi 扩展通过 `globalThis[Symbol.for("pi-sigma:host")]` 复用同一套接口；不要另建符号命名空间，也不要把旧 API、Context 或监听器放进交接数据。

<a id="herdr-protocol"></a>

### 1.1. herdr 线上事实（别再试探）

1. `pane.report_agent` 的 **`message` 不在线上**（事件 schema 里没这个属性）→ 任何"靠状态上报带文本"的方案作废。
2. **等待说明走 `state_labels`，且只认属主**：孩子自己写有效，父进程代写会被接受但不生效；不要把此限制推广成 transcript 工具结果也不可读。
3. **退休靠 TTL，不靠 clear**：属主的清除写被接受但标签不消，直到 TTL 到期。所以等待标签的 TTL 同时是"陈旧 `⏸` 最长存活时间"，
   刷新间隔必须远小于它。
4. **刻意不驱动 herdr 的 `blocked` 状态机**：释放边 4 次里 3 次插入 `done`，会把"真人刚答完话"的孩子误判成 `missing_report`。
   等待状态是纯 metadata，灯用 tab 的 `⏸` 补，出口只有真人（`/live` → x 取消，没有"批准"这回事）。
5. **SIGSTOP 不是"只冻住信号"**：孩子会在 0.1s 内从 herdr 名册上消失（`child done`→`child unknown`，续 steer 报 `agent_not_found`）。
   阴性对照只能用双臂 A/B，不能用 SIGSTOP。
6. **单个回合的长度被 provider 输出上限封死** → 依赖"一个回合持续 N 秒"的 fixture，N 必须明显小于 ~20s。
7. **父侧 ESC 后的 herdr 状态取决于被打断的阶段**，不能假定单一值：generation 腿 `working → done`（`via=status`），
   silent `run` 腿 `working → working`（`via=aborted-record`）。所以中断判据看 transcript 的结构化证据，不看状态值。

<a id="invariants"></a>

### 1.2. 几条硬不变式（破了会静默丢报告 / 误杀别人的 tab）

- **子任务首条投递**　`pane run` 和 `agent start` 共用 `waitForPaneAgent`。把 `runtime/child/startup-ready.ts` 放在子进程扩展列表最后，由 TUI 的 `session_start` 追加 `pi-sigma:child-ready`。父进程同时核对目标文件、会话、任务、尝试和每次启动重新生成的 `launchId`，并要求连续两次匹配的空闲状态。续跑保留旧回执，只读回看不写回执。启动超时不得继续投递，发送后独立检查新增用户消息，同一次尝试不补发。
- **会话列表**　按原生会话文件展示尝试，并用当前目录的任务台账核对身份。跨父会话仅展示已结束的尝试，不把其他父会话的任务交给当前监督器。旧失败行应打开原文件，不能跳转到活跃重试，删除旧行也不能取消重试或移除仍有对应文件的报告。
- **等待态绝不能终局化一个活孩子**：一般 `done` 有宽限（`PI_SIGMA_DONE_GRACE_MS`，默认 30s），`idle` 无宽限；
  但 transcript 一旦出现结构化中断证据（assistant `stopReason:"aborted"`，或 tool 的 `toolResult.details.status:"aborted"`
  + `aborted:true`），run 级中断证据会同时挂起 live pane 的 `idle|done`，直到打断之后出现真报告；墙钟仍兜底。
  中断后 pane 消失且没有新报告必须记为 `cancelled`，不能走 `premature_exit` 自动 sibling 重试；父侧已确认的 ESC 状态沿也适用。
- **模型侧不存在任何阻塞路径**：`subagent` 没有 `wait`，`subagent_status` 的收割叫 `collect`（旧名 `waitFor` 作惰性别名）且**纯读不 await**；
  模型工具返回路径不等待孩子终局；`pushTerminalResult` 的等待脱离该路径，内部 `awaitTerminal` 仍供后台 push 和显式编排使用。
  理由不是体验而是安全：父轮是对人唯一的通道，工具在飞时一个字也发不出来，而过去解冻的唯一手段 ESC 会直接 `cancel` 孩子、丢掉它已做完的活。
  `TaskManager.submit()`、阻塞 `collect()` 与 `CollectResult` 已退役；测试便利包装在 `test/manager-submit.ts`，不是生产 API。
  保留 `spawn`、`awaitTerminal` 与同步 `harvest`；`test/subagent/no-blocking-dispatch.test.ts` 约束模型侧不可达阻塞等待。
  为何不能只删 schema：**pi 不校验工具入参**（`dist/core/tools/tool-definition-wrapper.js` 把 `params` 直通 `execute`，无 `Value.Check`/ajv），
  删 schema 只是不再广告；硬约束来自"没有代码读它" + 类型里没它（`execute` 的 `params: Static<TParams>`，读了就编译失败）。
  旧名走 `removedFlag()`/`legacyWaitFor()` 惰性接受并在结果里说明，**不要 return failed**（拒绝烧一轮还诱发重试）。
- **stalled 只报不杀**：抬标 + 通知父会话，绝不 abort、不改 status、不删 follow-up（人/父发起的 `subagent_interrupt` 是另一件事）。
  中断/取消通知不能触发模型回合；已中断孩子的 stalled 通知也不能自动续跑它。父会话 abort 后，所有后台推送只显示、不唤醒，直到新的用户回合。
- **报告交付按父会话、task 和 resume 轮次去重**：`/reload` 与冷恢复在挂接推送前，从父会话已落地的 `sigma_result.details`
  恢复 `taskId + reviveCount`；读取全部 entries，压缩或切换分支不重放，异属主卡片不算本会话凭据。`sendMessage()` 返回不代表落盘，
  仅发出但未落地的报告冷恢复仍须补发；自动交付不清台账、不改 `reconciled`。手动读取只通过 manager 的当前轮次 reconciliation 抑制推送，不能吞掉将来的 resume。
- **监督不得全目录读正文**：子 transcript 路径缓存、正文异步增量读取；定位只读有界 header、优先 ID 文件名，缓存命中不重复解析历史正文。
- **工具在飞算活动，但有上界**：孩子侧把 `tool_execution_start/end` 计入同一个 `tokens.sigma_gen`（三段式 `epoch:count:tK`，只有 `tK` 动时归 tool 相），
  父侧 `TOOL_PHASE` 只当活动、不覆盖持久 phase；另一条腿是父侧转录兜底（末条 assistant 以未配对 `toolCall` 结尾，与 `lastSettledReport` 共用同一纯函数），
  它是“状态不是运动”的 fallback。两条腿的上界都是 `PI_SIGMA_TOOL_INFLIGHT_MAX_MS`（默认 900s），总闸 `PI_SIGMA_TOOL_INFLIGHT=0`；
  方向始终是 **缺证据 = 抬标**（孩子死 → token 过期 → 照旧报）。
- **模型降级链（已实现）的"不做"清单**：不并行赛马、不按成本/延迟路由、不做跨任务记忆；报告非空不换；
  `wall_timeout`/取消/权限拒绝/档案损坏不换；revive 不推进；**不给孩子任何"我的顺位"信息**；不新增失败类别。
- **自动重试交接**：新 sibling 不恢复 transcript，但会收到上一 attempt 的有限事实与副作用未知提示；原 Task 和权限不变。
  失败不等于零修改；不自动回滚、不假定文件归属、不把前次报告当指令或验证结论，首次派发与手动续跑不加此块。
- **交付/验证只接收结构化自报**：可选 `self_report` 的两个枚举不改变 `TaskStatus` 或最终正文格式。
  只读取当前报告对应的新鲜工具配对；无声明/非法/过期为 unknown，绝不从正文、stdout 或 exitCode 猜测；自报 passed 不等于独立验证。
- **角色单源**：`runtime/agents/*.md` 人工维护 `tools`/正文（以及 `modelFallbacks`），`node scripts/generate-role-fallbacks.ts` 生成 fallback；`KNOWN_CHILD_TOOLS` 仍是独立代码白名单。**角色的 model/thinking 默认不在档案里**，唯一持久源是 `settings.roles`（`~/.pi/agent/pi-sigma.json`）；档案里的 `model:` 行已退役，仅保留兼容语法解析，不参与模型选择。
  旧 `model:` pin 只做**一次性逐轴迁移**（用户已有值优先，标记 `roleDefaultsVersion=1`），清除后不会旧值复活；
  文件级损坏或未知版本不自动覆盖；合法旧文档的非法模型轴告警后按旧默认补入。迁移写失败须告警，不声称已保存。
- **兼容与审计保留**：旧参数/旧台账迁移、task 与 attempt 报告副本继续保留；本轮不设置淘汰期，不删文件。
- **续跑池只推荐**：容量/窗口不限制显式 resume，原权限、保留会话及 revive 预算仍生效；follow-up 的 `ackedAt` 只表示 transcript 可见，不表示模型已处理。
- **模型优先级（每轴独立）**：显式 `model` 参数 > 当前父会话临时值 > 持久默认 `settings.roles` >
  父会话模型 / 模型默认值。**没有档案 pin 这一层**。仅新任务受此影响：不改已建任务的 retry/在跑的孩子；
  `resume` 沿用原任务模型，除非显式 `model`。某层模型没过 spawn 前校验就大声丢弃并逐层回落；坏配置 =
  "该层无值" + 一条加载告警。临时值属本父会话（reload/同 session resume 保留，新建/fork 不继承），
  首条 user/assistant 消息前仅在内存、随首条消息 flush。
- **tab 台账规则**：`mine`/`owned-live` 永不 prune；存在性只看全局 `tab list`（带 `--workspace` 的会把"本工作区没有"
  误当"herdr 没有"，从而删掉别人工作区活 tab 的登记）；抛错或空清单都算"未知"→ 一个 claim 都不删；
  teardown 只 closeTab 不 `/quit`（别截断 pi 的优雅退出）；**不注册任何进程信号 handler**；close 报 not-found 视为成功。
- **路径边界**：孩子路径任一 segment（大小写不敏感）拒绝 `.env*`/`*.pem`/`*.key`/`credentials*`/`secrets*`/
  `*.sqlite*`/`*.db`/`*.log`/`id_*`/`.ssh`；private-key 只 sniff 前 256 字节且必须首行命中（否则报告里的 prose marker 会被误杀）；
  `.git` 永久不可写；`~/miniconda3` 与 `PI_SIGMA_WRITE_DENY_ROOTS` 永久只读；显式授权不能覆盖禁令；
  目录 `grep` 必须给 narrowing `glob`（防 `rg --hidden` 遍历敏感文件，代价是 unglobbed 递归 grep 不再可用）；
  symlink 出根不放宽（canonical 判定），但拒绝报文会给 realpath 并提示用 `authorizedPaths` 授权。细则见 [README 文件边界](../README.md#文件边界的硬规则踩过再来读)。

<a id="lessons"></a>

### 1.3. 五条已付费的教训

1. herdr 的线上事实见 §1.1——尤其"`message` 不在线上"与"`blocked` 释放沿会产生 `done`"。
2. "渲染出来的卡片文本"和"模型正文里引用卡片文本"不是一回事，grep 的首个命中不是证据。
3. 协议字段是否存在要看实测，**不能因为 runtime 读了它就假定有生产者**。
4. 肉验不能全代理给 grep：静态读过字段也可能被文档错述带偏（tab 标签"前 4 位 vs 前 8 位"就是这么错的）。
5. **一个参数该不该存在，看谁能按它、账单寄给谁**：`wait` 只有模型能按，冻结的代价却全落在人身上，而模型有系统性偏向
   （实测 26 次派发里 12 次选 wait，且专挑没传 `timeoutSeconds` 的开放式任务）。这类旋钮不能靠文案劝，只能删；
   删完还要查**同一堵墙上的第二扇门**（当时是 `waitFor`，而它还在 promptGuidelines 里被主动推荐），否则只是把门搬到隔壁。

### 1.4. 构建任务边界

- 构建台账（`runtime/modules/job/`）独立于 `TaskManager` 的子代理名额、报告、续跑和重试。`/tasks` 合并展示，各自按原 Pi 会话归属；重新打开会话只恢复查看，不重新提交命令。
- 同进程 `/reload` 用 `subscriptions.ts` 一次性交接订阅数据，不传递旧 Pi API、Context 或监听器。仅同一会话 ID 和会话文件可接管；按原任务 ID 重新监听后立即读取结果，不扫描历史台账。已通知但尚未回唤的结果只恢复待投递队列，已向 Pi 提交的回唤不重放。
- Herdr 只展示运行。每次构建由专属 tmux server 内的 runner 执行，Pi 退出只撤掉观察者。取消、时限和落盘均由 runner 处理；Herdr 投递应答、tmux 或终端退出、单条输出都不是命令成功的凭据。
- 只有在日志与结构化结果已保存、原 Herdr server／创建回执／实际 tmux client 均可核对、tab 明确未聚焦时才自动关。构建允许显式保留。不按标签名扫描回收 tab；没有日志或结果证据时保留现场。
- 构建与长任务共用 `runtime/modules/job/runner.ts`，按清单里的 `kind` 分开：构建状态在 `builds/<id>/`、`build: …` tab、1 秒强停宽限；长任务在 `jobs/<id>/`、`job: …` tab、30 秒强停宽限。旧清单无 `kind` 时按构建处理，不迁移历史目录。
- 新 job 启动时把 `panes.finishedPaneTtlMs` 快照写入清单；计时器由独立 runner 在结果落盘后负责。只有真实 `quit` 才提前回收当前 Pi 进程启动的已完成视图；正常等待期间只通知 runner，TTL 已尝试但保留的确切视图才由 Pi 按相同判据复查。不清理旧 job，不关闭运行中的视图，不删除日志。
- 单测用 `test/job/*.test.ts`，真实执行与标签页重连用 `scripts/probe-builds.ts`（独立 Pi、专属临时台账和 tmux，不调用模型）。不把构建/长任务工具注册到孩子里，也不借它拦截或放宽普通命令授权。

### 1.5. 平台和公共代码

- 支持 Windows 11 和原生 Linux。验收顺序、平台差异及结果记录见 [Linux 物理机交接](./LINUX-HANDOFF.md)。只在新建或续跑时检查所需后端，缺少 Herdr 不应导致会话索引或本地报告打不开。
- `runtime/sigma` 提供文件替换、进程身份读取、命令参数处理、Herdr 协议和会话数据解析。公共层不导入业务模块，授权、独占预留、状态机和清理策略仍归各调用方。新进程必须能独立加载所需文件。
- 读不到进程身份时不向记录中的 PID 发信号。Windows 的 Fixer 只终止自己直接启动且仍存活的进程，禁止用负 PID 模拟 Linux 进程组。PowerShell 只负责启动子代理，不扩展 pi-gate 的命令解析范围。
- Job 首次升级时按类型消费一次旧订阅，优先使用新槽。结果监听使用 `job/timing.ts`，给终止宽限、管道排空和结果写入留时间，不更改执行截止时间。子任务的模型、尝试次数、耗时和自报数据从 `subagent/task-facts.ts` 读取。
- Job 与 Build 的界面通知允许失败。写入待继续队列前必须再次核对会话和任务代次。同一会话、同一分支的普通新消息（含排队的 `steer` / `followUp`）不改变代次，也不撤销有效结果的回唤资格。会话过期、父回合中止或切换分支后，旧结果不得唤醒父会话；`continueAfter: false` 只通知。
- `TaskManager.isSettled` 统一判断任务已终结且执行器已退出。取消说明可能先于最终报告落盘，收尾期间不能把该轮标记为已读。恢复临时目录清理时沿用原到期时间，交出所有权和续跑均撤销旧定时器。
- 心跳、等待标签和停滞检查共用 `positiveMilliseconds`。保留整毫秒，取整后不足 1 或超过 2,147,483,647 时使用默认值。等待标签有效期至少为 2 毫秒，若刷新间隔达到或超过有效期，改为半个有效期。
- 子会话界面只从父会话的 `/open-tui` 命令元数据和用户级 `pi-open-tui` 包声明解析。保持 `--no-extensions`、角色工具限制和只读快照隔离。不要扫描工作区猜测入口，也不要把本机路径保存进任务记录。

<a id="risks"></a>

## 2. 已知风险与取舍

本节不是已完成加固清单，也不因单测通过而消失；是否改变边界必须单独决定。

<a id="fixer-security"></a>

### 2.1. fixer 执行权限：尚无内核级隔离

1. **fixer 的 `run` = 本用户的全部权限**：`node <自造脚本>` 以完整 OS 用户权限运行，删写根外的路径、读 `auth.json`/`.ssh` 都不受 read/write roots 约束（`npm`/`git`/`herdr` 走 argv 白名单，其中 `npm` 已注入 `--ignore-scripts` 关掉 `pre*`/`post*` 生命周期钩子——hook 串由 shell 解释，这是 2026-09 收紧的一处）。
2. **`run` 只挡 `~`/HOME 形态的读取**，挡不住绝对路径指向真实 home（`cat /home/oyxl/.pi/agent/auth.json` 仍可读）——同样等 §3.1。
3. **fixer 不得只吃不可信文本执行任务**：外部 issue/PR/网页正文不能作为任务的唯一输入；要碰就先拆成"先审后改"，或等沙箱。
   理由就是第 1 条：它的执行面等于我的执行面。

[内置 pi-gate](../README.md#内置-pi-gate-误操作防护) 只防误操作，不提供 OS 隔离。维护时保留以下边界：

- `registerSigma()` 在子进程提前返回之后注册父端 `tool_call`，不依赖 `session_start` 或 UI。只检查模型 `bash` 和两种任务的 `start`，不接管 `user_bash`、`status` 或内部取消。
- 子进程仍以 `--no-extensions` 启动。Fixer 在 `fixer-exec` 入口把 `run` 和守卫一起注册；不要按旧目录是否存在来添加 `-e`，否则保留的回退文件也会被加载。角色工具表和执行白名单仍独立生效。
- `run` 先校验并规范化 argv。npm 保留 `--ignore-scripts`，且始终从包内定位 `runtime/modules/gate/npm-script-shell.sh`，保留 Git 可执行位。不能从任务目录或旧环境变量选取包装脚本。无法启动守卫或解析受支持的 shell 时必须拒绝，不能重试为普通 npm。
- npm 选择脚本、处理参数后才检查实际 shell 文本。扫描器不执行命令，也不追踪 Node 程序或动态生成的命令；不要将检查通过视为授权。

<a id="tab-claims"></a>

### 2.2. tab claim 围栏的四个残余窗口（故意留下，别"顺手修"）

1. spawn 与 claim 之间：claim 在 tab 创建之后才落盘，此期间 tab 是 `unclaimed` → 可被关（此刻孩子还没起，危害有限）。
2. 台账在系统临时目录中，同用户的其他进程也可能修改。**围栏是防误杀的礼仪，不是访问控制。**
3. `openSessionTab` 的 `|| process.cwd()` 兜底不在同源化路径上（view-only、无写面）。
4. 全局 tab 清单"非空但不完整"时，可能误判个别 tab 已消失而删掉它的 stale/expired 登记。
   这是取舍不是遗漏：`mine`/`owned-live` 永不删（动不到活父进程的围栏），真消失的 tab 也不再需要登记；
   根治要给 claim 加 workspace 字段，**已判定不做**。

<a id="backups"></a>

### 2.3. 备份与恢复的单点风险

残余风险：只有一个 owner、无 fork、无第二份；加固办法是推第二个 host（maxwell 需开机）或开 Actions artifact。

这是原交接记录的风险判断，本次未检查第二 host、远端权限或新备份。当前提交与同步状态应按 [备份说明](../README.md#代码仓库与备份) 现查；正常推送 main 不等于建立异地第二份备份。

<a id="deferred"></a>

## 3. 待执行功能与明确不做

<a id="sandbox"></a>

### 3.1. bwrap 沙箱——待执行

- 原暂缓决定以主要处理本仓库/自有代码为前提；这不保证脚本安全，风险见 §2.1。固定成本大（wrap spawn + 证明本仓库 `bash scripts/test.sh`
  在沙箱内仍跑通 + fail-closed 拒绝路径 + 7 个探针），长期税是每次验证都从 namespace 过，多一类"工具坏了"式的沉默故障
  （重定向 HOME 已经让 herdr 默认 socket 落空过一次）。
- **原暂缓计划的重评触发条件（历史背景，不再是列入待执行的前置条件）**：① 出现"让 fixer 改/验第三方仓库"的常规任务；② fixer 任务必须以外部 issue/PR/网页文本为主输入；
  ③ 任何一次真实越界（脚本写到 workspace 外、意外删除、报告带出敏感内容）。
- 要挡的（现状已核实）：绝对路径读真实 home（`auth.json`、`.ssh/id_*`、gh hosts）、网络外传、脚本写 workspace 之外、
  读取其它项目和挂载卷。Linux 现有保护包括环境变量白名单、进程组和 `/proc` 启动时间核验、禁止嵌套委派。
- **已确定的新边界（取代下方旧的"降级/自动收集"设想，实施时按此执行）**：
  - 底层用 `bwrap`，安全处理借鉴 Codex 的做法，外面套一层薄适配；范围**仅 fixer 的 `run`、仅原生 Linux**。
  - **fail-closed**：bwrap 不可用或初始化失败一律拒绝执行，**绝不自动裸跑**（取代旧的 `sandbox=unavailable` 降级设想）。
  - 第一版**始终断网，没有 net-on 开关、没有域名代理**。
  - 只放行一份**系统依赖最小固定清单**；仓外依赖只读，且必须**已有显式授权**；**symlink 不自动扩权**
    （取代旧的"自动收集并绑定所有依赖目标"）。
  - workspace 可写，但敏感文件 / `.git` 等禁写子路径仍需保护；隐藏真实 HOME、其他项目与未授权的挂载卷；**不把 whole bind 当成完整隔离**。
  - 保留 argv、stdout、退出码、超时/取消语义。
  - bwrap 放最外层，策略层保持纯函数。
- 实施前需要在目标 Linux 主机复核 `bwrap`、非特权用户命名空间、网络和目录隔离能力。历史探针不能代替当前验收，也不据此自动安装依赖。
  历史安装中的 `node_modules/@earendil-works/*` 曾指向 `~/.npm-global`（当前安装态未验证）——按新边界，symlink 不自动扩权：
  这些仓外目标只有在**已有显式授权**时才只读 bind；否则沙箱内会因缺依赖而 fail-closed 拒绝，不能靠自动 realpath 收集绕过。
- 落点与验收：`runtime/modules/subagent/child/fixer-exec.ts`（探测 bwrap、组装 bind 列表、包装 spawn、结果头标注）+ `path-policy.ts`
  新增"显式授权目标收集"纯函数（**不跟随 symlink 自动扩权**）+ 新的 `test/subagent/fixer-sandbox.test.ts` 探针（凭证不外泄 / HOME 掩蔽得 ENOENT /
  始终断网 / workspace rw 而外部只读 / **仅在依赖已有显式授权时**本仓库 `bash scripts/test.sh` 在沙箱内跑通 / 超时后 namespace 无存活进程 /
  bwrap 不可用或初始化失败一律拒绝（fail-closed，无降级））。
  不做 seccomp、cgroup 限额、非 Linux 原生沙箱。待实测：`idle-run` 的 `setsid` 与 `--unshare-pid` 的包装顺序。
  实施时先复核兼容性；若需安装依赖或其他外部变更，另行取得相应授权。本次状态调整未执行安装、探测或实现。
- 沙箱会**放大"默认路径发现"类故障**：靠 `$HOME` 或默认 socket 找东西的 CLI 会静默失效，这类路径必须显式传入或 bind 回沙箱，
  否则 fixer 的验证会以"工具坏了"的形式骗过报告。

<a id="provider-bridge"></a>

### 3.2. provider bridge (a) ——待执行（先核实迁移限制）

先核实目标 provider 是否确实"必须以扩展注册才能工作"（例如带函数的 `registerNativeProvider`），以及为何无法迁入 Pi config，再确定可实现的桥接方案。
约束仍是"形状可过边界、**凭据不可**"。原暂缓理由：孩子共享真实 HOME，而扩展 provider 的凭据通常内联在扩展里，只桥形状可能无用。
因此实施前必须说明如何在不跨边界传递凭据的前提下工作，不能以“已列入待执行”为由放宽凭据约束。迁入 Pi config 仍是需先核实的替代方案；死管线已删、只剩守卫，**不得新增第二条写 `state_labels` 的通道**。

<a id="non-goals"></a>

### 3.3. 明确不做的两项运行时限制（不是待修 BUG）

① `subagent.timeoutSeconds` 改 required——不做的理由：缺省 1800s 本身就是护栏，"必须显式传"更适合写进任务书；
② 强制长命令走 `idle-run`——同理，靠任务书 + 探针 fixture 纪律，而不是 runtime 嗅探命令串。真要收紧先写设计。

<a id="work-rules"></a>

## 4. 维护与验证约定

- 修改前先阅读本文件的运行时不变式与权限边界；不因文档列出命令就自动执行探针。部署与 reload 操作见 [README](../README.md#部署形态有意为之别踩)。
- 只有用户明确要求时才运行全量测试或真实验收；具体入口见 [README](../README.md#验证)。超过 5 分钟的构建/编译交给用户，给出确切命令与验收标准；已授权的秒级到几分钟验收自行完成。
- 命令被 timeout 终止后，不得通过 setsid、nohup 或后台轮询绕过期限。
- 派子代理新任务必须显式给 workspaceRoot；resume 沿用原工作区和权限，不靠重复传参改授权。timeoutSeconds 可缺省，默认 1800s；模型侧只有非阻塞派发/收割，见 §1.2。
- 本地不执行 rm；/home/oyxl/miniconda3 只读；获取网页使用获准的浏览工具，不以 curl 绕过工具约束。
- 这些工作约定不是 fixer run 的 OS 沙箱；其脚本仍有当前用户权限，见 §2.1。
- 新测试必须拥有并回收自己的临时目录、claim 与精确创建的表面；不删除历史 evidence 或按名称前缀清理未知 pane。

<a id="probe-fixtures"></a>

### 4.1. 探针夹具的已知陷阱

- **探针踩过的两个坑**：① fixture 必须把父代理意图写进 brief——裸"数到 1200"会被孩子当成"纯输出、不属只读检查角色"而拒绝，
  预算内不会出现长静默，于是 4 条断言假失败；② 预算带必须**明显小于 ~20s**，因为单个回合被 provider 输出上限封死
  （实测 4200 数 = 22.8KB / 21s，把目标提到 20000 反而 11s 就收）。

上述输出预算来自特定 provider 的历史样本，不是所有 provider 的通用上限。历史工具扩展的超时、路径与工具名见[历史环境记录](./HISTORY.md#legacy-environment)，不作为当前执行器能力的保证。
