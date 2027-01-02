# Design

## 调用链

控制端 A 与被控端 B 均运行 `codexhost web` 并已配对。

1. 当前 Agent 通过 CLI 或 MCP 请求 status、tools、call、exec、files。
2. 两者都读取本机 Web 服务的回环桥接描述文件，向 `POST /v1/peer/computer` 转发；桥接只接受回环、无 Origin、持有令牌的请求。
3. A 用 Ed25519 签名并向 B 的 `POST /api/peer/v1/computer` 发送单跳请求。菜单通过轻量签名状态查询刷新。
4. B 拒绝项目级凭据，验证目标、签名、时间窗、nonce 和逐设备能力。显式 `--allow-root` 只开放指定目录，附加工作区需加 `--include-workspaces`。省略目录时保存授权当时的工作区快照。终端以系统用户身份运行，文件根目录限制只适用于 files。
5. Driver 管理器按需启动 `cua-driver mcp --legacy-mcp`（stdio；Windows / Linux 追加 `--direct`，macOS 不加，见下），列出工具后只保留允许清单内的工具；调用串行执行，排队超过 4 个返回 `busy`；空闲 5 分钟或超时后关闭进程。
6. 截图：B 原样返回 Driver 的 MCP 图像内容；A 侧 CLI 与 MCP 路由把图像写入本机临时目录（`<tmp>/codexhost-computer-<随机后缀>/`（每次独立创建，文件以 `0600` 独占写入）），结果中只保留路径、MIME 与字节数。

## 被控端边界

- 首次授权需核对 Ed25519 公钥指纹。旧授权暂停，需逐台重新确认。 本机 CLI 在 Web 数据目录管理逐设备授权，配置变化触发复查并以 250 毫秒轮询兜底。撤权无法回滚已经派发的输入。
- Driver 环境：`DO_NOT_TRACK=1`、`CUA_DRIVER_RS_UPDATE_CHECK=false`、`CUA_DRIVER_DISABLE_UNRESTRICTED=1`，Windows / Linux 另设 `CUA_DRIVER_EMBEDDED=1`；独立 `CUA_DRIVER_RS_HOME`，不改写用户已有 Driver 配置；`CUA_DRIVER_POLICY_FILE` 指向 CodexHost 生成的允许清单。策略文件缺失或无效时 Driver 拒绝启动，B 返回错误而不是无约束运行。
- 剪贴板工具需 GUI 和单独的 `--clipboard` 授权，默认关闭，`--full` 也不包含。暂停 `run_steps`。 原生工具优先，仅在 schema 兼容时补充别名。
- GUI 调用串行，切换控制设备时重启 MCP 客户端并要求重新观察。
- Windows 可使用随包附带的 Cua Driver 0.89.0 或通过 `--driver-path` 指定已有驱动。macOS 优先复用官方签名的同版本 `/Applications/CuaDriver.app`。Apple Silicon 缺失时首次 GUI 工具请求可自动下载、校验 SHA-256 和官方签名后安装，需要目录写权限。已有不兼容应用会保留。录屏和辅助功能由用户授权给 CuaDriver.app。

## 兼容与回退

- 旧端未公布电脑控制公钥时返回 `unsupported`。
- 能力位使用宽松对象解析，旧客户端忽略新字段。
- 关闭开关即终止已启动的 Driver 进程并拒绝后续请求。

## macOS 权限与后续交互

- macOS 通过官方签名应用的守护进程工作。冷启动遇到 `permissions_pending` 时短暂重试，每次调用前重新检查授权。
- 是否在 B 的 Web UI 提供开关与「正在被控制」提示（首版用本机 CLI 开关）。
