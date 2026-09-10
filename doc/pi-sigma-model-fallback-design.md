# Pi Sigma 模型降级链设计（provider/model fallback）

> 状态：**Step 1 已落地（2026-09-10，`npm test` 371/371）**；Step 2~4 未实现。实现文件：`runtime/model-chain.ts`（新）、`runtime/model-default.ts`、`runtime/role-profile.ts`、`runtime/types.ts`、`runtime/main.ts`、`runtime/task-manager.ts`、`test/model-chain.test.ts`（新）。前置阅读：`runtime/model-default.ts`（现有顺位决议）、`runtime/role-profile.ts`（档案语法）、
> `runtime/task-manager.ts`（attempt 循环与失败分类）、`runtime/pane-runner.ts`（failureKind / 屏幕尾捕获）、
> `TODO.md` §决策留档 H3b（"自动的运行时故障回落故意不做"）、`doc/pi-sigma-run-sandbox-design.md`（同格式参考）。
>
> 设计时间：2026-09-10。所有「实测」结论均来自本机台账（`/tmp/pi-sigma/state/*/tasks.json` + 真机 pane 失败文本），原文见附录 A。

---

## 0. TL;DR

把今天**人工执行**的换模型动作（`resume` + `model` 覆盖 / 下次派发显式传 `model`）提取成一条**有界、可见、可审计**的自动降级链：

```yaml
# runtime/agents/fixer.md（frontmatter）
model: openai-codex/gpt-5.6-sol
modelFallbacks:
  - parent                # ← 符号：父会话当前模型，派发期解析成具体 provider/id
```

- 顺位总数硬上限 **3**（`MAX_MODEL_TIERS`），档案最多声明 2 个 fallback，`parent` 是符号条目而非魔法默认。
- 触发条件窄：**attempt 没产出任何报告** + 失败文本命中 provider 特征（quota / auth / transport），
  且**报告正文永远不参与判定**（孩子自己写的 "429 quota exceeded" 不能换模型）。
- 预算不膨胀：一次推进消耗既有 `MAX_ATTEMPTS=3` 的同一个 attempt 额度，**换模型 ≠ 多给重试**。
- 每次推进都留痕：`attempts[].model`、`task.modelPlan.index`、`task.modelAdvances[]`、phase 文本、派发结果与报告首行。

---

## 1. 为什么要做（实测证据）

2026-09-09 的 fixer 任务 `f6d7a03e`（`/tmp/pi-sigma/state/30fbd75f…/tasks.json`）逐条复现了这条"人工降级链"：

| 时刻 | 实际发生 | 证据位置 |
|---|---|---|
| 13:13:45 派发 | pane 命令行带 `--model openai-codex/gpt-5.6-sol`（pin 被正常采用） | attempt 1 的 `error` 文本里烙着完整 pane run argv |
| attempt 1 | `Error: fetch failed` → `Error: Retry failed after 3 attempts: fetch failed`，随后 `pane disappeared while the child was running` | 同上 |
| attempt 2（13:18） | 同 pin，同样 `fetch failed`；grace 30s 用尽 → `status settled without a final assistant report` | attempt 2 的 `error` |
| 13:20:26 revive | `reviveCount: 1`、attempt 3 `resumed: true`；revive 留言自述"上一轮中断原因是 provider 侧网络故障（openai-codex 连续 fetch failed），**不是你的任务本身有问题**" | `reviveHistory[0].message` |
| 结果 | 任务记录 `model` 变成 **`opencode-go/deepseek-v4-pro`**，attempt 3 完成 | `tasks.json` |
| 13:45 下一个 fixer | 直接以 `model: deepseek/deepseek-v4.1-flash-expires-on-0910:max`（当时的 main agent 模型）新建任务，`reviveCount: 0` | 第二条 fixer 记录 |
| 15:25 fixer | 回到 pin `openai-codex/gpt-5.6-sol`（codex 恢复） | 第三条 fixer 记录 |

两条硬事实：

1. **换模型的动作确实发生过，但它只活在会话记忆里**。代码里唯一的痕迹是 `task.model` 被改写过——而 `task-manager.ts:838-839` 是
   除创建以外唯一能写 `task.model` 的地方，所以那次 revive 一定带了 `model:` 覆盖。**为什么换、换成什么、换成什么条件**，
   三者都没有落进任何数据结构。
2. **失败的判据当时就在父进程手里**。`pane-runner.ts:1692` 在"没有报告"时会把孩子屏幕最后 30 行的尾部 1200 字符写进 runner 备注，
   而这些备注汇入 `ChildRunResult.stderr`——台账里 attempt 的 `error` 原文就含 `Error: fetch failed` ×4 与
   `Error: Retry failed after 3 attempts: fetch failed`。即：**分类器要读的文本今天已经在手里，不需要新抓取。**

代价（可量化）：一次 provider 死亡 = 2 个 attempt 白烧 + 一次人工诊断 + 一次带 `model` 的 revive + 重述交付要求。
一个 3 attempt 预算的任务被吃掉 2/3，且没有任何自动化能把"pin 的 provider 挂了"这条知识留下来。

---

## 2. 与既有决策的冲突，以及为什么现在改主意

`TODO.md:110-111` 的原文（H3b 决策留档）：

> 自动的运行时故障回落（provider 当场挂/配额耗尽）故意**不做**——信号不可靠且易重试风暴，沿用 `resume` + `model` 的人工换模型路径。

**信号不可靠**——成立，但要拆开看：不可靠的是「从任意文本里判断 provider 故障」，不是「读到失败文本」。
文本本身由 runner 自己捕获（`pane-runner.ts:1692`），可控；精度问题用**准入条件**（报告必须为空 + 只扫 `Error:` 前缀行 +
失败类别白名单）压到可接受区间，且**误判代价有上界**：最多把一个 attempt 花在第二顺位上，全程可见、可回退、不碰权限封套（见 §10 C9）。

**易重试风暴**——成立，所以本设计不做"失败就重试"，只做"失败就**换一次**、换过就不再换、且不超出既有 attempt 上限"（§7、§10 C1/C2/C3）。

仍然承认的残余风险：把「任务本身的缺陷」误读成「provider 故障」会浪费一个 attempt。缓解：类别白名单 + 无报告前提 + 单次推进 + 全程留痕 + 报告里逐 attempt 写明模型与判决理由。

---

## 3. 目标与非目标

**目标**

1. 把 `pin 的 provider 当场挂 / 配额耗尽` 从"人工介入"变成"自动降一级"，并把每一次降级写成可审计记录。
2. 保持今天所有既有契约不变：`requested > pin > parent` 的派发期优先级、pin 的派发前校验、`resume` 的人工覆盖语义、
   `MAX_ATTEMPTS/MAX_REVIVES`、重复派发指纹、权限封套与工具边界。
