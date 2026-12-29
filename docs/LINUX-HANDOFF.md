# Pi Sigma 原生 Linux 接力开发与验收

支持范围为 Windows 11 和原生 Linux。本次开发和定向回归在 Windows 11 完成，**Linux 物理机尚未验收**。接手后先复现定向检查，再测进程、权限和终端集成。请把实测环境和结果填在文末。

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

## 3. Windows 11 侧已验证的范围

- 本机 Node.js 22.24.0，托管 Pi 1.12.0。验证了 Windows PowerShell 和 PowerShell 7.7 对中文、空格、引号及特殊字符的参数处理。使用临时目录测试了目录联接、私有运行环境、文件替换和本机命名管道。
- `node scripts/check.ts --portable` 的角色生成检查和类型检查通过。46 个测试文件共 662 项，通过 658 项，失败 0 项，跳过 4 项。检查范围包括设置、会话、子任务、命令检查、Herdr 协议、Job 交接和超时通知。
- 另在带中文、空格和 `#` 的干净副本中，只放入项目依赖，未在仓库内安装或链接 Pi SDK。角色生成检查、类型检查和 49 项定向测试通过。从交接源码包解出的独立副本还通过了 102 项定向测试。
- Herdr CLI 使用夹具模拟，传输使用本地测试端点。没有启动真实的 Herdr 标签页、tmux、付费模型或全量测试。Windows 的 Job 测试注入本地测试清单读取器，不代表已验证 Linux 目录属主和权限。
- Windows 11 上的 Fixer 能停止它直接启动的子进程，不能保证清理脚本另起的后台进程。受保护的 npm 需要 Linux 的脚本守卫。工作区脚本仍以当前用户权限执行。缺少 `gio trash` 和 `trash` 时，`/board` 在取消任务前拒绝删除。

## 4. 物理机接力顺序与通过标准

### A. 进程和文件

Windows 上保留为跳过的四项都在 `test/subagent/fixer-exec.test.ts`。Linux 上应实际执行。逐项核对，不能把跳过算作通过。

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

### C. 额外验收

按[维护约定](./MAINTENANCE.md#4-维护与验证约定)，**全量套件和真实验收由用户另行明确安排**。以下为后续入口。Bash 验证会在本项目 `node_modules` 内重建 SDK 链接。使用独立的测试会话、工作目录和可回收的任务。测试会在临时目录创建链接、脚本和进程。若系统限制创建链接或临时目录挂载为 `noexec`，先记录环境限制，再选择合适的隔离目录复测。

```bash
bash scripts/link-pi-types.sh
bash scripts/test.sh
```

真实终端测试要先确认当前目录就是 Pi 实际加载的包，Herdr 工作区已设置 `HERDR_ENV=1`、`HERDR_SOCKET_PATH` 和 `HERDR_WORKSPACE_ID`。Linux 使用 POSIX shell。首条命令只在 tmux 路径为可执行绝对路径时运行。

```bash
node scripts/probe-builds.ts "$(command -v tmux)"
node scripts/probe-pane-runner.ts
```

第一条使用独立 Pi、真实 Herdr 和 tmux，不调用模型。检查重连、取消、结果持久化及不误关聚焦标签页。第二条**会调用真实模型并可能产生费用**。检查 shell 就绪只重试无副作用探测、启动命令只发送一次、收到的 pane 与 tab 属于目标工作区、取消只回收本次创建的资源。其他探针见 [README 验证入口](../README.md#验证)。

## 5. 改动位置和结果记录

| 需要定位的行为 | 先看这些文件 |
|---|---|
| 进程和文件 | `runtime/sigma/process-identity.ts`、`files.ts`、`file-lease.ts`、`path-policy.ts` |
| 终端和命令参数 | `runtime/sigma/herdr.ts`、`command.ts`，以及 `runtime/modules/gate/npm-shell.ts` |
| 会话内容和配置 | `runtime/sigma/transcript.ts`、`transcript-reader.ts`、`setting-limits.ts`、`values.ts` |
| 生命周期 | `runtime/sigma/host-runtime.ts`、`runtime/modules/job/subscriptions.ts`、`timing.ts` |
| 子任务和检索 | `runtime/modules/subagent/task-facts.ts`、`pane-runner.ts`、`librarian-search-request.ts`、`librarian-search-bridge.ts` |

本轮检查了 `runtime` 中的 97 个 TypeScript 文件，未发现公共层反向静态导入业务模块，也未发现缺失的静态相对导入目标。跨模块能力放在 `runtime/sigma`，业务模块保留各自的授权、回收、报告和独占写入策略。遇到问题先保存脱敏失败输出、操作系统和工具版本、实际加载路径以及复现命令。区分代码失败、依赖缺失和权限不足。回退时保留在途任务及其证据，切回先前可用的源码副本，不清空台账、不重复派发。

| 验收组 | 原生 Linux 结果 | 需要留下的证据 |
|---|---|---|
| 环境与定向回归 | 待执行 | 主机、Node、Pi、命令及通过、失败、跳过数 |
| 四项进程回收、目录和 npm 守卫 | 待执行 | 四项实际运行结果、权限与拒绝原因 |
| Job 与 Reviewer 定向测试 | 待执行 | 重载、截止时间、版本及身份检查 |
| 完整套件、真实 Herdr、tmux 和模型 | 未安排 | 分别记录授权范围、执行结果及未测原因 |
