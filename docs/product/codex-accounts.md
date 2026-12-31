# 账号与额度设置

在 codexhost 的「设置 → 账号」查看与管理本地 Codex 账号及实时额度，并查看其他 Harness 的 `inspectAccount()` 快照与站内认证槽位。当本机 `$CODEX_HOME/config.toml` 使用文件凭据模式（`cli_auth_credentials_store = "file"`，默认）时，Codex 支持自动纳管当前登录、隔离新增账号（设备码 / 浏览器 OAuth / API Key）、非破坏式切号、登出与移除休眠槽，同时完整保留 `$CODEX_HOME` 下的历史 Thread（`state_5.sqlite`）、项目分配、MCP、Skills 与 `config.toml`。非 `file` 存储模式（如 `keyring` / `auto` / `ephemeral`）、存在环境变量覆盖或 SSH 远端场景下，Codex 维持只读单账号展示，不触碰系统 Keychain。用户可以在显式二次确认后手动使用当前 Codex 账号的可用重置卡，也可以显式确认将兼容的本地授权一次性复制到 Pi 的独立 Provider 配置。

本地 `.codexhost-native-accounts` 文件若存在，启动、刷新与多账号管理均不读取、不迁移、不改写或回收。

## Web 跨设备额度

登录 CodexHost 后，打开「设置 → 账号与额度」即可在同一张表中查看本机账号和同一 CodexHost 账号下已配对设备的当前 Agent 额度。可按设备名或 Agent 搜索、切换已用和剩余额度、手动刷新。本机账号保留管理操作，远端记录只读。未登录时仍可管理本机账号。

- 每台设备在本地查询当前 Codex 账号和各 Harness 报告的计费来源，沿用原生周期、重置时间、余额与百分比。远端查询不操作休眠槽、切号、登录或使用重置卡，且不会刷新外部 Harness 凭据。
- 同一订阅合并为一行，列出所有设备来源，额度不累加。对于 Codex，匹配依据是同一 CodexHost 账号范围内的摘要，要求成员邮箱、已知套餐和明确的账号 ID 一致（两端都只返回占位 ID `current` 时，仅对 Plus、Pro、Pro Lite 和 Go 个人套餐，允许用一致且非空的额度周期和重置时间组合代替账号 ID，团队套餐缺少明确 ID 时保留分行）。对于其他 Harness，只要账号返回了具体的邮箱标识，就按 `harnessId`、规范化邮箱、套餐和计费来源标签生成同一账号范围内的 SHA-256 摘要实现跨设备合并；拿不到具体邮箱标识的匿名或仅 API Key 账号按设备分别展示，避免误合并。与本机匹配时，账号页和悬浮球优先显示本机读数；账号页没有可展示的本机额度时，仍单独显示远端读数。
- Web 右侧的额度悬浮球也会展示远端额度。悬浮球和账号页在页面可见时每 12 分钟刷新一次，切回页面时若已到期会补刷，也可以手动刷新。账号页在定时和手动刷新本机 Codex 额度前先确认当前账号。若身份读取失败，保留上次的账号和额度，远端设备仍可独立刷新。
- 暂停本机 Codex 额度探查时，跨设备匹配不会再查询本机额度，无法确认的远端记录单独显示。悬浮球隐藏本机 Codex 后，通过账号范围内的匿名标识同步隐藏同一账号的远端条目。显示偏好不参与额度合并。
- 账号页和悬浮球读取本机账号列表后，并行查询本机和已配对设备的额度。若列表读取失败，仍查询远端。合并前，本机服务与界面都会核对本次查询的账号 ID、邮箱和套餐，避免将切号后保留的旧读数与新账号合并。即使账号 ID 没有变化，账号页也会在邮箱或套餐变化时清除旧额度，并忽略旧请求返回的结果。悬浮球查询期间切换账号或恢复显示隐藏的 Codex 账号时，会用最新条件替换旧请求。离线设备不保留上次的远程读数。设备未升级、不支持查询或校验失败时标为不可用。跨设备结果只在本次查看期间保留。
- Web Server 取当前账号设备目录与已配对节点的交集。远端在已有 Peer 鉴权后，使用账号目录的设备公钥校验绑定账号、来源、目标和刷新选项的短时签名请求，只查询本机。设备间不传递 Agent 登录凭据、原始账号 ID、邮箱、计费来源名称或会话消耗明细。

## 账号列表

页面使用「账号 / 剩余额度（或已用额度）」表格，两个表头居中，额度区域保留两列并共用不绑定周期的表头；下方是「Pi 中的账号」专区。导入 Pi 的入口放在当前活跃账号信息下方的次级行（与「重置卡」同一行），不单独占用「用于 Harness」列。工具栏包含账号总数、隐私脱敏切换、搜索框、已用/剩余切换、全局额度刷新与「+ 添加账号」入口。窄窗口（含 390px 移动端）下每个账号独立排列，两个额度窗口并排并在更窄宽度下纵向堆叠。所有账号行统一使用各自的产品 Logo。工具栏的「账号」数量包含全部 Codex 槽位与外部 Harness 账号，不随搜索筛选改变。

- 在支持单独查询的当前账号或备用账号行尾，点击**刷新额度**只查询该账号一次，无需切换登录或恢复自动探查。成功、失败都保留原来的探查开关。行内显示「刷新中」，拿到新读数后即使数值相同也显示「刷新成功」。查询出错或只返回旧快照时显示「刷新失败」和原因，有旧数据时保留并标为「上次结果」。批量刷新仍跳过已暂停的账号。手动查询 Codex 或外部 Harness 当前账号的额度期间，自动探查开关立即生效。恢复探查会沿用正在进行的手动查询，不重复发起请求。
- Codex 当前账号按账号 ID 查询，备用账号按槽位 ID 查询。分组刷新会跳过正在手动查询的当前账号。外部 Harness 的当前账号使用单个 Harness 的原生额度读取接口，备用账号使用定向槽位查询。仅提供全量查询的旧 Host 或无法单独定位的多个计费来源不提供对应的单行读取入口。

