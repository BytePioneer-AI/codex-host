# Proposal

## Why

Agent 已能通过 Peer 委派在另一台已配对电脑上读写文件、运行终端和启动 Harness，但无法查看或操作那台电脑的桌面应用（#3005）。为此在每台机器上额外安装并登录一个 Agent 成本高，且多份会话难以协作。让当前 Thread 的 Agent 直接调用被控电脑上的电脑控制能力，即可在一个会话里完成跨机器的桌面操作。

## What Changes

- 被控电脑（Peer）可由本机所有者显式开启「允许已配对电脑控制本机桌面」，默认关闭；开启后 Peer 清单声明 `computerUse` 能力。
- 被控电脑在收到授权请求时启动 MIT 许可的 Cua Driver（`cua-driver`）作为外部电脑控制进程，经新的专用 Peer 端点转发其原生工具列表与工具调用；CodexHost 不自行实现截图、键鼠或无障碍接口，也不改写 Cua Driver 的工具语义。
- 控制端 Agent 通过 `codexhost computer tools|call --host remote-peer:<id>` 与外部 MCP 的同名工具使用该能力；截图以文件形式落在控制端本地，响应只返回文件路径与元数据。
- 输入框「+」/ `@` 菜单的「远程主机 › <主机>」下新增「控制 <主机> 的电脑」（仅当该主机允许被控制且会话在本机时出现）。选中后插入 `subagent://codexhost-computer/<hostId>` 标签；发送时 Host 把它替换为 `[codexhost computer use]` 说明，让当前 Agent 自己调用 `codexhost computer`，不委派给对端 Agent；历史消息中该说明会被识别并还原为标签。
- 被控电脑始终以内置策略文件限制可用工具（默认拒绝结束进程、读剪贴板、下载与上传文件等高风险操作），禁用 Cua Driver 遥测，并保持其可见的 Agent 光标。

## Decisions

- **外部进程而非嵌入 SDK**：Cua Driver SDK 未发布到 crates.io（`publish = false`），依赖 UniFFI 与各平台原生包；macOS 的辅助功能与录屏授权应归属已签名的 Driver 本身。外部进程与现有原生助手、固定校验下载的做法一致，可独立升级与回退。
- **转发原生工具面**：按仓库「保留 Harness/工具真实能力与语义」原则，透传 Cua Driver 的 MCP `tools/list` 与 `tools/call`，不定义一套等价的 `click/type` 契约。
- **复用 Peer 信任与单跳约束**：沿用已配对 Peer 的访问令牌与 `hopCount = 1`；新增专用端点、能力位与被控端持久化开关，并在通用 `/api/ch/v1/rpc` 上屏蔽对应内部方法。
- **首版定位已安装的 Driver**：从用户配置路径或已知安装位置查找 `cua-driver`，未找到时返回明确错误；随发行包分发与签名校验作为后续变更。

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
- 既有 Harness、委派、官方 Codex 流量与桌面截图功能不变；不新增 Rust 代码与常驻服务。
