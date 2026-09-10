# Pi Sigma fixer `run` 沙箱设计（bwrap）

> 状态：**设计草案，未实现**。前置阅读：`doc/pi-agent-constraints-hardening-report.md`（P0 #4 / #5）。
>
> 设计时间：2026-09-08。所有「实测」结论均在本机（WSL2）跑过，命令与输出随文附上。
>
> 更新记录：2026-09-10 核对实现状态——A 阶段 `938bc1f`、B 阶段 `1a6afac` 均已提交（§7 原写“未提交”），并补上 §3.3 的“默认路径发现”教训（`8b24a87`）。
>
> **决策（2026-09-10）：暂缓实施。**触发条件与开工时的建议默认值写在 `TODO.md` 的 open list（“已决定暂缓”一节）——
> 本文件继续作为设计记录存在，不代表已排队；重新论证前先看那三个触发条件。

---

## 1. 为什么需要沙箱

### 1.1 结构性事实：fixer 的任意代码执行是固有的

`exec-policy.ts` 的设计原则是「可执行范围 ≤ 可写范围」。但这两条同时成立：

- `checkNpm` 放行**任意** `package.json` script，`checkNode` 放行**任意** workspace 内 `.ts/.js` 且参数不限；
- fixer 的写根就是整个 workspace，而 `npm test` 执行的是 workspace 内可被 fixer 编辑的脚本。

本仓库实测：`package.json` 的 `test` = `bash scripts/typecheck.sh && node --test --test-concurrency=1 test/*.test.ts`，`scripts/typecheck.sh` 在写根内。

**推论：只要 fixer 既能写又能执行，就是任意代码执行。** 因此：

- 审计 `npm run` 的脚本串（原报告的 B1-1）是**装饰性**的 —— fixer 直接 `node 自己写的脚本.ts` 即可绕过；
- script 名白名单（B1-2）同理，只是损失能力；
- 唯一的两个真边界是：**去掉执行能力**（违背 D19 让 fixer 自证的初衷）或 **OS 级沙箱**。

本设计选后者。

### 1.2 沙箱要挡什么（威胁模型）

fixer 是「半可信的代码执行者」：它拿到一个任务、一个 workspace 写根，必须能改代码并跑验证；但它（或其执行的工作区脚本）**不得**：

| # | 目标 | 当前状态 |
|---|---|---|
| T1 | 读取 provider / 云服务凭证 | 已由 B 阶段的 env allowlist 缓解（见 §7） |
| T2 | 读取 `~/.pi/agent/auth.json`、`~/.ssh/id_*`、`~/.config/gh/hosts.yml` | `HOME` 重定向挡住相对/`~` 路径；绝对路径仍可读，需沙箱 |
| T3 | 把数据外传（网络） | 无限制 |
| T4 | 写 workspace 之外的路径 | 仅 `run` 之外的工具受 path guard 约束；脚本本身无限制 |
| T5 | 留下孤儿/后台进程 | 已由 B 阶段的进程组回收 + `/proc` 身份校验缓解（见 §7） |
| T6 | 读取其它项目 / `/mnt/c` 下的文件 | 无限制 |
| T7 | 嵌套委派、移动人类屏幕 | `exec-policy` 已挡（不在本设计范围） |

---

## 2. 现状与实测证据

### 2.1 代码事实

| 位置 | 事实 |
|---|---|
| `runtime/child/fixer-exec.ts` | spawn 用 `detached: true`（独立 process group）+ `env: buildRunEnvironment()`（fail-closed allowlist + scratch HOME/TMPDIR）；timeout/abort/normal close 均按 `SIGTERM → grace → SIGKILL` 回收 group，并按 `/proc/<pid>/stat` 的 `starttime` 校验身份后回收逃出 group 的 descendant |
| `runtime/child/exec-policy.ts` | 纯函数、无 I/O；`ALLOWED_PROGRAMS = npm / node / git / pkg-config / shellcheck / herdr` |
| `runtime/path-policy.ts` | A 阶段已加：敏感名 denylist、`.git` 写禁、`WRITE_DENY_ROOTS`（默认 `~/miniconda3`）——**但只约束 read/write 工具，不约束 `run` 内执行的脚本** |

