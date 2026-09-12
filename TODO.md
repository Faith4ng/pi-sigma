# TODO

以代码现实为唯一事实来源。每条必须带证据（文件:行）；完成即删除该条，不留划线尸体。

## 交接（从这里开始）

**一分钟对齐**
- 仓库 `/home/oyxl/Projects/pi-sigma` · 分支 `main`（原 `feat/phase-2-interaction-revive` 已不在本地/远端，本地另留 `archive/phase-one`；上游 `origin/main`）·
  开工前先 `git status --short`（本文件自己就经常是脏的，“工作区干净”这种描述只对写下它的
  那一刻成立）
- 领先量/备份量一律现算，别抄本文数字。**坑在本机踩过**：`origin/main..HEAD` 是“分支领先主干”，
  不是“未推送量”；本分支的未推送要对着自己的远端对应分支算
  （`git rev-list --count origin/main..HEAD`，现在上游就是 `origin/main`）——差点把 44 当成
  “44 笔没备份”，实际只有 2。tag 同理：`git ls-remote --tags` 对 annotated tag 每个出两行，
  数出来翻倍属正常。
- 一级备份 = 私有远端 `origin`（`https://github.com/Faith4ng/pi-sigma`）：每个里程碑
  `git push origin --all && git push origin --tags`；`~/backups/*.bundle` 只是同盘双保险，不算离盘
- 部署（细节见 §部署）：本仓库以 **pi path source 包**安装（`~/.pi/agent/settings.json` →
  `packages: ["../../Projects/pi-sigma"]`），入口 `runtime/main.ts`；pi 直接引用仓库目录、不复制。
  **含义：改 `runtime/` 立即是"新孩子"的代码，而"已加载的父会话"仍是旧模块——两者可以不同步**
- 当前闸门（**只信现场，不信本文数字**：本节原写“重新锚定到 `0d03ce5`、`npm test` 396/396”，
  几天后 HEAD 就到 `e294207` / 456 项——这就是把数字写进文档的下场。跑下面这些命令拿现场值）：
  `npm test`（typecheck + 全部单测）· `npm run verify:test-temp-clean`（真实 `/tmp` 台账零泄漏）·
  `npm run verify:install`（path source 包登记无重复加载）· `npm run probe:pane`（含 `env tab reclaimed` 与
  `no leftover sigma tabs` 两项，前者钉保留期回收、后者钉孤儿 tab 清扫在真 herdr 下成立）·
  `npm run probe:blocked`（herdr 会抢跑 `done` 而任务仍存活——`PI_SIGMA_DONE_GRACE_MS` 存在的理由）·
  `npm run probe:stalled:ab`（双臂 A/B：`rescued` 必须不被抬标、`unrescued` 必须在窗口内抬标；
  单臂 `probe:stalled` 只是正向）· `npm run probe:interrupt`。
  **两条“探针曾静默脱节”的教训**：① fixture 必须把父代理意图写进 brief——裸“数到 1200”会被孩子当成
  “纯输出、不属于只读检查角色”而拒绝（14.7s 交拒绝报告），预算内从未出现长静默 → 4 条断言假失败
  （教训留在 `scripts/probe-stalled.ts` 的 docstring 里）；② 预算带必须**明显小于 ~20s**：单个回合被
  provider 输出上限封死（实测 4200 数 = 22.8KB / 21s，把目标提到 20000 反而 11s 就收）。

**接手后前三个动作**
1. `/reload`——**父侧模块的改动只在 reload 后对新派发的孩子生效**（子侧每次 spawn 都重新加载，改完即生效；
   已加载的父会话仍跑旧模块）。混态下新派的孩子会拿到旧 header（已知无害：守卫与工具读同一个基准，不会错位，
   只是 workspaceRoot 不发力）。cwd 同源化（`dc62597`）就是典型的“只在父侧生效”的一笔。
2. 派一个极小 explorer 孩子，肉眼确认结果卡（折叠 = 头 + 5 行、tab 标签取 taskId **前 4 位**）
3. 之后：改码先 `npm test`；碰 pane/herdr 通路再加 `probe:pane`；碰等待通路加 `probe:blocked`

**open list（2026-09-13 重写）**——原 `doc/` 的三份设计/审计文档已删，其中仍活着的条目全部并进本节与
§决策留档（要读原文走 §历史文档 的 git 命令）。上一版这里写“已收口、无可排期的实现工作”，那是错的：
它漏掉了只存在于 `doc/` 的两条实现线。以下按“能不能现在就开工”分区，别再把整节当“无事可做”读。

可排期（有设计、有判据）：
- （**当前为空**：两条都已处置——bwrap 沙箱进下方“暂缓”，provider bridge 选了 (b) 并已删除死管线。）

已决定暂缓（保留设计、写明触发条件，别重新论证一遍）：
- **bwrap 沙箱（fixer `run` 的内核级边界；1–2 天）**：2026-09-10 拍板**现在不动工**。原设计文档
  （`doc/pi-sigma-run-sandbox-design.md`）已删，仍有效的内容全在本条。
  理由：fixer 目前只跑本仓库/自有代码，触发路径不存在；成本大头固定（wrap spawn + 证明本仓库 `npm test` 在沙箱内仍跑通 +
  降级标注 + 7 个探针），另加长期税：每次 fixer 验证都从 namespace 过，多一类“工具坏了”式沉默故障——herdr socket 那次就是预告片。
  **任一条件成立就开工**：① 出现常规的“让 fixer 改/验第三方仓库”任务；② fixer 任务必须以外部 issue/PR/网页文本为主输入；
  ③ 任何一次真实越界（脚本写到 workspace 外、意外删除、报告带出敏感内容）。
  **要挡什么（现状已核实）**：T2 用绝对路径仍能读真实 home（`~/.pi/agent/auth.json`、`~/.ssh/id_*`、`~/.config/gh/hosts.yml`）——
  B 阶段只挡相对/`~` 形态；T3 网络无限制；T4 脚本可写 workspace 外（path guard 只管 read/write 工具，管不到 `run` 内的脚本）；
  T6 可读其它项目与 `/mnt/c`。T1（env allowlist）、T5（进程组回收 + `/proc` starttime 校验）、
  T7（`exec-policy` 已挡嵌套委派）已闭环。
  **开工时直接用这组建议值**（原设计 §5 六条决策已先答完，按实测可调）：默认断网（`PI_SIGMA_RUN_NETWORK=1` 才放行并标
  `sandbox=net-on`）；最小 bind 而非 `--ro-bind / /`；不 bind `/mnt/c`；缺 bwrap 时降级执行并在结果头标
  `sandbox=unavailable`（`PI_SIGMA_RUN_SANDBOX=require` 则拒跑）；ro-bind 只自动收集 workspace 符号链接；
  bwrap 放最外层（`spawn("bwrap", [...bwrapArgs, "--", ...validatedArgv])`，`exec-policy` 保持纯函数）。
  **已实测的前提（省一天）**：本机 `/usr/bin/bwrap` 在、unprivileged userns 可用，`--unshare-net`/`--clearenv`/`--ro-bind`
  全工作（WSL2 `6.6.114.1-microsoft-standard-WSL2`）；node/npm 在 `/usr` 下，最小 bind 即可跑；不 bind `/home` 时
  真实 home 在沙箱内根本不存在（T2 直接消失）；**本仓库 `node_modules/@earendil-works/*` 是指向 `~/.npm-global` 的符号链接，
  最小 bind 会让 `npm test` 直接挂**——必须把 workspace 内符号链接的 realpath 逐个只读 bind 进去，这是硬性要求不是优化。
  集成点：`runtime/child/fixer-exec.ts`（探测 bwrap、组装 bind 列表、spawn 包装、结果头标注）；`exec-policy.ts` 保持纯函数，
  最多新增“本命令是否需要沙箱”的判定；`path-policy.ts` 复用 `ensureDirectoryWithoutSymlinks`，可能新增“workspace 符号链接
  realpath 收集”纯函数；新增 `test/fixer-sandbox.test.ts`，七条探针：S1 凭证不外泄 / S2 HOME 掩蔽（沙箱内 `cat` 真实 auth.json 得 ENOENT）/
  S3 网络默认关 / S4 workspace rw 而外部只读 / S5 **本仓库 `npm test` 在沙箱内跑通（最小 bind 方案的守门人）** /
  S6 超时或 abort 后 namespace 内无存活进程 / S7 降级路径标 `sandbox=unavailable`、`require` 时拒跑。
  不做的部分：seccomp 过滤、cgroup 资源限额、非 Linux 平台的原生沙箱（降级路径覆盖即可）。
  待实测的细节：`idle-run` 的 `setsid`（`~/Tools/scripts/idle-run:39`）与 `--unshare-pid` 的包装顺序（bwrap 内层还是外层）；
  超时语义不变（杀外层 bwrap → namespace 整体消失），但必须用 S6 证明。
  另注：沙箱会**放大“默认路径发现”类故障**——重定向 HOME 已经让 herdr 默认 socket 落空过一次（`8b24a87` 才修好），
  再切一刀后靠 `$HOME`/默认 socket 找东西的 CLI 会静默失效，这类路径必须逐个显式传入或 bind 回沙箱内，
  否则 fixer 的验证会以“工具坏了”的形式骗过报告。
