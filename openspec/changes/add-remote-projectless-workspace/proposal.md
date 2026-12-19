# Proposal

## Why

在远端 Peer 上新建对话，现在必须先选一个文件夹作为工作区（Workspace）。用户只想在某台远端设备上聊一件事、临时跑个任务，也得先建或选一个项目目录。本机 Web 已经支持「无项目」对话：发送前只是草稿，首次发送时由 Host 的 `thread/start` 携带 `projectlessWorkspace` 分配目录，不把目录注册成项目。Peer 还没有同等入口。

## What Changes

- Hub 允许在 Peer 的未归类工作区（`remoteWorkspaceId(hostId, null)`）上打开远端草稿。草稿不带 `cwd`，首次发送时 `startSelected` 携带 `projectlessWorkspace: { prompt }`，由 Peer Host 的 `thread/start` 分配目录。
- 新增 Peer 能力 `projectlessWorkspaces`，Peer 摘要投影为 `supportsProjectlessWorkspaces`，用于门控。
- Web 的「创建工作区」弹窗对已连接且声明该能力的 Peer 提供「不选文件夹直接开始」：直接打开该 Peer 的无项目草稿，不创建工作区。

## Decisions

- **沿用本机草稿与首次发送路径，不注册项目。** 不调用 `/api/peer/v1/workspaces`、`workspace/create` 或原生 `project/create`。点了不发消息时远端不留任何目录或项目；发出首条消息后，目录由 Peer Host 按本机规则分配，会话归入该 Peer 的「未归类 / 最近」。
- **目录分配只在 Peer Host 内发生。** `web-server` 不引入 `@codexhost/host-runtime`，不自己分配目录，也不在 Hub 记录远端项目归属。
- **用能力门控，不做版本推断。** 旧版 Peer 不声明 `projectlessWorkspaces` 时不显示入口；直接请求以 `remote/unsupported` 拒绝，不回退到猜测目录。
- **只支持 Peer。** Codex Desktop 远程连接仍只能在已登记项目中新建。

## Capabilities

### New Capabilities

- `projectlessWorkspaces`：Peer Host 的 `thread/start` 接受 `projectlessWorkspace`，远端草稿可以不选项目直接开始。

## Impact

`shared-contracts`（`startSelected` / `inspectHarness` 的 `cwd` 改为可选，新增 `projectlessWorkspace`、能力与摘要标志）、`web-server`（远端草稿目标解析、首次发送参数、Peer 客户端透传与能力校验）、`desktop-control`（拒绝无项目的 Desktop 远程创建）、`web-ui`（弹窗入口与文案）。