实测环境变量（仅统计名字，未读取值）：**89 个变量**，其中凭证/会话类 7 个：

```
ANYSEARCH_API_KEY  DASHSCOPE_API_KEY  DEEPSEEK_API_KEY  HAOVIO_API_KEY
OPENCODE_API_KEY   OPENCODE_GO_AUTH_COOKIE  TAVILY_API_KEY
```

另有 `PI_SESSION_FILE`（指向会话转录 jsonl）、`HERDR_*`、`DBUS_SESSION_BUS_ADDRESS`。这些曾全部出现在 fixer 执行的验证进程里；B 阶段的 fail-closed allowlist（见 §7）已把它们排除。

### 2.2 bwrap 可用性（实测）

```
$ for c in bwrap unshare systemd-run firejail docker podman nsenter; do command -v $c; done
/usr/bin/bwrap
/home/linuxbrew/.linuxbrew/bin/unshare
/usr/bin/systemd-run
/usr/bin/docker
/home/linuxbrew/.linuxbrew/bin/nsenter
（firejail / podman 缺失）

$ uname -r
6.6.114.1-microsoft-standard-WSL2

$ bwrap --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp \
        --unshare-net --clearenv --setenv PATH /usr/bin:/bin \
        /bin/sh -c 'echo vars=$(env|wc -l); id -u'
vars=2
1000
```

**结论：unprivileged user namespace 可用，`--unshare-net`、`--clearenv`、`--ro-bind` 全部工作。**

### 2.3 最小 bind 集合实测

```
$ command -v node npm rg
/usr/bin/node
/usr/bin/npm
/usr/bin/rg

$ bwrap --ro-bind /usr /usr --ro-bind /bin /bin --ro-bind /lib /lib \
        --ro-bind /lib64 /lib64 --ro-bind /etc /etc --dev /dev --proc /proc \
        --tmpfs /tmp --clearenv --setenv PATH /usr/bin:/bin \
        /bin/sh -c 'echo ok; node -v; ls /home'
ok
v24.13.1
ls: cannot access '/home': No such file or directory
```

**结论：node/npm 在 `/usr` 下，最小 bind 即可运行；不 bind `/home` 时真实 home 在沙箱内根本不存在（T2 直接消失）。**

### 2.4 workspace 符号链接（本仓库实测，必须处理）

```
$ find . -maxdepth 3 -type l -not -path './.git/*'
./node_modules/@earendil-works/pi-protocol
./node_modules/@earendil-works/pi-agent-core
...
./node_modules/.bin/tsc
```

这些链接指向全局安装（`~/.npm-global/lib/node_modules/...`）。**最小 bind 会让 `npm test` 直接挂**，因此沙箱必须把 workspace 内符号链接的 realpath 以只读方式 bind 进去。这是硬性要求，不是优化。

### 2.5 `idle-run` 的形态

```
$ grep -n setsid ~/Tools/scripts/idle-run
39:setsid "$@" >"$LOG" 2>&1 &
```

`idle-run` 用 `setsid` 自建进程组。与 bwrap 的 `--unshare-pid` 叠加时，包装顺序需要实测确定（见 §3.4）。

---

## 3. 设计

### 3.1 调用形态

在 `fixer-exec.ts` 里，**策略校验之后、spawn 之前**把已校验的 argv 整体包进 bwrap：

```
bwrap
  --die-with-parent
  --unshare-pid --unshare-ipc --unshare-uts [--unshare-net]
  --ro-bind /usr /usr
  --ro-bind /bin /bin
  --ro-bind /sbin /sbin          # 存在才 bind
  --ro-bind /lib /lib
  --ro-bind /lib64 /lib64        # 存在才 bind
  --ro-bind /etc /etc
  --dev /dev
  --proc /proc
  --tmpfs /tmp
  --bind <workspace> <workspace>          # rw：fixer 必须对着自己的改动跑测试
  --bind <scratch-root> <scratch-root>    # rw：task-private scratch
  --ro-bind <symlink-target> <symlink-target>   # §2.4 的 realpath，逐个去重
  --bind <run-home> <run-home>            # rw，见 §3.3
  --clearenv --setenv PATH ... --setenv HOME <run-home> ...
  -- <validated argv>
```

