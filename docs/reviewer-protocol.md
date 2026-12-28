# Reviewer v1：宿主数据校验（R1a）

`runtime/modules/reviewer/reviewer-protocol.ts` 只处理内存数据。它不注册角色、不执行工具、不派发、不授予权限、不写状态，也不决定 Goal 结案。以下 API 接受已解码的 `unknown`；对象字段封闭、必填，不转换类型。输入应是普通 JSON 数据，传输层需拒绝重复键并限制输入规模。除保留原样的工具 `output` 外，文本非空、无首尾空白、控制字符、格式字符或孤立代理项；摘要为 64 位小写十六进制 SHA-256。

## 派发与核对

以下示例从项目根引用模块。`reviewId` 由宿主唯一分配；示例值仅用于离线演示。`model` 是主控实际使用的 `provider/model`，各段非空且无空白，不用 `parent` 等别名。`controller` 是主控会话 ID，`workspace` 是宿主确定的工作区标识。`contractVersion` 和 `evidenceVersion` 必须唯一标定不可变的契约和证据内容。

```ts
import { createHash } from "node:crypto";
import { supportsReviewer, bindReview, compareReviews, checkReceipt, checkStatus,
  validateReview, type ReviewRequest, type ReviewHost, type ReviewReport } from "./runtime/modules/reviewer/reviewer-protocol.ts";

const isolation = { role: "reviewer", fresh: true, isolated: true, readOnly: true } as const;
const capable = supportsReviewer({ version: 1, kind: "capability", ...isolation, sameModel: true });
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const request: ReviewRequest = {
  version: 1, kind: "dispatch", reviewId: "demo-1", goalId: "g1", workspace: "repo-1",
  controller: "parent-1", contractVersion: "c1", evidenceVersion: "e1", model: "provider/model",
  round: 1, criteria: [{ id: "A1", clauses: [
    { clause: "文件长度为 3 字节", check: { op: "bytes", expected: 3 } },
  ] }],
  manifest: [{ path: "a.txt", size: 3, sha256: sha("abc") }],
};
const bound = bindReview(request);
if (!capable || !bound) throw Error("Cannot prepare review");
const relation = compareReviews(bound.request, request); // same
const ids = { version: 1, reviewId: request.reviewId, binding: bound.binding, taskId: "task-1" } as const;
const ack = checkReceipt(request, { ...ids, kind: "receipt" });
// Synthetic response to a lookup by bound.request.reviewId, not a second dispatch.
const response = { ...ids, kind: "status", state: "finished" };
const status = checkStatus(bound.request, response, ack === "lookup-by-id" ? undefined : ack.taskId);
if (status?.state !== "finished") throw Error("No matching finished task");
```

- `supportsReviewer` 仅判断声明格式与能力是否满足要求。`bindReview` 返回按固定字段顺序重建的 `{ request, binding }` 或 `undefined`；绑定是该请求 `JSON.stringify` 后 UTF-8 字节的 SHA-256，数组顺序有意义。`compareReviews` 直接比较规范内容，返回 `same`、`conflict`（同 ID 不同内容，禁止复用）、`distinct`（不同 ID）或 `invalid`。摘要不是签名。
- 宿主须在派发前持久化完整请求，原子去重。先验证请求；`same` 只核对原任务，`conflict` 或 `invalid` 停止，`distinct` 本身也不授权派发。`checkReceipt(expected, input)` 返回匹配回执，否则为 `lookup-by-id`。超时、丢回执、接单不明都先按原 `reviewId` 查权威状态，不能自动重发。`checkStatus(expected, input, knownTask?)` 返回匹配状态或 `undefined`；仅未知任务时省略第三参。状态为 `queued/running/failed/finished`，查询失败保持未决；`finished` 不代表通过。
- `criteria` 取自宿主当前契约，是非空的 `{ id, clauses }` 列表，`id` 从 A1 连续排列。每项 `clauses` 至少含一条 `{ clause, check }`；同项内条款文本 `clause` 不能重复。条款、检查方法和预期值均参与绑定，不能由报告或建议改写。
- `manifest` 非空，列出全部交付文件的 NFC 规范相对路径、非负安全整数字节数及完整内容摘要。不接受绝对路径、反斜杠、冒号、空段、`.`、`..`、重复或文件与子路径冲突。正文不进入派发；测试以超过 192 KiB 的合成正文构造小清单。

## 独立结果

接上例。这里为展示结构而复用常量；生产中 `host` 必须独立构建，绝不能从 `report` 回填。宿主应在消费时重新取得当前有效请求、已核对的任务状态、真实执行身份、授权与材料快照。