3. 未声明 `modelFallbacks:` 的角色**行为逐字不变**（可回归测试断言）。

**非目标**

- 不做并行赛马、不做跨 provider 负载均衡、不做按成本路由。
- 不做"配额预测"（不预读 `x-codex-*` 配额头，不看 `models-store.json`）。
- 不做无限重试、不做跨任务记忆（上一个任务在哪挂的，不影响下一个任务的顺位）。
- 不改 `model:` 的语义（仍然单值）；不改 pi 的模型解析（坏 suffix 仍由 pi 拒绝）。

---

## 4. 顺位模型（tier）

| 顺位 | 来源 | 派发期校验 | 现有/新增 |
|---|---|---|---|
| tier 1 | 工具调用显式 `model` 参数 | **不校验**（verbatim） | 现有，且**显式参数关闭整条链**（§6.3） |
| tier 1' | 档案 `model:` | 全限定 + `find` + `hasConfiguredAuth` | 现有 |
| tier 2..N | 档案 `modelFallbacks:`（≤2 条，可含符号 `parent`） | 同上（`parent` 解析成父会话 `provider/id`） | **新增** |
| 兜底 | （仅在 tier 1/1' 派发期不可用时）继承父会话模型 | 无 | 现有，逐字保留 |

**硬上限**：`MAX_MODEL_TIERS = 3`（tier 1 + 最多 2 个 fallback）。`MAX_MODEL_FALLBACKS = 2` 由解析器强制；
运行期深度另受 `PI_SIGMA_MODEL_FALLBACKS`（`off|0|1|2`）限制，env **只能收紧不能放宽**（§10 C11）。

**§4.1 `parent` 的语义选择（关键决策）**

派发期的隐式兜底今天已经存在（pin 被丢弃 → 父模型），但那是**"pin 从一开始就不可用"**。
`modelFallbacks` 里的 `parent` 解决的是另一件事：**"pin 在派发时可用，跑起来才死"**。
两者不合并，理由：前者是"配置退化"，后者是"运行时故障"，混在一起会让「我声明了 fallback 吗」这个问题失去答案。

**§4.2 不做隐式追加 parent**

本设计**不**给每个带 pin 的角色自动追加 parent 顺位。运行时换模型会静默改变哪个模型在烧额度，
没写过 fallback 的角色就不该有 fallback。`fixer.md` 的两行改动就是 opt-in 的全部成本（§14 Step 3）。

---

## 5. 档案语法

### 5.1 语法

沿用现有 frontmatter 的**块列表**风格（与 `tools:` 同构，解析器改动最小）：

```yaml
---
tools:
  - read
  - grep
  - find
  - ls
  - edit
  - write
  - run
model: openai-codex/gpt-5.6-sol
modelFallbacks:
  - parent
---
```

也允许内联形式（与 `tools:` 的既有双写法一致）：`modelFallbacks: parent, opencode-go/deepseek-v4-pro`。

### 5.2 校验规则（全部在 `role-profile.ts` 解析期抛错，含 role 名与原因）

| 输入 | 结果 |
|---|---|
| `modelFallbacks:` 为空（无子项） | throw：`"modelFallbacks" list for role "x" is empty (omit the key to disable runtime fallback)` |
| 重复 `modelFallbacks` 键 | throw（与 `tools`/`model` 的重复键处理一致） |
| 条目数 > 2 | throw：`at most 2 fallback tiers are supported (3 tiers total including "model:")` |
| 条目不是全限定 `provider/model[:thinking]` 且不是 `parent` | throw（复用 `splitModelRef` 的报错风格与示例） |
| 条目 `parent` 出现在 `model:` 里 | throw：`omit the "model:" key to inherit the parent session model`（对齐现有 role-profile.ts:135 的文案） |
| 与 `model:` 重复的条目 | throw（同值顺位无意义，去掉它） |
| 未知键 | 现有行为保持：throw，且 `supported keys: tools, model, modelFallbacks` |
| `modelFallbacks` 存在但 `model:` 缺失 | 合法：**tier 1 = 父会话模型**（省略 `model:` 就是"继承父会话模型"，H3），声明 fallback 依次排在其后；不额外发 notice（派发结果的 `Model chain:` 行已完整展示顺位） |

### 5.3 被拒绝的替代语法

| 方案 | 拒绝理由 |
|---|---|
| `model: a > b > c` | 让 `model:` 变成复合值，会污染现有全部校验、错误文案与 H3b 测试；且 `>` 与 `[:thinking]` 的解析边界要重新定义 |
| `model: a, b`（逗号链） | 同上；而且模型 id 理论上可含逗号 |
| 重复 `model:` 键 | `role-profile.ts:129-131` 已经显式禁止重复键（H3 决策），改这条等于推翻既有校验 |
| 环境变量声明链（`PI_SIGMA_FIXER_MODEL_CHAIN`） | 违反 H3/H3b"档案是配置的单一来源"；env 只留收紧开关 |
| 全局默认 fallback（所有角色共享） | 会让"为什么这个孩子换了模型"的答案离开角色档案 |

---

## 6. 派发期解析（plan）

### 6.1 新纯函数模块 `runtime/model-chain.ts`

与 `model-default.ts` 同风格：纯函数 + 注入探针，不碰 I/O。

```ts
export const MAX_MODEL_TIERS = 3 as const;
export const MAX_MODEL_FALLBACKS = 2 as const;

export type ModelTierSource = ModelSource | "fallback";   // ModelSource = requested|profile|parent|none
export interface ModelTier { model: string; source: ModelTierSource; declared: string }  // declared: 原文（含 parent）
export interface ModelPlan { tiers: ModelTier[]; index: number; declared: boolean }
// `declared = tiers.length > 1`：链上还有未使用的顺位才可能推进（落地实现把本节的"无 fallback/显式覆盖 → false"
// 收敛成这一条判定，行为等价且只有一处真相；`test/model-chain.test.ts` 的差分用例守住无 fallback 时的逐字一致）。

export interface ResolveModelPlanInput {
  requested?: string;
  pinned?: string;
  fallbacks?: string[];          // 档案原文顺序
  parent?: string;
  isAvailable: (provider: string, modelId: string) => boolean;   // 注入，复用 main.ts:139-147
}
export interface ResolveModelPlanResult {
  plan: ModelPlan;
  notice?: string;               // 多行；每条被丢弃的顺位各一行
}
export function resolveModelPlan(input: ResolveModelPlanInput): ResolveModelPlanResult;
```