要点：

- **最小 bind 而非 `--ro-bind / /`**：`/home`、`/mnt/c`、其它项目全部不可见（T2 / T6）。代价是需要逐个补上运行时依赖（node/npm 前缀、符号链接 realpath），由 §2.3 的探针测试守住。
- **workspace 必须 rw**：否则 fixer 无法验证自己的改动，等于砍掉 D19。
- **不 bind 真实 `$HOME`**：`cat /home/oyxl/.pi/agent/auth.json` 在沙箱内得到 ENOENT，而不是靠 env 清洗碰运气。
- **`--unshare-pid` + `--die-with-parent`**：fixer-exec 杀外层 bwrap 即杀整个 pid namespace，T5 一次解决，不再依赖进程组逐层杀。

### 3.2 网络

默认 `--unshare-net`（T3）。父代理在派发时可用 `PI_SIGMA_RUN_NETWORK=1` 放行（例如仓库测试确需访问本地服务）。放行时 `run` 结果头里标注 `sandbox=net-on`，让报告读者知道这次执行有外联能力。

### 3.3 沙箱内 HOME

沿用 B 阶段（env allowlist + scratch HOME + 进程组回收）的 `run-home` 目录：`<scratch-root>/run-home`（无 scratch 时 `mkdtemp`），0700，内含 `tmp/` 与 `.npm/`。沙箱内 `HOME=<run-home>`、`TMPDIR=<run-home>/tmp`、`npm_config_cache=<run-home>/.npm`。

与 B 阶段不同的是：B 阶段只把 `HOME` 指向 scratch，**绝对路径仍可读真实 home**；沙箱阶段真实 home 根本不存在，两者叠加才是完整闭环。

沙箱化还会**放大**“默认路径发现”类故障：孩子已经在重定向的 HOME 下运行，靠 `$HOME` 或默认 socket 找东西的 CLI 会静默失效。
已发生过一次——重定向的 HOME 让 herdr 的默认 socket 路径落进不存在的目录，`herdr agent list` 报 `server_not_running`，
直到 `8b24a87` 把 pane 自带的 `HERDR_SOCKET_PATH` 显式转发给它才修好。沙箱再切一刀后，这类路径必须逐个显式传入（或 bind 回沙箱内），
否则 fixer 的验证会以“工具坏了”的形式骗过报告。

### 3.4 与 `idle-run`、超时的组合

候选顺序（需探针实测后定稿）：

1. **bwrap 最外层**：`spawn("bwrap", [...bwrapArgs, "--", ...validatedArgv])`，其中 `validatedArgv` 可能以 `idle-run` 开头。优点：策略层保持纯函数、看到的就是真实命令；`idle-run` 在 namespace 内继续提供 idle 语义。
2. **bwrap 在内层**：`idle-run ... -- bwrap ... -- cmd`。优点：supervisor 在真实 pid namespace 里。

无论哪种，`fixer-exec` 的 `timeoutSeconds` 语义不变（杀外层 bwrap → namespace 整体消失），但**必须用探针测试证明**：超时后 namespace 内没有存活进程。

### 3.5 降级策略

| 条件 | 行为 |
|---|---|
| Linux + bwrap 可用 | 沙箱执行，`run` 结果头标注 `sandbox=bwrap` |
| 非 Linux / bwrap 缺失 / userns 不可用 | **降级到当前行为**（B 阶段的 env allowlist + scratch HOME + 进程组回收），结果头标注 `sandbox=unavailable` |
| `PI_SIGMA_RUN_SANDBOX=require`（父代理显式要求） | 缺沙箱时**拒绝执行**，而不是静默降级 |

