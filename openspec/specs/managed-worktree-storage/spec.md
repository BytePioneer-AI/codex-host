# managed-worktree-storage Specification

## Purpose
定义托管 Git worktree 的独立存储目录、自定义根目录配置、跨盘与历史目录的统一扫描和安全清理、受控本地目录打开，以及 CodexHost 自身历史快照与旧缓存的自动回收行为。

## Requirements

### Requirement: 托管 Worktree 默认独立于数据目录存放
系统 MUST 将新建的托管 Git worktree 存放于独立于 CodexHost 数据目录的受管目录中，避免项目依赖与构建产物计入数据目录体积或在重置数据目录时误删用户代码。路径解析优先级 SHALL 依次为：显式环境变量 `CODEXHOST_WORKTREES_DIR`、持久化用户设置目录、默认同盘目录（`<codexhost-data-dir>-worktrees`，默认数据目录下为 `~/.codexhost-worktrees`）或跨盘自动分流目录（`<volumeRoot>/.codexhost-worktrees`，不可写时退回 `<repoParent>/.codexhost-worktrees`，最终兜底默认同盘目录）。

#### Scenario: 同盘仓库默认落入独立目录
- **WHEN** 未设置 `CODEXHOST_WORKTREES_DIR` 且用户未配置自定义目录，仓库与数据目录位于同一挂载卷时创建托管 worktree
- **THEN** 新 worktree 创建在 `<codexhost-data-dir>-worktrees/<repoSlug>-<hash>/<sanitizedBranch>`（默认 `~/.codexhost-worktrees/<repoSlug>-<hash>/<sanitizedBranch>`），而不是 `<codexhost-data-dir>/worktrees`

#### Scenario: Windows 或多卷跨盘仓库自动留在源卷
- **WHEN** 仓库位于与用户主目录不同的盘符或挂载卷（如 `D:\projects\app`），且未设置统一覆盖目录
- **THEN** 新 worktree 优先创建在 `<volumeRoot>/.codexhost-worktrees/<repoSlug>-<hash>/<sanitizedBranch>`（Windows 上为新建目录设置隐藏属性），不占用系统盘空间
- **AND** 若卷根不可写，自动退回到 `<repoParent>/.codexhost-worktrees/<repoSlug>-<hash>/<sanitizedBranch>`

#### Scenario: 自定义目录与环境变量优先级
- **WHEN** 用户在设置中配置了自定义根目录，同时未设置 `CODEXHOST_WORKTREES_DIR`
- **THEN** CLI 与 Host 新建的托管 worktree 均统一落入该自定义目录（不做跨盘分流）
- **AND** 当 `CODEXHOST_WORKTREES_DIR` 已设置时，环境变量覆盖设置值，且设置界面明确标示当前由环境变量接管

### Requirement: 历史与新受管池的防嵌套保护与向后兼容
系统 MUST 同时对新受管目录、自定义目录以及历史受管目录（`<codexhost-data-dir>/worktrees` 与 `<volumeRoot>/.codexhost/worktrees`）实施防嵌套与防自动初始化 Git 保护，并 MUST NOT 在更改配置或升级后强制搬迁既有 worktree 目录。

#### Scenario: 更改 Worktree 目录不影响既有目录
- **WHEN** 用户更改或恢复默认 Worktree 根目录
- **THEN** 既有 worktree 目录与关联 Thread 的 `cwd` 保持不变，新路径仅作用于之后新建的 worktree

#### Scenario: 统一扫描覆盖新目录、跨盘池与历史旧目录
- **WHEN** 系统扫描托管 worktree 清单
- **THEN** 清单同时包含当前生效目录、已知跨盘受管池以及仍存在内容的历史旧目录（`<codexhost-data-dir>/worktrees` 与 `<volumeRoot>/.codexhost/worktrees`）
- **AND** 位于历史旧目录中的条目被标记为旧目录来源，便于用户一次性清理

### Requirement: 托管 Worktree 安全状态判定与一键清理
系统 SHALL 对每个托管 worktree 判定安全状态（使用中、有未提交改动、可清理-已合并、可清理-干净），并提供批量一键清理与单条删除能力。批量一键清理 MUST 仅移除工作区干净且未处于使用中状态的托管 worktree（默认跳过最近 24 小时内新建目录），且所有删除操作 MUST 保留主仓库中的本地 Git 分支与提交记录。

