# TODO

唯一活文档（设计与审计文档已删，取原文见 §6）。三条规矩：
**以代码现实为唯一事实来源** · **修好一条就删一条**（不留划线尸体） · **写下的数字都会过期，能现算就现算**。

## 1. 交接（干活前 5 分钟）

### 1.1 仓库与部署
- `/home/oyxl/Projects/pi-sigma`，分支 `main`（上游 `origin/main`；另有旧的 `archive/phase-one`）。
- 以 **path source 包**装在 `~/.pi/agent/settings.json` → `packages: ["../../Projects/pi-sigma"]`，入口 `runtime/main.ts`。
  pi 不复制代码，所以**改 `runtime/` 立刻就是"新孩子"的代码，而已加载的父会话还是旧模块**。
- 因此：**父侧改动必须 `/reload` 才对新派发的孩子生效**（子侧每次 spawn 重新加载，改完即生效）。
  混态下新孩子会拿旧 header——无害（守卫与工具读同一个基准），只是 `workspaceRoot` 不发力。
- 同源的坑：仓库改名/搬迁后，已加载的父会话仍从旧目录读 `runtime/agents/<role>.md`，读不到就没有 `model:` pin，
  孩子**静默**跑父模型（告警只在派发结果里）。搬迁之后先 reload，别信"跑起来没报错"。

### 1.2 数字一律现算
- 未推送量：`git rev-list --count origin/main..HEAD`——不要拿 `origin/main..HEAD` 当"未备份"（那是"分支领先主干"）。
- tag 计数：`git ls-remote --tags`（annotated tag 每个出两行，数出来翻倍属正常）。
- 备份 = 推私有远端：每个里程碑 `git push origin --all && git push origin --tags`
  （`origin = github.com/Faith4ng/pi-sigma`，private）；`~/backups/*.bundle` 只是同盘双保险，不算离盘。
  残余风险：只有一个 owner、无 fork、无第二份；加固办法是推第二个 host（maxwell 需开机）或开 Actions artifact。

### 1.3 闸门命令（跑它们，别信本文任何数字）
- 常规：`npm test`（typecheck + 全部单测）· `npm run verify:test-temp-clean`（真实 `/tmp` 台账零泄漏）·
  `npm run verify:install`（path source 包登记无重复加载）。
- 碰 pane/herdr：`npm run probe:pane`（含"保留期回收"与"孤儿 tab 清扫"两项）。
- 碰等待/中断：`npm run probe:blocked`（herdr 会抢跑 `done` 而任务仍存活——这正是 `PI_SIGMA_DONE_GRACE_MS` 存在的理由）、
  `npm run probe:interrupt`。
- 碰 stalled：`npm run probe:stalled:ab`（双臂 A/B：`rescued` 不被抬标、`unrescued` 必须抬标；单臂只是正向）。
- **探针踩过的两个坑**：① fixture 必须把父代理意图写进 brief——裸"数到 1200"会被孩子当成"纯输出、不属只读检查角色"而拒绝，
  预算内不会出现长静默，于是 4 条断言假失败；② 预算带必须**明显小于 ~20s**，因为单个回合被 provider 输出上限封死
  （实测 4200 数 = 22.8KB / 21s，把目标提到 20000 反而 11s 就收）。

### 1.4 开工三步
1. `/reload`。
2. 派一个极小 explorer，肉眼确认结果卡（折叠 = 头 + 5 行；tab 标签取 taskId **前 4 位**）。
3. 改码先 `npm test`，再按 §1.3 选探针。

## 2. 未修的 BUG

### 2.1 V14：stall marker 用例曾偶发失败（46ms 就返回）
- 未复现（11 次孤立 + 3 次满载 16 空转进程，共 14 次额外暴露全绿）；两个竞态假设已静态排除。
- **故意不改测试**：该用例的意义就是"生产里没人 poll、interval 自己触发"，换成注入时钟会取消对真实定时器的覆盖。
- 下次再出现：先把 `✖` 块连同 `AssertionError` / `actual` / `expected` / `at` 完整留存再动手，不要第三次"听说它抖"。

