# 内部 reviewer：角色与只读守卫（R1b）

本页记录 R1b 的回调边界。[R1c 实际派发和运行说明](reviewer-runtime.md) 描述后续版本。R1c 在宿主复用同一守卫与完整的文件描述符检查，独立 SDK 子会话不加载普通角色扩展。

`reviewer` 用于独立审查 [Reviewer v1](./reviewer-protocol.md) 请求。它不在 `ROLES`、普通派发或角色设置里，不是改名的 `explorer`。本阶段提供加载器、配置和子端工具调用前的检查；不启动会话，也没有部署或开放派发。

## R1c 如何接入

从项目根引用模块。以下只展示配置，不执行派发。假设 `workspace` 是宿主核准的当前工作区真实绝对路径，其中 `src` **只有** `item.ts` 和 `peer.md` 两个已获准检查的文本文件。

```ts
import { loadReviewerProfile, reviewerConfig, type ReviewerScope } from "./runtime/modules/reviewer/reviewer-role.ts";

const profile = loadReviewerProfile(); // { source: "file" | "builtin", tools, instructions }
function prepare(workspace: string) {
  const scope: ReviewerScope = {
    workspace,
    files: ["src/item.ts", "src/peer.md"],
    directories: ["src"],
  };
  return reviewerConfig(scope);
}
```

- `loadReviewerProfile(dir?)` 默认读 `runtime/agents/reviewer.md`；目录参数用于隔离检查。仅文件缺失时使用 `runtime/generated/role-fallbacks.ts` 的独立 `REVIEWER_PROFILE_FALLBACK`。非普通文件、链接、解析错误、模型或降级配置、与生成内容不符都报错。`reviewerConfig` 自行从默认目录加载，不接受外部档案、模型、工具列表或权限根。
- `runtime/sigma/role-profile.ts` 的 `parseReviewerProfile` 和普通解析器共用 frontmatter 解析逻辑，审查档案只接受 `tools` 和非空正文。工具声明和正文只手工维护在 Markdown；另有代码固定的 `REVIEWER_TOOLS` 安全上限。源文件和回退都必须恰好包含 `read/grep/find/ls` 各一次。普通角色两张表不包含 reviewer，普通加载器拒绝该角色。档案变更后须由项目生成器更新回退，`--check` 只检查，不修复。
- `reviewerConfig(scope)` 返回冻结的 `role: "reviewer"`、`sameModel/fresh/isolated/readOnly: true`、`source`、`instructions`、`tools`、`extensions` 和 `env`。这些是宿主必须落实的要求，不是执行成功证明。不要传给普通 `ChildRunOptions`，也不要叠加普通角色的提示词、工具、扩展或环境。专用扩展列表只有 `runtime/child/access-guard.ts`。
- 宿主提供明确授权的文件和目录名，不是递归根。`files` 至少一项，`directories` 可为空；两者合计至多 512 项，不得重复或互相冲突。每个目录至少有一个明确指定的直属文件。交付物之外的依赖也需单独授权；新发现的依赖未获准时，报告覆盖缺口，不能靠路径猜测或自行扩大范围。
- `env` 由 `reviewerEnvironment` 生成，须原样传递。`PI_SIGMA_CHILD=1`、`PI_SIGMA_ROLE=reviewer`、`PI_SIGMA_WORKSPACE_ROOT` 与版本 1 的 `PI_SIGMA_REVIEWER_SCOPE` 对应。后者为规范 JSON（`version, role, workspace, files, directories, privateRootsHash`，至多 64 KiB）。`PI_SIGMA_ALLOWED_TOOLS` 固定为四工具 JSON，`PI_SIGMA_ALLOWED_READ_ROOTS`、`PI_SIGMA_ALLOWED_WRITE_ROOTS`、`PI_SIGMA_BLOCKED_READ_ROOTS` 均为 `[]`，`PI_SIGMA_SCRATCH_ROOT` 为空字符串。普通环境不是补充授权渠道。
- 在配置生成前固定 `HOME`、`TMPDIR`、`TMP`、`TEMP`、`XDG_STATE_HOME`、`PI_CODING_AGENT_DIR` 及相关目录布局，子端须保持一致。`checkPrivateRoots` 将这些来源、HOME 和临时根、受保护路径及已存在根的真实目标一起计算为 SHA-256 摘要 `privateRootsHash`。这是对照值，不是授权签名；无需把私有根清单放进范围 JSON。注册时重新生成并核对，调用时再复算。

