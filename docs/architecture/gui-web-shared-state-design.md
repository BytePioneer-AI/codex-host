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

官方 Codex home 取自 `CODEX_HOME`，未设置时为 `~/.codex`。Host 优先使用 Desktop 自带程序，其次使用本机不低于 0.161.0 的 `codex`。macOS 独立启动时，兼容的本机 CLI 优先于自动发现的旧版 Desktop 内置程序。Web 和通过 codexhost 打开的 Desktop 共用后台；被其他后台占用的 Thread 可读历史，发送返回官方占用错误，不绕过锁或自动 Fork。Host 不为独立进程提供原生 home 互斥。

不提供旧 standalone 数据迁移、回滚或交接入口，不检查或清理旧锁及迁移标记，不自动移动用户数据。`<data>/web-codex/` 的旧隔离来源数据不读取、不删除、不迁移，也不出现在 Web 会话列表。未知提交不重发，不恢复不存在的内存队列；Host 失联时 Web 不回退到本地执行。Push 依赖 Web 网关存活。
