# TODO

只保留未完成且有明确下一步的任务。已完成项移出本文件；历史未查实不冒充已解决，已知风险不冒充已加固。
使用与验证见 [README](./README.md)，长期约束见 [维护说明](./docs/MAINTENANCE.md)，验收与事故证据见 [历史归档](./docs/HISTORY.md)。

## 待验收

- [ ] Windows Terminal／中文输入法下的输入与滚轮体验。
  - 缺口：现有测量只覆盖 WSL PTY → Pi → Herdr VT，未覆盖 Windows 最终显示与输入法。
  - 下一步：在获准的 Windows 端测试方式下，记录终端版本、输入法与固定输出负载，对比空闲／Working、英文／中文输入及滚动。
  - 完成条件：记录可复现步骤、输入／滚动表现及测量方法，给出限定环境下的结论和未覆盖边界；若发现缺陷，另列可复现 BUG，不承诺“任意负载都不卡”。
  - [已有测量及限制](./docs/HISTORY.md#real-acceptance)；不绕过工具禁止操作终端应用的限制。

## 外部阻塞

- [ ] Herdr Windows cross-lint（归属 Herdr 项目，不是 pi-sigma 的已定位 BUG）。
  - 阻塞：上次缺 Windows SDK；未授权下载 SDK 或接受许可证，不能用 Linux 门禁替代。
  - 下一步：先确认 Windows 原生目标是否在使用范围内，以及 SDK 环境与授权；不自动安装。
  - 完成条件：在获准环境跑通对应门禁并归档证据；若确认不在当前 WSL 使用范围内，记录范围决定后移出本清单，不标成“验证通过”。
  - [上次验证边界](./docs/HISTORY.md#herdr-input)。

## 暂缓

- bwrap 沙箱：第三方仓库、不可信外部任务输入成为常规用法，或出现真实越界时，重新评估并取得实施授权；目前不实现、不安装、不探测。[风险及设计](./docs/MAINTENANCE.md#sandbox)。
- provider bridge：仅在扩展 provider 确实无法迁入 Pi config 时重新评估；凭据不得跨边界。[恢复条件与边界](./docs/MAINTENANCE.md#provider-bridge)。