### 2.2 未验证（环境依赖，遇到再验，不主动排期）
1. V4b：herdr socket 断线重连与事件丢失窗口（只测过 150s 健康窗口）。
2. V11：报告长到接近 TUI 极限时 jsonl 是否仍完整。
3. V12：子侧等待桥只测过 `confirm`；`select/input/editor/custom` 同源但未验，且上游 `custom()` 固定不带 title
   （`dist/core/extensions/runner.js`）→ 永远只能归 `sigma:prompt`。

### 2.3 已知边界（不是待修，但也别当成"已加固"）
1. **fixer 的 `run` = 本用户的全部权限**：`node <自造脚本>` 以完整 OS 用户权限运行，删写根外的路径、读 `auth.json`/`.ssh` 都不受 read/write roots 约束（`npm`/`git`/`herdr` 走 argv 白名单，其中 `npm` 已注入 `--ignore-scripts` 关掉 `pre*`/`post*` 生命周期钩子——hook 串由 shell 解释，这是 2026-09 收紧的一处）。
2. **`run` 只挡 `~`/HOME 形态的读取**，挡不住绝对路径指向真实 home（`cat /home/oyxl/.pi/agent/auth.json` 仍可读）——同样等 §3.1。
3. **fixer 不得只吃不可信文本执行任务**：外部 issue/PR/网页正文不能作为任务的唯一输入；要碰就先拆成"先审后改"，或等沙箱。
   理由就是第 1 条：它的执行面等于我的执行面。

### 2.4 tab claim 围栏的四个残余窗口（故意留下，别"顺手修"）
1. spawn 与 claim 之间：claim 在 tab 创建之后才落盘，此期间 tab 是 `unclaimed` → 可被关（此刻孩子还没起，危害有限）。
2. 台账落在共享可写的 `/tmp`：同用户任何进程都能改。**围栏是防误杀的礼仪，不是访问控制。**
3. `openSessionTab` 的 `|| process.cwd()` 兜底不在同源化路径上（view-only、无写面）。
4. 全局 tab 清单"非空但不完整"时，可能误判个别 tab 已消失而删掉它的 stale/expired 登记。
   这是取舍不是遗漏：`mine`/`owned-live` 永不删（动不到活父进程的围栏），真消失的 tab 也不再需要登记；
   根治要给 claim 加 workspace 字段，**已判定不做**。

### 2.5 待确认：探针期间三次 pane 消失
2026-09-13 跑静默工具探针时，三个 attempt 全部以 `pane disappeared while the child was running`（`premature_exit`）收尾，
生命周期异常规律（≈5m20s）；attempt 1 还留下一条 22:02:44 的 ESC 中断证据，而那条不是我发的。
若是真人手动关的/按了 ESC，这条直接删；若不是，说明有东西在关**活孩子**的 pane（嫌疑：跨进程 claim 清扫把 `owned-live`
误判，或别的 pi 会话 sweep 越界），要用 `probe:pane` 的“别人家活 tab”分区复现后再单开一条。

## 3. 未做的 Feature

### 3.1 bwrap 沙箱（fixer `run` 的内核级边界；1–2 天）——暂缓
- 现在不做的理由：fixer 目前只跑本仓库/自有代码，触发路径不存在；固定成本大（wrap spawn + 证明本仓库 `npm test`
  在沙箱内仍跑通 + fail-closed 拒绝路径 + 7 个探针），长期税是每次验证都从 namespace 过，多一类"工具坏了"式的沉默故障
  （重定向 HOME 已经让 herdr 默认 socket 落空过一次）。
- **任一条件成立就开工**：① 出现"让 fixer 改/验第三方仓库"的常规任务；② fixer 任务必须以外部 issue/PR/网页文本为主输入；
  ③ 任何一次真实越界（脚本写到 workspace 外、意外删除、报告带出敏感内容）。
- 要挡的（现状已核实）：绝对路径读真实 home（`auth.json`、`.ssh/id_*`、gh hosts）、网络外传、脚本写 workspace 之外、
  读其它项目与 `/mnt/c`。已闭环：凭证 env（allowlist）、孤儿进程（进程组 + `/proc` starttime 校验）、嵌套委派。
