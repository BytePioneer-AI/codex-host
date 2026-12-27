# Spec Delta

## RENAMED Requirements

- FROM: `### Requirement: Tauri Desktop 壳右侧栏原生子 Webview 渲染与隔离`
- TO: `### Requirement: 桌面壳右侧栏原生子视图渲染与隔离`

## MODIFIED Requirements

### Requirement: 远程 Peer 回环地址本地转发与原生渲染

当用户在本机回环源打开 CodexHost 并在本机会话或已连接且支持端口转发的远程 Peer 会话右侧栏浏览器访问 `http(s)://localhost:<port>`、`127.0.0.1:<port>` 或 `[::1]:<port>` 时，纯 Web 侧边栏浏览器 SHALL 延迟建立 Screencast 图片流并向 `POST /api/sidebar-browser/forward` 请求解析。命中本地转发或本机回环去禁嵌头代理后，纯 Web 侧边栏 SHALL 直接使用原生 `<iframe>` 渲染本地代理地址；在支持受控原生子视图的独立桌面壳中，本机会话回环地址与公网地址由原生子视图直接加载，远程 Peer 回环地址命中转发后加载映射地址并展示简洁映射提示。服务端 MUST 仅允许本机直连请求且显式拒绝转发到 CodexHost 自身内部端口，其余场景无缝回退 Screencast 推流。

#### Scenario: 本机访问远程 Peer 回环开发服务
- **WHEN** 用户在本机打开的远程 Peer 会话右侧栏浏览器输入 `http://localhost:5173` 且远端 Peer 声明 `portForward: 1`
- **THEN** 纯 Web 侧边栏以原生 `<iframe>` 渲染映射后的本机地址（独立桌面壳以受控原生子视图加载该本机地址），地址栏保持显示 `http://localhost:5173/`，外部打开按钮指向真实本地转发地址，刷新可重新加载该页面

#### Scenario: 本机访问本机会话回环开发服务
- **WHEN** 用户在本机打开的本机会话右侧栏浏览器输入 `http://localhost:3000`
- **THEN** 纯 Web 侧边栏不建立 Screencast 连接，通过本地去禁嵌头代理在原生 `<iframe>` 中渲染页面（桌面壳直接由原生子视图加载），地址栏与外部打开按钮保持 `http://localhost:3000/`

#### Scenario: 拒绝代理 CodexHost 自身内部端口
- **WHEN** 本机会话在侧边栏请求代理 CodexHost 自身监听端口、Host Runtime、delegation bridge、SSH 托管隧道端口或转发器已绑定端口
- **THEN** 服务端拒绝创建代理监听并返回 `stream` 回退响应，不产生循环代理

#### Scenario: 手机或普通外网地址自动回退画面流
- **WHEN** 客户端不在本机回环源、纯 Web 用户输入普通外网 URL、远端 Peer 不支持端口转发或纯 Web 用户点击切回画面流
- **THEN** 右侧栏浏览器平滑使用现有 Screencast 推流渲染且不破坏原有交互

### Requirement: 桌面壳右侧栏原生子视图渲染与隔离

在独立桌面壳（本阶段交付 macOS / Windows；Linux 代码保留兼容与降级基础，Linux 发行维持无头 Web/CLI）中，右侧栏浏览器 SHALL 优先通过受控原生子视图直接在本机渲染所有合法的 `http:`/`https:` 网页（包含公网地址、本机回环服务与远程 Peer 转发地址），支持真实的前进、后退、刷新、地址栏同步与新标签页请求。原生子视图 MUST 与主应用会话严格隔离：不加载主壳初始化脚本、不具备任何主壳特权桥接能力、禁止导航至非 HTTP(S) 协议或 CodexHost 自身 origin，并在主窗口缩放、折叠、切标签或被弹窗/菜单覆盖时自动隐藏与恢复，在主窗口重载、关闭或应用退出时彻底释放资源。

#### Scenario: 桌面壳原生加载公网与本机页面
- **WHEN** 用户在 macOS 或 Windows 独立桌面壳的右侧栏浏览器输入 `https://github.com` 或 `http://localhost:3000`
- **THEN** 系统通过受控原生子视图直接在本机渲染该页面，不建立无头浏览器图片流，并同步更新地址栏与前进/后退/刷新状态

#### Scenario: 浮层遮挡或侧边栏折叠时自动隐藏与恢复
- **WHEN** 主应用弹出模态框、命令面板、下拉菜单、Popover 或用户折叠右侧栏、切换至其他右侧栏标签
- **THEN** 原生子视图立即隐藏以避免遮挡主界面元素；浮层关闭或回到该浏览器标签后立即恢复显示并保持精确位置对齐

#### Scenario: 子视图安全隔离与越权拦截
- **WHEN** 原生子视图尝试访问 `file:`/`javascript:`/`data:` 等非 HTTP(S) 协议、CodexHost 自身 origin，或非本机主窗口上下文调用侧栏浏览器控制通道
- **THEN** 桌面壳一律拒绝并阻断导航或命令执行，且子视图无法访问任何主壳特权桥接接口