固定临时根不会因设置 `TMPDIR` 退出保护。`tmpdir()`、`/tmp`、`/var/tmp` 去重后，每个根下的 `pi-sigma` 都同时绑定字面位置和已存在的真实目标。发现不能解析的链接也拒绝。配置创建、守卫注册以及每次尚未失效的调用分别检查。只绑定配置和解析结果，不能感知没有被任何一次检查观察到的改动。

## 子端检查

实际入口是 `runtime/child/access-guard.ts` 的默认导出 `registerAccessGuard`。它在解析普通权限根**之前**识别 reviewer 角色或专用范围，交给 `runtime/modules/reviewer/child/reviewer-guard.ts` 的 `reviewerGuard`。缺失或未知角色也不能直接使用普通工具环境。初始化失败仍注册拒绝所有调用的 `tool_call` 回调；事后修正环境不会激活这个回调。有效回调每次先重核配置、`ctx.cwd` 和私有根。发现不一致、私有根覆盖授权目标或无法复核时，该回调此后拒绝所有调用，即便移走私有根或恢复原环境也不重新放行。宿主须停止本次执行并重新核实授权。单次参数或材料检查失败只拒绝当次调用。获准时返回 `undefined`，拒绝时返回 `{ block: true, reason: "Pi Sigma reviewer blocked: …" }`，不回显文件内容或未授权条目名。

| 工具 | 对应示例的合法输入 | 范围限制 |
| --- | --- | --- |
| `read` | `{ path: "src/item.ts" }` | 只读指定文件，不接受分段参数 |
| `grep` | `{ path: "src/item.ts", pattern: "limit" }` | 只查单个指定文件；模式限 1–128 个字母、数字、下划线或空格，首字符不能是空格。禁止目录递归、正则操作符和 `glob` |
| `find` | `{ path: "src", pattern: "item.ts" }` | 只在已授权且成员可完整核对的叶目录内按已授权的确切文件名查找，不接受通配、路径或跟随链接参数 |
| `ls` | `{ path: "src" }` | 只列同样能完整核对的叶目录，不接受截断参数 |

没有默认路径；仅接受表中字段。其他工具一律拒绝，包括 `self_report`、改写、shell、`run`、网络、委派、构建和主控操作。检查获准只表示允许尝试该次调用，不是取证结果。

- 路径是工作区内的 NFC 相对名，最多 512 个 JS 字符单元。每段以字母、数字或下划线开头，后续还可含点和连字符。不接受隐藏段、`.`、`..`、绝对路径、`@`、`~`、URL、反斜杠或空段。工作区也须符合分段规则，不允许文件系统根、HOME 或系统临时顶层等宽根。私有状态、agent 目录和临时 `pi-sigma` 命名空间受保护，包括其嵌入工作区的真实目标。
- 仅接受代码列出的源码、标记及文本后缀，以及单独明确授权、文件名严格为 `package.json` 的项目元数据。逐层核对目录和真实路径，拒绝符号链接、跨设备路径、多硬链接文件及设备、套接字等特殊目标。只对获准文件作有界、只读、不跟随末级链接的检查；单文件最多 1 MiB，须完整读取、身份一致且为 UTF-8 文本。拒绝敏感名称、私钥标记、Bearer 凭据和含用户信息的常见 URL 写法。
- `runtime/modules/reviewer/child/reviewer-content.ts` 对包清单同时检查原文和解码后的每层字段及字符串，拒绝重复键、非法 JSON、没有包名、未知顶层字段、敏感内容和过深结构。仅作为证据读取，不执行脚本或解析依赖。其他 `.json`、锁文件、私有根和未授权同目录文件不因此可读。
- `hasProtectedContent` 检查完整赋值字段名，而不只看末尾。它识别 `PRIVATE_KEY`、`AWS_SECRET_ACCESS_KEY`、`clientSecretValue` 等复合名称，涵盖常见的引号、索引、驼峰、分隔符和逻辑赋值。只对 JS/TS 中有歧义的普通名称区分有限的类型、比较、计算索引、布尔判决和用量等写法。测试代码仍检查凭据；仅测试文件中所有者、租约或锁的 `token` 赋为固定占位符 `other/stale/expired` 的独立赋值视为模拟状态。不会跳过同一行的其他字段、未命中 `grep` 的行或 `find` 未选中的目录成员。这是保守的模式检查，不是完整语法分析或秘密识别器；仍可能误拒或漏检，宿主须事前筛选非敏感材料。
- 目录授权本身不授予成员权限。`find/ls` 先核对整个直属成员集合及每个文件，合计最多 8 MiB。多出、缺失、嵌套、链接、受保护内容、检查期间发现变化或不能完整核实时，整次拒绝；不能靠过滤输出证明安全。混合目录中仍可单独授权安全文件作 `read/grep`，不授予该目录列举权限。