- **provider bridge (a) 真接通**：只有当“必须以扩展注册 provider 才能工作”（例如带函数的 `registerNativeProvider`）
  且无法迁到 pi config 时才重新上桌；约束是形状可过边界、**凭据不可**。为什么今天不做：孩子其实共享真实 HOME，
  但扩展 provider 的凭据通常内联在扩展里，只桥形状无用；用户侧替代 = 把它配进 pi 自己的 config，不需要代码。
  死管线已删（决定 (b)），只剩守卫；**不要让孩子侧重新长出第二条写 `state_labels` 的通道**（那是 H5 的等待键独占的）。

**原硬化报告的遗留台账**（`doc/pi-agent-constraints-hardening-report.md`，已删）——P0：敏感路径全局 deny、`.git` 永久不可写、
`~/miniconda3` 永久只读已落地（A 阶段 `938bc1f`）；child 执行环境 fail-closed allowlist 已落地（B 阶段 `1a6afac`）；
“收紧 `run`”只落到 argv 白名单 + 进程组回收，**“任意 `npm script` = 一次 shell”按已知边界保留**（§环境硬约束）。
P2（中文报告、注释英文、最小动作、不主动搜敏感文件、不编造验证结果等语义规则）**故意留在 prompt 层**，不进代码。
**两条 P1 建议未做也未曾拍板**（别当成待办，除非先写设计）：① `subagent.timeoutSeconds` 改 required——不做的理由：
缺省 1800s 本身就是护栏，而“必须显式传”适合写进任务书（本文 §环境硬约束就是这么要求的）；
② 强制长命令走 `idle-run`——同理，靠任务书 + `probe:*` 的 fixture 纪律，而不是 runtime 嗅探命令串。

等外部条件（无法人为触发）：**当前为空**——Step 4 已于 2026-09-10 自然验收收官
（任务 `874055b8`：attempt 1 在 `openai-codex/gpt-5.6-sol` 上 `Error: fetch failed` → `index: 1`、
`modelAdvances[0] = { class: "transport", from: openai-codex/gpt-5.6-sol, to: tier 2 }` → attempt 2 在 tier 2 上
completed，推送首行 `[model fallback] …`）。

上一里程碑（pi 0.85 升级审计 + 孩子会话 cwd 同源化 + 基准自检）已闭环：
`dc62597` / `b4f2615` + 验收一笔，`npm test` 216/216、`probe:pane` 20/20、真派发路径已复验。
结论与理由全部写进 §决策留档。

其余为决策记录（以各自章节为准）：
- §未验证：V4b（socket 断线重连/事件丢失）、V11（超长报告 jsonl）、V12（`blocked-bridge` 只测过 `confirm`；
  它引用的上游 dist 快照已在 0.85.0 重验通过，见 §决策留档）
- §P3：H4（`⏸` 该不该在 `/live` 里优先跳转——纯体验，需先拍设计）
- §围栏的已知残余窗口：spawn→claim 落盘之间、台账在共享 `/tmp`（**礼仪而非访问控制**）、
  `openSessionTab` 的 `|| process.cwd()` 兜底（`pane-runner.ts:738`，view-only 无写面）、全局清单非空但
  不完整时 prune 可能误判消失（取舍），均为故意保留

**环境硬约束（违反就是浪费下一位的时间）**
- bash 工具 120s 硬顶（`bash-timeout-guard` 扩展注入）。跑测试/探针一律
  `~/Tools/scripts/idle-run <idle> <max> -- cmd`，**两个数都要显式传**（脚本里 `MAX` 省略即 `0` = 无墙钟上限）
- 派子代理必须显式给 `workspaceRoot`（cwd 常在 `~`，会被拒；**`resume` 同样要传**）+ `timeoutSeconds`。
  模型不再是“不要钉”：H3b/H3c 已让角色档案钉默认模型并支持 `modelFallbacks`，显式 `model` 领链但不关链（Q3=留，
  见 §决策留档 H3c）；实测 `opencode-go/glm-5.3` 不可用且是**挂起**而不是报错（会吃满墙钟，2026-09-10）。
- fixer 的 `run` 里 herdr 读数已修（2026-09-10）：`run` 把 `HERDR_SOCKET_PATH` **只**转给它自己启动的 `herdr`
  （`npm`/`node` 拿不到），否则沙箱 HOME 让客户端去 `<scratch>/run-home/.config/herdr/herdr.sock` 找、报
  `server_not_running`；同时把 `herdr tab close` 从孩子的 argv 白名单里移除（裸 CLI 关 tab 会绕过
  `runtime/herdr.ts` 的 claim 围栏，而孩子不拥有 teardown）。
- 本地 `rm` 禁用（只输出命令由用户执行）；`/home/oyxl/miniconda3` 只读；网页正文用 `websearch` / `agent-browser`，不用 curl
- **但上面这三条只约束“模型手里的工具”，不约束 fixer 的 `run`**（2026-09-10 留档，它容易被当成“已加固”）：`run` 是 argv 白名单，可是 `npm run <任意 script>` 就是一次 shell
  （全局 `AGENTS.md` 自己就记着这条旁路：`pretest` 会跑、npm 用 shell 解释脚本串；`node <自造脚本>` 能删写根外路径），
  所以 **workspace 自带的测试脚本拿的是本用户的全部权限**：`miniconda3` 对它们不是只读、`auth.json`/`.ssh` 对它们不是禁读、
  `rm` 对它们不是禁命令。这不是待修的 bug，是**已知边界**；要变成内核级约束得靠 bwrap（设计已留档，见 open list 的“暂缓”项）。
- **fixer 不得只吃不可信文本执行任务**：外部 issue/PR/网页正文不得作为 fixer 任务的**唯一**输入，要碰就先拆成“先审后改”（搭子审查），
  或等下面的沙箱到位。理由就是上一条：它的执行面等于我的执行面。
- `git commit` 必须先经用户确认，message 用英文 conventional commits；**做完一条 TODO 就删该条，不留删除线**

**五条已付费的教训（重读比重新踩便宜）**
1. herdr 线上事实见 §herdr 线上事实——尤其 `pane.report_agent.message` 不在线上、
   `blocked` 释放沿可以产生 `done`（这就是 V13 的成因）
2. "渲染出来的卡片文本"和"模型正文里引用卡片文本"不是一回事，grep 的首个命中不是证据
3. 协议字段是否存在要看实测，不能因为 runtime 读了它就假定有生产者（`state_labels` 曾被读了很久而无人写）
4. 等待态绝不能终局化一个活孩子（V13 的全部教训）；通常 `done` 有宽限而 `idle` 无宽限，但 transcript 一旦新增结构化中断证据（generation 的 assistant `stopReason:"aborted"`，或 tool 的 `toolResult.details.status:"aborted"` + `aborted:true`；父工具或真人 ESC 都一样），run 级中断证据会同时挂起 live pane 的 `idle|done`，直到打断后的真报告
5. 未复现的"偶发 fail"不改测试（V14）：先保住 `✖` 块全文（`AssertionError`/`actual`/`expected`/`at`）再动手

## 决策留档（已闭环，只留理由，不是待办）

