# pi-sigma-enhancements

借鉴 oh-my-opencode-slim（omo-slim）编排机制，升级 pi-sigma extension 的 subagent 派发与交互能力。

- 设计文档：[DESIGN.md](./DESIGN.md)
- Runtime source：[`runtime/`](./runtime/)
- Pi bootstrap source：[`bootstrap/pi-sigma.ts`](./bootstrap/pi-sigma.ts)
- Live runtime：`~/.pi/agent/extensions/pi-sigma-runtime`（指向本仓库 `runtime/` 的 symlink）
- 参考实现：[alvinunreal/oh-my-opencode-slim](https://github.com/alvinunreal/oh-my-opencode-slim)（`src/agents/orchestrator.ts`、`src/hooks/task-session-manager/`、`docs/background-orchestration.md`）

## 状态

Phase 1、Phase 2、Phase 3 已实现：

- `subagent_status` 与 active / queued / unreconciled Job Board（含 REUSABLE 标记）
- terminal report 持久化对账状态
- permission-aware duplicate guard 与 `allowDuplicate`
- `subagent_message`：通过 Pi RPC `streamingBehavior: "steer"` 向活动 child 发送带 correlated ack 的 follow-up
- `subagent_revive`：failed / cancelled / orphaned 任务复用原 child session，权限不变，显式上限 3 次
- **`subagent_spawn` / `subagent_collect`（E4）**：非阻塞派发 + 按需阻塞收集；超时返回中间快照不杀任务；多 waiter 并发
- **completed 会话延续复用（E6）**：`subagent_revive` 对 completed 任务发送 continuation envelope（含前轮 Conclusion）；角色池上限 + 120m 窗口 + revive 预算控制 REUSABLE
- attempt-local 历史报告、follow-up / revive lineage 持久化
- child 任务拒绝指令和失败重派纪律（内嵌于工具 promptGuidelines）
- `/tasks`、`/live` 展示未对账、follow-up、revived 与 REUSABLE 标记

编排能力完全内嵌于工具面，不再依赖外部 orchestrator SKILL（已移除，备份于 /tmp）。

## 安装与验证

```bash
npm run install:runtime
npm test
npm run verify:runtime
```

真实 Pi RPC 集成验证（会调用当前配置的 provider，产生模型用量）：

```bash
npm run test:rpc:e1  # streaming 中 steer + correlated ack
npm run test:rpc:e2  # cancel 后以同 task/session id revive
npm run test:rpc:e4e6  # spawn×2 → 部分 collect → completed 会话 continuation
```

`install:runtime` 不会删除已有 runtime；如目标不是正确 symlink，会先移动到 `/tmp` 备份。
安装或修改 runtime 后，在当前 Pi 会话执行 `/reload`。
