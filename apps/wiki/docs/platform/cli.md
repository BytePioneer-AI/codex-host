---
title: CLI 参考
description: 从终端直接查询 Agent、启动子任务、读取输出并控制会话。
---

# CLI 参考

当本机正在运行 CodexHost（已打开桌面端或运行了 `codexhost web`）时，后台会自动写入 `~/.codexhost/cli-credentials.json`（权限 `0600`）。同一系统用户下的终端或脚本无需注册客户端或配环境变量，直接运行 `codexhost` 即可。

::: info 说明
编排子命令不会自动启动后台 Host；使用前请确认桌面端或 `codexhost web` 正在运行。
:::

## 速查

```bash
codexhost harness list --format text                             # 查看可用的 Agent
codexhost project list --format text                             # 查看本地 Git 仓库
codexhost delegate start --harness pi --task "修复单测"          # 新建会话并派发任务
codexhost thread wait <thread-id> --format text                  # 等待当前轮次完成
codexhost thread read <thread-id> --view messages --format text  # 读取每轮对话内容
codexhost thread send <thread-id> --message "补上边界用例"       # 发送下一轮消息
codexhost thread cancel <thread-id>                              # 取消当前运行轮次
```

## 启动任务（`delegate start`）

在当前仓库或独立 Git Worktree 中启动一个新会话：

```bash
codexhost delegate start \
  --harness claude-code \
  --task-name "审查权限边界" \
  --worktree review/auth \
  --watch true \
  --format text \
  --task "检查 packages/host-runtime 的权限边界，列出潜在问题并给出修改建议。"
```

常用参数：

- `--worktree <branch>`：基于当前仓库在受管目录（同盘默认 `~/.codexhost/worktrees/`，跨盘优先使用该盘隐藏的 `.codexhost/worktrees/`，支持 `CODEXHOST_WORKTREES_DIR` 覆盖）下新建分支和独立工作区，让 Agent 在其中修改代码。
- `--watch true`：任务完成后自动写入完成事件日志（如果从父 Agent 会话中调用，也会通知父会话）。
- `--task-file -`：从标准输入（管道或 `<<'EOF'`）读取多行提示词，避免 Shell 引号转义问题。

执行后立即返回新会话的 `<thread-id>`，并在桌面端和 Web 端侧边栏显示该会话。

## 等待与读取结果（`thread wait` / `thread read`）

```bash
# 等待当前轮次完成（默认最多等 30 秒；若仍在运行则返回当前状态快照，不会中断任务）
codexhost thread wait <thread-id> --format text

# 读取最新一轮的结果摘要
codexhost thread read <thread-id> --view result --format text

# 按轮次读取“用户输入 + Agent 最终回复”（支持 --from 1 --to 10 分页）
codexhost thread read <thread-id> --view messages --format text
```

## 追问、引导与打断（`thread send` / `thread cancel`）

```bash
# 会话空闲时发送下一轮指令
codexhost thread send <thread-id> --message "顺便补上对应的单元测试"

# 会话正在运行时递话微调方向（不打断当前轮次）
codexhost thread send <thread-id> --steer true --message "先只看 host-runtime 包，其他目录不用动"

# 停掉当前正在跑的轮次，确认停稳后立刻发送新指令
codexhost thread send <thread-id> --interrupt --message "先停一下，改为帮我梳理启动流程"

# 仅停止当前正在跑的轮次（保留会话与历史记录）
codexhost thread cancel <thread-id>
```

## 输出格式（`--format`）

所有编排命令均支持 `--format`：

- `text`：紧凑纯文本，适合终端直接阅读或喂给其他 Agent 阅读。
- `compact`：精简版 JSON（含任务深链），适合 Shell 脚本解析。
- `json`（默认）：完整结构化 JSON。

## 插件中心（只读，`codexhost extension`）

通过本机运行中的 Host 扩展服务（与 Web UI 同一 JSON-RPC 通道）浏览插件中心与已安装扩展；命令只读，不修改任何状态。`codexhost plugin` 为等价别名。

```bash
codexhost extension list [--installed] [--enabled | --disabled] [--json]
codexhost extension search <query> [--category <category>] [--json]
codexhost extension info <id> [--json]
codexhost extension outdated [--json]
```

- `--category` 允许值：`appearance`、`interface`、`workflow`、`analytics`、`integrations`、`tools`。
- `--json` 输出稳定结构：`{ "ok": true, "command": "...", "extensions": [...], "meta": {...} }`；`info` 返回 `extension` 对象，`search` 另含 `query` 与 `category`。失败返回 `{ "ok": false, "error": { "code": "...", "message": "..." } }`。
- 退出码：`0` 成功，`1` 一般失败，`2` 参数错误，`3` 目标不存在，`5` Host 未运行或不可达。
- 扩展目录不可达时使用 Host 缓存并在输出中注明 `cached/stale/fetchedAt`；无缓存时报错退出，不崩溃。
- 目录仅保留每个扩展的最新版本，因此 `<id>@<version>` 的版本安装不在本期范围。

### 变更命令与确认（PR-2）

```bash
codexhost extension install <id>[@<version>] [--yes] [--json]
codexhost extension enable <id> [--yes] [--json]
codexhost extension disable <id> [--yes] [--json]
codexhost extension update (<id> | --all) [--yes] [--json]
codexhost extension uninstall <id> [--yes] [--json]
```

- 默认交互确认，展示 `id`、名称、作者、版本、来源仓库、`trustTier`、入口类型及是否含 Node `backend`；输入 `y`/`yes` 才继续，拒绝返回退出码 `4` 且零状态变更。`--yes` 为脚本/Agent 的显式授权。
- 所有变更经 Host 扩展服务执行，使用 `expectedRevision`、`expectedDigest`、`expectedActivationId` 做乐观锁；确认后状态变化会被拒绝并要求重新确认。
- 安装来源仅限官方 catalog，复用 Host 现有下载、SHA-256 与 manifest 校验；catalog 仅保留最新版，仅支持 `<id>`、`@latest` 或当前最新版，不支持装旧版。
- `update --all` 逐项报告结果，部分失败返回退出码 `1`，已成功项不回滚。
- 变更与确认拒绝均记录到 `<data>/logs/extension-cli-audit.jsonl`，仅含时间戳、动作、id、版本与结果码，不含 token 或路径。
- 幂等命令（已安装 / 已禁用 / 已是最新版）返回 `0` 并输出 `no-op`。
