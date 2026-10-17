# 历史验收与事故归档

归档日期：2026-10-18；来源为提交 549c672 的 TODO.md。最近一次运行代码的全量验证属于 549c672 批次（下文原记录称“后续独立批次”），不是本次文档拆分的新测试。本次仅检查文档和引用，不重跑运行时、模型或真机验收。

本文件保留历史结论、原始数字、会话/提交标识、证据路径及“不知道”的边界，不承担当前待办或执行授权。数字、PID、安装 hash 和工具可用性都是当时快照；/tmp 下的证据可能被系统清理，本次未删除或重新验证证据文件。规则与安全边界见 [维护说明](./MAINTENANCE.md)，当前任务见 [TODO](../TODO.md)。

原文可用 `git show 549c672:TODO.md` 复核；下文章节号只作导航迁移，不改变历史时间线。迁移前记录的仓库路径为 `/home/oyxl/Projects/pi-sigma`（main，上游 origin/main，另有 archive/phase-one）；不是本次额外检查的部署状态。

<a id="verification"></a>

## 1. 已完成与验证证据

这里归档已完成的修复和验收，不属于当前待办。最近一次为移除 `npm test` 别名的独立批次：935/935、0 fail / 0 skip，新增临时目录与共享 claim 残留均 0，见 §1.1i。`2237567` 的 934/934 与零泄漏结果只适用于之前的批次，见 §1.1h。以下数字、类型链接、进程和环境描述只代表各批次当时的状态，不能跨批次混用。

<a id="verification-batches"></a>

### 1.1. 历史修复批次（2026-10-17 至 10-18）

<a id="batch-a"></a>

#### 1.1a. 2026-10-17 生命周期修复边界

- 台账改为独立任务原子记录与删除 tombstone；旧总表只读兼容，坏数据拒绝覆盖。
- 单父 supervisor / 单 transcript writer 使用非阻塞进程身份租约；历史查看改为副本。续跑的所有权未知时拒绝，不放行第二个 writer。
- reload 复用真实运行时，不丢 controller / follow-up / 待交付报告，也不清父 abort 锁存。进程重启无法接管的活动记录 orphaned，不自动重放、不回收其 scratch。
- 启动/投递阶段支持取消及完整 wall budget；先停止再写诊断。删除等待真实 teardown，拒绝外部 writer，回收站失败保留源文件。
- TTL / quit 重新核对 idle/done，不能关掉用户手动续跑的孩子；不会向 transcript 输入 `/quit`。
- 首次升级须结束旧版活动任务并重启；之后的 reload 可保留监督器，但改监督器类方法应在任务结束后重启。该批次当时尚未进行真实 Herdr/TUI probe，只用隔离测试验证；后续真实验收见 §1.2，不把模拟后端当作真机验收。
- 本批验证：全量 812 项通过（0 fail / 0 skip，约 112 秒），另有 typecheck、角色生成无漂移、`git diff --check` 通过。仓库 Pi 类型 symlink 仍指向已移除的 1.1.0；此次仅在临时目录用类型 paths 与 Node resolve hook 指向已安装的 1.3.0，没有修改用户依赖或真实会话。新增 `test/lifecycle-safety.test.ts`、`test/reload-lifecycle.test.ts` 覆盖多进程并发台账、损坏保护、单 writer、reload 交付与取消、启动/投递取消及回收边界。

<a id="batch-b"></a>

#### 1.1b. 2026-10-17 后续加固

- 上批已提交 `6dd4e41`（Codex <codex@openai.com>），本批从干净工作区继续。
- stall fallback 的整份同步读改为有界尾读（最多 64 KiB）；监督的 pane 存活/页脚读取及启动探针改为异步 CLI，传递 AbortSignal。
- socket 合并并发拨号、流式 UTF-8 解码、连接代际隔离、重连清空旧帧，并按 event + pane 保留订阅；旧连接只结算自己的 pending RPC。
- 父 stop entry 按 session owner 持久化，冷启动挂报告前恢复；原生 assistant abort 可兼容旧会话，坏记录/读失败不唤醒工作。只有新 user 回合重新允许唤醒。
- 报告提取、task/attempt 写入、恢复读取均不再修剪首尾或补换行；不改写已有历史 artifact。
- 本轮验证只使用隔离会话、伪 Herdr 与临时子进程，不启动真实孩子、不操作用户正在运行的会话。
- 本批全量 830 项通过（0 fail / 0 skip，约 116 秒）；typecheck、角色生成无漂移与 diff 检查通过。慢 CLI 回归在沙箱外复核：沙箱内普通 Node 子进程 stdout 也会为空，不能把该环境症状误归为协议 BUG。

<a id="batch-c"></a>

#### 1.1c. 2026-10-17 网络与低频 CLI 加固

