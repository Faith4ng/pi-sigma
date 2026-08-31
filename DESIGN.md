# pi-sigma 借鉴 omo-slim 的派发与交互升级设计

> 目标：把 oh-my-opencode-slim（omo-slim）编排机制中经过验证的派发/交互设计，移植到
> pi-sigma extension（`~/.pi/agent/extensions/pi-sigma-runtime/`），补齐 pi-sigma 在
> "运行中交互"与"派发模型"上的空白。工作量不设限，全部可学习项均纳入。

## 实施状态

- **Phase 1：已实现**（E7、E3、E5、E8 拒绝/重派纪律）
- **Phase 2：已实现**（E1 `subagent_message`、E2 `subagent_revive`）
- **Phase 3：已实现**（E4 `subagent_spawn`/`subagent_collect`、E6 completed 会话延续复用）
- Runtime source：`runtime/`（Git source of truth）
- Live deployment：`~/.pi/agent/extensions/pi-sigma-runtime` → 本仓库 `runtime/` symlink
- Tests：`npm test`（Node.js native test runner，含 Phase 3 用例）
- Real RPC verification：`npm run test:rpc:e1`、`npm run test:rpc:e2`、`npm run test:rpc:e4e6`（调用 provider）

## 0. 背景与架构事实

### 0.1 两套机制的定位差异

| 维度 | omo-slim | pi-sigma 现状 |
|---|---|---|
| 派发 | 原生 `task(..., background: true)`，非阻塞、回合结束即返回 | `subagent_spawn` 立即返回 + `subagent_collect` 按需阻塞；`subagent` 同步等价保留 |
| 运行中交互 | `task_status` 查状态、`task_message` 传话、`task_cancel`/`task_revive` 取消与复活 | 已有 `subagent_status`、`subagent_message`、`subagent_revive`；用户可 `/live` 观察/取消 |
| 会话复用 | 复用池（`maxSessionsPerAgent` 默认 2）+ 短别名 | `subagent_revive` 支持失败复活与 completed 延续；角色池上限 + 窗口 + REUSABLE 标记 |
| 防重复派发 | `tool.execute.before` 守卫，拒绝同 objective 重复 spawn | permission-aware duplicate guard 已实现，可显式 `allowDuplicate` |
| 对账 | Background Job Board 三区（active / unreconciled / reusable）system-reminder 注入 | active / queued / unreconciled Job Board、`reusable` 标记与显式 reconciliation 已实现 |

### 0.2 已验证的 pi-sigma 架构事实（可行性依据）

以下结论基于对 `pi-sigma-runtime` 源码的逐文件阅读：

1. **child 通信是 pi 原生 RPC（stdin/stdout JSON）**。`runner.ts` 的 `send()` 通道在
   `agent_settled` 事件触发前保持打开；E1 用 correlated request id 发送
   `{ id, type: "prompt", message, streamingBehavior: "steer" }`，并延迟关闭 stdin 处理临界竞态。
   → 运行中追加消息已通过真实 streaming RPC 验证。
2. **child session 全程持久化**：`TaskRecord.childSessionPath` / `AttemptRecord.sessionPath`
   记录每次尝试的 session 文件；child 是普通 `pi --session-id` 进程（`runner.ts` 已处理
   "No project session found ... creating a new session" 告警），支持按 session id 重启。
   → E2 已用取消后原 `taskId` / `sessionId` / `sessionPath` 续跑的真实 RPC 实验验证。
3. **TaskRecord 已携带稳定去重键**：`objectiveHash` 规范化 role/workspace/task，
   `duplicateKey` 再纳入稳定 read/write roots，并排除每任务 scratch；`systemSnapshot.sha256`
   继续记录每次实际 child prompt envelope。
4. **等待者机制现成**：`TaskManager.waiters: Map<taskId, Waiter[]>` + `resolveWaiter()` 逐个兑现——
   E4 的多 waiter（并发 collect/同步 subagent 挂同一任务）直接复用。
5. **失败分类完备**：`CHILD_FAILURE_KINDS` 九类 + `retryable` 标记；仅基础设施失败自动重试
   （`MAX_ATTEMPTS=3`），超时/接受后失败为终态——这是本设计多项机制的动机。
