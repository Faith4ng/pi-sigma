# Pi Sigma 硬约束固化调查报告

> 来源：`/home/oyxl/.pi/agent/AGENTS.md` 与 Pi Sigma 当前实现的只读调查。
>
> 调查时间：2026-09-06
>
> 本文是约束设计报告，不代表已经实施对应代码修改。

## 1. 结论摘要

Pi Sigma 当前已经把以下部分做成了比较硬的约束：

- child 默认使用：
  - `--no-extensions`
  - `--no-context-files`
  - `--no-skills`
  - `--no-prompt-templates`
- 角色级 tool allowlist。
- explorer / librarian 禁止写文件。
- child 没有 `bash`、`powershell`。
- 文件路径必须落在授权 root 内。
- symlink 越界会被拒绝。
- 禁止直接把 `$HOME` 作为 workspace。
- scratch directory 隔离。
- fixer 的 `run` 使用 argv 而不是 shell string，并且 `shell: false`。
- fixer 的直接 `git` 操作限制为 read-only。
- child 不能再创建 subagent。
- active child 数量限制为 3。
- child 有 wall-clock timeout。

但 `AGENTS.md` 中仍有几类重要规则主要停留在 prompt 文本层面，甚至存在明显绕过路径：

1. 敏感文件读取禁止没有被全局实现。
2. `/home/oyxl/miniconda3` 只读没有被全局实现。
3. `.git` 目录写入没有被禁止。
4. `rm`、后台进程、SSH、ADB 等可以通过 `npm run` 或 workspace 内 `node` 脚本间接绕过。
5. “预计超过 5 分钟的构建交给用户”没有硬性约束。
6. `timeoutSeconds` 仍然是可选，默认值是 1800 秒，不符合“每次 spawn 必须显式传”的规则。
7. fixer 子进程继承 `process.env`，存在环境变量和凭据被 workspace 脚本读取、外传的风险。
8. report 语言、是否真的完成了“最小动作”等语义规则不适合完全依赖代码硬判定。

---

## 2. 调查范围

全局约束：

- `/home/oyxl/.pi/agent/AGENTS.md`

Pi Sigma 相关实现：

- `runtime/child-prompt.ts`
- `runtime/child/access-guard.ts`
- `runtime/child/exec-policy.ts`
- `runtime/child/fixer-exec.ts`
- `runtime/path-policy.ts`
- `runtime/pane-runner.ts`
- `runtime/main.ts`
- `runtime/task-manager.ts`
- `runtime/agents/explorer.md`
- `runtime/agents/librarian.md`
- `runtime/agents/fixer.md`

---

## 3. 逐条约束映射

### 3.1 沟通语言：中文，技术术语保留 English

`AGENTS.md` 要求：

> 回复用中文，技术术语保留 English，代码注释用 English。

当前 child prompt 只要求完整报告和固定章节，没有强制语言。该规则不适合做严格运行时约束：

- “报告是否中文”需要语言识别，误判成本较高。
- 代码注释是否 English 需要解析 diff 和代码语义。
- 这类规则更适合 prompt contract 或 report review。

建议保留为统一的 child prompt 约束：

- 最终报告默认使用中文。
- 代码注释使用 English。
- 技术名词不强制翻译。

优先级：**P2，prompt 级即可。**

---

### 3.2 最小动作 / 交付物原则

`AGENTS.md` 要求：

> 先判断交付物是命令文本还是实际执行；只需给文本就不要触碰文件系统，更不要为了验证而搜索文件。

当前 Pi Sigma 没有对 task 类型进行强制区分：

- explorer 是 read-only，但仍可进行不必要的读取。
- fixer 可以直接修改 workspace 内文件。
- task 本身可以是模糊的，runtime 不验证目标是否足够具体。

适合硬化的部分：

- explorer / librarian 永远不可写。
- 没有明确要求修改时，默认不要把角色设为 fixer。
- fixer 必须提供 `workspaceRoot`，这一点当前已经有。
- task 为空或过短可以拒绝。
- fixer task 可以要求包含目标、范围和验收标准。

不适合硬化的部分：

- “这次到底只需要命令文本，还是应该执行”本质上依赖语义判断。
- 不能可靠地通过简单字符串判断 child 是否“多做了搜索”。

