# 委派的独立 Git worktree


原生 Codex 与外部 Harness 子会话默认跟随父会话的原生项目归属（含指定其他目录或创建独立 worktree 时），除非目标工作目录恰好是另一个已登记原生项目的精确根目录——此时保留目标目录自身的项目归属。若父会话尚未持久化 `projectId`，在子会话所属 Host 可用原生项目目录（`project/list`）时，会按 Desktop 已迁移的项目分配或唯一精确根目录匹配解析父项目；原生目录可用时会忽略已删除的项目 ID，目录读取失败时省略 `projectId`，显式标记为无项目（`projectless`）的父会话以及 `peer:` / `client:` 合成来源不会传递项目 ID。

`delegate start --worktree <branch>` 在 CLI 所在机器创建分支和 Git worktree，将新路径作为该次委派的 `cwd`。HTTP `POST /v1/delegate/start` 和 MCP `delegate_start` 使用 `worktree`、可选 `base` 在接收请求的 Host 上创建。CLI 和 Host 共用 `delegation-worktree.ts` 的创建与失败处理逻辑。这不是 Harness 原生隔离选项，也不改变未指定 worktree 的委派行为。

```sh
codexhost delegate start --harness pi --task "检查协议边界" \
  --cwd /projects/app --worktree review/protocol --base HEAD
```

## 路径与基线

- CLI 源 checkout 使用 `--cwd`；相对路径按 CLI 进程当前目录解析。省略时使用 CLI 当前目录，不读取父 Thread 或 Runtime 的 cwd。CLI 在调用共用实现前解析为绝对路径。
- HTTP / MCP 使用请求中的 `cwd` 作为源 checkout；使用 `worktree` 时必须显式传绝对路径，即使有父 Thread 也不继承目录。Host 拒绝相对路径或缺失 cwd，不按自身当前目录推断。
- `--base <ref>` 仅与 `--worktree` 一起使用，默认是源 checkout 的当前 `HEAD`，包括 detached HEAD。先解析为提交 SHA，再从该提交创建分支；不会复制源目录的未提交修改，也不会推断远端默认分支或 fetch。
- 位置按以下优先级落入受管目录 `<root>/<安全仓库名>-<12位路径哈希>/<安全分支名>`，与 `<codexhost-data-dir>` 分离，不再在主仓库父目录下创建可见的 `<仓库名>.worktrees/`：
  1. **显式环境变量优先**：若设置了环境变量 `CODEXHOST_WORKTREES_DIR`，统一使用该目录作为 `<root>`（不做跨盘分流或自动降级）。
  2. **用户自定义目录**：在「设置 → 资源管理」保存（持久化于 `<codexhost-data-dir>/worktree-storage-v1.json`）的绝对路径，统一作为 `<root>`，仅作用于新建 worktree，不搬迁既有目录。
  3. **同盘/同卷默认**：当主仓库与 `${codexhost-data-dir}-worktrees`（默认 `~/.codexhost-worktrees`）位于同一块盘/挂载卷时，使用 `${codexhost-data-dir}-worktrees`。
  4. **跨盘/跨卷自动分流**：当主仓库位于另一块盘或挂载卷（如 Windows `D:\...` / `E:\...`、macOS `/Volumes/...` 或独立挂载的 Linux 数据盘）时，优先落在同盘单个隐藏受管池 `<卷根>/.codexhost-worktrees`（Windows 上新创建时自动设置隐藏属性），既避免跨盘占满系统盘、又保留同盘速度；若卷根不可写（或位于仓库内部/共享临时目录），自动退回到 `<主仓库父目录>/.codexhost-worktrees`（Windows 上同样设置隐藏属性）；两者均不可写时最终兜底回 `${codexhost-data-dir}-worktrees`。
  仓库路径哈希基于规范化主仓库路径的 SHA-256 前 12 位十六进制字符，确保不同父目录下的同名仓库互不冲突；分支名中的非 ASCII 字母、数字、`.`、`_`、`-` 字符替换成 `-`，Git 分支名本身保持原样。例如 `~/.codexhost-worktrees/app-a1b2c3d4e5f6/review-protocol` 或 `D:\.codexhost-worktrees\app-a1b2c3d4e5f6\review-protocol`，分支为 `review/protocol`。
- 从已有 linked worktree（包括任意受管池或历史 `<仓库名>.worktrees/` 下的检出目录）或仓库子目录调用时，目录位置仍以主仓库的受管桶为准，基线则取源 checkout。
- CLI JSON / compact、HTTP 和 MCP 返回相同的 `worktree: {path, branch, base}`；`base` 为实际使用的提交 SHA。Host 控制路由创建 worktree 后，将有效 cwd 交给委派接口；CLI 本地创建后只向 Runtime 发送有效 cwd，不重复创建。

## 校验与失败

CLI 和 Host 不判断任务是否应该使用 worktree，不在正常响应中输出工作流建议。指定 worktree 时，以下情况在启动委派前报错：

- 源 cwd 不是 Git working tree；源 checkout 正在 merge、rebase，或索引仍有冲突。
- 源 cwd 或主仓库是 worktree 容器目录（包括 `CODEXHOST_WORKTREES_DIR`、持久化自定义目录、`${codexhost-data-dir}-worktrees`、跨盘隐藏池 `<卷根>/.codexhost-worktrees`、`<父目录>/.codexhost-worktrees`、历史受管目录 `<codexhost-data-dir>/worktrees` 与 `<卷根>/.codexhost/worktrees` 及其单仓桶目录、`.worktrees` / `*.worktrees` 容器目录，或直接存放其他仓库 linked worktree 的目录），防止嵌套套娃或误对容器目录二次初始化 Git。
- 分支名非法、同名本地分支存在，或安全化后的目标目录存在（包括空目录、文件及符号链接）。不覆盖现有对象。
- `--base` 无法解析为提交（默认 HEAD 也必须可解析）。

目标目录通过排他创建预留。创建 Git 分支或 checkout 失败时，错误会报告可能遗留的 `details.worktree` 和 `worktreeRetained: true`；分支创建前失败会尝试移除本次预留的空目录，不删除已有目录或分支。

Runtime 请求或 Host 委派失败时保留已创建的 worktree 和分支，并在错误中明确返回 `details.worktree` 与 `worktreeRetained: true`，保留原错误代码及其他 details。请求失败或响应丢失不能证明子 Thread 未启动，因此不删除可能正被使用的工作目录。watch 注册失败仍返回成功委派及 worktree，`watch` 中报告 `notRegistered`。

成功创建的 worktree 不自动合并，不安装依赖。用户可在「设置 → 资源管理 → 存储与 Worktrees」查看当前、跨盘与历史旧目录中的全部托管 worktree、打开本地目录，并执行一键安全清理（跳过使用中、含未提交改动及近 24 小时内新建的目录）或单条移除；所有清理操作均保留主仓库中的本地 Git 分支与提交记录。空间统计结果按目录 `mtime` 指纹缓存于 `<codexhost-data-dir>/worktree-size-cache-v1.json`（清理或更改根目录后失效）；同一仓库存在多个托管 worktree 时，重目录（`node_modules`、`target`）按仓库抽样测算一次并在同仓目录间复用，结果以 `sizesEstimated: true` 标记估算值，单次 `du` 超时或请求中止时直接跳过该条目而不回退 JS 递归遍历。对已存在分支或目录的重试仍报重名错误；`--request-id` 不使 worktree 创建变成可复用操作。
