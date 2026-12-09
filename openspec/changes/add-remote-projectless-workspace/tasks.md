# Tasks

行为验收见 [web-remote-peers](specs/web-remote-peers/spec.md)。

## 1. 契约与能力

- [x] 1.1 `shared-contracts`：`remotePeerCapabilitiesSchema` 增加 `projectlessWorkspaces`，`remotePeerSummarySchema` 增加 `supportsProjectlessWorkspaces`。
- [x] 1.2 `shared-contracts`：`startSelected` 的 `cwd` 改为可选并新增 `projectlessWorkspace: { prompt }`；`inspectHarness` 的 `cwd` 改为可选；schema 要求 `cwd` 与 `projectlessWorkspace` 恰好其一。

## 2. Hub 远端草稿

- [x] 2.1 `remote-sessions.ts`：`remoteWorkspaceId(hostId, null)` 在 Peer 声明能力时解析为无项目目标；未声明时以 `remote/unsupported` 拒绝；首次发送后把会话记为显式无项目，分组时跳过按路径推断；Host 确认分配失败（未创建 Thread）时释放提交栅栏。验证：`remote-workspaces.test.ts` 覆盖旧版拒绝、分配失败后同一提交重试、首次发送参数、分配目录位于已登记项目下仍归入未归类、契约拒绝两者并存。
- [x] 2.2 `remote-project-draft.ts`：无项目草稿的首次发送携带首条消息作为 `projectlessWorkspace.prompt`，目录加载不带 `cwd`。
- [x] 2.3 `peer-host-client.ts`：`thread/start` 透传 `cwd` 或 `projectlessWorkspace`，二者必须恰好其一，Peer 未声明能力时拒绝；Host 返回目录分配失败时标记 `threadNotCreated`；摘要投影 `supportsProjectlessWorkspaces`。
- [x] 2.4 `desktop-control`：Desktop 远程连接收到无项目创建时拒绝。

## 3. Web 弹窗

- [x] 3.1 `RemoteWorkspaceDialog`：已连接且支持该能力的 Peer 提供「不选文件夹直接开始」，选中后隐藏名称输入，提交时打开该 Peer 的无项目草稿；入口补齐 `:focus-visible` 焦点环与 `pointer: coarse` 下 44px 触控热区。验证：人工检查能力门控、无路径提交与提交后进入新草稿（不写页面组件测试）。

## 4. 构建

- [x] 4.1 `npx tsc -b packages/shared-contracts packages/desktop-control packages/web-server` 与 `remote-workspaces` / `remote-sessions` / `peer-host-manager` 聚焦测试通过。
