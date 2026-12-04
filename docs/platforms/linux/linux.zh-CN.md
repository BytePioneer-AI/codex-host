# Linux 支持

codexhost 通过 npm 包或自带运行时的 `.tar.gz` 压缩包支持 x64 和 ARM64 Linux。要使用 Codex Desktop，请先安装与当前架构匹配的官方 ChatGPT App；只用 Web 时不需要。无桌面服务器安装后，可直接运行 `codexhost web pair` 配置远程访问（详见[终端配对](../../product/web-remote-access.md#终端配对)）。

### npm

```bash
npm install -g @codexhost/cli
codexhost
```

### 压缩包

每个 Release 都会发布 `codexhost-<version>-linux-x64.tar.gz` 和 `codexhost-<version>-linux-arm64.tar.gz`。压缩包自带 Node.js 运行时，不需要另装 Node.js 或 npm。解压到当前用户拥有的目录，将启动器链接到 `~/.local/bin`，并确保 `~/.local/bin` 在 `PATH` 中（例如在 shell 配置中加入 `export PATH="$HOME/.local/bin:$PATH"`）：

```bash
mkdir -p ~/.local/share
tar -xzf codexhost-<version>-linux-x64.tar.gz -C ~/.local/share
mv ~/.local/share/codexhost-<version>-linux-x64 ~/.local/share/codexhost
mkdir -p ~/.local/bin
ln -sf ~/.local/share/codexhost/bin/codexhost ~/.local/bin/codexhost
codexhost
```

`codexhost update` 和应用内更新会从 GitHub Releases 下载对应的压缩包，校验 SHA-256，解压并校验到安装目录旁边，再整体替换安装目录；替换阶段或替换后校验失败时会恢复原目录（替换前失败不会改动现有安装，替换完成后若重启失败则不会回滚已替换的文件）。因此运行 codexhost 的用户必须对安装目录及其上级目录有写权限，不要用 root 把压缩包装到系统目录。同一时间只使用一种安装方式：在 npm 和压缩包之间切换前，先运行 `codexhost stop` 并删除另一种安装。`codexhost autostart on` 登记的是执行该命令的那份安装的启动器。

## 支持范围

Linux 版本支持 x86-64 和 ARM64 上的官方 ChatGPT `.deb` 和 `.rpm` 包。codexhost 的 Linux 原生二进制以 glibc 2.28 为发布基线（与 Node.js 22 和 24 官方 Linux 二进制的要求一致，压缩包内置的 Node.js 也是如此），可在使用 glibc 2.28 或更新版本的系统上装载，包括作为 Remote SSH 主机的 RHEL 8 系发行版；官方 ChatGPT App 自身的发行版支持范围仍以 OpenAI 文档为准。codexhost 会验证生产包元数据、当前架构的 ELF 身份和以下包内入口：

- 启动器：`/usr/bin/chatgpt`
- 安装目录：`/usr/lib/chatgpt`
- Desktop 可执行文件：`/usr/lib/chatgpt/ChatGPT`

运行时要求 `/proc` 已挂载，并且 Linux 支持 `pidfd`。目前不支持 Snap、Flatpak、AppImage、本地或迁移后的 ChatGPT 安装、包装脚本或 `alternatives` 启动器以及跨架构执行，也不支持 Alpine 等基于 musl 的发行版。codexhost 不发布 `.deb` 或 `.rpm` 包。

启动 Host 和 Web 服务时，`HOME` 必须设为绝对路径。设置了 `XDG_RUNTIME_DIR` 和自定义数据目录时也一样。服务归属记录与 npm 更新状态均保存在 `$HOME/.codexhost` 下。

## Renderer 兼容性

Renderer 集成失败会在后台恢复，不会显示兼容弹窗，也不会写入本地警告确认。外部 Agent 集成不可用时，受管 Desktop 仍可通过官方 Codex 路由使用。Controller 的首次握手仍会对格式错误或不受支持的 readiness 输出按失败关闭处理。

## 进程所有权

Host 和 Web 的监督进程把 Schema 2 的归属记录写入 `~/.codexhost/service-registry/`，并在同级 `independent-processes/` 目录写入按实例唯一命名的 v1 兼容镜像（`v1-<service_instance_id>.json`）。两份记录都在启动受管子进程前原子发布。发布兼容镜像需要挂载支持目标已存在时拒绝替换的原子重命名，或支持硬链接。任一发布失败都会中止启动，包括同一监督进程已有主记录或旧版固定文件名记录的情况。注册从 `Prepared` 开始，绑定已核验身份的直接子进程后进入 `Committed`；只有在正常退出且仍有已绑定的子进程存活时，监督进程才会写入 `HandoffOnly`。异常退出保留最后成功发布的状态。

在 ext2/3/4、XFS、Btrfs、F2FS、tmpfs 和 overlayfs 上，扫描使用 inode 固定不变的 `service-registry/.lock`，先采样 `/proc`，再读取注册表。回收前先确认监督进程已退出，再重读最新代记录；只有记录中的子进程也全部退出，才删除记录。回收旧版 v1 注册记录前，注册表会写入确认退出的时间。各观察器从这一时刻起共用 30 秒宽限期。退出时间保留 24 小时，暂停后恢复的观察器也能判断宽限期是否已过。对于旧版固定文件名（`<pid>-<start>.json`），退出见证仍会立即发布，但只要仍有存活进程共享该 PID 和启动时间，或在检查 `/proc` 前采样的 `CLOCK_BOOTTIME` 尚未超过该启动时间 30 秒，回收就不会删除该固定文件。如果先前观察到的注册记录消失且找不到退出记录，观察器会在本地启动一次 30 秒宽限期。未知 Schema 的记录保留不删，并暂缓清理归属不明的进程；普通后代仍可凭已验证的活父边归属。其他文件系统（包括 NFS、FUSE、ZFS 和 9p）走无锁路径并增加回收宽限期，原子重命名和可见性取决于具体挂载配置。两个目录均只允许单主机、单 PID 命名空间和单时间命名空间使用。

在上述本地文件系统上，注册过程对稳定的 `service-registry` 目录 inode 加独占 `flock`，串行执行重复检查、孤立镜像恢复和发布。绑定挂载与父目录别名须解析到同一目录 inode。在其他文件系统上，监督进程为自身登记，并在进程内串行处理针对自身 PID 的并发登记。两种方式均支持私有 `/tmp`。

启动时注入的内部标记辅助判断重新收养后的归属；服务标记本身不能证明进程已转移。Desktop 跳过归属待定的进程，包括只能经由待定父进程追溯到 Desktop 的后代。启动器同组进程的服务标记未经核验或归属标记不可读时，该进程也保持待定。Desktop 会话保留启动阶段已确认的转移记录。如果回滚时最后一次扫描失败，Desktop 会重新核验上次成功扫描中已确认的辅助进程，只向身份和当前归属均通过核验的进程发送信号，跳过归属待定或已转移的进程。Desktop 会尝试回收直接启动的子进程，并同时报告启动错误和扫描错误。若检查子进程状态、终止进程或等待退出失败，报告也会包含相应的清理错误。每个观察器最多固定 128 个已确认转移实例的 stat 文件；无法固定时保留已确认的 PID 与启动时间，直到确认退出或替换；身份不可核验时保守暂缓清理。监督进程退出后，记录中的子进程 stat inode 可能发生变化；如果此前未确认过该实例，PID 和启动时间相同但 inode 不匹配时，归属仍待定。

codexhost 不会接管独立运行的 ChatGPT App。启动 codexhost 前，请完全退出 ChatGPT。受管启动会直接启动已校验的 Desktop 可执行文件，并通过 `/proc` 监督它；普通 ChatGPT 启动仍使用官方启动器。只有重新校验 PID、启动时间和可执行文件身份后才会发送关闭信号。

在检测到活跃的 Wayland 会话（例如存在 `WAYLAND_DISPLAY`）时，受管启动会自动追加 `--ozone-platform=wayland`、`--enable-wayland-ime` 与 `--wayland-text-input-version=3` 参数，使 Fcitx5 等输入法通过 Wayland 原生协议渲染候选窗，避免 XWayland 兼容层下候选框周围出现黑边。如需回退，请设置 `CODEXHOST_DISABLE_WAYLAND=1`（例如 `CODEXHOST_DISABLE_WAYLAND=1 codexhost`）。

## 诊断

```bash
codexhost inspect
codexhost --version
```

`inspect` 会报告识别出的包身份、版本、启动器、可执行文件和运行进程 ID。ChatGPT App 更新后，可用它确认 codexhost 仍能识别已安装的 Desktop。受支持的 Renderer 表面暂时不可用时，集成会自动重试。