`resolveChildModel()` **保留并原样导出**（`model-default.ts` 的既有测试与语义不动），
`resolveModelPlan()` 在其之上扩展顺位枚举；后者内部直接调用前者的逻辑以避免两份优先级实现漂移（实现方式：把 `resolveChildModel` 的两段判定提成内部函数复用，公开签名不变）。

### 6.2 解析算法

1. `requested` 非空 → `plan = { tiers: [{model: requested, source: "requested"}], index: 0, declared: false }`，**不校验、不展开 fallback**。
2. 否则按顺序构造候选：`[pinned(若有)] + fallbacks.map(expand) + [parent(隐式兜底, 仅当 tier1 被丢弃时使用)]`。
   - `expand("parent")` → 派发期的 `ctx.model` 的 `provider/id`；`ctx.model` 为空 → 丢弃该顺位并记 notice。
   - 其余条目走 `splitThinkingSuffix` + `splitModelRef` + 注入探针，与今天 pin 的校验完全一致。
3. 丢弃的顺位**不占位**：被判不可用的候选直接剔除，`plan.tiers` 只留可执行的顺位，`plan.index = 0`。
4. 每个候选还要过一道**孩子可用性**探针 `isChildUsable(provider, modelId)`（附录 B）：由扩展在本进程注册的 provider
   孩子根本无法解析（它不加载扩展，而 bridge 未投递），声明型顺位（pin / fallback / 继承来的父模型）探针不过就丢弃并记 notice，
   **显式 `requested` 例外**——它永不丢弃，只加一行“很可能在孩子首个请求上失败”的警告（H3b 契约）。探针缺席时零过滤。
5. 若 `plan.tiers` 为空 → 按现有语义返回 `{ source: "none" }`（交给 pi 自己决定）。
6. `notice` 汇总每个被丢弃的顺位（沿用 H3b"不静默降级"文案骨架）：
   `Pi Sigma role profile pins X, but the pin was dropped: <reason>; the child starts on the next declared tier Y (tier 2/3). Fix "model:" in runtime/agents/<role>.md, or pass `model` explicitly.`

### 6.3 显式 `model` 领链（**Q3 = 留**）

`model` 参数是操作者的直接指令（H3b：verbatim、不校验、resume 换模型的唯一通路），
因此它成为 **tier 1**，而**档案声明的 `modelFallbacks` 仍然排在后面**——人工救火之后仍能自动降级。

- requested 路径**不**追隐式父模型 tier：想要"X → 父模型"就显式声明 `modelFallbacks: [parent]`（操作者的覆盖已经取代了档案里的隐式默认，不能再从档案里偷偷长出一条顺位）。
- 因此：显式 `model` + 未声明 fallback → 单条 tier（`declared=false`，逐字同今天）；显式 `model` + 声明了 fallback → `[requested, ...declared]` 且可推进。
- `resume` 的 `model` 覆盖 = **重新锚定**而不是折叠：`requested` 成为新的 tier 1，`plan.index` 之后尚未用过的声明顺位依次跟在其后（逐字去重、截断到 `MAX_MODEL_TIERS`、`index` 归 0）；**已用过的档不回退**。无覆盖时 `plan.index` 原样保留（§9）。

### 6.4 派发结果与 Job Board

- `SpawnContext.modelSource` 取 tier 1 的 `source`（兼容既有字段），新增 `modelPlan` 传给 manager；
- 派发结果文本扩展（`main.ts:707`）：
  `Spawned fixer child <id> on model openai-codex/gpt-5.6-sol (tier 1/2; fallbacks: parent -> deepseek/…:max)`；
  无 fallback 时保持今天的文案（回归测试断言）。
- 顺手补掉 H3b 记录的已知缺口：`wait=true` 分支也输出同一行 "on model X"（`TODO.md:113`）。

---

## 7. 运行期推进（advance）

### 7.1 触发条件（全部满足才推进）

| # | 条件 | 依据 |
|---|---|---|
| 1 | `plan.declared === true` 且 `plan.index + 1 < plan.tiers.length` | 无链/链尾 → 不推进 |
| 2 | attempt **未产出报告**：`result report.trim() === ""` 且未 `cancelled` | 有报告 = 孩子干过活；换模型可能丢掉它的进度 |
| 3 | `result.failureKind` ∈ 白名单 | 见 §8.2 |
| 4 | 分类器命中（`quota` / `auth` / `transport`） | §8 |
| 5 | `!isRevive`（含 `kind: "continuation"`） | 保住"revive 只跑一次"的既有不变式 |
| 6 | `runAttempt < maxRunAttempts` | 不突破 `MAX_ATTEMPTS=3` |
| 7 | 目标顺位模型 ≠ 本任务已尝试过的任何模型 | 不重复烧同一个死模型（C3） |
| 8 | `PI_SIGMA_MODEL_FALLBACKS` 未关闭且深度未用尽 | env 收紧开关 |
| 9 | `!signal.aborted` | 取消优先 |

### 7.2 与既有 `canRetry` 的优先级

今天的分支（`task-manager.ts:1420-1432`）：

```ts
const canRetry = !isRevive && result.infraFailure && result.retryable && runAttempt < maxRunAttempts && !signal.aborted;
```

`retryable` 只有 `premature_exit` / `startup_timeout` 为真（`pane-runner.ts:1708`），而 provider 死亡我们要求"无报告"
（可能是 `missing_report` 或 `premature_exit`）。判定顺序明确为：

1. **先判 provider 推进**：条件齐 → 换顺位 + `continue`（**不**在同顺位上重试：重试一个当场挂的 provider 就是风暴）；
2. 否则落回今天的 `canRetry` / 终态逻辑（逐字不变）。

**没有声明 fallback 时的等价性**：条件 1 立刻为假 → 走原逻辑，行为与今天逐字相同（C12 回归断言）。

### 7.3 推进的代码骨架

```ts
// task-manager.ts attempt 循环内，失败分类之后
const verdict = classifyProviderFailure(result);            // §8，纯函数
const next = verdict && modelFallbacksEnabled() ? nextModelTier(task, attempt) : undefined;
if (next) {
  task.modelPlan!.index += 1;                               // 先落库，再 spawn（C7）
  task.modelAdvances = [...(task.modelAdvances ?? []), {
    at: new Date().toISOString(), from: task.model!, to: next.model,
    class: verdict!.class, attemptId: attempt.attemptId, reason: verdict!.reason,
  }];
  task.model = next.model;
  task.currentPhase = `provider ${verdict!.class} failure; advancing to model tier ${task.modelPlan!.index + 1}/${task.modelPlan!.tiers.length} (${next.model})`;
  this.persist(task);
  this.emitProgress(task, { phase: task.currentPhase }, submitOptions);
  await delay(retryDelay(runAttempt), signal);               // 复用既有退避
  continue;                                                  // 新 attempt：新 sessionId，同 taskId（同 tab 身份）
}
```

