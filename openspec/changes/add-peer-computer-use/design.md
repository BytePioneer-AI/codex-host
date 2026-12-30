# Design

## 调用链

控制端 A 与被控端 B 均运行 `codexhost web` 并已配对。

1. A 上的 Agent 执行 `codexhost computer status|tools|call --host remote-peer:<B>`；外部 MCP 客户端调用 `computer_status`、`computer_tools`、`computer_call`（经 `/v1/computer` 控制路由，属于 dispatch 权限）。
2. 两者都读取本机 Web 服务的回环桥接描述文件，向 `POST /v1/peer/computer` 转发；桥接只接受回环、无 Origin、持有令牌的请求。
3. A 的 Web 服务以已配对令牌请求 B 的 `POST /api/peer/v1/computer`（`operation: status | tools | call`，`hopCount: 1`）。B 清单未声明 `computerUse` 时，A 直接返回 `disabled`，不发请求（`status` 例外）。
4. B 在既有 Peer 鉴权与同源校验之后，检查本机开关、请求结构、单跳，再交给 Driver 管理器。电脑控制在 B 的 Web 服务内完成，不经过 Host Runtime，因此无需在通用 `/api/ch/v1/rpc` 上新增屏蔽项。
5. Driver 管理器按需启动 `cua-driver mcp --legacy-mcp`（stdio；Windows / Linux 追加 `--direct`，macOS 不加，见下），列出工具后只保留允许清单内的工具；调用串行执行，排队超过 4 个返回 `busy`；空闲 5 分钟或超时后关闭进程。
6. 截图：B 原样返回 Driver 的 MCP 图像内容；A 侧 CLI 与 MCP 路由把图像写入本机临时目录（`<tmp>/codexhost-computer/`），结果中只保留路径、MIME 与字节数。

## 被控端边界

- 开关持久化在 B 的 Web 数据目录 `peer-computer-use-v1.json`，默认关闭；由 B 本机用户通过 `codexhost computer enable|disable` 写入，Peer 端点只读不写。B 每 5 秒复查开关，关闭后立即结束 Driver。
- Driver 环境：`DO_NOT_TRACK=1`、`CUA_DRIVER_RS_UPDATE_CHECK=false`、`CUA_DRIVER_DISABLE_UNRESTRICTED=1`，Windows / Linux 另设 `CUA_DRIVER_EMBEDDED=1`；独立 `CUA_DRIVER_RS_HOME`，不改写用户已有 Driver 配置；`CUA_DRIVER_POLICY_FILE` 指向 CodexHost 生成的允许清单。策略文件缺失或无效时 Driver 拒绝启动，B 返回错误而不是无约束运行。
- 允许清单只含观察与输入工具（列窗口、读窗口/桌面、点击、拖动、滚动、输入、按键、菜单、窗口位置、批量步骤、会话与诊断）；结束进程、剪贴板、浏览器、下载上传、脚本、录制与配置写入均不在清单内，CodexHost 与 Driver 两侧同时拒绝。
- 每个 B 同一时刻只服务一个控制会话；并发请求排队，超出上限返回 `busy`。
- 屏幕锁定、权限不足、Driver 不存在或版本过旧时返回可区分的错误码，不重试、不自动授权。

## 兼容与回退

- 旧 Peer 清单不含 `computerUse` 时，A 返回 `unsupported`。
- 能力位使用宽松对象解析，旧客户端忽略新字段。
- 关闭开关即终止已启动的 Driver 进程并拒绝后续请求。

## 未决问题

- macOS TCC 归属（已真机验证）：加 `--direct` 时辅助功能与屏幕录制归属启动 CodexHost 的进程（如 Terminal），但 Driver 的 macOS 15 直接截屏确认检查按自身所在的 `CuaDriver.app` 查询，截图始终返回 `direct_capture_consent_required`。因此 macOS 不加 `--direct`、不设 `CUA_DRIVER_EMBEDDED`，由 `CuaDriver.app` 守护进程执行，用户运行一次 `cua-driver permissions grant` 后所有权限统一归属 `CuaDriver.app`。守护进程冷启动约 1 秒内返回 `permissions_pending`，管理器短暂重试。已在运行的守护进程沿用它自己的策略文件，白名单仍由 CodexHost 执行。
- 是否在 B 的 Web UI 提供开关与「正在被控制」提示（首版用本机 CLI 开关）。
