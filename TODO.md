# TODO

唯一活文档（已删除的设计/审计原文取法见 §6）。**当前待办、历史未查实、已知风险、暂缓功能和已完成证据分开记录；修好一条就移出待办，不删除证据，也不把未知原因写成已结案。**

代码现实优先；测试数字、进程 PID、安装 hash 均是注明日期的验收快照，不能冒充当前状态。2026-10-18 的文档重排本身未重新执行运行时或全量验收；后续代码改动及其验证单独记录在 §7，不继承旧批次的通过结论。

导航：§2 当前待办与验收缺口 · §8 历史原因未查实 · §9 已知风险与取舍 · §3 暂缓功能 · §7 已完成与验证证据。

## 1. 交接（干活前 5 分钟）

### 1.1 仓库与部署

- `/home/oyxl/Projects/pi-sigma`，分支 `main`（上游 `origin/main`；另有旧的 `archive/phase-one`）。
- 以 **path source 包**装在 `~/.pi/agent/settings.json` → `packages: ["../../Projects/pi-sigma"]`，入口 `runtime/main.ts`。
  pi 不复制代码，所以**改 `runtime/` 立刻就是"新孩子"的代码，而已加载的父会话还是旧模块**。
- 因此：**父侧改动必须 `/reload` 才对新派发的孩子生效**（子侧每次 spawn 重新加载，改完即生效）。
  不要把新旧模块混用当成无害：角色档案每次重读，旧父进程的代码白名单可能拒绝新工具（例如 `self_report`）；新增工具后先 reload 再派发。
- 同源的坑：仓库改名/搬迁后，已加载的父会话仍从旧目录读 `runtime/agents/<role>.md`，读不到就回退到内建 fallback，
  丢失该档案的 `modelFallbacks` 配置（`tools`/instructions 用内建那份，告警只在派发结果里）。
  **注意迁移后缺档案不再丢角色默认模型**：模型单源在 `settings.roles`，不随档案文件走。搬迁之后先 reload，别信"跑起来没报错"。

### 1.2 数字一律现算

- 未推送量：`git rev-list --count origin/main..HEAD`——不要拿 `origin/main..HEAD` 当"未备份"（那是"分支领先主干"）。
- tag 计数：`git ls-remote --tags`（annotated tag 每个出两行，数出来翻倍属正常）。
- 备份 = 推私有远端：每个里程碑 `git push origin --all && git push origin --tags`
  （`origin = github.com/Faith4ng/pi-sigma`，private）；`~/backups/*.bundle` 只是同盘双保险，不算离盘。
  已知备份边界见 §9.3；推送范围须按用户授权，不把历史“全分支/标签备份”命令当作自动推送授权。

### 1.3 闸门命令（仅用户明确要求验证后执行）

- 常规：`bash scripts/test.sh`（角色漂移检查 + typecheck + 全部单测）· `node scripts/verify-test-temp-clean.ts`（真实 `/tmp` 台账零泄漏）·
  `bash scripts/check-install.sh`（path source 包登记无重复加载）。
- 碰 pane/herdr：`node scripts/probe-pane-runner.ts`（含"保留期回收"与"孤儿 tab 清扫"两项）。
- 碰等待/中断：`node scripts/probe-blocked.ts`（herdr 会抢跑 `done` 而任务仍存活——这正是 `PI_SIGMA_DONE_GRACE_MS` 存在的理由）、
  `node scripts/probe-interrupt.ts`。
- 碰 stalled：双臂 A/B —— 先 `node scripts/probe-stalled.ts`（`rescued` 不被抬标），
  再 `env PI_SIGMA_PANE_LIVENESS_AFTER_MS=0 PI_SIGMA_GENERATION_BRIDGE=0 node scripts/probe-stalled.ts`（`unrescued` 必须抬标）；单臂只是正向。
- **探针踩过的两个坑**：① fixture 必须把父代理意图写进 brief——裸"数到 1200"会被孩子当成"纯输出、不属只读检查角色"而拒绝，
  预算内不会出现长静默，于是 4 条断言假失败；② 预算带必须**明显小于 ~20s**，因为单个回合被 provider 输出上限封死
  （实测 4200 数 = 22.8KB / 21s，把目标提到 20000 反而 11s 就收）。

### 1.4 开工三步

1. `/reload`。
2. 阅读当前任务边界；不为“确认没问题”自行派验证任务。
3. 只有用户明确要求验证时，才执行 `bash scripts/test.sh` 或按 §1.3 选探针；未运行必须如实标注。

## 2. 当前待办与验收缺口

截至 2026-10-18，本台账没有已确认、已授权且尚未修复的代码 BUG；这不等于证明软件没有 BUG。已完成项集中在 §7，不再列为待办。

尚未覆盖的验收（不是已证实缺陷，本次不执行）：

- Windows Terminal 的 GPU 渲染、中文输入法及用户实际任意负载体验：目前只验证了真实 WSL PTY → Pi → Herdr VT 链路，见 §7.2 第 15 项；不能据此声称所有卡顿来源都已排除。
- Herdr Windows cross-lint：上次因缺少 SDK 未通过，Linux 门禁通过不代表全平台通过；未下载 SDK 或接受许可证，见 §7.3。需要另行确认环境与授权后再验收。

其他未关闭记录分别归类，不混算为待修 BUG：

- 历史原因未查实：§8.1 / §8.2，缺失事发时日志，保留“不确定”的结论。
- 已知风险与取舍：§9，尤其 fixer 的 run 尚无内核级隔离。
- 暂缓功能与明确不做：§3，整理文档不改变原决定。

旧编号导航（保留给现有代码注释和历史记录，不表示仍是待办）：

| 原编号 | 现在的位置 |
|---|---|
| §2.1 | §8.1 历史 interval 失败 |
| §2.2 | §7.2 真实环境验收证据 |
| §2.3 | §9.1 fixer 执行权限风险 |
| §2.4 | §9.2 tab claim 已知窗口 |
| §2.5 | §8.2 历史 pane 消失 |
| §1.2a–§1.2h | §7.1a–§7.1h 历史修复批次 |

## 3. 暂缓功能与明确不做

### 3.1 bwrap 沙箱（fixer `run` 的内核级边界；1–2 天）——暂缓

- 现在不做的理由：fixer 目前只跑本仓库/自有代码，触发路径不存在；固定成本大（wrap spawn + 证明本仓库 `bash scripts/test.sh`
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
  - workspace 可写，但敏感文件 / `.git` 等禁写子路径仍需保护；隐藏真实 HOME、其他项目、`/mnt/c` 与 WSL interop；**不把 whole bind 当成完整隔离**。
  - 保留 argv、stdout、退出码、超时/取消语义。
  - bwrap 放最外层，策略层保持纯函数。
