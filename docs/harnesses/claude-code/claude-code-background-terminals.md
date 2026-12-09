# Claude Code 后台命令与 Desktop 后台终端

Claude 在 `run_in_background` 下启动 Bash 时，原生结果立即返回并把命令交给原生后台任务管理。codexhost 不结束该命令 Item，而是让它脱离当前 Turn 继续运行，实时读取原生输出文件；原生任务结束时再补齐 Item 的最终状态。Desktop 据此把这些 Item 列入侧栏 "Background processes"，用户保留实时输出。

## 用户可见行为

- Claude 的后台 Bash 产生一张命令卡片；其所在 Turn 正常结束，卡片保持 `inProgress`。
- 运行中的输出尽力实时追加：原生只在给模型的结果文本里写出输出文件路径（"Output is being written to: …"），SDK 没有结构化字段或输出事件；取到路径就每秒读取新增内容，取不到就等结束时一次给出。
- 任务结束时，卡片在原 Turn 上补发完成：成功、失败或已停止。最终输出读取原生 `task_notification` 结构化给出的输出文件，按适配器的工具输出上限截断；文件读不到时，卡片以 `Native output is unavailable.` 完成。
- Claude 收到结束通知后常会自己接着处理（读输出、再调用工具、汇报结果）。这段续段在第一条 Root 输出（或 Root 提问/审批回调）时作为自主 Turn 出现，之后实时显示并在该 Turn 上承接交互，Thread 显示为运行中，用户可以停止它。续段结束前发送的消息返回 `sessionBusy`，不会开始新的 Turn 并吞掉续段的剩余输出；续段还没有 Root 输出时发送的消息照常开始 Turn，由该 Turn 接手之后的原生输出。

## 历史身份与聊天分支

独立续写在历史中也单独成轮：使用触发它的 `task-notification` 用户记录 UUID，与实时自主回合一致，用户输入为空。Checkpoint 是该续写最后一条 Root 消息的 UUID；前一轮的 Checkpoint 保持在通知之前，嵌套子智能体消息不推进 Root 边界。原生 `forkSession(upToMessageId)` 使用这个精确消息切点。

Claude Code 的原生中断记录复用被中断提示的 `promptId`，历史回放据此匹配开启 Turn 的输入或并入其中的通知，将中断归入该 Turn。该 Turn 以 `cancelled` 结束，Checkpoint 取中断记录的 UUID，`[Request interrupted by user]` 不会单独显示为用户 Turn。

后台 Agent 或 Workflow 的 occupancy 仍持有原回合时，通知和续写归属该回合。历史读取复用原生委派结果、任务身份与结算解析来还原占用关系；不能仅因出现通知就拆轮，也不能把独立后台 Bash 续写并入前一轮。

## 结算

- 原生 `task_notification` 是后台任务唯一的终止信号（`stopTask` 之后也以 status 为 stopped 的通知收尾）。它由后台 Agent 与后台命令共用，且不带任务类型。现有的 `native-message.ts` 统一把它解析为带 `callId`（`tool_use_id`）的 `subagent.settled`，本功能只补上结构化的输出文件路径。
- Session 在接收这一事件的唯一入口按 `callId` 分流：属于已登记的后台命令就完成该卡片，否则交给原有的 Subagent 处理。Subagent 逻辑不变。
- 收到通知后保留跟踪直到卡片完成，但不再向该任务发送停止请求。若最终输出读取期间 Session 关闭或故障，先按已收到的原生结果完成卡片，再结束输出通道；未收到通知的卡片以取消完成。迟到的读取和重复通知不会重复完成卡片。
- 顺序：没有请求 Turn 的原生 Segment 只在第一条 Root 输出之前暂存事件，之后按原生顺序实时交出。暂存期间，若还欠着同一 `callId` 的工具事件，结算就和它一起暂存（`canDeliverSettlementImmediately` 对 Subagent 创建事件已采用同一规则）。因此卡片登记总是先于它的结算。Segment 开始、后台任务集合与任务进度帧不算 Root 输出，不会单独开出 Turn。
- 空闲释放与后台命令卡片无关：`hasBackgroundWork()` 直接反映 CLI 的原生活跃任务集合，任何原生后台任务都会阻止回收，因为关闭会话会停止它们。
- Desktop 的"停止全部后台终端"（`thread/backgroundTerminals/clean`）并行停止各卡片对应的原生任务；每个停止请求与中断共用同一超时，超时作为停止失败返回（-32083）。

## 各模块所有权

- `native-message.ts`：原生边界。从 Bash 结果解析 `backgroundTaskId` 与实时输出路径，从 `task_notification` 解析结构化输出路径。
- `tool-lifecycle.ts`：Bash 结果带 `backgroundTaskId` 时不结束卡片，改发 `item.detached` 并交给后台命令卡片。
- `background-command-items.ts`：以 `callId` 跟踪卡片，推送输出增量，按通知完成卡片；会话关闭或故障时完成所有仍被跟踪的卡片，优先保留已收到的原生结果。
- `sdk-transport.ts`：原生活跃任务集合（空闲释放）、有超时的 `stopTask`、续段的实时交出与上述顺序规则。
- `item-identity.ts` + `claude-history.ts`：工具 Item 的实时 ID 与历史 ID 同为 `claudeTranscriptItemId(nativeTurnKey, "tool", ordinal)`。
- `protocol-core` 投影层：detached Item 可越过 `turn/completed`，之后仍在原 Turn 上更新与完成。
- `host-runtime`：在 detached Item 结束前保留 Turn 投影；历史读取时按 Item ID 替换或追加仍在运行的卡片；处理 `clean`（未加载返回空成功；Harness 不支持返回 -32076；停止失败返回 -32083）。

## 限制

- Desktop 只提供"全部停止"，没有单个后台终端的停止入口；`thread/backgroundTerminals/clean` 属于 Desktop 的 experimental 协议。
- 实时输出依赖结果文本中的路径措辞；措辞变化时只失去实时输出，最终输出与结果不受影响。
- 退出码不解析，`exitCode` 保持 null。
- Host 重启后不恢复运行状态：重新读取的历史里该卡片显示为原生记录的启动结果。
- 经 Broker 的远程主机未转发 `hasBackgroundWork` 与 `stopBackgroundWork`。

## 验证

```sh
npx vitest run --config tests/vitest.config.js \
  packages/adapters/claude-code/test/sdk-transport.test.ts \
  packages/adapters/claude-code/test/background-command-items.test.ts \
  packages/adapters/claude-code/test/native-message.test.ts \
  packages/adapters/claude-code/test/claude-history.test.ts \
  packages/adapters/claude-code/test/claude-code-adapter.test.ts \
  packages/protocol-core/test/codex-ui-projector-detached.test.ts \
  packages/host-runtime/test/app-server-host.background-terminals.test.ts
```