- **已确定的新边界（取代下方旧的"降级/自动收集"设想，实施时按此执行）**：
  - 底层用 `bwrap`，安全处理借鉴 Codex 的做法，外面套一层薄适配；范围**仅 fixer 的 `run`、仅 Linux/WSL2**。
  - **fail-closed**：bwrap 不可用或初始化失败一律拒绝执行，**绝不自动裸跑**（取代旧的 `sandbox=unavailable` 降级设想）。
  - 第一版**始终断网，没有 net-on 开关、没有域名代理**。
  - 只放行一份**系统依赖最小固定清单**；仓外依赖只读，且必须**已有显式授权**；**symlink 不自动扩权**
    （取代旧的"自动收集并绑定所有依赖目标"）。
  - workspace 可写，但敏感文件 / 禁写子路径仍需保护；**不把 whole bind 当成完整隔离**。
  - 保留 argv、stdout、退出码、超时/取消语义。
  - bwrap 放最外层，策略层保持纯函数。
- 历史记录（**非本轮验证**）：本机 `/usr/bin/bwrap` 在、unprivileged userns 可用，`--unshare-net`/`--clearenv`/`--ro-bind` 曾实测工作（WSL2）；
  node/npm 在 `/usr` 下；不 bind `/home` 时真实 home 在沙箱内不存在。以上只是**历史事实记录**，具体兼容性待用户要求验收时再验，**不主动探测、不安装**。
  **本仓库 `node_modules/@earendil-works/*` 是指向 `~/.npm-global` 的符号链接**——按新边界，symlink 不自动扩权：
  这些仓外目标只有在**已有显式授权**时才只读 bind；否则沙箱内会因缺依赖而 fail-closed 拒绝，不能靠自动 realpath 收集绕过。
- 落点与验收：`runtime/child/fixer-exec.ts`（探测 bwrap、组装 bind 列表、包装 spawn、结果头标注）+ `path-policy.ts`
  新增"显式授权目标收集"纯函数（**不跟随 symlink 自动扩权**）+ 新的 `test/fixer-sandbox.test.ts` 探针（凭证不外泄 / HOME 掩蔽得 ENOENT /
  始终断网 / workspace rw 而外部只读 / **仅在依赖已有显式授权时**本仓库 `npm test` 在沙箱内跑通 / 超时后 namespace 无存活进程 /
  bwrap 不可用或初始化失败一律拒绝（fail-closed，无降级））。
  不做 seccomp、cgroup 限额、非 Linux 原生沙箱。待实测：`idle-run` 的 `setsid` 与 `--unshare-pid` 的包装顺序。
  **不实现沙箱，不安装 bwrap、不主动探测**；具体兼容待用户请求验收。
- 沙箱会**放大"默认路径发现"类故障**：靠 `$HOME` 或默认 socket 找东西的 CLI 会静默失效，这类路径必须显式传入或 bind 回沙箱，
  否则 fixer 的验证会以"工具坏了"的形式骗过报告。

### 3.2 provider bridge (a) ——暂缓
只有"必须以扩展注册 provider 才能工作"（例如带函数的 `registerNativeProvider`）且迁不到 pi config 时才重新上桌；
约束是"形状可过边界、**凭据不可**"。现在不做：孩子其实共享真实 HOME，但扩展 provider 的凭据通常内联在扩展里，
只桥形状无用；用户侧替代 = 把它配进 pi 自己的 config。死管线已删、只剩守卫；**别再长出第二条写 `state_labels` 的通道**。

### 3.3 `/live` 给 `⏸` 优先跳转权
纯体验，需先拍设计：`runtime/live-policy.ts` 现在只管"选哪个 tab"，等真人的孩子除了 `⏸` tab 标记与 Job Board 的
`awaiting input` 之外没有入口区分。

### 3.4 硬化报告遗留、未拍板的两条（原文已删）
① `subagent.timeoutSeconds` 改 required——不做的理由：缺省 1800s 本身就是护栏，"必须显式传"更适合写进任务书；
② 强制长命令走 `idle-run`——同理，靠任务书 + 探针 fixture 纪律，而不是 runtime 嗅探命令串。真要收紧先写设计。

## 4. 设计红线（改之前先读；多半是实测推翻过"看起来合理"的设计）