6. **并发硬上限**：`MAX_ACTIVE_CHILDREN = 3`，`pump()` 队列泵送；`cancel()` 保留
   session/report artifact，`subagent_revive` 将同一 TaskRecord 重新排队且不进入自动 sibling retry 链。

### 0.3 术语约定

- **child**：pi-sigma 派发的子进程（explorer / librarian / fixer 三角色）
- **父 / 主模型**：调用 `subagent` 工具的 orchestrator 会话
- **对账（reconcile）**：主模型已读取并消化某任务终态报告的动作

---

## 1. 项目总览

| 编号 | 项目 | 一句话 | 依赖 |
|---|---|---|---|
| E1 | `subagent_message`：运行中传话 | 向运行中 child 排队非打断消息，纠偏不推倒重来 | — |
| E2 | 取消保留 + `subagent_revive`：复活 | 终态任务按原 session 复活续跑，保住已投入工作 | — |
| E3 | `subagent_status`：父侧状态查询 | 主模型可读的只读任务状态，非阻塞模式配套 | — |
| E4 | spawn / collect 分离 | 派发立即返回、收集按需阻塞，慢 lane 不再拖住整波 | E3、E7 |
| E5 | 重复派发守卫 | 同信封哈希未对账任务禁止重发，直接返回旧报告 | E7 |
| E6 | 会话复用（迭代暖启动） | fixer 返工/迭代沿用原 session 上下文 | E2 |
| E7 | Job Board 对账状态 | 终态任务显式标记未对账，防结果丢失 | — |
| E8 | prompt 纪律小件 | 任务拒绝指令 + 重派纪律 + 补充消息契约 | E1 |

实施分期建议：

- **Phase 1（独立、低风险）**：E5、E7、E3、E8 的拒绝指令部分
- **Phase 2（交互打通）**：E1、E2
- **Phase 3（派发模型升级）**：E4、E6

---

## 2. E1 — `subagent_message`：向运行中 child 传话

### 2.1 借鉴来源

omo-slim `task_message`：向运行中专家排队一条**非打断**消息；回执仅代表传输层接收。
配套纪律：父侧只发"简洁、非打断"的通信。

### 2.2 解决的痛点

pi-sigma 派发后完全失联。child 跑偏的唯一出路是等它撞墙（浪费全部已投入 token）或让用户
手动 `/live` 取消。典型场景：

- explorer 在错误的目录里深挖，父从别的渠道已得知正确位置
- fixer 采用了与另一条并行 lane 冲突的方案，需要立即约束
- 审查发现可以在 writer 还在运行时提前送达，缩短返工环

### 2.3 设计

**新工具**（`main.ts` 注册，与 `subagent` 并列）：

```
subagent_message({
  taskId: string,          // 必填；8 位前缀模糊匹配同 /tasks 显示
  message: string,         // 补充指令/信息
})
```

返回：`{ queued: true, deliveredToAttempt: attemptId }` 或明确错误。

**传输路径**：

1. `TaskManager.sendMessage(taskId, message)`：校验任务处于 `running`/`retrying`，
   追加 `FollowUpRecord` 到 TaskRecord，经 `runTask` 持有的通道转发给活动 child
2. `runner.ts runPiChild`：通过 `onFollowUpReady(sender)` 暴露 attempt-local 反向通道
   （`ChildRunOptions` 增补），实现为复用 `send()` 发送：
   ```json
   { "id": "<new-request-id>", "type": "prompt",
     "message": "<follow-up envelope>", "streamingBehavior": "steer" }
   ```
3. follow-up envelope 格式固定：
   ```
   [Pi Sigma parent follow-up — not a new task]
   <message>
   Incorporate this into your current task. It does not change your role
   or authorized roots. Your final report must still cover the original task.
   ```

**状态记录**：`TaskRecord.followUps: FollowUpRecord[]`（types.ts 新增）：

```ts
interface FollowUpRecord {
  followUpId: string;
  sentAt: string;
  message: string;
  attemptId: string;
  requestId?: string;
  ackedAt?: string;      // correlated prompt response success 后标记
  warning?: string;
  error?: string;
}
```