关键原则：**永不静默假装安全**。降级必须写进 fixer 看到的输出，否则「verified」这句话又变得不可信。

### 3.6 集成点

| 文件 | 改动 |
|---|---|
| `runtime/child/exec-policy.ts` | 保持纯函数。最多新增「本命令是否需要沙箱」的判定（`npm`/`node`/`idle-run` 内层），不引入 I/O |
| `runtime/child/fixer-exec.ts` | 探测 bwrap、组装 bind 列表、构造 env、spawn 包装、结果头标注 |
| `runtime/path-policy.ts` | 复用 `ensureDirectoryWithoutSymlinks`；可能新增「workspace 符号链接 realpath 收集」的纯函数 |
| `test/fixer-sandbox.test.ts`（新） | §4 的探针测试 |

---

## 4. 测试计划

| # | 测试 | 验收 |
|---|---|---|
| S1 | 凭证不外泄 | 沙箱内 `env` 不含 `OPENCODE_API_KEY` 等；`PI_SIGMA_RUN_ENV_ALLOW` 白名单行为符合预期 |
| S2 | HOME 掩蔽 | 沙箱内 `cat /home/<user>/.pi/agent/auth.json` ENOENT；`$HOME` 是 run-home |
| S3 | 网络默认关 | 沙箱内 HTTP 请求失败；`PI_SIGMA_RUN_NETWORK=1` 时按配置放行 |
| S4 | workspace rw / 外部只读 | workspace 内写成功；`/tmp` 写入成功（tmpfs）；workspace 外写失败 |
| S5 | 符号链接依赖 | 本仓库（`node_modules/@earendil-works/*` 为符号链接）`npm test` 在沙箱内跑通 |
| S6 | 进程树回收 | 超时/abort 后 namespace 内无存活进程（记录孙进程 pid 断言消失） |
| S7 | 降级路径 | 模拟 bwrap 缺失：降级执行且结果头 `sandbox=unavailable`；`PI_SIGMA_RUN_SANDBOX=require` 时拒绝 |

S5 是唯一「必须在本仓库上跑通」的端到端测试，也是最小 bind 方案的守门人。

---

## 5. 开放决策（需人工拍板）

1. **网络默认**：默认关（推荐）还是默认开？
2. **bind 范围**：最小集合（推荐，§2.3 已验证可行）还是 `--ro-bind / /` 加掩蔽？
3. **`/mnt/c`**：是否 bind Windows 侧？倾向**不 bind**（体积大、ACL 语义复杂、泄漏面大）。
4. **降级策略**：无 bwrap 时继续执行并标注（推荐）还是直接拒绝？
5. **额外 ro-bind 的来源**：仅自动收集 workspace 符号链接（推荐），还是允许父代理按派发显式追加？
6. **包装顺序**：§3.4 的 1 还是 2，由探针测试决定。

---

## 6. 工作量与实施顺序

- 估计 **1–2 天**（沙箱组装 + 降级 + 7 个探针测试）。
- 顺序：先写 S1–S4/S6 探针（此时可以先手工跑 bwrap 命令验证），再落地 §3.6 的集成，最后补 S5 端到端与 S7 降级。
- 不做的部分：seccomp 过滤、cgroup 资源限额、非 Linux 平台的原生沙箱（降级路径覆盖即可）。

---

## 7. 与已实现部分的关系

| 层 | 机制 | 状态 |
|---|---|---|
| read/write 工具 | A 阶段：敏感名 denylist、`.git` 写禁、`~/miniconda3` 写禁 | **已实现并提交**（`938bc1f`） |
| `run` 子进程环境 | B 阶段：env allowlist、scratch HOME、进程组回收 | **已实现并提交**（`1a6afac`，09-10 核对） |
| `run` 子进程本身 | 本设计：bwrap | 草案 |

三层缺一不可：A 管工具面，B 管环境面，沙箱管「脚本真正能碰到什么」。