- 上批已提交 `023321b`，作者和提交者均为 `Codex <codex@openai.com>`。
- 网页与搜索响应在流式读取时按解压后的字节数限长（默认 2 MiB），不依赖 Content-Length。网页标注截断，provider 的 JSON/SSE 超限拒绝解析，并取消原响应体；不等待可能挂起的取消回调。
- 每次 HTTP 请求独立使用 30 秒完整期限，覆盖 DNS、所有重定向、响应头和最终正文；父取消同时生效。重定向/HTTP 错误/晚到响应主动取消，超时正确进入 provider fallback；共享 Exa 初始化的其他调用者可以独立停止等待。
- 生产路径的 Herdr gate、创建/改名/聚焦、进程检查、通知、显式中断、续跑交接、删除前检查、TTL/quit 与孤儿回收全部改为异步 CLI。同步 API 仅保留给旧探针/兼容调用，未宣称所有同步文件系统操作都已消除。
- 存活检查合并为工作区后台探测；清扫在整个异步周期内合并，不能碰 `mine`/`owned-live`/未知进程。TTL 与 quit 共享一次关闭，旧回收 epoch 不得释放新 writer；等待标记合并最新值，终态标记不会被旧标记覆盖。创建过程中取消会等到 tab 身份返回后回收，不再启动孩子。
- 代理/fake-IP 显式信任规则不变；当时尚待修复的连接层 DNS 绑定现见 §1.1d。仅用隔离数据、伪 Herdr 和临时进程验证，未连接真实会话或进行真实 TUI probe。最初验证借助临时 paths/resolve hook 指向本机已安装的 1.3.0；收尾检测到并行工作修改 `scripts/link-pi-types.sh` 并修复依赖 symlink，原样保留，非本轮写入。
- 最终全量 857/857 通过（0 fail / 0 skip，约 108 秒）；类型链接恢复后再次通过标准 `npm test`（857/857，约 110 秒）。typecheck、角色生成无漂移、`git diff --check` 通过。另行复测聚焦失败降级与共享回收路径 4/4 通过。

<a id="batch-d"></a>

#### 1.1d. 2026-10-17 DNS 连接绑定