**边界与错误处理**：

- 任务非活动态（queued/completed/failed/cancelled）→ 返回明确错误文本，提示改用
  `subagent`（新任务）或 `subagent_revive`（E2）
- child 已发出 `agent_settled`（stdin 已 end）→ 同上
- 写入后 30s 无 correlated RPC response → 返回 `queued: true` + warning，并继续等待 late ack；
  任何有效 follow-up 写入/ack 均重置 idle activity
- 重试衔接：attempt 切换时未确认的 follow-up 不自动重放（重试是新兄弟进程），
  在失败/重试报告中列出，由父决定是否重发

**child 角色指令更新**（`runner.ts ROLE_INSTRUCTIONS` 三角色共同追加）：

> You may receive parent follow-up messages during the task. Treat them as
> corrections to the current task, incorporate them, and ensure the final
> report still covers the original request.

### 2.4 实施与真实 RPC 验证结论

- streaming 时使用 `streamingBehavior: "steer"`；裸 `prompt` 不作为 fallback。
- 每条消息使用独立 request id；只有 matching `response.success` 才写 `ackedAt`。
- `agent_settled` 遇到 pending ack 时暂不关闭 stdin；ack 成功后等待 follow-up 的
  `message_start` / 后续 settled，拒绝则在没有其他 pending 消息时正常收尾。
- 写入与 ack 都计入 `idleTimeoutSeconds` activity。
- 真实实验在 child 已进入 `model responding` 后发送 correction，收到 correlated ack，
  最终报告包含 `STEER_ACCEPTED` 与“authorization roots do not change”；可用
  `npm run test:rpc:e1` 重现。

### 2.5 验收标准

- [x] 运行中任务可收到消息，报告体现消息内容；`/live` 可见 follow-up 文本
- [x] 非活动态任务收到消息返回明确错误而非静默丢失
- [x] TaskRecord 持久化全部 follow-up；`/tasks` 显示计数
- [x] 单元测试：状态机、attempt 绑定/不自动重放、envelope 拼装

---

## 3. E2 — 取消保留 + `subagent_revive`：复活

### 3.1 借鉴来源

omo-slim `task_cancel`（取消但保留 child session）+ `task_revive`（cancel-and-resume）。

### 3.2 解决的痛点

pi-sigma 的取消与超时都是**全损**终态：child session 文件还在磁盘上
（`childSessionPath`），但没有任何路径能续用它。超时场景尤其痛——`failureReport`
只能建议"排查后手动重试"，而重试意味着 100% 重复已完成的探索/实现工作。

### 3.3 设计

**原则：取消与终态失败不再删除续跑的可能性；复活是显式的、计成本的、不自动的。**

**新工具**：

```
subagent_revive({
  taskId: string,               // 目标终态任务
  message: string,              // 续跑指令（为什么复活、接下来做什么）
  timeoutSeconds?: number,      // 新的墙钟预算（超时速救时通常要调大）
  idleTimeoutSeconds?: number,
})
```

**状态机扩展**：

```
cancelled / failed / orphaned ──revive──▶ queued ──slot──▶ starting（新 attempt，resumedFrom 指向源 attempt）
```

- `TaskRecord` 新增 `revivedFrom?: { taskId, attemptId, reason }`
- 复活的尝试在 `AttemptRecord` 标记 `resumed: true`
- 复活任务沿用原 `taskId`（报告链连续），`attemptNumber` 不占用自动重试预算
  （`MAX_ATTEMPTS` 只约束基础设施自动重试；显式复活单独计数 `reviveCount`，
  上限 `MAX_REVIVES=3`，防止无限复活循环）

**执行路径**（`task-manager.ts`）：

1. 校验：源任务是 `failed` / `cancelled` / `orphaned`，从最近 attempt 向前寻找仍存在的
   native session artifact；`completed` 明确拒绝并提示 E6，角色不变（复活不升权）
2. **权限信封重算**：沿用原 `readRoots`/`writeRoots`；若用户要求变更
   （本期不支持变更，变更即拒绝并建议新任务）→ 保证复活不引入新授权面
