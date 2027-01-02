# Tasks

- [x] 契约：`computerUse` 能力位与 `peer-computer` 请求/响应/错误 schema。
- [x] 被控端：本机所有者开关（`codexhost computer enable|disable|local-status`）；`/api/peer/v1/computer` 端点（未开启、非 POST、超限、schema 错误、多跳均拒绝，web-server 单测）。
- [x] 被控端：Driver 管理器（按平台选择启动参数、遥测与策略环境、空闲回收、串行排队、`permissions_pending` 重试、错误映射）；启动参数与重试判断有单测，真实 `cua-driver mcp` 在 Windows 与 macOS 上手动验证。
- [x] 控制端：回环桥接路由与 `PeerHostClient` 调用、截图文件落地（host-runtime 单测）。
- [x] CLI 与 MCP 覆盖 status、tools、call、exec、files。
- [x] 「+」/ `@` 菜单入口：远程主机下的电脑控制选项、`codexhost-computer` 标签、`[codexhost computer use]` 说明的生成与还原（host-runtime 单测）。
- [x] 文档：multi-remote-peers、external-clients、index。
- [ ] 候选包重建后，双向复测 Windows 与 macOS 的授权、驱动、命令及文件操作。