**会话语义**：换顺位 = 起 **新 sibling**（新 `sessionId`、新 transcript），**不**是在旧会话上 `--session` 续跑——
与"每个 attempt 读 `task.model`"（`task-manager.ts:1287`）以及 revive 才续会话（D16）的既有分界一致。
孩子的权限根、工具边界、prompt 档案全部不变（同一 task 的同一套授权，C9）。

---

## 8. 失败分类器（`runtime/model-chain.ts`）

### 8.1 输入边界（这是精度的一半）

```ts
export type ProviderFailureClass = "quota" | "auth" | "transport";
export interface ProviderFailureVerdict { class: ProviderFailureClass; reason: string; evidence: string }
export function classifyProviderFailure(result: {
  failureKind?: ChildFailureKind;
  report: string;        // 必须为空才继续判定
  stderr: string;        // runner 备注（含 pane-runner.ts:1692 的屏幕尾）
  error?: string;
}): ProviderFailureVerdict | undefined;
```

硬边界：

- `result.report.trim() !== ""` → **立即返回 undefined**。孩子的报告正文（含它引用的任何网页/日志文本）**永不参与判定**。
  这条直接否掉课 `librarian-tools.ts:264` 记录过的坑（"内容可以合法地讨论 authorization / quota / rate limit"）。
- 只在 `stderr` + `error` 上扫描，**且只扫以 `Error:` 开头的行**（真机证据就是 `Error: fetch failed` / `Error: Retry failed after 3 attempts: fetch failed`）。
  这是把"孩子的正常输出里恰好出现 429"排除掉的关键。

### 8.2 失败类别白名单

| 允许 | 理由 |
|---|---|
| `missing_report` | 真机命中路径：grace 用尽、无最终报告 |
| `premature_exit` | 孩子进程早退且无报告 |
| `process_error` | 进程级错误（与 transport 重叠时由文本决定） |

| 禁止 | 理由 |
|---|---|
| `wall_timeout` | 孩子在正常干活，超时是任务预算问题，换模型不解决。2026-09-10 实测补充：**provider 挂起也落在这一行**——`opencode-go/glm-5.3` 7 分钟不产出、被墙钟杀掉，链正确地**没有**推进（抢下去只会换个模型继续等） |
| `startup_timeout` / `spawn_error` | 基础设施抖动，已有 `canRetry` 的同类重试 |
| 任何 `cancelled` | 父代理主动取消 |
| 长静默（stall 上报） | stall 是"活跃度退化"的**上报**、不是失败分类：2026-09-10 实测一次 `max` thinking 回合静默 300s+ 后产出 39k token。分类器不参与，现有"只报不杀"策略正是对的做法 |
| 报告非空的一切 | 见 §8.1 |

### 8.3 三类正则（起点，需按 fixture 打磨）

```ts
const QUOTA = /\b(?:429|too many requests|usage limit|rate[ -]?limit(?:ed|ing)?|quota|insufficient (?:credits?|funds|balance)|monthly limit)\b/i;
const AUTH  = /\b(?:401|403|unauthorized|forbidden|invalid api key|api key not valid|no credentials|authentication failed|token (?:expired|invalid))\b/i;
const TRANSPORT = /\b(?:fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|other side closed|Retry failed after \d+ attempts)\b/i;
```

- quota 复用 `task-manager.ts:1855` 的 `looksLikeProviderQuotaError` 模式串：**把该函数迁到本模块**并让 task-manager 引用，
  保证"报告里的提示"和"链推进的判据"永远同一份定义（避免两处漂移）；`test/revive-model.test.ts` 的既有用例随之移动（可保留 re-export 以免测试大改）。
- `evidence` 只存命中的那一行（截断到 200 字符），进 `modelAdvances[].reason` 与失败报告，便于事后审计"是不是误判"。
- 优先级 quota > auth > transport（同时命中时报最具体的）。

### 8.4 真机 fixture（附录 A 原文）

```text
 Error: fetch failed
 Error: fetch failed
 Error: fetch failed
 Error: fetch failed
 Error: Retry failed after 3 attempts: fetch failed
```

单测必须包含：**正例**（上面 5 行 → transport）、**负例**（孩子报告里写 "429 quota exceeded" → undefined；
`wall_timeout` + 满篇 5xx 文本 → undefined；空报告但文本是 `TypeError: opts.map is not a function` → undefined）。

---

## 9. 状态与持久化

```ts
// runtime/types.ts（全部可选，旧台账无需迁移；storage.ts:251-261 的 taskForDisk 只删大字段，新字段自动落盘）
export interface ModelTier { model: string; source: ModelTierSource; declared: string }
export interface ModelPlan { tiers: ModelTier[]; index: number; declared: boolean }
export interface ModelAdvanceRecord {
  at: string; from: string; to: string; class: ProviderFailureClass; attemptId: string; reason: string;
}
export interface AttemptRecord {
  // …既有字段
  /** NEW: 该 attempt 实际跑在哪个模型上。今天这个事实只存在于 error 文本里的 pane argv 里（见附录 A）。 */
  model?: string;
}
export interface TaskRecord {
  // …既有字段
  modelPlan?: ModelPlan;
  modelAdvances?: ModelAdvanceRecord[];
}
```

- `AttemptRecord.model` 在 attempt 构造时写入（`task-manager.ts` 的 attempt 构造点），用途有三：失败报告逐 attempt 列模型、
  事后审计不再靠正则扒 argv、`runnerModels`（测试 harness）与落库值可对账。
- `plan` 与 `model` 必须**同一次 persist 写下去**，且**在 spawn 之前**（C7）：崩溃恢复后不会重复推进同一顺位。
- `resume` 的 `model` 覆盖：写 `task.model`（现有行为）+ **重新锚定** plan：`tiers = [requested, ...plan.tiers.slice(plan.index + 1)]`（逐字去重、`slice(0, MAX_MODEL_TIERS)`），`index = 0`，`declared = tiers.length > 1`（§6.3）。
- 旧记录（无 `modelPlan`）：`plan.declared` 视为 false，行为与今天一致；`StateStore.load()` 无需特殊处理（`storage.ts` 里的 `LEGACY_FAILURE_KIND_MAP` / `normalizeLoadedTask` 只碰 `failureKind`，不动新字段）。
- `revive` 不重置 `plan.index`：一个已经降到 tier 2 的任务，revive 后仍从 tier 2 起跑（否则会退回已知会挂的 pin）。