fixer `run` hardening 已闭环：`runtime/child/fixer-exec.ts` 以独立 process group spawn，timeout/abort/normal
close 都按 `SIGTERM → 5s → SIGKILL` 回收 group；pgid 在 leader 退出后仍存在，所以 close 时立即 reap（PID
reuse 仅有理论窗口），Linux 另 best-effort 跟踪并杀掉主动 `setsid()` 的 descendants。环境改为 fail-closed
allowlist，只继承 `PATH`/`USER`/`LOGNAME`/`SHELL`/`TERM`/`LANG`/`TZ`/`CI`/`LC_*`，并固定 scratch
`HOME`、`TMPDIR`、npm cache 与禁交互 Git/npm 变量；`PI_SIGMA_RUN_ENV_ALLOW` 只接受 parent 中存在的 benign
名称，credential-like 名称硬拒。`HOME` 每进程解析一次：有 `PI_SIGMA_SCRATCH_ROOT` 就用其 `run-home`，否则
在 system temp 下 `mkdtemp`；home/.npm 均逐段拒 symlink 且为 0700。`TMPDIR` 取 `HOME` 的**兄弟目录**
（`<scratch>/run-home-tmp`）而不是 `$HOME/tmp`：`safeTempRoot()` 禁止 temp 位于 `homedir()` 内，放进去会让
本仓库自己的 suite 在 hardened `run` 里报 `system temp directory resolves inside ~`。代价是 child 不再读取真实
`~/.npmrc`，npm cache 会 cold start；它只能挡 `~`/HOME-based 读取，**不能挡 absolute path 指向真实 home**，
后者留给独立 sandbox 设计，不在本项实现 bwrap。

孩子文件边界 hardening（scope A）已闭环：`runtime/child/access-guard.ts` 对路径的任一 segment
case-insensitive 拒绝 `.env`、`.env.*`、`*.pem`、`*.key`、`credentials*`、`secrets*`、
`*.sqlite`、`*.sqlite3`、`*.db`、`*.log`、`id_rsa`、`id_dsa`、`id_ecdsa`、`id_ed25519` 与 `.ssh`，
读写同禁；既有 regular file 的 read 另只 sniff 前 256 bytes 且 private-key header 必须从 first line
开头命中。坚持 first-line-only 是为避免报告/文档把 key marker 当作 prose 引用时误杀——
真实报告与 fixture 都会把 key marker 当 prose 引用（`test/child-access-guard.test.ts:374` 的
“prose marker 在文件后部 → 放行”用例就是钉这个），必须仍可读。递归搜索保留原有 pattern
路径逃逸检查，并要求目录 `grep` 提供 narrowing `glob`；`grep`/`find` 的 catch-all（去掉
`* ? / . { } [ ] ! ,` 后为空）或能选中上述敏感名的 pattern 一律拒。代价是过去方便的 unglobbed
recursive grep 不再可用，孩子必须传如 `*.ts` 的 glob 或搜索 specific file；这是防止 pi 内建 `rg --hidden`
遍历敏感文件的刻意 usability trade-off。`runtime/path-policy.ts` 同时规定任何 `.git` segment 永久不可写，
`~/miniconda3` 及 `PI_SIGMA_WRITE_DENY_ROOTS` 扩展根永久 read-only；write assertion、authorized write root
与 workspace resolution 三处同判，显式授权不能覆盖禁令。

审计基线：V2 主干（pane 后端、4 工具面、push 交付、stalled 只报不杀、pane resume）与 E1-E8 全部已实现；
P0 stale-ctx 崩溃已修（`8787834`）；tab 身份已统一到 taskId（`c39669e`）；P1 两条已收口（stalled 判定加活体门 isChildAlive，pane 查 tab）；
P2 两条已收口：推送被抑制（session 切换）时经 `runtime/push-notify.ts` 发一次性 herdr 桌面通知指向
Job Board（去重 + notify 注入 + 静默降级）。
H3 角色档案已落地：`runtime/agents/<role>.md`（frontmatter `tools:` + 正文话术）每次 attempt 由
`runtime/role-profile.ts` 无缓存加载，manager 解析一次经 `ChildRunOptions.profile` 同源驱动
`--tools`、`PI_SIGMA_ALLOWED_TOOLS`（child access-guard）与 prompt 档案正文；
组装顺序固化为 envelope → 档案正文 → 代码注入的 `CHILD_DISCIPLINE` 纪律条款（`ROLE_INSTRUCTIONS` 降为内置 fallback）。
决策：档案只管软的（tools + 话术），代码管硬的（`childExtensions()` 扩展 + 权限根不进档案）；
失败两档：文件缺失 → 内置 fallback + 一次性 stderr 提示，frontmatter 损坏/未知工具 → 拒绝 spawn，
任务以 `markUnexpectedFailure`（"manager failure"，不新增失败类别、不自动重试——静态配置错误重试无意义）终态化。
H3b 角色默认模型已落地：档案新增可选 `model:`（必须全限定 `provider/id`，本机 `qwen3.8-flash` 在两个 provider
下重名，裸 id 一律拒），优先级 `显式 model 参数 > /pi-sigma 覆盖 > 档案 pin > 继承父会话`
（`runtime/model-default.ts` 纯函数；覆盖层是 2026-09-13 加的，见本文件末尾 H3c 的“一层覆盖”段）。
与 `model` 参数不同，pin **在派发前查表校验**（`modelRegistry.find()` + `hasConfiguredAuth()`），不通过则回退父模型
并在派发结果里发声（不静默降级）。决策理由：`pi` 对不认识的 model id 只在首请求 401、**退出码仍为 0**，
事后拿不到失败信号，只能事前查；自动的运行时故障回落（provider 当场挂/配额耗尽）故意**不做**——信号不可靠且易重试风暴，
沿用 `resume` + `model` 的人工换模型路径。已端到端实测（嵌套会话，父 qwen3.8-flash）：孩子 transcript 记
`model_change opencode-go/omen-alpha`；改坏 pin 后返回体明确报 "pin was dropped … inherits the parent model"。
已知缺口：`wait=true` 分支返回报告正文，正向情况不显示 "on model X"（仅 pin 被丢弃时附 notice）——**H3c 已补齐**：
阻塞分支现在也输出 `ran on model X`，多顺位时附同一句 chain 行。
H3c 模型降级链已落地（Step 1+2，2026-09-10，`npm test` 387/387）：**设计文档已删**（原文取法见 §历史文档），
留档规格就是本节；逐文件实现与测试在 `runtime/model-chain.ts`、`runtime/model-default.ts`、`runtime/role-profile.ts`、
`test/model-chain.test.ts`、`test/model-fallback.test.ts`、`test/role-profile.test.ts`、`test/revive-model.test.ts`。
触发重议 H3b 里“自动的运行时故障回落故意不做”的是硬证据：
`openai-codex` 端点在 24h 内两次以 `Error: fetch failed` ×4 + `Retry failed after 3 attempts` 挂掉
（09-09 `f6d7a03e`、09-10 `ba6e8ada`，后者 0 token 产出）；当时的恢复全靠人工 `resume` + `model` 覆盖，
而“为什么换、换成什么”没有任何落痕。重议后旧论据被收口成硬约束：信号不再靠猜——失败文本由 runner
自己捕获（`pane-runner.ts:1692` 的屏幕尾），分类器只扫 `Error:` 前缀行且**报告非空即不分类**；
风暴被三条挡住：顺位 ≤3、一次推进消耗同一 attempt 预算、revive 永不自动推进。已拍板：三角色都写
`modelFallbacks: parent`（Q2=yes）；显式 `model` 领链但**不**关闭链（Q3=留），`resume` 覆盖按“重新锚定”
处理；不加显式第二强模型（Q5=no）。**Step 4 已自然验收（2026-09-10，任务 `874055b8`）**：attempt 1 在 pin `openai-codex/gpt-5.6-sol` 上撞
`Error: fetch failed` → 链自动推一档（台账 `index: 1`、`modelAdvances[0] = { class: "transport",
from: codex, to: deepseek/deepseek-flash }`）、attempt 2 在 tier 2 上 completed，推送首行 `[model fallback] …`。
同批把设计附录 B 的 provider bridge 死管线**删除**（决定 (b)：孩子其实共享真实 HOME，但扩展 provider
的凭据通常内联在扩展里，只桥形状无用；守卫保留，用户侧替代 = 把 provider 配进 pi 自己的 config）。

