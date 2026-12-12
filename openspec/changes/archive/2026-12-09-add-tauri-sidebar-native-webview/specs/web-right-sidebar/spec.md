# Spec Delta

## Purpose

在 CodexHost Tauri 2 Desktop 壳（macOS / Windows）中，使右侧栏浏览器直接使用本机原生子 Webview 渲染公网、本机回环与远程 Peer 转发页面，并保持浮层防遮挡、坐标缩放对齐与严格安全隔离，同时不破坏纯 Web、手机端及未支持平台的既有行为。

## MODIFIED Requirements

### Requirement: 远程 Peer 回环地址本地转发与原生渲染

当用户在本机回环源打开 CodexHost 并在已连接且支持端口转发的远程 Peer 会话右侧栏浏览器访问 `http(s)://localhost:<port>`、`127.0.0.1:<port>` 或 `[::1]:<port>` 时，侧边栏浏览器 SHALL 向 `POST /api/sidebar-browser/forward` 请求解析。命中本地转发后，在纯 Web 环境下侧边栏 SHALL 直接使用原生 `<iframe>` 渲染本地转发地址而不建立 Screencast 图片流，提供克制的转发提示与一键切回画面流入口；在支持原生子 Webview 的 Tauri Desktop 壳中，侧边栏 SHALL 由本机原生子 Webview 直接加载 `localUrl` 渲染，地址栏保持展示远端地址，外部打开按钮打开真实本地转发地址，并展示简洁的映射提示。对于非本机客户端、旧版 Peer 或纯 Web 下主动切回画面流时，侧边栏浏览器 MUST 无缝使用既有 Screencast 推流链路。

#### Scenario: 本机访问远程 Peer 回环开发服务
- **WHEN** 用户在本机打开的远程 Peer 会话右侧栏浏览器输入 `http://localhost:5173` 且远端 Peer 声明 `portForward: 1`
- **THEN** 纯 Web 侧边栏以原生 `<iframe>` 渲染映射后的本机地址（Tauri Desktop 壳以原生子 Webview 加载该本机地址），地址栏保持显示 `http://localhost:5173/`，外部打开按钮指向真实本地转发地址，刷新可重新加载该页面

#### Scenario: 手机或普通外网地址自动回退画面流
- **WHEN** 客户端不在本机回环源、纯 Web 用户输入普通外网 URL、远端 Peer 不支持端口转发或纯 Web 用户点击切回画面流
- **THEN** 右侧栏浏览器平滑使用现有 Screencast 推流渲染且不破坏原有交互

## ADDED Requirements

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
