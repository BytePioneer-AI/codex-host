# Artifacts（持久化产物系统）

Artifacts 为 CodexHost 提供独立于会话生命周期的持久化交付物体系，支持文档（`document`）、图表与白板（`diagram`）、离线交互网页（`web`）、结构化数据（`data`）与视觉图片（`image`）五类产物的创建、版本对比、批注修订、工作区文件双向同步、本机应用直开、项目知识册浏览与双通道公网在线分享。

## 定位与交互卡片的边界

- **Artifacts（`codexhost artifact`）**：用于需要持续审阅、多版本迭代、跨会话检索、导出或公网分享的完整交付物（设计/规格文档、长报告、流程图、Excalidraw 白板、交互网页/React 原型、结构化数据表、PDF/Office 成品与视觉图片），持久化存储于独立 SQLite + CAS，删除或归档会话不会丢失产物。
- **会话内交互卡片（`codexhost ui`）**：用于当前回合内的一次性结构化交互（方案可视化决策对比、表单/参数计算器、临时交互展示）；静态 HTML 交互卡片支持在顶栏一键升格（Promote）为持久化的 `web` 产物。

## 架构与所有权边界

| 层 | 负责 | 关键边界 |
| --- | --- | --- |
| `packages/shared-contracts/src/artifacts*.ts` | 浏览器安全的 Zod 契约、5 类介质与扩展名白名单、错误码、RPC 方法名与 `codexhost://artifact/<id>` 链接解析 | 零 Node/Electron/Harness 依赖，经 `@codexhost/shared-contracts/artifacts` 子路径导出 |
| `packages/mapping-store/src/artifacts/` | `artifacts.sqlite` 元数据、SHA-256 CAS 内容寻址、版本与批注台账、分享记录台账 | 乐观锁（`baseVersion`）、追加式历史回滚、30 天软删回收站；清空回收站不级联删除 `artifact_shares`，确保远端分享仍可撤回 |
| `packages/host-runtime/src/artifacts/` | 业务服务（含用户手动新建 `createUser`、本机打开/定位 `openLocal`）、Control HTTP 路由、`codexhost artifact` CLI、渐进披露私有 `codexhost-artifacts` Skill（`SKILL.md` + `references/`）与首轮轻提示 | 私有 Skill 提示仅通过 ClientChannel 会话注入，对原生 Codex Desktop 零污染；草稿批注对 Agent 严格不可见；工作区双向同步经 `realpath` 严格限定在项目根内且支持无损二进制文件 |
| `crates/launcher` | 透传 `codexhost artifact` 子命令 | 不持有协议或业务语义 |
| `packages/web-server/src/artifacts/` | Web RPC 网关、历史流事件投影、附件安全导出与独占公网分享服务 | 仅 Web Server 持有账号 JWT 换票与自带 Cloudflare 凭据（Agent 永远不可见）；附件下载强制 `attachment` + `nosniff` + `no-store`；远程/中继访问自动禁用 `openLocal` |
| `apps/web-ui/packages/client/ui-codexhost/src/client/artifacts/` | 会话内预览卡片、右侧栏/全屏产物库共用 `ArtifactViewer`、项目知识册视图、WYSIWYG 富文本编辑、官方 Excalidraw 白板、离线 React/JSX 沙箱、PDF/Office/数据/图片阅读器、攒批批注与分享 UI | 本地 `web` 产物通过离线打包 `srcdoc` 运行于 `sandbox="allow-scripts"`（无 `allow-same-origin`，严禁外网请求）；零 `ui-style-allow`、零内联 `<svg>` |
| `services/account-worker` & `services/artifacts-share-worker` | 官方分享短效令牌签发（`POST /v1/share-token`）与隔离域名公网路由（`share-api.chost.dev` + `*.chost.page/*`） | Ed25519 JWKS 离线验签 + D1 `user_id` 强归属 + 私有 R2 逐请求验权 + 每日 03:00 UTC 自动回收 |

## 存储模型与版本语义

- **元数据库与内容寻址**：每台 Host 在数据目录下维护独立 `artifacts.sqlite`（`artifacts`、`artifact_versions`、`artifact_files`、`artifact_stream_events`、`artifact_comments`、`artifact_shares`）及按 SHA-256 去重的 CAS 对象目录，临时文件写入后原子重命名。
- **并发与回滚**：更新操作校验 `baseVersion`，冲突返回带最新版本号的 `VERSION_CONFLICT`；恢复历史版本采用追加式新建版本（`vN+1`），保留完整审计轨迹。
- **工作区双向同步**：支持绑定项目目录内的本地文件（如 `.md`、`.html`、`.svg`、`.mmd`、`.excalidraw`、`.csv`、`.json`、`.pdf`、Office 及图片等），无冲突时支持自动双向同步，双边并发修改时弹出冲突合并保护（保留/拉取/覆盖/交由智能体合并）。
- **绑定文件的磁盘占用**。在支持写时复制的 macOS 和 Linux 同卷文件系统上，绑定或同步成功后，入口文件与对应的 CAS 快照可共享数据块。Host 校验克隆内容后才原子替换快照。项目文件的原地编辑或删除不会改变已保存的版本。跨卷、文件系统不支持或校验失败时保留独立快照。仅归入项目的未绑定产物不触碰项目文件。
- **回收站**：软删除的产物保留 30 天，支持随时恢复或彻底清除；仅移除产物库记录，不删除项目目录内的本地原文件。