3. 清理旧 scratch 并创建 distinct fresh scratch root；以源 attempt 的原 `sessionId`
   重新 spawn（`runner.ts` 使用同一个 `--session-id`），prompt 为复活 envelope：
   ```
   [Pi Sigma revive — resuming your previous session]
   Original task: <原 task 摘要>
   Why you were stopped: <cancelled/timeout/failure 分类>
   Continue with: <message>
   Your final report must be complete (five sections) and cover the whole task.
   ```
4. 当前 task report 继续写 `reports/<taskId>.md`；每个 attempt 的旧报告另写
   `reports/<taskId>/<attemptId>.md`，因此 revived report 替换当前报告但不覆盖历史 artifact

**与现有机制的边界**：

- 每次复活只执行一个 resumed attempt，即使结果 `retryable=true` 也不触发自动 sibling
- 复活产生的报告替换 `finalReport`，旧报告保存在 attempt-local artifact
- 原 `taskId`、role、read/write permission envelope 不变；attempt/session lineage 明确持久化
- `/live` 可查看同一 transcript 的续写并显示 `REVIVED`；`x x` 再次取消后仍可在上限内复活

### 3.4 验收标准

- [x] 取消的任务可复活，续跑保留取消前的全部上下文（真实 native transcript 连续性已验证）
- [x] `wall_timeout` / 其他终态失败保留 attempt report，可用新的预算显式复活
- [x] 复活不改变角色与授权根；`revivedFrom` / `reviveHistory` 链完整持久化
- [x] `reviveCount` 超限拒绝；completed 任务走 E6 continuation（延续 envelope + 前轮 Conclusion）
- [x] 单元测试：状态机、累计 attempt 编号、预算上限、permission envelope、missing session

真实实验先在 child 完成一次 `read` 后取消，再调用 revive；结果保持同一 `taskId`、
`sessionId`、`sessionPath`，attempt 从 1 累加到 2 且最终报告明确识别 preserved session。
可用 `npm run test:rpc:e2` 重现。

---

## 4. E3 — `subagent_status`：父侧只读状态查询

### 4.1 借鉴来源

omo-slim `task_status`：对活动子任务的只读状态检查（"For a live child task, call
`task_status` for read-only state inspection"）。

### 4.2 解决的痛点

主模型对运行中任务完全盲：`TaskRecord` 的 `status / currentPhase / lastActivityAt /
attempts / securityWarnings` 只流向 TUI 状态栏与 `/tasks`（给用户）。这是 E4
（非阻塞派发）的必要配套，也独立有用——失败排查目前要求父"请用户看 /live"。

### 4.3 设计

**新工具**：

```
subagent_status({
  taskId?: string,             // 省略返回全量 board 摘要
  includeReport?: boolean,     // 默认 false；true 时读取报告并对账，且必须提供 taskId
})
```

返回（单任务）：`status, role, title, currentPhase, lastActivityAt, attemptNumber,
lastFailureKind, securityWarnings, childSessionPath, reportPath, followUps 计数`
（敏感面：不返回 readRoots/writeRoots 全量，只返回数量——避免父上下文膨胀）。

返回（全量，即 board，联动 E7）：

```
active:    [{ taskId, role, title, phase, activeForSeconds }]
queued:    [{ taskId, role, title }]
unreconciled: [{ taskId, role, title, status, reportPath }]
```

**实现**：纯读 `TaskManager.list()`，无新任务状态；`executionMode` 为即时并行
（不经 child 队列、不受 `MAX_ACTIVE_CHILDREN` 限制——它是查询不是派发）。默认单任务
查询只返回 metadata；仅 `includeReport: true` 会读取 report artifact 并置位 E7 对账状态。

### 4.4 验收标准

- [x] 父模型可在不等待的情况下获得任意任务的实时状态
- [x] `subagent_status` 调用本身不产生任务记录、不占并发槽
- [x] 全量模式输出与 `/tasks` 一致（同一 `TaskManager` 数据源）

---

## 5. E4 — spawn / collect 分离（非阻塞派发）

### 5.1 借鉴来源