### 4.1 herdr 线上事实（别再试探）
1. `pane.report_agent` 的 **`message` 不在线上**（事件 schema 里没这个属性）→ 任何"靠状态上报带文本"的方案作废。
2. **`state_labels` 是唯一可读的文本通道，且只认属主**：孩子自己写有效，父进程代写会被接受但不生效。
3. **退休靠 TTL，不靠 clear**：属主的清除写被接受但标签不消，直到 TTL 到期。所以等待标签的 TTL 同时是"陈旧 `⏸` 最长存活时间"，
   刷新间隔必须远小于它。
4. **刻意不驱动 herdr 的 `blocked` 状态机**：释放边 4 次里 3 次插入 `done`，会把"真人刚答完话"的孩子误判成 `missing_report`。
   等待状态是纯 metadata，灯用 tab 的 `⏸` 补，出口只有真人（`/live` → x 取消，没有"批准"这回事）。
5. **SIGSTOP 不是"只冻住信号"**：孩子会在 0.1s 内从 herdr 名册上消失（`child done`→`child unknown`，续 steer 报 `agent_not_found`）。
   阴性对照只能用双臂 A/B，不能用 SIGSTOP。
6. **单个回合的长度被 provider 输出上限封死** → 依赖"一个回合持续 N 秒"的 fixture，N 必须明显小于 ~20s。
7. **父侧 ESC 后的 herdr 状态取决于被打断的阶段**，不能假定单一值：generation 腿 `working → done`（`via=status`），
   silent `run` 腿 `working → working`（`via=aborted-record`）。所以中断判据看 transcript 的结构化证据，不看状态值。

### 4.2 几条硬不变式（破了会静默丢报告 / 误杀别人的 tab）
- **等待态绝不能终局化一个活孩子**：一般 `done` 有宽限（`PI_SIGMA_DONE_GRACE_MS`，默认 30s），`idle` 无宽限；
  但 transcript 一旦出现结构化中断证据（assistant `stopReason:"aborted"`，或 tool 的 `toolResult.details.status:"aborted"`
  + `aborted:true`），run 级中断证据会同时挂起 live pane 的 `idle|done`，直到打断之后出现真报告；pane 死亡与墙钟仍兜底。
- **模型侧不存在任何阻塞路径**：`subagent` 没有 `wait`，`subagent_status` 的收割叫 `collect`（旧名 `waitFor` 作惰性别名）且**纯读不 await**；
  全仓库只有 `pushTerminalResult` 会 await 孩子终局，而它是脱离工具返回路径的 `void …then()`。
  理由不是体验而是安全：父轮是对人唯一的通道，工具在飞时一个字也发不出来，而过去解冻的唯一手段 ESC 会直接 `cancel` 孩子、丢掉它已做完的活。
  `TaskManager.collect()`（会等）因此降为**内部原语、无模型可达调用方**；不变式由 `test/no-blocking-dispatch.test.ts` 守调用点清单
  （`awaitTerminal` 恰好 1 处且在 push 里、`.collect(` 0 处、`params.wait*` 只允许出现在探测器的 JSDoc 里、`harvest` 源码里无 `await`）。
  为何不能只删 schema：**pi 不校验工具入参**（`dist/core/tools/tool-definition-wrapper.js` 把 `params` 直通 `execute`，无 `Value.Check`/ajv），
  删 schema 只是不再广告；硬约束来自"没有代码读它" + 类型里没它（`execute` 的 `params: Static<TParams>`，读了就编译失败）。
  旧名走 `removedFlag()`/`legacyWaitFor()` 惰性接受并在结果里说明，**不要 return failed**（拒绝烧一轮还诱发重试）。