- `25b9ed6` 已提交上一批网络期限和低频异步化修复（Codex <codex@openai.com>）。当前范围经用户确认：待修 BUG 与现有功能验收，[维护说明 §3](./MAINTENANCE.md#deferred) 暂缓功能仍不实现。
- 新增锁定运行依赖 `undici`，配套 fetch/Dispatcher；每个重定向重新校验全部地址，直连 lookup 仅返回已验证快照，HTTP/HTTPS 代理 CONNECT 也固定 IP，不把目标 URL 改写成 IP，保留原 Host/SNI 与证书验证。
- HTTP(S)/ALL_PROXY 和 NO_PROXY 保留大小写与域名/端口约定；代理凭据仅进入 CONNECT，不转发给源站。代理失败不退回裸直连；fake-IP/CIDR 的显式信任判据不变。
- 响应结束/重定向/取消/超时销毁本跳 Dispatcher，黑洞 CONNECT 回归确认对端实际收到 FIN。fetch 嵌套 DNS/TLS/超时错误保留分类，而不是统一误报 network。
- 本地真实 HTTP/HTTPS 连接与代理回归、既有网络策略/限长/取消/运营商回退共 50 项通过，typecheck 通过；未把本地协议服务器当作外网或真实 TUI 验收。
- 部署增加 `npm ci --ignore-scripts`，开发/测试随后 `npm run link-pi-types`。npm 安装曾清理额外 Pi symlink，已通过链接脚本恢复到原有 1.3.0 目标；不改用户 Pi 设置或真实会话。

<a id="batch-e"></a>

#### 1.1e. 2026-10-17 全量验收发现的目录与测试生命周期问题

- `c3aa56e` 修复首次并发创建 `tasks.d` 的真实 EEXIST 竞态：创建赢家必须重新 lstat 确认是目录，文件/symlink 碰撞拒绝；已有叶目录的祖先 symlink 也不再漏检。31 项定向目录/台账/生命周期/工具回归与 typecheck 通过。
- 测试目录检查器原先 120 秒只终止 npm，真实 `node --test` 子进程仍继续写入，导致提前快照和泄漏误报。现为异步启动与 300 秒硬期限，POSIX 超时回收本次独立进程组；不以扩大忽略名单消掉失败。
- 模块级 `isolateAgentDir()` 记录本进程实际创建的目录并在退出时清理；`tempDir()` 的删除 hook 推迟到 fixture 自己的异步 teardown 之后，防止 reload fixture 的最终报告写入重新创建根目录。前者确实存在累计泄漏，后者曾稳定留下一个 reload 根目录；只清理当前测试实际分配的根，不删除已有历史临时目录。
- 合入已有的托管 Pi 类型链接脚本修改，并补隔离仓库的版本切换/失效版本保留旧链接回归；未把链接测试写到实际 node_modules。
- 最终标准 `npm run verify:test-temp-clean` 通过：875/875，0 fail / 0 skip（约 124 秒），新增测试目录 0、共享 claim 0；typecheck 与 `git diff --check` 通过。安装登记检查也通过。此证据不包含外网或真实 TUI 运行。

<a id="batch-f"></a>

#### 1.1f. 2026-10-17 重连恢复

- 重连等待 `events.subscribe` 确认后才报告恢复，订阅拒绝/超时销毁连接并保留有限重试预算；显式重连也发出恢复事件，不吞恢复失败。
- 生产监督循环被恢复事件唤醒，从恢复后发起的权威快照重新建立事件序号基线；恢复前仍在飞的快照不能覆盖新基线。状态与等待说明仍以轮询和 transcript 为准，不假定服务端补发丢失事件。
- socket/Herdr 定向回归 41/41，通过生产循环重连回归与 typecheck；该批次当时未做真实 socket 断连验收；后续实测见 §1.2 第 1 项，不以模拟传输测试替代。

<a id="batch-g"></a>

#### 1.1g. 2026-10-17 探针回收围栏

- pane、manager、resume 三个旧验收脚本曾按 `σ/✓/↺` 前缀扫描并关闭未知 tab；活属主围栏不能保护 unclaimed 或过期的真人 tab。现只使用本次明确创建的 id，或本进程在本次运行内写入的精确创建 claim，绝不靠标签推断归属，不输入 `/quit`。
- 共同清理器在清单失败时仍回收已知 id；失败不冒充成功。环境保真探针只导出三个测试变量，不再把整份环境（可能含凭据）写到 `/tmp`。每次 pane 探针使用独立 session 根。
- 3 项隔离回归与 typecheck 通过，覆盖相同标签的外部 claim / unclaimed tab、清单失败和探针入口约束。此缺陷是历史 pane 消失的可行机制，但没有当时逐条关闭日志，不能断言是 §2.2 三次事故的唯一根因。

<a id="batch-h"></a>

#### 1.1h. 2026-10-18 验证入口脱离 npm（`2237567`，保留 npm test 别名）

- `bash scripts/test.sh` 依次执行只读角色漂移检查、类型检查、单测；支持定向参数透传。该批次保留 `npm test` 等 npm scripts 作为别名；后来删除 `test` 脚本的改动不属于此提交，见 §1.1i。安装登记改为显式 `pi install .` / `npm run register`，不再占用 install 生命周期钩子。依赖安装仍使用 npm，运行期依赖 `undici` 没有移除。
- 修复零泄漏验证从子目录启动时找不到 `scripts/test.sh`；类型链接使用 `cd` + `pwd -P` 解析，不再依赖 `readlink -f`。managed 版本不符、指针缺失或损坏均明确失败，不能静默跳过。CLI 与角色测试共用 `checkRoleFallbacks()`，保留确定性检查；新增 `__pycache__/` 忽略规则。
- 新增 10 项回归，覆盖子目录调用和失败码、缺少 `readlink -f`、版本指针异常、编译器异常退出、只读漂移检查、入口顺序及参数透传；修复前复现 6 项失败，修复后定向 33/33 通过。缺少 `readlink -f` 用隔离 shim 模拟，未声称在 macOS 真机验证。
- 从 `test/` 执行 `node ../scripts/verify-test-temp-clean.ts`：934/934 通过，失败/跳过均 0，单测耗时 159.3s，新增临时目录和共享 claim 残留均 0；角色漂移、typecheck、安装登记检查通过。未删除已有临时目录，未操作用户现有 pane 或重启服务。

<a id="batch-i"></a>

#### 1.1i. 2026-10-18 移除 npm test 别名（后续独立批次）

- 检查并纳入原有四项修改：`package.json` 移除 `test` 脚本，README 和生成器注释同步入口说明；TODO 恢复 §1.1h 的历史事实，在本节记录新改动，避免沿用旧批次验证结果。其余 npm scripts、依赖安装及运行期 `undici` 不变。
- 补充配置回归，确保不重新引入 `test` 别名或 `install` 生命周期钩子；既有入口回归继续检查不调用 npm、参数透传、执行顺序和漂移失败短路。测试本身不新增 npm 依赖。
- 本批定向验证 31/31 通过；另行负向核对 `npm --ignore-scripts --loglevel=error --logs-max=0 test`，退出 1 且报告 `Missing script: "test"`。这是入口行为核对，不向正式测试链路引入 npm 依赖。
- 从 `/tmp` 执行 `node /home/oyxl/Projects/pi-sigma/scripts/verify-test-temp-clean.ts`：完整执行角色漂移检查、typecheck 和 935/935 单测，0 fail / 0 skip，单测耗时 132.5s；测试临时目录前后均为 686，新增泄漏 0，共享 claim 新增残留 0。安装登记与 `git diff --check` 通过。此前 §1.1h 的 934/934 原样保留，不作为本批通过的证据。
- 本批没有重跑真实 Herdr/TUI 或 Windows 验收，也未修改用户设置、重启服务或删除已有临时目录；[当前待办](../TODO.md) 的验收缺口、§2 的历史归因及 [维护说明 §2](./MAINTENANCE.md#risks) 的风险边界不因本次回归通过而关闭。

<a id="real-acceptance"></a>

### 1.2. 真实环境验收证据与边界（2026-10-17 至 10-18）

1. V4b：通过私有 Unix relay 仅切断本次客户端，确认真实 Herdr 自动重连并恢复订阅，收到精确测试 tab 的关闭事件，独立权威快照仍可读取。未重启用户服务；断线期间的状态仍由生产轮询兜底，不宣称无损事件重放。
2. V11：真实 Pi TUI / 生产 pane runner 的 188,422 字节中文、emoji、首尾空白报告，与完整可解析 JSONL 及返回报告 SHA-256 一致；同文件续跑只新增一条 user 消息。这是明确大小的样本，不是任意长度或渲染帧率保证。
3. V12：真实 `confirm/select/input/editor/custom` 全部观察到 child-owned 等待标签、SDK start/end 配对及 Escape 取消；测试组件无真实权限或模型调用。上游 `custom()` 不带 title，因此仍归 `sigma:prompt`。
4. 可复跑：`node scripts/probe-local-acceptance.ts`，私有配置 + 仅 loopback 的确定性 provider，不读写用户认证/设置，不调用付费模型，不注入生产扩展白名单。最新成功证据位于 `/tmp/pi-sigma/local-acceptance-egUanI/result.json`（25 项通过，含真实工具守卫、写入后的 provider fallback 与三角色 self_report）；每次独立 claim 目录，只回收本次创建的精确 tab/workspace。
5. 真机发现 Herdr 把已订阅连接切为事件专用流，再发 RPC 或订阅会直接断开。订阅现在串行合并，并在新连接发送完整 union，重连只订阅一次；误用 RPC 在本地明确拒绝，不破坏活动流。真实客户端两次订阅均确认；socket/协议/验收保护共 49 项回归及 typecheck 通过。
6. 真实生产 TaskManager + pane runner + Pi 流式进程取消验收通过：取消前登记 terminal waiter，确认实际 attempt 收尾为 cancelled，等待额外重试窗口后仍仅一个 attempt、没有第二次 provider 请求。fixture scratch 只有在已知 writer 收尾后才删除；父会话 abort 的显示/唤醒策略仍由既有隔离集成回归证明，不把这里的显式 cancel 冒充 native 父 ESC 全链路。
7. `/live` 内嵌转录视图仍曾每 500ms 同步全读 JSONL，且渲染时重复扫描目录。现为异步有界显示读取（尾部 2 MiB / 最多 4000 渲染行，超限明确提示）、已知路径/未变文件缓存、单次在飞与最新选择合并；切换/重试/关闭不接受旧读取结果。JSON 标量不再使视图抛错；权威监督、原始 transcript 与报告 artifact 不改写。新增 8 项读取/竞态回归，连同 live 选择/等待测试共 21/21 通过，typecheck 通过。真实 Pi TUI 使用 3 MiB JSONL 验证尾部/限长提示、prompt 切换与关闭；这条夹具的 manager record 是明确模拟的 terminal 展示记录，不冒充真实任务生命周期。
8. 完整生产父扩展的原生中断验收发现：Pi 的 `stopReason: aborted` 会保留非空部分正文，旧 runner 会误收为 completed；投递期间快速中断还可能落进过晚建立的扫描基线。现拒绝 aborted/error 正文作为完成报告，扫描从投递前基线开始；中断 epoch 定位到实际记录，不再吞掉同一读取批次内后续的 user/最终答复。原始部分正文仍保留在 transcript，不改写历史 artifact。6 项新增回归、监督/报告/self_report 共 119/119 与 3 项探针保护通过，typecheck 通过。
9. `node scripts/probe-native-abort.ts` 通过完整父 main + 实际 subagent 工具 + 真实父/子 Pi 流式进程验收：原生父 ESC 持久化停止状态；子原生 ESC 后保持暂停，父 reload 保留停止策略和一个 attempt；由属主关闭已中断子 pane 后只取消/交付一次，无父新回合或 sibling 重启。3 项成功证据位于 `/tmp/pi-sigma/native-abort-4Hk5GR/result.json`。每次使用独立 claim 命名空间、仅 loopback provider、私有配置与精确创建身份；未重启服务、未操作用户现有 pane。
10. explorer/librarian/fixer 真实调用 `self_report` 后分别交回原始 JSON/整数/自由格式正文；TaskManager 与 attempt artifact 原文一致，状态 completed 与自报 verification=not_run 明确分离。真实同文件续跑不调用 self_report 时不继承旧声明，第一 attempt artifact 保留；冷加载真实台账后 get/harvest 与最新声明一致。fixture 只在已知 writer 和所属表面关闭后删除自己的 scratch。完整 908 项曾全绿，但并行活探针新建的一个全局 claim 触发泄漏门禁；该探针随后已回收，现探针及其子进程均独立 claim 命名空间，不把并行活资源当成测试通过或 runtime 泄漏修复证据。此后已另行重跑严格零泄漏门禁，结果见 §1.4，最近一次见 §1.1i。
11. 真实 fixer 使用受守卫的 `write` 写入授权 fixture 文件后收到 HTTP 429；生产 TaskManager 将 quota failure 推进到备用模型，新的 session sibling 保留文件原文、Task 与权限，收到“副作用/归属未知、不得自动回滚”的交接。只有两个 attempt、一次模型推进；Pi 的回合自动重试仅在私有 fixture 配置中关闭，未改生产策略。该项包含在上方 24 项实测；9 项验收工具保护与 typecheck 通过。
12. 真实 explorer 的 `read` 拒绝 fixture `.env`，无 glob 目录 `grep` 返回窄查询诊断，按诊断提供安全文件 glob 后正常读回证据；三次工具响应均不泄露虚构秘密，原文件不变。fixture workspace 独立于 `/tmp/pi-sigma` 私有 scratch 命名空间，未放宽守卫或读取用户秘密。25 项真实验收、10 项验收工具保护及 typecheck 通过。
13. 两个 stalled A/B npm alias 原用分号，首臂失败会被后臂成功掩盖；现用 `&&`，任一臂失败即保留非零退出。6 项纯 shell 回归验证首败短路、次败传播及双成功，兼容 npm 与直调 node 两种入口，不启动真实模型或 pane。
14. `node scripts/probe-reclaim-acceptance.ts` 使用两份新建 Herdr workspace、私有 claims 和真实独立属主进程（不启动 Pi/模型），实测 live foreign / mine / unclaimed 均保留；属主退出后只回收本地孤儿，另一 workspace 的真实 tab 仍保护其 stale claim，再由所属 workspace 回收。3 项通过：`/tmp/pi-sigma/reclaim-acceptance-PULMkV/result.json`。精确身份清理，兼容 Herdr 自动移除空 workspace；首次夹具清理失败遗留的唯一 shell 也已按已知 ID + 原始 cwd + zsh 复核后关闭，未触及用户 tab。
15. **2026-10-18 真实输入/滚轮压力验收**：`python3 scripts/probe-responsiveness.py --server-binary /home/oyxl/.local/share/herdr/local-backups/focus-20261018-b3ta27/herdr --native-abort` 通过。使用实际安装的修复版客户端、备份旧后台、真实 Pi 1.3.0 / 生产 pi-sigma，分别覆盖原生全屏与 open-tui 全屏；每种界面均实际派发三个持续流式输出的子进程，父/子每路约 85–89 kB 输出，模型响应仅来自 loopback 确定性 provider。共 100 次按键、24 次滚轮；后者检查真实 VT 画面的编号顶行向旧消息移动，不以 raw ANSI 子串或工具状态冒充回显。最新证据 `/tmp/pi-sigma/responsiveness-9nar03xn/result.json`：并行输出时按键回显 P95 原生 109.31ms / open-tui 92.02ms，最慢 120.92ms；滚轮 P95/最慢分别 128.26ms / 118.27ms。前一轮亦通过，但不挑较快一轮代替复测结果。
   - 同一私有服务上的完整父扩展 native-abort 三项再次通过，证据 `/tmp/pi-sigma/responsiveness-9nar03xn/tmp/pi-sigma/native-abort-qyTe6h/result.json`；原生 ESC、reload 与关闭已中断孩子后仍仅一个 attempt、一次交付，没有父/子自动重启。压力测试两种界面各自也检查了父原生 ESC 后 2.5 秒无新增编排请求。
   - 测量保护：先建立唯一 editor 前缀并要求输入后的新画面；滚轮先退出 follow-bottom，再测逐次向上位移，避免新增输出与首个滚动相抵造成假失败。固定测试会话名排除 Pi 的自动命名请求；实际抓到的额外请求正文是 `Name this session from the transcript below`、不含工具，不是子 agent 重启。仅改 fixture，不关闭用户命名功能或削弱运行时中断策略。`test/responsiveness-probe.test.ts` 覆盖旧画面、缺回显及空/非法样本拒绝；C 观察器自测重建部分重绘。
   - 重放需 Python 3、C 编译器，以及 `--herdr-source` 指定源码中已构建的 libghostty-vt 静态库；不安装额外 Python 包。探针的配置、台账、scratch、claims 与 provider 均隔离；私有进程退出，测试早期失败留下的 12 个自建共享 scratch 和对应空/任务台账已在确认属主退出后移入各次 evidence 的 `reclaimed/`，未删历史文件。未重启用户服务或向用户现有 pane 发测试输入。
   - 边界：这是实际 WSL PTY → Pi → Herdr VT 输出测量，不是 Windows Terminal GPU / 中文输入法 / 任意负载的验收。computer-use 技能明确禁止自动操作终端应用，本轮未绕过它做 Windows UI 注入；不据此声称所有卡顿来源已被排除。

<a id="herdr-input"></a>

### 1.3. Herdr 当前输入缺陷修复、安装与验证（2026-10-18）

这些已完成项不等于 §2.2 的历史事故已唯一归因；下列 PID/hash 均为当次安装或验收快照，本次整理未重查进程。

- 2026-10-18 Herdr 源码修复已提交：`/home/oyxl/Projects/herdr` 的 `fix/input-forwarding-pane-close` 分支，`1ed6992b` 修复 confirmed keyboard 模式下延迟分片的 `ESC [ I/O` 焦点报告被拆成真实 Esc 与普通文本。只补齐 host report continuation 识别，不吞真人 Esc、不改 pane 关闭策略；`cd902658` 单独修正 WSL 的 OSC4 测试假设及服务尚未装好 signal handler 就发信号的测试竞态。两笔作者/提交者均为 `Codex <codex@openai.com>`。
- 三层回归覆盖生产 framer、client shell → pane encoder 及真实隔离 server/client PTY；最后一层使用两个独立子进程，确认延迟 focus 不注入 Esc、不误关 pane，真人 Esc 仍交给正确子进程，精确关闭一个 pane 不影响另一个。生产修复反向撤回时，framer/转发/真实 PTY 均已复现失败，恢复后通过。Linux `just ci` 全量 4033 项通过（另 14 项既有忽略），strict clippy、maintenance 与集成测试通过，docs contract 7 项通过；`just check` 的 Windows cross-lint 因缺 SDK 未通过，未擅自下载 SDK 或接受许可证，不宣称全平台门禁通过。
- **2026-10-18 已授权安装**：用户明确同意切换后，以 `just build` 编译正式 release 优化版（3m43s），原子替换 `/home/oyxl/.local/bin/herdr`；未安装 debug 版、改配置或重启后台。旧版备份 `/home/oyxl/.local/share/herdr/local-backups/focus-20261018-b3ta27/herdr`，SHA-256 `14d9e8bc8b4a9e0118d77c32266f76d461f09b40342eb23752960bd89f59929d`；安装版 SHA-256 `1e7bec0e22d147ff337c1afd17f283b82204a57c8f0aebc7b1cc8a4181bb05b7`，与 release 产物一致。版本号仍为 0.9.5，此为本地补丁，不冒充上游发布。
- 安装验收：备份旧版在独立 server/client PTY 中重现多发 `Esc [ I`（expected `[113,122]`，actual `[113,27,91,73,122]`）；release 产物及**实际安装客户端 + 备份旧版后台**均通过四项检查：split focus 不漏 Esc、真人 Esc 有效、精确关闭仅影响指定 pane、detach 不结束后台或剩余 pane。可复跑本机 `.local/verify-installed-focus.py <客户端路径> [--server-binary <后台路径>]`，新/旧混用证据目录 `/tmp/hfi-x5b_46bq`；只操作独立 socket 和测试自建表面，测试进程均已退出。安装后真实 `herdr status` 协议 22 / endpoint generation 1 兼容，原后台 PID 1064 与原客户端 PID 1063 未变，后台 executable hash 仍为备份旧版。
- **修复版已在真实客户端生效**：安装后旧客户端 PID 1063 退出，后续只读复核发现新的交互客户端 PID 174076（`pts/2`）；`/proc/174076/exe` 的 SHA-256 与上述安装版完全一致，确认不是仅替换磁盘文件。原后台 PID 1064 及旧 executable hash 未变，无需重启后台即可应用客户端输入修复。按用户“你来测试”的要求，现已以代理实测覆盖 Working/输出时按键与滚轮链路（§1.2 第 15 项），不再把此项只留给用户手动验收；不把进程 hash 或 PTY 测量冒充 Windows GPU/输入法及主观流畅度证明。历史三次关闭也仍未唯一归因。以后换客户端可用 `Ctrl+B` 松开后按 `q` detach，再运行 `herdr`，不是关闭 pane。

<a id="feature-acceptance"></a>

### 1.4. 现有功能验收矩阵与历次门禁

角色默认单源、`/pi-sigma` 角色 tab 与会话临时覆盖已实现并完成下列验收。这里保留 2026-10-17 至 10-18 的历次证据，不把旧批次数字当作最新结果；最近一次代码验证见 §1.1i。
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

历史门禁（2026-10-17）：`node scripts/verify-test-temp-clean.ts` 完整执行类型检查、角色生成漂移检查与 **923/923** 测试，0 fail / 0 skip，约 131 秒；新增测试目录 0、共享 claim 0。安装登记与 `git diff --check` 通过。真实验收分别为 local 25 项、完整父扩展 native-abort 3 项、跨进程回收 3 项（路径见 §1.2），其私有 claim 均已清空，创建的已知表面均回收；没有启动付费模型、重启用户服务或清理历史 evidence 目录。§2.1/§2.2 的历史唯一根因仍缺证据，不标作“全部 BUG 已彻底修复”；[维护说明 §3](./MAINTENANCE.md#deferred) 暂缓项及 [维护说明 §2.1](./MAINTENANCE.md#fixer-security)/[维护说明 §2.2](./MAINTENANCE.md#tab-claims) 已知取舍原样保留。

输入测量批次门禁（2026-10-18，早于 `2237567`）：新增输入测量防误判回归后，`node scripts/verify-test-temp-clean.ts` 再次完成 **924/924**，0 fail / 0 skip，约 161 秒；角色无漂移、typecheck、临时目录 0 新增泄漏、共享 claim 0 新增。第一次 924 项本身也全过，但资源快照与另一个实际 `node --test` runner（PID 181441）重叠，看到的三个目录随后自行消失；确认该 runner 退出后重跑得到上述严格门禁通过，没有修改忽略名单或把第一次误报当成 runtime 泄漏修复。§1.2 第 15 项真实压力/原生中断已跑通两轮；另在真实 Pi 已启动时对**私有验收控制器**发 SIGTERM，确认非零退出且自建 server/client 均退出（`/tmp/pi-sigma/responsiveness-6ig0aw5z`），测量保护单测再次 1/1。安装登记与 diff 检查通过。该次验收观察到用户原 server/client PID 1064/174076 与各自 executable hash 保持不变；这不是本文整理时的新进程快照。

**本轮不做**：[维护说明 §3](./MAINTENANCE.md#deferred) 暂缓功能、沙箱实现/安装/探测；也不增加自动角色路由、嵌套、模型竞赛、复杂调度、新 dashboard 或通用 stalled/blocked 框架。当时用户授权待修 BUG 与现有功能验收；这些记录不构成以后自动运行探针、修改暂缓功能或操作现有 pane 的授权。

<a id="historical-incidents"></a>

## 2. 历史原因未查实

以下保留的是事故事实、已修复的相关机制和缺失证据，不等同于仍可复现的已定位 BUG。不能用当前回归通过来补造当年的唯一根因。

<a id="interval-incident"></a>

### 2.1. V14：历史失败已找回，原事件的时钟变化仍无日志

- 2026-09-03 19:28 UTC 的原始 `run` 输出现已找回：`46.49006ms`，`test/stalled.test.ts:657`，`the interval must raise the marker on its own`，actual=false / expected=true；不是 teardown/disarm 断言。证据：home 会话 `2026-09-03T19-18-43-196Z_fe099172-f316-4127-bb78-4f220ba718db.jsonl` 的 entry `5ea88464`，对应 `npm test`。
- 当时等待函数用 `Date.now()` 的 3000ms deadline；`f36731e`（2026-09-05）已经将它改为计数真实 20ms poll，避免墙钟向前跳时过早返回。新增回归只替代墙钟、不替代真实 timer，确认 forward-step 不耗尽等待预算及未命中仍有界；原生产 interval 自行抬标/收尾测试保留并通过。
- 追加 12 次真实 interval 定向运行全部通过（与全量验收并发，无伪 timer 或手动刷新 marker）。能证明旧 deadline 存在早退机制且当前已防回归，但当时没有时钟轨迹，**不把该机制断言为历史事件唯一根因**。再失败必须保存完整 `✖` / AssertionError / actual / expected / at，而不是凭汇总修改生产逻辑。

<a id="pane-incident"></a>

### 2.2. 2026-09-13 静默探针期间三次 pane 消失

2026-09-13 跑静默工具探针时，三个 attempt 全部以 `pane disappeared while the child was running`（`premature_exit`）收尾，
生命周期异常规律（≈5m20s）；attempt 1 还留下一条 22:02:44 的 ESC 中断证据，而那条不是我发的。
原排查曾考虑人为中断、claim 清扫误判或其他会话 sweep 越界；用户已否认手动操作，不能再按人为关闭结案。

- 2026-10-17 用户更正：**没有手动中断过**，不按人为操作关闭本项。已找回任务 `0a0e4527-7acb-42a1-9e14-ad6090712920` 的原始父 `sigma_result`（home project 会话 `2026-09-12T21-32-41-849Z_01a09789-6ff9-7025-bddd-bab7b465d160.jsonl`，entry `acf4d2c0`）：对应 pane `wZ:p2T/p2V/p2W`。
- 新证据：Herdr client log 在 `2026-09-12T22:02:44.015906Z` 起记录多次 `raw_input: flushing lone escape after input timeout`，约 40ms 后首子会话 `04199e4b...` 的 `run` 变为 aborted（SIGTERM，276304ms，timedOut=false）；原调用明确传了 timeoutSeconds=600，不能再归为默认 300s wall。该日志支持终端输入解析/转发链路嫌疑，但不含目标 pane ID，**不能单凭时间接近证明 ESC 唯一来源，更不能解释三次关闭**。
- 当前生产回收路径已通过 §1.2 第 14 项真实跨进程/双工作区验收，旧探针 prefix 清理漏洞也已修复；缺少当时 server 端 tab.close/退出原因日志，仍不能把其中任一机制写成历史事故唯一根因。现有 server log 不覆盖该时段，不能假装历史问题已彻底结案。
- 历史归因边界：这次 focus continuation 回归来自上游 `898f733f9`（2026-09-29），**不能用它解释更早的 2026-09-13 三次消失**。Herdr 关闭链路中未发现通用的约五分钟活 pane 回收器；agent 启动期限仅更新托管元数据，不能等同于 pane 自动关闭。现有回归证明当前输入缺陷已修，不补造历史关闭原因。

后续输入修复、安装与回归见 §1.3；再次发生时须保留目标 pane、时间、关闭来源及 server/client 日志后重新立项，不能重复套用缺证据的历史推测。

<a id="legacy-designs"></a>

## 3. 历史设计文档索引

原 `doc/` 的三份文档于 2026-09-13 删除，仍有效的规则现见维护说明，待办与历史证据已分离；读原文走 git 历史：

```bash
git log --diff-filter=D --oneline -- doc/
D=<删除commit>
git show $D^:doc/pi-sigma-run-sandbox-design.md            # bwrap 沙箱：更细的实测记录与六条决策
git show $D^:doc/pi-sigma-model-fallback-design.md         # 模型降级链：C1-C12 表、分类器正则、真机 fixture
git show $D^:doc/pi-agent-constraints-hardening-report.md  # 硬约束固化报告：P0/P1/P2 与逐条约束映射
```

更早的 `DESIGN.md` / `DESIGN-v2.md` 同理（代码注释里的 `§x` / `D-number` 是历史考古指针）。

<a id="legacy-environment"></a>

## 4. 迁移前的工具环境记录

1. bash 工具 120s **无输出**即杀（`bash-timeout-guard` 扩展）。跑测试/探针用
   `~/Tools/scripts/idle-run <idle> <max> -- cmd`，**两个参数都要显式传**（脚本里 `MAX` 省略即 0 = 无墙钟上限），命令必须自带进度输出。
2. **超过 5 分钟的构建/编译交给用户**（输出确切命令 + 验收标准）；用户已要求的秒级到几分钟验收自己跑，未要求就不运行。
3. 命令被 timeout 杀掉后，**不许**用 `setsid`/`nohup`/`&` 甩到后台再轮询。
4. 派子代理**新建**任务必须显式给 `workspaceRoot`（`resume` **不需要**传，传了会被忽略并在返回文案里说明，因为 resume 沿用原任务的 workspace 与权限根）；`timeoutSeconds` **不用传**，`clampTimeout` 缺省 1800s 就是护栏（见 [维护说明 §3.3](./MAINTENANCE.md#non-goals)①）。派发只有 push 一种交付，`wait` 已不存在（[维护说明 §1.2](./MAINTENANCE.md#invariants)）；要一次拿多份报告用 `subagent_status` 的 `collect`——纯读、不等，还在跑的只会列出来。
5. 本地 `rm` 禁止（只输出命令）；`/home/oyxl/miniconda3` 只读；网页正文用 `websearch`/`agent-browser`，不用 curl。
6. 上面这些只约束"模型手里的工具"——fixer 的 `run` 内脚本拿的是本用户全部权限（见 [维护说明 §2.1](./MAINTENANCE.md#fixer-security)）。

本节保留原工具环境约束的文字，尤其 bash-timeout-guard、idle-run 和 websearch/agent-browser 等特定工具描述；这些工具在新执行器中是否存在、120s 静默期限是否适用，本次未检测。通用工作约定见[维护与验证约定](./MAINTENANCE.md#work-rules)，不把旧工具行为当作当前事实。