---

## 10. 代码层面的硬约束

> 这一节是本设计的"不可协商"部分：每条约束都必须有一个**代码机制**（类型/运行时判定/测试）兜住，
> 而不是只写在文档里靠人记住。

| # | 约束 | 机制 | 验证 |
|---|---|---|---|
| C1 | 顺位总数 ≤ 3；档案 fallback ≤ 2 | `MAX_MODEL_TIERS/MAX_MODEL_FALLBACKS` 常量 + 解析期 throw | `test/role-profile.test.ts`：第 3 个 fallback 被拒 |
| C2 | 一个任务的孩子进程数不得超过 `MAX_ATTEMPTS` | 推进复用同一次 `continue`，不新增 attempt 预算；循环条件不变 | manager witness：链长 3 + 每次都 provider 失败 → `attempts.length === 3` 且终态 failed |
| C3 | 同一模型在一个任务里最多被尝试一次 | 推进前 `tiers[0..index].map(model)` 去重判定；重复则跳过该顺位（记 notice），无可跳过则终态 | 单测：`modelFallbacks: [parent]` 且父模型 == pin 时，不得推进（`declared` 去重） |
| C4 | 孩子的报告正文**永不**参与判定 | 分类器签名只吃 `stderr/error/failureKind`，且 `report` 非空直接返回 undefined；`report` 字段甚至不进入文本扫描分支 | 单测：报告含 "429 quota exceeded" → undefined |
| C5 | revive / continuation 永不自动推进 | 条件 5 `!isRevive`；revive 的 `maxRunAttempts === 1` | `test/revive-model.test.ts`：revive + provider 文本 → 仍只跑一次，模型不变 |
| C6 | 无报告才允许推进 | 条件 2 | 单测：有部分报告 + provider 文本 → 不推进 |
| C7 | 推进必须先落库再 spawn | 骨架里 `persist(task)` 在 `continue` 之前；`plan.index` 与 `modelAdvances` 同写 | 单测：TrackingStore（`test/revive-model.test.ts` 已有）断言 persist 顺序与内容 |
| C8 | 派发期解析永不因配置失败 | 探针抛异常 = 不可用（沿用 `probeAvailable` 的 try/catch 语义）；`modelFallbacks` 非法只在解析期 throw（配置错误），运行期只降级 | `test/model-default.test.ts` 风格：探针 throw → 落到下一顺位 + notice |
| C9 | 换模型不得改变权限/工具/prompt | 推进只改 `task.model` 与 `modelPlan`；`allowedReadRoots/allowedWriteRoots/tools/profile` 均从 task 读、与 attempt 无关 | 单测：tier 1 与 tier 2 的 `runChild` options（除 model 外）deep-equal |
| C10 | 显式 `model` 保留声明 fallback（Q3 = 留） | 提交与服务/revive 两条路径都按 §6.3 锚定；requested 路径不追隐式父模型 | 单测：(a) 显式 model + 未声明 fallback → 不推进；(b) 显式 model + 已声明 fallback → 应当推进 |
| C11 | env 只能收紧，不能放宽 | `PI_SIGMA_MODEL_FALLBACKS` 解析为 `0..2` 的**上限**，与档案链长取 min；非法值 → 视为未设 + 一次性 stderr + 派发结果 notice（**不 throw**） | 单测：`=9` 不越界；`=off` 彻底关闭 |
| C12 | 没有 `modelFallbacks` 的角色行为逐字不变 | 条件 1 为假 → 全部走原分支 | 既有全部测试必须原样通过（不做断言改写）；另加一条"无 fallback 的 provider 文本失败 → 与今天同终态"的对照用例 |

---

## 11. 集成点

| 文件 | 改动 | 风险 |
|---|---|---|
| `runtime/model-chain.ts` | **新增**：解析期 plan、顺位推进判定、失败分类器（含 `looksLikeProviderQuotaError` 的迁入） | 无（新文件，纯函数） |
| `runtime/model-default.ts` | 抽出内部判定供 plan 复用；公开签名与语义不变 | 低（H3b 测试是护栏） |
| `runtime/role-profile.ts` | 解析 `modelFallbacks`：空/重复/超限/非法条目/`parent` 出现在 `model:` 的报错；未知键文案更新 | 低（纯解析，测试密集） |
| `runtime/main.ts` | `resolveSpawnContext` 改用 `resolveModelPlan`；派发结果输出顺位；`wait=true` 分支补 "on model X"；provider bridge 按**生效 tier** 捕获（§附录 B） | 中（派发结果文案有既有测试） |
| `runtime/task-manager.ts` | attempt 构造写 `attempt.model`；失败分支插推进判定（§7.3）；`failureReport` 逐 attempt 写模型 + 链推进小节；quota 提示仅在"无链可推进"时追加 | 中（attempt 循环是核心路径，靠 C2/C5/C7/C12 护栏） |
| `runtime/types.ts` | 新类型 + `AttemptRecord.model` | 低 |
| `runtime/live-viewer.ts` | Job Board 已显示 `task.model`（当前顺位）——加 "tier i/n" 后缀 | 低 |
| `runtime/agents/fixer.md` | 两行 opt-in（§14 Step 3） | 低 |
| `README.md` / `TODO.md` | H3b 段落补链语义；决策留档新增一条（含本设计的证据与"为什么不违反 H3b 的初衷"） | 低 |

**明确不改**：`pane-runner.ts`（仍只认 `options.model`，一行 `--model`）、`child/*`（孩子对自己的顺位一无所知）、
`storage.ts`（可选字段自动落盘）、权限/重复指纹相关代码。

---

## 12. 可观测性契约

1. **派发期**：结果文本给出完整顺位（§6.4）；每条被丢弃的顺位一行 notice。
2. **推进时**：`task.currentPhase` 写明类别、新旧模型、第几顺位；`ctx.ui.notify` 一条；
   推送/回调的报告首行加 `[model fallback] transport failure: fetch failed — tier 1 openai-codex/gpt-5.6-sol → tier 2 deepseek/…:max`。
3. **终态报告**（`failureReport`）：每次 attempt 一行 `model=`；新增 `## Model chain` 段，列 `tiers` / `index` / `modelAdvances[]`（含 `reason` 与 `evidence`）。
4. **台账**：`task.modelPlan`、`task.modelAdvances[]`、`attempts[].model` 三处可对账（§附录 A 那种"只能从 argv 里扒"回到数据里）。
5. **不新增噪声**：无 fallback 声明的角色，报告与 phase 文本与今天逐字相同（C12）。

---

## 13. 测试计划