## 与 R1a 报告的衔接

[审查档案](../runtime/agents/reviewer.md) 的后两段对应 [v1 实现](../runtime/modules/reviewer/reviewer-protocol.ts) 的 `report`、`finding`、`citation`、`argument`。宿主提供原始 `execution`、绑定的 `criteria[].clauses`、可核对的观察引用及 `appliesTo`，不能让模型自定观察范围或补造宿主事实。`quote` 必须来自对应输出，至多 256 个 Unicode 码点，少于 3 个时必须是完整输出。`measure` 以完整输出而非摘录复算，`checkReason` 逐一核销条款与观察的对应关系。`validateReview` 要求每项标准、每份交付的完整 `read` 及全部指定比较都有覆盖。缺项或伪造为 `invalid`；完整、真实地报告反证为 `rejected`，建议不影响结论。钩子放行本身不生成这些记录。

## 责任边界

**工具钩子不是 OS 沙箱。** 它不能认证进程环境的提供者，不能阻止绕开工具的进程行为，不能感知两次检查之间已恢复的瞬时变化，也不能消除预检到工具实际打开文件之间的替换竞态。R1c 须确保同一实际模型、全新独立只读会话、可信配置与真实工作区一致、守卫确已装载且不能被绕过、四个工具来源和参数语义可信。不能确认时不得启动或继续；不能靠去掉角色和范围标志退回普通派发。

R1c 还须保证目标及目录在取证期间稳定，核实授权来源、时效与撤销，保存并复核真实执行身份、完整工具输出、版本、范围与回执。只有这些事实才能构造 R1a 宿主快照。普通完成、自报、提示词、档案和工具获准均不能替代有效报告。R1b 不负责结果签收、自动结案或实际派发，不代表 R1 或第五轮完成。

## 离线验证记录

工作目录 `/home/oyxl/src/Faith4ng/pi-sigma`。

1. `git --no-optional-locks status --short --branch` 写入前退出 0，`main...origin/main`，已有 25 个修改和 12 个未跟踪文件，包括已修改的 librarian 档案与生成表、三份未跟踪的 R1a 交付。
2. `node scripts/generate-role-fallbacks.ts --check` 写入前退出 0：`[pi-sigma] role fallbacks are up to date`。
3. 重读生成器、解析逻辑、四份档案和旧表后，`node scripts/generate-role-fallbacks.ts` 退出 0：`[pi-sigma] generated /home/oyxl/src/Faith4ng/pi-sigma/runtime/generated/role-fallbacks.ts`。生成前后读回对照，原三角色的工具与正文保留，包括 librarian 经 owning Pi session 搜索的改动，仅追加独立 reviewer 导出。
4. `bash scripts/test.sh test/reviewer-role.test.ts test/role-profile.test.ts test/reviewer-protocol.test.ts` 前两次退出 0，均为旧版 46/46。绑定私有根来源和真实目标、增加持续拒绝与明文私钥赋值检查、补充回归后，第三次原样执行退出 0，48/48 通过。改为检查完整复合凭据字段并增加第 28 项回归后，第四次原样执行退出 0，49/49 通过。第 1–15 项为 v1 协议，第 16–28 项为专用角色与守卫，第 29–49 项为普通角色档案。以下是第四次输出摘录：

```text
[pi-sigma] role fallbacks are up to date
typecheck: 0 real error(s), 0 expected unresolved-pi-module error(s)
ok 16 - dedicated source, generated missing-file fallback and read-only drift check agree
ok 17 - a present damaged, overprivileged, pinned, linked or divergent profile cannot fall back
ok 18 - internal reviewer stays out of ordinary loading, dispatch tables and settings; all three keep their tools
ok 19 - dedicated immutable config feeds the registered hook; all four scoped evidence calls are allowed
ok 20 - missing, corrupt, conflicting or inflated environment still installs a denying hook
ok 21 - no ordinary roots, sensitive names, private state or implicit grants, even inside the workspace
ok 22 - private root sources are bound before registration; moving them away cannot revive the same hook
ok 23 - a changed or unresolvable private link destination disables registration and existing hooks
ok 24 - reject ambiguous tool inputs, path aliases, recursive grep and find filters that can escape
ok 25 - even explicitly named symlinks, hard links, missing targets and a local socket fail closed
ok 26 - closed directory checks refuse new, missing, nested, linked or ungranted members without disclosing names
ok 27 - recheck text, protected content and size on each file call and for every directory member
ok 28 - compound credential assignments block all four calls, including a nonmatching directory member
1..49
# tests 49
# suites 0
# pass 49
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 2603.771881
```