#### Scenario: 一键清理跳过活跃与未提交目录并保留分支
- **WHEN** 用户触发托管 worktree 一键清理，而当前存在运行中会话/进程占用的 worktree、含未提交改动的 worktree 以及干净的历史 worktree
- **THEN** 系统仅移除干净且无活跃占用的历史 worktree 目录并执行 Git worktree 引用修剪，自动跳过活跃与未提交目录
- **AND** 被清理 worktree 对应的本地 Git 分支仍保留在主仓库中，不丢失任何已提交记录

#### Scenario: 单条删除含未提交改动的 Worktree 需显式强制确认
- **WHEN** 用户对含未提交改动的单个 worktree 执行删除
- **THEN** 默认未携带强制标志的删除请求被拒绝并报告未提交状态
- **AND** 仅当用户二次确认后携带显式强制标志时，系统才移除该工作目录；使用中的 worktree 始终禁止删除

### Requirement: 受控本地目录打开
系统 SHALL 提供打开本地文件夹的能力，但 MUST 将目标路径严格限制在受控白名单内（当前/默认 Worktree 根目录、已扫描确认的受管仓库桶或 Worktree 目录、以及 CodexHost 数据目录本身），拒绝任意外部路径与符号链接逃逸。

#### Scenario: 合法受管目录可在本地文件管理器打开
- **WHEN** 本地客户端请求打开当前 Worktree 根目录、某个受管 Worktree 目录或 CodexHost 数据目录
- **THEN** Host 使用非 shell 的操作系统原生方式打开该目录；若目录尚未创建，返回明确提示或定位其存在的最近受控目录

#### Scenario: 拒绝白名单外路径与远程端优雅降级
- **WHEN** 请求打开白名单以外的任意路径（含符号链接越界）
- **THEN** Host 拒绝请求并返回权限/参数错误
- **AND** 当用户通过非本机远程浏览器访问 Web 界面时，前端将打开文件夹操作降级为复制路径

### Requirement: 在现有「资源管理」中呈现存储与 Worktrees 管理
系统 SHALL 将 Worktree 路径配置、托管 Worktrees 概览与清理、以及 CodexHost 自身数据与缓存清理整合进现有「资源管理」设置界面（不新增一级侧边栏导航项），并采用两阶段加载避免扫描大目录时阻塞界面渲染。

#### Scenario: 紧凑 3 行呈现、首屏快速加载与按需统计空间
- **WHEN** 用户打开「资源管理」设置界面
- **THEN** 在现有空闲会话释放区块下方呈现 3 行紧凑控制区：Worktree 目录（路径展示、打开文件夹、更改与恢复默认）、托管 Worktrees（总数/可清理概览、管理弹窗入口、一键清理）、CodexHost 自身数据与缓存（不含 Worktrees 的数据与可清理缓存项概览、打开文件夹、清理缓存），并默认跳过大目录体积扫描以保证首屏快速呈现（若 5 分钟内已有内存缓存则直接复现）
- **AND** 用户点击「统计空间」后按需计算各目录与缓存的实际磁盘占用并展示占比容量条，点击「管理」弹窗可按仓库分组查看明细与执行单条操作

### Requirement: Host 自身历史快照与旧版缓存自动回收
系统 SHALL 自动回收无用的内部构建快照与已淘汰版本的统计缓存，并提供手动清理安全缓存的入口，同时保证绝不删除当前运行中进程依赖的文件以及账号、会话映射、扩展等核心用户数据。

#### Scenario: 构建快照自动垃圾回收
- **WHEN** 打包流程向 `host-builds` 写入新的内容哈希快照
- **THEN** 系统自动清理非当前运行且超出最近 3 份的历史快照目录

#### Scenario: 旧版统计缓存自动清理与手动清缓存边界
- **WHEN** 当前版本的用量统计缓存完成初始化，或用户在设置中点击「清理缓存」
- **THEN** 系统清理更早版本的统计缓存目录以及历史 `host-builds`（手动清理保留运行中构建与最新 1 份快照，自动 GC 保留运行中构建与最近 3 份快照，均保留 `.preparing-*`）、`recovery` / `backups` / `legacy-web` / `migration-backups` 等安全可清项
- **AND** 当前运行中进程（含存活共享 Host）引用的构建目录，以及账号凭据、会话映射库、角色、扩展与活跃附件均保持不受影响
