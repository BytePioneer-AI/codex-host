# Spec Delta

## Purpose

让已配对电脑上的 Agent 在被控电脑所有者授权后，查看并操作该电脑桌面，同时保持被控端的显式授权、工具限制与隐私边界。

## ADDED Requirements

### Requirement: Direct computer control is separate from Agent delegation

The current Agent SHALL use an authorized Peer computer in the current Thread without creating a remote Agent or Thread. Agent delegation rules for remote Threads, Harnesses, and loop prevention SHALL remain unchanged. GUI, terminal, and files SHALL be independently authorized.

#### Scenario: Direct request

- **WHEN** an authorized peer requests desktop state
- **THEN** the current Thread receives the result without delegation

### Requirement: Bounded terminal and file capabilities

When the owner grants terminal or files access to a Peer, the system SHALL enforce command timeouts, bounded output, immediate cancellation on revocation, and authorized roots with symlink-safe path checks. The initial terminal working directory (`cwd`) SHALL resolve inside an authorized root. Commands run with the OS user’s permissions and can access paths outside these roots. This check provides no shell sandbox.

File roots SHALL limit file operations only. Terminal commands run with the OS user's privileges.

#### Scenario: Root snapshot

- **WHEN** a workspace is registered after authorization
- **THEN** its path is not added automatically to the file grant

### Requirement: Owner opt-in on the controlled computer

系统 SHALL 校验钉扎的设备公钥、目标、时间与一次性 nonce。旧授权须重新确认指纹。

被控电脑 SHALL 默认拒绝来自 Peer 的电脑控制请求，仅在其本机所有者显式开启后才声明并提供该能力。Peer 凭据 MUST NOT 修改此开关。关闭后系统 SHALL 立即停止已启动的电脑控制进程并拒绝后续请求。

#### Scenario: Not enabled

- **WHEN** 已配对电脑请求列出被控电脑的电脑控制工具，而被控端未开启
- **THEN** 系统返回未授权错误，且不启动任何电脑控制进程

### Requirement: Native tool forwarding

系统 SHALL 按实时工具定义和授权过滤工具，原生定义优先，仅允许 schema 兼容的别名。请求只允许单跳。截图等图像结果 SHALL 保存为控制端本地文件，结构化响应只包含文件路径与元数据。

#### Scenario: Screenshot from a peer

- **WHEN** 控制端 Agent 调用被控电脑的观察类工具并获得截图
- **THEN** 图片写入控制端本地临时文件，响应返回其路径，被控电脑不保留截图历史

### Requirement: Restriction and privacy boundaries

剪贴板工具 SHALL 要求 GUI 和单独的 `--clipboard` 授权，默认关闭，`--full` 也不包含。暂停 `run_steps`。

被控电脑 SHALL 以策略限制可用工具，默认拒绝结束进程、读取或改写剪贴板、下载或上传文件与执行脚本；策略无法加载时 MUST 拒绝服务而非无限制运行。系统 SHALL 关闭电脑控制进程的遥测，保持其可见的 Agent 光标，并在屏幕锁定、权限不足或进程缺失时返回可区分的错误。

#### Scenario: Denied tool

- **WHEN** 控制端请求被策略拒绝的工具
- **THEN** 系统返回策略拒绝错误，被控电脑状态不变