- **Codex 多账号槽位**：
  - 当 Codex 存在多个槽位时，使用与外部 `single-slot` Harness 一致的分组卡片展示：组头提供折叠/展开开关与「更多操作」菜单（添加新账号、刷新、重新登录、退出当前账号）；搜索时自动展开匹配的休眠槽。仅存在单个活跃 Codex 账号时以单行展示并保留「更多操作」菜单；Host 不支持 Codex 多账号（如 SSH 远端返回 `-32078`）时静默呈现为只读单账号行。
  - **当前活跃 Codex 行**保留实时官方额度条（支持 5 小时、日、7 天、月额度与企业 `spend_control` 消费限额，以及共存型 Credits 剩余额度）、倒计时、重置卡抽屉与「使用重置卡」入口、导入到 Pi 入口与暂停/恢复额度探查开关。
  - **休眠 Codex 槽位**展示邮箱/标签、套餐（如有）、上次缓存或按需刷新的额度快照（`cachedCredits` / `cachedQuotaUpdatedAt`，含月额度、Credits 剩余额度及只读重置卡到期明细；无缓存时标注备用状态，不编造 0%），提供「切换」、单槽刷新（仅本地文件型 ChatGPT OAuth 槽位）与二次确认「移除」操作。休眠槽绝不参与后台定时轮询（如悬浮球 12 分钟轮询），仅在用户手动点击单槽刷新、全局刷新或新增休眠槽刚登录完成时，使用槽位现有 `access_token` 发起只读 `GET https://chatgpt.com/backend-api/wham/usage` 查询（可用重置卡 > 0 时附带 best-effort 重置卡到期查询），严格不调用 `refresh_token` 也不改写槽位 `auth.json`；遇到 HTTP 401 时保留旧快照、标记凭证已过期并提示“凭证已过期，切换后刷新”，批量刷新复用 60 秒内的成功快照，手动单槽刷新绕过已有的成功快照，同时保留并发请求合并和 `auth_expired` 的 60 秒缓存；遇到 429 时保留旧快照并遵守 `Retry-After`（缺省时默认 60 秒冷却）；遇到网络错误、超时或 Cloudflare 拦截时仅保留旧快照且不设跨调用冷却。
  - **未登录状态**下若存在已保存的 Codex 槽位，仍支持直接切换回任一已保存槽位、移除槽位或通过「+ 添加账号」登录。
  - **「+ 添加账号」弹窗**将 Codex 排在外部 Harness 之前，支持设备码、浏览器 OAuth 与 OpenAI API Key 登录；当已有活跃 Codex 账号时默认以 `addAsNewSlot: true` 在隔离临时 `CODEX_HOME` 中新增休眠槽，零中断当前账号。进行中的浏览器授权与设备码登录在「打开授权页 / 打开验证页」旁提供「复制链接」，可将本次登录地址粘贴到本机任意浏览器完成授权；浏览器剪贴板写入不可用或被拒绝时回退到兼容复制命令，仍失败时按钮显示「复制失败」。
  - 当 `config.toml` 配置了非 `file` 存储模式或进程存在 `OPENAI_API_KEY` / `CODEX_API_KEY` / `CODEX_AUTH_TOKEN` / `CODEX_ACCESS_TOKEN` 覆盖时，Codex 区域与弹窗给出可读提示，且不影响当前活跃行的只读额度展示、重置卡与导入 Pi 入口。
  - 遇到外部客户端写冲突（`-32089`）时展示二次确认条，用户确认后携带 `force: true` 重试；切号或退出若中断了运行中的原生 Codex 任务，状态栏会提示已中断的任务数。
  - **切号生效方式**：Standalone Web 与本地控制台在活跃 Codex 登录变化后自动无重载刷新；Codex Desktop 在活跃 Codex 登录态真正变化（切号、登出活跃槽、首次或覆盖登录成功）后短暂提示并自动重载窗口，休眠槽增删及外部 Harness 操作不触发窗口重载。

- 工具栏「已用/剩余」与刷新之间有眼睛图标按钮，默认显示完整邮箱；点击后整页（账号表、「Pi 中的账号」专区、导入对话框，以及悬停提示和辅助技术名称）把邮箱本地部分的中间替换为固定 4 个 `*`，保留前后各两位与完整域名（如 `zh****ng@163.com`；本地部分 4 位及以下只保留首尾各一位），非邮箱名称不变。这只是显示层处理，不改变搜索（仍按真实邮箱匹配）、导入请求或任何存储数据；状态仅在当前页面保持，重新打开设置页恢复显示。
- 主标题显示完整邮箱或账号名称，单行省略并可悬停查看完整身份；Agent 名称、真实套餐与「Codex 当前」标记作为次级信息，不显示本地 `CODEX_HOME` 路径。
- 搜索按邮箱、账号名称、Agent 或套餐筛选整个列表，仅在两类账号都不匹配时显示一个空状态。Codex 按 Host 返回顺序在前，其他 Harness 通常按稳定的 Harness ID 顺序排列，Antigravity CLI 固定放在这些 Harness 的最后；不按剩余额度或当前状态重排。
- 每条额度进度条独立显示类别与周期。仅排列真实返回的窗口，按 5 小时 → 日 → 周／7 天 → 月 → 未知周期排序，同周期保持上报顺序。每行最多两个：Cursor 的 Auto 与 API 月额度并排，Kimi 的 5 小时额度与周额度同样并排，不按通用/模型范围强制拆成两行。只有一个窗口（包括额外行的单项窗口）时横跨两列，不保留空窗口占位。超过两项时继续换行，不挤入账号信息。不为缺少的窗口补成已用 0% 或剩余 100%；不冒充全账号总额度，也不合并或丢弃重复报告。
- 默认按「剩余」展示，也可切换为「已用」，表头同步说明口径。进度条和数字使用相同口径，风险颜色仍按已用比例判断：70% 起警示，90% 起强调。
- 每个窗口在百分比旁显示弱化的倒计时，最多两个单位：超过一天为 `6d17h`，不足一天为 `4h54m`，不足一小时为 `14m`。下方右对齐显示本地时间 `09/15 10:08`；悬停和辅助技术可读取包含年份、时区的完整重置时间。无有效重置时间时不编造日期或倒计时。
- 页面本地每分钟及重新获得焦点时更新倒计时，不重新查询 Host、不重建账号行。到点只显示「待刷新」，不会自动把额度设为 100%；关闭设置后停止计时。
- Codex 当前额度来自官方 `account/rateLimits/read`（兼容 5 小时、日、7 天、28–31 天月额度、`spend_control.individual_limit` 消费限额及 `credits` 点数余额）。正数 Credits 余额按千分位取整展示（如 `62,104`），`unlimited: true` 显示「无限额度」，共享工作区池（`balance: null`）显示「可用」，无 Credits 或余额 ≤ 0 时隐藏；仅有 Credits 余额而无百分比窗口时直接展示剩余额度，不编造百分比。加载、读取失败、暂无数据分别展示；失败可重试，未知数据不按 0% 处理。页面关闭后的响应不会更新页面。
- Codex 套餐类型来自官方当前身份。`prolite` 按当前产品对应关系高亮显示为 Pro 5x，`pro` 高亮显示为 Pro 20x；Plus、Team 等保持普通标签，`unknown` 不显示。5x/20x 是展示层映射，不改变协议原值。官方接口不提供订阅续期时间，因此不显示续期日期。