omo-slim `task(..., background: true)` 立即返回 task ID，完成由 hook/唤醒调度器驱动
对账；"Do not immediately wait after spawning independent background tasks"。

### 5.2 解决的痛点

pi-sigma 阻塞语义的结构性缺陷：一波并行中最慢的 lane 拖住整波，父在等待期间无法执行
任何独立工作（跑验证命令、准备下一波输入）。目前只能靠编排纪律（"同波时长要相近"）
缓解。

### 5.3 设计（已实现）

**不引入"注入回合"魔法**（那是 opencode 实验 API 的能力，且伴随唤醒调度器防自激的
复杂度）。用纯工具架构实现等价能力：**派发与收集分离，父自己决定何时阻塞**。

**工具面**：

```
subagent_spawn({ ...与 subagent 相同的参数 })  → 立即返回 { taskId, status: queued/running }
subagent_collect({
  taskIds?: string[],        // 省略 = 等待当前全部活动任务
  timeoutSeconds?: number,   // 收集自身的等待上限，默认 1800
})  → 阻塞到目标全部终态，返回各报告 + board 快照（E7 格式）
subagent                   → 保留，等价于 spawn + collect 组合（向后兼容）
```

**实现要点**：

- `TaskManager.submit()` 拆为 `spawn(request) → SpawnResult`（同步返回，触发 `pump()`）
  与 `awaitTerminal(taskId, signal, timeout?) → TaskResult | undefined`（`waiters`
  已改为 `Map<taskId, Waiter[]>`，支持多 waiter 挂同一任务）
- `subagent_spawn` / `subagent_collect` 的 `executionMode` 均为并行；`subagent` 内部
  改为 spawn + awaitTerminal，行为与报告格式不变
- **收集超时语义**：`collect` 超时/中断不等于任务失败——返回当前 items + unfinished
  清单 + `board` 快照，任务继续运行，父可稍后再 collect 或显式取消
- **abort 语义**：collect 期间用户中断 → 任务不随 collect 取消；同步 `subagent` 的
  abort 仍等价于 `cancel()`（返回 cancelled 报告）
- **idle 超时交互**：父不再阻塞后，child 的 `idleTimeoutSeconds` 语义不变
  （它度量的是 child 自身的 RPC 活动，与父是否等待无关）

**编排模式**（能力内嵌于工具面，不依赖外部 SKILL）：

```
spawn A, spawn B, spawn C          （一波，立即返回）
父自己跑验证命令 / 读文件 / 准备依赖输入
collect [A, B]                      （按需部分收齐）
用 A/B 结论推进；稍后 collect [C]
```

### 5.4 边界

- 队列与并发上限不变（3 活动 + 队列）；spawn 第 4 个任务返回 `queued` 状态，
  提示"将在槽位释放后启动"
- `subagent_collect` 期间用户中断 → 任务继续运行（不随 collect 取消），
  返回说明"任务仍在活动，可用 /live 观察或显式取消"
- 与 E1 组合：spawn 后可在运行中 `subagent_message`，再 `collect`

### 5.5 验收标准

- [x] spawn 立即返回且任务正常进入队列/运行；board 状态实时正确
- [x] collect 精确等待指定任务；部分指定时不被其他任务阻塞；省略时等待全部活动任务
- [x] 原有 `subagent` 同步语义与报告格式完全不变（回归测试）
- [x] 收集超时返回中间快照而非杀任务；中断同理
- [x] 同一任务多 waiter 并发等待全部正确兑现；收集到的终态报告自动 reconcile
- [x] 单元测试覆盖上述流程（`test/task-manager.phase3.test.ts`）

---

## 6. E5 — 重复派发守卫

### 6.1 借鉴来源

omo-slim 派发循环守卫：`tool.execute.before` 拒绝与"同一父会话、同一 agent、
objective 完全相同的未对账终态任务"重复的新 spawn，引导改用 `task_result`。

### 6.2 解决的痛点

超时/失败是终态不自动重试（正确决策，避免成本倍增），但副作用是：父的重派只能盲发。
现有 `failureReport` 只说"排查后再试"，无机制兜底——同一任务被原样重发就会
100% 重复已烧掉的成本。