## Agent 接口与用户手动创作

- **CLI**：Agent 通过 `codexhost artifact create|update|read|list|delete|comments|reply|resolve` 操作产物，自动按扩展名推断介质类型并复用当前会话上下文绑定来源会话、群聊与项目作用域；其中 `delete` 按归属自动分流：绑定了工作区本地文件的产物直接取消注册（不进回收站、绝不触碰磁盘原文件），CodexHost 自托管产物移入 30 天回收站。
- **渐进披露私有 Skill**：Host 在独立 ClientChannel 启用且未禁用时，向 `<codexhost_skills>` 注入紧凑轻提示，并托管精简的 `SKILL.md` 及按需读取的 `references/{diagrams,web-offline,comments-and-revisions}.md`。
- **用户手动新建与页内协同**：产物库提供统一创作输入条与 6 类直达入口，支持用户直接通过 `codexhost/artifacts/createUser` 秒建空白 Markdown 文档或空白 Excalidraw 白板并进入编辑/绘制态，同时在空白页内提供素雅起草条，可随时手写/手画或一句话委派智能体直接写回当前产物并实时热刷新。

## Web 交互能力

- **多视图产物库与流体动效**：支持画廊、按项目、按会话与「项目知识册（左树右读）」四类视图，带多维筛选、多选批量操作与 0 数据首屏引导工作台；画廊点击卡片通过原生 Web Animations API 从源卡片坐标展开至全屏阅读器（底层画廊常驻保留滚动位与缩略图缓存），筛选切换采用 FLIP 平滑重排。
- **项目归属**：新建产物或将对话卡片提升为产物时，Host 将来源会话的项目目录写入 `projectPath`。旧产物缺少路径时，产物库按 `originThreadId` 查找来源会话。首屏会话列表加载后，若来源会话尚未列出（例如已归档或在后续分页中），产物库按需读取会话摘要。同一次打开期间，每个缺失的来源只查询一次。按项目分组、筛选和项目知识册共用补齐后的归属，不改写历史记录。重新分配后，项目目录可用时，缺少路径的产物随当前项目更新。项目目录暂不可用、来源已不存在或明确无项目时，缺少路径的产物显示「未关联项目」。已有路径的产物保留原归属。读取、绑定、同步和本机打开文件使用创建时的工作目录。已分配项目但项目目录暂不可用时，已知工作目录仍可用于文件绑定和同步。旧记录未单独保存工作目录时，仍按原项目路径同步。
- **五类介质阅读、编辑与对比**：
  - `document`：Markdown 排版阅读（含阅读态改动蓝竖线、GFM 语义 Callout、动态章节面包屑与固定大纲 TOC）、所见即所得富文本/源码/分栏编辑、CJK/Latin 词级与行级 Diff 步进对比、原生离线 PDF 阅读器（复用 `pdfjs-dist`）以及纯 TypeScript OOXML 预览（`.docx` / `.pptx`）。
  - `diagram`：Mermaid / SVG 缩放平移与视觉对比，以及按需懒加载的官方 `@excalidraw/excalidraw` 全功能白板（兼容标准场景 JSON 与简化骨架语法，内置拉丁字体子集，支持版本保存与 SVG/PNG 导出）。
  - `web`：离线沙箱多文件 `srcdoc` 预览，内置离线 React 19 运行时与纯 TypeScript JSX/TSX 转译器（`connect-src 'none'`），支持亮/暗主题热同步、视口预设、运行时报错一键发回会话，以及左右并排 / 滑动卷帘视觉对比。
  - `data`：`.csv` / `.tsv` / `.xlsx` / `.xls` / `.json` / `.yaml` / `.toml` / `.xml` 结构化表格排序检索、数值统计、JSON 树与字段级 Diff 对比。
  - `image`：`.png` / `.jpg` / `.webp` / `.gif` 缩放检视与交互式前后对比滑杆。
- **批注与「问智能体」闭环**：文档支持正文划词批注与高亮定位，图表/网页支持坐标落 Pin；支持「先存草稿」攒批发送与「添加并发送」一键直达（来源/当前/新建会话），并支持选段直接问智能体。
- **本机直开与离线导出**：本机访问时可通过 `codexhost/artifacts/openLocal` 用系统默认软件打开或定位原文件，远程和手机端可下载。按需导出所选版本，只生成下载文件，不写回项目、不创建产物或新版本。
  - Markdown 支持 Word、PDF、Markdown 和离线网页。图表支持 SVG、PNG 和离线网页，Mermaid 与 Excalidraw 可另存源文件。
  - 网页可下载原文件 ZIP，或把预览支持的本地资源打包成单个 HTML。导出时，若本地 React 模块无法解析、需要内嵌的媒体读取不完整或媒体总量超过 12 MiB，则停止下载并提示失败。离线打开时仍在沙箱中运行，不连接 Host。数据文件（旧版 `.xls` 除外）也可下载为自带原文件的离线查看页。
  - 图片保留原件下载。JPEG 可转 PNG，PNG 可转白底 JPEG，WebP 可转这两种静态图片。GIF 保留原件以免丢失动画。