- **stalled 只报不杀**：抬标 + steer 父会话，绝不 abort、不改 status、不删 follow-up（人/父发起的 `subagent_interrupt` 是另一件事）。
- **工具在飞算活动，但有上界**：孩子侧把 `tool_execution_start/end` 计入同一个 `tokens.sigma_gen`（三段式 `epoch:count:tK`，只有 `tK` 动时归 tool 相），
  父侧 `TOOL_PHASE` 只当活动、不覆盖持久 phase；另一条腿是父侧转录兜底（末条 assistant 以未配对 `toolCall` 结尾，与 `lastSettledReport` 共用同一纯函数），
  它是“状态不是运动”的 fallback。两条腿的上界都是 `PI_SIGMA_TOOL_INFLIGHT_MAX_MS`（默认 900s），总闸 `PI_SIGMA_TOOL_INFLIGHT=0`；
  方向始终是 **缺证据 = 抬标**（孩子死 → token 过期 → 照旧报）。
- **模型降级链（已实现）的"不做"清单**：不并行赛马、不按成本/延迟路由、不做跨任务记忆；报告非空不换；
  `wall_timeout`/取消/权限拒绝/档案损坏不换；revive 不推进；**不给孩子任何"我的顺位"信息**；不新增失败类别。
- **自动重试交接**：新 sibling 不恢复 transcript，但会收到上一 attempt 的有限事实与副作用未知提示；原 Task 和权限不变。
  失败不等于零修改；不自动回滚、不假定文件归属、不把前次报告当指令或验证结论，首次派发与手动续跑不加此块。
- **模型优先级**：显式 `model` 参数 > `/pi-sigma` 覆盖（`~/.pi/agent/pi-sigma.json`，存盘即生效、不需 reload）>
  档案 `model:` > 父会话。覆盖项没过 spawn 前校验时大声丢弃并回落到档案 pin；配置坏掉 = "无覆盖" + 一条告警。
- **tab 台账规则**：`mine`/`owned-live` 永不 prune；存在性只看全局 `tab list`（带 `--workspace` 的会把"本工作区没有"
  误当"herdr 没有"，从而删掉别人工作区活 tab 的登记）；抛错或空清单都算"未知"→ 一个 claim 都不删；
  teardown 只 closeTab 不 `/quit`（别截断 pi 的优雅退出）；**不注册任何进程信号 handler**；close 报 not-found 视为成功。
- **路径边界**：孩子路径任一 segment（大小写不敏感）拒绝 `.env*`/`*.pem`/`*.key`/`credentials*`/`secrets*`/
  `*.sqlite*`/`*.db`/`*.log`/`id_*`/`.ssh`；private-key 只 sniff 前 256 字节且必须首行命中（否则报告里的 prose marker 会被误杀）；
  `.git` 永久不可写；`~/miniconda3` 与 `PI_SIGMA_WRITE_DENY_ROOTS` 永久只读；显式授权不能覆盖禁令；
  目录 `grep` 必须给 narrowing `glob`（防 `rg --hidden` 遍历敏感文件，代价是 unglobbed 递归 grep 不再可用）；
  symlink 出根不放宽（canonical 判定），但拒绝报文会给 realpath 并提示用 `authorizedPaths` 授权。细则见 README §文件边界。

### 4.3 五条已付费的教训
1. herdr 的线上事实见 §4.1——尤其"`message` 不在线上"与"`blocked` 释放沿会产生 `done`"。
2. "渲染出来的卡片文本"和"模型正文里引用卡片文本"不是一回事，grep 的首个命中不是证据。
3. 协议字段是否存在要看实测，**不能因为 runtime 读了它就假定有生产者**。
4. 肉验不能全代理给 grep：静态读过字段也可能被文档错述带偏（tab 标签"前 4 位 vs 前 8 位"就是这么错的）。
5. **一个参数该不该存在，看谁能按它、账单寄给谁**：`wait` 只有模型能按，冻结的代价却全落在人身上，而模型有系统性偏向
   （实测 26 次派发里 12 次选 wait，且专挑没传 `timeoutSeconds` 的开放式任务）。这类旋钮不能靠文案劝，只能删；
   删完还要查**同一堵墙上的第二扇门**（当时是 `waitFor`，而它还在 promptGuidelines 里被主动推荐），否则只是把门搬到隔壁。

## 5. 环境硬约束（违反 = 浪费下一位的时间）
1. bash 工具 120s **无输出**即杀（`bash-timeout-guard` 扩展）。跑测试/探针用
   `~/Tools/scripts/idle-run <idle> <max> -- cmd`，**两个参数都要显式传**（脚本里 `MAX` 省略即 0 = 无墙钟上限），命令必须自带进度输出。
