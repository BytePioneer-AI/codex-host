## Why

DSH `0.3.0-rc.1` 仍写 Session Format V4，但登录 cookie 的签名内容多了设备信息，Adapter 按精确形状校验，连接在第一步就失败。此外模型目录换了端点、会话 header 改记真实目录、日志新增两个必需事件、会话来源新增两种取值、授权提问换了“记住选择”的字段，各自都会让连接、新建、回合或导入列表失败。`0.2.2-rc.3` 至 `rc.5` 没有协议变化，但一直没有列入已验证版本。

## What Changes

- 登录 cookie 只校验版本、授权地址与有效期，不因其他成员拒绝。
- `0.2.3-alpha.4` 起用 `models/catalog` 读取模型目录，更早的版本继续用 `session/modelCatalog`。
- 会话 header 的目录等于请求的目录或其真实路径都接受；Fork 子会话的目录与源会话比较。
- 接受 `workspace-root/change` 与 `action-cards/decision`；前者同时更新解析相对媒体路径的工作目录。
- 接受会话来源 `side` 与 `rewind`；`side` 不作为导入候选。
- 授权提问接受 `remember`，`always` 保留给旧版本。
- 将 `0.2.2-rc.3`、`0.2.2-rc.4`、`0.2.2-rc.5` 与 `0.3.0-rc.1` 列入已验证版本，同步低版本提示、插件 notice、连接页与文档。

## Decisions

- cookie 的其他成员不校验形状：codexhost 不读取它们，DSH 自己的解码器也忽略未知成员。
- 模型目录端点由 `dsh --version` 决定，不先试一个再回退：探测结果已知，回退会掩盖真正的 404。
- 真实路径在 Adapter 内解析，Host 仍保存用户选择的目录写法。
- 两个新事件只校验形状，不新增 Item，与已接受的其他仅记录事件一致。

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `deepseek-versioned-web-protocol`: 已验证版本加入 `0.2.2-rc.3` 至 `rc.5` 与 `0.3.0-rc.1`；连接、模型目录、会话目录、日志、会话来源与授权提问接受 `0.3.0-rc.1` 的形状。

## Impact

- `packages/adapters/deepseek-harness`：`modern/` 与 `profiles/` 下的协议校验、`generation-selector.ts`、`manifest.json` 及测试。
- `packages/renderer-extension`：连接页支持版本文案（中英）。
- 文档：`docs/harnesses/deepseek/` 与 `docs/architecture/` 中提及已验证版本的文档。
- 不改 Host、`shared-contracts` 或公共插件契约。