```ts
const execution = { ...ids, ...isolation, model: request.model, child: "child-1", attempt: 1 };
const ref = { id: "o1", source: "delivery", tool: "read", target: "a.txt",
  argsHash: sha("read:a.txt"), contentHash: sha("abc"), resultHash: sha("abc") } as const;
const host: ReviewHost = {
  version: 1, kind: "host", expected: request, status, execution, authorized: true,
  now: 100, expiresAt: 200, materials: request.manifest,
  observations: [{
    execution, observed: ref, current: ref, authorized: true, expiresAt: 150,
    successful: true, complete: true, output: "abc",
    appliesTo: [{ criterion: "A1", clause: "文件长度为 3 字节" }],
  }],
};
const report: ReviewReport = {
  version: 1, kind: "result", execution, suggestions: [], findings: [{
    criterion: "A1", pass: true, evidence: [{ ...ref, quote: "abc" }],
    reason: [{
      evidenceId: "o1", clause: "文件长度为 3 字节", relation: "supports",
      explanation: { check: { op: "bytes", expected: 3 }, actual: 3 },
    }],
  }],
};
const decision = validateReview(host, report); // { outcome: "passed", report: ... }
```

`validateReview(hostInput, modelInput)` 返回 `ReviewDecision`：缺失、过期、错配或结构无效只返回 `{ outcome: "invalid" }`。有效报告返回重建后的 `report` 和 `outcome`：任一项为 `false` 则 `rejected`，全部为 `true` 才是 `passed`。建议仅为文本数组，不参与判定。普通 completed、退出码、self_report、单独的状态或模型声明都不能代替两路输入。

- `round`、`attempt`、宿主时间及截止时间使用正安全整数；时间单位由宿主统一，达到截止即失效。执行身份必须匹配本轮绑定、任务、实际模型与独立子会话。每条观察都要来自同一执行，授权仍有效且 `observed` 与重新核对的 `current` 一致。
- 观察 ID 使用 ASCII 字母、数字、点、下划线或连字符，在本次观察集中唯一。`delivery` 必须匹配清单摘要；按需发现的清单外目标为 `dependency`。仅支持 `read/grep/find/ls`，清单文件不可作为目录操作目标。宿主须保存规范参数、完整目标版本和结果，分别计算 `argsHash/contentHash/resultHash`；目录版本须涵盖相关成员，检索须覆盖搜索范围并重核结果，不能只检查命中的文件。无法重核就不提供有效快照。
- 宿主仅提供授权内、成功且完整的观察（`authorized`、`successful`、`complete` 均为 `true`）。校验器重算本地 `output` 的 UTF-8 摘要，与 `resultHash` 比对。`read` 必须是文件完整原文，不是预览或工具卡；结果摘要还须等于 `contentHash`，交付文件须同时匹配清单摘要和 UTF-8 字节数。`grep/find/ls` 的结果与目标版本分别核对。同一目标不能有多个内容版本，文件不能兼作目录或其他目标的祖先。
- 以 `host.expected.criteria` 为准，每项恰好一次，严格布尔结论、非空证据列表，同项不能重复引用一个观察 ID。全部交付文件都要有被引用的 `read`。每条证据由完全匹配 `observed` 的字段及 `quote` 构成。引文须是对应 `output` 的连续原文，长度为 3–256 个 Unicode 码点；仅当完整输出只有 1–2 个码点时可原样引用更短文本。没有合规引文的输出不能作为证据。

### 如何给出逐项理由

每项 `reason` 是一组可复核的比较。上例的依据是：`o1` 完整读取 `a.txt` 得到 `abc`，UTF-8 长度实测为 3 字节，等于 A1 要求的 3 字节。校验器从宿主保存的完整输出复算，不从“上限已检查”等评语推断结论。

1. 宿主核实工具、参数、目标与授权后，独立为每条观察提供非空 `appliesTo`，列出这份输出必须核对的 `{ criterion, clause }`，不得重复或引用契约外条款。按需发现的依赖也在这里关联，不必预列在交付清单中。
2. 报告逐项列出证据，并为每个 `(criterion, clause, evidenceId)` 给出恰好一条理由。`evidenceId` 对应本项证据的 `id`。每项的每条条款、每份引用都必须使用。同一观察可以核对多个条款；同一条款有多份相关观察时不能只引用支持结论的那份。
3. `explanation` 必须是 `{ check, actual }`。`check` 与已绑定条款中的对象完全一致，包括预期值。`actual` 必须与复算值类型和值均相同。仅支持下表中的字面量比较，不执行表达式。字符串参数和字符串测量值最多 256 个 Unicode 码点。

