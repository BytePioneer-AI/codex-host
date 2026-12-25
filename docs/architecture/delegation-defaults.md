# 委派默认模型与设置页

Codex Desktop 与独立 Web 设置共用「多 Agent 协作」页面（`packages/renderer-extension/src/settings/delegation-page.ts`，page ID `delegation`），用于展示多 Agent 委派回流示意与配置各 Harness 被委派时的默认 Model 与 Thinking 选项。

## 存储与共享

- 默认委派配置保存在共享偏好文件 `harness-preferences-v1.json` 的 `values.delegation.byHarness[harnessId]` 中，仅保存 Model Ref 与 Thinking Option ID（旧版本的编码 Ref 读取时按 [Model Ref](harness-plugin-runtime.md#model-ref) 规则转换），与普通新会话偏好 `newThread` 隔离，支持官方 `codex` 与外部 Harness。
- 设置页通过既有 `codexhost/harness/preferences/{get,patch,changed}` RPC 读写与同步；将某 Harness 的配置设为 `null` 即清空覆盖并恢复跟随 Agent 原生默认。

## 页面列表与按需目录读取

- 「委派」设置页固定在首位展示内置 `codex`，其余复用本机连接诊断缓存中 `availability === "ready"` 的 Harness，不展示未安装或未就绪项。
- 首屏只读取偏好快照与已有本机连接状态，不并发探测全部模型目录；用户聚焦或点击某行下拉框时，按需对该 Harness 调用一次 `codexhost/harness/inspect`（默认 `refresh: false`），填充可用模型与所选模型支持的 `supportedThinkingOptionIds`。不支持 Thinking 选择或当前模型无可用档位时隐藏思考强度选择器。
- 页面使用设置壳的 `@container codexhost-settings-page (max-width: 760px)` 切换宽屏与窄屏布局，Web 设置通过 `codexhost-settings.js` 复用同一页面实现。

## 委派启动解析

新建委派在最终创建子 Thread 的 `HarnessDelegationCoordinator.start`（及官方 `codex` 路径）按「本次显式指定 › 委派默认设置 › Agent 原生默认」合并配置：

- 仅当本次委派未显式指定 `--model` / `--thinking` 时读取对应默认值；不改变 CLI 参数协议或外部 HTTP/MCP 接口。
- 仅显式指定了与已保存默认不同的 `--model` 时，不继承已保存默认中的 `thinkingOptionId`。
- 已保存的默认模型或思考强度若不再被目标 Harness 当前目录支持，或仅为校验保存默认而触发的目录检查失败时，静默回退到 Agent 原生默认且不改写用户配置；调用方本次显式传入非法参数仍返回 `INVALID_ARGUMENT`。
- 当目标 Harness 的目录声明 `thinkingOptionsScope: "activeModel"`（仅观测了当前激活模型的思考档位）时，未列出 `supportedThinkingOptionIds` 的模型保留显式或已保存的 Thinking，延迟到打开会话并切换模型后由原生面校验：显式指定的档位在 `adapter.open()` 阶段被原生拒绝时返回 `INVALID_ARGUMENT`；已保存的默认档位在会话打开后单独尝试应用，若原生返回 `invalidRequest` 或 `unsupported` 则保留用户偏好并静默保持原生默认，认证或协议等其他错误原样向上返回。若仅显式传入 `--thinking` 且原生默认模型已确认支持该档位，优先回退到原生默认模型而不是停留在未观测的已保存模型。
- `requestId` 与短时去重摘要使用归一后的显式 Model 和 Thinking（含 Role 提供的值），Peer 请求由接收方归一。未指定 Model 时，摘要归一钩子接收 `undefined`。未指定的字段不展开为默认值，修改委派默认配置不影响已有 `requestId` 的幂等重试。