菜单栏 / 任务栏的当前 Codex 额度展示保持现有行为。独立 Web 应用另在视口右侧边缘提供可收起、可上下拖动的「账号额度悬浮球」，复用相同的只读账号额度接口展示当前 Codex 与其他 Harness 的剩余额度。有效的百分比额度窗口按周期配对显示双圈：外圈取最短周期（有 5 小时窗口时即 5 小时），内圈优先取 7 天窗口，没有 7 天窗口时退最长周期；两圈不会取同一窗口，周期未知的窗口不占外圈。同一周期恰好两个窗口时按详情顺序双圈；只有一个窗口或同一周期有三个及以上窗口时，单圈显示最紧缺窗口；其余窗口留在弹窗明细。仅有预付费余额时显示余额。弹窗内每个账号可单独开关「在悬浮球显示」，隐藏的账号收进弹窗底部折叠区，可随时恢复；全部账号隐藏时保留一个中性管理球作为恢复入口。当存在两个及以上稳定账号时，弹窗内支持通过每行左侧拖拽手柄（或键盘空格加方向键）自定义悬浮球圆环的展示顺序，并在弹窗底部提供「恢复默认排序」一键还原；隐藏或暂时未返回的账号会保留原有顺位，新增账号按默认规则排在自定义顺序之后。被隐藏的账号不参与被动额度探测（初始拉取、12 分钟轮询、切回可见刷新），手动刷新与重新启用会照常探测。页面可见时每 12 分钟自动刷新，关闭设置后及点击弹窗刷新按钮（显式传 `refresh: true` 绕过 Host 15 秒缓存）时更新；瞬态 RPC 失败保留已有额度且不推进刷新时间戳；显示开关、停靠位置、逐账号显隐与自定义排序偏好保存在当前浏览器的 `localStorage`，悬浮球可在弹窗底部隐藏或在「设置 → 外观 → 侧边栏与会话」重新开启。Host 强制刷新外部 Harness 账号缓存后会通知悬浮球只读补拉（该通知触发的补拉不传 `refresh: true`）；设置页打开或页面不可见期间到达的通知延后到关闭设置或页面重新可见时补拉一次。

## Codex 额度与外部 Harness 发送

ChatGPT 登录的 Codex 订阅额度耗尽时，Desktop 在 Renderer 中用两道账号级布尔门禁用 Composer 提交：账号额度门和 reserve `hardBlocked`。API Key 登录不经过这两道门。它们是界面上的订阅额度预检，不是协议限制；外部 Harness 的 `turn/start` 由 Host 路由，不会发到官方后端。

因此在单个 Composer 选中外部 Agent、Adapter 就绪且没有 codexhost 自身的提交阻塞时，`renderer-codex-usage-gate.ts` 只把该 Composer 对这两道门的订阅快照投影为 `false`，继续走原生提交链路。不写账号、atom 或额度查询缓存；旁路生效期间只隐藏该 Composer 内的 Codex 额度横幅，恢复原生状态时还原其显示样式。外部新草稿的创建入口还按该草稿身份保留 Harness transport Model，避免原生备用额度模式将它降级成 `gpt-reserve`；不修改账号的 reserve 状态或官方 Codex 的降级行为。其他 Composer、Codex 路径和空输入、附件、运行中等其他原生限制不受影响。外部 Harness 的真实额度与错误由其自身处理。切回 Codex、Composer 移除或扩展卸载时恢复实时原生结果。

