# 为 Windows 官方 Codex Desktop 单独设置代理

此设置仅作用于 CodexHost 在 Windows 上新启动的官方 Codex Desktop，包括 Store 版和通过 CodexHost 启动的解压版。未设置代理地址时，桌面继续使用原有的 Chromium 代理策略。CodexHost 自带桌面、Web、独立启动的官方桌面、Host、CLI 和 Harness 的代理配置保持原样。

## Host 与官方后端的系统代理

在 Windows 上，CodexHost 会为自身的 Node 请求补充静态系统代理。启动官方 `codex app-server` 时，Host 会过滤这部分自动补充的 `HTTP_PROXY`、`HTTPS_PROXY` 和 `ALL_PROXY`，由官方后端自行读取系统代理。这样可以避免离线沙箱因继承本地代理端口而反复请求更新防火墙。

启动 Host 前显式设置的代理变量仍会传给官方后端，即使地址与系统代理相同。仅依赖环境变量的命令行工具可能需要单独配置代理。代理设置不会授予沙箱额外的联网权限。

## 在 PowerShell 中启动

设置代理地址和可选例外，等正在运行的任务结束后，**完整退出官方 Codex Desktop**，再从同一个 PowerShell 窗口执行 `codexhost launch`。

```powershell
$env:CODEXHOST_DESKTOP_PROXY_SERVER = 'http://127.0.0.1:8080'
# 可选：以下地址直连，其余适用的请求走指定代理。
$env:CODEXHOST_DESKTOP_PROXY_BYPASS_LIST = 'intranet.example;*.lab.example'
codexhost launch
```

- `CODEXHOST_DESKTOP_PROXY_SERVER`：单个 `http://host[:port]` 或 `https://host[:port]` 地址。可以使用域名、IPv4 或方括号 IPv6，例如 `http://[::1]:8080`。端口可省略；填写时须为 1–65535。允许结尾有一个 `/`。请勿填写账号、密码、路径、查询串或多个代理地址。
- `CODEXHOST_DESKTOP_PROXY_BYPASS_LIST`：可选，用分号分隔 [Chromium 原生绕过规则](https://chromium.googlesource.com/chromium/src/+/HEAD/net/docs/proxy.md#proxy-bypass-rules)。默认保留 Chromium 的回环绕过规则；请勿使用 `<-loopback>`。规则不会与系统例外或 `NO_PROXY` 合并。仅设置名单时不会启用此功能。

这些变量只在当前终端及其子进程中生效。同一终端之后发起的新启动会沿用设置，已经运行的桌面继续使用启动时的配置。若想从专用快捷方式复用设置，可把上面的 PowerShell 命令保存为 `launch-codex-with-proxy.ps1`，再把快捷方式的目标设为 `pwsh.exe -NoProfile -File "<脚本的完整路径>"`。本机进程查看工具可以看到代理地址和绕过名单，请不要在这些参数中放入敏感数据。

## 验证与恢复

- **确认生效**：启动后，在官方桌面发起一次新的网络请求，对照代理服务的连接记录。需要确认流量来自桌面时，核对 Codex Desktop 下 Chromium Network Service 的连接；Codex CLI 或 Host 的代理记录属于各自的网络路径。
- **配置无效**：Launcher 会在新建官方桌面进程前报告变量名和修正提示。若桌面能打开，但经过代理的请求失败，检查代理是否正在监听、地址和协议是否正确。Launcher 不主动探测代理，也不会为此配置直连回退。
- **适用范围**：该设置覆盖遵循 Chromium 代理策略的请求。DNS、UDP、WebRTC 和使用独立网络库的流量需要单独处理。

要恢复原有策略，在启动桌面的终端中清除两个变量（如果用了专用脚本，也移除对应设置），然后完整退出官方桌面再重新启动：

```powershell
Remove-Item Env:CODEXHOST_DESKTOP_PROXY_SERVER, Env:CODEXHOST_DESKTOP_PROXY_BYPASS_LIST -ErrorAction SilentlyContinue
codexhost launch
```