建议拆成两层：

1. **代码硬约束**：role 与 tool boundary、explorer / librarian 禁止写、fixer 必须显式 workspace、task 不得为空。
2. **prompt 软约束**：没有明确修改要求不要使用 fixer；没有明确验证要求不要额外执行命令；只需要给命令文本时不要操作文件。

优先级：**P1。**

---

### 3.3 `git commit` 必须先经过用户确认

当前 `run` 工具中的 `git` 被限制为 read-only，因此 child 不能通过 `run` 直接执行：

- `git commit`
- `git reset`
- `git checkout`
- `git add`
- 其他 git 写操作

但仍有两个绕过点。

#### 绕过点 A：`edit` / `write` 可以写 `.git`

fixer 的文件写入 root 通常是整个 workspace。当前没有看到针对以下路径的特殊拒绝：

- `.git/index`
- `.git/HEAD`
- `.git/config`
- `.git/objects`
- `.git/refs`

理论上 fixer 可以通过 `write` 或 `edit` 直接修改 Git metadata。

#### 绕过点 B：`npm run` 脚本可以执行 commit

当前 `exec-policy.ts` 允许：

```text
npm run <任意 package.json script>
```

如果 package script 内部执行 `git add` / `git commit`，Pi Sigma 目前无法从 argv 层面识别。

#### 建议

1. 对所有 write 操作禁止写入 `.git` 目录。
2. 对 fixer 的 `run` 禁止执行任何可能改变 Git 状态的脚本，或者只允许显式登记的 verification scripts。
3. 明确 Pi Sigma 永远不提供 commit capability。
4. 如果将来需要 commit，设计成独立的、需要 parent/user confirmation 的显式操作。

“message 必须是英文 conventional commits”只有在允许 child commit 时才有意义。更安全的方案是 child 永远不 commit，parent 在用户确认后再执行 commit。

优先级：**P0。**

---

### 3.4 本地 `rm` 禁止

直接 shell 路径已经被挡住：

- child 没有 `bash`。
- child 没有 `powershell`。
- explorer / librarian 没有 `run`。
- fixer 的 `run` 不是 shell string。
- `run` 使用 `shell: false`。

但 fixer 仍然可以：

```text
npm run <任意 package.json script>
node <workspace 内的脚本>
```

这些脚本可以内部调用：

- `rm`
- `fs.rm`
- `fs.rmSync`
- `unlink`
- `child_process.spawn("rm", ...)`
- shell command

当前 runtime 看不到 npm script 的实际内容，因此不能保证没有删除行为。

#### 建议

优先考虑以下方案之一：

1. 收紧 `run`，只允许 `npm test` 和明确登记的只读 verification scripts。
2. 如果必须支持任意 `npm run`，做脚本静态审计，但不能把它当作唯一安全边界。
3. 长期使用 OS 级 sandbox：验证进程无 workspace 外写权限、无网络，并且进程组可完整回收。

优先级：**P0。**

---

### 3.5 `/home/oyxl/miniconda3` 只读

`AGENTS.md` 要求：

> `/home/oyxl/miniconda3` 只读，禁止 pip/conda install/uninstall/update。

当前 path policy 只阻止：

- `$HOME` 作为整体 workspace。
- 未授权 root。
- symlink 越界。
- top-level `/tmp` 写入。

没有看到对 `/home/oyxl/miniconda3` 的全局 write deny。如果某次任务把 workspace 或 authorized path 指向该目录，fixer 理论上可以写入。

此外，`npm run` / `node` 脚本也可能执行：

- `pip install`
- `pip uninstall`
- `conda install`
- `conda uninstall`
- `conda remove`
- `conda update`

#### 建议

在 `path-policy.ts` 增加不可写 root：

```text
/home/oyxl/miniconda3
```

并在以下入口统一调用：

- `resolveAuthorizedRoots`
- `assertWriteAllowed`
- fixer `run` 的 workspace/cwd 校验

同时禁止写入相关命令。更稳妥的做法仍是禁止任意 package script，因为脚本可以间接执行这些命令。

优先级：**P0。**

---

### 3.6 敏感文件禁止读取

`AGENTS.md` 禁止读取：

- `.env*`
- `*.pem`
- `*.key`
- `credentials`
- `secrets`
- SSH private key
- `*.sqlite`
- `*.db`
- 日志

