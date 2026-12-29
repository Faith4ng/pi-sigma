# Pi Sigma Reviewer v2

## 真实模型校准（2026-12-26）

在第二批隔离源码任务中，审查者对同一条判断两次使用同一读取编号。原判定保持无效，原独立会话补正引文后才通过。提示现在要求逐条检查编号是否互异。同一材料仍允许支持多项不同的判断。未改变引文长度、逐字匹配、全范围读取或完整交付校验。Goal 侧独立审查与独立执行的选择由主控核对。Sigma 仍只读，不提供实验执行权限。

真实模型试点使用相同的 Pi 主控模型和推理档。每次绑定模型的响应由主控适配器直接取得，用量经 `pi.appendUsage` 进入对应控制会话，类别为 `sigma-reviewer`。`lookup`、子会话事件及重复派发不追加计费记录。会话已经被替换时，不把用量写给新会话。`status.requests` 和 `status.tokens` 仍用于查询原任务。未收到用量或 Pi 记账失败不能当作零成本的证明。目录价格估算与服务商账单需区分。

`citationRequest` 只在判断项、顺序、布尔值、理由和建议格式齐全、无缺口且全部范围已读时允许原独立会话补交引用。原有历史、模型、权限和子会话仍逐轮核验。补正阶段禁止调用工具。原始回复及补正回复分别留在私有账本，`status.citationRepair` 提供两份摘要。宿主不能挑选原文、替配编号、改写判决或转移到另一个审查者。`judgeDelivery` 在入账和查询时都用原判决与补交引文重新执行完整校验。未读、缺口、擅改结论、重复编号及无效片段保持不通过。

源码试点 `g12` 首次报告只有 A3/o6 的空格不符。独立会话重抄整份报告的引文时，A2/o3 又错了一个字，任务保持阻塞。现在对已知读取、编号唯一、覆盖完整且仅摘录出错的情况，只请求 `{"quotes":[{"criterion":"A3","id":"o6","quote":"原文片段"}]}`。宿主从首次报告重新计算位置，要求条目数、顺序、验收编号和读取编号全部一致。补正只替换对应字符串，不允许重写其余引文。运行时拒收这种情况下的全量提交。隔离回放旧档案时可按旧版源码摘要核对旧格式，仍逐项验证整份报告。协议输入不能开启历史兼容选项。

`g14` 的六件材料已完整读取，四项判断各有理由，却全部缺 `evidence`。此时仍不构成判决。若每项恰有 `criterion/pass/reason`、未报告任何缺口，按引用结构问题处理，原会话可补全引文。补齐之后仅当所有结构问题均已消除、只剩已定位的原文不符时，允许再补正这些摘录。宿主重算进展，不能从一次失败的摘录补正继续索取新答案，不能重选审查者或改判。每次补交前复核授权与材料，入账和查询都从初次报告重新验证。`status.citationRepair` 依次保存 `original`、`citations` 和可选 `quotes` 的摘要。`python3 -B scripts/reviewer_fixture.py missing` 重放从无引文到局部校正再到保持拒绝的完整路径。

`f12` 在完整读取后只写完了四项中的前三项，后面带有提供商的结束标记。原独立会话没有交付有效报告。现在 `rejectionRequest` 只处理正常结束的文本，最后一个判断对象须完整闭合，之后只能是文本末尾或已知的固定关闭标记。不能截取任意片段、推测缺项、执行工具标记或把截断结果直接交给主控。要求全部授权文件逐字核验，已有判断按原顺序覆盖每次读取并至少一项明确否决。全是肯定、材料不足、引文有误、判决或理由残缺均不允许补交。

