# Design

## Context

当前 `packages/host-runtime/src/delegation-worktree-paths.ts` 将同盘默认受管根目录硬编码为 `<codexhost-data-dir>/worktrees`（即 `~/.codexhost/worktrees`），且 CLI（`delegation-cli.ts`）与 Host Runtime（委派控制服务、群聊、远端 Peer 委派）共用同一路径解析函数。全仓库没有托管 worktree 清理逻辑，也没有 `host-builds` 垃圾回收。

前端设置页方面，Web/Tauri（`packages/renderer-extension/src/web-settings-entry.ts`）已有独立的「资源管理」页，Codex Desktop（`packages/renderer-extension/src/settings/appearance-page.ts`）在常规设置页已有「资源管理」区块，两者均挂载 `idle-release-controls.ts` 并通过 `renderer-model-client.ts` 与 Host 通信。

## Decisions

### 1. 持久化设置格式与共享读取
- 在 `<codexhost-data-dir>/worktree-storage-v1.json` 持久化工作区根目录偏好：
  ```json
  { "version": 1, "worktreesDir": "/custom/abs/path" }
  ```
  `worktreesDir` 省略或为 `null` 表示使用默认规则。
- **为什么不放进 `harness-preferences-v1.json`**：`delegation-cli.ts` 在本地直接调用 `delegationWorktreeTarget()` 创建 worktree，不依赖完整的 Harness 偏好同步模型；独立小 JSON 文件零耦合、可原子读写，且 CLI 与 Host 可直接复用同一读取函数。
- **路径校验**：仅接受绝对路径；拒绝系统根、用户 `$HOME`、临时目录、`<codexhost-data-dir>` 及其子目录（防止再把 worktree 塞回 `~/.codexhost`）、已有 Git 仓库内部及不可写路径。

### 2. 默认目录变更与跨盘命名统一
- 默认同盘根目录：`path.join(os.homedir(), ".codexhost-worktrees")`（当测试显式通过 `CODEXHOST_DATA_DIR` 隔离环境且未指定 `HOME` 隔离时，注意保持测试可隔离：若 `CODEXHOST_DATA_DIR` 被显式覆盖且不等于默认 `~/.codexhost`，默认托管根目录派生为 `path.join(path.dirname(dataDir), ".codexhost-worktrees")`——但避免写到不可写父目录或共享 `/tmp` 冲突，改为 `path.join(dataDir, "..", ".codexhost-worktrees")` 仅当 `dataDir` 是默认 `~/.codexhost` 时用 `~/.codexhost-worktrees`，否则对自定义 `CODEXHOST_DATA_DIR` 使用 `${dataDir}-worktrees` 同级目录！这样测试传入 `/tmp/test-xxx/data` 时，worktree 落在 `/tmp/test-xxx/data-worktrees`，既严格在测试临时目录内隔离、互不串扰，又在默认 `~/.codexhost` 时恰好是 `~/.codexhost-worktrees`！）。
  - 验证：`path.dirname("~/.codexhost") + "/.codexhost-worktrees"` vs `${dataDir}-worktrees`：对 `~/.codexhost` 两者都是 `~/.codexhost-worktrees`；对 `/tmp/suite-1/codexhost-data` 后者是 `/tmp/suite-1/codexhost-data-worktrees`（完美隔离，绝不冲突！）。
- 跨盘目录名统一为 `<volumeRoot>/.codexhost-worktrees`（Windows 上新创建时沿用现有隐藏属性设置）；旧 `<codexhost-data-dir>/worktrees` 与 `<volumeRoot>/.codexhost/worktrees` 保留在 `isWorktreeContainerDirectory` 与 `isProtectedAutoInitDirectory` 防护名单中。

### 3. Host RPC 契约（`packages/shared-contracts`）
新增方法并加入 `CLIENT_HOST_METHODS`（同时在 `app-server-host.ts`、`shared-thread-bridge.ts`、`desktop-control-requests.ts`、`renderer-model-client.ts` 接入）：
- `codexhost/storage/worktrees/settings/get` / `set`：读取/保存自定义 `worktreesDir`（返回生效路径、是否被 `CODEXHOST_WORKTREES_DIR` 覆盖、默认路径）。
- `codexhost/storage/worktrees/list`：支持 `includeSizes?: boolean`（两阶段加载：默认 `false` 秒出状态与分组，`true` 返回或流式分批回填体积）。扫描范围覆盖：生效根目录、自定义根目录、历史 `<dataDir>/worktrees`、以及从已登记项目/映射记录中提取的跨盘 `<volumeRoot>/.codexhost-worktrees` 与旧 `<volumeRoot>/.codexhost/worktrees`、`<repoParent>/.codexhost-worktrees`。
- `codexhost/storage/worktrees/clean`：支持批量安全清理（`mode: "safe"`, `includeRecent?: boolean`）或单条清理（`paths: string[]`, `forceDirty?: boolean`）。
- `codexhost/storage/summary` & `codexhost/storage/cache/clean`：统计 `<codexhost-data-dir>` 自身大小（排除遗留 `worktrees/`）及可安全清理缓存项（非活跃 `host-builds`、旧版 `usage-statistics/v<N>`、`recovery`、`backups`、`legacy-web`、`migration-backups`），并执行清理。
- `codexhost/storage/open-folder`：按严格白名单校验目标路径后复用 `group-local-files.ts` 的非 shell OS 打开逻辑打开目录。

