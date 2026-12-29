# TODO

只保留未完成且有明确下一步的任务。已完成项移出本文件；历史未查实不冒充已解决，已知风险不冒充已加固。
使用与验证见 [README](./README.md)，长期约束见 [维护说明](./docs/MAINTENANCE.md)，验收与事故证据见 [历史归档](./docs/HISTORY.md)。

## 待执行

- [ ] 在 Linux 物理机上按[交接清单](./docs/LINUX-HANDOFF.md)复测，优先验收进程身份、退出回收、受保护的 npm、Job 和 Reviewer。记录通过、跳过及未执行的项目。
- [ ] 按既定设计为原生 Linux 下的 Fixer `run` 实现 bwrap 内核级隔离，验证拒绝裸跑、始终断网、路径权限及超时／取消回收。[风险、边界与验收](./docs/MAINTENANCE.md#sandbox)。
- [ ] provider bridge：先核实目标 provider 必须通过扩展注册且无法迁入 Pi config 的限制，再按既定边界设计、实现和验证；凭据不得跨边界。[前置核实与安全边界](./docs/MAINTENANCE.md#provider-bridge)。