> **Step 1 + Step 2 已落地（2026-09-10）**：`npm test` **387 pass / 0 fail**（Step 1 前基线 342）。
> 已存在：`test/model-chain.test.ts`（plan 解析 / 分类器真机 fixture / 无-fallback 差分回归网 / env cap）、
> `test/model-fallback.test.ts`（推进正例、反例矩阵、C2/C7/C9 witness、C12 逐字守卫）、
> `test/role-profile.test.ts`（`modelFallbacks` 双写法与 5 类报错）、`test/model-default.test.ts`（`vetModelReference` 直接用例）、
> `test/revive-model.test.ts`（plan 落库 + `attempts[0].model` + revive 覆盖重新锚定）。
> Step 3 的内容（三角色 `modelFallbacks: parent` + README/TODO 同步）已随本次完成；仍待做：Step 4 真机验收。

**纯函数层（新增 `test/model-chain.test.ts`）**

- 解析期：候选枚举顺序、逐顺位 probe、丢弃 notice 文案、`parent` 展开、`ctx.model` 缺失、探针 throw、全不可用 → `tiers: []`。
- 分类器：§8.4 的正例/负例全表；只扫 `Error:` 行；`evidence` 截断。
- 推进判定：9 条触发条件的逐条否定用例。
- env：`off|0|1|2|9|junk` 的行为与 notice。

**解析层（扩展 `test/role-profile.test.ts`）**

- 块列表与内联两种写法；空列表 / 重复键 / 超 2 条 / 裸 id / `parent` 出现在 `model:` / 与 `model:` 重复 / 未知键文案含 `modelFallbacks`。

**派发层（扩展 `test/model-default.test.ts` 或新文件）**

- `resolveModelPlan` 的各顺位组合；显式 `model` 领链（声明 fallback 仍跟在其后）；`source`/`declared` 取值。

**manager 层（新增 `test/model-fallback.test.ts`，复用 `test/revive-model.test.ts` 的 harness）**

该 harness 已经记录 `runnerModels: Array<string | undefined>`——每 attempt 的实际模型天然可断言：

- 正例：tier 1 以 provider 文本失败（无报告）→ `runnerModels === [tier1, tier2]`，`modelPlan.index === 1`，`modelAdvances.length === 1`，
  `attempts[0].model === tier1`，phase 文本含类别与新模型。
- 反例矩阵（每条断言"模型不变且终态与今天一致"）：满报告、`wall_timeout`、`cancelled`、revive、无 fallback 声明、
  显式 model 覆盖、链尾已到、同类模型重复、`PI_SIGMA_MODEL_FALLBACKS=off`。
- 权限不变式（C9）：tier 2 的 `runChild` options 与 tier 1 除 `model` 外 deep-equal。
- 持久化（C7）：TrackingStore 断言 `modelPlan` + `modelAdvances` 在第二次 spawn 之前已写盘；重新 `load()` 后 `index` 不丢。

**回归**：`npm test` 全量（现有 216 个用例不许改写断言，除 `looksLikeProviderQuotaError` 迁址导致的 import）。

---

## 14. 分阶段落地

| Step | 内容 | 可独立验证的产物 |
|---|---|---|
| 1 | ✅ **已落地**：`model-chain.ts` + 解析器 + 分类器 + 纯函数测试；派发期生成 `plan` 并落库，但**运行期不推进** | `npm test` 371/371；无 fallback 声明的角色行为不变（差分回归网）；分类器覆盖真机 fixture |
| 2 | ✅ **已落地**：推进判定接入 attempt 循环 + 可观测性 + 报告/台账字段 + manager witness 测试 | 无 fallback 声明时行为逐字不变（C12）；witness 正例与反例矩阵全绿 |
| 3 | 内容落地：`fixer.md` 两行 opt-in；README H3b 段与 TODO 决策留档更新（引用本设计 + 09-09 台账证据） | 派发结果文本出现 `tier 1/2; fallbacks: parent -> …` |
| 4 | ✅ **已验证（2026-09-10 自然故障验收）**：等待中的真实 provider 故障自己出现了——fixer 任务 `874055b8` 的 attempt 1 在 pin `openai-codex/gpt-5.6-sol` 上以 `Error: fetch failed`（transport）失败，链**自动**推进到 tier 2，attempt 2 在 tier 2 上完成并交付完整报告 | 台账：`modelPlan.tiers = [openai-codex/gpt-5.6-sol, deepseek/deepseek-flash]`、**`index: 1`**、`modelAdvances[0] = { at: "2026-09-10T14:53:16.750Z", from: "openai-codex/gpt-5.6-sol", to: "deepseek/deepseek-flash", class: "transport", reason: "transport failure: Error: fetch failed" }`；attempts：`codex → failed(missing_report)`、`deepseek-flash → completed`；推送报告首行即 `[model fallback] transport failure: Error: fetch failed — tier 1 openai-codex/gpt-5.6-sol → tier 2 deepseek/deepseek-flash` |

长构建/长命令不进子会话（`AGENTS.md` 的既有规矩）：Step 4 的探针命令由本 agent 输出、用户执行；其余步骤都是秒级 `npm test`。

---

## 15. 不做清单

1. 不并行赛马、不按成本/延迟路由、不做跨任务记忆。
2. 不在报告非空时换模型（哪怕报告里写满了 quota 字样）。
3. 不在 `wall_timeout` / 取消 / 权限或敏感路径拒绝 / 档案损坏这类失败上换模型（那些换模型也不解决）。
4. 不在 revive / continuation 上自动推进（保 `MAX_REVIVES` 与"revive 只跑一次"）。
5. 不给孩子任何"我的顺位"信息（孩子对降级无感知，避免它据此改变行为）。
6. 不新增失败类别（`CHILD_FAILURE_KINDS` 不动），推进是"另一次 sibling attempt"，不是新终态。
7. 不改 `model:` 语义、不改 `--tools`、不改权限封套、不改重复指纹（`makeDuplicateFingerprint` 仍不看 model）。
8. 不加任何由**孩子输出**驱动的自动化（C4）。

---

## 16. 未决问题（需要拍板）