降级链的硬约束与不做清单（原文已删，这里就是唯一版本）：
- **C1–C12 硬约束**（每条都有代码机制 + 测试，不是文档承诺）：顺位 ≤3、档案 `modelFallbacks` ≤2（`MAX_MODEL_TIERS`/
  `MAX_MODEL_FALLBACKS`，解析期 throw）；推进复用同一次 `continue`、**不新增 attempt 预算**；同一模型在一个任务里最多试一次；
  孩子的报告正文**永不**参与判定（分类器只吃 `stderr`/`error`/`failureKind`，`report` 非空直接 undefined）；
  revive / continuation 永不自动推进；推进必须先落库再 spawn；换模型不得改变权限/工具/prompt；
  `PI_SIGMA_MODEL_FALLBACKS` 只是**上限**（`0..2`，`off` 彻底关，非法值 = 未设 + 一次性 notice，不 throw）；
  没有 `modelFallbacks` 的角色行为逐字不变。
- **推进的九条触发条件**（全部满足才推进）：有声明且未到链尾；attempt **未产出报告**且未取消；`failureKind` 在白名单；
  分类器命中 `quota`/`auth`/`transport`；非 revive；`runAttempt < maxRunAttempts`；目标模型本任务没试过；env 未关闭；未 abort。
  判定顺序：**先判 provider 推进**（条件齐 → 换顺位 + `continue`，绝不在同一个当场挂的 provider 上重试 = 风暴），
  否则落回既有 `canRetry`/终态逻辑。
- **不做清单（别重新提议）**：不并行赛马、不按成本/延迟路由、不做跨任务记忆；报告非空不换；
  `wall_timeout`/取消/权限拒绝/档案损坏不换（换了也不解决）；revive 不推进；**不给孩子任何“我的顺位”信息**；
  不新增失败类别（推进是 sibling attempt，不是新终态）；不改 `model:`/`--tools`/权限封套/重复指纹
  （`makeDuplicateFingerprint` 不看 model）；不加任何由**孩子输出**驱动的自动化。
- **已接受的取舍**：`createTask` 用 `structuredClone` 存 plan（防“复用一个 plan 提交两个任务”时 `index` 串位）；
  推进 persist 时 `status` 仍 `running`（此间崩溃 = orphan，与既有 attempt 崩溃语义一致，不另设状态）；
  阻塞分支（`wait=true`）对所有调用多出一行 `ran on model X`——这是有意修的 H3b 缺口，不算 C12 的“逐字不变”范围。
- **一层覆盖（2026-09-13，`e294207`）**：`/pi-sigma` 面板写 `~/.pi/agent/pi-sigma.json` 作为用户级覆盖，
  实际优先级 = 显式 `model` 参数 > `/pi-sigma` 覆盖 > 档案 `model:` > 父会话；覆盖每次派发现读（存盘即对下一个孩子生效，
  不需要 `/reload`），覆盖项没过 spawn 前的 registry 校验时**大声丢弃并回落到档案 pin**（不是直接落父模型），
  配置文件坏掉 = “无覆盖” + 派发结果里一条告警，绝不让派发失败；`model` 与 `thinking` 是两条独立轴，
  覆盖只替换它点名的那条（面板键位见 README §`/pi-sigma` 角色覆盖）。
**rpc 后端已彻底删除**（pane 是唯一后端）：无 herdr 环境时 subagent 派发直接返回清晰拒绝
（`subagentDispatchBlocker()`，`runtime/pane-runner.ts`），不再有 headless rpc 自动 fallback；
`idle_timeout` 失败类别随之移除（旧台账由 `StateStore.load()` 宽容映射/丢弃），
墙钟 `timeoutSeconds` 是唯一超时兜底。
H2 结果卡已落地：`runtime/report-card.ts` 为纯数据模块（不 import pi/pi-tui，24 条单测），`runtime/main.ts` 给
`sigma_result`/`sigma_stalled` 注册同一渲染器；折叠=一行头 + `PI_SIGMA_CARD_LINES` 行报告（默认 5，限定 1-20），
ctrl+o 展开**完整**报告（展开态不再重复折叠行，折叠是展开的前缀）；`content`/`details` 契约未动，
渲染异常一律回落纯 `Text(content)`。常驻 widget（`ctx.ui.setWidget`）明确不做。
librarian 网页工具卡片已对齐 `read` 风格：`web_search`/`web_fetch` 的 `renderCall` 显示调用行
（`web_search "query"` / `web_fetch <url>`），`renderResult` 折叠且非错误时返回空 `Text`、展开才渲染全文
（`runtime/child/librarian-tools.ts`，`test/librarian-tool-card.test.ts` 3 条）。触发缺陷：旧 `toReadableText()`
把整页/紧凑 JSON 的空白压成一整行，而 pi 的折叠回退按**逻辑行**截断（`FALLBACK_PREVIEW_LINES = 10`），
单行永远截不掉，卡片会把最多 300KB 正文全铺出来（实测单行 6.3KB → 70 行且无 "more lines" 提示）。
修复顺带把该函数拆成 `runtime/child/readable-text.ts`（纯模块、无 pi import）：保留块级标签换行、
行内空白折叠、超长行按 160 字符硬换行，这条修的是给**模型**的正文可读性（`test/readable-text.test.ts` 9 条）。
主 pi 扩展 `~/.pi/agent/extensions/websearch.ts` 的 `websearch`/`webfetch` 同步为同一套渲染逻辑；两套工具是
并行实现（孩子走 `--no-extensions` + `-e librarian-tools.ts`，不加载主扩展），无法字面继承，只保证逐字一致。
P1 已清空：除上述两条，`resume` 忽略 `model` 覆盖也已收口——`ReviveRequest.model` 由 `revive()` 在非空且与
`task.model` 不同时覆盖并 `persist`（未传即沿用旧模型，行为逐字不变），`main.ts` 透传 `params.model` 且
providerBridge 按**生效模型**捕获；provider/配额类错误（`looksLikeProviderQuotaError`，不新增失败类别）在
终态报告与 resume 失败通知里追加“传 model 覆盖后重试 resume”提示；`makeDuplicateFingerprint` 只用
role + 客观文本 + 权限根，model 不参与指纹，所以覆盖既不扰重复派发守卫也不碰权限封套校验。

0.85 升级审计已闭环：**两条上游修复对本仓库都是 no-op，但顺带挖出一个既有缺陷并已修**。
`#8627`（内置工具改用 `ctx.cwd`）无可观察差异——工具创建时闭包 cwd 与 `ctx.cwd` 本就同源
（上游 `agent-session.js:145` `_cwd = config.cwd`、`:2191` `createAllToolDefinitions(this._cwd)`、
`main.js:799` 传 `sessionManager.getCwd()`），新写法 `ctx?.cwd || cwd` 两侧等值；`#8552`
（skills 在 bash-only 时可用）亦无影响——新门控 `system-prompt.js:14` 取
`["read","bash"].find(...)`，三角色 profile 全含 `read`（与旧 `hasRead` 同结果），且孩子无条件
`--no-skills`。其余 0.85.0 变更实测：内建工具仅 8 个（bash/edit/find/grep/ls/powershell/read/write），
不与自定义 `run`/`web_search`/`web_fetch` 撞名；`--tools` 仍门控扩展注册的工具
（`agent-session.js:2110-2118`）；transcript 的 `toolCall` block 形状未变，`lastSettledReport` 判据照旧。

真缺陷（与 pi 版本无关，一直存在，且旧 harness 结构性测不到）：孩子的 session header `cwd` 被写成
`task.parentCwd`，而 pane 进程 cwd 是 `workspaceRoot`。pi 的 `SessionManager.open` 按
`cwdOverride ?? header.cwd ?? process.cwd()` 取值（`dist/core/session-manager.js:1216`；
`getMissingSessionCwdIssue` 只在目录不存在时才介入），于是孩子**全部内置文件工具在父目录树下解析
相对路径**，而受限 `run` 在 workspaceRoot 执行——fixer 因此会“改一棵树、验另一棵”，再按
`child-prompt.ts` 的契约报“已验证”。真机取证（fixer，workspaceRoot=`/tmp/sigma-085-probe`，
父 cwd=`/home/oyxl`）：`read "package.json"` → `resolves to /home/oyxl/package.json`；
`run ["git","status"]` → `exit=0` 且识别到 workspaceRoot 里的仓库。