- 历史记录（**非本轮验证**）：本机 `/usr/bin/bwrap` 在、unprivileged userns 可用，`--unshare-net`/`--clearenv`/`--ro-bind` 曾实测工作（WSL2）；
  node/npm 在 `/usr` 下；不 bind `/home` 时真实 home 在沙箱内不存在。以上只是**历史事实记录**，具体兼容性待用户要求验收时再验，**不主动探测、不安装**。
  历史安装中的 `node_modules/@earendil-works/*` 曾指向 `~/.npm-global`（当前安装态未验证）——按新边界，symlink 不自动扩权：
  这些仓外目标只有在**已有显式授权**时才只读 bind；否则沙箱内会因缺依赖而 fail-closed 拒绝，不能靠自动 realpath 收集绕过。
- 落点与验收：`runtime/child/fixer-exec.ts`（探测 bwrap、组装 bind 列表、包装 spawn、结果头标注）+ `path-policy.ts`
  新增"显式授权目标收集"纯函数（**不跟随 symlink 自动扩权**）+ 新的 `test/fixer-sandbox.test.ts` 探针（凭证不外泄 / HOME 掩蔽得 ENOENT /
  始终断网 / workspace rw 而外部只读 / **仅在依赖已有显式授权时**本仓库 `bash scripts/test.sh` 在沙箱内跑通 / 超时后 namespace 无存活进程 /
  bwrap 不可用或初始化失败一律拒绝（fail-closed，无降级））。
  不做 seccomp、cgroup 限额、非 Linux 原生沙箱。待实测：`idle-run` 的 `setsid` 与 `--unshare-pid` 的包装顺序。
  **不实现沙箱，不安装 bwrap、不主动探测**；具体兼容待用户请求验收。
- 沙箱会**放大"默认路径发现"类故障**：靠 `$HOME` 或默认 socket 找东西的 CLI 会静默失效，这类路径必须显式传入或 bind 回沙箱，
  否则 fixer 的验证会以"工具坏了"的形式骗过报告。

### 3.2 provider bridge (a) ——暂缓

只有"必须以扩展注册 provider 才能工作"（例如带函数的 `registerNativeProvider`）且迁不到 pi config 时才重新上桌；
约束是"形状可过边界、**凭据不可**"。现在不做：孩子其实共享真实 HOME，但扩展 provider 的凭据通常内联在扩展里，
只桥形状无用；用户侧替代 = 把它配进 pi 自己的 config。死管线已删、只剩守卫；**别再长出第二条写 `state_labels` 的通道**。

### 3.4 明确不做的两项运行时限制（不是待修 BUG）

① `subagent.timeoutSeconds` 改 required——不做的理由：缺省 1800s 本身就是护栏，"必须显式传"更适合写进任务书；
② 强制长命令走 `idle-run`——同理，靠任务书 + 探针 fixture 纪律，而不是 runtime 嗅探命令串。真要收紧先写设计。

## 4. 设计红线（改之前先读；多半是实测推翻过"看起来合理"的设计）

### 4.1 herdr 线上事实（别再试探）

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

### 4.2 几条硬不变式（破了会静默丢报告 / 误杀别人的 tab）

- **等待态绝不能终局化一个活孩子**：一般 `done` 有宽限（`PI_SIGMA_DONE_GRACE_MS`，默认 30s），`idle` 无宽限；
  但 transcript 一旦出现结构化中断证据（assistant `stopReason:"aborted"`，或 tool 的 `toolResult.details.status:"aborted"`
  + `aborted:true`），run 级中断证据会同时挂起 live pane 的 `idle|done`，直到打断之后出现真报告；墙钟仍兜底。
  中断后 pane 消失且没有新报告必须记为 `cancelled`，不能走 `premature_exit` 自动 sibling 重试；父侧已确认的 ESC 状态沿也适用。
- **模型侧不存在任何阻塞路径**：`subagent` 没有 `wait`，`subagent_status` 的收割叫 `collect`（旧名 `waitFor` 作惰性别名）且**纯读不 await**；
  模型工具返回路径不等待孩子终局；`pushTerminalResult` 的等待脱离该路径，内部 `awaitTerminal` 仍供后台 push 和显式编排使用。
  理由不是体验而是安全：父轮是对人唯一的通道，工具在飞时一个字也发不出来，而过去解冻的唯一手段 ESC 会直接 `cancel` 孩子、丢掉它已做完的活。
  `TaskManager.submit()`、阻塞 `collect()` 与 `CollectResult` 已退役；测试便利包装在 `test/manager-submit.ts`，不是生产 API。
  保留 `spawn`、`awaitTerminal` 与同步 `harvest`；`test/no-blocking-dispatch.test.ts` 约束模型侧不可达阻塞等待。
  为何不能只删 schema：**pi 不校验工具入参**（`dist/core/tools/tool-definition-wrapper.js` 把 `params` 直通 `execute`，无 `Value.Check`/ajv），
  删 schema 只是不再广告；硬约束来自"没有代码读它" + 类型里没它（`execute` 的 `params: Static<TParams>`，读了就编译失败）。
  旧名走 `removedFlag()`/`legacyWaitFor()` 惰性接受并在结果里说明，**不要 return failed**（拒绝烧一轮还诱发重试）。
- **stalled 只报不杀**：抬标 + 通知父会话，绝不 abort、不改 status、不删 follow-up（人/父发起的 `subagent_interrupt` 是另一件事）。
  中断/取消通知不能触发模型回合；已中断孩子的 stalled 通知也不能自动续跑它。父会话 abort 后，所有后台推送只显示、不唤醒，直到新的用户回合。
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
2. **超过 5 分钟的构建/编译交给用户**（输出确切命令 + 验收标准）；用户已要求的秒级到几分钟验收自己跑，未要求就不运行。
3. 命令被 timeout 杀掉后，**不许**用 `setsid`/`nohup`/`&` 甩到后台再轮询。
4. 派子代理**新建**任务必须显式给 `workspaceRoot`（`resume` **不需要**传，传了会被忽略并在返回文案里说明，因为 resume 沿用原任务的 workspace 与权限根）；`timeoutSeconds` **不用传**，`clampTimeout` 缺省 1800s 就是护栏（见 §3.4①）。派发只有 push 一种交付，`wait` 已不存在（§4.2）；要一次拿多份报告用 `subagent_status` 的 `collect`——纯读、不等，还在跑的只会列出来。
5. 本地 `rm` 禁止（只输出命令）；`/home/oyxl/miniconda3` 只读；网页正文用 `websearch`/`agent-browser`，不用 curl。
6. 上面这些只约束"模型手里的工具"——fixer 的 `run` 内脚本拿的是本用户全部权限（见 §9.1）。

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