### 6.3 设计

**两级检查**：

1. **早期检查（`createAndEnqueue` 入口）**：以 `role + workspaceRoot +
   normalize(task)` 的哈希查本父会话的任务史；命中未对账终态任务 →
   不 spawn，直接返回该任务的既有产物：
   - 已完成 → 返回其报告全文 + `[duplicate-spawn suppressed]` 说明
   - 失败/取消 → 返回失败报告 + `[duplicate-spawn suppressed]` +
     "建议：调整任务后重发，或用 subagent_revive 续跑（若适用）"
2. **精确检查（`runTask` 内，`systemSnapshot` 计算后）**：以信封 `sha256` 复核
   （捕获早期规范化漏掉的差异，如授权根不同）；命中同样拦截

**逃逸阀**：`allowDuplicate?: boolean` 参数——确需原样重跑（如环境已修复）时显式声明，
记录在案（`TaskRecord.duplicateOverride: true`）。

**Phase 1 实现说明**：没有直接复用 `systemSnapshot.sha256` 作为精确去重键，因为当前
child prompt 包含每任务唯一的 `scratchRoot`，原样重派也必然得到不同 hash。实现新增：

- `objectiveHash`：`role + canonical workspaceRoot + normalized task`
- `duplicateKey`：在上述字段上追加 canonical/sorted read roots 与 write roots
- task normalization 保留有语义的内部缩进，仅统一换行、移除行尾空白并 trim 外围空白

因此 task-specific scratch path 不参与匹配，而授权面变化不会被误拦。guard 在创建/持久化
新 `TaskRecord` 前完成，命中时 `/tasks` 不会短暂出现伪重复记录。

**匹配窗口**：仅限同一父会话（跨会话不拦截——上下文不同，重发可能合理）。

### 6.4 验收标准

- [x] 原样重发被拦截并返回既有报告；`/tasks` 不出现重复任务
- [x] 任务文本/授权根有实质差异时不误拦
- [x] `allowDuplicate` 可显式放行且留痕
- [x] 单元测试：规范化边界、授权 envelope 边界、未对账窗口限定

---

## 7. E6 — 会话复用（迭代暖启动）

### 7.1 借鉴来源

omo-slim 复用池：`backgroundJobs.maxSessionsPerAgent`（默认 2）限制每种专家可复用
会话数，短别名（`exp-1`/`fix-1`）复用。

### 7.2 解决的痛点

fixer 迭代环（改 → 父跑测试 → 带失败证据再改）每一轮都是冷启动：新 session、
重新探索代码库、重建理解。对多轮收敛的任务这是纯浪费。

### 7.3 设计

**语义**：复用 = 对**已完成**任务的原 session 追加新一轮工作（E2 的复活面向
失败/取消，E6 面向成功的延续）。统一走 `subagent_revive` 工具，按源任务终态
选择 envelope 措辞：

- 源任务 `failed/cancelled/orphaned` → 复活措辞（E2）
- 源任务 `completed` → 延续措辞（`makeContinuationPrompt`）：
  ```
  [Pi Sigma continuation — building on your completed task]
  Original task: <原 task>
  Your previous report concluded: <提取的 Conclusion 段，≤600 字符>
  New requirements / feedback: <message，通常含测试失败证据>
  ...（提示旧 scratch 可能已清理）
  Produce a new complete report covering the full accumulated task.
  ```

**复用池策略**（`DEFAULT_REUSE_CONFIG`，可用环境变量覆盖）：

```
sigma.reuse = {
  maxSessionsPerRole: 2,        // PI_SIGMA_REUSE_MAX_PER_ROLE
  windowMinutes: 120,           // PI_SIGMA_REUSE_WINDOW_MINUTES
}
```

- 选择策略：父在 `subagent_revive` 显式指定 `taskId`（不做自动匹配）；池上限约束
  "哪些终态任务在 `/tasks`、`/live`、board 标记为 REUSABLE"（`TaskManager.reusable()`：
  窗口内 + 每角色最近终态 ≤ 上限 + `reviveCount < MAX_REVIVES`）
- board（E3/E7）中终态任务附 `reusable: true/false`，供父选择

