# Tasks

行为验收见 [web-remote-peers](specs/web-remote-peers/spec.md)。

## 1. 契约与能力

- [x] 1.1 `shared-contracts`：`remotePeerCreateWorkspaceParamsSchema` 支持 `projectless` + 可选 `prompt`/`title`，`path` 变为可选，并校验「路径与无项目互斥」。验证：schema 单元测试覆盖三种合法请求与冲突请求。
- [x] 1.2 `shared-contracts`：`remotePeerCapabilitiesSchema` 增加 `projectlessWorkspaces`；`remotePeerSummarySchema` 增加 `supportsProjectlessWorkspaces`。验证：类型与 schema 校验通过。

## 2. Peer 端点与透传

- [x] 2.1 `peer-manifest.ts`：manifest 声明 `projectlessWorkspaces: 1`；`workspaces` POST 在 `projectless` 时调用 `allocateProjectlessWorkspace` 并以分配目录创建工作区。验证：端点单测覆盖无项目分配与分配失败。
- [x] 2.2 `peer-host-client.ts`：`createWorkspace` 透传 `projectless`/`prompt`；摘要投影 `supportsProjectlessWorkspaces`。验证：host-client 单测或摘要解析测试。

## 3. Web 弹窗

- [x] 3.1 `RemoteWorkspaceDialog`：已连接且支持无项目的 Peer 提供「不带文件夹开始」，提交时走无项目创建；`create-workspace-model` 与文案随改。验证：聚焦的 model/dialog 测试覆盖门控与提交分支。

## 4. 构建

- [x] 4.1 运行受影响包的聚焦 vitest 与 `npx tsc -b`。验证：相关测试通过、类型无错。