## 7. 已完成与验证证据

这里归档已完成的修复和验收，不属于当前待办。最近一次为移除 `npm test` 别名的独立批次：935/935、0 fail / 0 skip，新增临时目录与共享 claim 残留均 0，见 §7.1i。`2237567` 的 934/934 与零泄漏结果只适用于之前的批次，见 §7.1h。以下数字、类型链接、进程和环境描述只代表各批次当时的状态，不能跨批次混用。

### 7.1 历史修复批次（2026-10-17 至 10-18）

#### 7.1a 2026-10-17 生命周期修复边界

- 台账改为独立任务原子记录与删除 tombstone；旧总表只读兼容，坏数据拒绝覆盖。
- 单父 supervisor / 单 transcript writer 使用非阻塞进程身份租约；历史查看改为副本。续跑的所有权未知时拒绝，不放行第二个 writer。
- reload 复用真实运行时，不丢 controller / follow-up / 待交付报告，也不清父 abort 锁存。进程重启无法接管的活动记录 orphaned，不自动重放、不回收其 scratch。
- 启动/投递阶段支持取消及完整 wall budget；先停止再写诊断。删除等待真实 teardown，拒绝外部 writer，回收站失败保留源文件。
- TTL / quit 重新核对 idle/done，不能关掉用户手动续跑的孩子；不会向 transcript 输入 `/quit`。
- 首次升级须结束旧版活动任务并重启；之后的 reload 可保留监督器，但改监督器类方法应在任务结束后重启。该批次当时尚未进行真实 Herdr/TUI probe，只用隔离测试验证；后续真实验收见 §7.2，不把模拟后端当作真机验收。
- 本批验证：全量 812 项通过（0 fail / 0 skip，约 112 秒），另有 typecheck、角色生成无漂移、`git diff --check` 通过。仓库 Pi 类型 symlink 仍指向已移除的 1.1.0；此次仅在临时目录用类型 paths 与 Node resolve hook 指向已安装的 1.3.0，没有修改用户依赖或真实会话。新增 `test/lifecycle-safety.test.ts`、`test/reload-lifecycle.test.ts` 覆盖多进程并发台账、损坏保护、单 writer、reload 交付与取消、启动/投递取消及回收边界。

#### 7.1b 2026-10-17 后续加固

- 上批已提交 `6dd4e41`（Codex <codex@openai.com>），本批从干净工作区继续。
- stall fallback 的整份同步读改为有界尾读（最多 64 KiB）；监督的 pane 存活/页脚读取及启动探针改为异步 CLI，传递 AbortSignal。
- socket 合并并发拨号、流式 UTF-8 解码、连接代际隔离、重连清空旧帧，并按 event + pane 保留订阅；旧连接只结算自己的 pending RPC。
- 父 stop entry 按 session owner 持久化，冷启动挂报告前恢复；原生 assistant abort 可兼容旧会话，坏记录/读失败不唤醒工作。只有新 user 回合重新允许唤醒。
- 报告提取、task/attempt 写入、恢复读取均不再修剪首尾或补换行；不改写已有历史 artifact。
- 本轮验证只使用隔离会话、伪 Herdr 与临时子进程，不启动真实孩子、不操作用户正在运行的会话。
- 本批全量 830 项通过（0 fail / 0 skip，约 116 秒）；typecheck、角色生成无漂移与 diff 检查通过。慢 CLI 回归在沙箱外复核：沙箱内普通 Node 子进程 stdout 也会为空，不能把该环境症状误归为协议 BUG。

#### 7.1c 2026-10-17 网络与低频 CLI 加固

- 上批已提交 `023321b`，作者和提交者均为 `Codex <codex@openai.com>`。
- 网页与搜索响应在流式读取时按解压后的字节数限长（默认 2 MiB），不依赖 Content-Length。网页标注截断，provider 的 JSON/SSE 超限拒绝解析，并取消原响应体；不等待可能挂起的取消回调。
- 每次 HTTP 请求独立使用 30 秒完整期限，覆盖 DNS、所有重定向、响应头和最终正文；父取消同时生效。重定向/HTTP 错误/晚到响应主动取消，超时正确进入 provider fallback；共享 Exa 初始化的其他调用者可以独立停止等待。
- 生产路径的 Herdr gate、创建/改名/聚焦、进程检查、通知、显式中断、续跑交接、删除前检查、TTL/quit 与孤儿回收全部改为异步 CLI。同步 API 仅保留给旧探针/兼容调用，未宣称所有同步文件系统操作都已消除。
- 存活检查合并为工作区后台探测；清扫在整个异步周期内合并，不能碰 `mine`/`owned-live`/未知进程。TTL 与 quit 共享一次关闭，旧回收 epoch 不得释放新 writer；等待标记合并最新值，终态标记不会被旧标记覆盖。创建过程中取消会等到 tab 身份返回后回收，不再启动孩子。
- 代理/fake-IP 显式信任规则不变；当时尚待修复的连接层 DNS 绑定现见 §7.1d。仅用隔离数据、伪 Herdr 和临时进程验证，未连接真实会话或进行真实 TUI probe。最初验证借助临时 paths/resolve hook 指向本机已安装的 1.3.0；收尾检测到并行工作修改 `scripts/link-pi-types.sh` 并修复依赖 symlink，原样保留，非本轮写入。
- 最终全量 857/857 通过（0 fail / 0 skip，约 108 秒）；类型链接恢复后再次通过标准 `npm test`（857/857，约 110 秒）。typecheck、角色生成无漂移、`git diff --check` 通过。另行复测聚焦失败降级与共享回收路径 4/4 通过。

#### 7.1d 2026-10-17 DNS 连接绑定

- `25b9ed6` 已提交上一批网络期限和低频异步化修复（Codex <codex@openai.com>）。当前范围经用户确认：待修 BUG 与现有功能验收，§3 暂缓功能仍不实现。
- 新增锁定运行依赖 `undici`，配套 fetch/Dispatcher；每个重定向重新校验全部地址，直连 lookup 仅返回已验证快照，HTTP/HTTPS 代理 CONNECT 也固定 IP，不把目标 URL 改写成 IP，保留原 Host/SNI 与证书验证。
- HTTP(S)/ALL_PROXY 和 NO_PROXY 保留大小写与域名/端口约定；代理凭据仅进入 CONNECT，不转发给源站。代理失败不退回裸直连；fake-IP/CIDR 的显式信任判据不变。
- 响应结束/重定向/取消/超时销毁本跳 Dispatcher，黑洞 CONNECT 回归确认对端实际收到 FIN。fetch 嵌套 DNS/TLS/超时错误保留分类，而不是统一误报 network。
- 本地真实 HTTP/HTTPS 连接与代理回归、既有网络策略/限长/取消/运营商回退共 50 项通过，typecheck 通过；未把本地协议服务器当作外网或真实 TUI 验收。
- 部署增加 `npm ci --ignore-scripts`，开发/测试随后 `npm run link-pi-types`。npm 安装曾清理额外 Pi symlink，已通过链接脚本恢复到原有 1.3.0 目标；不改用户 Pi 设置或真实会话。