门按其 selector 实际读取的字段识别，不依赖压缩名或 hook 序号。兼容直接 `[store, atom]` 订阅及 Desktop 26.928 的 readonly signal adapter / lazy snapshot wrapper：以成对的订阅 effect 和原生快照一致性验证 wrapper，限量重放 readonly 布尔 selector 的依赖以识别间接 reserve 门；拒绝循环依赖、追踪型 render、混合门和快照不匹配。Desktop 26.1002 的 Account 门可读取 reserve `active` 作为豁免，并同时由 submit owner 和编辑器到 owner 之间的子组件订阅；这些订阅按组件分别投影。每次重试从 React 当前已提交树重新发现作用域，包括 alternate 切换后才挂载的子组件；无法确认当前作用域时恢复原生限制。释放时分别恢复 subscriber 与 React instance 原来的 getter，不把 wrapper 替换成另一个函数。无法唯一识别时保留原生限制，并在 Agent 控件悬停提示中说明。升级后的诊断步骤见 [Desktop 更新兼容性诊断手册](../operations/codex-desktop-upgrade-diagnosis-playbook.md#检查-codex-额度门)。

### 原生 Codex 的独立 Provider

原生 Codex 也可以使用与官方订阅额度无关的 custom Provider。Renderer 通过同一 Host 的 `config/read` 核验有效配置，要求非官方 HTTP(S) endpoint，以及显式独立 bearer、环境 Key 或 `requires_openai_auth=false`。`openai`、`cc-switch-official`、Host 的外部投影 Provider、官方 endpoint 和未知配置保留原生额度门。不根据 `gpt-*` 模型名或 ChatGPT 登录状态猜测 Billing Source，也不重置或伪造官方额度。

已有 Thread 先通过同一 Host 的 `thread/read` 核验真实 `modelProvider` 与工作目录 `cwd`，并按该目录读取 `config/read`，避免把新 Thread 的默认 custom 配置用于历史官方 Thread；历史 Thread 不会因默认 Provider 改变而迁移，缺少可核验 `cwd` 时保守保留原生额度门。新草稿的额度豁免绑定当前 Composer 的草稿身份与已确认工作区，工作区缺失、切换、过期或同 Host 多草稿无法唯一关联时保守保留原生额度门，不退回全局配置证明独立推理。判定缓存绑定 Host 客户端、Thread 或草稿身份与工作区。文档可见且原生 Composer 进入视口后，每 5 秒自动复核。切到后台或移出视口时停止定时复核并撤销旧判定，重新可见时按当前目标立即核验。定时复核只在判定变化时更新额度门，不重绘 Agent 选择器或读取交接按钮的布局。同一目标的已确认结果在最多 5 秒的复核期间保持，避免周期性撤销额度隔离而闪烁。返回官方配置、读取失败或复核超时立即撤销；Host/Thread/草稿切换、ownership 加载/错误及切换中不复用旧结果。Composer 移除和扩展卸载清除定时器，过期响应不能恢复旧投影。Renderer 状态只保留布尔判定，不保存凭据。空输入、附件等其他提交限制不变。独立 Provider 自身的额度或认证失败仍由真实后端处理。

额度隔离成功的 Composer 同时隐藏其原生「Codex 和工作使用额度已用完」横幅。`renderer-native-provider-usage-banner.ts` 只识别该 Composer 内 `aside[role="status"]` 的已提交 React 祖先中明确的 `banner.banner_type`（`rate_limit_reached` 及套餐前缀），不按翻译文案、模型名或 CSS 压缩类名隐藏。局部 MutationObserver 在绘制前处理原生节点替换及样式重写，不等待下一 animation frame。其他警告与未知横幅保持原样；隔离撤销、Composer 移除或扩展卸载时恢复原来的可见性与样式。账号设置与额度入口继续展示真实官方余额。

使用独立代理凭据时可保留 `requires_openai_auth=true` 和官方账号展示，官方已用额度不会因此变成可用。此判定复用已有组件局部额度门适配，无法识别门控形态时保留原生限制，不能仅凭独立 Provider 判定绕过。

## 其他 Harness 的只读账号额度

统一列表中展示 Grok Build、agy（Antigravity）、Claude Code、Cursor、Devin、Kimi Code、Qoder、DeepSeek Harness（DSH）、WorkBuddy（国际版与国内版）、ZCode 和 Pi 当前原生认证可读取的真实额度或预付费余额。导入 Pi 的入口位于账号信息下方，不单独占列；原生管理边界保留在账号信息的说明中。这不是多账号管理：不提供添加、删除、切换、设为默认或重置卡操作，也不修改 Codex 当前账号。搜索和已用/剩余切换作用于所有行，工具栏刷新按钮重新查询两类额度。各 Harness 独立并行查询，任一有效结果返回后立即显示，不等待其他 Harness；全局刷新期间同样逐项恢复。

- 仅在返回有效额度窗口或预付费余额时显示账号。API Key 或第三方 Provider 不自动代表存在套餐额度；未登录、无可用数据或查询失败时不显示占位行。Host 按 Harness 缓存完成的账号检查结果 15 秒，关闭后立即重开设置页可复用该短期结果；工具栏「刷新额度」显式绕过缓存，刷新后不复用上一份账号额度，避免退出或改变认证后展示旧账号。缓存被强制刷新后（工具栏「刷新额度」，或 CLI 的 `codexhost harness account list --refresh` / `codexhost harness recycle --refresh-account`），Host 向已连接的 Desktop 与 Web 发送 `codexhost/harness/accounts/changed`；已打开的账号页静默补拉一次：不清空已展示的列表、不显示刷新态、请求不传 `refresh: true`，也不允许刷新原生凭据；整个读取失败时保留已展示的列表，单个 Harness 检查失败时沿用既有规则移除该 Harness 的行，不展示过期身份。单行刷新期间收到同一 Harness 的变更通知时，设置页会合并通知，在请求结束后只同步该 Harness 的登录状态和额度。账号已切换时清除旧身份的读数，同一账号查询失败则保留上次结果。普通读取（复用缓存或缓存过期后的静默重查）不发通知，因此通知不会引发下一次强制探测；关闭设置页后不再补拉。
- 左侧展示各 Harness/供应商的产品 Logo；主标题优先显示邮箱或可识别名称，Harness 名称和套餐作为次级信息。没有账号身份时以 Harness 名称为主标题，不重复名称或显示「当前登录账号」，不会猜测邮箱。邮箱按列宽省略，悬停可查看完整身份。不记录或展示账号快照更新时间；原型中的示例套餐不作为真实数据来源。预付费余额没有套餐上限或重置时间，因此只显示 Provider 返回的金额和币种，不编造百分比。
- Pi 在配置了 DeepSeek API Key 时显示该 Provider 报告的预付费余额。`models.json` 中带 API Key 和 base URL 的自定义 Provider 会向该站点自己的 `GET /v1/usage` 查询 sub2api 钱包或 Key 额度；只有响应明确给出币种和非负可用金额时才显示。供应商主机为 `open.bigmodel.cn` 或 `api.z.ai`（智谱）时改查该站点自己的 `GET /api/monitor/usage/quota/limit`：`Authorization` 使用原始 Key 不带 Bearer，投影 Coding Plan 的 5 小时窗口（主额度）与周窗口、月度工具调用次数（附属窗口），响应 `success: false`（无 Coding Plan）或无有效窗口时不显示。Key 只发送给用户配置的站点且不跟随重定向。一个 Pi 可报告多个 Billing Source，Host 最多投影八个独立账号行。
- Pi 的单行刷新按 Adapter 提供的 `billingSourceId` 定向查询。其他来源暂时失败或后来恢复，都不会改变查询范围。旧版本未提供来源标识时，即使只显示一行，也不提供单行刷新。请求期间来源被移除、地址或凭据发生变化时会丢弃旧响应。成功只更新该来源，保留其余行和原缓存期限。
- DeepSeek Harness（DSH）优先按 `auth` 相同顺序读取官方 API Key 的预付费余额，不包括 DSH 调用目录中的项目 `.env`：`$DSH_HOME/.credentials.yaml`（默认 `~/.dsh`）的 `refs.DEEPSEEK_API_KEY`，其次进程环境变量 `DEEPSEEK_API_KEY`，最后 `$DSH_HOME/.env`。API Key 只向 `GET https://api.deepseek.com/user/balance` 发送且不跟随重定向；如果进程环境或 `$DSH_HOME/.env` 的 `DEEPSEEK_BASE_URL` 不是官方 HTTPS 地址，或 DSH 主目录、默认 Web profile 中存在会覆盖 Provider/凭据的 `cordis.patch.yml`，则不查询且不回退到浏览器账号，避免把自定义 Provider 的凭据发给 DeepSeek。未配置任何 `DEEPSEEK_API_KEY` 时，若 `$DSH_HOME/.credentials.yaml` 存在符合 DSH v1 的官方平台授权（`records["deepseek-account-platform/default"]`，`kind: grant`、`issuer: https://platform.deepseek.com`），且 `cordis.patch.yml` 未修改 `deepseek-account` 服务或平台域名/请求头，则按 DSH `account/getBalance` 协议向 `GET https://platform.deepseek.com/api/v0/users/get_user_summary` 发起只读查询（携带 `x-dsh-auth-token` 与客户端元信息头、64 KiB 响应上限、不跟随重定向，失败或 401/40003 时不改写本地凭据文件），按币种合并充值钱包（`normal_wallets`）与赠金钱包（`bonus_wallets`）。两条链路均不启动 `dsh` 进程或模型 Turn：每个有余额的币种各一行，全部为 0 时保留第一项显示 0；同一余额同时供设置页「账号与额度」、右侧额度悬浮球（`QuotaFloatingOrb`）和 DSH 会话对话框的额度胶囊复用（`balance()` 缓存最多 30 秒刷新一次）。
- WorkBuddy 国际版与国内版（`workbuddy` / `workbuddy-cn`）只读查询当前桌面端 `.info` 凭据对应的剩余 Credits 余额，不刷新或写回原生凭据。`.info` 只通过原生 WorkBuddy Electron 子进程（`ELECTRON_RUN_AS_NODE`）解密读取，主进程不解析或落盘明文 Token；文件需为普通文件且不超过 16 MiB，`CODEBUDDY_AUTH_FILE_PATH` 可显式覆盖路径。个人版按原生 `getPersonalUsage` 并行拉取资源摘要、付费包与免费包三源（任一源请求失败或缺少 `data` 即整体失败；摘要缺少 `Packages` 时与原生一致按空包列表处理；付费/免费包分页最多 10 页 × 200 条，超出上限时与原生一致截断且不影响取自已校验摘要的余额），剩余积分取资源摘要 `Packages` 中正数 `CycleRemainCapacity` 之和；国内版纯免费账号跳过付费包查询（设置页显式刷新仍核对）。企业版查询 `/v2/billing/meter/get-enterprise-user-usage`，按 `limitNum - credit` 计算剩余额度，`limitNum: -1` 展示为无限额度。只向固定官方 origin（`https://www.workbuddy.ai` / `https://www.workbuddy.cn`）发送且不跟随重定向，401 时仅重新读取本地 `.info` 一次，不刷新 Token；同一账号文件 60 秒内复用最近一次尝试结果（显式刷新、账号文件变化或在途请求除外），`.info` 指纹变化立即清空旧账号读数。显式刷新失败时，若同一账号仍有可用读数，WorkBuddy 在账号快照中附带 `freshness: "cached"`。设置页标为上次结果，重新查到相同余额也算成功。余额以 `currency: "credits"` 投影为 `balance()` / `accountBalance`，由设置页、额度浮球、Web 会话额度弹窗和 Desktop 会话额度胶囊共用，不推断为美元。
- Cursor 使用原生 OAuth 凭据读取 DashboardService 的 Auto 与 API 月度比例和账期结束时间。凭据跟随 CLI 当前存储：明文 `auth.json`、macOS 钥匙串 `cursor-access-token`、Windows 默认的 `auth.dpapi`（`CURSOR_CLI_WINDOWS_CREDENTIAL_MANAGER=1` 时改为凭据管理器）、Linux `secret-tool` 的 `cursor-credentials`。API Key 与内存凭据模式不读取无关的已保存 OAuth。Devin 以 CLI 自身使用的 `GetUserStatus` 和 `devin auth login` 保存的登录，向 credentials.toml 中的 `api_server_url` 查询邮箱、套餐及日、周额度和重置时间；仅 quota 计费展示，遵守套餐隐藏的窗口，credits/ACU 计费以及设置了环境变量 Key 覆盖时不展示。同一额度通过 `credits()` 缓存显示在 Devin 会话的对话框额度胶囊中，每个登录最多每分钟刷新一次。Kimi Code 读取 coding usages；设置页刷新额度时，原生 Token 过期或接口返回 401 时通过原 refresh token 刷新并更新原生凭据文件；CLI 维护接口（`harness account list` / `harness recycle --refresh-account`）不刷新、不写回原生凭据。Qoder 通过 SDK `getUsageInfo()` 与 `accountInfo()` 读取套餐 Credits、身份以及共享资源包；不会把 Session 累计消耗冒充账号额度。
- Grok Build 在没有可用的 xAI OAuth 凭据且检测到统一版 CLI 的 Cursor OIDC 登录时，通过 Grok 自身的 `grok usage --json` 读取套餐、周或月用量和重置时间，供账号页、额度浮球和对话框共用。禁止刷新凭据的维护或通知查询不启动统一版 CLI，仅在原生登录文件未变时复用最近一次有效读数，最长保留 12 分钟且不跨重置时间。原生 CLI 返回后再次核对登录文件；通过原生 CLI 切换登录后，旧额度不能继续用于对话框。回合结束后异步刷新额度。若有更新的账号查询正在进行，则等它完成后再通知对话框读取已更新或失效的额度，不延迟回合结束。账号检查和对话框共用同一份统一版额度。同一登录下的并发请求共用正在执行的用量查询。Host 复用账号快照前检查登录文件版本；原生 CLI 切换登录后，已打开的对话框也会收到额度变更通知。Windows 通过系统自带的 Windows PowerShell 创建独立的作业对象，确保命令退出或取消时清理其子进程。如果系统策略禁止创建作业，则不启动用量查询。任一入口发起的最新主动查询失败时都会清除旧读数，切换账号时，原生凭据一生效就丢弃旧账号的待返回结果，即使随后保存活动账号索引失败也不会沿用旧额度。仅接受成功且完整的套餐数据；命令失败、比例无效或周期已过期时不显示推测值。不会把 Cursor 登录凭据发给 xAI。
- 旧版 Grok Build 复用原生 xAI OAuth 认证和 billing 查询，展示周期、重置时间及产品用量。短暂读取或解析认证文件失败时，对话框保留上次成功取得的旧版额度。设置页查询时并行读取原生 CLI 使用的 `/v1/settings`，以其中的 `subscription_tier_display`（如 X Premium）作为套餐名，最多等待 2 秒，失败、超时或字段无效时只省略套餐，不影响身份和额度；对话框额度轮询不发起该请求。不将其他 issuer 的 Token 发到 xAI。套餐使用比例优先读取 `creditUsagePercent`；省略时按原生规则使用旧版套餐额度 `monthlyLimit` / `used`，没有正数套餐上限但有可识别的周/月周期及有效重置时间时，按原生零用量语义展示已用 0% / 剩余 100%，保留账号行。请求失败、空配置或异常用量字段不补成 0%；不使用 `onDemandCap` / `onDemandUsed` 的按需消费金额替代套餐比例。显式配置 `XAI_API_KEY`、`GROK_API_KEY` 或 `GROK_TOKEN` 时保守地不展示保存的 OAuth 账号。此页展示 Harness 账号额度，不判定某个 Thread 的逐模型凭据或实际 Billing Source。
- agy 执行原生 `usage --output-format stream-json`（CLI 1.5.22+），由 CLI 静默认证并展示实际模型组与窗口。认证或网络失败、旧版 CLI 不支持该子命令时，额度读取失败并沿用缓存与退避规则，不回退到可能打开浏览器授权页的 `--print=/usage`；登录仍由用户在原生 CLI 中发起。当前该输出不提供账号邮箱或套餐，以 Harness 名称为主标题。agy Thread 的输入框额度以当前模型所属的模型组为主额度（模型 ID 首段如 `claude`、`gpt`、`gemini` 出现在组名中即归属该组），其他组作为附属窗口保留；切换模型后立即更新，无匹配组时回退到账号级排序。
- Claude Code 使用 Agent SDK 0.3.220 的 `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET()` 主动查询，并通过 `accountInfo()` 读取身份。仅投影 `rate_limits_available` 为真且有效的套餐窗口，包括原生返回的模型独立窗口；不将 session Token、会话花费或额外用量金额混为额度百分比。当前不展示 `extra_usage` 金额。旧 SDK/CLI 不支持该实验性操作时不展示。
- Claude Code 配置了非官方 HTTP(S) `ANTHROPIC_BASE_URL` 与 `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_API_KEY`（读取进程环境及 `$CLAUDE_CONFIG_DIR/settings.json` 的 `env`，`settings.json` 优先）时，会向该站点自己的 origin 发起只读查询（不向官方 Anthropic 域名发送，也不跟随重定向）：供应商主机为 `open.bigmodel.cn` 或 `api.z.ai`（智谱）时改查该站点自己的 `GET /api/monitor/usage/quota/limit`（`Authorization` 使用原始 Key 不带 Bearer，投影 Coding Plan 的 5 小时窗口与周窗口、月度工具调用次数；`success: false` 或无有效窗口视为空），并跳过座位与 Key 配额端点；其余站点优先读取 `GET /quota-api/seats`（`object: "key_seats"`，最多投影八个绑定号及其 5 小时/7 天/模型独立窗口），无绑定号或接口不可用时回退到 `GET /v1/me/quota`（`object: "api_key_quota"`，仅在存在明确正数美元上限时投影窗口百分比或剩余美元余额，不限额、已过期或响应格式不符时不展示）。命中自定义 Provider 额度时直接返回，不再额外启动短命 Claude CLI 进程；对话框额度胶囊同步复用同一缓存，最多每 60 秒按需刷新一次。超时、网络/流断连、HTTP 408/429/5xx 等瞬态失败不会锁死冷启动种子，也不会触发原生 SDK 回退，而是按退避间隔（15s → 30s → 60s）自动重试；仅在站点与凭据身份未变时保留对话框已有额度/余额缓存，若配置已切换为其他站点或凭据则先清空旧账号缓存再退避；设置页显式查询遇到瞬态失败仍返回空列表，不展示过期账号行。未配置 `ANTHROPIC_BASE_URL` 或指向官方 Anthropic 域名（如 `https://api.anthropic.com`）时，清空旧自定义缓存并走原生 SDK 查询官方订阅额度；配置了非官方自定义 `ANTHROPIC_BASE_URL` 但未提供兼容额度响应（如 401/404、空响应、不限额、已过期，或未配置 API Key）时，清空旧缓存并返回空列表，不回退到原生 SDK 查询官方订阅额度（已命中过自定义额度后的后台定时刷新继续按 60 秒间隔重查）。
- ZCode 同时报告 Start Plan 与当前个人 Coding Plan 两种原生用量，各为一行。单行刷新只查询选中的套餐，另一套餐暂时不可用或恢复后仍然如此。旧版本未提供来源标识时隐藏单行刷新按钮。Start Plan 复用权益判定的余额接口，按每条授予的已用 / 总 Token 数展示窗口（最紧缺的在前）；一次性授予的截止时间不是周期重置，不显示重置倒计时。个人 Coding Plan 只在 Desktop 当前选择为该家族个人套餐时，用其旧版 API Key 或项目令牌向该家族业务域名的配额接口查询 5 小时池、周池与月度工具调用，响应后复核账号身份；`enc:v2:os:` 凭据只复用本 Host 进程已缓存的系统密钥，不主动弹钥匙串。设置页新鲜查询与对话框额度胶囊（60 秒冷却缓存）复用同一编排，不发起模型 Turn，不写回凭据。细节见 [ZCode Adapter](../harnesses/zcode/zcode-harness-integration.md#账号用量显示)。
- 查询不需要已有 Thread，不发起 Model Turn；Claude SDK 检查使用空输入流、无工具且不持久化 Session，并在成功、失败、超时后关闭检查进程。Broker 路径转发同一个只读能力。账号与额度查询在独立队列中按序执行，不阻塞同一连接上的会话请求。

公共数据链路是 `HarnessAdapter.inspectAccount()` / `inspectAccounts()` → `codexhost/harness/accounts/sources` / `codexhost/harness/accounts/inspect` → 设置页；旧 Host 仍可回退到聚合的 `codexhost/harness/accounts/list`。客户端在 `inspect` 请求中声明 `includeSnapshotMetadata: true` 后，Host 才会在 `account` 和 `accounts[]` 中返回可选的缓存标记 `freshness` 和计费来源标识 `billingSourceId`。未声明支持的客户端和聚合列表沿用原有字段。旧 Host 拒绝新参数时，普通读取可以使用旧参数重试，定向查询不会改为查询全部来源。`inspectAccounts()` 只用于一个 Harness 同时报告多个 Billing Source，兼容字段 `account` 始终保留第一项。渐进式与聚合路由共享同一份按 Harness 的 15 秒缓存和在途请求；允许与禁止刷新凭据的读取分别缓存，禁止方可以读到允许方强制刷新后的快照，反之不成立。账号快照只有可展示身份、套餐、额度或余额及可选的缓存标记和来源标识，无凭据、原生路径或原始 SDK 对象；Host 不直接依赖具体 Adapter。仅查询当前 Host 已加载插件，单插件失败或超时不会阻断其他账号的返回与展示。

CLI 读取的是同一份快照：`codexhost harness account list [<harness>] [--refresh [true|false]]` 只读，不改变、切换或登录任何账号，不写回凭据（账号探测不刷新原生令牌），也不列出官方 Codex 账号（仍使用既有官方账号入口）。`--refresh` 绕过 Host 缓存并广播上述通知，只有支持强制探测的 Adapter 会绕过自身冷却，其余按原生状态返回。`codexhost harness recycle [<harness>] [--refresh-account]` 在回收外部 Harness 空闲会话后执行同样的强制刷新；官方 Codex 的会话与账号都不在回收范围内。两者都只作用于本机 Host，路由与权限见[外部客户端](../architecture/external-clients.md#harness-账号与空闲会话回收)。

## 手动导入到 Pi

- 入口有两处。① 仅 Codex 与 Grok 行在账号信息下方的次级行（与「重置卡」同一行）显示 Pi 小标签，其他账号（如 Claude Code）不渲染任何入口：未复制时为虚线「导入到 Pi」按钮，已复制时为实线标签，显示 Pi 中的入口名 `name/…` 和对勾，悬停显示入口名与状态；点击已复制的标签会展开下方专区并定位到对应记录。② 「Pi 中的账号」专区标题右侧的「导入账号」按钮，打开同一个对话框，并以单选列表列出全部可导入的当前登录，默认选中尚未复制的账号；已复制过的账号标注「已导入为 `name/…`，可再新增一个入口」。对话框里查看来源、模型入口名称、新增范围与风险；未确认不写入，成功后在同一对话框提示一次“新开的 Pi 会话即可选用，无需重启；已打开的会话没看到时重新打开即可”。切换来源时，若用户未手动改过入口名，则按新来源重新生成默认名。默认入口名让人能看出账号：某个 Provider 的第一个账号用 `codex` / `grok`，之后的账号用 `codex-<邮箱前缀>`（如 `codex-alice/…`），仍冲突或没有邮箱时用 `codex2`、`codex3`…；Pi 里同一 Provider 可以并存任意多个账号，各占一个入口。名称须为 1–48 位小写字母、数字或连字符，以字母开头。
- 只支持经过字段/客户端校验的 Codex 文件型 ChatGPT OAuth 和 Grok xAI OAuth。API Key、钥匙串型 Codex 登录及 Claude Code 等来源暂不导入；不兼容或目标不可用时不显示入口。来源账号改变后提交旧来源标识会被拒绝，必须重新刷新并确认。
- Pi Adapter 在所配置 Pi 的用户目录（支持 `PI_CODING_AGENT_DIR`）写入独立 `auth.json` 条目和 `extensions/codexhost-account-<name>/` 扩展、非敏感导入记录。通过安装的 Pi 原生认证存储锁协调写入，复用该安装的 OAuth 刷新和模型传输实现。不覆盖内置名称、已有凭证、模型配置或本功能创建的同名入口；名称冲突应换名；导入前通过 Pi 离线模型目录检查已启用扩展注册的可用入口。外部扩展未来也可能注册名称，用户应选择未占用的新名称。
- 支持通过 Pi 官方安装器或 npm 安装的 Pi。官方安装器管理多个版本时，账号管理和导入使用启动器当前选定的版本。导入要求该版本提供原生 Provider 和 AuthStorage 模块。生成的扩展引用导入时的模块路径。迁移安装或升级后若原路径失效，可用同一来源账号重新导入，更新凭据并让扩展引用当前版本的模块。导入过程不安装依赖、不登录、不刷新 token，也不进行收费模型探测。
- 下方「Pi 中的账号」专区仅在 Pi 可作为目标时出现，与账号表使用同一种卡片：每条记录展示来源账号（沿用来源标记）、来源 Agent、Pi 中的入口 `name/…`、“已复制”和复制时间（不显示“已验证/未验证”，因为目前没有任何来源可判定调用是否成功），行内提供「重新导入」「移除」。来源账号不是当前原生登录（换了账号、退出或改用 API）时，记录照常保留，不显示任何警告或提示，只是不再提供「重新导入」，仍可「移除」。没有记录时显示引导文案。不重复展示额度，已有 Pi 配置不自动认领；用户在 Pi 中改写或删除某条导入凭据后，该记录不再属于本功能：它直接从列表中消失，不显示任何状态文案；凭据若仍在则按普通 Pi 登录展示。本功能不会自动删除遗留的扩展目录，也不在界面上提示，交由 Pi 原生管理。元数据读取失败的条目同样跳过，不影响其余记录。
- 导入时若检测到 Pi 活动版本已切换，本次写入会中止，刷新后可重试。重新导入会先更新扩展和导入记录，最后保存凭据。如果 Host 意外退出或回滚失败，只要凭据仍归本功能管理，扩展内容与本次切换前或切换后的版本完全一致，重启后仍可重试或移除。切换完成后只认领新版本的扩展。
- **降级 CodexHost 前**，请确认旧版能识别当前 Pi 安装。官方安装器管理的版本、将 `pi-ai` 提升到与 `pi-coding-agent` 同级的 npm 安装，都可能让旧版无法列出或移除已成功导入的账号。若不希望在 Pi 中保留这些凭据，请先用当前版本移除副本。若重新导入曾中断或回滚失败，也请先重试或移除受影响的条目。
- 降级后列表中消失的副本仍可能保存在 Pi 中。请恢复到能识别该安装和导入记录的 CodexHost 版本，在「Pi 中的账号」中核对并移除不再需要的副本。
- 升级后若缺少导入所需的 Provider 模块，只要 Pi 的认证存储和锁仍可用，仍能查看和移除 CodexHost 管理的导入项。此时隐藏「导入账号」和「重新导入」，移除最后一项后隐藏专区。未找到 Pi、无法识别安装目录或没有 Pi 用户目录时也隐藏专区。
- 专区标题是「Pi 中的账号」，标题旁有一句用途说明；点击标题可收起或展开整张列表（默认展开，仅在当前页面保持），收起时仍保留「导入账号」按钮。一张列表列出 Pi 的 `auth.json` 里的全部登录：codexhost 导入的记录排在前面（有「重新导入」「移除」）；Pi 原有的登录收在下方的「Pi 自有配置 N」折叠条里，**默认收起**，展开后只读显示，无任何按钮。OAuth 条目按其访问令牌自身的签发方与 client id 识别供应商（与 Codex/Grok 导出校验的是同一对常量），识别出的条目显示与上方账号表一致的供应商 Logo，与用户给 Pi 入口起的名字无关；同一签发方的其他应用、API Key 及无法识别的条目保留中性 Pi 标记，不猜测供应商。折叠状态只存在于当前页面，重新打开设置页恢复收起。没有 Pi 原有登录时不显示折叠条。Pi 原有登录显示账号标签和「Provider · 类型（OAuth / API Key / 其他）」；账号标签只在能从 OAuth 访问令牌里本地解出邮箱时才有，否则以 Provider 名作标题。另外读取 `models.json`：其中自带 `apiKey` 的自定义 Provider 也一并列出（类型记为 API Key，`name` 与 Provider 名不同时作为标签），仅在 `models.json` 配置而凭证仍在 `auth.json` 的按 Provider 名合并，不重复成两行。不显示凭证值或过期时间，不联网、不查额度。环境变量和扩展自行管理的登录不在其中。Pi 中完全没有登录时才显示引导文案。
- 在「Pi 中的账号」确认移除时，Pi Adapter 会在认证存储锁内核对入口的来源账号和导入时间。若同名条目已变更，移除会中止，请刷新列表后重新确认。移除仅清理本功能拥有的 Provider 扩展、凭证条目和记录，保留其他配置及用户追加的文件，不退出来源账号、不撤销服务端授权。新建 Pi 会话会启动新的 Pi 进程并读取最新配置，无需重启 codexhost；已打开的会话持有自己的进程，可能仍保留旧配置。
- 复制不是持续同步，也不增加额度。两端自行刷新同一 refresh token 可能互相影响登录；实际 Billing Source 遵循 Provider 规则。“已复制”不表示凭证或模型仍然可调用。“重新导入凭证”也需确认，仅允许同一来源账号更新本功能仍然拥有的入口；来源不是当前登录时不提供。换账号无需移除旧入口，直接为新账号新增一个入口即可，旧账号的入口继续保留。
- 浏览器契约仅包含来源标识、标签、Provider 类型、导入状态，以及其他登录的 Provider 名称、类型、可选的账号标签与识别出的供应商。源 Adapter 的 `credentialExport` 与目标 Adapter 的 `credentialImports` 只在后端交换授权；Codex 原生来源由 Host 的 Codex 模块提供。`codexhost/harness/credential-imports` 不接收 token 或路径，异常不转发 SDK 原始信息。没有跨 Host/SSH 的凭证搬运。

## 重置卡

有重置卡快照时，在 Codex 行的账号信息下显示「重置卡 N 张」入口，点击可展开最近到期时间以及接口提供的逐张到期清单；不单独占用表格列，没有可用重置卡时隐藏入口，也不推断为零张。额度重置时间与重置卡到期时间是两类独立信息。

当当前 Codex 账号存在可用重置卡（`availableCount > 0`）时，在「设置 → 账号」的重置卡详情区以及独立桌面/Web 会话额度弹窗的重置卡行提供「使用重置卡」操作：

- 操作需显式二次确认（设置页使用模态确认弹窗，会话额度弹窗内使用内联确认条），提示消耗 1 张重置卡且不可撤销；提交期间禁用防连点，Host 按账号并发互斥。
- 统一通过 `codexhost/codex/reset-credits/consume`（带 `idempotencyKey`）执行：主路径调用官方 `codex app-server` 的 `account/rateLimitResetCredit/consume`；仅当旧版 `codex` 返回 `-32601` 或 `-32600`（`unknown variant`）时，自动降级读取本地文件型 ChatGPT OAuth 凭据（`$CODEX_HOME/auth.json`）直连官方重置卡接口（10 秒超时、不跟随重定向、不做 `refresh_token` 刷新）。
- 消耗接口返回（`reset` / `nothingToReset` / `noCredit` / `alreadyRedeemed`）后，Host 立即强制刷新 `account/rateLimits/read` 并返回/同步最新额度与剩余张数快照；所有认证失败、权限不足、限流或超时均返回脱敏错误码与可读提示，不向浏览器暴露凭据或原始认证头。

## 官方认证与本地文件槽位

本地 Codex 多账号复用统一 `codexhost/harness/auth` 接口（`harnessId: "codex"`，`mode: "single-slot"`），以 `<dataDir>/auth-slots/codex/` 串行锁与 `0o700`/`0o600` 原子文件保存原始 `auth.json` 字节，磁盘 `$CODEX_HOME/auth.json` 始终是当前活跃账号的唯一权威拷贝。仅支持 `cli_auth_credentials_store = "file"`，不触碰系统 Keychain；切号时按序中断活跃原生 Turn、保存旧槽额度与最新 `auth.json`、停启官方 `codex app-server` 并校验生效身份，失败时自动回滚并广播 `account/updated` 与 `account/rateLimits/updated`。

Desktop 原生 `account/login/*` 和 `account/logout` 仍由官方后端处理；官方认证完成后，设置页与本地槽位索引同步更新当前身份与额度展示。

SSH 维持远端原生只读单账号，不传输本地凭据，也不开放远端 Codex 多账号写操作。

## 用量浮窗

用量浮窗不重复展示 5 小时和 7 天额度；额度继续由专属额度入口展示。

用量浮窗只展示会话用量指标，不显示账号身份；没有可展示的用量数据时隐藏入口。当前 Codex 账号身份可在 Agent 选择入口的悬停提示和设置 → 账号中查看。

## 实现与验证

- `packages/host-runtime/src/account/codex-auth.ts`：本地文件型 Codex 多账号槽位控制器（`CodexAuthController`）、原子切号、隔离新增登录、冲突保护与休眠槽按需只读额度刷新调度。
- `packages/host-runtime/src/account/codex-wham-client.ts`：只读 `chatgpt.com/backend-api/wham/usage` 与二段重置卡到期查询、官方对齐请求头、传输层重试与 Cloudflare 拦截识别。
- `packages/host-runtime/src/account/codex-account-control.ts`：当前官方身份的只读投影。
- `packages/host-runtime/src/account/codex-reset-credits.ts`：Codex 重置卡官方 RPC 消耗、`-32601` HTTP 降级与错误脱敏。
- `packages/host-runtime/src/native-account-host.ts`：本地当前身份读取。
- `packages/host-runtime/src/native-account-observer.ts`：原生认证后更新显示身份（兼容 ChatGPT 与 API Key）。
- `packages/renderer-extension/src/settings/accounts-page.ts`：身份、额度、Codex 多槽位切换与导入入口挂载。
- `packages/renderer-extension/src/renderer-settings-lifecycle.ts`：Codex Desktop 宿主在活跃 Codex 账号变化后触发窗口重载。
- `packages/renderer-extension/src/settings/credential-imports.ts`：Pi 导入标签、来源选择对话框与「Pi 中的账号」专区。
- `packages/adapters/pi/src/pi-credential-imports.ts`：Pi 原生存储和导入配置所有权管理。
- `packages/host-runtime/src/credential-imports.ts`：通过公共 Adapter 契约路由后端凭证转移。
- `packages/renderer-extension/src/settings/accounts-list.ts`：统一账号行、Codex 分组槽位与重置卡数量展开。
- `packages/renderer-extension/src/settings/account-privacy.ts`：邮箱中间位遮挡（覆盖活跃槽与休眠槽）。
- `packages/renderer-extension/src/settings/accounts-usage.ts`：额度窗口分列、额外具名额度和重置卡详情。
- `packages/renderer-extension/src/settings/accounts-reset-time.ts`：紧凑重置时间与页面本地倒计时。
- `packages/adapters/zcode/src/account-quota.ts`：ZCode Start Plan 与个人 Coding Plan 的只读账号用量查询、合并与缓存。
- `packages/renderer-extension/src/settings/harness-accounts.ts`：其他 Harness 只读账号查询状态。
- `packages/host-runtime/src/harness-accounts.ts`：公共只读账号聚合与校验。
- `packages/shared-contracts/src/harness-accounts.ts`：浏览器安全的只读快照与请求契约。
- `packages/renderer-extension/src/settings/accounts.css`：明暗主题、分组竖轨及 390px 窄窗口布局。
- `apps/web-ui/packages/client/ui-codexhost/src/client/QuotaFloatingOrb.tsx`：独立 Web 可自由拖动与四边吸附半收起的账号额度悬浮球、统一展开列表、弹窗与刷新控制。
- `packages/renderer-extension/test/settings/codex-multi-account.test.ts` 与 `packages/host-runtime/test/codex-auth.test.ts`：Codex 多账号前后端聚焦单元测试。
