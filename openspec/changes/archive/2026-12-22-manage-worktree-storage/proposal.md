# Proposal

## Why

托管 Git worktree 默认存放在 `<codexhost-data-dir>/worktrees`（即 `~/.codexhost/worktrees`），且创建后没有回收与管理入口；随着日常委派与群聊使用，每个 worktree 中的 `node_modules` 与构建产物会把 `~/.codexhost` 撑大到数百 GB，让用户误以为 CodexHost 自身占用海量磁盘，也在备份或重置 `~/.codexhost` 时带来误删未提交代码的风险。同时，`host-builds` 快照与旧版 `usage-statistics` 缓存也会无限累积。

## What Changes

- **独立默认 Worktree 目录**：新建托管 worktree 默认改放到同级独立目录 `~/.codexhost-worktrees/<repo>-<hash>/<branch>`（跨盘自动分流至 `<卷根>/.codexhost-worktrees/...`，不可写时退回 `<仓库父目录>/.codexhost-worktrees/...`，不再默认进入 `~/.codexhost/`）；支持通过持久化设置自定义统一根目录（优先级：`CODEXHOST_WORKTREES_DIR` > 持久化设置 > 默认同盘/跨盘规则）。
- **向后兼容扫描与防嵌套**：保留历史 `~/.codexhost/worktrees` 与 `<卷根>/.codexhost/worktrees` 的防嵌套/防自动初始化保护，不强制搬迁已有目录，并将其一并纳入扫描与清理视图。
- **「资源管理」集成存储与 Worktrees 管理**：在现有「资源管理」设置区块（Web/Tauri 的「资源管理」页与 Codex Desktop 常规页的「资源管理」区块，不新增一级侧边栏页面）新增 3 行紧凑管理区：
  - Worktree 目录展示、修改、恢复默认与「打开文件夹」；
  - 托管 Worktrees 概览、跨盘扫描的「管理…」明细弹窗（按仓库分组、单条打开与删除）以及「一键清理」；
  - CodexHost 自身数据目录占用（不含 worktree）、「打开文件夹」与安全「清理缓存」。
- **后台防膨胀**：`host-builds` 发布新快照后自动 GC 非运行中且超出最近 3 份的旧快照；`usage-statistics` 在当前版本就绪后自动清理更早版本缓存。

## Decisions

- **放在现有「资源管理」而非新建一级设置页**：存储与 Worktree 清理属于低频运维操作，与现有「空闲会话内存释放」同属本地资源管理；收进 3 行紧凑区 + 按需展开弹窗，避免膨胀侧边栏和拖慢设置页打开速度。
- **独立目录 + 不自动搬迁老目录**：搬迁已有 worktree 会破坏运行中进程和既有 Thread 的 `cwd`；新目录仅作用于新建 worktree，旧目录通过统一扫描与一键清理平滑消化。
- **一键清理绝不删本地分支、绝不碰活跃/未提交目录**：仅移除干净且无活跃会话/进程占用的 worktree 工作目录（默认跳过近 24 小时新建项），`dirty` 目录只能单条强确认删除，杜绝误丢代码。
- **远程 Web 访问降级「打开文件夹」**：OS 文件夹打开仅在本地客户端有效，远程/移动端浏览器访问时降级为复制路径，避免在远端宿主机误弹窗口。

## Capabilities

### New Capabilities
- `managed-worktree-storage`: 独立托管 Git worktree 根目录配置、跨盘/历史受管池扫描与安全清理、资源管理 UI 交互、安全本地目录打开，以及 Host 内部快照与旧缓存自动回收。

### Modified Capabilities
<!-- None: existing delegation and group-chat specs delegate path resolution to the managed worktree flow without pinning `~/.codexhost/worktrees`. -->

## Impact

- `packages/shared-contracts`: 新增 Worktree 存储设置、列表/清理/缓存/打开目录的 RPC 方法名与 Zod schema，并加入 `CLIENT_HOST_METHODS` 白名单。
- `packages/host-runtime`: 更新 `delegation-worktree-paths.ts` 默认路径与持久化设置读取；新增存储管理模块、RPC 处理（`desktop-control-requests.ts`、`app-server-host.ts`、`shared-thread-bridge.ts`）；更新 `usage-statistics.ts` 旧版缓存清理。
- `packages/web-server`: 更新 `packaged-host.ts` 的 `host-builds` 自动 GC。
- `packages/renderer-extension`: 在 `renderer-model-client.ts` 接入新 RPC，并在「资源管理」区块（`appearance-page.ts` / `web-settings-entry.ts` / `idle-release-controls.ts`）挂载存储与 Worktrees 控件及中英文文案。
- `docs/`: 更新 `docs/architecture/delegation-worktrees.md` 与 `docs/operations/environment-variables.md`。
