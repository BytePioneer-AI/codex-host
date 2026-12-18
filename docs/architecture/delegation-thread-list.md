# Delegation CLI Thread 列表分页

`codexhost thread list` 列出当前 Host Runtime 中指定工作区的 native Codex 与外部 Harness Thread，默认使用调用进程的 cwd、`created-desc` 排序和 25 条页大小，最大 100 条。`--parent` 则按委派关系列出子 Thread。把 `nextCursor` 原样传给下一次请求；`null` 表示本次遍历结束。

## 跨工作树与每行的选择、轮次

协调多条线的 Agent 要用一条命令看到各 worktree 下的子 Thread，以及它们实际用的 Model、Thinking、跑了多少轮、当前这一轮跑了多久，才能发现跨目录的孤儿执行者、错派的模型、高轮复用和卡住的 Turn。

- `--cwd-prefix <dir>` 列出工作区是该目录或其下任意目录的 Thread（POSIX 下给 `/` 即全部工作区；Windows 下按盘符根目录过滤，如 `C:\` 列出该盘符下全部工作区，`/` 会解析为当前盘符根目录）。路径判断要求工作区为绝对路径并按目录段边界匹配（`/work/proj` 包含 `/work/proj/worktrees/a` 和 `/work/proj/..cache`，不包含 `/work/projector`、空串或相对路径）。Registry 不带 cwd 读取全部工作区，底层对前缀外的行跳过详情与历史读取，Registry 再按路径包含关系过滤整页；页内过滤不补足，一页可能少于 `limit` 条甚至为空，仍按 `nextCursor` 继续直到 `null`。分页游标绑定规范化后的 `cwdPrefix`，换前缀或与非前缀查询混用游标时返回 `INVALID_ARGUMENT`。在 Registry 一处过滤，单注册、catalog 和多来源归并都不需要改动续读逻辑；在各来源内过滤会让多来源归并在前缀罕见时撞上每来源 256 页的请求界限。它不能与 `--cwd`、`--parent`、`--client`、`--ref`、`--host` 同时使用。
- 工作区列表（不带 `--parent`、`--client`、`--ref`）的每一行增加：
  - `status`：native Codex 行按官方 `thread/list` 的状态映射，`active` 为 `running`，`systemError` 为 `failed`，其余沿用 `completed`。列表不为确认失败而逐行读取历史。查询详情时，已有的最新 Turn 终态优先，无 Turn 时才用 `systemError` 判断失败。
  - `roleSlug`、`roleName`：Thread 创建时保存的角色标识与名称，取自 `roleSnapshot`（与 `/v1/group/list` 成员项同名字段）；没有角色时省略这两个字段，本机外部记录、官方角色快照与共享行均按此透出。
  - `parentThreadId`：委派记录中的父 Thread；没有委派记录的 native Codex 子 Thread 用 Codex 自己报告的父 Thread。由其他 Host 共享、本机无委派记录的外部委派子 Thread，因共享行只携带 subagent 父关系而不携带委派父关系，不带 `parentThreadId`。跨 Host 列表的 compact/text 输出在渲染 `parent` 链接时携带对应 `hostId`。
  - `model`、`thinking`：native Codex 取官方 `thread/list` 行的 `model`、`reasoningEffort`；本机外部 Harness 取 Thread 当前的传输选择（已加载时用内存中的值，否则用 Mapping Store 记录），由其他 Host 共享的外部 Thread 取共享行携带的 `model`，格式与 `delegate start` 报告的一致。
- 只有能读取 Turn 详情的 running 行再增加 `turnCount`（含正在跑的一轮）和 `turnStartedAt`（正在跑的一轮的开始时间）：
  - native Codex 用官方 `thread/turns/list`（`itemsView: "notLoaded"`，倒序，每页 100，最多 256 页并拒绝重复游标）读出全部 Turn 计数；仅当最新一轮状态仍为 `inProgress` 且 `startedAt` 为有效时间时报告 `turnStartedAt`（时间越界时省略该字段而不影响 `turnCount`）；不读取 Codex 会话文件；官方 RPC 失败直接报错。
  - 本机外部 Harness 用 Mapping Store 记录的 Turn 映射与失败 Turn，加上尚未落盘的当前 Turn 计数；开始时间取 Host 投影当前 Turn 时记下的时间，Thread 未加载时不带。本机记录缺失时，以及由其他 Host 共享、本机没有记录的外部 Thread（按共享归属识别，不调用官方 `thread/turns/list`，共享行不含 Turn 详情），都只带 Model 和 Thinking，不带 `turnCount` 与 `turnStartedAt`。
  - 只给 running 行，是因为 native Codex 的计数要读出整条 Thread 的 Turn 列表；巡查要看的孤儿、高轮复用、错派和卡轮都是在跑的 Thread，开销因此只与在跑的 Thread 数相关。

## 数据来源与归属

- `--parent` 请求交给拥有该父 Thread 的注册。返回状态以持久化 Delegation 状态为基础，并在读取时叠加 Host 当前运行中的外部 Turn（含停止后重发中的替换）以及共享官方后端的活跃 Turn，避免已终结子 Thread 在后续执行或替换期间仍显示持久化终态。
- SSH 共享 owner、Windows Remote Control 主 Host 作为 Registry 的 Harness catalog，负责共享后端的全局列表。附加客户端共享同一官方后端和 Mapping Store，不作为独立列表来源；catalog 返回的 native／Host 聚合 cursor 原样透传。
- 没有 catalog 且只有一个注册时，直接透传该注册的列表和 cursor。
- 没有 catalog 且有多个独立注册时，Registry 按请求的 created、updated 或 recency 时间升／降序归并各来源。各来源内部的同时间戳顺序由来源维护，不建立新的全局同时间戳次序契约。

全局列表不加载外部 Harness Session 来枚举历史。发送、读取等 Thread 操作仍走既有所有权路由，不因列表 catalog 转移执行归属。

## 独立来源的复合 cursor

Registry 对每个来源请求一条记录，只有该记录实际返回给调用方，才保存该来源返回的后继 cursor。尚未返回的候选记录不会推进来源的位置。续页直接使用保存的原生位置，不重读旧页后按数量跳过前缀，也不创建历史快照或跨请求缓存 Thread 内容。

复合 cursor 是不透明的版本化编码，绑定：

- Registry 实例和注册集合的 generation，包括同数量替换或重新注册；
- cwd 和排序；
- 每个独立来源的原生续读位置或结束标记。

调用方可以改变 `limit`，不能改变 cwd、排序或列表来源。格式错误、版本不支持、查询或注册集合不匹配时返回 `INVALID_ARGUMENT`，应不带 cursor 重新开始。Registry 的复合 cursor 不能用于 `--parent`、catalog 或退化为单注册后的列表。父 Thread 的列表由所属注册校验 cursor；SSH 注册合并旧 SSH 与 shared 子 Thread 时，使用绑定该注册、父 Thread、cwd 和排序的复合 cursor，不接受 Registry 全局列表的 cursor。单注册及 catalog 的 cursor 校验仍由原有来源负责。

正常非空来源每页最多发出“活跃来源数 + 返回条数 - 1”次一条记录请求；候选内存为 O(来源数)，归并比较为 O(来源数 × 返回条数)。空但未结束的来源页会继续读取，每个来源每次请求最多读取 256 页；无进展、超出页大小或超出请求界限的来源返回错误，不静默丢弃数据。

## 活列表边界

分页不是快照。静态数据源可完整遍历并保持请求的时间排序；并发变化仍遵循各原生后端的 cursor 语义。例如，keyset 后端不会因已返回记录之前插入／删除记录而重新计数，但已返回 Thread 的排序时间变化并移动到 cursor 之后时，后端仍可能再次返回它。尚未读取来源的新记录也可能出现在后续页中，因此不保证并发修改期间跨页的全局时间单调性。

Host 不承诺底层未提供的快照稳定性，也不额外维护已返回 Thread 的全局去重历史。若来源在可变数据上使用 offset 分页，其原有的重复或漏项风险也不会由 Registry 消除。需要反映完整最新状态时，应重新开始遍历；`nextCursor: null` 不用于轮询未来新增 Thread。

## 验证边界

`delegation-thread-list-pagination.test.ts` 通过真实 AppServerHost、共享 Mapping Store、OfficialRuntimeScope 和可变 keyset 后端覆盖共享 catalog、插入／删除、cwd 校验、limit 变化及六种排序；`run-host-runtime.remote-control-catalog.test.ts` 检查生产 Remote Control 注册路径。它们不代替真实 Windows Remote Control 的连接验收，也不证明任意 native 后端具备快照能力。
