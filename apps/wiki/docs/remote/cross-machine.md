---
title: 模式对比
description: 分清什么时候用 Web 手机访问、SSH 远程主机或 Windows 远程控制。
---

# 模式对比

## 当前 Agent 直接控制已配对电脑

跨主机电脑控制和 Agent 委派是两种独立模式。电脑控制保持在当前 Thread 内，直接路由到已授权 Peer 的 GUI、Terminal 或 Files 能力，不创建远端 Thread，也不要求远端配置 Agent。Agent 委派仍然创建远端会话，并继续使用原有的 Thread 归属和防循环规则。

首次授权需核对 Ed25519 公钥指纹。旧授权暂停，需逐台重新确认。在控制端运行 `codexhost computer identity`，在被控端运行 `codexhost computer enable --peer <设备名> --gui`，核对后追加 `--confirm-fingerprint <SHA256>` 再执行。使用 `local-status` 查看本机授权。

剪贴板工具需 GUI 和单独的 `--clipboard` 授权，默认关闭，`--full` 也不包含。暂停 `run_steps`。显式 `--allow-root` 只开放指定目录，附加工作区需加 `--include-workspaces`。省略目录时保存授权当时的工作区快照。文件操作和终端初始工作目录均受授权根目录限制。文件操作还会排除 `~/.codexhost` 和当前 Web 数据目录，禁止移动或删除其上级目录，也不允许读取有多个硬链接的文件。终端命令以当前系统用户身份执行，执行后可访问的路径由系统权限决定。

Windows 可使用随包附带的 Cua Driver 0.89.0 或通过 `--driver-path` 指定已有驱动。macOS 优先复用官方签名的同版本 `/Applications/CuaDriver.app`。Apple Silicon 缺失时首次 GUI 工具请求可自动下载、校验 SHA-256 和官方签名后安装，需要目录写权限。已有不兼容应用会保留。录屏和辅助功能由用户授权给 CuaDriver.app。

CodexHost 提供三种跨设备使用方式，取决于你的**代码和 Agent 实际跑在哪台机器上**：

| 模式 | 操作界面在哪 | Agent 跑在哪台机器 | 代码与凭证留在哪 | 指南 |
| :--- | :--- | :--- | :--- | :--- |
| **本机桌面端** | 当前电脑的 Codex Desktop | 当前电脑 | 当前电脑 | [安装与运行](/docs/quick-start/install) |
| **Web 与手机访问** | 手机、平板或任意浏览器 | **主力电脑**（与桌面端共用） | **主力电脑** | [Web 与手机访问](/docs/web/mobile) |
| **SSH 远程主机** | 本地电脑的 Codex Desktop | **远程 Linux / macOS 服务器** | **远程 Linux / macOS 服务器** | [SSH 远程主机](/docs/remote/ssh) |
| **Windows 远程控制** | 控制端电脑的 Codex Desktop | **被控 Windows 电脑** | **被控 Windows 电脑** | [Windows 远程控制](/docs/remote/remote-control) |

## 怎么选

- **代码和 Agent 都在你办公桌这台电脑上，只是出门想用手机或平板看进度、发消息**
  用 **[Web 与手机访问](/docs/web/mobile)**。扫码即连，不需要配任何远程主机。
- **手头用轻薄本，但项目仓库、开发环境和 Agent 全在远程 Linux 或 macOS 开发机上**
  用 **[SSH 远程主机](/docs/remote/ssh)**。本地用原生 Codex Desktop 界面，Agent 进程在远端服务器执行。
- **代码和 Agent 装在另一台 Windows 台式机上，想从手头电脑直接调用又不想配 SSH 或端口映射**
  用 **[Windows 远程控制](/docs/remote/remote-control)**，输配对码直接连接。
