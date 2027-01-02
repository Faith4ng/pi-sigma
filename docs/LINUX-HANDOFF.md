# Pi Sigma 原生 Linux 接力开发与验收

支持范围为 Windows 11 和原生 Linux。Windows 11 的交接基线见第 3 节。2026-12-29 已在原生 NixOS 物理机完成定向验收、独立副本全量测试，以及单独授权的 Herdr、tmux 和模型验收。[环境、结果和跳过项见第 6 节](#linux-results)。

## 1. 从远端接收源码

源码、定向测试和本文档随 `main` 一起交接。已有 Linux 工作副本时，先在仓库根目录检查当前分支和工作区。

```bash
git status --short --branch
git remote get-url origin
```

确认 `origin` 指向 `Faith4ng/pi-sigma`，本地修改已妥善保存后，在 `main` 上快进更新。

```bash
git switch main
git pull --ff-only origin main
git log -1 --oneline
git log -1 --oneline -- docs/LINUX-HANDOFF.md
```

如果本地提交与远端分叉，保留本地分支，先核对差异。也可以从上级目录克隆一份独立副本，避免影响正在进行的开发。

```bash
git clone --branch main https://github.com/Faith4ng/pi-sigma.git pi-sigma-handoff
cd pi-sigma-handoff
```

更新后直接从第 2 节继续。无需再应用早先的离线补丁或用源码包覆盖工作区。若已在另一份目录应用补丁，可用干净的克隆进行对照。

不要跨平台复制 `node_modules`、Pi 安装目录、用户设置、凭据、会话、临时台账或运行中的租约。`.gitattributes` 固定 LF。特别确认 `runtime/modules/gate/npm-script-shell.sh` 可执行，Git 中应为 `100755`。

## 2. 新机器先做的检查

以普通用户在项目根目录操作。Node.js 最低版本是 22.19.0。建议优先用托管 Pi 1.12.0 复现 Windows 侧的 SDK 环境。Reviewer 的单独要求见第 4 节。

```bash
uname -srm
node --version
npm --version
pi --version
pi list
command -v node npm pi bash sh git
command -v herdr
command -v tmux
test -r /proc/self/stat && echo 'procfs OK'
test -x runtime/modules/gate/npm-script-shell.sh && echo 'npm guard OK'
install_root="${PI_MANAGED_INSTALL_ROOT:-$HOME/.pi/agent/install}"
cat "$install_root/current-version"
```

`current-version` 对应的 `releases/<版本>/node_modules/@earendil-works` 必须存在。非默认安装位置通过 `PI_MANAGED_INSTALL_ROOT` 指定到包含 `current-version` 的目录。`pi list` 用来确认 Pi 加载的是哪份代码。已登记 Git 托管副本时，修改源码副本不会更新实际加载包。单测无需执行 `pi install .`。

在新的源码目录安装锁定依赖。该命令会重建 `node_modules`。如果已有正确的 Linux 依赖可以直接验证。

```bash
npm ci --ignore-scripts
node scripts/check.ts --portable
```

这个入口先检查角色生成文件和 TypeScript，再用隔离的 Pi 配置跑定向用例。无需 SDK 软链接、真实 Herdr 服务、模型或 API key。只做角色和类型检查时执行 `node scripts/check.ts`。定位问题时可以显式传文件名。

```bash
node scripts/check.ts test/job/reload.test.ts test/sigma/process-identity.test.ts
node scripts/check.ts test/sigma/platform.test.ts test/subagent/pane-launch.test.ts
```

Linux 接手后可用以下命令一次复跑跨平台回归与第 4 节 A、B 的定向用例。入口按文件去重，并补查父会话租约冲突、子任务边界、调度收尾和探针清理。测试只用本地夹具，Linux 上会执行临时项目里的 npm 脚本及限时测试进程。请单独核对失败、取消和跳过数。

```bash
node scripts/check.ts --linux-handoff
```

## 3. Windows 11 侧已验证的范围

- 2026-12-30 的最新跨平台回归覆盖 53 个文件，共 721 项，通过 713 项，失败和取消均为 0。跳过的 8 项依赖 Linux 的 npm 守卫、进程组或 `/proc`。本轮新增启动握手、Librarian 按需加载和会话重试记录检查，复验步骤在第 4 节 B 末尾。以下为早期交接基线。
- 本机 Node.js 22.24.0，托管 Pi 1.12.0。验证了 Windows PowerShell 和 PowerShell 7.7 对中文、空格、引号及特殊字符的参数处理。使用临时目录测试了目录联接、私有运行环境、文件替换和本机命名管道。
- `node scripts/check.ts --portable` 的角色生成检查和类型检查通过。46 个测试文件共 662 项，通过 658 项，失败 0 项，跳过 4 项。检查范围包括设置、会话、子任务、命令检查、Herdr 协议、Job 交接和超时通知。
- 另在带中文、空格和 `#` 的干净副本中，只放入项目依赖，未在仓库内安装或链接 Pi SDK。角色生成检查、类型检查和 49 项定向测试通过。从交接源码包解出的独立副本还通过了 102 项定向测试。
- Herdr CLI 使用夹具模拟，传输使用本地测试端点。没有启动真实的 Herdr 标签页、tmux、付费模型或全量测试。Windows 的 Job 测试注入本地测试清单读取器，不代表已验证 Linux 目录属主和权限。
- Windows 11 上的 Fixer 能停止它直接启动的子进程，不能保证清理脚本另起的后台进程。受保护的 npm 需要 Linux 的脚本守卫。工作区脚本仍以当前用户权限执行。缺少 `gio trash` 和 `trash` 时，`/board` 在取消任务前拒绝删除。

## 4. 物理机接力顺序与通过标准

### A. 进程和文件

Windows 交接基线上跳过的四项都在 `test/subagent/fixer-exec.test.ts`。Linux 上应实际执行。逐项核对，不能把跳过算作通过。

1. PID 已复用且启动时间不同，`reapTracked` 不发送信号。
2. 启动时间一致时，能向已跟踪的测试进程发送信号。
3. 命令超时能回收已脱离原进程组的测试孙进程。
4. 命令正常退出后没有残留的测试后台进程。

再检查 Linux 特有的目录权限、独占创建、符号链接和受保护的 npm。下面是定向测试，使用测试自己创建的文件和进程。

```bash
node scripts/check.ts test/sigma/directory-creation-race.test.ts test/sigma/files.test.ts \
  test/subagent/fixer-exec.test.ts test/subagent/child-access-guard.test.ts test/subagent/child-pi-gate.test.ts
```

确认目录和文件的私有权限、写入失败保留旧文件、失效或越界链接被拒绝。npm 守卫缺失时拒绝执行，正常时跳过生命周期钩子并检查脚本。进程身份无法核实时保留未知租约，不凭旧 PID 杀进程。

### B. Job、Reviewer 和协议

```bash
node scripts/check.ts test/job/boundary.test.ts test/job/builds.test.ts \
  test/job/job-view-retention.test.ts test/job/reload.test.ts
node scripts/check.ts test/reviewer/reviewer-manager.test.ts \
  test/reviewer/reviewer-protocol.test.ts test/reviewer/reviewer-role.test.ts
```

- **Job** 核对同一进程 `/reload` 的第一次升级。旧版订阅按工具类型消费一次，新槽优先。会话 ID 或会话文件不同都不得接管。在途任务不会重跑，重载间隙落盘的结果只通知一次。命令执行截止时间不变。父端读取结果的额外窗口取 8 秒与「停止宽限 + 1.5 秒排空 + 5 秒写盘」中的较大值。默认 build 为 8 秒，job 为 36.5 秒。
- **Reviewer** 核心协议单测与实机派发分开。实机派发仍限定原生 Linux、托管 Pi 1.11.0 和对应的用量登记接口，还要满足身份、票据、授权和文件权限检查。Pi 1.12.0 下应拒绝该角色，普通子代理不受影响。需要正向实测时使用独立的匹配环境，保留现有版本核验。详见 [Reviewer 运行约束](./reviewer-runtime.md)。角色测试要求系统临时目录位于 `/tmp` 下。
- **子任务** 对照 `/live`、`subagent_status`、`collect` 和推送，模型、尝试次数、续跑次数及本轮耗时应一致。尚未开始新一轮时不得展示上一轮的自报。新一轮没有启动时间时，不能把两轮之间的等待计入本轮耗时。Librarian 使用 Unix 套接字和私有授权文件，检查清理和异常断开。
- **缺依赖** 在独立测试环境里分别模拟无 Herdr、不可读的进程身份和找不到 tmux。应给出具体原因，禁止静默后台启动。配置、历史会话、已有子任务和报告仍可查看。不要为了测试卸载系统工具或修改日常会话。

#### 1066406 之后的子任务回归

2026-12-30 在 Windows 11、Node.js 22.24.0、托管 Pi 1.12.0 下执行 `node scripts/check.ts --portable`。角色生成和类型检查通过，50 个测试文件共 703 项，通过 695 项，失败和取消均为 0。跳过的 8 项涉及 Linux 的 npm 守卫和进程组。另用本机安装的 `pi-open-tui` 0.5.1 在隔离环境验证 40、96、132 列的页眉、输入框和页脚渲染，覆盖三个角色、只读快照和关闭界面的对照。没有连接真实 Herdr 或模型。

第 6 节的历史结果不覆盖这批改动。Linux 接手后先运行 `node scripts/check.ts --linux-handoff`，其中包含隔离的界面包测试，无需安装可选界面或启动模型。

- **报告交付**　在执行器退出前取消子任务，分别用 `collect` 和 `includeReport` 查询。临时结果不能被标记已读，最终报告应只推送一次，且不触发新回合。排队中取消的任务可立即收取。
- **任务继续**　模拟 `ui.notify` 抛错。在同一会话、同一分支中插入进度问答或其他用户指令，Job 和 Build 的有效结果仍应在父会话空闲且无排队消息时回唤一次。父回合中止或切换分支后，旧任务不得回唤；`continueAfter: false` 的任务也不得回唤。
- **清理与刷新**　用模拟时钟验证重启后按原截止时间清理，旧管理器不再删除目录。检查小数、超大延时和短标签有效期的处理。
- **界面**　在获准运行真实 Herdr 验收时，先确认父会话已从用户包加载 `/open-tui`。对照新任务、续跑和 `/live` 打开的历史快照，检查页眉、编辑器、页脚、角色工具清单及快照只读限制。关闭界面后用新标签页核对原生显示。无需更改日常工作会话或卸载任何包。

#### cde6bf6 之后的会话列表回归

`/board` 与 `/resume` 共用当前目录筛选。切换父会话后，旧子任务不会进入新父会话的任务列表。显示历史记录时要按索引里已有的 `parentSession` 关系保留不同工作目录的子会话。只有当前父会话管理的活动任务可以从列表进入 `/live`。

```bash
node scripts/check.ts test/subagent/picker.test.ts test/subagent/session-index.test.ts \
  test/subagent/workspace-cwd.test.ts test/subagent/session-pins.test.ts
```

2026-12-30 在 Windows 11、Node.js 22.24.0、托管 Pi 1.12.0 下，上述 45 项全部通过。`node scripts/check.ts --portable` 共 707 项，通过 699 项，失败和取消均为 0，跳过 8 项 Linux 专用检查。另在隔离目录中使用 Pi SDK 和模拟终端输入，分别从原父会话和新会话调用 `/board` 与 `/resume`。默认会话目录和自定义目录的 8 种组合都选中了预期的子会话文件。未连接真实 Herdr 或模型。

Linux 上可用隔离的历史会话检查以下行为，无需连接模型。

1. 从原父会话打开 `/board`，当前分支应默认展开。手动折叠后，缓存刷新应保留选择。
2. 在同一项目新建会话，保持 `Current folder`。找到旧父会话，核对折叠行的直接子会话数，按 `→` 展开，确认能看到在另一工作目录运行的子会话。按 `Ctrl+S` 切到平铺也应可见。
3. 与子任务共用外部工作目录、但没有父子关联的独立会话应保持隐藏。只为展示父子关系而出现的外部祖先不能带入无关的同级分支。按 `Tab` 切换到全部会话后再核对。

#### e92ebc5 之后的启动、Librarian 与重试记录回归

本轮调整了子进程扩展和任务监督器。检查 `pi list` 指向的副本中是否存在 `runtime/child/startup-ready.ts`。父进程和子进程应使用同一版代码。已有任务结束后重启 Pi，避免旧监督器实例继续处理删除操作。第 6 节是此前的 Linux 结果，本轮待原生 Linux 复验。

Windows 11 使用托管 Pi 1.12.0 的 SDK 和模拟 Herdr 做了隔离演练。第一次启动超时，第二次先返回空闲状态，到第四次轮询时才绑定 Pi 的 TUI 扩展。两次尝试合计投递一次，历史会话索引分别显示启动失败和重试成功。另从原父会话和新父会话调用已注册的 `/board`，在默认目录和自定义会话目录中分别选择两行，8 种组合均打开预期文件。加载器测试用本地搜索桥接和回环 HTTP 服务验证首次搜索、并发抓取。没有连接真实 Herdr、外部搜索服务或模型。

先按第 2 节执行 `node scripts/check.ts --linux-handoff`。单独排查时可使用下面的定向入口。第二组使用本机回环服务和 OpenSSL，不需要真实搜索密钥。

```bash
node scripts/check.ts test/subagent/startup-ready.test.ts test/subagent/open-tui.test.ts \
  test/subagent/librarian-loading.test.ts test/subagent/session-attempts.test.ts \
  test/subagent/picker.test.ts test/subagent/session-index.test.ts test/subagent/lifecycle-safety.test.ts
command -v openssl
PI_SIGMA_LIVE_SEARCH=0 PI_SIGMA_LIVE_EXA_REST=0 node scripts/check.ts \
  test/subagent/librarian-mcp-sdk.test.ts test/subagent/pinned-web-transport.test.ts \
  test/subagent/librarian-network-policy.test.ts test/subagent/web-response.test.ts
```

1. **启动握手**　在模拟 Herdr 中让 `idle` 先出现。没有本轮 `pi-sigma:child-ready` 记录时，不得调用 `promptAsync`。旧启动标识、错误的会话、只读查看和 RPC 会话均不能通过。检查取消后标签页和写入租约已释放。首条提示只发送一次，随后独立核对用户消息。
2. **按需加载**　注册 Librarian 工具、缺少搜索授权、拒绝非法 URL 时均不加载抓取依赖。有效搜索仅连接本轮授权的 Unix 套接字。首次抓取才加载 `undici`，并发加载共享模块。检查失败后重试、重定向逐跳校验和代理证书验证。
3. **会话记录**　同一父会话下保留两个同名子会话。失败行应显示 `[1/2 failed · startup timeout]`，旧版未确认送达的记录显示 `[1/2 failed · prompt unconfirmed]`，成功行显示 `[2/2 retry succeeded]`。用新父会话打开同一项目的 `/board`，展开旧分支，分别选择两行并核对文件。只有当前父会话正在执行的尝试可进入实时查看。没有台账的同名空记录不得推断成失败。删除测试只用隔离夹具。
4. **原生终端**　获准进行真实验收后，在独立工作目录对 Explorer、Librarian、Fixer 分别做冷启动和同会话续跑。默认用 `pane run`，另测 `PI_SIGMA_PANE_LAUNCH=start`。记录启动耗时、就绪回执与首条新增用户消息的顺序、尝试次数，以及有无重复送达。若 Herdr 自身的 `agent start` 在恢复会话时先超时，保留失败分类和版本信息，禁止跳过就绪检查直接投递。

### C. 额外验收

按[维护约定](./MAINTENANCE.md#4-维护与验证约定)，**全量套件和真实验收由用户另行明确安排**。Bash 验证会在当前副本的 `node_modules` 内重建 SDK 链接。使用独立的测试会话、工作目录和可回收的任务。临时目录需允许创建链接和执行脚本。本地 TLS 测试用 OpenSSL 签发临时证书。

```bash
command -v openssl
bash scripts/link-pi-types.sh
node scripts/verify-test-temp-clean.ts --isolated
```

`--isolated` 为本次全量测试新建专用临时目录，检查新增的测试目录、标签页认领文件和 `pi-sigma` 下的残留文件及链接，结束时回收本次专用目录。省略此选项时只比较测试目录和认领文件的前后差异。

真实终端测试时确认 Pi 加载的是待验收代码。下面的脚本显式指定本副本的入口，无需替换日常 Pi 包。请在专用 Herdr 工作区的唯一标签页运行，确认 `HERDR_ENV=1`、`HERDR_SOCKET_PATH` 和 `HERDR_WORKSPACE_ID` 已由 Herdr 设置。Linux 使用 POSIX shell。若给父 Pi 指定了 `TMPDIR`，新标签页的 shell 启动文件须保留显式传入的值。

```bash
node scripts/probe-builds.ts "$(command -v tmux)" --check-focus
node scripts/probe-pane-runner.ts
node scripts/verify-pane-resume.ts
```

第一条要求 tmux 路径为可执行绝对路径，使用独立 Pi、真实 Herdr 和 tmux，不调用模型。`--check-focus` 会主动聚焦一个测试页，验证完成时仍保留该页。省略该参数只测试后台行为。后两条**会调用真实模型并可能产生费用**。核对 shell 就绪只重试无副作用探测、启动命令只发送一次、pane 与 tab 属于目标工作区、取消只回收本次创建的资源。续跑须沿用会话文件和 ID，每轮只有一条用户消息。

Reviewer 可在对应版本的独立副本中运行离线验收。先在副本内链接匹配的 Pi SDK。Pi 1.11.0 运行 `python3 scripts/reviewer_fixture.py`，Pi 1.12.0 运行 `python3 scripts/reviewer_fixture.py unsupported-1.12`。这两条命令各自创建隔离的 Herdr 会话并使用模拟模型。其他探针见 [README 验证入口](../README.md#验证)。

## 5. 改动位置和结果记录

| 需要定位的行为 | 先看这些文件 |
|---|---|
| 进程和文件 | `runtime/sigma/process-identity.ts`、`files.ts`、`file-lease.ts`、`path-policy.ts` |
| 终端和命令参数 | `runtime/sigma/herdr.ts`、`command.ts`，以及 `runtime/modules/gate/npm-shell.ts` |
| 会话内容和配置 | `runtime/sigma/transcript.ts`、`transcript-reader.ts`、`setting-limits.ts`、`values.ts` |
| 生命周期 | `runtime/sigma/host-runtime.ts`、`runtime/modules/job/subscriptions.ts`、`timing.ts` |
| 子任务和检索 | `runtime/modules/subagent/task-facts.ts`、`pane-runner.ts`、`librarian-search-request.ts`、`librarian-search-bridge.ts` |

本轮检查了 `runtime` 中的 97 个 TypeScript 文件，未发现公共层反向静态导入业务模块，也未发现缺失的静态相对导入目标。跨模块能力放在 `runtime/sigma`，业务模块保留各自的授权、回收、报告和独占写入策略。遇到问题先保存脱敏失败输出、操作系统和工具版本、实际加载路径以及复现命令。区分代码失败、依赖缺失和权限不足。回退时保留在途任务及其证据，切回先前可用的源码副本，不清空台账、不重复派发。

<a id="linux-results"></a>

## 6. 2026-12-29 原生 Linux 验收记录

使用普通用户在 NixOS 26.05、Linux 7.3.0 x86_64 上运行。`systemd-detect-virt` 返回 `none`，`/proc/self/stat` 可读，默认 `umask` 为 `0022`。Node.js 24.21.0、npm 11.19.0、托管 Pi 1.12.0、Herdr 0.9.5、tmux 3.7b 均可定位。包内 `npm-script-shell.sh` 在 Git 中为 `100755`，工作树中为 `0755`。

开发副本从 `d0df514` 快进到 `aabffad`，验收期间再快进到 `b636706`。通过 `npm ci --ignore-scripts` 安装锁定依赖，定向检查入口直接读取托管 SDK。`pi list` 指向 `~/.pi/agent/git/github.com/Faith4ng/pi-sigma`，该副本仍在 `d0df514`。以下结果来自开发工作树及其独立测试副本，没有替换日常安装或操作已有会话。

### 定向检查

初次接手 `aabffad` 时，`--portable` 的 662 项、A 组的 82 项、Job 的 48 项、Reviewer 的 53 项均通过，失败、取消、跳过均为 0。随后补充下列回归。分组之间有相同用例，不能直接相加。

| 检查范围 | 通过 | 失败 | 取消 | 跳过 |
|---|---:|---:|---:|---:|
| `node scripts/check.ts --linux-handoff`，59 个文件去重汇总 | **840** | **0** | **0** | **0** |
| `node scripts/check.ts --portable`，47 个文件 | 671 | 0 | 0 | 0 |
| 第 4 节 A 组进程、文件和 npm | 90 | 0 | 0 | 0 |
| 第 4 节 B 组 Job | 51 | 0 | 0 | 0 |
| 第 4 节 B 组 Reviewer | 53 | 0 | 0 | 0 |
| 中文、空格和 `#` 路径的独立源码副本，`--linux-handoff` | 840 | 0 | 0 | 0 |

特殊路径副本只复制 Git 跟踪的工作树文件，离线安装锁定依赖，未链接 Pi SDK，结束后已回收。先用 9 个文件的 83 项测试核对路径处理，最后又在同类新副本中跑完 59 个文件的定向检查。

### 复现与修复

- **进程和租约**。原四项在 Linux 均实跑。用测试进程验证启动时间不匹配时不发送信号，匹配时能终止，超时可回收脱组孙进程，正常退出后后台进程消失。另复现了组长以 0 退出、后台进程继承管道时误报 `timeout`。现在从组长退出时开始回收并保留尾部输出。忽略 `SIGTERM` 的测试进程在 5 秒宽限后被强停，取消原因仍为 `aborted`。模拟 PID 复用后未向新属主发送强停信号。修复了损坏租约被当作可回收的情况，无法核实的记录保留原文。
- **文件与 npm**。私有目录为 `0700`，文件为 `0600`。拒绝非私有目录、链接替身及重复创建。模拟 `fsync` 失败后旧文件原样保留，未留下暂存文件。读取与脚本检查原先会放过失效链接，现在拒绝断链、循环链接和未授权的越界目标。真实 npm 在临时项目内运行 `test` 和 `run verify`，只执行两次主体，参数逐字保留。受阻脚本以 126 退出，首条命令也未执行。缺失或不可执行的包装脚本在查询配置前即被拒绝。
- **Job**。修复了注册时 `/proc` 不可读导致本地历史结果也不可见的问题。在隔离环境分别模拟 `/proc` 不可读、缺 tmux、缺 Herdr 环境或工作区。新提交均在创建台账前拒绝，同会话可查看已保存结果，异属主不能接管。另在同一 Node 进程内加载 `d0df514` 的旧 Job 代码，用临时台账和模拟启动器交给新版。build 和 job 各启动一次，重载间隙写入的结果各通知和回唤一次，再次重载无重放。默认额外观察窗口分别为 8 秒、36.5 秒，执行截止时间不变。
- **子任务和检索**。补齐 `/live` 详情与纯文本的尝试次数，核对模型、续跑计数和本轮耗时。状态、收割和推送不沿用上一轮的自报或等待时间。`b636706` 的收尾窗口用例验证通道关闭后即拒绝追加消息。Librarian 在私有 Unix 套接字上验证请求、拒绝过宽的授权文件权限，断开或取消时中止处理并清理本次通道。
- **Reviewer**。协议、身份、票据和只读证据约束通过定向检查。托管 Pi 1.12.0 下即便提供用量接口也拒绝 Reviewer，三种普通角色均未被这一检查拦截。没有更换 SDK 或放宽版本条件。

### 独立副本全量测试

复制 Git 跟踪的工作树文件并逐个核对 SHA-256，使用独立 `TMPDIR`，离线安装锁定依赖。仅在副本中链接 Pi 1.12.0 的 SDK。通过 `node scripts/verify-test-temp-clean.ts --isolated` 调用 `bash scripts/test.sh`，检查角色生成文件、类型和 93 个测试文件。

首轮两项代理传输测试报 `spawn openssl ENOENT`。在测试进程的 `PATH` 中加入本机已有的 OpenSSL 3.6.5 后，本地传输测试 9 项全过。最终全量共 **1,187 项，通过 1,185 项，失败 0 项，取消 0 项，跳过 2 项**。跳过项是默认关闭的 Exa REST 和 Pi MCP 外部搜索。

旧检查器只比较顶层测试目录和认领文件。另查独立副本时发现单轮定向测试留下 4 份提示文件和 16 份模拟台账。已修复对应夹具，并补充快照和会话状态目录的清理。新检查器逐层检查专用运行目录，计入符号链接本身，跳过链接目标。最终全量检查新增测试目录、认领文件、运行目录残留文件及链接均为 0。定向复测也未留下任务专属目录。

### 真实终端与模型

在独立 HOME、命名会话和专用 Herdr 套接字上运行，探针显式加载测试副本。构建和 Reviewer 夹具不请求在线模型。普通子任务使用已配置的 `deepseek/deepseek-flash`，只向模型发送临时空项目的合成任务。

| 实测入口 | 结果和直接证据 |
|---|---|
| `probe-builds.ts`，带 `--check-focus` | 6 组通过。父 Pi 退出后重连不重跑，保留退出码 17 和日志。另验收正常完成、显式保留、聚焦保护、超时和主动取消。未设置 `keepTab` 的聚焦任务完成后仍在，关闭测试页后焦点回到父页。 |
| `probe-pane-runner.ts` | 20/20。短任务和追加指令任务分别有 1、2 条用户消息。解析计数与原始记录一致。确认投递后取消，回收后仅剩父标签页，无子代理、认领文件或写入锁。 |
| `verify-pane-resume.ts` | 两轮共 2 条用户消息，会话文件和 ID 不变，2 次尝试、1 次续跑。第二轮取回首轮的数字，本轮耗时 3 秒，临时目录与租约均已清理。 |
| `reviewer_fixture.py`，Pi 1.11.0 | 独立 SDK 副本、真实 Pi 终端、Herdr 协议 22 和离线 `faux` 模型，19/19。覆盖正向派发、拒绝结论、引文修复、越权拒绝、撤销、断线和清理。 |
| `reviewer_fixture.py unsupported-1.12`，Pi 1.12.0 | 版本拒绝通过。没有发布 Reviewer 端口，嵌套派发返回版本限制，没有接单回执或子标签页。 |

真实终端暴露了三处需要回归的边界。

- **手动关闭已完成的标签**。初跑后有两份写入锁残留。看不到代理时，现在会查询确切的标签 ID，只有明确返回 `tab_not_found` 才按已关闭处理。标签仍在或查询失败时保留租约。
- **首轮完成后立即续跑**。原先 `awaitTerminal` 已返回，旧的执行记录尚未释放，`revive` 会被拒绝。现在统一在执行槽释放后通知等待者，取消期间才加入的等待者也能拿到最终报告。运行中仍禁止续跑，`collect` 仍为非阻塞读取。
- **父子临时目录不一致**。独立探针使用新的 `TMPDIR` 时，常驻 Herdr 服务原有的目录导致孩子拒绝父端的任务路径。两次无提示启动对照复现。现在向带任务目录的标签传递父端已校验的系统临时目录，子端仍拒绝其他目录。复测两种路径都能启动并进入就绪状态。

### 范围限制

本轮没有在 Windows 11 上复跑，没有使用在线模型进行 Reviewer 语义审查。未启用两项外部 Exa 搜索，也未执行 README 中所有其他可选模型探针。本机 PATH 未找到 `bwrap`，未安装额外系统工具，Fixer 仍无内核级隔离。