2. **超过 5 分钟的构建/编译交给用户**（输出确切命令 + 验收标准）；秒级到几分钟的验收自己跑。
3. 命令被 timeout 杀掉后，**不许**用 `setsid`/`nohup`/`&` 甩到后台再轮询。
4. 派子代理**新建**任务必须显式给 `workspaceRoot`（`resume` **不需要**传，传了会被忽略并在返回文案里说明，因为 resume 沿用原任务的 workspace 与权限根）；`timeoutSeconds` **不用传**，`clampTimeout` 缺省 1800s 就是护栏（见 §3.4①）。派发只有 push 一种交付，`wait` 已不存在（§4.2）；要一次拿多份报告用 `subagent_status` 的 `collect`——纯读、不等，还在跑的只会列出来。
5. 本地 `rm` 禁止（只输出命令）；`/home/oyxl/miniconda3` 只读；网页正文用 `websearch`/`agent-browser`，不用 curl。
6. 上面这些只约束"模型手里的工具"——fixer 的 `run` 内脚本拿的是本用户全部权限（见 §2.4）。

## 6. 历史文档（已删，本文是唯一活文档）

原 `doc/` 的三份文档于 2026-09-13 删除，仍有效的结论都已并进本文；读原文走 git 历史：

```bash
git log --diff-filter=D --oneline -- doc/
D=<删除commit>
git show $D^:doc/pi-sigma-run-sandbox-design.md            # bwrap 沙箱：更细的实测记录与六条决策
git show $D^:doc/pi-sigma-model-fallback-design.md         # 模型降级链：C1-C12 表、分类器正则、真机 fixture
git show $D^:doc/pi-agent-constraints-hardening-report.md  # 硬约束固化报告：P0/P1/P2 与逐条约束映射
```

更早的 `DESIGN.md` / `DESIGN-v2.md` 同理（代码注释里的 `§x` / `D-number` 是历史考古指针）。

## 7. 改进路线（非沙箱，按优先级）

沙箱不在本轮路线内（§3.1 只同步边界，不实现、不探测）。以下写清**目标 / 边界 / 完成标准**；
其中 P1a 实现与测试代码已落盘、待用户要求验证；P1c 实现与测试代码已落盘、待用户要求验证；P1b 待实施，P2 是待用户拍板的去留项，P3 是体验项。

### 7.1 P1a 待验证：fallback / 自动重试的工作交接
- `runtime/task-manager.ts` → `runtime/child-prompt.ts`：仅自动 sibling 重试注入上一 attempt ID、失败类别，
  以及至多 2000 字符的已有报告片段（标为未验证数据）；无报告时明确进度/副作用未知。不转发 runner 日志或模型顺位。
- **边界**：不假设失败等于零修改，不编造文件归属或完成/验证结论，不自动回滚；不新增文件追踪、git 快照或持久化 schema。
  首次派发、手动 revive/continuation、原 Task、权限根和重试预算保持原有语义。
- **待验证**：`test/child-prompt.test.ts`、`test/model-fallback.test.ts`、`test/task-manager.phase1.test.ts` 已补交接/截断/
  前次写入保留/权限与 Task 不变/不重放 follow-up 用例，**未运行**；模型实际是否避免重复修改仍需用户要求后的真实场景验收。
  测试代码只能证明设计覆盖，不能提前宣称行为通过。

### 7.2 P1b 待实施：分开运行终态、交付情况与验证情况
- **目标**：把三种语义拆开——运行终态（怎么结束的）、交付情况（完成/部分/受阻）、验证情况（未执行/通过/失败）。
  **子代理自报不等于独立验证**。
- **边界**：先确定轻量表达，**避免重写 `TaskStatus` 状态机**；具体协议待设计。
- **完成标准**：报告/状态能分别读出交付与验证两轴，且"自报完成"不会被当成"已验证通过"。

