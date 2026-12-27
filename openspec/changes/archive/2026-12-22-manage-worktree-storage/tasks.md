# Tasks

## 1. 公共契约与 RPC 方法定义 (`packages/shared-contracts`)

- [x] 1.1 新增 Worktree 存储设置、Worktree 列表/清理、Host 数据与缓存摘要/清理、受控目录打开的 Zod schema 与方法名常量，导出并加入 `CLIENT_HOST_METHODS` 白名单。验证：`npx tsc -b packages/shared-contracts` 与新增 schema 聚焦单测通过。

## 2. 独立 Worktree 默认路径与持久化设置 (`packages/host-runtime`)

- [x] 2.1 更新 `delegation-worktree-paths.ts`：默认同盘根目录改为 `${dataDir}-worktrees`（默认 `~/.codexhost-worktrees`）、跨盘改为 `<volumeRoot>/.codexhost-worktrees`，读取 `<dataDir>/worktree-storage-v1.json` 持久化自定义目录（优先级：`CODEXHOST_WORKTREES_DIR` > 持久化设置 > 默认规则），保留旧 `<dataDir>/worktrees` 与 `<volumeRoot>/.codexhost/worktrees` 的防嵌套与防自动初始化保护。验证：更新并运行 `packages/host-runtime/test/delegation-worktree*.test.ts` 与 `group-room-host.test.ts` 受影响用例。

## 3. 存储扫描、安全清理、目录打开与后台 GC (`packages/host-runtime`, `packages/web-server`)

- [x] 3.1 新增 `packages/host-runtime/src/worktree-storage.ts`：实现自定义目录校验与持久化、跨盘与旧目录托管 worktree 扫描（支持两阶段 `includeSizes`）、安全状态判定（`active`/`dirty`/`clean-merged`/`clean`、`isLegacyLocation`、`isRecent`）、安全清理（批量跳过 `active`/`dirty`/近 24h，单条 `dirty` 需 `forceDirty`，保留本地 Git 分支，处理 `ENOTEMPTY` 重试与 `git worktree prune`）、数据目录与安全缓存统计/清理，以及严格白名单本地目录打开。验证：新增 `packages/host-runtime/test/worktree-storage.test.ts` 覆盖正常、越界路径、`dirty`/活跃保护、保留本地分支与旧目录清理场景。
- [x] 3.2 在 `app-server-host.ts`、`shared-thread-bridge.ts` 与 `desktop-control-requests.ts` 接入上述 RPC 路由。验证：`npx tsc -b packages/host-runtime` 与通道转发聚焦测试通过。
- [x] 3.3 实现 `packages/web-server/src/packaged-host.ts` 的 `host-builds` 自动 GC（保留当前运行及最近 3 份）与 `packages/host-runtime/src/usage-statistics.ts` 的旧版缓存清理。验证：运行 `packages/web-server/test/packaged-host.test.ts`（或新增聚焦用例）与 `packages/host-runtime/test/usage-statistics*.test.ts` 通过。

## 4. 「资源管理」UI 集成 (`packages/renderer-extension`)

- [x] 4.1 在 `renderer-model-client.ts` 接入新存储/Worktrees RPC；新增 `settings/storage-worktrees-controls.ts` 及中英文文案，挂载到「资源管理」区块（同步覆盖 Web/Tauri `resourcesPage` 与 Codex Desktop `appearance-page.ts`）：3 行紧凑控件（目录与打开文件夹/更改/恢复默认、托管 Worktrees 概览/管理弹窗/一键清理、CodexHost 自身数据与缓存清理），远程 Web 访问自动将打开文件夹降级为复制路径。验证：`npx tsc -b packages/renderer-extension`、渲染器设置聚焦测试，以及通过 `codexhost-isolated-testing` 检查桌面与 390px 手机宽度亮暗色截图。

## 5. 文档同步与最终校验

- [x] 5.1 更新 `docs/architecture/delegation-worktrees.md` 与 `docs/operations/environment-variables.md` 描述新默认路径、设置优先级与资源管理清理行为（主会话集成时亲自审核/补充）。验证：`openspec validate manage-worktree-storage` 通过。