**安全边界**：

- 权限信封不变才允许复用（duplicateKey 比对）；父如需更换授权根 → 拒绝，走新任务
- **scratch root 续期**：revive/continuation 复用统一创建 fresh scratch（旧 scratch 清理），
  `scratchExpiresAt` 重置重新计时；原 scratch 已清理时 continuation envelope 明示 fixer
- 上下文增长：复用轮次上限 = `MAX_REVIVES`（3），达到后拒绝（防止超长上下文劣化）

### 7.4 验收标准

- [x] fixer 迭代环第二轮复用原 session，报告体现对第一轮工作的记忆（continuation envelope 含前轮 Conclusion）
- [x] 授权根变化时复用被拒绝且理由明确（沿用 E2 的 duplicateKey 比对）
- [x] 池上限与窗口生效（`reusable()`：角色排名、120m 窗口、revive 预算）
- [x] scratch TTL 续期行为正确（复用创建 fresh scratch，旧清理计时器不复发）
- [x] 单元测试覆盖（`test/task-manager.phase3.test.ts`）

---

## 8. E7 — Job Board 对账状态

### 8.1 借鉴来源

omo-slim Background Job Board：三区注入（active / unreconciled / reusable），
"存活性对账绝不冒充 completed"。pi-sigma 的不冒充终态已经做到（`orphaned` +
`failureKind`），缺的是**"结果已产出但未被主模型消化"**的显式状态。

### 8.2 设计

**状态增补**（`types.ts TaskRecord`）：

```ts
reconciled?: boolean;      // 终态报告是否已被 collect/读取
reconciledAt?: string;
```

**置位规则**：

- `subagent`（同步版）返回即置位
- `subagent_collect` 返回的任务置位
- `subagent_status` 显式读取单任务报告全文时置位（只查状态不置位）
- 会话恢复时不重置（持久化）

**消费面**：

- `subagent_status` 全量模式的 `unreconciled` 区（E3 已定义）
- `/tasks` 列表对未对账任务加标记；`/live` 头部提示未对账数量
- 编排规约收尾检查点：存在未对账任务时提醒主模型先收集再交付

### 8.3 验收标准

- [x] 未读取的终态报告在 board、`/tasks`、`/live` 可见为未对账
- [x] 报告读取与对账幂等（Phase 1 由同步 `subagent` / `subagent_status` 执行；collect 待 E4）
- [x] 会话重启后未对账状态不丢失

兼容迁移：Phase 1 之前的同步终态任务默认标记为已对账，避免历史任务淹没 Job Board；
重启恢复成 `orphaned` 的活动任务则明确标记为未对账并生成 report artifact。

---

## 9. E8 — prompt 纪律小件

### 9.1 任务拒绝指令（借鉴 omo-slim `task-rejection.ts`）

omo-slim 给所有子角色注入：*"If a task is outside your role, do not attempt partial
work. Return a brief reason to the orchestrator."*

pi-sigma 的工具白名单已硬防越权，但防不住"用有限工具硬凑半个结果"。在
`ROLE_INSTRUCTIONS` 三角色共同追加：

```
If the task is outside your role or cannot be completed with your available
tools, stop early and report the reason. Do not attempt partial work that
pretends to satisfy the task.
```

配套：父侧纪律内嵌在 `subagent` / `subagent_spawn` 的 `promptGuidelines` 中——
**被拒绝的任务不得原样重发**，必须调整范围或换角色
（omo-slim 原文纪律："Never reissue an unchanged task to the same specialist after
a rejection"）；E5 的守卫在机制层兜底。

**编排职责的去 SKILL 化**：本项目的核心目标是把 orchestrator 从外部 SKILL 文件
里解放出来（`~/.pi/agent/skills/orchestrator/SKILL.md` 已删除，备份于 /tmp）——编排纪律、
波并行语义、重派/复活/复用规则全部内嵌在 pi-sigma 工具的 `promptGuidelines` 与
工具面设计中，模型只要会调用工具即获得编排能力，不再依赖人肉加载的规约文本。

### 9.2 失败报告的重派纪律

`failureReport` 模板的 Next steps 段增补：

