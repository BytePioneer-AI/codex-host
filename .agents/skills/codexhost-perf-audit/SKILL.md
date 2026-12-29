---
name: codexhost-perf-audit
description: 对 codexhost 做只读性能与交互流畅度巡检：结合静态反模式扫描与真实 Chrome CDP 点击/滚动/拖拽压测，定位页面打开慢、HTTP/1.1 6 连接池队头阻塞、热路径强制回流与未异步化的公网/CLI 探测，输出带证据的优先级清单。用于“扫一下性能”“检查哪些页面慢”“排查交互卡顿”“新功能上线前做性能体检”；不用于单元测试或 Desktop 更新兼容审计。
---

# codexhost 性能与流畅度巡检

将“排查卡顿 / 扫描性能隐患”变成**带实测证据的优先级清单**。默认只读，不修改业务代码；用户确认修复后再按零文件重叠拆分成独立 PR 实施。

规范与可复用原语的唯一事实来源见 [`docs/development/performance-and-responsiveness.md`](../../../docs/development/performance-and-responsiveness.md)；隔离环境启停、清理与原生 macOS `WKWebView` 压测见 [`codexhost-isolated-testing`](../codexhost-isolated-testing/SKILL.md)。

## 巡检模式选型

- **局部 diff / 新功能体检**：先跑 Pass 1（针对改动目录或指定页面），若涉及 UI 交互或页面加载，再针对受影响页面跑 Pass 2。
- **全仓定期体检**：Pass 1 全量静态扫描 + Pass 2 全量页面冷/热点击与核心交互压测。

---

## Pass 1：静态反模式扫描

用 `rg` 扫描目标范围（默认 `apps/web-ui/packages/client`、`packages/renderer-extension/src`、`packages/web-server/src`、`packages/host-runtime/src`），每条命中都必须读上下文核实是否为真实生产路径，避免误报：

1. **HTTP/1.1 6 连接池扇出风险**：
   - 搜索设置页、侧栏页和启动期组件中对数组做无界 `Promise.all(...map(...))` 发起 RPC 或 `fetch` 的调用点。
   - 检查高频只读 RPC 是否已在 `packages/web-server/src/ch-client-gateway.ts` 的 `READ_ONLY_DEDUPE_METHODS` 中去重。
2. **切 Tab 失忆与缓存失效漏洞**：
   - 检查页面 `mount()` / React `useEffect` 是否仅在局部状态存慢数据（卸载即清空，热切重跑）。
   - 检查缓存是否误把令牌/凭据写入 `localStorage`、是否遗漏手动刷新（`refresh: true` / `force: true`）或写操作失效路径。
3. **服务端假异步与同步阻塞**：
   - 检查 SWR 读路径是否在返回缓存**之前**就同步触发重型磁盘/SQLite/CLI 扫描而未 `yieldToEventLoop()`。
   - 检查本地持久化校验是否在循环中顺序执行 `open` / `read` 而非先 `stat()` 并行快检。
4. **公网探测阻塞与远程媒体泛滥**：
   - 搜索直接挂在挂载路径上的公网请求、无 `loading="lazy"` / `IntersectionObserver` 的列表 `<img>` / `new Image()` 批量加载，以及未落盘缓存的代理资产接口。
5. **交互热路径回流与未降噪观察者**：
   - 搜索 `scroll`、`pointermove`、`wheel`、`ResizeObserver` 回调内的 `getBoundingClientRect`、`getComputedStyle`、`offsetWidth`、`offsetHeight`、`elementFromPoint`、`getSelection()` 以及无条件写入 `dataset.*`。
   - 检查受面板宽度/侧栏开合影响的监听或过渡动画是否已接入 `layout-motion-gate.ts` 协调，拖拽是否仍嵌套多余 `requestAnimationFrame`。

---

## Pass 2：真实 Chrome CDP 量化探测

按 [`codexhost-isolated-testing`](../codexhost-isolated-testing/SKILL.md) 在独立数据目录与空闲端口启动生产构建的隔离 Web 实例（绝不干扰用户默认实例与 `~/.codexhost`）。启动无头 Chrome 时附加防节流参数：
`--disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows`。

### 2.1 全页面冷/热点击延迟审计（Click-to-Settle）

启动后等待首屏后台任务落稳，依次点击全部侧栏入口与设置子页，并对设置子页连续跑 **冷点（首访）** 与 **热点（切走再点回）** 两轮，同时启用 `Network.enable` 与 `Performance.enable`：

- 记录每页：`firstDOM`、加载提示/骨架屏起止时间、`ScriptDuration`、`RecalcStyleDuration`、总 HTTP 请求数、每条 `>= 80ms` 请求的 URL、耗时、起始偏移与 `POST` 请求体中的 RPC `method` 名、以及 `console.error` / `pageerror`。
- **识别队头阻塞特征**：若纯本地读取 RPC（如 `account/list`、`plugins/list`、`enablement/get`）在点击后立即发出却耗时 `> 150ms`，且同期有慢 CLI 探针或大量远程图片在飞，即确认发生 HTTP/1.1 6 连接池队头阻塞。
- **额外抽测启动初期串扰**：刚进页面未完全静默时点击常用侧栏页（如导入会话/设置），确认后台启动轮询不会堵死用户首点。

### 2.2 高频交互流畅度审计

对核心交互执行 `Tracing.start`（`devtools.timeline,disabled-by-default-devtools.timeline`）+ `Profiler.start`（300µs 采样）+ 每帧 `rAF` 间隔采集：

- **覆盖场景**：侧栏悬停扫过、长侧栏滚轮滚动、长对话滚轮滚动（无选区）、左右分隔线拖拽、会话内容区宽度句柄拖拽、左右侧栏收起展开、标签页切换。
- **采集指标**：`RecalcStyleCount/Ms`、`LayoutCount/Ms`、`FireAnimationFrame` 总耗时与峰值、`forcedReflowCount`、Top CPU 热点栈。
- **必检体验不变量**：拖拽时顶部阅读锚点漂移 `<= 2px`、`SlidingTabs` 药丸无拉伸错位、滚动时悬停高亮隐藏并在停滚后精准回显、划词浮条在选区滚出/滚回/清除时状态正确。

测试结束立即关闭代理/浏览器连接（避免 keep-alive 挂起）并按隔离测试规范停止临时 Host、清理 `/tmp` 目录。

---

## 输出格式

1. **量化总表**：按严重度分档汇总每个页面或交互场景（`🔴 阻塞 >= 1000ms 或存在强制回流/队头阻塞`、`🟡 300–999ms 或请求数偏高`、`🟢 < 300ms`），写明冷/热耗时、请求数、关键慢接口/热点函数与实测命令口径。
2. **证据化缺陷清单**：每条写明「现象与实测数据 -> 精确代码位置 -> 根因归类（对照开发指南章节） -> 建议解法（优先复用仓库已有原语） -> 必须守住的功能/安全不变量」。
3. **修复拆分建议**（若存在多项缺陷）：按零文件重叠划成独立 PR 批次，供用户决定推进顺序。
