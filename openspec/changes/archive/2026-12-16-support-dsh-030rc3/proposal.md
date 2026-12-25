## Why

DSH `0.3.0-rc.3` 仍写 Session Format V4，但在 macOS 与 Windows 上默认开启 Computer use，并给它的首次使用说明、应用访问授权与系统输入授权加上由 DSH 执行的截止时间（提问请求多出 `timeout`）。Adapter 按精确形状校验提问，会把这类提问当成非法请求，回合中模型第一次调用 `cua_run_code` 时 Session 就以协议错误故障。`0.3.0-rc.2` 没有协议变化，但还没有列入已验证版本。

## What Changes

- 提问接受可选的 `timeout`：只含非空 `id`，不能与 `wait` 同时出现，授权提问也可携带。截止交给 DSH，到期后的取消照常关闭 Host 交互。
- 将 `0.3.0-rc.2` 与 `0.3.0-rc.3` 列入已验证版本，同步低版本提示、插件 notice、连接页与文档。

## Decisions

- 不设置 Host `expiresAt`：Host 到期会以“取消”回答，DSH 把它当作用户关闭了提问。Computer use 据此把首次使用说明记为已读，之后的应用授权不再限时。只有 DSH 到期时才是 `ASK_TIMED_OUT`。
- 不调用 `userQuestions/watchTimeout` 与 `holdTimeout`：codexhost 没有倒计时显示，也没有“用户正在看这个会话”的信号，永久取消截止会改变 DSH 为无人值守设计的自动拒绝。

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `deepseek-versioned-web-protocol`: 已验证版本加入 `0.3.0-rc.2` 与 `0.3.0-rc.3`；提问接受 `0.3.0-rc.3` 的截止时间。

## Impact

- `packages/adapters/deepseek-harness`：`modern/event-gateway.ts` 的提问校验、`generation-selector.ts`、`manifest.json` 及测试。
- `packages/renderer-extension`：连接页支持版本文案（中英）。
- 文档：`docs/harnesses/deepseek/` 与 `docs/architecture/` 中提及已验证版本的文档。
- 不改 Host、`shared-contracts` 或公共插件契约。
