# 网络代理

「设置 → 资源管理 → 网络代理」（Codex Desktop 中位于通用设置页的同名分组）为 CodexHost 自身的请求及其启动的 Harness 设置一个 HTTP(S) 代理，不修改系统代理，也不影响其他软件。

## 设置

- **代理地址**：`http://host[:port]` 或 `https://host[:port]`。留空表示清除自定义代理，重启后改用环境变量或系统代理，不等于强制直连。保存时会写明端口，未填写的补为协议默认值（80 或 443），因为 curl 等工具对省略端口的理解不同。不接受账号密码、路径和查询串，因为地址会进入子进程环境变量。不接受 SOCKS，因为 Host 与 Web 自身的请求不支持；代理软件通常同时提供 HTTP 或混合端口。
- **绕过名单**：域名、`*.` 通配、IP 或 CIDR，以逗号分隔，合并进 `NO_PROXY`。`localhost`、`127.0.0.1`、`::1` 始终直连。CIDR 与通配的匹配方式取决于各工具对 `NO_PROXY` 的实现。
- 保存在 `<数据目录>/network-proxy-v1.json`（0600，原子替换）。文件缺失、损坏或地址无效时按未设置处理，不阻止启动。

保存不影响运行中的任务，重启 CodexHost（Host 与 Web）后生效。重启会中断正在运行的本地任务，请等任务完成后再重启。

未保存自定义代理且无待重启提示时，设置页输入框保持留空，底部状态行只读展示当前 Host 实际生效的代理来源与脱敏地址（自定义代理、环境变量、系统代理或直连，自动剥离 URL 中的账号密码）。已保存并应用自定义代理时显示正在使用的地址，并在绕过名单或地址与启动时不同时提示重启生效。

## 优先级

启动服务时由原生 Launcher（`crates/platform/src/proxy_environment.rs`）按顺序选择：

1. 启动环境中已有 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY` 任意一个（含空值）时，以环境变量为准，忽略此设置；macOS／Windows 仍会用静态系统代理补齐其中未设置的变量，例如只设置 `HTTP_PROXY` 时，`HTTPS_PROXY` 可能来自系统代理；
2. 此设置同时填充 `HTTP_PROXY` 与 `HTTPS_PROXY`，不再读取系统代理；
3. macOS／Windows 的静态系统代理。

Launcher 用 `CODEXHOST_APP_PROXY_URL`、`CODEXHOST_APP_PROXY_BYPASS_LIST` 和 `CODEXHOST_APP_PROXY_INHERITED_NO_PROXY` 标记由此设置注入的值。从已运行的 Host 或 Web 重启服务时，仍与标记一致的旧值会先被移除并恢复原来的 `NO_PROXY`，避免旧地址被当成用户显式设置。这些变量是内部标记，不用于配置。

## 范围

- 覆盖读取标准代理环境变量的请求；忽略这些变量的工具仍会直连。
- 官方 Codex 后端会收到此代理，而 Windows 系统代理仍由它自行读取。
- 官方 Codex Desktop 的 Chromium 网络不在范围内，Windows 上见[单独设置](../platforms/windows/desktop-proxy.md)。
- SSH 远程主机使用远程机器自己的设置。