| # | 问题 | 选项 | 建议 |
|---|---|---|---|
| Q1 | `PI_SIGMA_MODEL_FALLBACKS` 默认值 | `2`（跟随档案）/ `1`（更保守） | **已定：`2`**（Step 1 落地；非法值/空串视同未设 + notice，不 throw） |
| Q2 | explorer / librarian 是否也加 `modelFallbacks: parent` | 只 fixer / 三角色都加 | **已定：三角色都加**（Step 3 落地，`runtime/agents/*.md` 各加两行） |
| Q3 | 显式 `model` 是否保留链（而非关闭） | 关闭 / 作为 tier 1 保留后续顺位 | **已定：留**（tier 1 = requested，声明 fallback 跟在后面；revive 覆盖为“重新锚定”，不回退已用过的档） |
| Q4 | `parent` 命名 | `parent` / `inherit` / `session` | **已定：`parent`**（Step 1 落地为 `PARENT_MODEL_TOKEN`，只接受一种拼写） |
| Q5 | 是否需要第二顺位的**显式**强模型（如 `opencode-go/deepseek-v4-pro`） | 仅 `parent` / `parent` + 显式模型 | **已定：仅 `parent`**（不加第二级；实测后再谈） |

### 16.1 Step 2 审查后接受的取舍（2026-09-10）

- **plan 存私有副本**：`createTask` 用 `structuredClone` 存储——plan 里带着 attempt 循环会就地推进的 `index`，
  将来任何“复用一个 plan 对象提交两个任务”的路径都会串位；派发今天每次新建，但这条保证从此是结构性的。
- **推进 persist 时 `task.status` 仍为 `running`**（按 §7.3 骨架）：若在 persist 与 sibling spawn 之间崩溃，
  `recoverStaleTasks` 会把它 orphan——与今天任何 attempt 中途崩溃的恢复语义一致，不另设新状态。
- **`wait=true` 分支文案对所有阻塞调用多出 `ran on model X`**：这正是 H3b 缺口的修复，属**有意的可观测文案变化**
  （README 与 TODO 已同步），不当作 C12 的“逐字不变”范围。
- **C9 实测修正**：两次 attempt 之间真正必然不同的键只有 `model` / `attemptId` / `sessionId`；
  `name`（短标题时只含 role+title）实测稳定，`sessionLaunchPath` 不在 manager 签发的 options 里（由 pane runner 按
  `sessionId` 派生，真 runner 中逐 attempt 不同），`resumeSessionPath` 两边都是 undefined（新 sibling 永不 resume）。

---

## 附录 A：证据原文（2026-09-09 fixer `f6d7a03e`，及 2026-09-10 的第二例）

派遣命令行（烙在 attempt 1/2 的 `error` 文本里）：

```text
pane run: pi --no-extensions --no-context-files --no-skills --no-prompt-templates --session-dir … \
  --name 'fixer: 调查 /session 在 ~ 目录渲染异常（只查不改）' --tools 'read,grep,find,ls,edit,write,run' \
  --model openai-codex/gpt-5.6-sol -e …/herdr-agent-state.ts -e …/access-guard.ts -e …/blocked-bridge.ts \
  -e …/fixer-guard.ts -e …/fixer-exec.ts
```

attempt 2 的屏幕尾（`pane-runner.ts:1692` 捕获，分类器输入）：

```text
 Error: fetch failed

 Error: fetch failed

 Error: fetch failed

 Error: fetch failed

 Error: Retry failed after 3 attempts: fetch failed
```

revive 记录（`reviveHistory[0]`，含人工诊断全文）：

```text
revivedAt: 2026-09-09T13:20:26.787Z
sourceAttemptId: 1c4ec1bd-1e7f-4150-ac5b-d07326d64219
kind: revive
message: 上一轮中断原因是 provider 侧网络故障（openai-codex 连续 `fetch failed`，pi 客户端重试 3 次后放弃），
         不是你的任务本身有问题，也不是你的输出格式问题。…
```

最终台账：`task.model = opencode-go/deepseek-v4-pro`（tier 1 曾是 `openai-codex/gpt-5.6-sol`），
`attemptNumber: 3`、`reviveCount: 1`、`attempts[2].resumed === true`。

### A.2 2026-09-10：同一个 provider 再挂一次，连同两种“不能误判为 provider 故障”的失败形态

同日 08:34 派发 Step 1 的 fixer 任务 `ba6e8ada`，三个 attempt 刚好把三种失败形态各撞了一遍：

| attempt | 形态 | 证据 | 分类器应否命中 |
|---|---|---|---|
| 1（08:34:27–49，55s） | codex 端点传输失败 | 屏幕尾 `Error: fetch failed` ×4 + `Error: Retry failed after 3 attempts: fetch failed`；`$0.000 (sub) 0.0%/272k`（一个 token 都没产出） | **应命中**（transport），正是本设计的自动化目标 |
| 2（08:36:03–55，revive 到 `opencode-go/deepseek-v4-pro`） | 运行期丢 pane | 21 次 `read/grep` 正常工作后 transcript 骤停；`pane disappeared while the child was running` + `agent target wX:p3 not found`；磁盘零改动 | **不得命中**（无 `Error:` 前缀的 provider 行）→ 走既有 `premature_exit` 重试路径 |
| 3（同一 session，17m46s） | 长静默（stall 误报） | 单个 `max` thinking 回合静默 300s+：footer 计数 T0 `↓3.2k` → 90s 后 T1 `↓39k`（R425k→576k），transcript mtime 推进 | **不得命中**（§8.2 新增行）→ 现有“只报不杀”策略保住了这一轮 |

两次同一 provider 的运输层失败（距今 24h 内两次）是本设计最直接的动机；同时 A.2 的后两行把“**什么叫不是 provider 故障**”钉成了可测的例子。

### A.3 2026-09-10 三次 Step 4 真机探针（均未触发推进，原因各异）

| # | 任务 | 打到了哪个环节 | 台账事实 | 结论 |
|---|---|---|---|---|
| 1 | `5bc63c20`（codex 仍挂） | 派发期 plan 正确、`attempts[0].model` 正确；但**当前进程里加载的还是 Step 1 代码**（报告里没有 `model=`，也没有 `## Model chain`） | `modelPlan` = `[codex, parent(deepseek/deepseek-flash)]`、`index 0`、`modelAdvances: null` | 环境快照过期，非代码缺陷；后续 `/reload` 后 Step 2 代码已在真机生效（#3 的报告段为证） |
| 2 | `982ee90d`（codex 已恢复） | 无失败可判：attempt 1 在 pin 上直接 completed | `advances: null`、单 attempt | 链未被验证（无故障），但探针副产品发现两个 `run` 真机缺口 |
| 3 | `a3084c89`（受控注入：显式 `model: opencode-go/glm-5.3` + 档案 `parent`） | provider **挂起**而非报错 → `wall_timeout`（420s） | 报告含 `model=opencode-go/glm-5.3` 与 `## Model chain`（Step 2 已生效）；`advances: null` | 这是 §8.2 白名单的**正向验证**：wall_timeout 不该换模型，链确实没换 |

副产品（已单独修复，不属于本设计）：`run` 白名单误拒 `git log -3`（`runtime/child/exec-policy.ts`）。

