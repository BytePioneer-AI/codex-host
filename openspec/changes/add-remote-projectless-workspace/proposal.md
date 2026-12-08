# Proposal

## Why

在远端 Peer 上新建对话，现在必须先选一个文件夹作为工作区（Workspace）。用户只是想在某台远端设备上聊一件事、临时跑一个任务时，被迫先建或选一个项目目录，还可能因此在 Peer 上留下一个空目录。本机 Codex Desktop 已经支持「无项目」对话，但 Peer 没有同等能力。

## What Changes

- 为远端 Peer 的 Workspace 创建增加**无项目**模式：不选文件夹，由 Peer 在本机分配一个临时工作目录（复用现有 projectless 分配逻辑），并像本机一样直接开始对话。
- 契约扩展 `remote-peers/createWorkspace` 接受 `projectless`（可选 `prompt` 与 `title`），并新增 Peer 能力 `projectlessWorkspaces` 用于门控；Peer 摘要新增 `supportsProjectlessWorkspaces` 标志。
- Web 的「Create workspace」弹窗在已连接且声明该能力的 Peer 上提供「不带文件夹开始」入口。

## Decisions

- **复用现有 `allocateProjectlessWorkspace`。** 无项目对话仍有一个隐式工作目录（与本机 Codex Desktop 一致），不新增目录格式或持久化格式。
- **用能力门控，不做版本推断。** 旧版 Peer 不声明 `projectlessWorkspaces`，Web 就不展示入口，避免对旧 Peer 发出不支持的请求。
- **只改 Web 的 Create workspace 弹窗。** 侧栏「New session」导航与 Codex Desktop 原生 shell 的 projectless 流程不在本提案内。

## Capabilities

### New Capabilities

- `projectlessWorkspaces`：Peer 支持不选文件夹创建对话。

## Impact

`shared-contracts`（参数 schema、能力、摘要标志）、`web-server`（Peer 端点分配、host-client 透传与摘要）、`web-ui`（Create workspace 弹窗与文案）。复用 `host-runtime` 的 `allocateProjectlessWorkspace`，不新增依赖。