| `check` 示例 | 从完整 `output` 得到的 `actual` | 引文要求（除通用规则外） |
| --- | --- | --- |
| `{ op: "bytes", expected: 3 }` | UTF-8 字节数，非负安全整数 | 不能以引文长度代替输出长度 |
| `{ op: "contains", needle: "import { limit }", expected: true }` | 是否包含指定子串，布尔值 | 命中时 `quote` 必须包含 `needle` |
| `{ op: "line", needle: "lib/a.ts", expected: true }` | 按 LF 或 CRLF 分行后是否有完全相等的一行，布尔值 | 命中时 `quote` 必须等于 `needle` |
| `{ op: "between", left: "limit =", right: ";", expected: "4" }` | 唯一左界到其后首个右界之间的文本，去掉首尾空白 | `quote` 须包含左右界和中间原文；缺界、左界不唯一或提取值为空均无效 |

实测值严格等于预期值时 `relation` 必须为 `supports`，否则必须为 `contradicts`。本项所有比较都支持才可报 `pass: true`。例如上表最后一条遇到 `limit = 3;`，应报 `actual: "3"`、`relation: "contradicts"` 和 `pass: false`。其余部分有效时这是 **`rejected`**。改报 `actual: "4"` 即使同时改成支持和通过，也会因与原文不符而得到 **`invalid`**。

数据层只能复核这些明确的比较。宿主必须保证条款及检查条件忠实反映原验收要求，观察范围完整、相关且包含反例。不能把任意语义判断缩减成关键词命中，或把无法表达的条款删去后报通过；没有合适的检查或证据时应保持未决。

## 后续宿主责任与验证记录

数据一致性不能证明来源。宿主仍须认证通道和身份，保证同模型、全新独立只读会话、强制工具守卫、逐目标授权及撤销、真实路径解析与链接边界、完整读取、可信时钟和即时复查。宿主必须独立取得 `materials` 和 `current`，不能把派发清单或历史观察当成复查结果。还须持久化请求与尝试、核对当前轮次、拒绝迟到或重放，并在消费时原子检查状态。R1a 未接入真实角色、公开派发、实际取证或隔离夹具，未运行子会话、Goal 或 Herdr 联调。这里的结果不是结案指令，也不代表 R1 或第五轮完成。

项目根 `/home/oyxl/src/Faith4ng/pi-sigma`：

- `git --no-optional-locks status --short --branch` 写入前及建立三文件后均退出 0。原有 25 个修改、9 个未跟踪文件；目录核对确认目标原先不存在。状态列表仅新增 `runtime/reviewer-protocol.ts`、`test/reviewer-protocol.test.ts`、`docs/reviewer-protocol.md`。本次未写入既有文件。
- `bash scripts/test.sh test/reviewer-protocol.test.ts` 首次退出 1。角色 fallback 无漂移；项目 noEmit 报 `runtime/librarian-exa-tool.ts:24` TS2322、`test/librarian-mcp-sdk.test.ts:171,191` TS2339，未进入测试。这两份原已未跟踪的文件由本任务之外另行处理。
- 同一入口在不同修订阶段先后退出 0（7/7、10/10、11/11、12/12）。改用可复算的比较并逐一核对宿主指定的条款与观察后，再次执行 `bash scripts/test.sh test/reviewer-protocol.test.ts`，退出 0，定向测试 **15/15 通过**。下列为此次输出摘录，省略单项耗时等行。

```text
[pi-sigma] role fallbacks are up to date
typecheck: 0 real error(s), 0 expected unresolved-pi-module error(s)
TAP version 13
ok 1 - closed capability and dispatch; stable key order, conflicts and distinct IDs
ok 2 - receipt ambiguity requires ID lookup; bind status to request and known task
ok 3 - large bodies stay outside request; strict complete manifest and canonical paths
ok 4 - complete reads must match the manifest digest and UTF-8 byte count independently
ok 5 - all four tools and both sources; suggestions cannot change either verdict
ok 6 - no trust from model, self-report, ordinary completion, process exit or missing data
ok 7 - even matching observations and report cannot override the request or the current host attempt
ok 8 - authorization, freshness, observation provenance, search and directory replay
ok 9 - internally matching references still need consistent versions and possible file and directory targets
ok 10 - exact criteria, strict booleans, anchored reasons, real references and full delivery coverage
ok 11 - quotes must be traceable to that observation and explicitly used in the reason
ok 12 - real citations cannot rescue boilerplate, missing links or inconsistent reasons
ok 13 - recompute the comparison even if model values, relation and verdict agree with each other
ok 14 - only the host can scope evidence; missing clauses and omitted counterevidence fail closed
ok 15 - byte length and absence are measured on the full output, not the quote
1..15
# tests 15
# suites 0
# pass 15
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 1327.858404
```

第 12 组保留有效观察及引用，仅把单条解释换成 `limit = 3 上限已检查 将上限设为 3` 等套话，或把套话填进 `actual`，均断言 `invalid`。第 13–15 组分别核对伪造但内部一致的结论、遗漏反例与如实报告反例的区别，以及引文外的内容对字节数和缺失判断的影响。测试只使用合成数据，未跑全量测试或单独执行说明中的示例。