#### 7.1e 2026-10-17 全量验收发现的目录与测试生命周期问题

- `c3aa56e` 修复首次并发创建 `tasks.d` 的真实 EEXIST 竞态：创建赢家必须重新 lstat 确认是目录，文件/symlink 碰撞拒绝；已有叶目录的祖先 symlink 也不再漏检。31 项定向目录/台账/生命周期/工具回归与 typecheck 通过。
- 测试目录检查器原先 120 秒只终止 npm，真实 `node --test` 子进程仍继续写入，导致提前快照和泄漏误报。现为异步启动与 300 秒硬期限，POSIX 超时回收本次独立进程组；不以扩大忽略名单消掉失败。
- 模块级 `isolateAgentDir()` 记录本进程实际创建的目录并在退出时清理；`tempDir()` 的删除 hook 推迟到 fixture 自己的异步 teardown 之后，防止 reload fixture 的最终报告写入重新创建根目录。前者确实存在累计泄漏，后者曾稳定留下一个 reload 根目录；只清理当前测试实际分配的根，不删除已有历史临时目录。
- 合入已有的托管 Pi 类型链接脚本修改，并补隔离仓库的版本切换/失效版本保留旧链接回归；未把链接测试写到实际 node_modules。
- 最终标准 `npm run verify:test-temp-clean` 通过：875/875，0 fail / 0 skip（约 124 秒），新增测试目录 0、共享 claim 0；typecheck 与 `git diff --check` 通过。安装登记检查也通过。此证据不包含外网或真实 TUI 运行。

#### 7.1f 2026-10-17 重连恢复

- 重连等待 `events.subscribe` 确认后才报告恢复，订阅拒绝/超时销毁连接并保留有限重试预算；显式重连也发出恢复事件，不吞恢复失败。
- 生产监督循环被恢复事件唤醒，从恢复后发起的权威快照重新建立事件序号基线；恢复前仍在飞的快照不能覆盖新基线。状态与等待说明仍以轮询和 transcript 为准，不假定服务端补发丢失事件。
- socket/Herdr 定向回归 41/41，通过生产循环重连回归与 typecheck；该批次当时未做真实 socket 断连验收；后续实测见 §7.2 第 1 项，不以模拟传输测试替代。

#### 7.1g 2026-10-17 探针回收围栏

- pane、manager、resume 三个旧验收脚本曾按 `σ/✓/↺` 前缀扫描并关闭未知 tab；活属主围栏不能保护 unclaimed 或过期的真人 tab。现只使用本次明确创建的 id，或本进程在本次运行内写入的精确创建 claim，绝不靠标签推断归属，不输入 `/quit`。
- 共同清理器在清单失败时仍回收已知 id；失败不冒充成功。环境保真探针只导出三个测试变量，不再把整份环境（可能含凭据）写到 `/tmp`。每次 pane 探针使用独立 session 根。
- 3 项隔离回归与 typecheck 通过，覆盖相同标签的外部 claim / unclaimed tab、清单失败和探针入口约束。此缺陷是历史 pane 消失的可行机制，但没有当时逐条关闭日志，不能断言是 §8.2 三次事故的唯一根因。

#### 7.1h 2026-10-18 验证入口脱离 npm（`2237567`，保留 npm test 别名）

- `bash scripts/test.sh` 依次执行只读角色漂移检查、类型检查、单测；支持定向参数透传。该批次保留 `npm test` 等 npm scripts 作为别名；后来删除 `test` 脚本的改动不属于此提交，见 §7.1i。安装登记改为显式 `pi install .` / `npm run register`，不再占用 install 生命周期钩子。依赖安装仍使用 npm，运行期依赖 `undici` 没有移除。
- 修复零泄漏验证从子目录启动时找不到 `scripts/test.sh`；类型链接使用 `cd` + `pwd -P` 解析，不再依赖 `readlink -f`。managed 版本不符、指针缺失或损坏均明确失败，不能静默跳过。CLI 与角色测试共用 `checkRoleFallbacks()`，保留确定性检查；新增 `__pycache__/` 忽略规则。
- 新增 10 项回归，覆盖子目录调用和失败码、缺少 `readlink -f`、版本指针异常、编译器异常退出、只读漂移检查、入口顺序及参数透传；修复前复现 6 项失败，修复后定向 33/33 通过。缺少 `readlink -f` 用隔离 shim 模拟，未声称在 macOS 真机验证。
- 从 `test/` 执行 `node ../scripts/verify-test-temp-clean.ts`：934/934 通过，失败/跳过均 0，单测耗时 159.3s，新增临时目录和共享 claim 残留均 0；角色漂移、typecheck、安装登记检查通过。未删除已有临时目录，未操作用户现有 pane 或重启服务。

#### 7.1i 2026-10-18 移除 npm test 别名（后续独立批次）

- 检查并纳入原有四项修改：`package.json` 移除 `test` 脚本，README 和生成器注释同步入口说明；TODO 恢复 §7.1h 的历史事实，在本节记录新改动，避免沿用旧批次验证结果。其余 npm scripts、依赖安装及运行期 `undici` 不变。
- 补充配置回归，确保不重新引入 `test` 别名或 `install` 生命周期钩子；既有入口回归继续检查不调用 npm、参数透传、执行顺序和漂移失败短路。测试本身不新增 npm 依赖。
- 本批定向验证 31/31 通过；另行负向核对 `npm --ignore-scripts --loglevel=error --logs-max=0 test`，退出 1 且报告 `Missing script: "test"`。这是入口行为核对，不向正式测试链路引入 npm 依赖。
- 从 `/tmp` 执行 `node /home/oyxl/Projects/pi-sigma/scripts/verify-test-temp-clean.ts`：完整执行角色漂移检查、typecheck 和 935/935 单测，0 fail / 0 skip，单测耗时 132.5s；测试临时目录前后均为 686，新增泄漏 0，共享 claim 新增残留 0。安装登记与 `git diff --check` 通过。此前 §7.1h 的 934/934 原样保留，不作为本批通过的证据。
- 本批没有重跑真实 Herdr/TUI 或 Windows 验收，也未修改用户设置、重启服务或删除已有临时目录；§2 的验收缺口、§8 的历史归因及 §9 的风险边界不因本次回归通过而关闭。

