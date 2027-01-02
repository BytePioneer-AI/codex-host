# Proposal

## Why

电脑控制与 Agent 委派是不同的产品模式。电脑控制允许当前 Thread 的 Agent 直接使用已授权 Peer，而不创建远端 Agent 或 Thread。

Agent 已能通过 Peer 委派在另一台已配对电脑上读写文件、运行终端和启动 Harness，但无法查看或操作那台电脑的桌面应用（#3005）。为此在每台机器上额外安装并登录一个 Agent 成本高，且多份会话难以协作。让当前 Thread 的 Agent 直接调用被控电脑上的电脑控制能力，即可在一个会话里完成跨机器的桌面操作。

## What Changes

- 被控电脑（Peer）可由本机所有者按 Peer 显式开启 `gui`、`terminal`、`files` 能力，默认关闭；开启后 Peer 清单声明 `computerUse` 能力。
- GUI 工具请求按需启动 Cua Driver，优先使用实时原生工具定义，仅在参数兼容时补充别名。
- CLI 和 MCP 提供 status、tools、call、exec、files。图像保存在控制端。
- 输入框「+」/ `@` 菜单的「远程主机 › <主机>」下新增「控制 <主机> 的电脑」（仅当该主机允许被控制且会话在本机时出现）。选中后插入 `subagent://codexhost-computer/<hostId>` 标签；发送时 Host 把它替换为 `[codexhost computer use]` 说明，让当前 Agent 自己调用 `codexhost computer`，不委派给对端 Agent；历史消息中该说明会被识别并还原为标签。
- 被控电脑始终以内置策略文件限制可用工具（默认拒绝结束进程、读剪贴板、下载与上传文件等高风险操作），禁用 Cua Driver 遥测，并保持其可见的 Agent 光标。

## Decisions

- **外部进程而非嵌入 SDK**：Cua Driver SDK 未发布到 crates.io（`publish = false`），依赖 UniFFI 与各平台原生包；macOS 的辅助功能与录屏授权应归属已签名的 Driver 本身。外部进程与现有原生助手、固定校验下载的做法一致，可独立升级与回退。
- **转发原生工具面**：按仓库「保留 Harness/工具真实能力与语义」原则，透传 Cua Driver 的 MCP `tools/list` 与 `tools/call`，不定义一套等价的 `click/type` 契约。
- **签名单跳**。首次授权需核对 Ed25519 公钥指纹。旧授权暂停，需逐台重新确认。 验证主机级 Peer 凭据与请求签名。
- **驱动管理**：Windows 可使用随包附带的 Cua Driver 0.89.0 或通过 `--driver-path` 指定已有驱动。macOS 优先复用官方签名的同版本 `/Applications/CuaDriver.app`。Apple Silicon 缺失时首次 GUI 工具请求可自动下载、校验 SHA-256 和官方签名后安装，需要目录写权限。已有不兼容应用会保留。录屏和辅助功能由用户授权给 CuaDriver.app。

## Capabilities

### New Capabilities

- `peer-computer-use`: 被控端显式授权、能力声明、工具发现与调用转发、截图文件传递、策略与遥测边界、错误与并发限制。

### Modified Capabilities

无。

## Impact

- `packages/shared-contracts`：`computerUse` 能力位、请求/响应与错误契约。
- `packages/web-server`：`/api/peer/v1/computer` 端点、Driver 进程管理、控制端回环桥接路由、被控端开关持久化。
- `packages/host-runtime`：`codexhost computer` CLI 组、控制路由、外部 MCP 工具与 Agent Skill 说明。
- `docs/product/multi-remote-peers.md`、`docs/architecture/external-clients.md`、`docs/index.md`。
- Rust 层由 `crates/launcher` 提供内部命令入口，`crates/platform` 实现 Windows 私有 ACL、备份替换与恢复，以及跨平台排他移动。