### 7.3 P1c 待验证：权限守卫诊断 / 正常源码查询误拒
- **目标**：区分"路径被禁止"与"搜索模式不安全 / 无法证明"，给出具体可用的窄查询建议（例如该用哪个 `glob` / 目录）。
- **边界**：**不放松敏感路径边界**。本轮 `**/{AGENTS,CLAUDE}.md` 被拒、但精确文件名可用，是**案例**；
  未经独立验证不得据此定为"安全误报"。
- **实现（`runtime/child/access-guard.ts`，范围仅此一处）**：`assertNarrowRecursiveSearch` 的三条拒绝共用新的
  `recursiveSearchRefusal()` 消息构造器，按类分类并给出建议；判定顺序、guard 算法、敏感路径/symlink/scratch/工具边界全部不变。
  - **实际路径禁令**（`assertNotSensitivePath`）保持既有 `protected sensitive path (<class>)` 形态，**不带**模式预判语，
    与模式拒绝在文本上可区分。
  - 三类模式拒绝各自带类别：`missing narrowing glob`（目录 grep 无 glob）、`catch-all search pattern`（`isCatchAllSearchPattern`）、
    `pattern may select sensitive path`（`searchPatternCouldSelectSensitive`）；后两类回显被拒模式，经 `quoteForSearchMessage()` 截断
    （>120 字符加 `…(<n> chars)`），避免超长无界文本。
  - 消息明确指出 `glob` 是 grep 的文件过滤参数、`pattern` 是 find 的名字过滤参数；建议按工具给出可用窄查询——
    grep 用 `"*.ts"` 或改 grep 单个已授权文件；find 用精确文件名（如 `AGENTS.md`、`CLAUDE.md`，各查一次）或更窄的目录。
    建议**不含**"加权限"、不诱导重新加 `**` 前缀（后者会再次触发同一拒绝）。
  - 三类消息均声明这是**静态模式预检，不是发现**：没有找到也没有读取任何受保护文件。
  - **不放松 glob 过滤、不实现搜索代理、不运行真实用户文件搜索**；无新依赖/配置/role/工具参数/持久化字段/通用策略框架。
- **测试（`test/child-access-guard.test.ts`，只编写未运行）**：扩展原有三条安全负例（仍断言 block 与类别，未删）；新增
  `**/{AGENTS,CLAUDE}.md` 案例、精确文件名 `AGENTS.md`/`CLAUDE.md` 仍 allow 的对照、
  真实敏感路径拒绝（`protected sensitive path`）与模式拒绝（`recursive search refused` + 该预检声明）的互斥断言、
  超长 catch-all 模式回显有界。断言只钉类别/参数名/关键词与互斥关系，**不逐字锁整段文案**。fixture 全在测试临时目录。
- **完成标准**：拒绝报文能指出属于哪一类拒绝，并在可行时给出一个具体可用的替代查询。（实现已落盘；**未运行验证**，
  不得据此宣称"安全误报已修复"或任何行为已验收。）

### 7.4 P2 待决项（分别写明去留问题，待用户拍板）
- **角色 md / 内置副本单源**：去留未定——缺文件时是 fail，还是生成副本？
- **无生产调用的 `submit` / 阻塞 `collect` 退役**：外部使用未知；若仅为测试便利的封装，可移到测试侧。
- **reuse 窗口/容量**：当前仅"提示"还是"强制准入"（用户未选）。
- **旧参数/旧台账兼容**：保留范围与退出条件未定（未确认是否还有旧数据用户）。
- **task/attempt 报告副本**：先确认审计需求，**不删文件**。

### 7.5 P3 体验（只有用户明确要求验证才运行）
- `/live` 优先等待真人。
- 插话送达 / 记录可见 / 模型实际处理的**准确状态说明**：不把 observed 当 understood。
- 按需高价值回归场景：半写入后 fallback、ESC 续跑、collect/push 竞态、reload 恢复、自由格式 continuation。

### 7.6 非目标
- 自动角色路由、嵌套、多模型竞赛、复杂调度、新 dashboard、强行通用化 stalled/blocked。

### 7.7 已完成第一批（**勿再列为待实现**）
- runtime child-prompt 取消固定五段；main/report-card 共同构造；continuation 优先 Conclusion，否则 600 字符正文摘录。
  测试代码已补但**未运行**。
- 待用户要求后验证（**不虚构测试通过**）。