### 7.2 真实环境验收证据与边界（2026-10-17 至 10-18）

1. V4b：通过私有 Unix relay 仅切断本次客户端，确认真实 Herdr 自动重连并恢复订阅，收到精确测试 tab 的关闭事件，独立权威快照仍可读取。未重启用户服务；断线期间的状态仍由生产轮询兜底，不宣称无损事件重放。
2. V11：真实 Pi TUI / 生产 pane runner 的 188,422 字节中文、emoji、首尾空白报告，与完整可解析 JSONL 及返回报告 SHA-256 一致；同文件续跑只新增一条 user 消息。这是明确大小的样本，不是任意长度或渲染帧率保证。
3. V12：真实 `confirm/select/input/editor/custom` 全部观察到 child-owned 等待标签、SDK start/end 配对及 Escape 取消；测试组件无真实权限或模型调用。上游 `custom()` 不带 title，因此仍归 `sigma:prompt`。
4. 可复跑：`node scripts/probe-local-acceptance.ts`，私有配置 + 仅 loopback 的确定性 provider，不读写用户认证/设置，不调用付费模型，不注入生产扩展白名单。最新成功证据位于 `/tmp/pi-sigma/local-acceptance-egUanI/result.json`（25 项通过，含真实工具守卫、写入后的 provider fallback 与三角色 self_report）；每次独立 claim 目录，只回收本次创建的精确 tab/workspace。
5. 真机发现 Herdr 把已订阅连接切为事件专用流，再发 RPC 或订阅会直接断开。订阅现在串行合并，并在新连接发送完整 union，重连只订阅一次；误用 RPC 在本地明确拒绝，不破坏活动流。真实客户端两次订阅均确认；socket/协议/验收保护共 49 项回归及 typecheck 通过。
6. 真实生产 TaskManager + pane runner + Pi 流式进程取消验收通过：取消前登记 terminal waiter，确认实际 attempt 收尾为 cancelled，等待额外重试窗口后仍仅一个 attempt、没有第二次 provider 请求。fixture scratch 只有在已知 writer 收尾后才删除；父会话 abort 的显示/唤醒策略仍由既有隔离集成回归证明，不把这里的显式 cancel 冒充 native 父 ESC 全链路。
7. `/live` 内嵌转录视图仍曾每 500ms 同步全读 JSONL，且渲染时重复扫描目录。现为异步有界显示读取（尾部 2 MiB / 最多 4000 渲染行，超限明确提示）、已知路径/未变文件缓存、单次在飞与最新选择合并；切换/重试/关闭不接受旧读取结果。JSON 标量不再使视图抛错；权威监督、原始 transcript 与报告 artifact 不改写。新增 8 项读取/竞态回归，连同 live 选择/等待测试共 21/21 通过，typecheck 通过。真实 Pi TUI 使用 3 MiB JSONL 验证尾部/限长提示、prompt 切换与关闭；这条夹具的 manager record 是明确模拟的 terminal 展示记录，不冒充真实任务生命周期。
8. 完整生产父扩展的原生中断验收发现：Pi 的 `stopReason: aborted` 会保留非空部分正文，旧 runner 会误收为 completed；投递期间快速中断还可能落进过晚建立的扫描基线。现拒绝 aborted/error 正文作为完成报告，扫描从投递前基线开始；中断 epoch 定位到实际记录，不再吞掉同一读取批次内后续的 user/最终答复。原始部分正文仍保留在 transcript，不改写历史 artifact。6 项新增回归、监督/报告/self_report 共 119/119 与 3 项探针保护通过，typecheck 通过。
9. `node scripts/probe-native-abort.ts` 通过完整父 main + 实际 subagent 工具 + 真实父/子 Pi 流式进程验收：原生父 ESC 持久化停止状态；子原生 ESC 后保持暂停，父 reload 保留停止策略和一个 attempt；由属主关闭已中断子 pane 后只取消/交付一次，无父新回合或 sibling 重启。3 项成功证据位于 `/tmp/pi-sigma/native-abort-4Hk5GR/result.json`。每次使用独立 claim 命名空间、仅 loopback provider、私有配置与精确创建身份；未重启服务、未操作用户现有 pane。
10. explorer/librarian/fixer 真实调用 `self_report` 后分别交回原始 JSON/整数/自由格式正文；TaskManager 与 attempt artifact 原文一致，状态 completed 与自报 verification=not_run 明确分离。真实同文件续跑不调用 self_report 时不继承旧声明，第一 attempt artifact 保留；冷加载真实台账后 get/harvest 与最新声明一致。fixture 只在已知 writer 和所属表面关闭后删除自己的 scratch。完整 908 项曾全绿，但并行活探针新建的一个全局 claim 触发泄漏门禁；该探针随后已回收，现探针及其子进程均独立 claim 命名空间，不把并行活资源当成测试通过或 runtime 泄漏修复证据。此后已另行重跑严格零泄漏门禁，结果见 §7.4，最近一次见 §7.1i。
11. 真实 fixer 使用受守卫的 `write` 写入授权 fixture 文件后收到 HTTP 429；生产 TaskManager 将 quota failure 推进到备用模型，新的 session sibling 保留文件原文、Task 与权限，收到“副作用/归属未知、不得自动回滚”的交接。只有两个 attempt、一次模型推进；Pi 的回合自动重试仅在私有 fixture 配置中关闭，未改生产策略。该项包含在上方 24 项实测；9 项验收工具保护与 typecheck 通过。
12. 真实 explorer 的 `read` 拒绝 fixture `.env`，无 glob 目录 `grep` 返回窄查询诊断，按诊断提供安全文件 glob 后正常读回证据；三次工具响应均不泄露虚构秘密，原文件不变。fixture workspace 独立于 `/tmp/pi-sigma` 私有 scratch 命名空间，未放宽守卫或读取用户秘密。25 项真实验收、10 项验收工具保护及 typecheck 通过。
13. 两个 stalled A/B npm alias 原用分号，首臂失败会被后臂成功掩盖；现用 `&&`，任一臂失败即保留非零退出。6 项纯 shell 回归验证首败短路、次败传播及双成功，兼容 npm 与直调 node 两种入口，不启动真实模型或 pane。
14. `node scripts/probe-reclaim-acceptance.ts` 使用两份新建 Herdr workspace、私有 claims 和真实独立属主进程（不启动 Pi/模型），实测 live foreign / mine / unclaimed 均保留；属主退出后只回收本地孤儿，另一 workspace 的真实 tab 仍保护其 stale claim，再由所属 workspace 回收。3 项通过：`/tmp/pi-sigma/reclaim-acceptance-PULMkV/result.json`。精确身份清理，兼容 Herdr 自动移除空 workspace；首次夹具清理失败遗留的唯一 shell 也已按已知 ID + 原始 cwd + zsh 复核后关闭，未触及用户 tab。
15. **2026-10-18 真实输入/滚轮压力验收**：`python3 scripts/probe-responsiveness.py --server-binary /home/oyxl/.local/share/herdr/local-backups/focus-20261018-b3ta27/herdr --native-abort` 通过。使用实际安装的修复版客户端、备份旧后台、真实 Pi 1.3.0 / 生产 pi-sigma，分别覆盖原生全屏与 open-tui 全屏；每种界面均实际派发三个持续流式输出的子进程，父/子每路约 85–89 kB 输出，模型响应仅来自 loopback 确定性 provider。共 100 次按键、24 次滚轮；后者检查真实 VT 画面的编号顶行向旧消息移动，不以 raw ANSI 子串或工具状态冒充回显。最新证据 `/tmp/pi-sigma/responsiveness-9nar03xn/result.json`：并行输出时按键回显 P95 原生 109.31ms / open-tui 92.02ms，最慢 120.92ms；滚轮 P95/最慢分别 128.26ms / 118.27ms。前一轮亦通过，但不挑较快一轮代替复测结果。
   - 同一私有服务上的完整父扩展 native-abort 三项再次通过，证据 `/tmp/pi-sigma/responsiveness-9nar03xn/tmp/pi-sigma/native-abort-qyTe6h/result.json`；原生 ESC、reload 与关闭已中断孩子后仍仅一个 attempt、一次交付，没有父/子自动重启。压力测试两种界面各自也检查了父原生 ESC 后 2.5 秒无新增编排请求。
   - 测量保护：先建立唯一 editor 前缀并要求输入后的新画面；滚轮先退出 follow-bottom，再测逐次向上位移，避免新增输出与首个滚动相抵造成假失败。固定测试会话名排除 Pi 的自动命名请求；实际抓到的额外请求正文是 `Name this session from the transcript below`、不含工具，不是子 agent 重启。仅改 fixture，不关闭用户命名功能或削弱运行时中断策略。`test/responsiveness-probe.test.ts` 覆盖旧画面、缺回显及空/非法样本拒绝；C 观察器自测重建部分重绘。
   - 重放需 Python 3、C 编译器，以及 `--herdr-source` 指定源码中已构建的 libghostty-vt 静态库；不安装额外 Python 包。探针的配置、台账、scratch、claims 与 provider 均隔离；私有进程退出，测试早期失败留下的 12 个自建共享 scratch 和对应空/任务台账已在确认属主退出后移入各次 evidence 的 `reclaimed/`，未删历史文件。未重启用户服务或向用户现有 pane 发测试输入。
   - 边界：这是实际 WSL PTY → Pi → Herdr VT 输出测量，不是 Windows Terminal GPU / 中文输入法 / 任意负载的验收。computer-use 技能明确禁止自动操作终端应用，本轮未绕过它做 Windows UI 注入；不据此声称所有卡顿来源已被排除。

