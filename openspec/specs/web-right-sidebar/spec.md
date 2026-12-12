# web-right-sidebar Specification

## Purpose

独立 Web 右侧栏按 DSH Web 原样提供文件树、文档预览、终端和浏览器，并以 Web 已知的本地 Thread 及其工作目录作为这些能力的作用范围。

## Requirements

### Requirement: 右侧栏能力与 DSH Web 一致

系统 SHALL 在独立 Web 右侧栏提供 DSH Web 原有的文件树、文档预览、终端和浏览器标签页，其界面、格式支持、限额、错误提示与布局恢复 MUST 与 DSH Web 一致。除回环地址本地直连与端口转发的轻提示与切回画面流控制外，系统 MUST NOT 为此新增 DSH Web 没有的设置项、开关或交互。

#### Scenario: 打开右侧栏
- **WHEN** 用户在本地 Thread 中展开右侧栏
- **THEN** 引导页列出文件、终端和浏览器入口，打开后的行为与 DSH Web 相同

#### Scenario: 从聊天打开文件
- **WHEN** 用户点击聊天中的本地文件链接
- **THEN** 右侧栏以 DSH Web 相同方式打开该文件预览并定位到链接中的行号

### Requirement: 能力作用于本地 Thread 的工作目录

文件树、文件读取和终端 MUST 以该 Thread 在 Host 上记录的工作目录为准，MUST NOT 采信浏览器提交的工作目录。无法确定本地工作目录的 Thread（未发送草稿、官方 Codex Thread、远程 Thread）MUST 显示不可用，且 MUST NOT 为此创建 Thread、Native Session 或提交 Turn。

#### Scenario: 本地 Thread
- **WHEN** 用户在已有本地工作目录的 Thread 中打开文件树或新建终端
- **THEN** 文件树根目录与终端起始目录均为该 Thread 的工作目录

#### Scenario: 草稿或非本地 Thread
- **WHEN** 用户在未发送草稿、官方 Codex Thread 或远程 Thread 中打开文件树或终端
- **THEN** 系统显示不可用，不产生 Thread、会话或进程

### Requirement: 访问受现有 Web 认证保护

右侧栏的所有文件、终端与转换请求 MUST 经过现有 Web 登录认证；未认证请求 MUST 被拒绝且不返回文件内容或终端输出。终端 MUST NOT 向 Harness 或模型发送输出。

#### Scenario: 未认证访问
- **WHEN** 未登录的请求读取文件或连接终端
- **THEN** 系统拒绝请求，不泄露内容

### Requirement: 远程 Peer 回环地址本地转发与原生渲染

当用户在本机回环源打开 CodexHost 并在本机会话或已连接且支持端口转发的远程 Peer 会话右侧栏浏览器访问 `http(s)://localhost:<port>`、`127.0.0.1:<port>` 或 `[::1]:<port>` 时，纯 Web 侧边栏浏览器 SHALL 延迟建立 Screencast 图片流并向 `POST /api/sidebar-browser/forward` 请求解析。命中本地转发或本机回环去禁嵌头代理后，纯 Web 侧边栏 SHALL 直接使用原生 `<iframe>` 渲染本地代理地址而不建立 Screencast 图片流，地址栏保持展示目标回环地址，提供克制的提示文案与一键切回画面流入口（其中远程 Peer 会话外部打开按钮指向真实本地转发地址，本机会话外部打开按钮直接打开原始回环地址）；在支持原生子 Webview 的 Tauri Desktop 壳中，本机会话回环地址与公网地址由原生子 Webview 直接加载，远程 Peer 回环地址命中转发后由原生子 Webview 加载 `localUrl` 并展示简洁映射提示。服务端 MUST 仅允许本机直连请求且显式拒绝转发到 CodexHost 自身内部端口（Web 服务监听端口、Host Runtime、delegation bridge、SSH 托管隧道端口与转发器自身监听端口）。对于非本机客户端、纯 Web 下的普通外网 URL、非 Peer 远程会话、旧版 Peer、被拒绝的内部端口或纯 Web 下主动切回画面流时，侧边栏浏览器 MUST 无缝使用既有 Screencast 推流链路。

