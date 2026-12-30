# GUI/Web 会话所有权架构概览

本文描述当前实现的所有权边界；协议和产品行为见[客户端通道](host-client-channel.md)与[独立 Web](../product/standalone-web.md)。

## 执行流程

GUI 和 Web 网关通过动态端口与认证描述文件发现已运行的共享 Host，有则连接，无则通过原生 Launcher 的 `host ensure` 启动。Web 可在没有 Desktop 的情况下使用 Host；关闭任一前端不停止后台或正在执行的任务。

Desktop 与 SSH 的共享 Thread 桥通过 `thread/list` 读取历史目录，首次连接和重连不把历史记录逐条公告为 `thread/started`。订阅只转发执行方产生的实际事件；共享执行方恢复后，后续目录请求读取当前历史。分页查询复用一次共享目录遍历，避免历史数量放大通知量和界面重算次数。

同一 Host 数据目录中的 `host ensure`、`host stop`、`host restart` 通过 `shared-host-lifecycle.lock` 串行执行。`ensure` 在持锁后重新检查后台是否可用；正常并发启动时，后续调用等待并复用已就绪的后台。`restart` 持锁完成停止、子进程清理、启动和就绪确认。操作锁不覆盖绕过这些入口或不支持该锁的旧客户端。

Rust 负责后台进程监管与正常退出时的子进程清理。生命周期操作锁只在操作期间持有，不是后台整个存活期的所有权锁，也不锁原生 Harness home 或阻止其他进程写入同一原生会话。Mapping Store 保留自身的存储锁。启动就绪超时表示结果未知，不会因此终止可能已在执行任务的后台；不提供监管者被强杀后的安全交接保证。详细语义见[客户端通道的独立后台生命周期](host-client-channel.md#独立后台生命周期)。

## 模块和数据边界

- `@codexhost/session-runtime` 只提供共享的投影、会话日志、用量计量与展示类型；它不再拥有独立会话运行器或组织存储。
- Host 通过安装插件公共契约加载 Adapter，不导入 web-server 应用代码或具体 Adapter。Web RPC/stream、认证、Push 与 UI 投影留在网关。
- external AppServerHost/Mapping Store 是外部 Thread 的唯一所有者：Adapter、原生引用、元数据、交互、跟进队列与导入都走外部 Thread 运行时。原生历史仍在 Harness 自己的 home 中。插件在 Web 和 Desktop 使用同一目录，不声明界面过滤。
- `codex` 是官方路径的保留身份，不是外部插件。Web 与 Desktop 通过同一官方 app-server 操作同一 Thread ID；官方历史无需导入，也不写入 Mapping Store。模型、Thinking、权限、队列和命令由 Host 转发官方协议，偏好可使用 `codex` 身份。
- 其他 Harness 的通用会话导入保留。官方项目只读，置顶通过共享 Host 的原生分区协议读写，不要求 Desktop 窗口。

## 使用边界

官方 Codex home 优先级为：显式 `--codex-home` 参数 > 外部 `CODEX_HOME` 环境变量 > 本地持久化隔离开关（`<data>/codex-isolation-v1.json`，默认关闭）> `~/.codex`。开启「与官方 Codex App 隔离数据」开关并在重启本地 Host 及相关服务生效后，CodexHost 将使用 `<data>/codex-isolated` 作为官方 Codex 数据目录，托管启动的官方 Codex Desktop 同步隔离 Electron `userData`（`<data>/codex-isolated-desktop`）；不读写 `~/.codex` 或其 `.codex-global-state.sqlite`，官方 Codex 账号槽位、用量统计 SQLite 缓存、Web 工作区文件及外部 Thread 的 `projectId` 绑定按当前生效目录对应的作用域键独立隔离，历史未切分 `CODEX_HOME` 的工作区仍归属默认共享作用域。切换开关仅改变重启后的生效目录，不删除或覆盖两侧数据，关闭后可无损恢复。该开关仅作用于本机 Host，不传播至 SSH 远端 Host；若配置文件损坏或隔离目录通过符号链接指向 `~/.codex`，启动将显式报错而非静默回退。Host 优先使用 Desktop 自带程序，其次使用本机不低于 0.161.0 的 `codex`。Web 和通过 codexhost 打开的 Desktop 共用后台；被其他后台占用的 Thread 可读历史，发送返回官方占用错误，不绕过锁或自动 Fork。Host 不为独立进程提供原生 home 互斥。

Host 将托管的 `CODEX_HOME` 和来源标记一起传给子进程。启动器和 Web 逐一核对继承的目录与来源，只在路径匹配时移除上一次托管的 Codex 和 Electron 目录设置，保留用户显式指定的路径。重新启动时优先跟随在线 Host，冷启动时重新读取本地开关。托管 Desktop 在隔离模式下使用对应的 Electron 用户目录。若重连时发现目录冲突，Web 停止重试，后台服务请求重启，前台进程提示手动重启。

从 SSH 登录环境在目标机打开本地 Desktop 时，启动器先排除 SSH 监听服务的环境，再按目标机的本地 Host 和隔离开关选择 Codex 与 Electron 目录。SSH 远端服务继续使用其原有配置。

Host 确认作用域前，Web 可显示来自 Host 的工作区镜像，但拒绝持久化工作区编辑。浏览器会话状态和用量筛选暂留在内存中，不读写共享缓存。确认后，已有操作保存到对应作用域，未修改的视图恢复该作用域的偏好。连接更换时立即撤销旧绑定，忽略旧连接迟到的响应。Web 重连时发现作用域变化或丢失，会停止旧连接并重新加载页面。

Web 按作用域分别保存全文索引、近期会话内容缓存、手动会话顺序和展开状态。项目排序等通用偏好仍在同一 Host 内共享。账号页按 Host 和作用域分别缓存 Codex 主账号、备用账号和额度，其他 Harness 的账号可以在同一 Host 的不同 Codex 目录间复用。无法判断归属的旧版全文索引、账号快照及近期会话内容缓存保留在原处，新版本不再读取。

升级前已使用自定义 `CODEX_HOME` 的用户会看到该目录独立的账号槽位和工作区。旧版统一保存的槽位和工作区仍归默认共享目录。要查看这些旧记录，移除自定义目录参数和环境变量，关闭隔离并重启本地 Host 及相关服务。自定义目录内的原始历史仍留在该目录。

独立 Console 通过本地 Host 描述文件在概览中获取作用域键，不暴露 Codex 目录或通道凭据。转发用量查询和 Codex 账号请求前，Console 会再次核对页面的作用域键。若两次轮询之间 Host 已切换目录，旧请求不会转发，页面会按新作用域恢复筛选并重新查询。连接未提供作用域键的旧 Host 时，用量筛选仅保留在内存中。

不提供旧 standalone 数据迁移、回滚或交接入口，不检查或清理旧锁及迁移标记，不自动移动用户数据。`<data>/web-codex/` 的旧隔离来源数据不读取、不删除、不迁移，也不出现在 Web 会话列表。未知提交不重发，不恢复不存在的内存队列；Host 失联时 Web 不回退到本地执行。Push 依赖 Web 网关存活。