并且要求不主动搜索敏感文件。

这是目前最明显的硬约束缺口之一。

当前 `access-guard.ts` 主要保护：

- authorized read roots
- scratch 隔离
- Pi Sigma state paths
- symlink / hard-link
- workspace coherence

`blockedReadRoots` 当前主要来自 Pi Sigma 自己的 state directory，而不是 `.env`、credentials 等通用敏感文件。

因此，只要敏感文件位于 workspace 内，child 目前可能读取：

```text
.env
.env.local
server.pem
id_rsa
credentials
secrets.json
data.sqlite
debug.log
```

#### 建议

在 `access-guard.ts` 增加不可读策略。

至少覆盖以下 basename / glob：

```text
.env
.env.*
*.pem
*.key
credentials
credentials.*
secrets
secrets.*
*.sqlite
*.sqlite3
*.db
*.log
```

另外识别 SSH private key 内容特征：

```text
-----BEGIN OPENSSH PRIVATE KEY-----
-----BEGIN RSA PRIVATE KEY-----
-----BEGIN EC PRIVATE KEY-----
-----BEGIN PRIVATE KEY-----
```

错误信息只能返回“protected file blocked”，不要把文件内容写入 report。

递归搜索也必须处理，不能只拦截：

```text
read("/workspace/.env")
```

还要拦截：

```text
find("/workspace", pattern="*")
grep("/workspace", glob="*.env")
```

现有 `assertSafeSearchPattern()` 只检查 absolute pattern、`~` 和 `..`，不检查敏感 glob。

优先级：**P0。**

---

### 3.7 预计超过 5 分钟的构建、编译、大测试交给用户

`AGENTS.md` 要求预计超过 5 分钟的构建、编译、大测试不由 agent 执行，而是输出：

- 工作目录；
- 完整命令；
- 成功标准；
- 失败时需要回贴的输出。

当前存在两个不一致。

#### Parent spawn

`subagent.timeoutSeconds` 是 Optional：

- 默认 1800 秒。
- 最大 86400 秒。

而 `AGENTS.md` 明确要求每次 spawn 必须显式传 `timeoutSeconds`，建议 600 秒。当前 schema 和 `task-manager.ts` 的 `clampTimeout()` 都没有强制“必须显式传”。

#### Fixer run

`run` 当前：

- 默认 300 秒；
- 最大 1800 秒；
- 可以执行任意 `npm run`；
- 可以执行 workspace 内任意 `node` 脚本；
- 没有识别 build / compile / full test 等长任务。

#### 建议

1. `subagent.timeoutSeconds` 改为必填。
2. 默认上限改为 600 秒，超过需要显式特殊授权。
3. fixer `run` 的默认和最大 timeout 设为 300 秒。
4. 对明显长任务关键词拒绝或转交 parent：
   - `build`
   - `compile`
   - `rebuild`
   - `install`
   - `dist`
   - `release`
   - `docker`
   - `all-tests`
5. 长任务要求 parent 输出确切命令和验收标准。

“这个测试预计是否超过 5 分钟”仍然只能由 parent 根据任务语义判断。

优先级：**P1。**

---

### 3.8 长命令必须使用 `idle-run`

`exec-policy.ts` 已经识别 `idle-run`：

- 要求 idle seconds；
- 可选 max seconds；
- 要求 `--`；
- 禁止 wrapper 嵌套；
- inner command 重新走相同 allowlist。

这是已有的较好基础，但当前没有强制：

- `npm test` 必须用 idle-run；
- `npm run` 必须用 idle-run；
- `node` 长脚本必须用 idle-run；
- idle / max 必须满足合理上限。

如果 child 直接调用：

```text
["npm", "run", "some-long-script"]
```

它不会经过 `idle-run`，只受 `run` 自身 wall timer 约束。

`fixer-exec.ts` 只 kill 直接 child，也不保证完整杀掉其孙进程。

#### 建议

可选设计：

##### 设计 A：所有 npm/node 命令都必须包在 `idle-run`

优点：规则简单，所有长任务都有 idle 和 wall，验收容易。

缺点：增加命令复杂度，需要确认 `idle-run` 路径和行为稳定。