### 7.3 Herdr 当前输入缺陷修复、安装与验证（2026-10-18）

这些已完成项不等于 §8.2 的历史事故已唯一归因；下列 PID/hash 均为当次安装或验收快照，本次整理未重查进程。

- 2026-10-18 Herdr 源码修复已提交：`/home/oyxl/Projects/herdr` 的 `fix/input-forwarding-pane-close` 分支，`1ed6992b` 修复 confirmed keyboard 模式下延迟分片的 `ESC [ I/O` 焦点报告被拆成真实 Esc 与普通文本。只补齐 host report continuation 识别，不吞真人 Esc、不改 pane 关闭策略；`cd902658` 单独修正 WSL 的 OSC4 测试假设及服务尚未装好 signal handler 就发信号的测试竞态。两笔作者/提交者均为 `Codex <codex@openai.com>`。
- 三层回归覆盖生产 framer、client shell → pane encoder 及真实隔离 server/client PTY；最后一层使用两个独立子进程，确认延迟 focus 不注入 Esc、不误关 pane，真人 Esc 仍交给正确子进程，精确关闭一个 pane 不影响另一个。生产修复反向撤回时，framer/转发/真实 PTY 均已复现失败，恢复后通过。Linux `just ci` 全量 4033 项通过（另 14 项既有忽略），strict clippy、maintenance 与集成测试通过，docs contract 7 项通过；`just check` 的 Windows cross-lint 因缺 SDK 未通过，未擅自下载 SDK 或接受许可证，不宣称全平台门禁通过。
- **2026-10-18 已授权安装**：用户明确同意切换后，以 `just build` 编译正式 release 优化版（3m43s），原子替换 `/home/oyxl/.local/bin/herdr`；未安装 debug 版、改配置或重启后台。旧版备份 `/home/oyxl/.local/share/herdr/local-backups/focus-20261018-b3ta27/herdr`，SHA-256 `14d9e8bc8b4a9e0118d77c32266f76d461f09b40342eb23752960bd89f59929d`；安装版 SHA-256 `1e7bec0e22d147ff337c1afd17f283b82204a57c8f0aebc7b1cc8a4181bb05b7`，与 release 产物一致。版本号仍为 0.9.5，此为本地补丁，不冒充上游发布。
- 安装验收：备份旧版在独立 server/client PTY 中重现多发 `Esc [ I`（expected `[113,122]`，actual `[113,27,91,73,122]`）；release 产物及**实际安装客户端 + 备份旧版后台**均通过四项检查：split focus 不漏 Esc、真人 Esc 有效、精确关闭仅影响指定 pane、detach 不结束后台或剩余 pane。可复跑本机 `.local/verify-installed-focus.py <客户端路径> [--server-binary <后台路径>]`，新/旧混用证据目录 `/tmp/hfi-x5b_46bq`；只操作独立 socket 和测试自建表面，测试进程均已退出。安装后真实 `herdr status` 协议 22 / endpoint generation 1 兼容，原后台 PID 1064 与原客户端 PID 1063 未变，后台 executable hash 仍为备份旧版。
- **修复版已在真实客户端生效**：安装后旧客户端 PID 1063 退出，后续只读复核发现新的交互客户端 PID 174076（`pts/2`）；`/proc/174076/exe` 的 SHA-256 与上述安装版完全一致，确认不是仅替换磁盘文件。原后台 PID 1064 及旧 executable hash 未变，无需重启后台即可应用客户端输入修复。按用户“你来测试”的要求，现已以代理实测覆盖 Working/输出时按键与滚轮链路（§7.2 第 15 项），不再把此项只留给用户手动验收；不把进程 hash 或 PTY 测量冒充 Windows GPU/输入法及主观流畅度证明。历史三次关闭也仍未唯一归因。以后换客户端可用 `Ctrl+B` 松开后按 `q` detach，再运行 `herdr`，不是关闭 pane。

