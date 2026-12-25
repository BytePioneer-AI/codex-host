# Spec Delta

## MODIFIED Requirements

### Requirement: 启动命令
安装包和 npm 包 SHALL 提供 `codexhost`、`codexhost app` 和 `codexhost web`。三者均 SHALL 确保 Host 和 Web 在后台运行再打开对应界面后返回；无参 `codexhost` 在图形会话下按启动偏好路由至自有桌面壳或官方 Codex Desktop。npm 安装版首次在图形会话启动自有桌面壳且本地尚无缓存运行时时，SHALL 自动无确认拉取预签桌面运行时并打开窗口，下载失败时平滑回落至系统浏览器打开 Web。`npm start` 与 `npm start web` MUST 保持现有前台开发行为。

#### Scenario: 第一次运行 codexhost（图形安装包）
- **WHEN** 用户通过 macOS 或 Windows 安装包安装后首次运行 `codexhost`
- **THEN** 后台 Host 与 Web 被拉起，直接使用内置桌面壳进入引导或自有桌面窗口，不触发额外网络下载

#### Scenario: 第一次运行 codexhost app（npm 安装版）
- **WHEN** npm 用户在图形桌面环境首次运行 `codexhost app` 且本地尚未缓存桌面运行时
- **THEN** 系统自动拉取并校验桌面运行时骨架后打开自有桌面窗口；若下载失败则回落系统浏览器打开 Web

#### Scenario: 第一次运行 codexhost web
- **WHEN** 没有运行中的服务，用户运行 `codexhost web`
- **THEN** Host 和 Web 被拉起，浏览器打开本机页面并自动登录，不触发桌面运行时下载也不强行打开桌面主窗

#### Scenario: 没有图形界面
- **WHEN** 用户通过 SSH 或在没有图形界面的环境运行 `codexhost` 或 `codexhost web`
- **THEN** 不下载桌面运行时，不打开窗口或浏览器，输出本机登录链接

### Requirement: 停止
`codexhost stop` SHALL 不经确认关闭这台电脑上 codexhost 托管的全部进程：受管理的自有桌面壳（包含其主进程与全部渲染/GPU/辅助子进程树）、托管 GUI、Web、Host、远程服务、Broker 和 Console，并在结束后输出被中断的任务数。桌面壳、GUI 和 Web MUST 先于 Host 停止，避免重新拉起 Host。它 MUST 不关闭用户自己独立打开的官方 Codex Desktop，MUST 不修改自启项与 Tailscale 配置，会话记录 MUST 保留且被中断任务 MUST 不自动继续。

#### Scenario: 停止运行中的多进程桌面壳
- **WHEN** 自有桌面壳及其多个渲染、侧栏与 GPU 子进程正在运行，用户运行 `codexhost stop`
- **THEN** 桌面壳整棵进程树及后台 Web、Host 均被干净终止且不遗留孤儿辅助进程，用户自行打开的官方 Codex Desktop 不受影响

#### Scenario: 有任务在运行
- **WHEN** 本地 Host 上有 1 个任务在运行，用户运行 `codexhost stop`
- **THEN** 所有受管理进程停止，输出 1 个运行中的任务被中断

#### Scenario: 没有服务在运行
- **WHEN** 没有运行中的服务，用户运行 `codexhost stop`
- **THEN** 命令成功，并说明没有运行中的服务