#### Scenario: 本机访问远程 Peer 回环开发服务
- **WHEN** 用户在本机打开的远程 Peer 会话右侧栏浏览器输入 `http://localhost:5173` 且远端 Peer 声明 `portForward: 1`
- **THEN** 纯 Web 侧边栏以原生 `<iframe>` 渲染映射后的本机地址（Tauri Desktop 壳以原生子 Webview 加载该本机地址），地址栏保持显示 `http://localhost:5173/`，外部打开按钮指向真实本地转发地址，刷新可重新加载该页面

#### Scenario: 本机访问本机会话回环开发服务
- **WHEN** 用户在本机打开的本机会话右侧栏浏览器输入 `http://localhost:3000`
- **THEN** 侧边栏不建立 Screencast 连接，直接通过本地去 `X-Frame-Options` 与 CSP `frame-ancestors` 代理在原生 `<iframe>` 中渲染页面，地址栏与外部打开按钮均保持 `http://localhost:3000/`，并提供本机直连轻提示与切回画面流入口

#### Scenario: 拒绝代理 CodexHost 自身内部端口
- **WHEN** 本机会话在侧边栏请求代理 CodexHost 自身监听端口、Host Runtime、delegation bridge、SSH 托管隧道端口或转发器已绑定端口
- **THEN** 服务端拒绝创建代理监听并返回 `stream` 回退响应，不产生循环代理

#### Scenario: 手机或普通外网地址自动回退画面流
- **WHEN** 客户端不在本机回环源、纯 Web 用户输入普通外网 URL、远端 Peer 不支持端口转发或纯 Web 用户点击切回画面流
- **THEN** 右侧栏浏览器平滑使用现有 Screencast 推流渲染且不破坏原有交互

### Requirement: Tauri Desktop 壳右侧栏原生子 Webview 渲染与隔离

在支持子 Webview 精确定位的 CodexHost Tauri 2 Desktop 壳（macOS / Windows）中，右侧栏浏览器 SHALL 优先通过受控原生子 Webview 直接在本机渲染所有合法的 `http:`/`https:` 网页（包含公网地址、本机回环服务与远程 Peer 转发地址），支持真实的前进、后退、刷新、地址栏同步与新标签页请求。原生子 Webview MUST 与主应用严格隔离：不加载主壳初始化脚本、不具备任何 Tauri IPC 能力、禁止导航至非 HTTP(S) 协议或 CodexHost 自身 origin，并在主窗口缩放、折叠、切标签或被弹窗/菜单覆盖时实时同步位置与显隐，在主窗口重载、关闭或应用退出时彻底释放资源。

#### Scenario: Tauri 桌面壳原生加载公网与本机页面
- **WHEN** 用户在 CodexHost Tauri Desktop 壳的右侧栏浏览器输入 `https://github.com` 或 `http://localhost:3000`
- **THEN** 系统通过受控原生子 Webview 直接在本机渲染该页面，不建立无头浏览器图片流，并同步更新地址栏与前进/后退/刷新状态

#### Scenario: 浮层遮挡或侧边栏折叠时自动隐藏与恢复
- **WHEN** 主应用弹出模态框、下拉菜单、Popover 或用户折叠右侧栏、切换至其他右侧栏标签
- **THEN** 原生子 Webview 立即隐藏以避免遮挡主界面元素；浮层关闭或回到该浏览器标签后立即恢复显示并保持精确位置对齐

#### Scenario: 子 Webview 安全隔离与越权拦截
- **WHEN** 子 Webview 尝试访问 `file:`/`tauri:`/`javascript:`/`data:` 协议、CodexHost 自身 origin，或非主窗口上下文调用 `sidebar_browser_*` 命令
- **THEN** 桌面壳一律拒绝并阻断导航或命令执行，且子 Webview 无法访问任何主壳特权桥接或 Tauri IPC 接口