修法（同源）：`task-manager.ts:1253` 的 `cwd` 与 `:1265` 的 `workspaceRoot` 都钉到已归一的
`fallbackWorkspaceRoot`（顺带消灭“原始相对 workspaceRoot 跨 herdr `--cwd` /
`PI_SIGMA_WORKSPACE_ROOT` / 权限根三处按三基准解析”），`fixer-exec.ts:65` 的 `run` 改取 `ctx?.cwd`
（原 `process.cwd()` 只是与 pane 启动目录巧合一致）。连带：header.cwd 一变，`/resume` 的 current
scope 必须豁免 sigma 管理的孩子行，否则 fixer 孩子从面板消失——规则下沉到
`live-policy.ts:111 isRowVisibleInCurrentScope`（无 pi-tui 依赖、可单测，沿用本文件开头的分层理由），
判据用 `row.managedTask`（源自父台账，不读 transcript 内容），`picker.ts:488` 调用。

回归钉：`test/workspace-cwd.test.ts` 5 条，harness **强制 parentCwd / workspaceRoot /
process.cwd() 三者互不相同**（`task-manager.phase*.test.ts` 的 `createHarness()` 令
`parentCwd === workspaceRoot`，缺陷正因此在旧测试下隐形）；单独回退 `task-manager.ts` 后其中 4 条
以 AssertionError 失败（已验证非空跑）。闸门：`npm test` 207/207 · typecheck 0/0 · `probe:pane` 20/20
· 端到端直驱 `runPaneChild`（`cwd === workspaceRoot`）的孩子 `read "package.json"` 成功落在
`/tmp/sigma-085-probe/package.json`。**生效前提：改的是父侧模块，须 `/reload` 后新派发才走新传参**
（已加载的父会话仍传 `parentCwd`）。

审计同时带回三条**经核实不成立或需降级**的候选，记下免得下一位重推一遍：

- **R4（`ls/grep/find` 省略 path 时守卫代填 `"."`，撞上 `legacyDir` 祖先 → 递归读被拦）已随同源化消解**：
  `assertProtectedReadPath`（`runtime/child/access-guard.ts`）的 `isWithin(target, protectedRoot)` 反向分支，
  过去会因 `"."` = `parentCwd` 而把 `<parentCwd>/.pi/sigma` 判成“遍历可枚举到受保护路径”；现在 `"."` =
  workspaceRoot，与父台账无包含关系。剩余形态（`workspaceRoot === parentCwd` 时仍拦）正是设计意图，不是缺陷。
- **R8（`main.ts` 的 runtime 缓存 key 只含 session 文件、不含 cwd）不成立**：
  `grep -rn "process.chdir" dist/core/ dist/main.js` 零命中（bundle 里的 `chdir` 字样属打包进来的第三方代码），
  pi 不在会话内改 cwd；上游 0.65.0 的 `createAgentSessionRuntime()` 在 `/new`、`/resume`、`/fork` 时重建
  cwd-bound 服务，而那时 session 文件一起变，故缓存 key 与 `ctx.cwd` 不会分叉。
- **C6（`runtime/child/exec-policy.ts:119-126` 的 `isWorkspaceScript` 是纯词法 `resolve`，挡得住
  `scripts/../x` 挡不住 `scripts/<symlink>/x`）降级为一致性问题，不是安全洞**：同一白名单已允许执行任意
  `scripts/*.ts`（即任意代码执行本就是授权面），且 §围栏 开头已写明“围栏是防误杀的礼仪，不是访问控制”。
  它与 `path-policy` 的 canonical 两套语义并存，值得在函数上留一句注释说明差异，但不构成提权。

本轮另两条尾巴按「最小侵入、不放宽默认」收口（用户拍板：`PI_SIGMA_WORKSPACE_ROOT` 改造而非删除；
symlink 误拦不放宽、只说清楚）：

- **`PI_SIGMA_WORKSPACE_ROOT` 由死投递改为一致性自检**：`registerAccessGuard` 首次 tool_call 时比对
  `ctx.cwd` 与该 env（`workspaceCoherenceWarning`，`runtime/child/access-guard.ts`），不一致就 `notify` +
  `[Pi Sigma security]` stderr **恰好一次**告警（会话内 cwd 不可变，已核实 pi 不调 `process.chdir`；
  realpath 也非免费）。只告警不 block——混态下的在途任务仍要跑得完。**接线本身有测试钉**
  （父侧 `childEnv` 仍发布该 key → 守卫真的读 → 只报一次 → 一致时完全静默），因为「函数存在」
  不等于「有人调用它」，正是教训 3 的镜像形态。
- **根内 symlink 误拦：保持 canonical 判定不放宽，改为让拒绝报文可操作**。`assertPathAllowed` 的
  `matched root: none` 分支新增 `symlinkOutboundHint`（`runtime/path-policy.ts`），专门识别
  「词法在授权根内、canonical 后被带出」这一种情形，报文给出 realpath 并提示可用 `authorizedPaths`
  显式授权。可操作性已实测：realpath 的文件本身或其父目录作为授权根都能放行。
  README §文件边界的两条硬规则 已同步该决策与其代价。
- **新增 `test/child-access-guard.test.ts` 9 条**：此前**没有任何测试直接测过** `guardToolPath` /
  `assertPathAllowed` 的判定结果。fixture 要点记下来：`canonicalExistingAncestor` 只 realpath
  **已存在的祖先**，所以末端 symlink 文件根本不是失败场景，必须让**中间目录段**是 symlink 才能复现
  `node_modules` 那一类误拦。两条反向实验（摘掉接线 / 摘掉 hint）各使对应测试 fail，确认非空跑。
  本轮闸门：`npm test` 216/216 · typecheck 0 real / 0 expected。
- **结果卡验收已做（孩子 `6098d1fa`），并纠正本文件一处错述**：交接节原写“tab 标签取 taskId 前 8 位”，
  实测标签是 `σ explorer·6098` = **前 4 位**（`paneRunTarget` 的 `label`，`pane-runner.ts:652`与 `:1000`；
  前 8 位是 `agentName`，属 herdr 侧标识、探针按它回收 tab）。报告 10 行全文无缺行；“折叠只显 5 行”
  属渲染层、不落 transcript，已由父会话操作者目视确认通过。静态读代码时 `paneRunTarget` 两个字段都读过，
  因被错述带偏就没怀疑——这条本身就是“肉验不能全代理给 grep”的代价。
- **V12 引用的上游 dist 快照已在 0.85.0 重验通过**：`dist/core/extensions/runner.js:280` 仍是
  `custom: (factory, options) => this.withUIPrompt("custom", undefined, ...)`——`title` 硬编码
  `undefined`，所以“`custom()` 永远只能归 `sigma:prompt`”的判断在新版本下继续成立，不必重开。

## P1 已清空：嵌套 pane 误杀已根因开除

子代理跑 `verify:pane:resume` 时连 3 次 `premature_exit`（attempt 存活 6min / 93s / 68s，均在脚本运行中）：
脚本收尾循环**无条件关掉工作区内所有 σ/✓/↺ tab**（`scripts/verify-pane-resume.ts:139`、
`scripts/verify-pane-manager.ts:173`、`scripts/probe-pane-runner.ts:113`、`scripts/probe-herdr.ts:216`），
且先 `owned.claimTab()` 自我授权绕过内存围栏；自 `c39669e` 起孩子的 tab 也带 sigma 标记，
于是“孩子在 `run` 里跑验收脚本”就会关掉**自己父会话**的 tab。判别证据：脚本进程（孙 pane）
活过了孩子的 pane ⇒ 是 pi 自身退出，不是外部关 tab（否则 SIGHUP 会连带杀脚本）。
修复是**一处围栏而非逐个改脚本**：`Herdr.assertCloseableTab()`（`runtime/herdr.ts` 的 `closeTab`/`closeTabAsync`）
查持久化 claim 台账，`owned-live` 且非本进程 → 抛 `owned_by_other_parent`；`mine`/`stale`/`expired`/`unclaimed`
行为逐字不变（父会话照旧回收自己的孩子、清扫照旧清孤儿），而四处脚本早已有 `try/catch /* not ours */`。
验证：3 条围栏单测（外国拥有拒 / unclaimed 放行 / own 放行）+ A/B 实测（同一脚本在主会话跑，
修复前把受害者 tab 清零，修复后受害者存活）。副产品：**子代理现在可以跑会开新 pane 的验收脚本**。