- **公网分享成品打包**：分享发布对全格式做离线自包含打包（零外网 CDN）——Markdown 导出为独立阅读页、React `.jsx`/`.tsx` 与内联 JSX 预编译并附带离线 React 运行时、`.excalidraw`/`.mmd`/`.svg` 输出经安全净化的高清矢量图与可缩放平移看图壳、`.csv`/`.tsv`/`.xlsx`/`.json`/`.yaml` 输出可搜索排序的成品表格与折叠树。

## 双通道公网在线分享与安全约束

### 1. 官方托管通道（`*.chost.page`）

- **登录与归属**：需登录 CodexHost 账号；`web-server` 按需向 `account.chost.dev/v1/share-token` 换取 15 分钟短效 Ed25519 JWT（`aud: "codexhost-artifacts-share"`，`sub: userId`），云端 D1 绑定 `user_id`，所有列举、原地更新、子域管理与撤回均严格校验归属。
- **默认配额与限制**：单包 `<= 10 MiB`、`<= 128` 文件；单账号最多 `50` 条活跃分享、累计 `100 MiB`（更新按差额计，撤回/过期即释放）、默认可认领 `1` 个专属域名（可通过 `SHARE_ACCOUNT_MAX_SUBDOMAINS` 调整）；有效期必选 `7 / 30` 天（默认 `30` 天）。
- **随机短链与自定义地址**：
  - 默认分配 10 位随机子域 `https://<slug>.chost.page/`；
  - 支持在「设置 → 产物分享」认领/释放专属域名（或在分享弹窗首次发布时自动认领，3–32 位 DNS 标签、拦截保留词与跨账号抢注），并在分享弹窗切换「自定义地址」组合 `https://<customSubdomain>.chost.page/<customPath>/`（访问无尾斜杠自动 `301` 补齐尾斜杠以保证多文件相对路径正确解析）。
- **访问控制与隔离**：每条分享（及不同账号的子域）强制 `noindex/nofollow`、`Cache-Control: no-store`、`connect-src 'none'`、`worker-src 'none'`；HTML 等常规资源强制 `frame-ancestors 'none'`，PDF（`application/pdf`）放宽为同源 `frame-ancestors 'self'` 以支持内嵌预览，SVG（`image/svg+xml`）强制下发无脚本 `sandbox` CSP（`script-src 'none'`）。开启访问码时默认生成 4 位小写去歧义随机码（如 `k6sh`），支持用户自定义 4–16 位字母数字或一键随机刷新，发布后也可在分享弹窗内直接切换 `公开` ↔ `访问码` 或在线改码（云端仅存 PBKDF2-SHA256 哈希，大小写不敏感并兼容历史 6/8 位码；改码或切换权限立即递增 `auth_epoch` 作废旧 Cookie）；访客经无脚本解锁门禁（按 `IP + slug` 5 分钟滑动窗口防爆破限流，失败超过 10 次返回 `429 Too Many Requests`，成功解锁后清空计数）获取 24 小时 HttpOnly Secure Cookie：根目录分享使用 `/__chost_unlock` 与 `__Host-chost_share`（`Path=/`），自定义路径分享使用 `/<customPath>/__chost_unlock` 与 `__Secure-chost_share`（`Path=/<customPath>/`）并按 `slug + auth_epoch` 校验，确保同子域下多条路径互不串通。
- **更新、撤回与清理**：原地更新保持链接不变；撤回或重置访问码立即递增 `auth_epoch` 使旧 Cookie 失效，公网返回 `410` 并释放对应自定义路径；每日 `03:00 UTC` Cron 自动清理已撤回/过期及被覆盖旧修订的 R2 对象，7 天后清理墓碑行。
- **管理后台与动态配额**：`account.chost.dev/admin` 复用管理员鉴权与短效 Ed25519 Admin JWT（`aud: "codexhost-artifacts-share-admin"`，经 `ARTIFACTS_SHARE_SERVICE` 代理）提供全站产物/专属域名治理、一键强制下架/收回、全局与单人配额覆盖（`share_global_settings` / `account_quota_overrides`，优先级：单人覆盖 > 全局 D1 > 环境变量 > 默认值）以及可选的 Cloudflare GraphQL/REST 实时资源用量监控面板。

### 2. 自带 Cloudflare 通道

- 免 CodexHost 登录，用户在「设置 → 产物分享」配置个人 Cloudflare Account ID 与 API Token（仅存于本机 `web-server`，对前端脱敏、对 Agent 不可见）。
- 通过 Cloudflare Workers Static Assets Direct Upload 部署至用户自有 `*.workers.dev`，支持公开访问与手动撤回删除 Worker。