### 7.4 现有功能验收矩阵与历次门禁

角色默认单源、`/pi-sigma` 角色 tab 与会话临时覆盖已实现并完成下列验收。这里保留 2026-10-17 至 10-18 的历次证据，不把旧批次数字当作最新结果；最近一次代码验证见 §7.1i。
真实终端已覆盖生产角色面板各轴/范围/搜索/清除/遮盖提示与非角色标签，以及 Pi reload/new/resume/fork。完整生产父扩展另由 native-abort 夹具验收，不把只加载设置命令的角色夹具当作完整监督器证明。当时保留的并行测试入口改动已在 `2237567` 一并提交；不再作为未提交事项。

2026-10-17 后续回归已覆盖 runner 报告首尾空白、task/attempt artifact 的原始字节及恢复后的 status/harvest；历史旧 artifact 不改写。
历史上曾有一轮已授权的 `npm test` 在修复旧 Pi 类型 symlink 后通过 typecheck 与 696 单测（0 fail 0 skip，约 93s）——
那是**本轮角色改动之前的基线**，**不是**本次角色 TUI 改动的验证，不得当作本轮通过。

| 验收范围 | 已执行证据与边界 |
|---|---|
| 报告自由格式与 continuation | 真实 Pi 原文 hash、同文件续跑、三种正文及冷恢复通过；`child-prompt` / `task-manager.phase3` 验证 Task 保留、Conclusion 优先及有界摘录。历史 artifact 不重写。 |
| 自动 retry / fallback 交接 | 真实 fixer write→429→新 sibling，副作用保留、权限及 Task 不变；`model-fallback` / `task-manager.phase1` 验证有界未验证摘录、总预算及 follow-up 不跨 attempt 重放。 |
| 可选 `self_report` | 真实三角色调用、无调用续跑 freshness、save/load/harvest 通过；`self-report-transcript` / `task-self-report` 覆盖分支、ESC、user、非法/过期声明及三出口，unknown 与 not_run 不混用，自报不充当独立验证。 |
| 守卫诊断 | 真实 `.env`/无 glob grep 拒绝及窄查询成功；`path-authorization` / `child-access-guard` / `fixer-exec` / `readable-text` / `report-card` 覆盖文件、symlink、scratch 与有界输出，未放宽禁令或将模式拒绝擅定为误报。 |
| 角色生成与旧 API 退役 | 生成漂移检查、`role-profile` / `no-blocking-dispatch` / `task-manager.phase1/phase3` 通过，覆盖未知工具、缺档案、取消、duplicate、retry/revive；无阻塞模型等待入口。 |
| 推荐与交互 | `live-waiting` / `live-alias` / `follow-up-presentation` / `task-manager.phase3` 验证权威等待稳定前置、显式目标、池外 resume 与“观察到≠处理过”；真实 live TUI 测试显示限长/切换/关闭，manager 展示记录明确模拟。 |
| 异步交付回归 | 真实完整父 main 原生 ESC、reload、子中断及唯一结果；`reload-lifecycle` / `parent-push-policy` / `lifecycle-safety` / `storage` 覆盖 collect/push、冷恢复、旧参数/台账及审计副本保留。 |
| 角色默认单源与迁移 | `role-default-migration` / `settings` 使用临时真实文件验证逐轴迁移、用户值优先、清除不复活、损坏不覆盖与写失败 warning；真实 TUI 默认设置经文件读回核对。不迁移用户真实配置作为测试。 |
| 每轴优先级与降级 | `role-override` / `role-dispatch-settings` / `model-chain` / `revive-model` 验证各轴组合、invalid 降级告警、只影响新计划及 resume 模型继承；真实角色 TUI 分别编辑 model/thinking。 |
| 会话临时覆盖生命周期 | 真实 Pi reload/new/resume/fork；`session-role-sdk` 直接使用已安装 Pi SessionManager 验证首 user 消息才落盘、冷恢复、持久清除、branch 导航不撤销、fork 复制旧 entry 但拒绝旧 owner、空会话无文件。异常/坏记录由 `session-role-settings` 回归覆盖。 |
| 角色 tab 交互 | 真实 Pi TUI provider/model 搜索、逐轴/逐范围编辑、来源与遮盖提示、只清所选角色且保留其他角色及非角色 tab；`sigma-role-ui` / `role-settings` 覆盖持久失败提示等不宜在用户终端制造的故障。 |

历史门禁（2026-10-17）：`node scripts/verify-test-temp-clean.ts` 完整执行类型检查、角色生成漂移检查与 **923/923** 测试，0 fail / 0 skip，约 131 秒；新增测试目录 0、共享 claim 0。安装登记与 `git diff --check` 通过。真实验收分别为 local 25 项、完整父扩展 native-abort 3 项、跨进程回收 3 项（路径见 §7.2），其私有 claim 均已清空，创建的已知表面均回收；没有启动付费模型、重启用户服务或清理历史 evidence 目录。§8.1/§8.2 的历史唯一根因仍缺证据，不标作“全部 BUG 已彻底修复”；§3 暂缓项及 §9.1/§9.2 已知取舍原样保留。

输入测量批次门禁（2026-10-18，早于 `2237567`）：新增输入测量防误判回归后，`node scripts/verify-test-temp-clean.ts` 再次完成 **924/924**，0 fail / 0 skip，约 161 秒；角色无漂移、typecheck、临时目录 0 新增泄漏、共享 claim 0 新增。第一次 924 项本身也全过，但资源快照与另一个实际 `node --test` runner（PID 181441）重叠，看到的三个目录随后自行消失；确认该 runner 退出后重跑得到上述严格门禁通过，没有修改忽略名单或把第一次误报当成 runtime 泄漏修复。§7.2 第 15 项真实压力/原生中断已跑通两轮；另在真实 Pi 已启动时对**私有验收控制器**发 SIGTERM，确认非零退出且自建 server/client 均退出（`/tmp/pi-sigma/responsiveness-6ig0aw5z`），测量保护单测再次 1/1。安装登记与 diff 检查通过。该次验收观察到用户原 server/client PID 1064/174076 与各自 executable hash 保持不变；这不是本文整理时的新进程快照。