跟进收口的两处（同一个围栏的延伸）：
- 围栏曾可被**裸 CLI 绕过**：`scripts/probe-stalled.ts:565` 与 `scripts/probe-pane-runner.ts:73` 直调
  `execFileSync("herdr", ["tab","close"])`。现在走 `closeTabViaCli()`（`runtime/herdr.ts`）——同一归属判定，
  但不依赖内存围栏（跨进程场景本进程从未创建该 tab）。新增第 4 条单测钉住“裸 CLI 路径同样受限”，
  并把 `test/probe-stalled.test.ts` 的静态禁串改为禁 `herdr.closeTab(` 与 `"tab", "close"`、要求必须出现围栏助手。
- `probe:pane` 的“无残留 σ tab”检查原本把**别人家的活 tab** 当自己的垃圾（围栏生效后必FAIL），
  现按 `classifyClaim` 分区：只计入自己的/孤儿（stale/expired/unclaimed），外国活 tab 另行走 `[observe]`。

### 围栏的已知残余窗口（未修，故意留下）

- **spawn 与 claim 之间的窗口**：claim 在 tab 创建之后才落盘（`:940 → ` claim 行），此期间 tab 是
  `unclaimed` → 可被关。此刻孩子还未起，危害有限。
- **不是安全边界**：台账在共享可写的 `/tmp`，同用户任何进程可 unlink/覆写。围栏是防误杀的礼仪，
  不是访问控制。
- **`openSessionTab` 的 `|| process.cwd()` 兜底**（`runtime/pane-runner.ts:738`）不在同源化路径上：
  它取的是父进程 cwd（未必等于任何授权根）。view-only、无写面，暂留。
- **全局清单「非空但不完整」时仍可能误判个别 tab 消失**：`listAllTabs()` 成功且非空才会跑 claim 清扫，
  但 herdr 工作区收养进行到一半时清单可能暂时不全，个别 tab 被误判「已消失」而删掉其 stale/expired 登记。
  这是**取舍不是遗漏**：爆炸半径已被「`mine`/`owned-live` 永不删」限住（prune 永远动不到活 parent 的围栏），
  真消失 tab 的 stale claim 被删也无害（tab 已不存在、无人再需要它）；要根治需给 claim 文件加
  workspace 字段，已判定**不做**。

活孩子的 claim TTL 由 `childClaimTtlMs()`（`runtime/pane-runner.ts`）派生自本次 attempt 的墙钟预算
（`wall + FINISHED_PANE_TTL_MS + 10min`）。早期是黑码 24h，恰好与墙钟上限（24h）齐平，满额长跑任务
在后半段会失去保护。单测钉住“TTL 必大于墙钟 + 保留期”，且对 0/负/NaN 仍有正数兜底。

完成 tab 的回收不再只靠父进程内 5 分钟 timer 和“下一次 spawn”：扩展注册即异步、静默扫一次，
`subagent_status` 按 60 秒节流补扫；两者与 spawn fallback 共享**进程内**状态，新父进程仍会重新扫描。
本进程 teardown 后进入保留期的 tab 另登记在内存集合，由宿主正规的
`session_shutdown(reason: "quit")` 钩子同步尽力 close 并释放 claim；reload/new/resume/fork 与正在运行的
孩子不动。退出回收只 closeTab、不 `/quit`：报告此时早已落盘，后者只会多一次最长 30s 的同步 herdr CLI。
**不注册任何进程信号 handler**：pi 自己的 SIGTERM 路径要依次 await 扩展 shutdown、排空输入、恢复终端并
以 0 退出，抢先 `process.exit` 会截断整条优雅关闭。没有 daemon/setInterval。SIGKILL、断电、宿主崩溃收不到
shutdown，仍靠 claim TTL 过期后下一次扩展注册或 Job Board 读取按跨进程 claim 三态（owned-live/unclaimed
保留，死 owner 回收）处理。

清扫状态的成功判据是 `sweepDeadChildTabs()` **正常返回**：`herdr.available === false` 的空结果是完成的
no-op；snapshot/socket 抛错才是失败，且不置 `childTabsSwept`/`lastChildTabSweepAt`，让第一次 spawn 仍可同步
补扫。排队中只由 `childTabSweepPending` 去重，不能把“想扫”冒充“扫过”。

正常 TTL 与 quit 的 closeTab 失败都必须留痕但绝不能反抛：沿用 `reportSuppressed` 留 stderr 审计，同时走
runner 已有 `onProgress` → TaskManager `currentPhase` 持久化通道，让 `/tasks`/`subagent_status` 真能看到。
**只写 stderr 不算用户可见留痕**（与 role profile fallback 的既有决策一致）；留痕回调自身失败也只能再记
suppressed audit，不能打断 timer 或宿主的 terminal restore。**只有真实失败**（close 报错、退出时 herdr 不可用）
才保留 claim、留给后续 stale-owner sweep 重试；「herdr 已不再拥有该 tab」按**成功**处理，claim 当场释放。

这是 wJ:t25 bug 的修复：TTL 回收碰到已被外部关闭的 tab 时，`closeTab` 抛 `tab_not_found`，`closeLater`
判为清理失败、报了一行 suppressed audit 并返回 false——于是 `releaseTabClaim` 被跳过，claim 台账泄漏；
而 `sweepDeadChildTabs` 只遍历**仍存在**的 tab，这类泄漏**永远无法自愈**。现在 not-found 判定收拢在
`isHerdrNotFoundError`（`runtime/herdr.ts`，与读取侧 `get`/`getAsync` 同一判据、不会漂移），
`closeTab`/`closeTabAsync`/`closeTabViaCli` 共用同一条幂等路径：not-found 视作成功、不抛错，内存 owned
槽照旧释放、持久 claim 由 `closeLater` 的成功分支当场释放；真实失败（`owned_by_other_parent`、
`cli_failed` 等）仍抛、仍走上面的留痕通道。道理在于：对 close 这类 teardown 调用，目标状态本来就是
「tab 不存在」，目标已消失就是想要的终态；把它判成失败只会污染台账、泄漏 claim、掩盖真实问题。

已经泄漏的历史 claim 由 `sweepDeadChildTabs` 末尾新增的自愈清扫 `pruneTabClaims(existingTabIds)`
（`runtime/tab-claims.ts`）回收：只删**两条同时成立**的登记——tab 经证明已消失，且 claim 分类为
`stale`（owner pid 已死）或 `expired`；`mine`/`owned-live` **永不删**，那是活 parent 的保留窗（D20a），
与 tab 是否还在无关。

prune 的两条存在性判据，缺一不可，各对应一个真实踩过的坑：
- **存在性只看全局视图** `Herdr.listAllTabs()`（不带 `--workspace` 的 `tab list`）。`listTabs()` 缺省用
  `context.workspaceId` 拼 `--workspace`，只覆盖本工作区；拿它当全集会把「本工作区没有」误当
  「herdr 没有」，从而删掉**别人工作区里活 tab** 的围栏登记。这是该段代码开发过程中真实返工发现的
  缺陷，留档防止再犯。
- **抛错或返回空清单都算「未知」，本轮一个 claim 都不删**。herdr 重启 / 工作区收养未完成期间，
  `tab list` 可能「成功应答但清单为空」，而一个活着的 herdr 会话不可能真的零 tab；在这种瞬时态上
  prune，等于把屏幕上仍在的 tab 唯一的「别乱动」证据抹掉——正是 `tab-claims.ts` 文件头记录的那类事故
  （脚本按 σ 标记批量 `closeTabViaCli` 误杀别人家的孩子）。代价只是垃圾延后一轮清扫（60s 节流），
  和「删掉活围栏」不对称地便宜。

测试侧隔离：`tabClaimsDir()` 的默认基目录改为 `PI_SIGMA_TMP_ROOT || tmpdir()`，该变量把整个 sigma 临时根
（含 claim 台账）重定位，同时是 per-test 隔离的 seam——原先有测试直接写真实 `/tmp/pi-sigma/tab-claims`
（实测残留 `wA_tLiveClaim.json`、`wT_tFake.json`）；`scripts/verify-test-temp-clean.ts` 现在会差分真实
台账目录的文件名集合，测后不得新增。

## herdr 线上事实（H5 实测，别再试探）

下列事实来自对应探针与 `scripts/spike-blocked*.ts`；每一条都推翻过一个看似合理的设计，记住比重新验证便宜：