```
Re-dispatch rules: an identical re-dispatch will be suppressed by the
duplicate guard. Adjust the task (scope, evidence, or role) before retrying,
or use subagent_revive to resume partial work when applicable.
```

### 9.3 补充消息契约

E1 的 follow-up envelope 与角色指令更新（见 2.3），确保 child 把父的中途消息当
"当前任务的修正"而非新任务。

---

### 9.4 Phase 1 / Phase 2 / Phase 3 验证覆盖

`test/task-manager.phase1.test.ts`、`test/runner.phase1.test.ts`、
`test/task-manager.phase3.test.ts` 覆盖：

- Job Board active / unreconciled 状态与 status 查询不产生新任务
- report artifact 跨 manager 重建读取、显式对账及幂等性
- duplicate suppression、授权根/任务差异、`allowDuplicate` 留痕
- legacy terminal 迁移与 active → orphaned 恢复
- 三种 child role 的拒绝/follow-up 指令，以及失败报告的安全重派纪律
- follow-up persistence、correlated ack/warning、非活动态拒绝、attempt 切换不自动重放
- revive 同 task/session、attempt artifact 保留、fresh scratch、累计 attempt/revive 上限
- completed/missing-session 拒绝、权限信封不变、revive failure 不进入自动 retry
- spawn 同步返回与队列/运行状态；collect 精确等待、全量等待、超时中间快照不杀任务
- 同一任务多 waiter 兑现；collect 自动 reconcile；completed 延续 envelope 与前轮 Conclusion
- reuse 窗口 / 角色池上限 / revive 预算的 REUSABLE 判定

额外 opt-in 集成脚本：`scripts/verify-e1-steer.ts`、
`scripts/verify-e2-revive.ts` 与 `scripts/verify-e4-e6.ts`。它们调用真实 provider，
因此不并入默认 `npm test`。

## 10. 明确不借鉴的项

| omo-slim 机制 | 不借鉴原因 |
|---|---|
| 存活性对账（5s 宽限、绝不冒充 completed） | pi-sigma 已有等价物：`orphaned` 恢复 + `failureKind` 九类 + `retryable` 标记 |
| 唤醒调度器（自动注入回合 + 防自激） | 依赖宿主"向活动会话注入回合"的能力，pi 工具架构无此入口；E4 的 spawn/collect 是其等价形态，且省掉进度指纹防自激的复杂度 |
| 墙钟监督器（`wallClockTimeoutMs`） | pi-sigma 已有 wall + idle 双超时，能力覆盖 |
| 短别名体系（`exp-1`） | pi-sigma 有 `title` + `taskId` 前缀匹配，别名收益不抵状态复杂度 |
| `wait_for_user` 工具 | pi TUI 的人机交互由宿主直接承担，无需工具化 |

---

## 11. 风险与开放问题

1. **pi RPC follow-up 极端 late-ack**：correlated ack、streaming steer 与常规
   `agent_settled` 路径已真实验证；若 host 超过 30s 才 ack，工具先返回 warning，runner
   保持 request pending 并在 late ack 时回写状态，最终仍受 idle/wall timeout 兜底。
2. **复活后的 session 版本兼容**：当前同版本取消→revive 已真实验证；pi 升级后旧 session
   可能格式不兼容，加载失败会成为明确 terminal error，不会降级为隐式新 session。
3. **多 waiter 竞态**（E4）：`waiters` 已扩展为 `Map<taskId, Waiter[]>`，`resolveWaiter`
   逐个兑现；多个并发 collect / 同步 subagent 挂同一任务均正确。
4. **上下文膨胀**：E6 多轮复用的累积上下文可能触发压缩；复用轮次上限（`MAX_REVIVES=3`）+
   报告要求"覆盖全量任务"是对冲，需在真实迭代环中调参。
5. **编排规约的去 SKILL 化**：编排纪律与 spawn/collect / REUSABLE / continuation 语义
   已内嵌于工具 `promptGuidelines`；外部 `orchestrator` SKILL 已从 `~/.pi/agent/skills/`
   移除（备份在 /tmp）。后续新增编排语义一律进工具面而非 SKILL。
