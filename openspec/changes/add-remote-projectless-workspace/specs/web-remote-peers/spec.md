# Spec Delta

## Purpose

定义如何在远端 Peer 上不选文件夹、直接开始一个「无项目」对话：入口门控、首次发送参数、目录分配归属与回退行为。

## ADDED Requirements

### Requirement: Peer 无项目对话
Web SHALL 在已连接且声明 `projectlessWorkspaces` 能力的 Peer 上提供「不选文件夹直接开始」入口；未声明该能力的 Peer SHALL 不展示该入口。选择该入口 SHALL 打开该 Peer 未归类工作区的内存草稿，MUST NOT 创建或注册任何工作区、项目或目录。首次发送 SHALL 通过 Peer Host 的 `thread/start` 携带 `projectlessWorkspace`（含首条消息作为命名提示）且不带 `cwd`，由 Peer Host 分配目录并 MUST NOT 将其注册为项目。Hub SHALL 把该会话记为「显式无项目」，MUST NOT 按 `cwd` 把它推断进路径包含该目录的已登记项目；会话 SHALL 出现在该 Peer 的「未归类」与「最近」中。

#### Scenario: 已连接且支持无项目的 Peer
- **WHEN** 用户在一个已连接、声明 `projectlessWorkspaces` 的 Peer 上选择「不选文件夹直接开始」
- **THEN** 弹窗关闭并打开该 Peer 的空白草稿，远端没有新增工作区、项目或目录

#### Scenario: 首次发送
- **WHEN** 用户在该草稿中发送第一条消息
- **THEN** Hub 以 `startSelected` 携带 `projectlessWorkspace: { prompt }` 且不带 `cwd` 发往 Peer
- **AND** Peer Host 按本机无项目规则分配目录，会话归入该 Peer 的「未归类 / 最近」

#### Scenario: 分配目录位于已登记项目之下
- **WHEN** Peer 已登记 `~/Documents` 为项目，无项目会话被分配到 `~/Documents/Codex/<日期>/<名称>`
- **THEN** 会话仍归入「未归类」，不归入该项目

#### Scenario: 未声明能力的 Peer 或旧版 Peer
- **WHEN** Peer 未声明 `projectlessWorkspaces`
- **THEN** 弹窗不展示该入口；直接在未归类工作区新建草稿的请求以 `remote/unsupported` 被拒绝

#### Scenario: Peer 离线
- **WHEN** 选中 Peer 离线
- **THEN** 与现有文件夹创建一致，不提供提交入口并提示离线

### Requirement: 无项目首次发送的失败处理
Peer Host 分配目录失败时，首次发送 SHALL 失败并向用户返回错误，草稿保留。Host 已确认未创建 Thread，因此 Hub SHALL 释放草稿的提交栅栏，允许重试同一条消息；创建结果未知时 SHALL 保留栅栏。已分配的目录 MUST NOT 被自动删除（它可能已被原生会话引用）。`startSelected` 请求 SHALL 恰好携带 `cwd` 或 `projectlessWorkspace` 之一，两者都有或都没有时 MUST 被拒绝。

#### Scenario: 参数冲突
- **WHEN** `startSelected` 同时携带 `cwd` 与 `projectlessWorkspace`，或两者都没有
- **THEN** 请求以 `remote/invalid-request` 被拒绝，不发往 Peer（共享契约校验，Desktop 路径同样适用）

#### Scenario: 分配失败后重试
- **WHEN** Peer Host 因目录分配失败拒绝首次发送，用户修复后重发同一条消息
- **THEN** Hub 重新发起 `startSelected`，而不是重放旧错误或返回 `session/busy`