1. **`pane.report_agent` 的 `message` 不在线上**：事件 schema 没有 `message` 属性
   （`herdr api schema --json`：`PaneReportAgentParams` 有、`PaneAgentStatusChangedEvent` 无），
   父侧永远读不到。任何“靠状态上报带文本”的方案直接作废。
2. **`state_labels` 是唯一可读文本通道**，且只认属主：孩子自己（pane 内进程）发
   `pane.report_metadata{state_labels, ttl_ms}` 可读写入；父进程代写被接受（`{"type":"ok"}`）
   但**不生效**（probe `c1`）—— 与 D21 钉子“父侧不得替 pane 报状态”同构。
3. **退休靠 TTL，不靠 clear**：属主的 retire 写（空值 + `clear_state_labels:true` +
   `applies_to_source`）被接受但标签不消，直到 TTL 到期才变成 `{"blocked":""}`（= 无等待）。
   所以 `DEFAULT_BLOCKED_LABEL_TTL_MS` 同时是“陈旧 `⏸` 最长存活时间”，刷新间隔必须远小于它
   （现 30s / 120s）。见 `runtime/blocked-policy.ts:118-140`。
4. **刻意不驱动 herdr 的 `blocked` 状态机**：`pi.events.emit("herdr:blocked")` 确实能让
   `herdr-agent-state.ts:187-195` 报出 blocked（灯会亮），但释放边 4 次里 3 次插入 `done`，
   而 `runtime/pane-runner.ts:1245` 把 `idle|done` 当终止 → 会把“真人刚答完话”的孩子误判成
   `missing_report` 并永久丢报告。H5 改成标签与状态正交，灯用 tab 的 `⏸` 补
   （`rename` 不是状态上报，不碰 `runtime/pane-runner.ts:1157-1163` 的 D21 钉子）。
   上述行号为当时快照（现 `idle|done` 判据在 `:1414`）；而“误判成 `missing_report`”这一步本身已由
   V13 修掉：`done` 不再当场终局化，见上文「已修：V13」。
5. **SIGSTOP 会把孩子从 herdr 名册上抹掉，不是"只冻住信号"**：`probe:stalled` 曾用 SIGSTOP 造阴性
   对照，3/3 次在冻结后 0.1s 内出现 `child done` → `child unknown`，SIGCONT 之后再 steer 报
   `agent_not_found`；同期未冻结的孩子可连续 `working` 数分钟。所以"抬标"混进了"herdr 已看不见
   这个 agent"，而"自愈"那条腿结构上不可观测。对照实验也已排除心跳写入的嫌疑：以 `herdr:pi` 身份、
   `seq` 远小于 pane 现有 `state_change_seq` 写 `pane.report_metadata`，`agent_status` 与
   `state_change_seq` 全程不动（idle→idle、12→12），只 `revision` 随 pane 走 ——
   `runtime/herdr.ts:1363` 那句"newest seq per pane"至少不构成 metadata 写入的拦截门。
   验收改用双臂 A/B：`npm run probe:stalled:ab`。
6. **单个回合的长度被 provider 输出上限封死**：探针 fixture 实测 4200 个数 = 22.8KB / 21s（~200/s），
   把目标提到 20000 反而 11s 就收（模型自行压缩）。⇒ 任何"依赖一个回合持续 N 秒"的真机 fixture，
   N 必须明显小于 ~20s；`probe:stalled` 的预算带因此从 15-25s 收到 8-14s（窗口 = 预算 + 2 tick + 1s）。
7. **父侧 ESC 后 herdr 状态取决于被打断的阶段，不能假定单一值**。2026-09-12 真机 `probe:interrupt`：
   generation 腿 `working → done`、`via=status`（屏幕数到 16 后停止，assistant `stopReason:"aborted"`）；
   silent `run` 腿 `working → working`、`via=aborted-record`（`toolResult.details.aborted:true`，进程收到
   `SIGTERM`）。因此实现覆盖 live pane 的 `idle|done`，并以 transcript 结构化证据而非状态值建立 report epoch。

## P3 — 功能增量（按需，非欠债）

5. **静默长工具仍然没有活动证据**（未修，已知会误报）：`run` 里一次六分钟不出输出的 `npm test`，
   四个通道同时静止 —— 心跳只数 provider delta（工具执行期无 delta，`tool_result` 被白名单显式排除，
   `test/generation-bridge.test.ts:21`）、footer 的 usage 计数只在整条消息结束时跳、transcript 只在
   消息落盘时动、herdr 只在等级切换时说话。超预算（fixer 300s）必抬标并 steer 醒父会话。
   最小方案：孩子侧把"工具在飞"并入同一个 `tokens` 心跳（父侧 `ACTIVITY_ONLY_PHASES` 零改动）；
   次选：父侧解析 transcript 末条 = toolCall 且无对应 toolResult（`runtime/pane-runner.ts:383-386`
   已把该形态当 mid-work，但没人把它当活动证据）。注意 `test/stalled.test.ts` 里也没有这个形状的用例。

6. **H4 `/live` 跳转体验**：`runtime/live-policy.ts` 目前只管“选哪个 tab”；等真人的孩子除了
   `⏸` tab 标记与 Job Board 的 `awaiting input` phase 外无入口区分，待定是否给 `⏸` 优先跳转权。

## 未验证（环境依赖，遇到再验，不主动排期）

- V4b：herdr socket 断线重连与事件丢失窗口（只测过 150s 健康窗口）
- V11：报告长度逼近 TUI 极限时 jsonl 是否仍完整
- V12：子侧 `blocked-bridge` 只测过 `confirm`；`select/input/editor/custom` 同源，但 `custom()`
  固定不带 title（`dist/core/extensions/runner.js:279-280`）→ 永远只能归 `sigma:prompt`
- V14：`test/stalled.test.ts:645`（“supervision tick raises the stall marker…”）据报偶发 fail
  （一次 46ms 就返回，正常应 ~1650ms）。**本轮专门调查：未复现，且不改测试。**
  - 复现尝试：11 次孤立运行 + 3 次满载全量（16 个空转进程，loadavg 16.92）= 14 次额外暴露，全绿
  - 两个竞态假设已静态排除：标记与 phase 在**同一同步块**写完（`runtime/task-manager.ts:419-424`）；
    `until()` 窗口 3000ms vs 阈值 1200ms（`test/stalled.test.ts:208-215`），饥饿只会慢到 3s 而不是 46ms 失败
  - ⇒ 46ms 失败只能是“更早一处直接抛错”，而那份 `✖` 断言正文在子代理汇总时被丢掉了，无原始报错可查
  - **为何不改：**该用例存在的理由就是“生产里没人poll，interval 自己触发”（见 `:637-642` 注释）；
    改成注入时钟会取消对真实定时器的覆盖。拿一个未复现的观察去换真实路径的覆盖是亏的
  - **下次再发生时要做的事：**先把 `✖` 块连同 `AssertionError` / `actual` / `expected` / `at`
    完整保留下来再动手，不要第三次“听说它抖”

### 已修：V13 —— mid-run `done` 不再当场终局化孩子

herdr 会在**孩子还在产出**时插一个 `done`（`npm run probe:blocked` 实录
`3s:idle -> 24s:working -> 25s:done -> 131s:done`，25s 那次转写里没有定稿、pane tail 131.9s 仍有模型
正文）。`done` 是 herdr 侧派生态（`~/.pi/agent/extensions/herdr-agent-state.ts` 的 `desiredState()`
只会产生 `blocked|working|idle`），而旧判据把「`done` + 转写无定稿」直接终态化 →
`missing_report`，孩子随后产出的真报告被永久丢弃。

V13 当时只收紧 `done` 一条；现在一般路径仍如此：命中 `done` 且无定稿先进入有界宽限，窗口到期或 pane
死亡才落 `missing_report`，一般 `idle` 无定稿仍继续轮询。但有一个新增且显式的例外：transcript 新增结构化中断证据后（generation 的 assistant `stopReason:"aborted"`，或 tool 的 `toolResult.details.status:"aborted"` + `aborted:true`；不区分父工具与真人按 ESC），run 级 `interruptedAt` 同时挂起 live pane 的 `idle|done` 终局，且定稿只接受该证据边界之后追加的 assistant
正文；pane 死亡与墙钟仍兜底。该标记只在内存中，不新增 status/failureKind/TaskRecord 字段。无人给后续 ack 时
每条新中断证据会 report-only 推醒父回合一次；成功 redirect 则不推。V13 窗口起点用
单调时钟（`monotonicMs()`），事件以
`mid-run done` phase + stderr note 暴露给 Job Board；**不新增失败类别、不动 `TASK_STATUSES` /
`CHILD_FAILURE_KINDS`**。开关 `PI_SIGMA_DONE_GRACE_MS`（默认 30000，`0` = 一般 `done` 退回旧行为；有 aborted 证据的挂起不受它关闭，垃圾值回落默认）。

