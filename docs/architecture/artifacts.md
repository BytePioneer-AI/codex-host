# Artifacts（持久化产物系统）

Artifacts 为 CodexHost 提供独立于会话生命周期的持久化交付物体系，支持文档（`document`）、结构化图表（`diagram`）与离线多文件网页原型（`web`）的创建、版本对比、划词/元素批注回传、工作区 `.md` 同步、交互卡片升格与双通道公网在线分享。

## 定位与与交互卡片的边界

- **Artifacts（`codexhost artifact`）**：用于需要持续审阅、多版本迭代、跨会话检索、导出或公网分享的完整交付物（设计/规格文档、长报告、架构/流程图、完整多文件 HTML 原型），持久化存储于独立 SQLite + CAS，删除或归档会话不会丢失产物。
- **会话内交互卡片（`codexhost ui`）**：用于当前回合内的一次性结构化交互（方案可视化决策对比、表单/参数计算器、临时交互展示）；静态 HTML 交互卡片支持在顶栏一键升格（Promote）为持久化的 `web` 产物。

## 架构与所有权边界

| 层 | 负责 | 关键边界 |
| --- | --- | --- |
| `packages/shared-contracts/src/artifacts*.ts` | 浏览器安全的 Zod 契约、错误码、RPC 方法名与 `codexhost://artifact/<id>` 链接解析 | 零 Node/Electron/Harness 依赖，经 `@codexhost/shared-contracts/artifacts` 子路径导出 |
| `packages/mapping-store/src/artifacts-*.ts` | `artifacts.sqlite` 元数据、SHA-256 CAS 内容寻址、版本与批注台账、分享记录台账 | 乐观锁（`baseVersion`）、追加式历史回滚、30 天软删回收站；清空回收站不级联删除 `artifact_shares`，确保远端分享仍可撤回 |
| `packages/host-runtime/src/artifacts/` | 业务服务、Control HTTP 路由、`codexhost artifact` CLI、私有 `codexhost-artifacts` Skill 与首轮轻提示 | 私有 Skill 提示仅通过 ClientChannel 会话注入，对原生 Codex Desktop 零污染；草稿批注对 Agent 严格不可见；工作区 `.md` 同步经 `realpath` 严格限定在项目根内 |
| `crates/launcher` | 透传 `codexhost artifact` 子命令 | 不持有协议或业务语义 |
| `packages/web-server/src/artifacts/` | Web RPC 网关、历史流事件投影、附件安全导出与独占公网分享服务 | 仅 Web Server 持有账号 JWT 换票与自带 Cloudflare 凭据（Agent 永远不可见）；附件下载强制 `attachment` + `nosniff` + `no-store` |
| `apps/web-ui/packages/client/ui-codexhost/src/client/artifacts/` | 会话内卡片、右侧栏/全屏产物库共用 `ArtifactViewer`、视觉对比舞台、攒批批注与分享 UI | 本地 `web` 产物通过离线打包 `srcdoc` 运行于 `sandbox="allow-scripts"`（无 `allow-same-origin`，不挂主站可执行预览路由）；零 `ui-style-allow`、零内联 `<svg>` |
| `services/account-worker` & `services/artifacts-share-worker` | 官方分享短效令牌签发（`POST /v1/share-token`）与隔离域名公网路由（`share-api.chost.dev` + `*.chost.page/*`） | Ed25519 JWKS 离线验签 + D1 `user_id` 强归属 + 私有 R2 逐请求验权 + 每日 03:00 UTC 自动回收 |

## 存储模型与版本语义

- **元数据库与内容寻址**：每台 Host 在数据目录下维护独立 `artifacts.sqlite`（`artifacts`、`artifact_versions`、`artifact_files`、`artifact_stream_events`、`artifact_comments`、`artifact_shares`）及按 SHA-256 去重的 CAS 对象目录，临时文件写入后原子重命名。
- **并发与回滚**：更新操作校验 `baseVersion`，冲突返回带最新版本号的 `VERSION_CONFLICT`；恢复历史版本采用追加式新建版本（`vN+1`），保留完整审计轨迹。
- **回收站**：软删除的产物保留 30 天，支持随时恢复或彻底清除。

## Agent 接口与触发规则

- **CLI**：Agent 通过 `codexhost artifact create|update|read|list|delete|comments|reply|resolve` 操作产物，自动复用当前会话上下文绑定 `sourceThreadId` / `roomId` / 项目作用域。
- **私有 Skill**：Host 在独立 ClientChannel 启用且未禁用时，向 `<codexhost_skills>` 注入 `codexhost-artifacts` 轻提示；正文规则遵循实质性门槛，新建实质性交付物后不在对话中重复粘贴全文，迭代修改默认使用 `artifact update` 原地升版。