交付后再次执行 `git --no-optional-locks status --short --branch`，退出 0，仍为 `main...origin/main`，28 个修改、17 个未跟踪文件。与写入前相比：

- 新增修改标记：`runtime/role-profile.ts`、`runtime/child/access-guard.ts`、`scripts/generate-role-fallbacks.ts`。另有 `runtime/generated/role-fallbacks.ts` 在写入前已经标为修改，本次仅由生成器更新。
- 新增未跟踪路径：`runtime/agents/reviewer.md`、`runtime/reviewer-role.ts`、`runtime/child/reviewer-guard.ts`、`test/reviewer-role.test.ts`、`docs/reviewer-role.md`。
- 原有状态条目均保留。状态列表只能对照路径和标记；原三角色内容另以生成前后读回及档案与回退一致性断言核对。

测试通过模拟事件总线取得真实注册的回调，使用本次 `/tmp` 合成夹具，包括仅用于特殊文件检查的本地 Unix 套接字。没有调用真实模型或执行这些证据工具，未跑全量套件、单独执行文档示例、启动子会话、重载、部署或进行 Pi、Goal、Herdr 联调。

### 外部复验 · 2026-12-26 UTC+8

交接后的两次离线复验均使用 Node 22.23.4、Pi 1.11.0 类型和当前工作树，临时 HOME、agent、XDG 目录，120 秒超时。对照交接记录中的全部九份摘要后，先原样运行下列命令，再加强第 29 项回归并重跑。没有重新生成表。两次分别是 50/50，完整标准输出与错误合并日志的 SHA-256 分别为 `e8e96d669af9bc4e3313727fdb056399b2b61452688e1280e62bd4f46c572e02` 和 `36c3f52a1e01f8cc2c96bf4c61179d8744f6e1cd8853a923bc0e57b59799898b`。以下摘录来自后一次。

```sh
node scripts/generate-role-fallbacks.ts --check
bash scripts/test.sh test/reviewer-role.test.ts test/role-profile.test.ts test/reviewer-protocol.test.ts
```

```text
[pi-sigma] role fallbacks are up to date
typecheck: 0 real error(s), 0 expected unresolved-pi-module error(s)
ok 19 - dedicated immutable config feeds the registered hook; all four scoped evidence calls are allowed
ok 28 - compound credential assignments block all four calls, including a nonmatching directory member
ok 29 - both fixed scratch namespaces and a separate TMPDIR bind their real targets until revocation
1..50
# tests 50
# pass 50
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 4019.574922
```

第 29 项在独立的 `TMPDIR` 下测试三个命名空间。测试将两处固定命名空间和固定系统根的 `lstatSync`、`realpathSync.native` 元数据查询映射至临时树，使用真实目录和链接。每个工具单独取得 `registerAccessGuard` 注册的回调。链接指入授权树时，连只授权文件的配置也被拒绝。改指另一安全位置时，原摘要失效。两种情况下，在变化期间注册的回调、已观测到变化的旧回调均不会随原链接恢复而放行。恢复原配置后重新注册可正常读取。本组只运行注册和回调，没有执行 Pi 的四个工具或隔离子会话。

基线为 Git `f1169802`，28 项修改和 17 项未跟踪。在本次 R1b 复验中只改了本说明和 `test/reviewer-role.test.ts`（加强后摘要前缀 `a5328a75d750`）。保留上方历史运行记录。此处的测试结果不改变原 Goal 的暂停状态和判决。

外部独立复核随后指出 JS 逻辑赋值可能漏过复合凭据字段。已在 `runtime/child/reviewer-guard.ts` 增加 `??=`、`||=`、`&&=` 等操作符检查，在第 28 项覆盖点号、带引号的索引、逻辑和追加赋值的四工具拒绝。再次执行同一组命令，生成表一致，类型检查 0 错，50/50，跳过 0，耗时 3947.732686 ms。守卫和测试摘要前缀为 `beb734c57781`、`78948329dbde`，本次完整日志 SHA-256 为 `930f447defde8777861417322832cf24ba618a16f5fe4f60243e72a275c64eeb`。

第 28 项最后又覆盖了三个逻辑赋值仅出现在未命中成员的情况。测试摘要前缀 `f9f5519c1e6f`，同一组命令 50/50，跳过 0，4013.848476 ms，日志 SHA-256 为 `bc215a8bd583bab597de3a288bb8806a9930e444601a9a600cb70d8ba9cc9a0e`。
