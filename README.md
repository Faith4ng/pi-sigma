# pi-sigma-enhancements

借鉴 oh-my-opencode-slim（omo-slim）编排机制，升级 pi-sigma extension 的 subagent 派发与交互能力。

- 设计文档：[DESIGN.md](./DESIGN.md)
- Runtime source：[`runtime/`](./runtime/)
- Pi bootstrap source：[`bootstrap/pi-sigma.ts`](./bootstrap/pi-sigma.ts)
- Live runtime：`~/.pi/agent/extensions/pi-sigma-runtime`（指向本仓库 `runtime/` 的 symlink）
- 参考实现：[alvinunreal/oh-my-opencode-slim](https://github.com/alvinunreal/oh-my-opencode-slim)（`src/agents/orchestrator.ts`、`src/hooks/task-session-manager/`、`docs/background-orchestration.md`）

## 状态

Phase 1 已实现：

- `subagent_status` 与 active / queued / unreconciled Job Board
- terminal report 持久化对账状态
- permission-aware duplicate guard 与 `allowDuplicate`
- child 任务拒绝指令和失败重派纪律
- `/tasks`、`/live` 未对账标记

## 安装与验证

```bash
npm run install:runtime
npm test
npm run verify:runtime
```

`install:runtime` 不会删除已有 runtime；如目标不是正确 symlink，会先移动到 `/tmp` 备份。
安装或修改 runtime 后，在当前 Pi 会话执行 `/reload`。
