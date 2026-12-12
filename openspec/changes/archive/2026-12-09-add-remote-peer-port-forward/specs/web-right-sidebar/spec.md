## MODIFIED Requirements

### Requirement: 右侧栏能力与 DSH Web 一致

系统 SHALL 在独立 Web 右侧栏提供 DSH Web 原有的文件树、文档预览、终端和浏览器标签页，其界面、格式支持、限额、错误提示与布局恢复 MUST 与 DSH Web 一致。除远程 Peer 回环地址本地端口转发的轻提示与切回画面流控制外，系统 MUST NOT 为此新增 DSH Web 没有的设置项、开关或交互。

#### Scenario: 打开右侧栏
- **WHEN** 用户在本地 Thread 中展开右侧栏
- **THEN** 引导页列出文件、终端和浏览器入口，打开后的行为与 DSH Web 相同

#### Scenario: 从聊天打开文件
- **WHEN** 用户点击聊天中的本地文件链接
- **THEN** 右侧栏以 DSH Web 相同方式打开该文件预览并定位到链接中的行号

## ADDED Requirements

### Requirement: 远程 Peer 回环地址本地转发与原生渲染

当用户在本机回环源打开 CodexHost 并在已连接且支持端口转发的远程 Peer 会话右侧栏浏览器访问 `http(s)://localhost:<port>`、`127.0.0.1:<port>` 或 `[::1]:<port>` 时，侧边栏浏览器 SHALL 向 `POST /api/sidebar-browser/forward` 请求解析。命中本地转发后，侧边栏 SHALL 直接使用原生 `<iframe>` 渲染本地转发地址而不建立 Screencast 图片流，地址栏保持展示远端地址，外部打开按钮打开真实本地转发地址，并提供克制的转发提示与一键切回画面流入口。对于非本机客户端、普通外网 URL、本机会话、旧版 Peer 或主动切回画面流时，侧边栏浏览器 MUST 无缝使用既有 Screencast 推流链路。

#### Scenario: 本机访问远程 Peer 回环开发服务
- **WHEN** 用户在本机打开的远程 Peer 会话右侧栏浏览器输入 `http://localhost:5173` 且远端 Peer 声明 `portForward: 1`
- **THEN** 右侧栏以原生 `<iframe>` 渲染映射后的本机地址，地址栏保持显示 `http://localhost:5173/`，外部打开按钮指向真实本地转发地址，刷新可重新加载该 `<iframe>`

#### Scenario: 手机或普通外网地址自动回退画面流
- **WHEN** 客户端不在本机回环源、用户输入普通外网 URL、远端 Peer 不支持端口转发或用户点击切回画面流
- **THEN** 右侧栏浏览器平滑使用现有 Screencast 推流渲染且不破坏原有交互