符合条件时只向原会话发出一次请求，明确确认否决并补齐尚未提交的判断、建议和覆盖缺口。之前所有判断、理由和引文固定不变。此时禁止再次取证、改动现有判断或转入引文补正。`status.rejectionCompletion` 分别记录原文和补交摘要，私有记录保留两次原文。交付与查询时都重新验证。只有所有条件和引文均齐全、明确确认且没有缺口才会得到 `rejected`。其余均无判决，这条路径不能产生通过或部分反馈。`python3 -B scripts/reviewer_fixture.py continuation declined completion-tool` 使用全新 Pi 和 Herdr 会话，分别测试确认、拒绝确认和违规调用。

`compareReadVersions` 在一个独立会话内核对统一差异补丁中的目标行与已阅读源码。只处理来源与目标均已获准且实际读完的材料。两者的读取顺序不影响检查。仅列出两份读取的编号和首个差异行号。它不会执行补丁、解析出新的授权目标或发起额外读取。文档可能只是历史示例，差异本身不能决定结果。只能引用真实工具输出中的原文。审查者仍须按实际交付的代码独立检查条件、输入和结果。跨文件改名、二进制补丁、片段不完整或没有可比正文时不推测对应位置。

只读取证工具与独立复现限制保持 R1b 原约束。`.sql` 和普通 `.json` 仍拒绝；只支持明确授权、内容符合[守卫约束](reviewer-role.md#子端检查)的 `package.json`。`python3 -B scripts/reviewer_fixture.py package protected-package` 用隔离 Pi + Herdr + Faux 检查含普通 JS/TS 字段的入口、包元数据依赖的完整取证以及含敏感赋值的同名文件被拒。`python3 -B scripts/reviewer_fixture.py citations quotes versions` 用隔离的 Pi + Herdr 和本地脚本模型分别检查错误编号、错误摘录的补正及跨文件差异定位，保留原来拒绝的理由和判决。

结构问题（如编号重复、编号未知或漏引）需要完整的引用表。此时宿主列出已有读取编号、相对路径和错误，要求 `{"citations":[{"criterion":"A1","evidence":{"o1":"原文片段"}}]}`。同一项的每个读取编号只能出现一次，检查重复键在 JSON 解析之前完成。旧的引用数组仍按同一条件核对。宿主只转换表示形式，不能删除重复项或替模型选择引文。

若 `gaps` 非空，判决仍为 `invalid`。只有反例明确、逐项判定完整、所有授权文件完整读取、全部证据通过核验时，`decision.feedback` 才附带保留原始 `gaps` 的报告，不能同时返回 `report`。此反馈只用于主控重新核实缺陷并返工。没有反例、缺少读取、引文错误或要求独立复现均不能走这条路径。只识别 `invalid` 的旧主控仍停止。修复后的交付需要新任务和新会话完整审查。历史判决不会被重写。

每一页仍在取得 Pi 工具结果前后各检查授权。`read` 和 `ls` 本身就是取证所用的基础工具，在同一同步检查点只核对一次。`grep` 和 `find` 仍同时核对过滤工具和对应的基础工具。校验不跨页、跨异步等待或跨调用复用。

适用于 Linux、托管 Pi 1.11.0、Node 22.23.4 和 Herdr 0.9.5（协议 22）。运行者是受信任、已持久化的 Pi Session。独立角色不加入普通 `ROLES`，不接受 `resume`、通用 scratch、模型替换、附加根或 `self_report`。公开接口由 `runtime/main.ts` 注册，消费方只用 Pi 事件和工具。无需读取本项目的任务、报告、会话或私有账本。

## 为什么增加版本

[原 v1](reviewer-protocol.md) 只验可复算比较。v2 使用原自然语言条件、受限工具和逐项原文引证。宿主验证身份、来源、字节、覆盖、引证及每项判决的结构。语义和反例判断由独立模型负责。引用真实不保证推理正确。v1 对象与 v2 不可混用。现无独立命令复现执行器，`reproduction: false`，必需复现不能通过。

## 公开调用

1. 在一个授权的 Pi 工具内调用 `pi.events.emit("pi-sigma:reviewer:v2", { connect(port) { ... } })`。只能有一个应答。核对 `port.origin` 与 Pi 注册的 `subagent` 来源，核对 `port.engine` 与主控最后一条 assistant 的 `provider/(responseModel ?? model)`。`port.capability` 为 `{version:2, role:"reviewer", sameModel:true, fresh:true, isolated:true, readOnly:true, delivery:"lookup", report:"semantic-citations", reproduction:false}`。扩展进程内代码须可信。发现事件不递送报告或授权。
2. 主控事先保存 `work` 和唯一审查断点。`ticket = port.open(work, toolCallId, { valid, notify })`。`valid()` 同步检查所有者、未中断、当前权限和绑定，失败后取消。`notify()` 仅表示可以核对。`ticket` 是一次性关联，不能交给模型。
3. `await ctx.executeTool("subagent", {role:"reviewer", task:ticket, workspaceRoot:ctx.cwd})`。真实 Pi 钩子可以拒绝。接单见 `!outcome.isError` 与 `outcome.result.details` 的 `{kind:"receipt",version:2,reviewId,binding,taskId}`。非阻塞接单独立于最终结果。`binding` 是对原序 `JSON.stringify(work)` 的 UTF-8 SHA-256 小写十六进制值。完整示例在 [隔离扩展](../test/fixtures/reviewer.ts)。
4. 丢失回执时只核对 `port.lookup(work)`。未接单返回 `undefined`。相同 ID 与不同内容冲突，相同内容幂等。状态为 `queued/running/finished/failed/cancelled`。收到通知后查询，禁止轮询、猜测成功和盲重派。`lookup` 同步复查授权和观察数据。主控还须在提交与采纳时复核自己的材料、权限和版本。`port.cancel(work)` 请求取消，`port.release(work,ticket)` 清除未消费票据和内存授权。进程重启后私有账本只防重和提供状态，无法恢复活授权，旧报告不得采纳。

`work` 是普通 JSON 对象，所有字段必需。

| 字段 | 内容 |
|---|---|
| `version, kind` | `2, "dispatch"` |
| `reviewId, goalId, controller, workspace, round` | 唯一审查 ID、目标 ID、主控 Session、规范绝对 cwd、正整数轮次 |
| `model, engine` | 请求时 provider/model 与实际响应标识，同一 provider，拒绝 fallback |
| `contractVersion, evidenceVersion, permissionVersion` | 依次为 `JSON.stringify(contract)`、`brief`、消费方权限快照的 SHA-256 |
| `criteria` | 按原顺序的自然语言条件 |
| `manifest` | 全部交付文件，每项 `{path,size,sha256}`，规范相对路径与 UTF-8 字节 |
| `scope` | `{files,directories}`，files 包含完整 manifest 和额外精确文件，directories 仅可列出成员全部已获准的叶目录 |
| `trace, reproduce` | 是否必须引证至少一项清单外交叉取证、是否要求独立复现 |
| `brief` | JSON 字符串，含 `contract.acceptance` 和等长 `evidence`。主控负责附原始要求、答复、撤销及相关回执。不预附额外依赖正文 |

`finished` 仍需要校验 `decision.outcome`。`invalid` 无判决，`passed/rejected` 附 `report`。`report.findings` 按序逐项含 `{criterion:"A1",pass:boolean,reason:string,evidence:[{id,quote}]}`，`suggestions` 为非阻塞文字数组，`gaps` 必为空。不得缺项、替换身份或遗漏交付。每项至少引用一次完整读取，所有完整读取均被引用。单条引用为原文中 3–256 字符或整个更短输出。`execution` 绑定同一组标识与 `role,attempt,child,model,engine,pid,tabId,paneId`。`observations` 记录 `id,tool,target,args,source,argsHash,contentHash,resultHash,version,bytes,pages`。每页有 `offset,size,hash`。另有 `requests,tokens`，计量来自实际响应。模型不能提交这些可信字段。

## 执行边界

- `ReviewerManager` 在发起前用私有文件原子占号。`TaskManager` 提供同一个并发队列。只启动自己创建的无焦点 Herdr 标签，核对前台 PID、可执行文件、cwd 及完整 argv。进程以空白环境、独立临时 HOME、一次性本地套接字启动。启动握手有超时，审查不按时间、轮数或 Token 强制结案。断线或取消会中止模型请求、清理自己创建的资源。
- 子进程使用真正的 `createAgentSession`、全新内存 Session、空资源加载器及四个覆盖内置实现的 SDK 工具。没有项目扩展、上下文文件、技能、历史消息或模型凭据。主控只为这份全新上下文调用原物理模型。每轮核对系统档案、工具集合、初始请求、历史模型响应和实际返回的工具页，最后还要与 SDK 终态一致。安全边界在受信的 Pi/Sigma 宿主与不可信的模型、工具数据、报告之间。没有声称防护恶意宿主扩展或同用户任意本地代码执行。
- [角色守卫](reviewer-role.md) 在主控逐次执行，精确目标、私有根与元数据先检查，再经原 Pi `read` 或 `ls` 及最终结果钩子，按已检查的文件描述符字节复核。`grep` 是单文件字面量过滤，`find` 是闭合叶目录的精确成员过滤，只处理获准数据，另核对相应工具仍启用且来源为内置。没有外部搜索进程、安装或联网。`read` 不切 UTF-8 字符，32 KiB 一页，连续偏移，部分覆盖失效。R1b 的文件类型、1 MiB 单文件、目录和敏感内容限制继续有效。Pi 无法读取的超长行也不能补读。变更或无法证明一致即失效。
- 默认不自动重试 SDK 或 Sigma 任务。仅消费方能决定业务结案。此功能不自动恢复任何历史任务。

## 重构后的文件位置

`runtime/main.ts` 调用 `runtime/modules/reviewer/extension.ts` 注册宿主端口。当前定向测试命令为 `bash scripts/test.sh test/reviewer/*.test.ts test/sigma/role-profile.test.ts`。重构后在 Pi 1.11.0 上验证了离线派发，在 Pi 1.12.0 上验证了版本拒绝，详见[原生 Linux 验收记录](./LINUX-HANDOFF.md#linux-results)。下面保留早期验证的命令与结果。

## 本次离线验证

在独立临时 HOME、agent 目录和项目中执行，未用真实凭据或现有 Herdr 会话。

```sh
node scripts/generate-role-fallbacks.ts --check
bash scripts/test.sh test/reviewer-role.test.ts test/role-profile.test.ts test/reviewer-protocol.test.ts test/reviewer-manager.test.ts
python3 -B scripts/reviewer_fixture.py
```

定向 61/61，无失败、跳过或取消，角色生成表与全项目 noEmit 通过。日志摘要 `c0839a23a14c8e8e6d3daf5a9e6c7844b07a30dad8506d11990a6e85b4648c00`。真实 Herdr + Pi + 本地 Faux 10/10，含主控拒绝、伪票、模型不符、拒读、越权、写入、撤销、材料变化和断线。类型检查和真实场景合并日志摘要 `4316572e521b5de8bc31d6abe67cf5b01189235b2d78e47e0978aa8a26cf6786`。

本次主控 `01a2af2e-400e-70f5-9af5-2f5cf3fa150f`，审查 `b86d7041-224d-4868-88a1-f902c98bee13`，任务 `476e568b-6e26-4483-8eaa-a17384720f74`，子会话 `01a2af2e-4a16-70fe-878b-794db3007e6a`，PID 1900474，`w1:t2/w1:p2`。6 次请求，Faux 估算 5764 tokens。读取入口，检索 limit，列目录，按导入名查找依赖并读取，A1 发现 3 小于 4 而拒绝。夹具验证真实接线和边界，未验证在线模型判断质量，未进行独立人工验收。