**本轮不做**：§3 暂缓功能、沙箱实现/安装/探测；也不增加自动角色路由、嵌套、模型竞赛、复杂调度、新 dashboard 或通用 stalled/blocked 框架。当时用户授权待修 BUG 与现有功能验收；这些记录不构成以后自动运行探针、修改暂缓功能或操作现有 pane 的授权。

## 8. 历史原因未查实

以下保留的是事故事实、已修复的相关机制和缺失证据，不等同于仍可复现的已定位 BUG。不能用当前回归通过来补造当年的唯一根因。

### 8.1 V14：历史失败已找回，原事件的时钟变化仍无日志

- 2026-09-03 19:28 UTC 的原始 `run` 输出现已找回：`46.49006ms`，`test/stalled.test.ts:657`，`the interval must raise the marker on its own`，actual=false / expected=true；不是 teardown/disarm 断言。证据：home 会话 `2026-09-03T19-18-43-196Z_fe099172-f316-4127-bb78-4f220ba718db.jsonl` 的 entry `5ea88464`，对应 `npm test`。
- 当时等待函数用 `Date.now()` 的 3000ms deadline；`f36731e`（2026-09-05）已经将它改为计数真实 20ms poll，避免墙钟向前跳时过早返回。新增回归只替代墙钟、不替代真实 timer，确认 forward-step 不耗尽等待预算及未命中仍有界；原生产 interval 自行抬标/收尾测试保留并通过。
- 追加 12 次真实 interval 定向运行全部通过（与全量验收并发，无伪 timer 或手动刷新 marker）。能证明旧 deadline 存在早退机制且当前已防回归，但当时没有时钟轨迹，**不把该机制断言为历史事件唯一根因**。再失败必须保存完整 `✖` / AssertionError / actual / expected / at，而不是凭汇总修改生产逻辑。

### 8.2 2026-09-13 静默探针期间三次 pane 消失

2026-09-13 跑静默工具探针时，三个 attempt 全部以 `pane disappeared while the child was running`（`premature_exit`）收尾，
生命周期异常规律（≈5m20s）；attempt 1 还留下一条 22:02:44 的 ESC 中断证据，而那条不是我发的。
原排查曾考虑人为中断、claim 清扫误判或其他会话 sweep 越界；用户已否认手动操作，不能再按人为关闭结案。

- 2026-10-17 用户更正：**没有手动中断过**，不按人为操作关闭本项。已找回任务 `0a0e4527-7acb-42a1-9e14-ad6090712920` 的原始父 `sigma_result`（home project 会话 `2026-09-12T21-32-41-849Z_01a09789-6ff9-7025-bddd-bab7b465d160.jsonl`，entry `acf4d2c0`）：对应 pane `wZ:p2T/p2V/p2W`。
- 新证据：Herdr client log 在 `2026-09-12T22:02:44.015906Z` 起记录多次 `raw_input: flushing lone escape after input timeout`，约 40ms 后首子会话 `04199e4b...` 的 `run` 变为 aborted（SIGTERM，276304ms，timedOut=false）；原调用明确传了 timeoutSeconds=600，不能再归为默认 300s wall。该日志支持终端输入解析/转发链路嫌疑，但不含目标 pane ID，**不能单凭时间接近证明 ESC 唯一来源，更不能解释三次关闭**。
- 当前生产回收路径已通过 §7.2 第 14 项真实跨进程/双工作区验收，旧探针 prefix 清理漏洞也已修复；缺少当时 server 端 tab.close/退出原因日志，仍不能把其中任一机制写成历史事故唯一根因。现有 server log 不覆盖该时段，不能假装历史问题已彻底结案。
- 历史归因边界：这次 focus continuation 回归来自上游 `898f733f9`（2026-09-29），**不能用它解释更早的 2026-09-13 三次消失**。Herdr 关闭链路中未发现通用的约五分钟活 pane 回收器；agent 启动期限仅更新托管元数据，不能等同于 pane 自动关闭。现有回归证明当前输入缺陷已修，不补造历史关闭原因。

后续输入修复、安装与回归见 §7.3；再次发生时须保留目标 pane、时间、关闭来源及 server/client 日志后重新立项，不能重复套用缺证据的历史推测。

## 9. 已知风险与取舍

本节不是已完成加固清单，也不因单测通过而消失；是否改变边界必须单独决定。

### 9.1 fixer 执行权限：尚无内核级隔离

1. **fixer 的 `run` = 本用户的全部权限**：`node <自造脚本>` 以完整 OS 用户权限运行，删写根外的路径、读 `auth.json`/`.ssh` 都不受 read/write roots 约束（`npm`/`git`/`herdr` 走 argv 白名单，其中 `npm` 已注入 `--ignore-scripts` 关掉 `pre*`/`post*` 生命周期钩子——hook 串由 shell 解释，这是 2026-09 收紧的一处）。
2. **`run` 只挡 `~`/HOME 形态的读取**，挡不住绝对路径指向真实 home（`cat /home/oyxl/.pi/agent/auth.json` 仍可读）——同样等 §3.1。
3. **fixer 不得只吃不可信文本执行任务**：外部 issue/PR/网页正文不能作为任务的唯一输入；要碰就先拆成"先审后改"，或等沙箱。
   理由就是第 1 条：它的执行面等于我的执行面。

### 9.2 tab claim 围栏的四个残余窗口（故意留下，别"顺手修"）

1. spawn 与 claim 之间：claim 在 tab 创建之后才落盘，此期间 tab 是 `unclaimed` → 可被关（此刻孩子还没起，危害有限）。
2. 台账落在共享可写的 `/tmp`：同用户任何进程都能改。**围栏是防误杀的礼仪，不是访问控制。**
3. `openSessionTab` 的 `|| process.cwd()` 兜底不在同源化路径上（view-only、无写面）。
4. 全局 tab 清单"非空但不完整"时，可能误判个别 tab 已消失而删掉它的 stale/expired 登记。
   这是取舍不是遗漏：`mine`/`owned-live` 永不删（动不到活父进程的围栏），真消失的 tab 也不再需要登记；
   根治要给 claim 加 workspace 字段，**已判定不做**。

### 9.3 备份与恢复的单点风险

残余风险：只有一个 owner、无 fork、无第二份；加固办法是推第二个 host（maxwell 需开机）或开 Actions artifact。

这是原交接记录的风险判断，本次未检查第二 host、远端权限或新备份。当前提交与同步状态应按 §1.2 现查；正常推送 main 不等于建立异地第二份备份。