## Web 交互能力

- **双容器单 Viewer**：会话流内渲染带纯 CSS 介质缩微标本的单层紧凑卡片与行内 `codexhost://artifact/` 链接；桌面宽屏新建 `v1` 产物时自动展开右侧栏；右侧栏与左侧全局「产物库」共用同一 `ArtifactViewer`。
- **介质与对比**：
  - `document`：大纲 TOC、极轻就地纯 Markdown 编辑（含并发冲突 `DiffBlock` 保护）、红绿行级文本对比、可选工作区 `.md` 双哈希双向同步。
  - `diagram`：Mermaid / SVG 被动渲染、缩放平移与源码查看。
  - `web`：离线沙箱多文件 `srcdoc` 预览、亮/暗主题热同步、视口宽度预设（自适应 / `1280` / `768` / `390`）、运行时报错捕获一键带入输入框交 Agent 修复。
  - **视觉对比**：`web` 与 `diagram` 对比态在顶栏切换为 `vN → vM` 双版本选择器，提供 **左右并排**（宽屏默认）与 **滑动卷帘**（窄栏默认，rAF 写入 CSS 变量实现 60fps 拖拽）双形态。
- **攒批批注闭环**：文档支持划词批注，图表与网页支持点选坐标/元素落 Pin；批注先以当前会话专属的 `draft` 状态挂入输入框顶部胶囊，随用户消息发送成功后原子标记为 `sent` 并结构化交付 Agent 修订，Agent 或用户可核销为 `resolved`。
- **离线本地导出**：未登录状态下全量可用，支持按类型导出 `.md`、自包含 `.html`、`.svg`、`.png` 与 `.zip`。

## 双通道公网在线分享与安全约束

### 1. 官方托管通道（`*.chost.page`）

- **登录与归属**：需登录 CodexHost 账号；`web-server` 按需向 `account.chost.dev/v1/share-token` 换取 15 分钟短效 Ed25519 JWT（`aud: "codexhost-artifacts-share"`，`sub: userId`），云端 D1 绑定 `user_id`，所有列举、原地更新、子域管理与撤回均严格校验归属。
- **默认配额与限制**：单包 `<= 10 MiB`、`<= 128` 文件；单账号最多 `50` 条活跃分享、累计 `100 MiB`（更新按差额计，撤回/过期即释放）、最多认领 `3` 个专属子域；有效期必选 `7 / 30 / 90` 天（默认 `30` 天）。
- **随机短链与自定义地址**：
  - 默认分配 10 位随机子域 `https://<slug>.chost.page/`；
  - 支持在「设置 → 产物分享」第一组认领/释放专属子域（或在分享弹窗首次发布时顺手自动认领，3–32 位 DNS 标签、拦截保留词与跨账号抢注），并在分享弹窗切换「自定义地址」自由组合 `https://<customSubdomain>.chost.page/<customPath>/`（路径留空表示子域根路径，最多 3 段、64 字符；访问无尾斜杠自动 `301` 补齐尾斜杠以保证多文件相对路径正确解析）。
- **访问控制与隔离**：每条分享（及不同账号的子域）强制 `noindex/nofollow`、`Cache-Control: no-store`、`connect-src 'none'`、`frame-ancestors 'none'`、`worker-src 'none'`。开启访问码时生成 8 位随机码仅展示一次（云端仅存 PBKDF2-SHA256 哈希），访客经无脚本解锁门禁（按 `slug:IP` 限流）获取 24 小时 HttpOnly Secure Cookie：根目录分享使用 `/__chost_unlock` 与 `__Host-chost_share`（`Path=/`），自定义路径分享使用 `/<customPath>/__chost_unlock` 与 `__Secure-chost_share`（`Path=/<customPath>/`）并按 `slug + auth_epoch` 校验，确保同子域下多条路径互不串通。
- **更新、撤回与清理**：原地更新保持链接不变；撤回或重置访问码立即递增 `auth_epoch` 使旧 Cookie 失效，公网返回 `410` 并释放对应自定义路径；每日 `03:00 UTC` Cron 自动清理已撤回/过期及被覆盖旧修订的 R2 对象，7 天后清理墓碑行。

### 2. 自带 Cloudflare 通道

- 免 CodexHost 登录，用户在「设置 → 产物分享」配置个人 Cloudflare Account ID 与 API Token（仅存于本机 `web-server`，对前端脱敏、对 Agent 不可见）。
- 通过 Cloudflare Workers Static Assets Direct Upload 部署至用户自有 `*.workers.dev`，V1 仅支持公开访问与手动撤回删除 Worker。