### 4. 安全清理与防竞态策略
- **活跃判定**：综合两路信号——(a) Host 内存中有运行中 Turn 或已加载会话的 `cwd` 命中该 worktree；(b) 本机进程列表/活跃工作目录校验（或无法枚举进程时至少守住 Host 活跃会话，绝不跳过检查）。
- **清理执行顺序**：校验白名单 & 状态 → 对已确认可删目录先并发删除 `.gitignore` 构建重目录（`node_modules`、`target`）和 `.DS_Store` → 串行执行 `git -C <mainRepo> worktree remove [--force 仅限单条 forceDirty] <path>` → 若遇到 macOS `ENOTEMPTY` 竞态则短延时重试一次 → 对涉及的主仓库执行 `git worktree prune`。全程不执行 `git branch -d/-D`。

### 5. `host-builds` 与 `usage-statistics` 自动 GC
- `packages/web-server/src/packaged-host.ts`：`snapshotPackagedHost` 原子 rename 成功后，扫描 `host-builds/` 中除当前目标、`.preparing-*` 临时目录以及当前进程路径引用之外的目录，按 `mtime` 降序保留最近 3 份，异步尽力删除其余旧目录（删除失败不阻断启动）。
- `packages/host-runtime/src/usage-statistics.ts`：保持当前 `USAGE_CACHE_VERSION` 目录，成功初始化当前版本后将清理阈值从 `< USAGE_CACHE_VERSION - 1` 收紧为 `< USAGE_CACHE_VERSION`，及时回收旧版百兆缓存。

### 6. UI 集成（「资源管理」三端复用）
- 新增 `packages/renderer-extension/src/settings/storage-worktrees-controls.ts`，挂载在 `idle-release-controls.ts` 下方（同时覆盖 Web/Tauri 的 `resourcesPage` 和 Codex Desktop 的 `appearance-page.ts`）。
- 仅在「资源管理」视图展示 3 行紧凑控件；点击「管理…」打开轻量 Modal 显示按仓库分组列表并触发体积估算。
- 本地打开能力判定：基于页面 `window.location.hostname` 是否为 loopback（`127.0.0.1`/`localhost`/`[::1]`）或 Codex Desktop / Tauri 宿主环境；远程局域网/中继访问 Web 时将「打开文件夹」替换为「复制路径」。

## Risks / Trade-offs

- **[测试对默认 worktree 路径的既有断言] →** `delegation-worktree-paths.ts` 与 `group-room-host.test.ts` 中存在断言默认路径为 `<dataDir>/worktrees` 的测试；更新默认路径为 `${dataDir}-worktrees` 后需同步更新这些路径断言，同时保留对旧 `<dataDir>/worktrees` 的保护和兼容测试。
- **[超大 `node_modules` 体积计算耗时] →** 两阶段加载 + 后台有界并发 + 可取消 `AbortSignal`，设置页首次渲染绝不等待 `du`/递归 stat 完成。
- **[macOS Finder/Spotlight 在删除过程中写 `.DS_Store` 触发 `ENOTEMPTY`] →** 删除前清 `.DS_Store`，`rm`/`worktree remove` 遇 `ENOTEMPTY` 时重试一次，并在返回结果中明确汇报成功数、跳过数与失败明细。
- **[远程 Web 打开文件夹引发宿主机弹窗或越权] →** 服务端严格白名单校验 + 前端按访问来源降级为复制路径。

## Migration

- 升级后无需任何手动迁移步骤：既有 `~/.codexhost/worktrees` 与 `<volumeRoot>/.codexhost/worktrees` 保持原位可用，新建 worktree 自动落入 `~/.codexhost-worktrees` / `<volumeRoot>/.codexhost-worktrees`。
- 用户打开「设置 → 资源管理」即可看到带「旧目录」标记的历史 worktree，点「一键清理」即可平滑回收旧目录；旧目录清空后可自动移除空的 `worktrees` 容器目录。