#### A.3.1 同日收官：一次**自然**故障把 Step 4 走完（非注入）

| # | 任务 | 打到了哪个环节 | 台账事实 | 结论 |
|---|---|---|---|---|
| 4 | `874055b8`（fixer，删 provider bridge 死管线那笔） | attempt 1 在档案 pin `openai-codex/gpt-5.6-sol` 上撞 `Error: fetch failed`（transport）→ 链**自动**推进一档到 tier 2 | `modelPlan.tiers = [openai-codex/gpt-5.6-sol, deepseek/deepseek-flash]`、**`index: 1`**、`modelAdvances[0] = { at: 2026-09-10T14:53:16.750Z, from: openai-codex/gpt-5.6-sol, to: deepseek/deepseek-flash, class: "transport", reason: "transport failure: Error: fetch failed" }`；attempts：`codex → failed(missing_report)`、`deepseek-flash → completed` | **Step 4 验收通过**：分类正确（transport，没误判成别的类别）→ 只推一档 → tier 2 完整交付；推送报告首行就是 `[model fallback] …` |

**已收官**：本机日常故障率（约每天两次）自己送来了真触发——同日上午探针还在等它，下午它就出现了；不再需要任何人为故障注入。
上表 #1–#3 是未能触发时的排查记录，保留作日后“链没动”时的对照。

---

## 附录 B：provider bridge 从未送达孩子 —— 已用守卫收口并删除死管线（2026-09-10）

### B.1 诊断

**provider bridge 从未真正送达孩子。** `captureProviderBridge`（`main.ts:954-967`）把 provider 的静态配置打包成
`ChildProviderBridge`，沿 `main.ts:630 → task-manager.ts → ChildRunOptions.providerBridge` 一路传下去，
`runtime/child/provider-bridge.ts:41` 从 `process.env.PI_SIGMA_PROVIDER_BRIDGE` 读取并注册——但**全仓没有任何地方写这个环境变量**
（`childEnv()` 的字段清单里没有它），而且那个读取端扩展也**不在**孩子的加载清单里（`childExtensions()` 里没有它）。
即两处断口：投递没写、读取端没加载；唯一可见痕是一句 `systemSnapshot` 的上下文来源标签 `pi-sigma:provider-bridge`，
而它依据的是“捕获到了对象”而非“投递成功”——是个假标签。

为什么会这样（代码事实 + 推断）：孩子刻意用 `--no-extensions` 启动且扩展清单由代码钦定（`role-profile.ts` 头注释：档案只能塑软面，
硬面归代码），而 `STATIC_PROVIDER_KEYS` 里含 `apiKey`——与“凭据不过进程边界”的成文原则（`PI_SIGMA_RUN_ENV_ALLOW` 拒收
credential 名、README 写明不能用它转交 credentials）直接冲突，**推断**最后一段是在这个决定前停下的；再加上今天所有在用的 pin
都是内置 provider（`getRegisteredProviderConfig` 对它们返回 `undefined`），整条路径完全惰性、没有消费者，于是没人发现。

### B.2 已选的处置：不许静默（选项 c，已落地）

不去打通密钥边界，而是把“派发成功、孩子首个请求 401、退出码仍为 0”这个最坏的失败形态换成**派发期的响亮降级**：

- `resolveModelPlan` 新增可选的注入探针 `isChildUsable(provider, modelId)`（纯函数，不传即无过滤 = 历史行为逐字不变）。
  **声明型顺位**（`model:` / `modelFallbacks` / 继承来的父模型）探针不过就**丢弃**，理由进 notice（与 pin 被丢同一套语义）；
  **显式 `requested` 永不丢**（H3b：操作者指令 verbatim 透传，也是 resume 救火的唯一通路），只加一行警告。
  探针抛异常按“无法证明可用”处理 → 丢弃并说明（宁可换一档，不要静默 401）。
- `main.ts` 的 `isChildUsableProvider` 查两个地方：`getRegisteredProviderConfig`（= pi 的 `extensionProviders`）与
  `getRegisteredNativeProvider`（= `nativeExtensionProviders`）——两者都是**本进程内存专属**，孩子永远看不到。
  对内置/配置型 provider 两者都返回 `undefined`，所以守卫不会误杀（已对照 pi dist 核验）。
- `task-manager.ts` 的 `systemSnapshot` **删掉** `pi-sigma:provider-bridge` 标签：投递既然不发生，就不该有一句声称它发生了的痕迹。
- 测试：`test/model-chain.test.ts` 新增 6 例（pin 被丢、fallback 被丢、父模型被丢含“不再声称继承”、requested 只警告、
  探针抛异常、探针缺席时零过滤）。

### B.3 处置决定：(b) 删除死管线（2026-09-10）

**(c) 守卫**先落地（B.2），随后在 **(a) 真接通 / (b) 删管线** 之间拍板选 **(b)**，代码已删：
`runtime/child/provider-bridge.ts` 整文件、`ChildProviderBridge` 类型、`main.ts` 的 `captureProviderBridge` 及其 3 处调用点、
`task-manager.ts` 的 2 处字段 + 2 处透传、2 处测试引用（共 6 文件，+5/−100）。
`isChildUsableProvider` 与其注入、`resolveModelPlan` 的 `isChildUsable` 全部保留，`npm test` 396/396 不变——也就是“删掉的只是那句假标签身后的空管线”。

**为何不做 (a)**（当时的方案是“只桥形状、不桥凭据”）：

1. **孩子确实共享真实 HOME**（`childEnv()` 不重定向；只有 `run` 子进程拿 scratch HOME）→ 凭据在 `auth.json` 时，形状桥真能成立；
2. 但扩展注册的 provider，凭据通常**内联在扩展配置里**（`STATIC_PROVIDER_KEYS` 原本就含 `apiKey`）——只桥形状等于给孩子一个没凭据的 provider，**无用**；要可用就得把 key 送过进程边界，与“凭据不外传”原则冲突；
3. **今天零消费者**：本机唯一提过 `registerProvider` 的扩展已 `.retired`，连真机验收都做不了；
4. (c) 守卫已经把最坏形态（派发成功 → 首个请求 401 → 退出码仍为 0）换成派发期响亮降级；
5. 且存在**用户侧替代**：把该 provider 配进 pi 自己的 config（配置型 provider 本来就对孩子可用、守卫也放行）——**不需要任何代码**。

**什么情况下重新上桌**：只有当“必须以扩展注册 provider 才能工作”（例如 `registerNativeProvider` 那种带函数的注册）且无法迁到 pi config 时；
那时的设计约束是：**形状可以过边界，凭据不可以**。