##### 设计 B：短命令可直接运行，长命令必须显式包裹

这种更灵活，但更依赖模型遵守规则。

优先级：**P1。**

---

### 3.9 不允许用 `setsid` / `nohup` / `&` 绕过 timeout

直接使用这些命令的路径被部分挡住：

- 没有 bash；
- `run` 使用 argv；
- `shell: false`；
- `idle-run` 禁止嵌套。

但是 `npm run` 脚本可以内部使用：

- `nohup`
- `setsid`
- `&`
- `disown`
- `screen`
- `tmux`
- `child_process.spawn(..., { detached: true })`

当前 `run` 没有进程树级别的完整回收。

#### 建议

1. 限制 npm scripts，不允许任意 script。
2. child process 使用独立 process group。
3. timeout / abort 时向整个 process group 发送 `SIGTERM`，等待 grace period 后发送 `SIGKILL`。
4. 对后台驻留行为增加测试。
5. 保持现有对 `herdr focus`、`agent start`、`pane run` 的限制。

优先级：**P0/P1。**

---

### 3.10 等待型命令必须使用 `idle-run`

`AGENTS.md` 要求 sleep、轮询、等待外部条件等无输出命令也必须使用 `idle-run`，并显式传 idle 与 max。

当前没有针对等待型命令的特判。fixer 可以运行任意 workspace `node` 脚本或 npm script，启动无输出的长等待任务，只靠 wall timeout 结束。

建议和长命令统一处理：

- 长命令统一必须通过 `idle-run`；或
- 禁止 fixer 执行任意等待/后台型 script；或
- `run` 的 timeout 不应取代 idle 机制。

优先级：**P1。**

---

### 3.11 SSH / git 不得等待凭据输入

`AGENTS.md` 要求 SSH 使用 BatchMode + ConnectTimeout 5，不配置交互式 credential helper。

child 直接没有 SSH tool，fixer 的 git 只有 read-only 子命令，因此直接路径基本安全。

但任意：

```text
npm run ...
node script.ts
```

仍可能间接调用：

- `ssh`
- `git fetch`
- `git clone`
- `scp`
- 自定义 credential helper
- 网络客户端

而且这些脚本继承 `process.env`。

#### 建议

1. 禁止任意 npm script，或者对 script 做 allowlist。
2. fixer 验证进程使用最小化环境变量。
3. 移除 `SSH_AUTH_SOCK`、credential helper 相关变量、云服务 token、API key 等。
4. 如果保留网络能力，单独定义 egress policy。

优先级：**P0/P1。**

---

### 3.12 WSL / Windows adb 规则

`AGENTS.md` 规定 Windows adb、WSL、PowerShell 和 UNC path 的使用方式。

child 不能直接调用 `powershell` 或 `bash`，因此 explorer / librarian 基本不会触发这类问题。但 fixer 的 workspace script 仍可能间接执行：

- `powershell.exe`
- `adb.exe`
- `wslpath`
- `cmd.exe`

如果通用 Pi Sigma child 不应该操作 Android 设备，建议：

- fixer `run` 中禁止 adb / powershell / cmd；
- 禁止 workspace script 间接执行外部程序，或者使用 sandbox。

如果未来确实需要 Android 自动化，应增加专门 role/tool，不应让通用 fixer 获得。

优先级：**P1，取决于是否允许 child 操作设备。**

---

### 3.13 `maxwell` / 服务器操作规则

`AGENTS.md` 中包含办公室服务器和备用 VM 的操作说明。

当前 child 不能直接使用 SSH，但 fixer 的 workspace script 存在间接路径。

不建议把这些具体服务器信息放进 child 的通用 prompt。更好的硬限制是：

- 通用 child 不允许 SSH；
- 不允许任意网络 shell；
- 如果未来需要服务器操作，增加专门 role 和明确授权；
- 不把 SSH agent / key / config 暴露给 child。

优先级：**P1。**

---

## 4. 当前最重要的实际漏洞

### 4.1 任意 `npm run` 是主要绕过入口

当前允许：

```text
npm run <任意 package.json script>
```

这会绕过很多 `AGENTS.md` 规则：

- `rm`
- `git commit`
- `pip install`
- `conda update`
- `ssh`
- `powershell`
- `adb`
- 后台进程
- 网络访问
- 读取并外传环境变量

