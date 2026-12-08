# Spec Delta

## Purpose

定义如何在远端 Peer 上不选文件夹、直接新建一个「无项目」对话：契约、能力门控、分配与回退行为。

## ADDED Requirements

### Requirement: Peer 无项目工作区创建
Web SHALL 在已连接且声明 `projectlessWorkspaces` 能力的 Peer 上提供「不带文件夹开始」的对话创建入口；未声明该能力的 Peer SHALL 不展示该入口，用户仍按现有方式选择文件夹。无项目创建 SHALL 由 Peer 在本机分配一个临时工作目录（复用本机 projectless 分配逻辑），不要求调用方提供路径。可选的对话标题或首条提示 SHALL 用于命名该工作目录与显示标题。

#### Scenario: 已连接且支持无项目的 Peer
- **WHEN** 用户在一个已连接、声明 `projectlessWorkspaces` 的 Peer 上打开「Create workspace」弹窗并选择「不带文件夹开始」
- **THEN** 无需选择文件夹即可提交，Peer 返回新建工作区并开始对话
- **AND** Peer 在本地分配了工作目录，调用方不接触该路径

#### Scenario: 未声明能力的 Peer 或旧版 Peer
- **WHEN** Peer 未声明 `projectlessWorkspaces`
- **THEN** 弹窗不展示「不带文件夹开始」入口，仍要求选择文件夹

#### Scenario: Peer 离线
- **WHEN** 选中 Peer 离线时
- **THEN** 与现有文件夹创建一致，不提供提交入口并提示离线

### Requirement: 无项目创建的回退与错误
Peer 分配临时工作目录失败时，创建 SHALL 失败并向用户返回可理解的错误文案，MUST NOT 部分创建。分配后目录 MUST NOT 因创建失败被删除（目录可能已被原生会话引用）。无项目请求 SHALL 与路径请求互斥：既带路径又带 `projectless` 的请求 MUST 被拒绝。

#### Scenario: 分配失败
- **WHEN** Peer 无法分配无项目工作目录（如磁盘或权限错误）
- **THEN** 创建失败，弹窗显示错误文案，不产生可见的空工作区

#### Scenario: 路径与无项目冲突
- **WHEN** 请求同时携带 `path` 与 `projectless`
- **THEN** 请求以参数错误被拒绝