- 代码：判据 `runtime/pane-runner.ts:1430-1462`（`done` 分支），窗口状态 `:1376`，
  `DEFAULT_DONE_GRACE_MS` / `doneGraceMs()` / `monotonicMs()` / `doneVerdict()` `:103-165`。
- 测试（先红后绿）：`test/done-grace.test.ts` —
  `a mid-run done keeps polling and still returns the report the child writes later` /
  `the grace is bounded: a done with no report still ends in missing_report, after the window` /
  `PI_SIGMA_DONE_GRACE_MS=0 restores the old immediate judgement` /
  `PI_SIGMA_DONE_GRACE_MS defaults to 30s, allows 0 as the kill switch, never propagates junk` /
  `the grace is measured on a monotonic clock and closes on a dead pane immediately`。
  修复前 2 例 fail（`actual: 'missing_report'`），修复后 `npm test` 202/202（基线 197 + 5）。
- 注入缝：`runtime/pane-runner.ts` 的 `__testOnly`（herdr/socket 工厂）。仅测试赋值，生产路径上始终为
  `null`；被替换的只是两个 I/O 源，驱动的是生产轮询循环本体（含 `settledTranscript()`、显式打断挂起与终局后的
  interrupt/兜底块）。H5 的四条静态钉子（`test/pane-runner.test.ts`）全部仍绿，`reportAgentState()`
  钉子未被触碰。
- 显式中断回归：`test/done-grace.test.ts` 驱动 parent ESC→idle/done、generation/tool 两种结构化证据、打断前文本隔离、pane-dead 兜底、迟到证据归因窗口、真人 ESC 与 already-interrupted；`test/interrupt.test.ts` 钉住 TaskManager 三门、并发双 ESC 防护、沉降竞态、blocked/took:false、不 abort/不改 status/不删 follow-up，以及 redirect ack 不推送。2026-09-12 真机 `probe:interrupt` 全部通过：计数 generation ESC、silent tool `SIGTERM` + acknowledged redirect、真人 ESC + once-only push；无 `missing_report`/`wall_timeout`。
- 实测回归：`npm run probe:pane` 20/20，正常路径的 `done` 仍在 `task delivered` 之后立即定稿
  （`child ready in pane | child at a stable prompt | child working | task delivered | child done`，exit=0）。

## 部署

- 决策已改（path source 取代 symlink+copy）：`package.json` 声明 `pi.extensions: ["./runtime/main.ts"]`，
  用 `pi install .`（`npm run install`）登记进 user settings 的 `packages`。pi 对 local source **只 `existsSync`
  不复制**（`package-manager.js` `install()`），所以改代码 `/reload` 即生效，不再需要 symlink；
  入口就是 `runtime/main.ts` 本身（default export 即扩展工厂），`bootstrap/` 转发层、`link-runtime.sh`、
  `verify-runtime-link.sh` 均已退役。
- 实测坑（已处理，但迁移同类扩展时必须记住）：pi 的资源去重是**按 canonical path**，rank 序为
  project-settings > project-auto > user-settings > user-auto > package。旧 symlink+copy 产物留在
  `~/.pi/agent/extensions/` 不会被当作重复去掉，而是与包入口**各自加载一次**，第二个因工具名冲突
  报错拒载（实测：`Tool "subagent" conflicts with .../runtime/main.ts`）。`npm run verify:install` 即为此而写。
- 实测坑（已修，但记因）：**仓库改名/搬迁后，已加载的父会话仍从旧路径读 `runtime/agents/<role>.md`**（`ROLE_PROFILE_DIR` = `import.meta.dirname/agents`），
  读不到 → `builtinRoleProfile` 无 `model` 字段 → `resolveChildModel` 把“没 pin”当成合法配置，**不产 notice**，
  孩子静默跑在父模型上（实测：3 次 omen-alpha → 改名后连续 2 次 qwen3.8-flash，唯一变量是 mv）。
  唯一告警是 `noteBuiltinFallback` 写 **stderr**（每 (dir, role) 一次），在 TUI pane 里没人看得见。
  修法：`profileFallbackNotice()`（`role-profile.ts`）区分“档案没配 pin”（静默）与“档案读不到”（必告），
  `main.ts` 把两条降级 notice 合并后进 `modelNotice` → 同时出现在派发结果与子报告尾部。
- 已补验项（原先列在“未验证”，现在都有一手证据）：`probe:pane` 包化后已重跑 20/20（39.9s），
  真开 pane 的通路不再只靠 `childExtensions()` 的 argv 形状单测；`profileFallbackNotice` 的**正向**
  案例已端到端跑过（把 `runtime/agents/` 临时挪走，另起一个全新 `pi` 进程去派发子任务，
  派发结果里确实带上了含具体路径的告警）；**负向**案例由 `/reload` 后多次派发证实（档案正常时
  不产生假告警，且孩子回到 `omen-alpha`）。
  **librarian 的 exa 主腿**（2026-09-10 真机）：一次真实 librarian 检索返回 2 条结果且**零回退提示**；
  结合代码事实——`providerOrder` 只可能因缺 key 过滤 tavily、`exa` 永远排第一位，而任一腿失败都会 push 进 `failures`
  并渲染 `[Pi Sigma: <leg> failed (<category>); served by <leg>]`——所以结论是 exa 自己服务的；
  当时 `PI_SIGMA_WEB_PROVIDER` 未设（默认 exa）、`EXA_API_KEY` 非空。

## 备份（已离盘：远端 = 私有 GitHub 仓库）

`origin = https://github.com/Faith4ng/pi-sigma`（**private**）。已用真克隆验收：
`git clone` 后 `origin/main..origin/feat/phase-2-interaction-revive` = 37 commit、tip 与本地一致、
`git fsck` 无错、远端副本里 `runtime/child/blocked-bridge.ts` 等 H5 新文件存在、5 个 tag 到位。

每个里程碑后的一步（取代以前“刷 bundle”的习惯）：

```bash
cd ~/Projects/pi-sigma
git push origin --all && git push origin --tags      # 这一条就是备份，推完算完成
```

bundle 降为**双保险**（同一块盘上的时间点副本，防误推/防 force push 事故）：

```bash
git tag -f backup-$(date +%Y%m%d)-<sha7> -m "backup: <一句话>"
git bundle create ~/backups/pi-sigma-$(date +%Y%m%d-%H%M%S).bundle --all
git bundle verify ~/backups/pi-sigma-*.bundle   # 未 verify 的备份等于没有备份
```

恢复：`git clone origin`（首选），或 `git clone <bundle> <dir>` / `git fetch <bundle> 'refs/*:refs/*'`。

**残余风险**：WSL 根与 `~/backups` 在同一块盘（`/dev/sdd`），所以本地 bundle 不算异地；
而 GitHub 仓库只有这一个 owner、无 fork、无第二份。若要进一步加固：推到第二个
host（如 maxwell，需开机；目前 `Connection closed by 192.168.130.228:22`）或开 Actions artifact。

## 历史文档（已删，本文是唯一活文档）

原 `doc/` 的三份文档于 2026-09-13 删除，凡仍有效的结论都已并进本文；要读原文走 git 历史：

```bash
git log --diff-filter=D --oneline -- doc/          # 找到删除 commit
D=<删除commit>
git show $D^:doc/pi-sigma-run-sandbox-design.md            # bwrap 沙箱：更细的实测记录与 §5 六条决策
git show $D^:doc/pi-sigma-model-fallback-design.md         # 模型降级链：C1-C12 表、分类器正则、真机 fixture
git show $D^:doc/pi-agent-constraints-hardening-report.md  # 硬约束固化调查报告：P0/P1/P2 与逐条约束映射
```

更早的 `DESIGN.md` / `DESIGN-v2.md` 同理（代码注释里的 `§x` / `D-number` 是历史考古指针）：
`git log --diff-filter=D -- DESIGN-v2.md` → `git show <commit>^:DESIGN-v2.md`。