这不是单纯的 prompt 遵守问题，而是当前 `run` 设计本身授予了过宽执行能力。

### 4.2 fixer 的 `edit/write` 可能写 `.git`

当前 workspace 写权限没有体现：

- Git metadata immutable；
- Git commit 必须由用户确认；
- `.git` 目录不属于普通 source tree。

应在 path guard 中直接拒绝，而不是依赖 role instruction。

### 4.3 敏感文件规则没有全局 denylist

当前只保护 Pi Sigma 自己的 state directory，未保护：

- `.env*`
- key / pem
- credentials / secrets
- database
- logs
- SSH private keys

如果这些文件在授权 workspace 内，child 可能读取。

### 4.4 child 的验证子进程继承完整 `process.env`

`fixer-exec.ts` 当前使用：

```text
env: process.env
```

这意味着 workspace script 理论上可以检查 child 进程环境，尤其需要注意：

- provider credentials；
- `SSH_AUTH_SOCK`；
- 云服务 token；
- 自定义内部服务地址；
- Pi / herdr 相关环境变量。

---

## 5. 建议的硬化优先级

### P0：建议优先实施

1. **敏感路径全局 deny**
   - 落点：`runtime/child/access-guard.ts`
   - 覆盖 `.env*`、`*.pem`、`*.key`、credentials、secrets、database、logs、SSH private key 特征和敏感递归 glob。
2. **禁止写 `.git`**
   - 落点：`runtime/path-policy.ts`、`runtime/child/access-guard.ts`
3. **`/home/oyxl/miniconda3` 永久不可写**
   - 同时覆盖 path policy 和 fixer execution policy。
4. **收紧 fixer `run`**
   - 当前“任意 npm script”过宽，优先移除或改成 verification script allowlist。
5. **清理 child 执行环境**
   - 不要把完整 `process.env` 直接传给验证子进程。

### P1：随后实施

6. **强制 `timeoutSeconds`**
   - `subagent.timeoutSeconds` 改为 required。
   - 默认建议从 1800 降到 600。
   - 超过 600 秒需要显式特殊授权。
7. **强制长命令使用 `idle-run`**
   - 统一要求长时间 `npm/node` 调用通过 `idle-run`，或把直接命令的最大时间限制在 300 秒。
8. **进程组级别回收**
   - timeout / abort 时杀整个进程树，防止留下 orphan process。
9. **禁止外部设备 / SSH / powershell 间接调用**
   - 如果通用 fixer 不应访问这些能力，应通过执行策略阻断，而不是依赖 prompt。

### P2：保留 prompt 约束

这些规则更适合放在 `child-prompt.ts` / role profile：

- 中文报告；
- 代码注释用 English；
- 完整报告结构；
- 不要编造验证结果；
- 不要主动搜索敏感文件；
- 只完成 task 要求的最小范围；
- 无明确要求不要修改；
- 无法完成时尽早报告。

---

## 6. 推荐的最终架构

不要继续把所有规则堆到 role profile 文本中，建议拆成三层。

### 第一层：不可绕过的 runtime policy

代码强制：

- tool allowlist；
- read/write root；
- sensitive path deny；
- `.git` deny；
- miniconda deny；
- symlink / hard-link policy；
- command allowlist；
- timeout；
- process group cleanup；
- environment scrubbing；
- no nested agent。

### 第二层：role profile

角色行为说明：

- explorer 只读；
- librarian 使用 web tools；
- fixer 修改并验证；
- report 格式；
- 语言和沟通规范。

### 第三层：parent-agent protocol

只约束主 agent：

- 是否应该委派；
- 是否需要用户确认；
- 长构建交给用户；
- 不轮询 fire-and-forget child；
- 不重复派发未改变的任务；
- git commit 需用户确认。

第三层不能完全依靠 child runtime 解决，因为它描述的是 parent 的决策行为。

---

## 7. 最终建议

如果只选三项先做：

1. **敏感文件 denylist + 递归搜索保护**
2. **禁止 `.git` 和 `/home/oyxl/miniconda3` 写入**
3. **收紧 fixer 的 `run`，尤其移除或限制任意 `npm run`**

这三项能直接覆盖当前最现实的安全绕过路径。
