# Spec Delta

## Purpose

定义预定制桌面壳运行时骨架包的分发、完整性校验、npm 渠道首次图形启动无确认自动拉取、跨版本本地共享缓存复用以及失败回落浏览器的行为契约。

## ADDED Requirements

### Requirement: 图形安装包开箱内置与 npm 轻量化分层分发

macOS 与 Windows 图形安装包 SHALL 直接内置经过品牌定制与安全加固的桌面壳运行时骨架与壳业务代码（含 `shell-version.json` 应用版本元数据），安装后可离线启动无需二次下载：其中 macOS 骨架 MUST 经 Apple Developer ID 深度签名、Hardened Runtime 公证并 staple（正式发布禁止退化为 ad-hoc 签名或跳过公证），Windows 骨架当前以 SHA-256 清单校验分发（待仓库配置 Authenticode 证书后在打包前启用代码签名与验签）。`@codexhost/cli` 各平台 npm 包 MUST 仅携带轻量化壳业务代码与运行时清单元数据，不得将百兆级桌面运行时二进制打入 npm 平台包；Linux 无头归档包继续不内置桌面运行时。

#### Scenario: 通过 DMG 或 Windows 安装器安装后离线启动
- **WHEN** 用户安装 macOS DMG 或 Windows 安装包并在断网环境下启动 `codexhost`
- **THEN** 桌面壳直接使用安装包内置的运行时骨架与壳代码完成启动，不发起网络下载请求

#### Scenario: 安装 npm 平台包不拉取桌面运行时二进制
- **WHEN** 用户在任意平台执行 `npm i -g @codexhost/cli`
- **THEN** 安装过程仅下载 CLI、后台服务与轻量化壳业务代码，不在 npm 安装阶段下载或执行桌面运行时安装脚本

### Requirement: npm 首次图形启动零询问自动下载并跨版本缓存

在图形桌面环境下，通过 npm 安装的用户执行 `codexhost` 或 `codexhost app` 且本地尚未缓存对应版本的桌面运行时骨架时，系统 SHALL 不经交互确认直接输出简洁进度提示，自动从官方镜像源（含国内加速源与 GitHub 源）择优下载匹配平台与架构的预定制骨架包（macOS 为 Apple Developer ID 深度签名、公证并 staple 的骨架，Windows 当前以 SHA-256 清单校验分发），校验字节数与 SHA-256 摘要无误后原子解压至用户共享缓存目录并立即启动桌面窗口。后续 `codexhost` 升级只要声明的运行时版本不变，MUST 直接复用本地缓存而不重复下载。

#### Scenario: npm 用户首次在图形桌面执行启动命令
- **WHEN** npm 用户在 macOS 或 Windows 图形会话首次运行 `codexhost` 或 `codexhost app`，且本地缓存中不存在清单要求的运行时版本
- **THEN** 命令行不阻塞等待用户输入确认，直接展示下载进度并在校验解压完成后自动打开桌面窗口

#### Scenario: 后续频繁升级 codexhost 复用已缓存运行时
- **WHEN** 用户升级到新的 `@codexhost/cli` 版本，而新版本清单声明的桌面运行时版本与本地有效缓存一致
- **THEN** 再次运行 `codexhost` 或 `codexhost app` 直接使用已有缓存启动桌面窗口，零网络下载

#### Scenario: 并发启动共享同一运行时准备过程
- **WHEN** 两个终端在本地尚无运行时缓存时同时运行 `codexhost app`
- **THEN** 系统通过文件锁串行化下载与原子落盘，避免写坏缓存目录，且最终只保留一份完整可用的运行时缓存

### Requirement: 无头环境跳过下载与网络失败平滑回落浏览器

在 SSH、无图形显示或非桌面命令（如 `codexhost web`、`status`、`stop`、CLI 委派）场景下，系统 MUST NOT 触发桌面运行时下载。若图形启动自动下载或摘要校验失败，系统 SHALL 清理半截临时文件、输出明确失败原因，并自动回落至系统浏览器打开本机 Web 会话而不阻塞用户使用；同时提供显式命令支持用户手动预装或重试安装运行时。

#### Scenario: 首次下载断网或校验失败自动回落浏览器
- **WHEN** npm 用户首次运行 `codexhost app` 时网络不可达或下载文件 SHA-256 校验不匹配
- **THEN** 系统删除临时下载产物、提示失败原因，并自动确保后台 Web 就绪后在浏览器中打开会话页面

#### Scenario: SSH 无头环境不触发运行时下载
- **WHEN** 用户在 SSH 会话中通过 npm 安装版运行 `codexhost` 或 `codexhost web`
- **THEN** 系统按既有无头规则输出本机访问链接，不尝试下载桌面运行时骨架包

### Requirement: 运行时骨架包独立生命周期、不可变发布与镜像保留隔离

预定制桌面壳运行时骨架包 SHALL 以独立的不可变运行时版本号（`electron-runtime-v<runtimeVersion>`）发布并同步至 GitHub Releases 与官方镜像源（含国内加速镜像），禁止覆盖已存在的正式骨架 Release 或同名资产（任何变更必须递增修订号如 `-2`）；常规应用发版 MUST 核验下载骨架与 `scripts/release/electron-runtime-config.json` 中锁定的 `sha256` 与 `size` 完全一致。其镜像存储路径与版本标签 MUST 与常规应用版本滚动清理策略隔离，避免高频日常发版误删当前受支持的运行时骨架包。

#### Scenario: 常规应用发版滚动清理不误删活跃运行时包
- **WHEN** 常规应用版本连续发布超过镜像保留窗口上限并执行旧版本清理
- **THEN** 清理任务仅回收过期的常规应用发布包，当前清单引用的桌面运行时骨架包仍完整保留并可正常校验下载
